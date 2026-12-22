import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadWatchdogConfig, saveAgentOverride, saveWatchdogConfig } from "../src/agents.ts";
import { formatWatchdogSettingsRows, openModelConfigTui, openWatchdogConfigTui } from "../src/tui.ts";
import { registerLeanSubagents } from "../src/index.ts";
import { assistantFailure, mapSessionEventToProgress, SubagentManager, syncEarlyReturnNote, syncParallelEarlyReturnNote, type ChildSessionFactory } from "../src/runner.ts";
import type { WatchdogConfig } from "../src/types.ts";
import { formatWatchdogState, Watchdog } from "../src/watchdog.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
const tick = (ms = 15) => new Promise<void>((r) => setTimeout(r, ms));

function cfg(over: Partial<WatchdogConfig> = {}): WatchdogConfig {
	return {
		enabled: true,
		model: "cpa/test-model",
		thinking: "low",
		toolIdleMs: 60000,
		llmIdleMs: 120000,
		checkTimeoutMs: 50,
		maxReportsPerEpisode: 3,
		syncStallAction: "return",
		stopTimeoutMs: 50,
		sweepIntervalMs: 20000,
		...over,
	};
}

function makeFactory(
	behavior: (input: Parameters<ChildSessionFactory>[0], promptText: string) => Promise<string>,
	opts: { abortNever?: boolean } = {},
): ChildSessionFactory {
	return async (input) => {
		let finalText = "";
		fs.writeFileSync(input.sessionFile, JSON.stringify({ type: "session", id: input.run.id }) + "\n", { flag: "a" });
		return {
			handle: {
				prompt: async (text) => {
					const res = await behavior(input, text);
					finalText = res;
					input.onTextDelta(finalText);
				},
				steer: async () => {},
				abort: opts.abortNever ? () => new Promise<void>(() => {}) : async () => {},
				dispose: () => {},
			},
			getFinalText: () => finalText,
		};
	};
}

function hangBehavior(release: Map<string, () => void>) {
	return async (input: Parameters<ChildSessionFactory>[0], text: string) => {
		if (text === "fast") {
			input.onProgress?.({ type: "tool_execution_start", toolCallId: "fast-1", toolName: "bash", args: { command: "echo fast" } });
			input.onProgress?.({ type: "tool_execution_end", toolCallId: "fast-1", toolName: "bash", isError: false, durationMs: 5 });
			return "fast-done";
		}
		if (text === "ask-question") {
			const res = await input.contactSupervisorTool.execute(
				"tc-q",
				{ reason: "need_decision", message: "Use A or B?" },
				new AbortController().signal,
				undefined,
				{} as never,
			);
			return `Proceeded: ${(res.content[0] as { text: string }).text}`;
		}
		// default hanging tool
		input.onProgress?.({ type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: "sleep infinity" } });
		await new Promise<void>((resolve) => release.set(text, resolve));
		input.onProgress?.({ type: "tool_execution_end", toolCallId: "tc1", toolName: "bash", isError: false, durationMs: 10 });
		return `done:${text}`;
	};
}

interface Setup {
	mgr: SubagentManager;
	wd: Watchdog;
	wakes: string[];
	notifies: string[];
	cwd: string;
	config: WatchdogConfig;
	release: Map<string, () => void>;
}

function makeSetup(args: {
	completeFn?: (packet: { evidence: string; run: import("../src/types.ts").RunRecord }) => Promise<unknown>;
	getRegistry?: () => unknown;
	config?: WatchdogConfig;
	abortNever?: boolean;
	stopTimeoutMs?: number;
	behavior?: (input: Parameters<ChildSessionFactory>[0], text: string) => Promise<string>;
}): Setup {
	const cwd = makeTempDir("pi-lean-sub-wd-");
	// M3: stopTimeoutMs is read from <agentDir>/settings.json per stop (min clamp 1000).
	fs.writeFileSync(path.join(cwd, "settings.json"), JSON.stringify({ subagents: { watchdog: { model: "cpa/test-model", stopTimeoutMs: args.stopTimeoutMs ?? 1000 } } }));
	const wakes: string[] = [];
	const notifies: string[] = [];
	const release = new Map<string, () => void>();
	const factory = makeFactory(args.behavior ?? hangBehavior(release), { abortNever: args.abortNever });
	const mgr = new SubagentManager({ factory, agentDir: cwd, callbacks: { onWake: (m) => { wakes.push(m); } } });
	const config = args.config ?? cfg();
	const wd = new Watchdog(mgr, {
		getConfig: () => config,
		completeFn: args.completeFn ? (packet) => args.completeFn!(packet) : undefined,
		getRegistry: args.getRegistry,
		onWake: (m) => { wakes.push(m); },
		notify: (m) => { notifies.push(m); },
	});
	return { mgr, wd, wakes, notifies, cwd, config, release };
}

const hangJson = async () => JSON.stringify({ verdict: "hang", evidence: "bash sleeping forever", suggestedNext: "stop and resume narrower" });

describe("watchdog config loader", () => {
	it("clamps values, defaults thresholds, disabled without model", () => {
		const tmp = makeTempDir("pi-lean-sub-wdcfg-");
		let c = loadWatchdogConfig(tmp);
		assert.equal(c.enabled, false);
		assert.equal(c.stopTimeoutMs, 10000); // M3: readable/defaulted even when watchdog disabled
		assert.equal(c.toolIdleMs, 300000);
		assert.equal(c.llmIdleMs, 600000);
		assert.equal(c.syncStallAction, "return");
		fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ subagents: { watchdog: { model: "cpa/x:low", toolIdleMs: 1000, llmIdleMs: 99999999, checkTimeoutMs: 999999, maxReportsPerEpisode: 99, syncStallAction: "notify" } } }));
		c = loadWatchdogConfig(tmp);
		assert.equal(c.enabled, true);
		assert.equal(c.model, "cpa/x:low");
		assert.equal(c.thinking, "low");
		assert.equal(c.toolIdleMs, 60000);
		assert.ok(c.llmIdleMs <= 7200000);
		assert.equal(c.checkTimeoutMs, 180000);
		assert.equal(c.maxReportsPerEpisode, 10);
		assert.equal(c.syncStallAction, "notify");
		assert.equal(c.stopTimeoutMs, 10000); // default when unset
		// S3: one stopTimeoutMs range, 1000..60000 ms, applied in the loader.
		fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ subagents: { watchdog: { stopTimeoutMs: 999999 } } }));
		assert.equal(loadWatchdogConfig(tmp).stopTimeoutMs, 60000);
		fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ subagents: { watchdog: { stopTimeoutMs: 5 } } }));
		assert.equal(loadWatchdogConfig(tmp).stopTimeoutMs, 1000);
		fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ subagents: { watchdog: { stopTimeoutMs: 25000 } } }));
		assert.equal(loadWatchdogConfig(tmp).stopTimeoutMs, 25000);
		fs.rmSync(tmp, { recursive: true, force: true });
	});
});

describe("watchdog sweep", () => {
	it("hang async wakes exactly once, snoozes, caps reports per episode", async () => {
		let calls = 0;
		const s = makeSetup({ completeFn: async () => { calls++; return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		assert.equal(run.status, "running");
		const T0 = 1_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal(calls, 1);
		assert.equal(s.wakes.length, 1);
		assert.match(s.wakes[0]!, /<subagent-stalled/);
		assert.match(s.wakes[0]!, new RegExp(run.id));
		assert.match(s.wakes[0]!, /sleep infinity/);
		assert.match(s.mgr.formatCompactResult(run), /phase=tool/);
		assert.match(s.mgr.formatCompactResult(run), /in-flight: bash/);
		// snoozed 15m
		await s.wd.sweep(T0 + 60001 + 1000);
		assert.equal(calls, 1);
		assert.equal(s.wakes.length, 1);
		// 2nd report after 15m
		await s.wd.sweep(T0 + 60001 + 900000);
		assert.equal(s.wakes.length, 2);
		// 3rd after +30m
		await s.wd.sweep(T0 + 60001 + 900000 + 1800000);
		assert.equal(s.wakes.length, 3);
		// capped: after +60m no more
		await s.wd.sweep(T0 + 60001 + 900000 + 1800000 + 3600000);
		assert.equal(s.wakes.length, 3);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("legit is silent and rechecks at clamped snooze", async () => {
		let calls = 0;
		const s = makeSetup({ completeFn: async () => { calls++; return JSON.stringify({ verdict: "legit", evidence: "build running", expectedRemainingSec: 600 }); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 2_000_000;
		run.progress!.lastProgressAt = T0;
		const now = T0 + 60001;
		await s.wd.sweep(now);
		assert.equal(calls, 1);
		assert.equal(s.wakes.length, 0);
		await s.wd.sweep(now + 599000);
		assert.equal(calls, 1);
		await s.wd.sweep(now + 600000);
		assert.equal(calls, 2);
		assert.equal(s.wakes.length, 0);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("progress mid-check discards verdict", async () => {
		let resolveComplete!: (v: string) => void;
		const s = makeSetup({ completeFn: () => new Promise<string>((r) => { resolveComplete = r; }) });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 3_000_000;
		run.progress!.lastProgressAt = T0;
		const sweepP = s.wd.sweep(T0 + 60001);
		await tick(5);
		s.mgr.applyProgress(run, { type: "tool_execution_update", toolCallId: "tc1", toolName: "bash", partialResult: { content: [{ type: "text", text: "progress!" }] } });
		resolveComplete(JSON.stringify({ verdict: "hang", evidence: "stale" }));
		await sweepP;
		assert.equal(s.wakes.length, 0);
		assert.match(run.progress!.inFlight.get("tc1")!.outputTail, /progress!/);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("parallel tools: evidence names hanging B after A ends", async () => {
		let captured = "";
		const behavior = async (input: Parameters<ChildSessionFactory>[0]) => {
			input.onProgress?.({ type: "tool_execution_start", toolCallId: "A", toolName: "bash", args: { command: "echo A-done" } });
			input.onProgress?.({ type: "tool_execution_start", toolCallId: "B", toolName: "bash", args: { command: "sleep 999-B" } });
			input.onProgress?.({ type: "tool_execution_end", toolCallId: "A", toolName: "bash", durationMs: 3, isError: false });
			await new Promise<void>((r) => setTimeout(r, 5000));
			return "never";
		};
		const s = makeSetup({ behavior, completeFn: async (p) => { captured = p.evidence; return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "par-tools", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 4_000_000;
		run.progress!.lastProgressAt = T0;
		run.progress!.inFlight.get("B")!.lastUpdateAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.match(captured, /sleep 999-B/);
		assert.equal(run.progress!.inFlight.has("A"), false);
		assert.equal(run.progress!.history[0]?.name, "bash");
		s.wd.stop();
		await s.mgr.stopRun(run.id).catch(() => {});
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("auto_retry delay suppresses check until delay elapsed", async () => {
		let calls = 0;
		const behavior = async (input: Parameters<ChildSessionFactory>[0]) => {
			input.onProgress?.({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 600000, errorMessage: "provider boom" });
			await new Promise<void>((r) => setTimeout(r, 5000));
			return "never";
		};
		const s = makeSetup({ behavior, completeFn: async () => { calls++; return JSON.stringify({ verdict: "legit", expectedRemainingSec: 600 }); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "retry-task", async: true }, undefined, s.cwd);
		await tick();
		assert.equal(run.progress!.phase, "retry_backoff");
		const quiet = run.progress!.quietUntil!;
		await s.wd.sweep(quiet - 1);
		assert.equal(calls, 0);
		// S2: no check at quiet+1; a check is only possible after quietUntil + llmIdleMs.
		await s.wd.sweep(quiet + 1);
		assert.equal(calls, 0);
		await s.wd.sweep(quiet + 120000);
		assert.equal(calls, 0);
		await s.wd.sweep(quiet + 120001);
		assert.equal(calls, 1);
		assert.equal(s.wakes.length, 0);
		s.wd.stop();
		await s.mgr.stopRun(run.id).catch(() => {});
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("compaction uses llmIdleMs", async () => {
		let calls = 0;
		const behavior = async (input: Parameters<ChildSessionFactory>[0]) => {
			input.onProgress?.({ type: "compaction_start", reason: "threshold" });
			await new Promise<void>((r) => setTimeout(r, 5000));
			return "never";
		};
		const s = makeSetup({ behavior, completeFn: async () => { calls++; return JSON.stringify({ verdict: "legit", expectedRemainingSec: 600 }); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "compact-task", async: true }, undefined, s.cwd);
		await tick();
		assert.equal(run.progress!.phase, "compaction");
		const T0 = 5_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001); // past toolIdle but not llmIdle
		assert.equal(calls, 0);
		await s.wd.sweep(T0 + 120001);
		assert.equal(calls, 1);
		s.wd.stop();
		await s.mgr.stopRun(run.id).catch(() => {});
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("signal-ignoring completeFn hard-times-out: retry/check, after 2 failed checks notify-once+pause, no raw wake", async () => {
		let calls = 0;
		const s = makeSetup({
			config: cfg({ checkTimeoutMs: 30 }),
			completeFn: () => { calls++; return new Promise<unknown>(() => {}); },
		});
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 6_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal(calls, 2); // initial + one retry within the 1st check
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 0); // not yet: needs 2 consecutive failed checks
		await s.wd.sweep(T0 + 60001 + 30000);
		assert.equal(calls, 4); // 2nd failed check (2 attempts)
		assert.equal(s.wakes.length, 0); // NO raw-evidence wake (Q-A)
		assert.equal(s.notifies.length, 1);
		assert.match(s.notifies[0]!, /Watchdog paused/);
		await s.wd.sweep(T0 + 60001 + 30000 + 299000);
		assert.equal(calls, 4); // paused for 5m: no repeated calls
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 1);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("stopReason error is a failed call: after 2 failed checks notify-once+pause, no raw wake", async () => {
		let calls = 0;
		const s = makeSetup({
			completeFn: async () => { calls++; return { stopReason: "error", errorMessage: "boom", content: [] }; },
		});
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 7_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal(calls, 2);
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 0);
		await s.wd.sweep(T0 + 60001 + 30000);
		assert.equal(calls, 4);
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 1);
		assert.match(s.notifies[0]!, /Watchdog paused.*boom/);
		await s.wd.sweep(T0 + 60001 + 30000 + 299000);
		assert.equal(calls, 4);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("outage pauses with doubling backoff, notifies once, and recovers on its own", async () => {
		let calls = 0;
		let up = false;
		const s = makeSetup({ completeFn: async () => { calls++; if (!up) throw new Error("ECONNRESET"); return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 7_500_000;
		const MIN = 60_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		const paused = T0 + 60001 + 30000;
		await s.wd.sweep(paused);
		assert.equal(calls, 4);
		assert.match(formatWatchdogState(s.wd.getState(paused)), /^watchdog: paused \(cpa\/test-model: retry in \d+m\d\ds; calls failing: ECONNRESET\)$/);
		const retry1 = paused + 5 * MIN + 1000;
		await s.wd.sweep(retry1);
		assert.equal(calls, 6, "one check after 5m");
		await s.wd.sweep(retry1 + 9 * MIN);
		assert.equal(calls, 6, "second pause is 10m");
		assert.equal(s.notifies.length, 1, "one notification per outage");
		up = true;
		await s.wd.sweep(retry1 + 10 * MIN + 1000);
		assert.equal(calls, 7);
		assert.equal(s.wakes.length, 1, "stall reported once the model is back");
		assert.equal(formatWatchdogState(s.wd.getState()), "watchdog: active (cpa/test-model)");
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("parsed verdict:unknown is NOT a failure: recheck at toolIdle/2, 2nd unknown reports (Q-A)", async () => {
		let calls = 0;
		const s = makeSetup({ completeFn: async () => { calls++; return JSON.stringify({ verdict: "unknown", evidence: "cannot tell" }); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 7_500_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal(calls, 1); // successful call: no retry
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 0);
		await s.wd.sweep(T0 + 60001 + 30000);
		assert.equal(calls, 2);
		assert.equal(s.wakes.length, 1);
		assert.match(s.wakes[0]!, /cannot tell/);
		assert.equal(s.notifies.length, 0);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("model resolution failure: notify once + disable until fingerprint changes, no calls/wakes (Q-A)", async () => {
		let findCalls = 0;
		let streamCalls = 0;
		const fakeRegistry = {
			find: () => { findCalls++; return null; },
			streamSimple: () => { streamCalls++; throw new Error("must not be called"); },
		};
		const s = makeSetup({ getRegistry: () => fakeRegistry });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 7_800_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal(findCalls, 1);
		assert.equal(streamCalls, 0);
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 1);
		assert.match(s.notifies[0]!, /Watchdog disabled.*unknown watchdog model/);
		// S4: state surfaces the disable reason.
		assert.match(formatWatchdogState(s.wd.getState()), /^watchdog: disabled \(cpa\/test-model: cannot resolve model: unknown watchdog model/);
		await s.wd.sweep(T0 + 60001 + 999999);
		assert.equal(findCalls, 1); // still disabled for this fingerprint
		assert.equal(s.notifies.length, 1);
		// Fingerprint change (model+thinking) re-enables resolution attempts.
		s.config.model = "cpa/other-model";
		s.config.thinking = "high";
		await s.wd.sweep(T0 + 60001 + 999999);
		assert.equal(findCalls, 2);
		assert.equal(s.notifies.length, 2);
		assert.equal(s.wakes.length, 0);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("waiting_reply exempt; reply causes no instant alarm", async () => {
		let calls = 0;
		const s = makeSetup({ completeFn: async () => { calls++; return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: true }, undefined, s.cwd);
		await tick();
		assert.equal(run.status, "waiting_reply");
		// Force lastProgressAt far into the past (real-clock terms), then sweep at real now+1s:
		// waiting_reply must be exempt regardless of idle age.
		run.progress!.lastProgressAt = 1_000_000;
		await s.wd.sweep(Date.now() + 1000);
		assert.equal(calls, 0);
		s.mgr.replyRun(run.id, "go with A");
		// replyRun bumps progress to real now; sweep at real now+1s must NOT call.
		// (If the reply bump were removed, lastProgressAt stays 1_000_000 and this would call.)
		await s.wd.sweep(Date.now() + 1000);
		assert.equal(calls, 0);
		await run.donePromise;
		assert.equal(run.status, "completed");
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("dispose stops sweep, no wake after", async () => {
		let calls = 0;
		const s = makeSetup({ completeFn: async () => { calls++; return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 9_000_000;
		run.progress!.lastProgressAt = T0;
		s.wd.stop();
		await s.wd.sweep(T0 + 60001);
		assert.equal(calls, 0);
		assert.equal(s.wakes.length, 0);
		s.release.get("hang-task")?.();
		await run.donePromise;
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("model unset => disabled no-op", async () => {
		let calls = 0;
		const s = makeSetup({ config: cfg({ enabled: false, model: undefined }), completeFn: async () => { calls++; return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const T0 = 10_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 999999);
		assert.equal(calls, 0);
		assert.equal(s.wakes.length, 0);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});
});

describe("defaultComplete (fake registry, M2)", () => {
	function makeWd(fakeRegistry: Record<string, unknown>) {
		const stubMgr = { listRuns: () => [], triggerStall: () => {}, getAgentDirPath: () => undefined };
		return new Watchdog(stubMgr as never, { getRegistry: () => fakeRegistry, getConfig: () => cfg() });
	}
	function packet(over: Record<string, unknown> = {}) {
		return {
			run: {} as never, evidence: "evidence-packet", modelSpec: "cpa/test-model", thinking: "low" as const,
			signal: new AbortController().signal, timeoutMs: 12345, config: cfg(), now: 1700000000000, ...over,
		} as never;
	}
	it("find(provider,id), reasoning options, maxTokens omitted when reasoning enabled", async () => {
		const findArgs: unknown[] = [];
		let captured: { model: unknown; ctx: Record<string, unknown>; opts: Record<string, unknown> } | undefined;
		const model = { provider: "cpa", id: "test-model" };
		const fake = {
			find: (p: string, id: string) => { findArgs.push(p, id); return model; },
			hasConfiguredAuth: (p: string) => { findArgs.push(`auth:${p}`); return true; },
			streamSimple: (m: unknown, ctx: Record<string, unknown>, opts: Record<string, unknown>) => {
				captured = { model: m, ctx, opts };
				return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ verdict: "legit" }) }] }) };
			},
		};
		const wd = makeWd(fake);
		const text = await (wd as never as { defaultComplete(p: unknown): Promise<string> }).defaultComplete(packet());
		assert.match(text, /legit/);
		assert.deepEqual(findArgs, ["cpa", "test-model", "auth:cpa"]);
		assert.equal(captured!.model, model);
		assert.equal(captured!.opts.reasoning, "low");
		assert.equal(captured!.opts.maxRetries, 0);
		assert.equal(captured!.opts.timeoutMs, 12345);
		assert.equal("maxTokens" in captured!.opts, false); // M2: omitted when reasoning enabled
		assert.ok(captured!.opts.signal instanceof AbortSignal);
		const messages = captured!.ctx.messages as Array<Record<string, unknown>>;
		assert.equal(messages[0]!.role, "user");
		assert.equal(messages[0]!.timestamp, 1700000000000);
		assert.match(String(captured!.ctx.systemPrompt), /Reply with only JSON/);
		wd.stop();
	});

	it("maxTokens absent for every thinking level (off, undefined, low, high)", async () => {
		for (const thinking of ["off", undefined, "low", "high"] as const) {
			let opts: Record<string, unknown> | undefined;
			const fake = {
				find: () => ({ provider: "cpa", id: "test-model" }),
				streamSimple: (_m: unknown, _c: unknown, o: Record<string, unknown>) => { opts = o; return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "{\"verdict\":\"hang\"}" }] }) }; },
			};
			const wd = makeWd(fake);
			await (wd as never as { defaultComplete(p: unknown): Promise<string> }).defaultComplete(packet({ thinking }));
			assert.equal("maxTokens" in opts!, false, `maxTokens must be omitted (thinking=${String(thinking)})`);
			assert.equal(opts!.reasoning, thinking === "off" ? undefined : thinking, "off must not reach the adapter as a truthy level");
			wd.stop();
		}
	});

	it("unknown model / no auth are resolution errors; streamSimple not called", async () => {
		let streamCalls = 0;
		const unknownFake = { find: () => null, streamSimple: () => { streamCalls++; return { result: async () => ({}) }; } };
		const wd1 = makeWd(unknownFake);
		await assert.rejects((wd1 as never as { defaultComplete(p: unknown): Promise<string> }).defaultComplete(packet()), /unknown watchdog model/);
		wd1.stop();
		const noAuthFake = { find: () => ({ provider: "cpa", id: "test-model" }), hasConfiguredAuth: () => false, streamSimple: () => { streamCalls++; return { result: async () => ({}) }; } };
		const wd2 = makeWd(noAuthFake);
		await assert.rejects((wd2 as never as { defaultComplete(p: unknown): Promise<string> }).defaultComplete(packet()), /no configured auth/);
		wd2.stop();
		assert.equal(streamCalls, 0);
	});

	it("stopReason error/aborted/length-no-text are failures; length with text returns text", async () => {
		const mk = (result: unknown) => makeWd({ find: () => ({ provider: "cpa", id: "test-model" }), streamSimple: () => ({ result: async () => result }) });
		const call = (wd: Watchdog) => (wd as never as { defaultComplete(p: unknown): Promise<string> }).defaultComplete(packet());
		const wdErr = mk({ stopReason: "error", errorMessage: "boom", content: [] });
		await assert.rejects(call(wdErr), /boom/); wdErr.stop();
		const wdAb = mk({ stopReason: "aborted", content: [] });
		await assert.rejects(call(wdAb), /aborted/); wdAb.stop();
		const wdLen = mk({ stopReason: "length", content: [] });
		await assert.rejects(call(wdLen), /stopReason=length with no text/); wdLen.stop();
		const wdLenText = mk({ stopReason: "length", content: [{ type: "text", text: "{\"verdict\":\"legit\"}" }] });
		assert.match(await call(wdLenText), /legit/); wdLenText.stop();
	});
});

describe("mapSessionEventToProgress (1.10.0-shaped literals)", () => {
	it("table-tests the session.subscribe -> ProgressEvent mapping", () => {
		assert.deepEqual(mapSessionEventToProgress({ type: "agent_start" }), { type: "agent_start" });
		assert.deepEqual(mapSessionEventToProgress({ type: "turn_start" }), { type: "turn_start" });
		assert.deepEqual(mapSessionEventToProgress({ type: "message_start" }), { type: "message_start" });
		assert.deepEqual(mapSessionEventToProgress({ type: "agent_end" }), { type: "agent_end" });
		assert.deepEqual(mapSessionEventToProgress({ type: "turn_end" }), { type: "turn_end" });
		// tool_execution_start with nested parentToolCallId
		assert.deepEqual(
			mapSessionEventToProgress({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "sleep 1" }, parentToolCallId: "parent-9" }),
			{ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "sleep 1" }, parentToolCallId: "parent-9" },
		);
		// tool_execution_update carries cumulative partialResult through unchanged
		const partial = { content: [{ type: "text", text: "line1\nline2" }] };
		const upd = mapSessionEventToProgress({ type: "tool_execution_update", toolCallId: "tc-1", toolName: "bash", args: { command: "sleep 1" }, partialResult: partial, parentToolCallId: "parent-9" });
		assert.equal(upd!.type, "tool_execution_update");
		assert.equal(upd!.partialResult, partial);
		assert.equal(upd!.parentToolCallId, "parent-9");
		// tool_execution_end durationMs/isError/result
		assert.deepEqual(
			mapSessionEventToProgress({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", isError: true, durationMs: 4321, result: { content: [] }, parentToolCallId: "parent-9" }),
			{ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", isError: true, durationMs: 4321, result: { content: [] }, parentToolCallId: "parent-9" },
		);
		// auto_retry_start {delayMs,errorMessage} + end
		assert.deepEqual(
			mapSessionEventToProgress({ type: "auto_retry_start", attempt: 2, maxAttempts: 5, delayMs: 30000, errorMessage: "provider boom" }),
			{ type: "auto_retry_start", attempt: 2, maxAttempts: 5, delayMs: 30000, errorMessage: "provider boom" },
		);
		assert.deepEqual(mapSessionEventToProgress({ type: "auto_retry_end", success: true, attempt: 2 }), { type: "auto_retry_end", success: true, attempt: 2 });
		// compaction_start/end
		assert.deepEqual(mapSessionEventToProgress({ type: "compaction_start", reason: "threshold" }), { type: "compaction_start", reason: "threshold" });
		assert.deepEqual(mapSessionEventToProgress({ type: "compaction_end", aborted: false, willRetry: true }), { type: "compaction_end", aborted: false, willRetry: true });
		// message_update text_delta -> text; thinking_delta preserved without text
		assert.deepEqual(
			mapSessionEventToProgress({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } }),
			{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" }, text: "hello" },
		);
		const thinking = mapSessionEventToProgress({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", thinking: "pondering", delta: "pondering" } });
		assert.equal(thinking!.assistantMessageEvent!.thinking, "pondering");
		assert.equal(thinking!.text, undefined);
		// message_end uses supplied last assistant text
		assert.equal(mapSessionEventToProgress({ type: "message_end", message: { role: "assistant", content: [] } }, "final words")!.assistantText, "final words");
		// unknown / shapeless events map to null
		assert.equal(mapSessionEventToProgress({ type: "something_else" }), null);
		assert.equal(mapSessionEventToProgress(null), null);
		assert.equal(mapSessionEventToProgress({}), null);
	});
});

describe("sync early return & bounded stop", () => {
	it("sync single early-return detaches; later completion wakes", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, undefined, s.cwd);
		await tick();
		const run = s.mgr.listRuns()[0]!;
		assert.equal(run.parentBlocked, true);
		const T0 = 11_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched");
		assert.equal(run.status, "running");
		assert.equal(run.async, true);
		assert.equal(run.parentBlocked, false);
		assert.match(run.stalledReport ?? "", /<subagent-stalled/);
		assert.match(s.mgr.formatCompactResult(run), /sleep infinity/);
		// M4(a): explicit early-return note while still running.
		assert.match(syncEarlyReturnNote(run), /returned early due to a suspected stall; the child KEEPS RUNNING in the background/);
		assert.match(syncEarlyReturnNote(run), /woken on completion\. Do not relaunch a duplicate/);
		assert.equal(s.wakes.length, 0); // stall returned via tool path, not wake
		s.release.get("hang-task")?.();
		await run.donePromise;
		assert.equal(run.status, "completed");
		// M4(c): stall block cleared in finally — completion wake must not embed it.
		assert.equal(run.stalledReport, undefined);
		assert.doesNotMatch(s.mgr.formatCompactResult(run), /<subagent-stalled/);
		assert.equal(syncEarlyReturnNote(run), "");
		assert.ok(s.wakes.some((w) => w.includes("<subagent-complete")));
		assert.ok(!s.wakes.some((w) => w.includes("<subagent-complete") && w.includes("<subagent-stalled")));
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("sync parallel early-return returns finished + stall report, batch wakes later", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchParallel(
			[
				{ agent: "worker", task: "fast" },
				{ agent: "worker", task: "hang-task" },
			],
			false,
			undefined,
			s.cwd,
		);
		await tick();
		const hangRun = s.mgr.listRuns().find((r) => r.task === "hang-task")!;
		assert.ok(hangRun);
		assert.equal(hangRun.parentBlocked, true);
		const T0 = 12_000_000;
		hangRun.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched");
		const par = await launch;
		assert.equal(par.runs.length, 2);
		const text = s.mgr.formatResults(par.runs);
		assert.match(text, /fast-done/);
		assert.match(text, /<subagent-stalled/);
		assert.equal(hangRun.status, "running");
		s.release.get("hang-task")?.();
		await hangRun.donePromise;
		await tick(30);
		assert.ok(s.wakes.some((w) => w.includes("<subagent-batch-complete")));
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("bounded stop: abort never resolves => zombie text, sweep skips, completion does not flip", async () => {
		let calls = 0;
		// M3: settings.json in agentDir carries stopTimeoutMs=1000 (clamp min); stop must honor it (~1s, not 10s).
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000, completeFn: async () => { calls++; return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const started = Date.now();
		const text = await s.mgr.stopRun(run.id);
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 900 && elapsed < 3000, `stop returned at configured ~1s bound, not 10s (took ${elapsed}ms)`);
		assert.match(text, /did not acknowledge after 1s; run marked stopped \(zombie\)/);
		assert.equal(run.zombie, true);
		assert.equal(run.status, "stopped");
		const T0 = 13_000_000;
		if (run.progress) run.progress.lastProgressAt = T0;
		await s.wd.sweep(T0 + 9999999);
		assert.equal(calls, 0);
		s.release.get("hang-task")?.();
		await run.donePromise;
		assert.equal(run.status, "stopped");
		assert.ok(!s.wakes.some((w) => w.includes(`id="${run.id}"`) && w.includes("<subagent-complete")));
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("sync resume early-return detaches; later completion wakes", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		// First generation completes fast so the run is resumable.
		const first = await s.mgr.launchSingle({ agent: "worker", task: "fast", async: false }, undefined, s.cwd);
		assert.equal(first.status, "completed");
		s.wakes.length = 0;
		const resumeP = s.mgr.resumeRun(first.id, "hang-task", false, undefined, s.cwd);
		await tick();
		assert.equal(first.status, "running");
		assert.equal(first.parentBlocked, true);
		assert.equal(first.generation, 1);
		const T0 = 14_000_000;
		first.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		const raced = await Promise.race([resumeP.then(() => "resumed" as const), tick(500).then(() => "timeout" as const)]);
		assert.equal(raced, "resumed");
		assert.equal(first.status, "running");
		assert.equal(first.async, true);
		assert.match(syncEarlyReturnNote(first), /KEEPS RUNNING/);
		s.release.get("hang-task")?.();
		await first.donePromise;
		assert.equal(first.status, "completed");
		assert.match(first.output, /done:hang-task/);
		assert.ok(s.wakes.some((w) => w.includes("<subagent-complete")));
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("sync parallel with tasks queued behind maxConc reports queued count; batch wake follows (M4b)", async () => {
		const prev = process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
		process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = "1";
		try {
			const s = makeSetup({ completeFn: async () => hangJson() });
			const launch = s.mgr.launchParallel(
				[{ agent: "worker", task: "hang-task" }, { agent: "worker", task: "fast" }],
				false, undefined, s.cwd,
			);
			await tick();
			const hangRun = s.mgr.listRuns().find((r) => r.task === "hang-task")!;
			assert.ok(hangRun);
			const T0 = 15_000_000;
			hangRun.progress!.lastProgressAt = T0;
			await s.wd.sweep(T0 + 60001);
			const raced = await Promise.race([launch.then(() => "launched" as const), tick(500).then(() => "timeout" as const)]);
			assert.equal(raced, "launched");
			const par = await launch;
			assert.equal(par.runs.length, 1); // second task still queued behind maxConc=1
			assert.equal(par.queued, 1);
			const note = syncParallelEarlyReturnNote(par.groupId, par.queued, par.runs);
			assert.match(note, /1 task\(s\) still queued behind maxConc/);
			assert.match(note, new RegExp(`batch wake for group ${par.groupId}`));
			// Releasing the hang runs the queued task, then the batch wake covers the group.
			s.release.get("hang-task")?.();
			await hangRun.donePromise;
			await tick(50);
			const fastRun = s.mgr.listRuns().find((r) => r.task === "fast");
			assert.ok(fastRun);
			assert.equal(fastRun!.status, "completed");
			assert.ok(s.wakes.some((w) => w.includes("<subagent-batch-complete")));
			s.wd.stop();
			fs.rmSync(s.cwd, { recursive: true, force: true });
		} finally {
			if (prev === undefined) delete process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY; else process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = prev;
		}
	});

	it("S1: sync child asking a question returns promptly with the question; reply resumes it", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: false }, undefined, s.cwd);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched", "sync call must not hang waiting for a reply the blocked parent cannot send");
		const run = s.mgr.listRuns()[0]!;
		assert.equal(run.status, "waiting_reply");
		assert.match(run.stalledReport ?? "", /Use A or B\?/);
		assert.match(run.stalledReport ?? "", /subagent_manage\(\{ action: "reply", id: ".*"/);
		assert.match(run.pendingQuestion?.question ?? "", /Use A or B/);
		s.mgr.replyRun(run.id, "go with A");
		// S2: synchronously after the reply (before executeRun's finally can run) the
		// waiting-for-reply stall text is already cleared and not rendered while running.
		assert.equal(run.status, "running");
		assert.equal(run.stalledReport, undefined);
		assert.doesNotMatch(s.mgr.formatCompactResult(run), /waiting for a reply/);
		await run.donePromise;
		assert.equal(run.status, "completed");
		assert.match(run.output, /go with A/);
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("S1 is always-on: sync question returns early with no watchdog model and syncStallAction=notify", async () => {
		const s = makeSetup({ config: cfg({ enabled: false, model: undefined, syncStallAction: "notify" }) });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: false }, undefined, s.cwd);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched");
		const run = s.mgr.listRuns()[0]!;
		assert.equal(run.status, "waiting_reply");
		assert.match(s.mgr.formatCompactResult(run), /Use A or B\?/);
		s.mgr.replyRun(run.id, "B");
		await run.donePromise;
		assert.equal(run.status, "completed");
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("M1/Q-B: zombie resume refused while unwinding; late old-generation finish cannot corrupt the record", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000, completeFn: async () => hangJson() });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		const oldSession = run.session;
		assert.ok(oldSession);
		const stopText = await s.mgr.stopRun(run.id);
		assert.match(stopText, /zombie/);
		assert.equal(run.zombie, true);
		assert.equal(run.status, "stopped");
		assert.equal(run.session, oldSession);
		const genBefore = run.generation ?? 0;
		// Q-B: resume refuses a zombie whose old executeRun has not finished.
		await assert.rejects(s.mgr.resumeRun(run.id, "hang-task", true, undefined, s.cwd), /still unwinding a hung tool; launch a fresh run instead/);
		assert.equal(run.generation, genBefore);
		assert.equal(run.zombie, true);
		assert.equal(run.session, oldSession);
		// Belt-and-suspenders: simulate a new generation taking over the record, then
		// release the old tool. The stale executeRun must not flip status/session/wake.
		run.generation = genBefore + 1;
		const seqBefore = run.progress!.progressSeq;
		const endedBefore = run.endedAt;
		s.release.get("hang-task")?.();
		await run.donePromise;
		await tick(20);
		assert.equal(run.status, "stopped");
		assert.equal(run.endedAt, endedBefore);
		assert.equal(run.session, oldSession); // stale finally must not detach the session of record
		assert.equal(run.progress!.progressSeq, seqBefore); // stale events are no-ops
		assert.ok(!s.wakes.some((w) => w.includes("<subagent-complete")));
		// Fresh launch works afterwards.
		const fresh = await s.mgr.launchSingle({ agent: "worker", task: "fast", async: false }, undefined, s.cwd);
		assert.equal(fresh.status, "completed");
		assert.match(fresh.output, /fast-done/);
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("MF1: stopping a sync-blocked run that turns zombie returns the sync call (no parent hang, no later completion wake)", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000 });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, undefined, s.cwd);
		await tick();
		const run = s.mgr.listRuns()[0]!;
		assert.equal(run.parentBlocked, true);
		const started = Date.now();
		const stopP = s.mgr.stopRun(run.id);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(1500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched", "sync launch must return once stop marks the run zombie");
		assert.ok(Date.now() - started < 1500);
		assert.match(await stopP, /zombie/);
		assert.equal(run.zombie, true);
		assert.equal(run.status, "stopped");
		assert.equal(run.parentBlocked, false);
		assert.match(run.stalledReport ?? "", /tool did not acknowledge abort after 1s \(zombie\)/);
		assert.match(s.mgr.formatCompactResult(run), /zombie: abort requested/);
		assert.equal(syncEarlyReturnNote(run), ""); // stopped, not "keeps running"
		// When the hung tool finally returns, no misleading completion wake.
		s.release.get("hang-task")?.();
		await run.donePromise;
		await tick(20);
		assert.equal(run.status, "stopped");
		assert.ok(!s.wakes.some((w) => w.includes("<subagent-complete")));
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("MF1: sync-parallel member stopped as zombie releases the blocked group call", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000 });
		const launch = s.mgr.launchParallel([{ agent: "worker", task: "fast" }, { agent: "worker", task: "hang-task" }], false, undefined, s.cwd);
		await tick();
		const hangRun = s.mgr.listRuns().find((r) => r.task === "hang-task")!;
		assert.equal(hangRun.parentBlocked, true);
		const stopP = s.mgr.stopRun(hangRun.id);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(1500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched");
		assert.match(await stopP, /zombie/);
		const par = await launch;
		assert.equal(par.runs.length, 2);
		assert.match(s.mgr.formatResults(par.runs), /fast-done/);
		s.release.get("hang-task")?.();
		await hangRun.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("T1: zombie unwinds as current generation, then resume is allowed and completes", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000 });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		assert.match(await s.mgr.stopRun(run.id), /zombie/);
		assert.ok(run.session, "zombie still holds its session while unwinding");
		await assert.rejects(s.mgr.resumeRun(run.id, "fast", true, undefined, s.cwd), /still unwinding a hung tool/);
		assert.ok(!s.wakes.some((w) => w.includes("<subagent-complete")), "no premature completion wake before release");
		// Release WITHOUT any generation bump: the old executeRun is still current.
		const genBefore = run.generation ?? 0;
		s.release.get("hang-task")?.();
		await run.donePromise;
		await tick(20);
		assert.equal(run.generation ?? 0, genBefore);
		assert.equal(run.session, undefined, "current-generation finally clears the session");
		assert.ok(run.endedAt !== undefined);
		assert.equal(run.status, "stopped");
		assert.ok(!s.wakes.some((w) => w.includes("<subagent-complete")), "zombie unwind emits no completion wake");
		// Now resume is allowed and completes normally.
		const resumed = await s.mgr.resumeRun(run.id, "fast", false, undefined, s.cwd);
		assert.equal(resumed, run);
		assert.equal(run.generation, genBefore + 1);
		assert.equal(run.zombie, false);
		assert.equal(run.status, "completed");
		assert.match(run.output, /fast-done/);
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("stopAll is bounded in parallel (abort never resolves)", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000, completeFn: async () => hangJson() });
		const a = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		const b = await s.mgr.launchSingle({ agent: "worker", task: "second-hang", async: true }, undefined, s.cwd);
		await tick();
		const started = Date.now();
		await s.mgr.stopAll();
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 900 && elapsed < 3000, `stopAll bounded ~1s total, not per-run serial (took ${elapsed}ms)`);
		assert.equal(a.zombie, true);
		assert.equal(b.zombie, true);
		assert.equal(a.status, "stopped");
		assert.equal(b.status, "stopped");
		s.release.get("hang-task")?.(); s.release.get("second-hang")?.();
		await Promise.all([a.donePromise, b.donePromise]).catch(() => {});
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("timer lifecycle: running after launch, stopped after all runs end", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		assert.equal(s.wd.isRunning, false);
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, s.cwd);
		await tick();
		assert.equal(s.wd.isRunning, true);
		s.release.get("hang-task")?.();
		await run.donePromise;
		await tick(20);
		assert.equal(s.wd.isRunning, false); // maybeStop from executeRun finally
		s.wd.stop();
		assert.equal(s.wd.isRunning, false);
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("session_shutdown stops the watchdog before stopAll (ordering)", async () => {
		const cwd = makeTempDir("pi-lean-sub-wd-shutdown-");
		fs.writeFileSync(path.join(cwd, "settings.json"), JSON.stringify({ subagents: { watchdog: { model: "cpa/test-model", stopTimeoutMs: 1000 } } }));
		const release = new Map<string, () => void>();
		let wdRef: Watchdog | undefined;
		const abortSawWatchdogDisposed: boolean[] = [];
		const factory: ChildSessionFactory = async (input) => {
			let finalText = "";
			fs.writeFileSync(input.sessionFile, JSON.stringify({ type: "session", id: input.run.id }) + "\n", { flag: "a" });
			return {
				handle: {
					prompt: async (text) => { await new Promise<void>((r) => release.set(text, r)); finalText = `done:${text}`; },
					steer: async () => {},
					abort: async () => { abortSawWatchdogDisposed.push(wdRef?.isDisposed ?? false); },
					dispose: () => {},
				},
				getFinalText: () => finalText,
			};
		};
		const handlers = new Map<string, (ev: unknown, ctx: unknown) => Promise<void>>();
		const fakePi = {
			registerTool: () => {}, registerCommand: () => {}, registerShortcut: () => {},
			registerMessageRenderer: () => {}, sendMessage: () => {}, sendUserMessage: () => {},
			on: (ev: string, fn: (ev: unknown, ctx: unknown) => Promise<void>) => { handlers.set(ev, fn); },
		};
		const { manager, watchdog } = registerLeanSubagents(fakePi as never, { factory, agentDir: cwd, watchdog: { getConfig: () => cfg() } });
		wdRef = watchdog;
		assert.ok(watchdog);
		const run = await manager.launchSingle({ agent: "worker", task: "hang-task", async: true }, undefined, cwd);
		await tick();
		const shutdown = handlers.get("session_shutdown");
		assert.ok(shutdown, "session_shutdown handler registered");
		await shutdown({}, undefined);
		assert.equal(watchdog!.isDisposed, true);
		assert.deepEqual(abortSawWatchdogDisposed, [true]); // watchdog stopped BEFORE stopAll's abort
		assert.equal(run.status, "stopped");
		release.get("hang-task")?.();
		await run.donePromise;
		fs.rmSync(cwd, { recursive: true, force: true });
	});
});

describe("aborting a sync call (Esc)", () => {
	// hang until abort() is called, like a cooperative pi session
	const coopManager = (cwd: string, wakes: string[], prompts: string[]) => new SubagentManager({
		agentDir: cwd,
		callbacks: { onWake: (m) => { wakes.push(m); } },
		factory: async (input) => {
			fs.writeFileSync(input.sessionFile, "{}\n");
			let fail!: (e: Error) => void;
			return {
				handle: {
					prompt: (text) => { prompts.push(text); return text === "fast" ? Promise.resolve() : new Promise<void>((_r, rej) => { fail = rej; }); },
					steer: async () => {},
					abort: async () => { fail(new Error("aborted")); },
					dispose: () => {},
				},
				getFinalText: () => "ok",
			};
		},
	});

	it("stops the single, resumed, or parallel runs it waits for, cancels the queue, and sends no wake", async () => {
		const cwd = makeTempDir("pi-lean-sub-esc-");
		const wakes: string[] = [];
		const prompts: string[] = [];
		const mgr = coopManager(cwd, wakes, prompts);
		const single = new AbortController();
		const launch = mgr.launchSingle({ agent: "worker", task: "hang", async: false }, undefined, cwd, single.signal);
		await tick();
		single.abort();
		assert.equal((await launch).status, "stopped");

		const run = await launch;
		const resumed = new AbortController();
		const resume = mgr.resumeRun(run.id, "hang", false, undefined, cwd, resumed.signal);
		await tick();
		resumed.abort();
		assert.equal((await resume).status, "stopped");

		const prev = process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
		process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = "2";
		try {
			const group = new AbortController();
			const par = mgr.launchParallel([1, 2, 3].map(() => ({ agent: "worker", task: "hang" })), false, undefined, cwd, group.signal);
			await tick();
			group.abort();
			const res = await par;
			assert.deepEqual(res.runs.map((r) => r.status), ["stopped", "stopped"]);
			assert.equal(res.cancelled, 1);
		} finally {
			if (prev === undefined) delete process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY; else process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = prev;
		}
		await tick(30);
		assert.equal(prompts.length, 4);
		assert.deepEqual(wakes, []);
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("releases the call when the tool ignores abort, and leaves detached runs alone", async () => {
		const s = makeSetup({ abortNever: true });
		const stuck = new AbortController();
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, undefined, s.cwd, stuck.signal);
		await tick();
		stuck.abort();
		assert.equal((await launch).zombie, true);
		s.release.get("hang-task")?.();

		const asked = new AbortController();
		const run = await s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: false }, undefined, s.cwd, asked.signal);
		assert.equal(run.status, "waiting_reply");
		assert.match(syncEarlyReturnNote(run), /waiting for your reply/);
		assert.doesNotMatch(syncEarlyReturnNote(run), /stall/);
		const running = { ...run, status: "running" } as typeof run;
		assert.match(syncParallelEarlyReturnNote("grp-x", 1, [running, run]), /waiting for your reply/);
		assert.doesNotMatch(syncParallelEarlyReturnNote("grp-x", 1, [running, run]), /stall/);
		assert.match(syncParallelEarlyReturnNote("grp-x", 1, [running]), /suspected stall/);
		asked.abort();
		await tick();
		assert.equal(run.status, "waiting_reply", "the call already returned; aborting it later must not stop the child");
		s.mgr.replyRun(run.id, "A");
		await run.donePromise;
		assert.equal(run.status, "completed");
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});
});

describe("model failures and resume bookkeeping", () => {
	it("a run whose last model call failed is failed with its error; resume starts clean", async () => {
		const cwd = makeTempDir("pi-lean-sub-llmfail-");
		let failure: { error: string; partialText: string } | undefined = { error: "400: boom", partialText: "partial work" };
		const mgr = new SubagentManager({
			agentDir: cwd,
			factory: async (input) => {
				fs.writeFileSync(input.sessionFile, "{}\n");
				return { handle: { prompt: async () => {}, steer: async () => {}, abort: async () => {}, dispose: () => {} }, getFinalText: () => "all good", getFailure: () => failure };
			},
		});
		const run = await mgr.launchSingle({ agent: "worker", task: "t", async: false }, undefined, cwd);
		assert.equal(run.status, "failed");
		assert.match(mgr.formatCompactResult(run), /Error: 400: boom\npartial work/);
		run.startedAt -= 3_600_000;
		failure = undefined;
		await mgr.resumeRun(run.id, "again", false, undefined, cwd);
		assert.equal(run.status, "completed");
		assert.equal(run.error, undefined);
		assert.equal(run.output, "all good");
		assert.ok(run.endedAt! - run.startedAt < 60_000, "duration excludes time before the resume");
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("assistantFailure only reports failed assistant messages", () => {
		assert.equal(assistantFailure({ role: "assistant", stopReason: "error", errorMessage: "503" }), "503");
		assert.equal(assistantFailure({ role: "assistant", stopReason: "aborted" }), "model call aborted");
		assert.equal(assistantFailure({ role: "assistant", stopReason: "stop" }), undefined);
		assert.equal(assistantFailure({ role: "user" }), undefined);
	});

	it("waiting for the first token counts as the llm phase", () => {
		const mgr = new SubagentManager({ factory: makeFactory(async () => "") });
		const run = { toolCalls: 0, logFile: "/dev/null", status: "running" } as never as import("../src/types.ts").RunRecord;
		mgr.applyProgress(run, { type: "turn_start" });
		mgr.applyProgress(run, { type: "message_end", message: { role: "user", content: "hi" } });
		assert.equal(run.progress!.phase, "llm");
		mgr.applyProgress(run, { type: "message_end", message: { role: "assistant", content: [] } });
		assert.equal(run.progress!.phase, "idle");
	});
});

describe("stall report freshness", () => {
	it("a detached false alarm disappears from status once the child progresses", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, undefined, s.cwd);
		await tick();
		const run = s.mgr.listRuns()[0]!;
		const T0 = 20_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		await launch;
		assert.match(s.mgr.formatCompactResult(run), /appears stalled/);
		s.mgr.applyProgress(run, { type: "tool_execution_update", toolCallId: "tc1", toolName: "bash", partialResult: "alive" });
		assert.equal(run.status, "running");
		assert.doesNotMatch(s.mgr.formatCompactResult(run), /appears stalled/);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	const stub = (id: string) => ({ id, agent: "worker", label: id, task: "", cwd: "", status: "running", startedAt: 0, logFile: "", toolCalls: 0, progress: { phase: "llm", lastProgressAt: 0, progressSeq: 1, inFlight: new Map(), history: [], lastAssistantExcerpt: "" } }) as never as import("../src/types.ts").RunRecord;
	const NOW = 1_000_000;

	it("a report whose run moved on during a later check is dropped", async () => {
		const runs = [stub("r-moved"), stub("r-hung")];
		const wakes: string[] = [];
		const wd = new Watchdog({ listRuns: () => runs, triggerStall: () => {} }, {
			getConfig: () => cfg(),
			onWake: (m) => { wakes.push(m); },
			completeFn: async ({ run }) => { if (run.id === "r-hung") runs[0]!.progress!.progressSeq++; return hangJson(); },
		});
		await wd.sweep(NOW);
		assert.equal(wakes.length, 1);
		assert.match(wakes[0]!, /count="1"/);
		assert.match(wakes[0]!, /r-hung/);
		assert.doesNotMatch(wakes[0]!, /r-moved/);
		wd.stop();
	});

	it("a finished report does not wait for a slow later check; quick ones are combined", async () => {
		const wakes: string[] = [];
		let release!: () => void;
		let slow = true;
		const make = () => new Watchdog({ listRuns: () => [stub("r-1"), stub("r-2")], triggerStall: () => {} }, {
			getConfig: () => cfg({ checkTimeoutMs: 5000 }),
			reportBatchMs: 20,
			onWake: (m) => { wakes.push(m); },
			completeFn: async ({ run }) => { if (slow && run.id === "r-2") await new Promise<void>((r) => { release = r; }); return hangJson(); },
		});
		const wd = make();
		const sweep = wd.sweep(NOW);
		await tick(60);
		assert.equal(wakes.length, 1, "r-1 reported while r-2 is still being checked");
		assert.match(wakes[0]!, /r-1/);
		release();
		await sweep;
		assert.equal(wakes.length, 2);
		assert.doesNotMatch(wakes[1]!, /r-1/);
		wd.stop();
		slow = false;
		wakes.length = 0;
		const wd2 = make();
		await wd2.sweep(NOW);
		assert.equal(wakes.length, 1);
		assert.match(wakes[0]!, /count="2"/);
		wd2.stop();
	});
});

describe("stop vs parallel queues and session startup", () => {
	const T = (task: string) => ({ agent: "worker", task });
	const withConcurrency = async (n: number, fn: () => Promise<void>) => {
		const prev = process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
		process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = String(n);
		try { await fn(); } finally {
			if (prev === undefined) delete process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY; else process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = prev;
		}
	};
	const batchWakes = (s: Setup) => s.wakes.filter((w) => w.includes("<subagent-batch-complete"));

	for (const isAsync of [true, false]) {
		it(`zombie frees its slot: queued tasks run and one batch wake follows (async=${isAsync})`, () => withConcurrency(1, async () => {
			const s = makeSetup({ abortNever: true });
			const launch = s.mgr.launchParallel([T("hang-task"), T("fast")], isAsync, undefined, s.cwd);
			await tick();
			const hung = s.mgr.listRuns().find((r) => r.task === "hang-task")!;
			assert.match(await s.mgr.stopRun(hung.id), /zombie/);
			await launch;
			await tick(50);
			assert.equal(s.mgr.listRuns().find((r) => r.task === "fast")?.status, "completed");
			assert.equal(batchWakes(s).length, 1);
			assert.match(batchWakes(s)[0]!, /zombie: abort requested/);
			assert.match(batchWakes(s)[0]!, /fast-done/);
			s.release.get("hang-task")?.();
			await hung.donePromise;
			assert.equal(batchWakes(s).length, 1);
			fs.rmSync(s.cwd, { recursive: true, force: true });
		}));
	}

	it("sync group whose last member becomes a zombie returns a final result without a batch wake", async () => {
		const s = makeSetup({ abortNever: true });
		const launch = s.mgr.launchParallel([T("fast"), T("hang-task")], false, undefined, s.cwd);
		await tick();
		const hung = s.mgr.listRuns().find((r) => r.task === "hang-task")!;
		await s.mgr.stopRun(hung.id);
		const par = await launch;
		await tick(30);
		assert.equal(par.runs.length, 2);
		assert.equal(par.queued, 0);
		assert.equal(batchWakes(s).length, 0);
		s.release.get("hang-task")?.();
		await hung.donePromise;
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	for (const how of ["group", "all"] as const) {
		it(`stop ${how} cancels queued tasks`, () => withConcurrency(1, async () => {
			const s = makeSetup({ abortNever: true });
			const par = await s.mgr.launchParallel([T("hang-task"), T("fast"), T("fast")], true, undefined, s.cwd);
			await tick();
			assert.equal(par.queued, 2);
			if (how === "group") assert.match(await s.mgr.stopRun(par.groupId), /2 queued task\(s\) cancelled by stop; never launched/);
			else await s.mgr.stopAll();
			s.release.get("hang-task")?.();
			await tick(50);
			assert.equal(s.mgr.listRuns().length, 1, "queued tasks must not launch after stop");
			assert.equal(batchWakes(s).length, 1);
			assert.match(batchWakes(s)[0]!, /2 queued task\(s\) cancelled/);
			fs.rmSync(s.cwd, { recursive: true, force: true });
		}));
	}

	for (const isAsync of [true, false]) {
		it(`a queued task that fails to launch is reported and the rest still run (async=${isAsync})`, () => withConcurrency(1, async () => {
			const s = makeSetup({});
			// cwd is not a git repo, so worktree:true fails at launch.
			const par = await s.mgr.launchParallel([T("fast"), { ...T("fast"), worktree: true }, T("fast")], isAsync, undefined, s.cwd);
			await tick(50);
			assert.deepEqual(s.mgr.listRuns().map((r) => r.status).sort(), ["completed", "completed", "failed"]);
			const text = isAsync ? batchWakes(s)[0]! : s.mgr.formatResults(par.runs);
			assert.equal(batchWakes(s).length, isAsync ? 1 : 0);
			assert.match(text, /launch failed: worktree:true requires a git repository/);
			assert.equal(text.match(/fast-done/g)?.length, 2);
			fs.rmSync(s.cwd, { recursive: true, force: true });
		}));
	}

	it("launch failure after a sync batch detached still produces the batch wake", () => withConcurrency(1, async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchParallel([T("hang-task"), { ...T("fast"), worktree: true }], false, undefined, s.cwd);
		await tick();
		const T0 = 21_000_000;
		s.mgr.listRuns()[0]!.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal((await launch).queued, 1);
		s.release.get("hang-task")?.();
		await tick(50);
		assert.equal(batchWakes(s).length, 1);
		assert.match(batchWakes(s)[0]!, /launch failed/);
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	}));

	it("an unknown agent anywhere in the batch rejects before anything launches", async () => {
		const s = makeSetup({});
		await assert.rejects(s.mgr.launchParallel([T("fast"), { agent: "nope", task: "x" }], true, undefined, s.cwd), /Unknown agent "nope"/);
		assert.equal(s.mgr.listRuns().length, 0);
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("cleanup refuses a zombie's worktree until its tool exits", async () => {
		const s = makeSetup({ abortNever: true });
		const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: s.cwd, stdio: "ignore" });
		git("init"); git("commit", "--allow-empty", "-m", "init");
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true, worktree: true }, undefined, s.cwd);
		await tick();
		assert.match(await s.mgr.stopRun(run.id), /zombie/);
		assert.throws(() => s.mgr.cleanupRunWorktree(run.id), /tool has not exited/);
		assert.ok(fs.existsSync(run.worktree!.path));
		s.release.get("hang-task")?.();
		await run.donePromise;
		assert.match(s.mgr.formatCompactResult(run), /hung tool has since exited/);
		assert.match(s.mgr.cleanupRunWorktree(run.id), /Removed worktree/);
		assert.equal(fs.existsSync(run.worktree!.path), false);
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	const startupManager = (cwd: string, gate: Promise<void>) => {
		fs.writeFileSync(path.join(cwd, "settings.json"), JSON.stringify({ subagents: { watchdog: { stopTimeoutMs: 1000 } } }));
		const seen = { prompts: 0, disposed: 0 };
		const mgr = new SubagentManager({
			agentDir: cwd,
			factory: async (input) => {
				fs.writeFileSync(input.sessionFile, "{}\n");
				await gate;
				return { handle: { prompt: async () => { seen.prompts++; }, steer: async () => {}, abort: async () => {}, dispose: () => { seen.disposed++; } }, getFinalText: () => "x" };
			},
		});
		return { mgr, seen };
	};

	it("stop during session creation never starts the prompt", async () => {
		const cwd = makeTempDir("pi-lean-sub-startup-");
		const { mgr, seen } = startupManager(cwd, tick(50));
		const run = await mgr.launchSingle({ agent: "worker", task: "t", async: true }, undefined, cwd);
		assert.match(await mgr.stopRun(run.id), /^Stopped/);
		await run.donePromise;
		assert.deepEqual(seen, { prompts: 0, disposed: 1 });
		assert.equal(run.status, "stopped");
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("hung session creation: stop is bounded, releases a sync caller, and refuses resume until unwound", async () => {
		const cwd = makeTempDir("pi-lean-sub-startup-");
		let open!: () => void;
		const { mgr, seen } = startupManager(cwd, new Promise<void>((r) => { open = r; }));
		const launch = mgr.launchSingle({ agent: "worker", task: "t", async: false }, undefined, cwd);
		await tick();
		const run = mgr.listRuns()[0]!;
		assert.match(await mgr.stopRun(run.id), /zombie/);
		assert.equal(await launch, run);
		await assert.rejects(mgr.resumeRun(run.id, "again", true, undefined, cwd), /still unwinding/);
		open();
		await run.donePromise;
		assert.deepEqual(seen, { prompts: 0, disposed: 1 });
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("stop during prompt preflight aborts again when the agent loop starts", async () => {
		const cwd = makeTempDir("pi-lean-sub-preflight-");
		let aborts = 0;
		let abortedInLoop = false;
		const mgr = new SubagentManager({
			agentDir: cwd,
			factory: async (input) => {
				let looping = false;
				return {
					handle: {
						prompt: async () => { await tick(40); looping = true; input.onProgress?.({ type: "agent_start" }); },
						steer: async () => {},
						abort: async () => { aborts++; if (looping) abortedInLoop = true; },
						dispose: () => {},
					},
					getFinalText: () => "x",
				};
			},
		});
		const run = await mgr.launchSingle({ agent: "worker", task: "t", async: true }, undefined, cwd);
		await tick();
		await mgr.stopRun(run.id);
		await run.donePromise;
		assert.equal(aborts, 2);
		assert.equal(abortedInLoop, true);
		assert.equal(run.status, "stopped");
		fs.rmSync(cwd, { recursive: true, force: true });
	});
});

describe("settings saves never wipe an unreadable settings.json", () => {
	it("refuses invalid JSON and non-objects, leaving the file untouched", () => {
		const tmp = makeTempDir("pi-lean-sub-badsettings-");
		const file = path.join(tmp, "settings.json");
		for (const bad of ['{ "theme": "dark", // note\n "packages": ["a"], }', "[1]"]) {
			fs.writeFileSync(file, bad);
			assert.throws(() => saveWatchdogConfig({ model: "cpa/x" }, tmp), /Settings not saved/);
			assert.throws(() => saveAgentOverride("worker", { model: "cpa/x" }, tmp), /Settings not saved/);
			assert.equal(fs.readFileSync(file, "utf8"), bad);
			const wd = new Watchdog({ listRuns: () => [], triggerStall: () => {} }, { getConfig: () => loadWatchdogConfig(tmp) });
			assert.match(formatWatchdogState(wd.getState()), /^watchdog: disabled \(.*settings\.json is not /, "status names the broken file, not a missing model");
			wd.stop();
		}
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("still starts fresh for a missing or empty file", () => {
		const tmp = makeTempDir("pi-lean-sub-nosettings-");
		assert.equal(saveWatchdogConfig({ model: "cpa/x" }, tmp).model, "cpa/x");
		fs.writeFileSync(path.join(tmp, "settings.json"), "");
		assert.equal(saveWatchdogConfig({ model: "cpa/y" }, tmp).model, "cpa/y");
		fs.rmSync(tmp, { recursive: true, force: true });
	});
});

describe("watchdog state surfaces (S4)", () => {
	it("getState/formatWatchdogState: active, no model, enabled:false, shut down", () => {
		let config = cfg();
		const stubMgr = { listRuns: () => [], triggerStall: () => {} };
		const wd = new Watchdog(stubMgr as never, { getConfig: () => config });
		assert.equal(formatWatchdogState(wd.getState()), "watchdog: active (cpa/test-model)");
		config = cfg({ enabled: false, model: undefined });
		assert.equal(formatWatchdogState(wd.getState()), "watchdog: disabled (no model configured)");
		config = cfg({ enabled: false });
		assert.equal(formatWatchdogState(wd.getState()), "watchdog: disabled (cpa/test-model: enabled: false in settings)");
		wd.stop();
		assert.equal(formatWatchdogState(wd.getState()), "watchdog: disabled (shut down)");
	});

	it("subagent_manage status and list include one watchdog line", async () => {
		const cwd = makeTempDir("pi-lean-sub-wd-surface-");
		const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
		const fakePi = {
			registerTool: (t: { name: string; execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> }) => { tools.set(t.name, t); },
			registerCommand: () => {}, registerShortcut: () => {}, registerMessageRenderer: () => {},
			sendMessage: () => {}, sendUserMessage: () => {}, on: () => {},
		};
		let config = cfg({ enabled: false, model: undefined });
		const { manager, watchdog } = registerLeanSubagents(fakePi as never, {
			factory: makeFactory(async () => "ok"),
			agentDir: cwd,
			watchdog: { getConfig: () => config },
		});
		const ctx = { cwd, hasUI: false, modelRegistry: undefined };
		const manage = tools.get("subagent_manage")!;
		const call = async (params: Record<string, unknown>) => (await manage.execute("tc", params, undefined, undefined, ctx)).content[0]!.text;
		const status0 = await call({ action: "status" });
		assert.match(status0, /No subagent runs in this session\.\nwatchdog: disabled \(no model configured\)$/);
		config = cfg();
		const run = await manager.launchSingle({ agent: "worker", task: "t", async: false }, undefined, cwd);
		const statusId = await call({ action: "status", id: run.id });
		assert.match(statusId, /\nwatchdog: active \(cpa\/test-model\)$/);
		assert.equal((statusId.match(/watchdog:/g) ?? []).length, 1);
		const list = await call({ action: "list" });
		assert.match(list, /\n\nwatchdog: active \(cpa\/test-model\)$/);
		watchdog?.stop();
		fs.rmSync(cwd, { recursive: true, force: true });
	});
});

describe("watchdog settings TUI rows & save", () => {
	it("formatWatchdogSettingsRows: 3 rows in order, seconds not ms, tips", () => {
		const rows = formatWatchdogSettingsRows(cfg({ model: "cpa/x", toolIdleMs: 180000, llmIdleMs: 600000 }));
		assert.equal(rows.length, 3);
		assert.deepEqual(rows.map((r) => r.id), ["model", "toolIdle", "llmIdle"]);
		assert.match(rows[0]!.label, /Watchdog model: cpa\/x/);
		assert.match(rows[1]!.label, /Tool idle: 180s/);
		assert.doesNotMatch(rows[1]!.label, /180000/);
		assert.match(rows[2]!.label, /LLM idle: 600s/);
		assert.match(rows[0]!.tip, /hung.*watchdog off/);
		assert.match(rows[1]!.tip, /No tool progress.*watchdog model/);
		assert.match(rows[2]!.tip, /LLM\/compaction quiet.*watchdog model/);
		for (const r of rows) assert.ok(r.tip.trim().length > 0);
		const off = formatWatchdogSettingsRows(cfg({ enabled: false, model: undefined }));
		assert.match(off[0]!.label, /\(disabled \u2014 no model\)/);
	});

	it("saveWatchdogConfig round-trip: set, seconds semantics, clear model, preserves other keys", () => {
		const tmp = makeTempDir("pi-lean-sub-wdsave-");
		try {
			fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ packages: ["pkg-a"], theme: "dark", subagents: { agentOverrides: { worker: { model: "cpa/w" } }, watchdog: { thinking: "low", checkTimeoutMs: 45000 } } }));
			let c = saveWatchdogConfig({ model: "cpa/x", toolIdleMs: 180000 }, tmp);
			assert.equal(c.enabled, true);
			assert.equal(c.model, "cpa/x");
			assert.equal(c.toolIdleMs, 180000);
			assert.equal(loadWatchdogConfig(tmp).toolIdleMs, 180000);
			// seconds semantics: caller passes sec*1000
			c = saveWatchdogConfig({ toolIdleMs: 240 * 1000, llmIdleMs: 900 * 1000 }, tmp);
			assert.equal(c.toolIdleMs, 240000);
			assert.equal(c.llmIdleMs, 900000);
			assert.equal(c.model, "cpa/x"); // preserved
			// clear model with undefined -> disabled, other watchdog keys preserved
			c = saveWatchdogConfig({ model: undefined }, tmp);
			assert.equal(c.enabled, false);
			assert.equal(c.model, undefined);
			assert.equal(c.toolIdleMs, 240000);
			assert.equal(c.llmIdleMs, 900000);
			const raw = JSON.parse(fs.readFileSync(path.join(tmp, "settings.json"), "utf8"));
			assert.equal("model" in raw.subagents.watchdog, false);
			assert.equal(raw.subagents.watchdog.toolIdleMs, 240000);
			assert.equal(raw.subagents.watchdog.thinking, "low");
			assert.equal(raw.subagents.watchdog.checkTimeoutMs, 45000);
			assert.deepEqual(raw.packages, ["pkg-a"]);
			assert.equal(raw.theme, "dark");
			assert.deepEqual(raw.subagents.agentOverrides, { worker: { model: "cpa/w" } });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	const tuiCtx = (cwd: string, answers: { custom?: unknown[]; select?: (string | undefined)[]; input?: string[] }) => {
		const notifies: string[] = [];
		const model = { provider: "cpa", id: "x", reasoning: false, maxTokens: 8192 };
		const ctx = {
			cwd, hasUI: true, model,
			modelRegistry: { getAvailable: () => [model], getAll: () => [model], find: () => model },
			ui: {
				notify: (m: string, t?: string) => { notifies.push(`${t}:${m}`); },
				custom: async () => answers.custom?.shift(),
				select: async (_t: string, items: string[]) => { const want = answers.select?.shift(); return want && items.find((i) => i.includes(want)); },
				input: async () => answers.input?.shift(),
			},
		};
		return { ctx: ctx as never, notifies };
	};

	it("picking a model turns on a watchdog left at enabled: false, and the row shows that state", async () => {
		const tmp = makeTempDir("pi-lean-sub-wdenable-");
		const file = path.join(tmp, "settings.json");
		fs.writeFileSync(file, JSON.stringify({ subagents: { watchdog: { model: "cpa/old", enabled: false } } }));
		assert.match(formatWatchdogSettingsRows(loadWatchdogConfig(tmp))[0]!.label, /cpa\/old \(off \u2014 enabled: false\)/);
		const { ctx, notifies } = tuiCtx(tmp, { custom: ["model", "cpa/x"] });
		await openWatchdogConfigTui(ctx, tmp);
		const c = loadWatchdogConfig(tmp);
		assert.equal(c.enabled, true);
		assert.equal(c.model, "cpa/x");
		assert.deepEqual(notifies, ["info:\u266a updated -> cpa/x"]);
		assert.doesNotMatch(formatWatchdogSettingsRows(c)[0]!.label, /off/);
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("both TUIs show an error, not success, when settings.json is invalid", async () => {
		const tmp = makeTempDir("pi-lean-sub-tuibad-");
		const file = path.join(tmp, "settings.json");
		const bad = '{ "theme": "dark", }';
		fs.writeFileSync(file, bad);
		const wd = tuiCtx(tmp, { custom: ["toolIdle", "model", "cpa/x"], input: ["120"] });
		await openWatchdogConfigTui(wd.ctx, tmp);
		const models = tuiCtx(tmp, { select: ["worker", "Disable agent"] });
		await openModelConfigTui(models.ctx, tmp);
		assert.equal(wd.notifies.length, 2);
		assert.equal(models.notifies.length, 1);
		for (const n of [...wd.notifies, ...models.notifies]) assert.match(n, /^error:Settings not saved: .*not valid JSON/);
		assert.equal(fs.readFileSync(file, "utf8"), bad);
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("openWatchdogConfigTui without UI notifies warning", async () => {
		const notifies: string[] = [];
		const ctx = { hasUI: false, ui: { notify: (m: string, t?: string) => notifies.push(`${t}:${m}`) } };
		await openWatchdogConfigTui(ctx as never);
		assert.equal(notifies.length, 1);
		assert.match(notifies[0]!, /warning:.*requires interactive UI/);
	});
});

