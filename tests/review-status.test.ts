import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ChildSessionFactory } from "../src/child-session.ts";
import { formatCompactResult, formatRunLine } from "../src/format.ts";
import { SubagentManager } from "../src/runner.ts";
import { renderProgressTreeLines } from "../src/tui.ts";
import type { RunRecord } from "../src/types.ts";
import { makeTempDir, tick } from "./helpers.ts";

const FIX = "P1 a.txt:1 is wrong\nVERDICT: FIX";
const PASS = "all fine\nVERDICT: PASS";

interface Gate { promise: Promise<void>; resolve: () => void }
function newGate(): Gate {
	let resolve!: () => void;
	return { promise: new Promise<void>((r) => { resolve = r; }), resolve };
}

function makeRepo(): string {
	const cwd = makeTempDir("pi-lean-sub-review-status-");
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
	git("init", "-q");
	fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
	git("add", ".");
	git("commit", "-qm", "init");
	return cwd;
}

interface ReviewerReply { text: string; gate?: Gate }

/** Worker turns: 1 = initial report, 2 = repair round (optionally gated / hanging). Reviewer replies are consumed in order. */
function setup(opts: { reviewer: ReviewerReply[]; repairGate?: Gate; repairHangsUntilAbort?: boolean } = { reviewer: [] }) {
	const cwd = makeRepo();
	const agentDir = makeTempDir("pi-lean-sub-agentdir-");
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subagents: { agentOverrides: {} } }));
	const queue = [...opts.reviewer];
	const wakes: string[] = [];
	const factory: ChildSessionFactory = async (input) => {
		fs.writeFileSync(input.sessionFile, "{}\n", { flag: "a" });
		const abort = new AbortController();
		const aborted = new Promise<never>((_, reject) => {
			if (abort.signal.aborted) reject(new Error("aborted"));
			else abort.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
		aborted.catch(() => {});
		const raceGate = (gate: Gate) => Promise.race([gate.promise, aborted]);
		let finalText = "";
		let turn = 0;
		return {
			handle: {
				prompt: async () => {
					if (input.agent.name === "reviewer") {
						const reply = queue.shift()!;
						if (reply.gate) await raceGate(reply.gate);
						finalText = reply.text;
						return;
					}
					turn += 1;
					fs.appendFileSync(path.join(input.cwd, "a.txt"), `turn ${turn}\n`);
					if (turn === 2) {
						if (opts.repairHangsUntilAbort) await aborted;
						else if (opts.repairGate) await raceGate(opts.repairGate);
					}
					finalText = `report ${turn}`;
				},
				steer: async () => {},
				abort: async () => { abort.abort(); },
				dispose: () => {},
			},
			getFinalText: () => finalText,
		};
	};
	const mgr = new SubagentManager({ factory, agentDir, callbacks: { onWake: (m) => { wakes.push(m); } } });
	const launch = () => mgr.launchSingle({ agent: "worker", task: "change a", async: true, review: true }, cwd);
	const reviewerRun = (run: RunRecord, notId?: string) =>
		mgr.listRuns().filter((r) => r.helperFor === run.id && r.agent === "reviewer" && r.id !== notId).at(-1);
	const done = () => { for (const d of [cwd, agentDir]) fs.rmSync(d, { recursive: true, force: true }); };
	return { mgr, cwd, wakes, launch, reviewerRun, done };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 600; i++) {
		if (check()) return;
		await tick(5);
	}
	assert.fail(`timed out waiting for ${what}`);
}

/** While running, neither status (formatCompactResult) nor list (formatRunLine) may show a provisional verdict; both must name the stage. */
function assertRunningStage(run: RunRecord, stagePattern: RegExp, opts: { reviewerId?: string; noIdle?: boolean } = {}): void {
	const compact = formatCompactResult(run);
	const line = formatRunLine(run);
	for (const [surface, text] of [["status", compact], ["list", line]] as const) {
		assert.match(text, stagePattern, `${surface} should name the stage:\n${text}`);
		assert.doesNotMatch(text, /UNRESOLVED/, `${surface} must not show a provisional verdict while running:\n${text}`);
		assert.doesNotMatch(text, /\nReview:/, `${surface} must not show any verdict while running:\n${text}`);
		if (opts.reviewerId) assert.ok(text.includes(opts.reviewerId), `${surface} should include the reviewer run id:\n${text}`);
		if (opts.noIdle) assert.doesNotMatch(text, /idle=/, `${surface} must not present the waiting child's idle time:\n${text}`);
	}
}

describe("automatic review status while running", () => {
	it("names first review, repair, and recheck in status and list, with no provisional verdict or child idle during reviews", async () => {
		const firstGate = newGate();
		const repairGate = newGate();
		const recheckGate = newGate();
		const s = setup({ reviewer: [{ text: FIX, gate: firstGate }, { text: PASS, gate: recheckGate }], repairGate });
		const run = await s.launch();

		await waitFor(() => run.reviewStage === "review", "first review stage");
		const firstReviewer = s.reviewerRun(run)!;
		assert.ok(firstReviewer, "first reviewer run exists");
		assertRunningStage(run, /first review/, { reviewerId: firstReviewer.id, noIdle: true });
		assert.match((renderProgressTreeLines([run], false) ?? []).join("\n"), /first review/);

		firstGate.resolve();
		await waitFor(() => run.reviewStage === "repair", "repair stage");
		assertRunningStage(run, /repair round after findings/);
		// The provisional text is still stored for terminal outcomes, but must not be shown while running.
		assert.match(run.reviewResult!, /^UNRESOLVED \(repair did not finish\)/);

		repairGate.resolve();
		await waitFor(() => run.reviewStage === "recheck", "recheck stage");
		const secondReviewer = s.reviewerRun(run, firstReviewer.id)!;
		assert.ok(secondReviewer, "recheck reviewer run exists");
		assertRunningStage(run, /recheck/, { reviewerId: secondReviewer.id, noIdle: true });
		assert.match((renderProgressTreeLines([run], false) ?? []).join("\n"), /recheck/);

		recheckGate.resolve();
		await run.donePromise;
		assert.equal(run.status, "completed");
		assert.match(run.reviewResult!, /^PASSED after one repair round/);
		assert.match(formatCompactResult(run), /\nReview: PASSED after one repair round/);
		assert.match(formatRunLine(run), /review: PASSED after one repair round/);
		s.done();
	});

	it("stop during repair still ends with the UNRESOLVED verdict and findings", async () => {
		const s = setup({ reviewer: [{ text: FIX }], repairHangsUntilAbort: true });
		const run = await s.launch();
		await waitFor(() => run.reviewStage === "repair", "repair stage");
		assertRunningStage(run, /repair round after findings/);

		await s.mgr.stopRun(run.id);
		await run.donePromise;
		assert.equal(run.status, "stopped");
		assert.match(run.reviewResult!, /^UNRESOLVED \(repair did not finish\)\nP1 a\.txt:1 is wrong/);
		assert.match(formatCompactResult(run), /\nReview: UNRESOLVED \(repair did not finish\)\nP1 a\.txt:1 is wrong/);
		assert.match(formatRunLine(run), /review: UNRESOLVED \(repair did not finish\)/);
		s.done();
	});
});
