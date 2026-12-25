import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadWatchdogConfig } from "../src/agents.ts";
import { registerLeanSubagents } from "../src/index.ts";
import type { ChildSessionFactory } from "../src/child-session.ts";
import { formatCompactResult, formatStallReport } from "../src/format.ts";
import { applyProgress } from "../src/progress.ts";
import { formatWatchdogState, Watchdog } from "../src/watchdog.ts";
import { makeTempDir, tick, cfg, makeFactory, makeSetup, hangJson } from "./helpers.ts";

describe("watchdog config loader", () => {
	it("clamps values, defaults thresholds, disabled without model", () => {
		const tmp = makeTempDir("pi-lean-sub-wdcfg-");
		let c = loadWatchdogConfig(tmp);
		assert.equal(c.enabled, false);
		assert.equal(c.stopTimeoutMs, 10000); // readable/defaulted even when watchdog disabled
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
		// one stopTimeoutMs range, 1000..60000 ms, applied in the loader.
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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
		assert.match(formatCompactResult(run), /phase=tool/);
		assert.match(formatCompactResult(run), /in-flight: bash/);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
		await tick();
		const T0 = 3_000_000;
		run.progress!.lastProgressAt = T0;
		const sweepP = s.wd.sweep(T0 + 60001);
		await tick(5);
		applyProgress(run, { type: "tool_execution_update", toolCallId: "tc1", toolName: "bash", partialResult: { content: [{ type: "text", text: "progress!" }] } });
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "par-tools", async: true }, s.cwd);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "retry-task", async: true }, s.cwd);
		await tick();
		assert.equal(run.progress!.phase, "retry_backoff");
		const quiet = run.progress!.quietUntil!;
		await s.wd.sweep(quiet - 1);
		assert.equal(calls, 0);
		// no check at quiet+1; a check is only possible after quietUntil + llmIdleMs.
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "compact-task", async: true }, s.cwd);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
		await tick();
		const T0 = 6_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal(calls, 2); // initial + one retry within the 1st check
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 0); // not yet: needs 2 consecutive failed checks
		await s.wd.sweep(T0 + 60001 + 30000);
		assert.equal(calls, 4); // 2nd failed check (2 attempts)
		assert.equal(s.wakes.length, 0); // NO raw-evidence wake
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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

	it("parsed verdict:unknown is NOT a failure: recheck at toolIdle/2, 2nd unknown reports", async () => {
		let calls = 0;
		const s = makeSetup({ completeFn: async () => { calls++; return JSON.stringify({ verdict: "unknown", evidence: "cannot tell" }); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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
		assert.match(s.wakes[0]!, /suggested: the watchdog could not tell/);
		assert.equal(s.notifies.length, 0);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("model resolution failure: notify once + disable until fingerprint changes, no calls/wakes", async () => {
		let findCalls = 0;
		let streamCalls = 0;
		const fakeRegistry = {
			find: () => { findCalls++; return undefined; },
			streamSimple: () => { streamCalls++; throw new Error("must not be called"); },
		};
		const s = makeSetup({ getRegistry: () => fakeRegistry });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
		await tick();
		const T0 = 7_800_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		assert.equal(findCalls, 1);
		assert.equal(streamCalls, 0);
		assert.equal(s.wakes.length, 0);
		assert.equal(s.notifies.length, 1);
		assert.match(s.notifies[0]!, /Watchdog disabled.*unknown watchdog model/);
		// state surfaces the disable reason.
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: true }, s.cwd);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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

describe("defaultComplete (fake registry)", () => {
	function makeWd(fakeRegistry: Record<string, unknown>) {
		const stubMgr = { listRuns: () => [], detachFromParent: () => {} };
		return new Watchdog(stubMgr as never, { getRegistry: () => ({ hasConfiguredAuth: () => true, ...fakeRegistry }) as never, getConfig: () => cfg() });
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
			hasConfiguredAuth: (m: { provider: string }) => { findArgs.push(`auth:${m.provider}`); return true; },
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
		assert.equal("maxTokens" in captured!.opts, false); // omitted when reasoning enabled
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

const stub = (id: string) => ({ id, agent: "worker", label: id, task: "", cwd: "", status: "running", startedAt: 0, logFile: "", toolCalls: 0, progress: { phase: "llm", lastProgressAt: 0, progressSeq: 1, inFlight: new Map(), history: [], lastAssistantExcerpt: "" } }) as never as import("../src/types.ts").RunRecord;

describe("stall report freshness", () => {
	it("a detached false alarm disappears from status once the child progresses", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, s.cwd);
		await tick();
		const run = s.mgr.listRuns()[0]!;
		const T0 = 20_000_000;
		run.progress!.lastProgressAt = T0;
		await s.wd.sweep(T0 + 60001);
		await launch;
		assert.match(formatCompactResult(run), /appears stalled/);
		applyProgress(run, { type: "tool_execution_update", toolCallId: "tc1", toolName: "bash", partialResult: "alive" });
		assert.equal(run.status, "running");
		assert.doesNotMatch(formatCompactResult(run), /appears stalled/);
		s.release.get("hang-task")?.();
		await run.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	const NOW = 1_000_000;

	it("a report whose run moved on during a later check is dropped", async () => {
		const runs = [stub("r-moved"), stub("r-hung")];
		const wakes: string[] = [];
		const wd = new Watchdog({ listRuns: () => runs, detachFromParent: () => {} }, {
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
		const make = () => new Watchdog({ listRuns: () => [stub("r-1"), stub("r-2")], detachFromParent: () => {} }, {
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

describe("stall report next steps", () => {
	const report = (...tools: string[]) => {
		const run = stub("r-1");
		tools.forEach((toolName, i) => applyProgress(run, { type: "tool_execution_start", toolCallId: `tc${i}`, toolName, args: { command: "go test ./..." } }));
		return formatStallReport(run);
	};

	it("bash in flight: steer, then kill by PID, with stop + resume as the fallback", () => {
		for (const text of [report("bash"), report("web_search", "bash")]) {
			assert.match(text, /action: "steer", id: "r-1"[\s\S]*kill only the hung process, by PID[\s\S]*stop \(bounded\), then resume/);
		}
	});

	it("no bash in flight: stop + resume only", () => {
		for (const text of [report(), report("web_search")]) {
			assert.match(text, /stop is bounded, then resume if needed/);
			assert.doesNotMatch(text, /steer|PID/);
		}
	});
});

describe("watchdog state surfaces", () => {
	it("getState/formatWatchdogState: active, no model, enabled:false, shut down", () => {
		let config = cfg();
		const stubMgr = { listRuns: () => [], detachFromParent: () => {} };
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
		const run = await manager.launchSingle({ agent: "worker", task: "t", async: false }, cwd);
		const statusId = await call({ action: "status", id: run.id });
		assert.match(statusId, /\nwatchdog: active \(cpa\/test-model\)$/);
		assert.equal((statusId.match(/watchdog:/g) ?? []).length, 1);
		const list = await call({ action: "list" });
		assert.match(list, /\n\nwatchdog: active \(cpa\/test-model\)$/);
		watchdog?.stop();
		fs.rmSync(cwd, { recursive: true, force: true });
	});
});
