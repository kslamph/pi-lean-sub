import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { childTools, type ChildSessionFactory } from "../src/child-session.ts";
import { SubagentManager } from "../src/runner.ts";
import type { RunRecord } from "../src/types.ts";
import { Watchdog } from "../src/watchdog.ts";
import { cfg, hangJson, makeTempDir, tick } from "./helpers.ts";

type Input = Parameters<ChildSessionFactory>[0];
const MODEL = "cpa/second-model";

/** `worker` plays the asking child, `consultant` the consulted one. abort() rejects the running prompt and aborts its tools. */
function setup(opts: {
	worker: (ask: (question: string) => Promise<string>, input: Input, text: string) => Promise<string>;
	consultant?: (input: Input, text: string) => Promise<string>;
	model?: string | null;
	timeoutMs?: number;
}) {
	const dir = makeTempDir("pi-lean-sub-consult-");
	const model = opts.model === undefined ? MODEL : opts.model;
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ subagents: { agentOverrides: model ? { consultant: { model } } : {} } }));
	const wakes: string[] = [];
	const inputs: Input[] = [];
	const factory: ChildSessionFactory = async (input) => {
		inputs.push(input);
		fs.writeFileSync(input.sessionFile, "{}\n", { flag: "a" });
		const abort = new AbortController();
		let finalText = "";
		const ask = async (question: string) => {
			const res = await input.consultTool!.execute("tc", { question }, abort.signal, undefined, {} as never);
			return (res.content[0] as { text: string }).text;
		};
		return {
			handle: {
				prompt: async (text) => {
					const aborted = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
					const work = input.agent.name === "consultant" ? (opts.consultant ?? (async () => "use B"))(input, text) : opts.worker(ask, input, text);
					finalText = await Promise.race([work, aborted]);
				},
				steer: async () => {},
				abort: async () => { abort.abort(); },
				dispose: () => {},
			},
			getFinalText: () => finalText,
		};
	};
	const mgr = new SubagentManager({ factory, agentDir: dir, consultTimeoutMs: opts.timeoutMs, callbacks: { onWake: (m) => { wakes.push(m); } } });
	const launch = (agent = "worker", async = false) => mgr.launchSingle({ agent, task: "t", async }, dir);
	const consults = () => mgr.listRuns().filter((r) => r.agent === "consultant");
	return { mgr, dir, wakes, inputs, launch, consults, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const never = () => new Promise<string>(() => {});

describe("consult", () => {
	it("returns the consultant's answer to the child, on the consultant's own model, without waking the parent", async () => {
		const s = setup({ worker: (ask) => ask("A or B?"), consultant: async (_i, text) => `answer to ${text}` });
		const run = await s.launch();
		assert.equal(run.output, `Unverified advice from ${MODEL}:\nanswer to A or B?`);
		const [c] = s.consults();
		assert.equal(c!.modelSpec, MODEL);
		assert.equal(c!.helperFor, run.id);
		assert.deepEqual(s.wakes, []);
		assert.match(fs.readFileSync(run.logFile, "utf8"), new RegExp(`\\[consult\\] A or B\\?\\n\\n\\[consultant ${c!.id}: completed\\]`));
		s.done();
	});

	it("is offered only to agents that list it, and only when the consultant has a model", async () => {
		const s = setup({ worker: async (_ask, input) => String(input.consultTool !== undefined) });
		assert.equal((await s.launch("worker")).output, "true");
		assert.equal((await s.launch("reviewer")).output, "false");
		s.done();
		const unset = setup({ model: null, worker: async (_ask, input) => String(input.consultTool !== undefined) });
		assert.equal((await unset.launch("worker")).output, "false");
		unset.done();
	});

	it("gives a consultation no way to ask or edit, and drops an unavailable consult from the tool list", async () => {
		const s = setup({ worker: (ask) => ask("q") });
		await s.launch();
		const [worker, consultant] = s.inputs;
		assert.deepEqual(childTools(worker!).names, ["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor", "consult"]);
		assert.equal(consultant!.consultTool, undefined);
		assert.deepEqual(childTools(consultant!), { custom: [], names: ["read", "grep", "find", "ls"] });
		assert.ok(!childTools({ ...worker!, consultTool: undefined }).names!.includes("consult"));
		s.done();
	});

	it("allows two consultations per run, counting parallel calls and resumes", async () => {
		const s = setup({ worker: async (ask) => (await Promise.all([ask("1"), ask("2"), ask("3")])).join("|") });
		const run = await s.launch();
		assert.equal(s.consults().length, 2);
		assert.equal(run.output.match(/Unverified advice/g)!.length, 2);
		assert.match(run.output, /No advice \(limit of 2/);
		await s.mgr.resumeRun(run.id, "more", false, s.dir);
		assert.equal(s.consults().length, 2);
		assert.doesNotMatch(run.output, /Unverified advice/);
		s.done();
	});

	it("a failed, empty, or timed-out consultation returns no advice and the child continues", async () => {
		const cases: [(input: Input, text: string) => Promise<string>, RegExp][] = [
			[async () => { throw new Error("quota exceeded"); }, /No advice \(quota exceeded\).*contact_supervisor/],
			[async () => "", /No advice \(completed without an answer\)/],
			[never, /No advice \(timed out\)/],
		];
		for (const [consultant, expected] of cases) {
			const s = setup({ worker: (ask) => ask("q"), consultant, timeoutMs: 100 });
			const run = await s.launch();
			assert.equal(run.status, "completed");
			assert.match(run.output, expected);
			assert.ok(!s.mgr.listRuns().some((r) => r.status === "running"));
			s.done();
		}
	});

	it("stopping the child stops its consultation", async () => {
		const s = setup({ worker: (ask) => ask("q"), consultant: never });
		const run = await s.launch("worker", true);
		await tick();
		const [c] = s.consults();
		assert.equal(c!.status, "running");
		await s.mgr.stopRun(run.id);
		await c!.donePromise;
		assert.equal(run.status, "stopped");
		assert.equal(c!.status, "stopped");
		s.done();
	});

	it("the watchdog checks neither a consultation nor the child waiting for it", async () => {
		const s = setup({ worker: async (ask) => { await ask("q"); return never(); }, consultant: never });
		const checked: RunRecord[] = [];
		const wd = new Watchdog(s.mgr, { getConfig: () => cfg(), completeFn: async (p) => { checked.push(p.run); return hangJson(); } });
		const run = await s.launch("worker", true);
		await tick();
		const quietSince = 1_000_000;
		for (const r of s.mgr.listRuns()) r.progress!.lastProgressAt = quietSince;
		await wd.sweep(quietSince + 10_000_000);
		assert.deepEqual(checked, []);
		// Once the consultation is over, a quiet child is checked again.
		await s.mgr.stopRun(s.consults()[0]!.id);
		await tick();
		run.progress!.lastProgressAt = quietSince;
		await wd.sweep(quietSince + 20_000_000);
		assert.deepEqual(checked, [run]);
		wd.stop();
		await s.mgr.stopAll();
		s.done();
	});

	it("waits out a reload, and does not start once the child is stopped", async () => {
		let asking!: Promise<string>;
		const s = setup({ worker: async (ask) => { await tick(20); asking = ask("q"); return asking; } });
		const run = await s.launch("worker", true);
		s.mgr.suspend();
		await tick(50);
		assert.equal(s.consults().length, 0);
		s.mgr.attach({});
		await run.donePromise;
		assert.match(run.output, /Unverified advice/);

		const second = await s.launch("worker", true);
		s.mgr.suspend();
		await tick(50);
		await s.mgr.stopAll();
		assert.match(await asking, /No advice \(run stopped\)/);
		assert.equal(second.status, "stopped");
		assert.equal(s.consults().length, 1);
		s.done();
	});
});
