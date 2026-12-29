import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { discoverAgents, parseAgentMarkdown, parseModelSpec, resolveAgent, saveAgentOverride } from "../src/agents.ts";
import { registerLeanSubagents } from "../src/index.ts";
import type { ChildSessionFactory } from "../src/child-session.ts";
import { formatResults } from "../src/format.ts";
import { readLogTail } from "../src/run-log.ts";
import { findOutputOverlap, SubagentManager } from "../src/runner.ts";
import {
	SUBAGENT_DESCRIPTION,
	SUBAGENT_MANAGE_DESCRIPTION,
	SUBAGENT_MANAGE_SNIPPET,
	SUBAGENT_SNIPPET,
	SubagentManageParams,
	SubagentParams,
} from "../src/schemas.ts";
import { filterPickerItems, renderProgressTreeLines, resolveAgentModel, resolveCandidateModels, supportedThinkingLevels } from "../src/tui.ts";
import type { RunRecord } from "../src/types.ts";
import { cleanupWorktree, createWorktree, summarizeWorktree } from "../src/worktree.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeFactory(
	behavior: (input: Parameters<ChildSessionFactory>[0], promptText: string) => Promise<string>,
): ChildSessionFactory {
	return async (input) => {
		let finalText = "";
		let aborted = false;
		const steered: string[] = [];
		// Touch session file so resume checks pass
		fs.writeFileSync(input.sessionFile, JSON.stringify({ type: "session", id: input.run.id }) + "\n", { flag: "a" });

		return {
			handle: {
				prompt: async (text) => {
					if (aborted) throw new Error("Aborted");
					const res = await behavior(input, text);
					finalText = steered.length > 0 ? `${res} [steered: ${steered.join("; ")}]` : res;
					input.onTextDelta(finalText);
				},
				steer: async (text) => {
					steered.push(text);
				},
				abort: async () => {
					aborted = true;
				},
				dispose: () => {},
			},
			getFinalText: () => finalText,
		};
	};
}

describe("prompt footprint budget", () => {
	it("keeps total tool declaration footprint well under 1,800 chars", () => {
		const subagentChars =
			SUBAGENT_DESCRIPTION.length + SUBAGENT_SNIPPET.length + JSON.stringify(SubagentParams).length;
		const manageChars =
			SUBAGENT_MANAGE_DESCRIPTION.length + SUBAGENT_MANAGE_SNIPPET.length + JSON.stringify(SubagentManageParams).length;
		const total = subagentChars + manageChars;

		console.log(`Prompt footprint: subagent=${subagentChars}, subagent_manage=${manageChars}, total=${total} chars (~${Math.round(total / 4)} tokens)`);
		assert.ok(total < 1800, `Expected total prompt footprint < 1800 chars, got ${total}`);
	});
});

describe("agents discovery and overrides", () => {
	it("parses frontmatter, applies user/project overrides, and respects settings.json agentOverrides", () => {
		const tmp = makeTempDir("pi-lean-sub-agents-");
		const agentDir = path.join(tmp, "agent-dir");
		const cwd = path.join(tmp, "proj");
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });

		fs.writeFileSync(
			path.join(agentDir, "agents", "planner.md"),
			[
				"---",
				"name: planner",
				"description: Produce one actionable implementation plan.",
				"model: cpa/claude-opus-5-5",
				"thinking: high",
				"tools: read, grep, find, ls",
				"---",
				"Return a single plan grounded in code.",
			].join("\n"),
		);

		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({
				subagents: {
					agentOverrides: {
						worker: { model: "cpa/deepseek-v4.1-flash-free", thinking: "high" },
						oracle: { disabled: true },
					},
				},
			}),
		);

		const agents = discoverAgents({ cwd, agentDir });
		assert.ok(resolveAgent("planner", agents), "user planner agent discovered");
		assert.equal(resolveAgent("oracle", agents), undefined, "disabled agent hidden");
		const worker = resolveAgent("coder", agents); // alias test
		assert.ok(worker);
		assert.equal(worker.name, "worker");
		assert.equal(worker.model, "cpa/deepseek-v4.1-flash-free");
		assert.equal(worker.thinking, "high");

		const parsed = parseModelSpec("cpa/glm-5.4:max");
		assert.deepEqual(parsed, { provider: "cpa", modelId: "glm-5.4", thinking: "max" });

		const md = parseAgentMarkdown("---\nname: x\ntools: [read, bash]\n---\nHello", "project", "/tmp/x.md");
		assert.deepEqual(md?.tools, ["read", "bash"]);

		fs.rmSync(tmp, { recursive: true, force: true });
	});
});

describe("agent extensions flag and declared outputs", () => {
	it("parses an explicit extensions frontmatter flag, unset when absent", () => {
		const on = parseAgentMarkdown("---\nname: x\nextensions: true\n---\nHi", "project", "/tmp/x.md");
		assert.equal(on?.extensions, true);
		const off = parseAgentMarkdown("---\nname: x\nextensions: false\n---\nHi", "project", "/tmp/x.md");
		assert.equal(off?.extensions, false);
		const unset = parseAgentMarkdown("---\nname: x\n---\nHi", "project", "/tmp/x.md");
		assert.equal(unset?.extensions, undefined);
	});

	it("detects overlapping declared outputs and accepts disjoint ones", () => {
		const base = makeTempDir("pi-lean-sub-outputs-");
		const task = (outputs?: string[], extra: Partial<{ cwd: string; worktree: boolean }> = {}) => ({
			agent: "worker",
			task: "t",
			...extra,
			...(outputs ? { outputs } : {}),
		});
		assert.equal(findOutputOverlap([task(["a.md"]), task(["b.md"])], base), undefined);
		assert.equal(findOutputOverlap([task(["a.md"]), task()], base), undefined, "undeclared tasks never collide");
		assert.match(findOutputOverlap([task(["a.md"]), task(["./a.md"])], base) ?? "", /declare overlapping outputs/);
		assert.match(findOutputOverlap([task(["out"]), task(["out/x.md"])], base) ?? "", /declare overlapping outputs/, "directory prefix overlaps");
		assert.equal(
			findOutputOverlap([task(["a.md"]), task(["a.md"], { worktree: true })], base),
			undefined,
			"worktree tasks write in their own checkout",
		);
		assert.equal(
			findOutputOverlap([task(["a.md"]), task(["a.md"], { cwd: "sub" })], base),
			undefined,
			"outputs resolve against each task cwd",
		);
		fs.rmSync(base, { recursive: true, force: true });
	});
});

describe("SubagentManager lifecycle", () => {
	it("runs foreground, background with wake, parallel fan-out, steer, resume, logs, and contact_supervisor reply", async () => {
		const cwd = makeTempDir("pi-lean-sub-run-");
		const wakes: string[] = [];
		const wakeListeners = new Set<(msg: string) => void>();
		const nextWake = (pattern: RegExp, timeoutMs = 2000) =>
			new Promise<string>((resolve, reject) => {
				const timer = setTimeout(() => {
					wakeListeners.delete(listener);
					reject(new Error(`No wake matching ${pattern} within ${timeoutMs}ms`));
				}, timeoutMs);
				const listener = (msg: string) => {
					if (!pattern.test(msg)) return;
					clearTimeout(timer);
					wakeListeners.delete(listener);
					resolve(msg);
				};
				wakeListeners.add(listener);
			});
		let releaseSlow: (() => void) | undefined;

		const factory = makeFakeFactory(async (input, text) => {
			if (text === "ask-question") {
				const res = await input.contactSupervisorTool.execute(
					"tc-1",
					{ reason: "need_decision", message: "Use option A or B?" },
					new AbortController().signal,
					undefined,
					{} as never,
				);
				const replyText = (res.content[0] as { text: string }).text;
				return `Proceeded with: ${replyText}`;
			}
			if (text === "slow-task") {
				await new Promise<void>((resolve) => {
					releaseSlow = resolve;
				});
				return "slow-done";
			}
			return `done:${input.agent.name}:${text}`;
		});

		const mgr = new SubagentManager({
			factory,
			agentDir: cwd, // isolated from real ~/.pi/agent
			callbacks: {
				onWake: (msg) => {
					wakes.push(msg);
					for (const listener of wakeListeners) listener(msg);
				},
			},
		});

		// 1. Foreground run
		const fg = await mgr.launchSingle({ agent: "researcher", task: "find entry", async: false }, cwd);
		assert.equal(fg.status, "completed");
		assert.equal(fg.output, "done:researcher:find entry");
		assert.equal(wakes.length, 0);

		// 2. Resume completed run
		const resumed = await mgr.resumeRun(fg.id, "also check tests", false, cwd);
		assert.equal(resumed.status, "completed");
		assert.equal(resumed.output, "done:researcher:also check tests");
		assert.match(readLogTail(resumed.logFile), /also check tests/);

		// 3. Async run + contact_supervisor wakes the parent + reply
		const questionWake = nextWake(/<subagent-question/);
		const qRun = await mgr.launchSingle({ agent: "worker", task: "ask-question", async: true }, cwd);
		const questionMsg = await questionWake;
		assert.equal(qRun.status, "waiting_reply");
		assert.match(questionMsg, /Use option A or B\?/);
		assert.match(questionMsg, new RegExp(`id="${qRun.id}"`));

		mgr.replyRun(qRun.id, "Use option B");
		await qRun.donePromise;
		assert.equal(qRun.status, "completed");
		assert.match(qRun.output, /Use option B/);
		assert.ok(wakes.some((w) => w.includes("<subagent-complete")));

		// 4. Steer a running async child
		const slow = await mgr.launchSingle({ agent: "worker", task: "slow-task", async: true }, cwd);
		await new Promise((r) => setTimeout(r, 20));
		await mgr.steerRun(slow.id, "keep it brief");
		releaseSlow?.();
		await slow.donePromise;
		assert.match(slow.output, /steered: keep it brief/);

		// 5. Parallel fan-out (sync)
		const par = await mgr.launchParallel(
			[
				{ agent: "researcher", task: "part1" },
				{ agent: "reviewer", task: "part2" },
			],
			false,
			cwd,
		);
		assert.equal(par.runs.length, 2);
		assert.equal(par.runs[0]?.output, "done:researcher:part1");
		assert.equal(par.runs[1]?.output, "done:reviewer:part2");

		// 6. Recursion guard
		process.env.PI_LEAN_SUBAGENT_DEPTH = "1";
		await assert.rejects(
			() => mgr.launchSingle({ agent: "researcher", task: "nested", async: false }, cwd),
			/recursion limit/i,
		);
		delete process.env.PI_LEAN_SUBAGENT_DEPTH;

		fs.rmSync(cwd, { recursive: true, force: true });
	});
});

describe("git worktree isolation", () => {
	it("creates, summarizes, and cleans up an isolated git worktree", () => {
		const repo = makeTempDir("pi-lean-sub-wt-");
		const git = (args: string[]) =>
			spawnSync("git", args, {
				cwd: repo,
				encoding: "utf8",
				env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "t@t" },
			});

		assert.equal(git(["init"]).status, 0);
		fs.writeFileSync(path.join(repo, "hello.txt"), "v1\n");
		assert.equal(git(["add", "hello.txt"]).status, 0);
		assert.equal(git(["commit", "-m", "init"]).status, 0);

		const wt = createWorktree(repo, "run123");
		assert.ok(fs.existsSync(wt.path));
		fs.writeFileSync(path.join(wt.path, "hello.txt"), "v2\n");

		const summary = summarizeWorktree(wt);
		assert.match(summary, /pi-lean-subagent\/run123/);
		assert.match(summary, /hello\.txt/);

		const cleaned = cleanupWorktree(wt, true);
		assert.match(cleaned, /deleted branch/);
		assert.equal(fs.existsSync(wt.path), false);

		fs.rmSync(repo, { recursive: true, force: true });
	});
});

describe("extension registration", () => {
	it("registers 2 tools, 3 commands (with /subagents autocomplete), 2 shortcuts, and zero before_agent_start hooks", () => {
		const tools: string[] = [];
		const commands: Record<string, { getArgumentCompletions?: (prefix: string) => unknown[] | null }> = {};
		const shortcuts: string[] = [];
		const events: string[] = [];
		const fakePi = {
			registerTool: (t: { name: string }) => tools.push(t.name),
			registerCommand: (n: string, def: { getArgumentCompletions?: (prefix: string) => unknown[] | null }) => {
				commands[n] = def;
			},
			registerShortcut: (k: string) => shortcuts.push(k),
			on: (ev: string) => events.push(ev),
			sendMessage: () => {},
		};
		registerLeanSubagents(fakePi as never);
		assert.deepEqual(tools, ["subagent", "subagent_manage"]);
		assert.deepEqual(Object.keys(commands), ["subagents", "subagents-models", "subagents-watchdog"]);
		assert.deepEqual(shortcuts, ["alt+s", "alt+t"]);
		assert.ok(!events.includes("before_agent_start"), "no before_agent_start prompt injection");

		const completions = commands.subagents?.getArgumentCompletions?.("") as Array<{ value: string }>;
		assert.ok(Array.isArray(completions) && completions.some((c) => c.value === "models"));
		assert.ok(completions.some((c) => c.value === "watchdog"));
		const filtered = commands.subagents?.getArgumentCompletions?.("mo") as Array<{ value: string }>;
		assert.deepEqual(filtered.map((c) => c.value), ["models"]);
	});
});

describe("TUI progress tree & settings override persistence", () => {
	it("renders collapsible grouped tree and hides when idle", () => {
		const idleRun: RunRecord = {
			id: "aaa11111",
			agent: "researcher",
			label: "researcher",
			task: "t",
			cwd: "/tmp",
			status: "completed",
			async: true,
			startedAt: Date.now() - 5000,
			endedAt: Date.now(),
			logFile: "/tmp/a.log",
			output: "ok",
			toolCalls: 2,
		};
		assert.equal(renderProgressTreeLines([idleRun], false), undefined);

		const active1: RunRecord = {
			...idleRun,
			id: "bbb22222",
			status: "running",
			endedAt: undefined,
			groupId: "grp-1234",
			currentTool: "edit src/pelicanBike.js",
			toolCalls: 3,
		};
		const active2: RunRecord = {
			...idleRun,
			id: "ccc33333",
			agent: "reviewer",
			status: "waiting_reply",
			endedAt: undefined,
			groupId: "grp-1234",
			pendingQuestion: {
				reason: "need_decision",
				question: "Throw or return NaN?",
				askedAt: Date.now(),
				resolve: () => {},
				reject: () => {},
			},
			toolCalls: 1,
		};
		const expanded = renderProgressTreeLines([active1, active2], false);
		assert.ok(expanded && expanded.length === 4);
		assert.match(expanded[1]!, /grp-1234 \(2 parallel\)/);
		assert.match(expanded[2]!, /edit src\/pelicanBike\.js/);
		assert.match(expanded[3]!, /QUESTION: Throw or return NaN\?/);

		assert.match(expanded[2]!, /^    ├─ /);
		assert.match(expanded[3]!, /^    └─ /);

		const folded = renderProgressTreeLines([active1, active2], true);
		assert.ok(folded && folded.length === 1);
		assert.match(folded[0]!, /1 running · 1 needs reply/);

		// Ungrouped runs: only the last top-level run terminates the tree (└─);
		// earlier ones keep ├─, and a lone run is also └─.
		const solo1: RunRecord = { ...idleRun, id: "ddd44444", agent: "worker", status: "running", endedAt: undefined, startedAt: Date.now() - 4000 };
		const solo2: RunRecord = { ...idleRun, id: "eee55555", agent: "reviewer", status: "running", endedAt: undefined, startedAt: Date.now() - 9000 };
		const soloLines = renderProgressTreeLines([solo2, solo1], false);
		assert.ok(soloLines && soloLines.length === 3);
		assert.match(soloLines[1]!, /^  ├─ ● worker \[ddd44444\]/);
		assert.match(soloLines[2]!, /^  └─ ● reviewer \[eee55555\]/);

		const singleLines = renderProgressTreeLines([solo2], false);
		assert.ok(singleLines && singleLines.length === 2);
		assert.match(singleLines[1]!, /^  └─ ● reviewer \[eee55555\]/);
	});

	it("persists and resets agentOverrides in settings.json without clobbering other keys", () => {
		const tmp = makeTempDir("pi-lean-sub-settings-");
		fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ theme: "dark", defaultProvider: "cpa" }));

		saveAgentOverride("worker", { model: "cpa/glm-5.4", thinking: "high" }, tmp);
		const afterSet = JSON.parse(fs.readFileSync(path.join(tmp, "settings.json"), "utf8"));
		assert.equal(afterSet.theme, "dark");
		assert.equal(afterSet.subagents.agentOverrides.worker.model, "cpa/glm-5.4");
		assert.equal(afterSet.subagents.agentOverrides.worker.thinking, "high");

		saveAgentOverride("worker", null, tmp);
		const afterReset = JSON.parse(fs.readFileSync(path.join(tmp, "settings.json"), "utf8"));
		assert.equal(afterReset.subagents.agentOverrides.worker, undefined);
		assert.equal(afterReset.defaultProvider, "cpa");

		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("uses available/scoped models instead of full catalog and supports multi-token search", () => {
		const fakeCtx = {
			scopedModels: [],
			modelRegistry: {
				getAvailable: () => [
					{ provider: "cpa", id: "deepseek-v4.1-flash-free", maxTokens: 8192 },
					{ provider: "cpa", id: "glm-5.4", maxTokens: 8192 },
					{ provider: "cpa", id: "claude-opus-5-5", maxTokens: 8192 },
				],
				getAll: () => Array.from({ length: 100 }, (_, i) => ({ provider: "other", id: `m-${i}`, maxTokens: 4096 })),
			},
		};
		const models = resolveCandidateModels(fakeCtx as never);
		assert.deepEqual(models, ["cpa/claude-opus-5-5", "cpa/deepseek-v4.1-flash-free", "cpa/glm-5.4"]);

		assert.deepEqual(filterPickerItems(models, "cpa glm"), ["cpa/glm-5.4"]);
		assert.deepEqual(filterPickerItems(models, "opus"), ["cpa/claude-opus-5-5"]);
	});
});

describe("model-aware thinking choices", () => {
	it("filters thinking levels by the selected model's capabilities", () => {
		assert.deepEqual(supportedThinkingLevels(undefined), [
			"off",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		assert.deepEqual(supportedThinkingLevels({ provider: "cpa", id: "plain", reasoning: false } as never), ["off"]);
		assert.deepEqual(supportedThinkingLevels({ provider: "cpa", id: "base", reasoning: true } as never), [
			"off",
			"minimal",
			"low",
			"medium",
			"high",
		]);
		assert.deepEqual(
			supportedThinkingLevels({
				provider: "cpa",
				id: "mapped",
				reasoning: true,
				thinkingLevelMap: { minimal: null, high: "deep", xhigh: "max" },
			} as never),
			["off", "low", "medium", "high", "xhigh"],
		);
		assert.deepEqual(
			supportedThinkingLevels({
				provider: "cpa",
				id: "max-only",
				reasoning: true,
				thinkingLevelMap: { max: "max" },
			} as never),
			["off", "minimal", "low", "medium", "high", "max"],
		);
		assert.deepEqual(
			supportedThinkingLevels({
				provider: "cpa",
				id: "muse-ember-1.1-free",
				reasoning: true,
				thinkingLevelMap: {
					off: null,
					minimal: "minimal",
					low: "low",
					medium: "medium",
					high: "high",
					xhigh: "xhigh",
					max: "max",
				},
			} as never),
			["minimal", "low", "medium", "high", "xhigh", "max"],
		);
	});

	it("resolves the effective model from the agent model spec or parent model", () => {
		const parent = { provider: "cpa", id: "parent", reasoning: true, maxTokens: 8192 };
		const target = { provider: "cpa", id: "target", reasoning: false, maxTokens: 8192 };
		const fakeCtx = {
			model: parent,
			modelRegistry: {
				find: (provider: string, id: string) =>
					provider === "cpa" && id === "target" ? target : undefined,
				getAll: () => [parent, target],
			},
		};
		assert.equal(resolveAgentModel(fakeCtx as never, undefined), parent);
		assert.equal(resolveAgentModel(fakeCtx as never, "cpa/target"), target);
		assert.equal(resolveAgentModel(fakeCtx as never, "cpa/target:max"), target);
		assert.equal(resolveAgentModel(fakeCtx as never, "target"), target);
		assert.equal(resolveAgentModel(fakeCtx as never, "other/target"), undefined);
		assert.equal(resolveAgentModel(fakeCtx as never, "cpa/missing"), undefined);
	});
});

describe("multi-run result budget", () => {
	it("splits the inline output budget across runs in batch results", () => {
		const mk = (id: string, len: number): RunRecord => ({
			id,
			agent: "worker",
			label: "worker",
			task: "t",
			cwd: "/tmp",
			status: "completed",
			async: true,
			startedAt: Date.now() - 1000,
			endedAt: Date.now(),
			logFile: `/tmp/${id}.log`,
			output: "x".repeat(len),
			toolCalls: 0,
		});

		const single = formatResults([mk("r0", 15_000)]);
		assert.doesNotMatch(single, /truncated/);

		const batch = formatResults(["r1", "r2", "r3", "r4"].map((id) => mk(id, 10_000)));
		assert.ok(batch.length < 17_500, `batch length ${batch.length}`);
		assert.equal((batch.match(/truncated 6000 chars; use subagent_manage\(\{ action: "status"/g) ?? []).length, 4);

		const many = formatResults(Array.from({ length: 20 }, (_, i) => mk(`m${i}`, 2_500)));
		assert.equal((many.match(/truncated 500 chars/g) ?? []).length, 20);
	});
});
