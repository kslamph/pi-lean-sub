import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ChildSessionFactory } from "../src/child-session.ts";
import { registerLeanSubagents } from "../src/index.ts";
import { claimAfterReload, parkForReload } from "../src/reload.ts";
import type { WatchdogOptions } from "../src/watchdog.ts";
import { cfg, hangBehavior, hangJson, makeFactory, makeTempDir, tick } from "./helpers.ts";

type Handler = (ev: unknown, ctx: unknown) => unknown;

describe("subagents survive /reload", () => {
	let cwd: string;
	let release: Map<string, () => void>;
	let factory: ChildSessionFactory;
	/** Parent ctx each child was launched with. */
	let launchedWith: Map<string, unknown>;
	let prevConcurrency: string | undefined;

	beforeEach(() => {
		cwd = makeTempDir("pi-lean-sub-reload-");
		fs.writeFileSync(path.join(cwd, "settings.json"), JSON.stringify({ subagents: { watchdog: { stopTimeoutMs: 1000 } } }));
		release = new Map();
		launchedWith = new Map();
		const inner = makeFactory(hangBehavior(release));
		factory = (input) => { launchedWith.set(input.run.task, input.parentCtx); return inner(input); };
		prevConcurrency = process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
		process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = "1";
	});
	afterEach(() => {
		if (prevConcurrency === undefined) delete process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY; else process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = prevConcurrency;
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	/** One extension instance, as pi creates per load. */
	const load = (watchdog?: { completeFn: WatchdogOptions["completeFn"] }) => {
		const handlers = new Map<string, Handler>();
		const messages: string[] = [];
		const pi = {
			registerTool: () => {}, registerCommand: () => {}, registerShortcut: () => {},
			sendMessage: (m: { content: string }) => { messages.push(m.content); },
			on: (ev: string, fn: Handler) => { handlers.set(ev, fn); },
		};
		const ctx = { cwd, hasUI: false, modelRegistry: undefined, sessionManager: { getSessionId: () => cwd } };
		const instance = registerLeanSubagents(pi as never, { factory, agentDir: cwd, watchdog: { getConfig: () => cfg({ enabled: watchdog !== undefined }), completeFn: watchdog?.completeFn } });
		return {
			instance, messages, ctx,
			start: (reason: string) => handlers.get("session_start")!({ reason }, ctx),
			shutdown: (reason: string) => handlers.get("session_shutdown")!({ reason }, ctx),
		};
	};
	const T = (task: string) => ({ agent: "worker", task });

	it("holds wakes and queued tasks during the reload, then continues under the new instance", async () => {
		const a = load();
		await a.start("startup");
		const { groupId } = await a.instance.manager.launchParallel([T("hang-task"), T("fast")], true, cwd);
		const single = await a.instance.manager.launchSingle({ ...T("single"), async: true }, cwd);
		await tick();
		await a.shutdown("reload");
		assert.equal(single.status, "running", "reload must not stop runs");
		release.get("single")!();
		release.get("hang-task")!();
		await tick(30);
		assert.equal(launchedWith.has("fast"), false, "queued tasks wait for a live parent");

		const b = load();
		await b.start("reload");
		await tick(30);
		assert.deepEqual(a.messages, []);
		assert.equal(launchedWith.get("fast"), b.ctx);
		assert.equal(b.messages.filter((m) => m.includes(`<subagent-complete id="${single.id}"`)).length, 1);
		const batch = b.messages.filter((m) => m.includes(`<subagent-batch-complete groupId="${groupId}"`));
		assert.equal(batch.length, 1);
		assert.match(batch[0]!, /done:hang-task/);
		assert.match(batch[0]!, /fast-done/);
		const resumed = await b.instance.manager.resumeRun(single.id, "fast", false, cwd);
		assert.equal(resumed.status, "completed", "finished runs stay resumable");
		await b.shutdown("quit");
	});

	it("a pending question can be answered and running tasks stopped after repeated reloads", async () => {
		let current = load();
		await current.start("startup");
		const asked = await current.instance.manager.launchSingle({ ...T("ask-question"), async: true }, cwd);
		const hung = await current.instance.manager.launchSingle({ ...T("hang-task"), async: true }, cwd);
		await tick();
		for (let i = 0; i < 2; i++) {
			await current.shutdown("reload");
			current = load();
			await current.start("reload");
		}
		current.instance.manager.replyRun(asked.id, "B");
		await asked.donePromise;
		assert.match(asked.output, /Proceeded: .*\nB/s);
		assert.match(await current.instance.manager.stopRun(hung.id), /^Stopped/);
		release.get("hang-task")!();
		await hung.donePromise;
		await current.shutdown("quit");
	});

	it("the new watchdog checks adopted runs", async () => {
		const a = load({ completeFn: hangJson });
		await a.start("startup");
		const run = await a.instance.manager.launchSingle({ ...T("hang-task"), async: true }, cwd);
		await tick();
		run.progress!.lastProgressAt = 0;
		await a.instance.watchdog.sweep(1_000_000);
		await a.shutdown("reload");
		assert.equal(a.instance.watchdog.isRunning, false);
		const b = load({ completeFn: hangJson });
		await b.start("reload");
		assert.equal(b.instance.watchdog.isRunning, true);
		await b.instance.watchdog.sweep(1_001_000);
		assert.ok(b.messages.some((m) => m.includes("<subagent-stalled") && m.includes(run.id)));
		release.get("hang-task")!();
		await run.donePromise;
		await b.shutdown("quit");
	});

	it("/new, /resume, /fork and quit still stop runs", async () => {
		for (const reason of ["new", "resume", "fork", "quit"]) {
			const a = load();
			await a.start("startup");
			const run = await a.instance.manager.launchSingle({ ...T("hang-task"), async: true }, cwd);
			await tick();
			await a.shutdown(reason);
			assert.equal(run.status, "stopped", reason);
			assert.equal(claimAfterReload(a.ctx as never), undefined);
			release.get("hang-task")!();
			await run.donePromise;
		}
	});

	it("after an upgrade, unfinished runs are stopped and the coordinator is told; otherwise it stays quiet", async () => {
		for (const unfinished of [true, false]) {
			const a = load();
			await a.start("startup");
			const { manager } = a.instance;
			const run = await manager.launchSingle({ ...T(unfinished ? "hang-task" : "fast"), async: true }, cwd);
			await tick();
			manager.suspend();
			parkForReload(a.ctx as never, manager, () => manager.stopAll(), "0.0.1-other");
			const b = load();
			await b.start("reload");
			await tick();
			assert.notEqual(b.instance.manager, manager);
			assert.equal(run.status, unfinished ? "stopped" : "completed");
			assert.equal(b.messages.length, unfinished ? 1 : 0);
			if (unfinished) assert.match(b.messages[0]!, new RegExp(`<subagents-stopped ids="${run.id}"`));
			release.get("hang-task")?.();
			await run.donePromise;
			await b.shutdown("quit");
		}
	});

	it("stops unclaimed runs and their queue when no new instance shows up", async () => {
		const a = load();
		await a.start("startup");
		const { manager } = a.instance;
		await manager.launchParallel([T("hang-task"), T("fast")], true, cwd);
		await tick();
		manager.suspend();
		parkForReload(a.ctx as never, manager, () => manager.stopAll(), undefined, 20);
		await tick(60);
		release.get("hang-task")!();
		await tick();
		assert.deepEqual(manager.listRuns().map((r) => r.status), ["stopped"]);
		assert.equal(launchedWith.has("fast"), false);
		assert.equal(claimAfterReload(a.ctx as never), undefined);
	});
});
