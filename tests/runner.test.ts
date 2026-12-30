import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { registerLeanSubagents } from "../src/index.ts";
import { assistantFailure, childAppendSystemPrompt, childSystemPrompt, type ChildSessionFactory } from "../src/child-session.ts";
import { formatCompactResult, formatResults, syncEarlyReturnNote, syncParallelEarlyReturnNote } from "../src/format.ts";
import { applyProgress } from "../src/progress.ts";
import { SubagentManager } from "../src/runner.ts";
import { Watchdog } from "../src/watchdog.ts";
import { makeTempDir, tick, cfg, makeSetup, hangJson, type Setup } from "./helpers.ts";

describe("sync early return & bounded stop", () => {
	it("sync single early-return detaches; later completion wakes", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, s.cwd);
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
		assert.match(formatCompactResult(run), /sleep infinity/);
		// explicit early-return note while still running.
		assert.match(syncEarlyReturnNote(run), /returned early due to a suspected stall; the child KEEPS RUNNING in the background/);
		assert.match(syncEarlyReturnNote(run), /woken on completion\. Do not relaunch a duplicate/);
		assert.equal(s.wakes.length, 0); // stall returned via tool path, not wake
		s.release.get("hang-task")?.();
		await run.donePromise;
		assert.equal(run.status, "completed");
		// stall block cleared in finally — completion wake must not embed it.
		assert.equal(run.stalledReport, undefined);
		assert.doesNotMatch(formatCompactResult(run), /<subagent-stalled/);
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
		const text = formatResults(par.runs);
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
		// settings.json in agentDir carries stopTimeoutMs=1000 (clamp min); stop must honor it (~1s, not 10s).
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000, completeFn: async () => { calls++; return hangJson(); } });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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
		const first = await s.mgr.launchSingle({ agent: "worker", task: "fast", async: false }, s.cwd);
		assert.equal(first.status, "completed");
		s.wakes.length = 0;
		const resumeP = s.mgr.resumeRun(first.id, "hang-task", false, s.cwd);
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

	it("sync parallel with tasks queued behind maxConc reports queued count; batch wake follows", async () => {
		const prev = process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
		process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = "1";
		try {
			const s = makeSetup({ completeFn: async () => hangJson() });
			const launch = s.mgr.launchParallel(
				[{ agent: "worker", task: "hang-task" }, { agent: "worker", task: "fast" }],
				false, s.cwd,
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

	it("sync child asking a question returns promptly with the question; reply resumes it", async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: false }, s.cwd);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched", "sync call must not hang waiting for a reply the blocked parent cannot send");
		const run = s.mgr.listRuns()[0]!;
		assert.equal(run.status, "waiting_reply");
		assert.match(formatCompactResult(run), /Use A or B\?/);
		assert.match(formatCompactResult(run), /subagent_manage\(\{ action: "reply", id: ".*"/);
		assert.match(run.pendingQuestion?.question ?? "", /Use A or B/);
		s.mgr.replyRun(run.id, "go with A");
		// synchronously after the reply (before executeRun's finally can run) the
		// waiting-for-reply stall text is already cleared and not rendered while running.
		assert.equal(run.status, "running");
		assert.equal(run.stalledReport, undefined);
		assert.doesNotMatch(formatCompactResult(run), /waiting for a reply/);
		await run.donePromise;
		assert.equal(run.status, "completed");
		assert.match(run.output, /go with A/);
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("sync question returns early with no watchdog model and syncStallAction=notify", async () => {
		const s = makeSetup({ config: cfg({ enabled: false, model: undefined, syncStallAction: "notify" }) });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: false }, s.cwd);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched");
		const run = s.mgr.listRuns()[0]!;
		assert.equal(run.status, "waiting_reply");
		assert.match(formatCompactResult(run), /Use A or B\?/);
		s.mgr.replyRun(run.id, "B");
		await run.donePromise;
		assert.equal(run.status, "completed");
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("zombie resume refused while unwinding; late old-generation finish cannot corrupt the record", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000, completeFn: async () => hangJson() });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
		await tick();
		const oldSession = run.session;
		assert.ok(oldSession);
		const stopText = await s.mgr.stopRun(run.id);
		assert.match(stopText, /zombie/);
		assert.equal(run.zombie, true);
		assert.equal(run.status, "stopped");
		assert.equal(run.session, oldSession);
		const genBefore = run.generation ?? 0;
		// resume refuses a zombie whose old executeRun has not finished.
		await assert.rejects(s.mgr.resumeRun(run.id, "hang-task", true, s.cwd), /still unwinding a hung tool; launch a fresh run instead/);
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
		const fresh = await s.mgr.launchSingle({ agent: "worker", task: "fast", async: false }, s.cwd);
		assert.equal(fresh.status, "completed");
		assert.match(fresh.output, /fast-done/);
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("stopping a sync-blocked run that turns zombie returns the sync call (no parent hang, no later completion wake)", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000 });
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, s.cwd);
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
		assert.match(formatCompactResult(run), /zombie: abort requested/);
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

	it("sync-parallel member stopped as zombie releases the blocked group call", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000 });
		const launch = s.mgr.launchParallel([{ agent: "worker", task: "fast" }, { agent: "worker", task: "hang-task" }], false, s.cwd);
		await tick();
		const hangRun = s.mgr.listRuns().find((r) => r.task === "hang-task")!;
		assert.equal(hangRun.parentBlocked, true);
		const stopP = s.mgr.stopRun(hangRun.id);
		const raced = await Promise.race([launch.then(() => "launched" as const), tick(1500).then(() => "timeout" as const)]);
		assert.equal(raced, "launched");
		assert.match(await stopP, /zombie/);
		const par = await launch;
		assert.equal(par.runs.length, 2);
		assert.match(formatResults(par.runs), /fast-done/);
		s.release.get("hang-task")?.();
		await hangRun.donePromise;
		s.wd.stop();
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("zombie unwinds as current generation, then resume is allowed and completes", async () => {
		const s = makeSetup({ abortNever: true, stopTimeoutMs: 1000 });
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
		await tick();
		assert.match(await s.mgr.stopRun(run.id), /zombie/);
		assert.ok(run.session, "zombie still holds its session while unwinding");
		await assert.rejects(s.mgr.resumeRun(run.id, "fast", true, s.cwd), /still unwinding a hung tool/);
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
		const resumed = await s.mgr.resumeRun(run.id, "fast", false, s.cwd);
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
		const a = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
		const b = await s.mgr.launchSingle({ agent: "worker", task: "second-hang", async: true }, s.cwd);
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
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true }, s.cwd);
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
		const run = await manager.launchSingle({ agent: "worker", task: "hang-task", async: true }, cwd);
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
		const launch = mgr.launchSingle({ agent: "worker", task: "hang", async: false }, cwd, single.signal);
		await tick();
		single.abort();
		assert.equal((await launch).status, "stopped");

		const run = await launch;
		const resumed = new AbortController();
		const resume = mgr.resumeRun(run.id, "hang", false, cwd, resumed.signal);
		await tick();
		resumed.abort();
		assert.equal((await resume).status, "stopped");

		const prev = process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
		process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = "2";
		try {
			const group = new AbortController();
			const par = mgr.launchParallel([1, 2, 3].map(() => ({ agent: "worker", task: "hang" })), false, cwd, group.signal);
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
		const launch = s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: false }, s.cwd, stuck.signal);
		await tick();
		stuck.abort();
		assert.equal((await launch).zombie, true);
		s.release.get("hang-task")?.();

		const asked = new AbortController();
		const run = await s.mgr.launchSingle({ agent: "worker", task: "ask-question", async: false }, s.cwd, asked.signal);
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
		const run = await mgr.launchSingle({ agent: "worker", task: "t", async: false }, cwd);
		assert.equal(run.status, "failed");
		assert.match(formatCompactResult(run), /Error: 400: boom\npartial work/);
		run.startedAt -= 3_600_000;
		failure = undefined;
		await mgr.resumeRun(run.id, "again", false, cwd);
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

	it("childSystemPrompt keeps an empty prompt unset; append adds the harness notes", () => {
		assert.equal(childSystemPrompt("You are custom."), "You are custom.");
		assert.equal(childSystemPrompt(""), undefined);
		const appended = childAppendSystemPrompt(["pi appends this"]).join("\n");
		assert.match(appended, /^pi appends this\n.*run concurrently/);
		assert.match(appended, /Change only what the task asks; report other problems instead of fixing them\./);
	});

	it("waiting for the first token counts as the llm phase", () => {
		const run = { toolCalls: 0, logFile: "/dev/null", status: "running" } as never as import("../src/types.ts").RunRecord;
		applyProgress(run, { type: "turn_start" });
		applyProgress(run, { type: "message_end", message: { role: "user", content: "hi" } });
		assert.equal(run.progress!.phase, "llm");
		applyProgress(run, { type: "message_end", message: { role: "assistant", content: [] } });
		assert.equal(run.progress!.phase, "idle");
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
			const launch = s.mgr.launchParallel([T("hang-task"), T("fast")], isAsync, s.cwd);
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
		const launch = s.mgr.launchParallel([T("fast"), T("hang-task")], false, s.cwd);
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
			const par = await s.mgr.launchParallel([T("hang-task"), T("fast"), T("fast")], true, s.cwd);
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
			const par = await s.mgr.launchParallel([T("fast"), { ...T("fast"), worktree: true }, T("fast")], isAsync, s.cwd);
			await tick(50);
			assert.deepEqual(s.mgr.listRuns().map((r) => r.status).sort(), ["completed", "completed", "failed"]);
			const text = isAsync ? batchWakes(s)[0]! : formatResults(par.runs);
			assert.equal(batchWakes(s).length, isAsync ? 1 : 0);
			assert.match(text, /launch failed: worktree:true requires a git repository/);
			assert.equal(text.match(/fast-done/g)?.length, 2);
			fs.rmSync(s.cwd, { recursive: true, force: true });
		}));
	}

	it("launch failure after a sync batch detached still produces the batch wake", () => withConcurrency(1, async () => {
		const s = makeSetup({ completeFn: async () => hangJson() });
		const launch = s.mgr.launchParallel([T("hang-task"), { ...T("fast"), worktree: true }], false, s.cwd);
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
		await assert.rejects(s.mgr.launchParallel([T("fast"), { agent: "nope", task: "x" }], true, s.cwd), /Unknown agent "nope"/);
		assert.equal(s.mgr.listRuns().length, 0);
		fs.rmSync(s.cwd, { recursive: true, force: true });
	});

	it("cleanup refuses a zombie's worktree until its tool exits", async () => {
		const s = makeSetup({ abortNever: true });
		const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: s.cwd, stdio: "ignore" });
		git("init"); git("commit", "--allow-empty", "-m", "init");
		const run = await s.mgr.launchSingle({ agent: "worker", task: "hang-task", async: true, worktree: true }, s.cwd);
		await tick();
		assert.match(await s.mgr.stopRun(run.id), /zombie/);
		assert.throws(() => s.mgr.cleanupRunWorktree(run.id), /tool has not exited/);
		assert.ok(fs.existsSync(run.worktree!.path));
		s.release.get("hang-task")?.();
		await run.donePromise;
		assert.match(formatCompactResult(run), /hung tool has since exited/);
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
		const run = await mgr.launchSingle({ agent: "worker", task: "t", async: true }, cwd);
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
		const launch = mgr.launchSingle({ agent: "worker", task: "t", async: false }, cwd);
		await tick();
		const run = mgr.listRuns()[0]!;
		assert.match(await mgr.stopRun(run.id), /zombie/);
		assert.equal(await launch, run);
		await assert.rejects(mgr.resumeRun(run.id, "again", true, cwd), /still unwinding/);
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
		const run = await mgr.launchSingle({ agent: "worker", task: "t", async: true }, cwd);
		await tick();
		await mgr.stopRun(run.id);
		await run.donePromise;
		assert.equal(aborts, 2);
		assert.equal(abortedInLoop, true);
		assert.equal(run.status, "stopped");
		fs.rmSync(cwd, { recursive: true, force: true });
	});
});
