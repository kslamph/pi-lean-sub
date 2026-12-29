import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { discoverAgents, resolveAgent } from "../src/agents.ts";
import { ChangeTracker } from "../src/changes.ts";
import type { ChildSessionFactory } from "../src/child-session.ts";
import { formatCompactResult, formatRunLine } from "../src/format.ts";
import { parseVerdict } from "../src/review.ts";
import { SubagentManager } from "../src/runner.ts";
import { openModelConfigTui } from "../src/tui.ts";
import { createWorktree } from "../src/worktree.ts";
import { makeTempDir, tick } from "./helpers.ts";

const FIX = "P1 a.txt:1 is wrong\nVERDICT: FIX";
const PASS = "all fine\nVERDICT: PASS";
type Reply = string | Error | "hang";

function makeRepo(): string {
	const cwd = makeTempDir("pi-lean-sub-review-");
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
	git("init", "-q");
	fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
	fs.writeFileSync(path.join(cwd, "dirty.txt"), "clean\n");
	git("add", ".");
	git("commit", "-qm", "init");
	fs.writeFileSync(path.join(cwd, "dirty.txt"), "dirty before the run\n");
	return cwd;
}

/** The worker appends to a.txt on every prompt unless `edits` is false; the reviewer gives the replies in order. */
function setup(replies: Reply[], opts: { edits?: boolean; settings?: object; reviewTimeoutMs?: number; repairFails?: boolean; cwd?: string } = {}) {
	const cwd = opts.cwd ?? makeRepo();
	const agentDir = makeTempDir("pi-lean-sub-agentdir-");
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subagents: { agentOverrides: opts.settings ?? {} } }));
	const prompts: { agent: string; text: string }[] = [];
	const wakes: string[] = [];
	const queue = [...replies];
	const factory: ChildSessionFactory = async (input) => {
		fs.writeFileSync(input.sessionFile, "{}\n", { flag: "a" });
		const abort = new AbortController();
		let finalText = "";
		let failure: { error: string; partialText: string } | undefined;
		let turn = 0;
		return {
			handle: {
				prompt: async (text) => {
					prompts.push({ agent: input.agent.name, text });
					if (input.agent.name === "reviewer") {
						const reply = queue.shift()!;
						if (reply instanceof Error) throw reply;
						if (reply === "hang") await new Promise((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("aborted"))));
						finalText = reply as string;
						return;
					}
					turn += 1;
					if (opts.edits !== false) fs.appendFileSync(path.join(input.cwd, "a.txt"), `turn ${turn}\n`);
					finalText = `report ${turn}`;
					if (turn === 2 && opts.repairFails) failure = { error: "quota", partialText: "" };
				},
				steer: async () => {},
				abort: async () => { abort.abort(); },
				dispose: () => {},
			},
			getFinalText: () => finalText,
			getFailure: () => failure,
		};
	};
	const mgr = new SubagentManager({ factory, agentDir, reviewTimeoutMs: opts.reviewTimeoutMs, callbacks: { onWake: (m) => { wakes.push(m); } } });
	const launch = (extra: { review?: boolean; async?: boolean; agent?: string; worktree?: boolean } = {}) =>
		mgr.launchSingle({ agent: "worker", task: "change a", async: false, review: true, ...extra }, cwd);
	const agents = () => prompts.map((p) => p.agent);
	const done = () => { for (const d of [cwd, agentDir]) fs.rmSync(d, { recursive: true, force: true }); };
	return { mgr, cwd, agentDir, prompts, wakes, launch, agents, done };
}

describe("automatic review", () => {
	it("a passing review returns the child's report with a review line", async () => {
		const s = setup([PASS]);
		const run = await s.launch();
		assert.deepEqual(s.agents(), ["worker", "reviewer"]);
		assert.match(run.reviewResult!, /^PASSED \(details: run /);
		assert.equal(run.output, "report 1");
		assert.match(formatCompactResult(run), /\nReview: PASSED/);
		assert.match(formatRunLine(run), /review: PASSED/);
		const task = s.prompts[1]!.text;
		assert.match(task, /<task>\nchange a\n<\/task>/);
		assert.match(task, /Changed files:\nM\ta\.txt\n/); // not dirty.txt, not .pi/subagents
		const diff = fs.readFileSync(run.logFile.replace(/\.log$/, ".diff"), "utf8");
		assert.match(diff, /\+turn 1/);
		assert.doesNotMatch(diff, /dirty/);
		s.done();
	});

	it("findings get one repair round and one recheck, whatever the recheck says", async () => {
		for (const [second, expected] of [[PASS, /^PASSED after one repair round/], [FIX, /^UNRESOLVED after one repair round\nP1 a\.txt:1/]] as const) {
			const s = setup([FIX, second]);
			const run = await s.launch();
			assert.deepEqual(s.agents(), ["worker", "reviewer", "worker", "reviewer"]);
			assert.match(s.prompts[2]!.text, /P1 a\.txt:1 is wrong/);
			assert.match(s.prompts[3]!.text, /<repair-report>\nreport 2/);
			assert.match(run.reviewResult!, expected);
			assert.equal(run.status, "completed");
			assert.equal(run.output, "report 1\n\nRepair after review:\nreport 2");
			s.done();
		}
	});

	it("says so when there was no usable review, and keeps the child's result", async () => {
		const cases: [Reply[], Parameters<typeof setup>[1], RegExp, string[]][] = [
			[[], { edits: false }, /^NOT REVIEWED \(no file changes\)/, ["worker"]],
			[[new Error("rate limited")], {}, /^NOT REVIEWED \(rate limited\)/, ["worker", "reviewer"]],
			[["looks good"], {}, /^NOT REVIEWED \(no verdict/, ["worker", "reviewer"]],
			[["hang"], { reviewTimeoutMs: 100 }, /^NOT REVIEWED \(timed out\)/, ["worker", "reviewer"]],
			[[], { settings: { reviewer: { disabled: true } } }, /^NOT REVIEWED \(Unknown agent "reviewer"/, ["worker"]],
			[[FIX, new Error("rate limited")], {}, /^REPAIRED, NOT RECHECKED \(rate limited\).*\nP1/, ["worker", "reviewer", "worker", "reviewer"]],
		];
		for (const [replies, opts, expected, agents] of cases) {
			const s = setup(replies, opts);
			const run = await s.launch();
			assert.equal(run.status, "completed");
			assert.match(run.reviewResult!, expected);
			assert.deepEqual(s.agents(), agents);
			assert.match(run.output, /^report 1/);
			s.done();
		}
	});

	it("a failed repair fails the run and keeps the findings", async () => {
		const s = setup([FIX], { repairFails: true });
		const run = await s.launch();
		assert.equal(run.status, "failed");
		assert.equal(run.error, "quota");
		assert.match(run.reviewResult!, /^UNRESOLVED \(repair did not finish\)\nP1/);
		s.done();
	});

	it("reviews without a diff outside git", async () => {
		const s = setup([PASS], { cwd: makeTempDir("pi-lean-sub-nogit-") });
		const run = await s.launch();
		assert.match(run.reviewResult!, /^PASSED \(no diff available; details/);
		assert.match(s.prompts[1]!.text, /No diff is available/);
		s.done();
	});

	it("is off by default; the agent setting turns it on and the call overrides it", async () => {
		const on = { worker: { review: true } };
		for (const [settings, review, expected] of [[{}, undefined, false], [on, undefined, true], [on, false, false], [{}, true, true]] as const) {
			const s = setup([PASS], { settings });
			const run = await s.launch({ review });
			assert.equal(run.reviewResult !== undefined, expected);
			s.done();
		}
	});

	it("wakes the parent once, after the review, also for parallel tasks and worktrees", async () => {
		const s = setup([PASS, PASS, PASS]);
		const run = await s.launch({ async: true, worktree: true });
		await run.donePromise;
		assert.equal(s.wakes.length, 1);
		assert.match(s.wakes[0]!, /Review: PASSED/);
		const { runs } = await s.mgr.launchParallel([{ agent: "worker", task: "x", review: true, worktree: true }, { agent: "worker", task: "y" }], false, s.cwd);
		assert.match(runs[0]!.reviewResult!, /^PASSED/);
		assert.equal(runs[1]!.reviewResult, undefined);
		assert.equal(s.wakes.length, 1);
		s.done();
	});

	it("reviews a resumed run against its own changes and the full task", async () => {
		const s = setup([PASS, PASS]);
		const run = await s.launch();
		await s.mgr.resumeRun(run.id, "also b", false, s.cwd);
		assert.match(s.prompts.at(-1)!.text, /change a\n\nFollow-up:\nalso b/);
		assert.equal(fs.readFileSync(run.logFile.replace(/\.log$/, ".diff"), "utf8").match(/^\+turn/gm)!.length, 1);
		await s.mgr.resumeRun(run.id, "no review", false, s.cwd, undefined, false);
		assert.equal(run.reviewResult, undefined);
		s.done();
	});

	it("stopping the child during review stops the reviewer; steering is refused", async () => {
		const s = setup(["hang"]);
		const run = await s.launch({ async: true });
		while (!run.reviewing) await tick();
		await tick();
		const reviewer = s.mgr.listRuns().find((r) => r.agent === "reviewer")!;
		assert.equal(reviewer.status, "running");
		assert.match(await s.mgr.steerRun(run.id, "x"), /idle while its change is reviewed/);
		assert.match(await s.mgr.stopRun(run.id), /^Stopped/);
		await Promise.all([run.donePromise, reviewer.donePromise]);
		assert.equal(run.status, "stopped");
		assert.equal(reviewer.status, "stopped");
		assert.deepEqual(s.agents(), ["worker", "reviewer"]);
		s.done();
	});
});

describe("review helpers", () => {
	it("takes the last verdict line", () => {
		assert.equal(parseVerdict("VERDICT: FIX\nlater\n**VERDICT: PASS**"), "PASS");
		assert.equal(parseVerdict("- verdict: fix"), "FIX");
		assert.equal(parseVerdict("I would say PASS"), undefined);
	});

	it("tracks committed, new, and deleted files without touching the repository", () => {
		const cwd = makeRepo();
		const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
		const before = [git("status", "--porcelain"), git("count-objects")];
		const tracker = ChangeTracker.start(cwd)!;
		assert.equal(tracker.write(path.join(cwd, ".git", "d")), "");
		assert.deepEqual([git("status", "--porcelain"), git("count-objects")], before);
		fs.writeFileSync(path.join(cwd, "new.txt"), "n\n");
		fs.rmSync(path.join(cwd, "dirty.txt"));
		fs.writeFileSync(path.join(cwd, "a.txt"), "two\n");
		git("commit", "-qam", "child commit");
		assert.equal(tracker.write(path.join(cwd, ".git", "d")), "M\ta.txt\nD\tdirty.txt\nA\tnew.txt");
		tracker.dispose();
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("works when .pi is ignored and when a subagent worktree lies inside the checkout", async () => {
		for (const ignore of ["", ".pi/\n", ".pi/subagents\n"]) {
			const cwd = makeRepo();
			fs.writeFileSync(path.join(cwd, ".gitignore"), ignore);
			createWorktree(cwd, "other");
			const tracker = ChangeTracker.start(cwd);
			assert.ok(tracker, `snapshot with ignore ${JSON.stringify(ignore)}`);
			fs.writeFileSync(path.join(cwd, ".pi", "subagents", "x.log"), "log\n");
			assert.equal(tracker.write(path.join(cwd, ".git", "d")), "");
			fs.writeFileSync(path.join(cwd, "a.txt"), "two\n");
			assert.equal(tracker.write(path.join(cwd, ".git", "d")), "M\ta.txt");
			tracker.dispose();
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("/subagents-models toggles the setting, for agents that can edit only", async () => {
		const dir = makeTempDir("pi-lean-sub-tui-");
		const menus: string[][] = [];
		const run = async (picks: RegExp[]) => {
			const ctx = {
				hasUI: true, cwd: dir,
				ui: { notify: () => {}, select: async (_t: string, items: string[]) => { menus.push(items); const p = picks.shift(); return p && items.find((i) => p.test(i)); } },
			};
			await openModelConfigTui(ctx as never, dir);
		};
		const review = () => resolveAgent("worker", discoverAgents({ cwd: dir, agentDir: dir }))!.review ?? false;
		await run([/ worker /, /automatic review on/]);
		assert.equal(review(), true);
		await run([/ worker .*review: on/, /automatic review off/]);
		assert.equal(review(), false);
		menus.length = 0;
		await run([/ oracle /, /Back/]);
		assert.doesNotMatch(menus[0]!.find((i) => / oracle /.test(i))!, /review/);
		assert.ok(!menus[1]!.some((i) => /automatic review/.test(i)));
		fs.rmSync(dir, { recursive: true, force: true });
	});
});
