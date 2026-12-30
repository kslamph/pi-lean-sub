import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { BUILTIN_AGENTS } from "../src/builtins.ts";
import { childAppendSystemPrompt, childSystemPrompt } from "../src/child-session.ts";
import { formatCompactResult } from "../src/format.ts";
import { registerLeanSubagents } from "../src/index.ts";
import type { RunRecord } from "../src/types.ts";
import { makeFactory, makeTempDir, tick } from "./helpers.ts";

const WAKE_NOTE =
	"Do not poll, and do not redo the child's task. With no other independent work, end your turn now.";
const CLEANUP_NOTE =
	'Before cleanup, commit these changes and merge the branch: cleanup discards uncommitted changes, and "delete-branch" drops unmerged commits.';
const CHILD_RULES = [
	"Change only what the task asks; report other problems instead of fixing them.",
	"Unless the task explicitly orders it, never run git commit,",
];

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return;
		await tick(10);
	}
	throw new Error(`timed out waiting for ${what}`);
}

function mkRun(extra: Partial<RunRecord>): RunRecord {
	return {
		id: "run1",
		agent: "worker",
		label: "worker",
		task: "t",
		cwd: "/tmp",
		status: "completed",
		async: true,
		startedAt: Date.now() - 1000,
		endedAt: Date.now(),
		logFile: "/tmp/run1.log",
		output: "done",
		toolCalls: 0,
		...extra,
	};
}

/** A registered extension with a fake factory, capturing tools and wakes. */
function setup() {
	const cwd = makeTempDir("pi-lean-sub-rules-");
	const wakes: string[] = [];
	type ToolDef = { execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }> };
	const tools = new Map<string, ToolDef>();
	let releaseHang: (() => void) | undefined;
	const factory = makeFactory(async (input, text) => {
		if (text === "hang") {
			await new Promise<void>((resolve) => { releaseHang = resolve; });
			return "hang-done";
		}
		if (text === "fail") throw new Error("boom");
		if (text === "edit-wt") {
			fs.writeFileSync(path.join(input.cwd, "changed.txt"), "x\n");
			return "edited";
		}
		return `done:${text}`;
	});
	const pi = {
		registerTool: (t: ToolDef & { name: string }) => tools.set(t.name, t),
		registerCommand: () => {},
		registerShortcut: () => {},
		on: () => {},
		sendMessage: (m: { content: string }) => { wakes.push(m.content); },
	};
	const registered = registerLeanSubagents(pi as never, { factory, agentDir: cwd });
	const invoke = async (name: string, params: unknown, ctxCwd = cwd) => {
		const tool = tools.get(name)!;
		const res = await tool.execute("tc", params, undefined, () => {}, { cwd: ctxCwd });
		return { text: res.content[0]!.text, details: res.details ?? {} };
	};
	return { cwd, wakes, tools, invoke, manager: registered.manager, watchdog: registered.watchdog, releaseHang: () => releaseHang?.() };
}

describe("async launch results and shared-directory warning (items 3-4)", () => {
	it("single, parallel and resume async launches carry the wake wording; parallel warns with the real group id", async () => {
		const s = setup();
		try {
			// Single async.
			const single = await s.invoke("subagent", { agent: "worker", task: "one", async: true });
			assert.match(single.text, /in background\. You will be woken with the result\. /);
			assert.ok(single.text.includes(WAKE_NOTE), single.text);
			assert.doesNotMatch(single.text, /You will be woken on completion/);

			// Resume async (the single run above completed).
			await waitFor(() => s.wakes.some((w) => w.includes("<subagent-complete")), "single wake");
			const runId = String(single.details.runId);
			const resumed = await s.invoke("subagent", { resume: runId, task: "again", async: true });
			assert.match(resumed.text, /^Resumed /);
			assert.ok(resumed.text.includes("You will be woken with the result. " + WAKE_NOTE), resumed.text);

			// Parallel async sharing a directory without worktree:true.
			const par = await s.invoke("subagent", {
				tasks: [
					{ agent: "worker", task: "p1" },
					{ agent: "worker", task: "p2" },
				],
				async: true,
			});
			const groupId = String(par.details.groupId);
			assert.match(groupId, /^grp-/);
			assert.ok(par.text.includes(`You will be woken when all finish. ${WAKE_NOTE}`), par.text);
			assert.ok(
				par.text.includes(
					`WARNING: 2+ tasks share a directory without worktree:true. If 2+ of them edit files: stop this group (subagent_manage stop ${groupId}), then relaunch with worktree:true.`,
				),
				par.text,
			);

			// Parallel async with distinct directories: no shared-directory warning.
			const distinct = await s.invoke("subagent", {
				tasks: [
					{ agent: "worker", task: "d1", cwd: "a" },
					{ agent: "worker", task: "d2", cwd: "b" },
				],
				async: true,
			});
			assert.doesNotMatch(distinct.text, /WARNING: 2\+ tasks share a directory/);
		} finally {
			s.watchdog.stop();
			await s.manager.stopAll();
			fs.rmSync(s.cwd, { recursive: true, force: true });
		}
	});
});

describe("worktree cleanup note (item 6)", () => {
	it("follows the worktree summary only when the worktree exists and has changes", async () => {
		const s = setup();
		const git = (args: string[]) =>
			spawnSync("git", args, {
				cwd: s.cwd,
				encoding: "utf8",
				env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "t@t" },
			});
		try {
			assert.equal(git(["init"]).status, 0);
			fs.writeFileSync(path.join(s.cwd, "hello.txt"), "v1\n");
			assert.equal(git(["add", "hello.txt"]).status, 0);
			assert.equal(git(["commit", "-m", "init"]).status, 0);

			// Changed worktree: note after the summary.
			const changed = await s.invoke("subagent", { agent: "worker", task: "edit-wt", worktree: true, async: false });
			assert.ok(changed.text.includes("Worktree:\n"), changed.text);
			assert.ok(changed.text.includes(CLEANUP_NOTE), changed.text);
			assert.ok(changed.text.indexOf(CLEANUP_NOTE) > changed.text.indexOf("Worktree:\n"), changed.text);
			assert.ok(changed.text.indexOf("changed.txt") < changed.text.indexOf(CLEANUP_NOTE), changed.text);

			// Unchanged worktree: summary says "no changes", no note.
			const clean = await s.invoke("subagent", { agent: "worker", task: "noop", worktree: true, async: false });
			assert.match(clean.text, /no changes/);
			assert.doesNotMatch(clean.text, /Before cleanup, commit/);

			// No worktree at all: no note (unit-level, with a cleaned worktree too).
			assert.doesNotMatch(formatCompactResult(mkRun({})), /Before cleanup/);
			const cleaned = mkRun({
				worktree: { repoRoot: s.cwd, path: "/tmp/wt", branch: "pi-lean-subagent/x", baseRef: "abc", cleaned: true },
				worktreeSummary: "worktree pi-lean-subagent/x (cleaned)",
			});
			assert.doesNotMatch(formatCompactResult(cleaned), /Before cleanup/);
		} finally {
			s.watchdog.stop();
			await s.manager.stopAll();
			fs.rmSync(s.cwd, { recursive: true, force: true });
		}
	});
});

describe("child scope rules and builtin worker prompt (items 7-8)", () => {
	it("appends the scope rules to every child without replacing pi's default prompt for an empty agent prompt", () => {
		// Empty prompt: custom prompt stays unset so pi's default applies; rules ride the append prompt.
		assert.equal(childSystemPrompt(""), undefined);
		const appended = childAppendSystemPrompt([]).join("\n\n");
		for (const line of CHILD_RULES) assert.ok(appended.includes(line), line);
		// A pre-existing append prompt is preserved, not replaced.
		assert.ok(childAppendSystemPrompt(["existing"])[0] === "existing");
		// Non-empty prompt: kept as the custom prompt, rules still only in the append.
		assert.equal(childSystemPrompt("You are custom."), "You are custom.");
		assert.doesNotMatch(childSystemPrompt("You are custom.")!, /Change only what the task asks/);
	});

	it("builtin worker prompt asks for contact_supervisor before exceeding a conflicting task limit", () => {
		const worker = BUILTIN_AGENTS.find((a) => a.name === "worker")!;
		assert.ok(
			worker.systemPrompt.includes(
				"If a size or scope limit in the task is too small for its required checks, ask contact_supervisor before exceeding it.",
			),
		);
	});
});
