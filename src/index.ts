import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readLogTail, SubagentManager, type ChildSessionFactory } from "./runner.ts";
import {
	SUBAGENT_DESCRIPTION,
	SUBAGENT_MANAGE_DESCRIPTION,
	SUBAGENT_MANAGE_SNIPPET,
	SUBAGENT_SNIPPET,
	SubagentManageParams,
	SubagentParams,
} from "./schemas.ts";
import type { RunRecord } from "./types.ts";

const STATUS_KEY = "pi-lean-subagents";
const WAKE_CUSTOM_TYPE = "pi-lean-subagents-wake";

function formatRunLine(r: RunRecord): string {
	const dur = ((r.endedAt ?? Date.now()) - r.startedAt) / 1000;
	const extra =
		r.status === "waiting_reply" && r.pendingQuestion
			? ` — QUESTION: ${r.pendingQuestion.question.slice(0, 120)}`
			: r.worktree && !r.worktree.cleaned
				? ` — branch:${r.worktree.branch}`
				: "";
	return `- ${r.id} [${r.status}] ${r.agent} (${r.label}, ${dur.toFixed(1)}s)${extra}`;
}

export function registerLeanSubagents(
	pi: ExtensionAPI,
	options?: { factory?: ChildSessionFactory; agentDir?: string },
): { manager: SubagentManager } {
	let lastCtx: ExtensionContext | undefined;
	let disposed = false;

	const updateFooter = () => {
		if (disposed || !lastCtx?.hasUI) return;
		const runs = manager.listRuns();
		const running = runs.filter((r) => r.status === "running").length;
		const waiting = runs.filter((r) => r.status === "waiting_reply").length;
		if (running === 0 && waiting === 0) {
			lastCtx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const parts: string[] = [];
		if (running > 0) parts.push(`${running} running`);
		if (waiting > 0) parts.push(`${waiting} needs reply`);
		lastCtx.ui.setStatus(STATUS_KEY, ` subagents: ${parts.join(" · ")} `);
	};

	const manager = new SubagentManager({
		factory: options?.factory,
		agentDir: options?.agentDir,
		callbacks: {
			onStateChange: () => updateFooter(),
			onWake: (content, details) => {
				if (disposed) return;
				try {
					pi.sendMessage(
						{
							customType: WAKE_CUSTOM_TYPE,
							content,
							display: true,
							details,
						},
						{ deliverAs: "followUp", triggerTurn: true },
					);
				} catch {
					// Ignore wake delivery failure if session is already closing
				}
			},
		},
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: SUBAGENT_DESCRIPTION,
		promptSnippet: SUBAGENT_SNIPPET,
		parameters: SubagentParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			const isAsync = params.async ?? true;
			const baseCwd = ctx.cwd || process.cwd();

			try {
				if (params.resume) {
					if (!params.task?.trim()) {
						return { isError: true, content: [{ type: "text", text: "resume requires a non-empty task message." }], details: {} };
					}
					const run = await manager.resumeRun(params.resume, params.task, isAsync, ctx, baseCwd);
					const text = isAsync
						? `Resumed ${run.id} (${run.agent}) in background. You will be woken on completion.`
						: manager.formatCompactResult(run);
					return { content: [{ type: "text", text }], details: { runId: run.id, status: run.status } };
				}

				if (params.tasks && params.tasks.length > 0) {
					const { groupId, runs } = await manager.launchParallel(params.tasks, isAsync, ctx, baseCwd);
					if (isAsync) {
						const lines = [
							`Started ${params.tasks.length} parallel subagents (group ${groupId}). You will be woken when all finish.`,
							...runs.map(formatRunLine),
						];
						return { content: [{ type: "text", text: lines.join("\n") }], details: { groupId, runIds: runs.map((r) => r.id) } };
					}
					const summary = runs.map((r) => manager.formatCompactResult(r)).join("\n\n---\n\n");
					return { content: [{ type: "text", text: summary }], details: { groupId, runIds: runs.map((r) => r.id) } };
				}

				if (!params.agent?.trim() || !params.task?.trim()) {
					return {
						isError: true,
						content: [{ type: "text", text: "Provide { agent, task }, { tasks: [...] }, or { resume, task }." }],
						details: {},
					};
				}

				const run = await manager.launchSingle(
					{
						agent: params.agent,
						task: params.task,
						model: params.model,
						cwd: params.cwd,
						worktree: params.worktree,
						label: params.label,
						async: isAsync,
					},
					ctx,
					baseCwd,
				);

				if (isAsync) {
					const wtNote = run.worktree ? ` (worktree: ${run.worktree.branch})` : "";
					return {
						content: [{ type: "text", text: `Started ${run.id} (${run.agent})${wtNote} in background. You will be woken on completion.` }],
						details: { runId: run.id, agent: run.agent, status: run.status },
					};
				}

				return {
					content: [{ type: "text", text: manager.formatCompactResult(run) }],
					details: { runId: run.id, agent: run.agent, status: run.status },
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return { isError: true, content: [{ type: "text", text: msg }], details: { error: msg } };
			}
		},
	});

	pi.registerTool({
		name: "subagent_manage",
		label: "Subagent Manage",
		description: SUBAGENT_MANAGE_DESCRIPTION,
		promptSnippet: SUBAGENT_MANAGE_SNIPPET,
		parameters: SubagentManageParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			lastCtx = ctx;
			const baseCwd = ctx.cwd || process.cwd();

			try {
				switch (params.action) {
					case "list": {
						const agents = manager.listAgents(baseCwd);
						const runs = manager.listRuns();
						const agentLines = agents.map(
							(a) => `- ${a.name} [${a.source}]${a.model ? ` (${a.model}${a.thinking ? `:${a.thinking}` : ""})` : a.thinking ? ` (:${a.thinking})` : ""} — ${a.description}`,
						);
						const runLines = runs.length > 0 ? runs.slice(0, 20).map(formatRunLine) : ["(none)"];
						return {
							content: [{ type: "text", text: `Agents:\n${agentLines.join("\n")}\n\nRuns:\n${runLines.join("\n")}` }],
							details: { agentCount: agents.length, runCount: runs.length },
						};
					}

					case "status": {
						if (params.id) {
							const run = manager.resolveRun(params.id);
							if (!run) return { isError: true, content: [{ type: "text", text: `Unknown run ID "${params.id}".` }], details: {} };
							return { content: [{ type: "text", text: manager.formatCompactResult(run) }], details: { runId: run.id, status: run.status } };
						}
						const runs = manager.listRuns();
						const text = runs.length > 0 ? runs.slice(0, 20).map(formatRunLine).join("\n") : "No subagent runs in this session.";
						return { content: [{ type: "text", text }], details: { count: runs.length } };
					}

					case "steer": {
						if (!params.id || !params.message?.trim()) {
							return { isError: true, content: [{ type: "text", text: "steer requires id and message." }], details: {} };
						}
						const text = await manager.steerRun(params.id, params.message);
						return { content: [{ type: "text", text }], details: { id: params.id } };
					}

					case "reply": {
						if (!params.id || !params.message?.trim()) {
							return { isError: true, content: [{ type: "text", text: "reply requires id and message." }], details: {} };
						}
						const text = manager.replyRun(params.id, params.message);
						return { content: [{ type: "text", text }], details: { id: params.id } };
					}

					case "wait": {
						const text = await manager.waitForRuns({ id: params.id, timeoutMs: params.timeoutMs, signal });
						return { content: [{ type: "text", text }], details: { id: params.id } };
					}

					case "stop": {
						if (!params.id) {
							await manager.stopAll();
							return { content: [{ type: "text", text: "Stopped all active subagents." }], details: {} };
						}
						const text = await manager.stopRun(params.id);
						return { content: [{ type: "text", text }], details: { id: params.id } };
					}

					case "logs": {
						if (!params.id) return { isError: true, content: [{ type: "text", text: "logs requires id." }], details: {} };
						const run = manager.resolveRun(params.id);
						if (!run) return { isError: true, content: [{ type: "text", text: `Unknown run ID "${params.id}".` }], details: {} };
						return {
							content: [{ type: "text", text: readLogTail(run.logFile, params.maxBytes) }],
							details: { runId: run.id, logFile: run.logFile },
						};
					}

					case "cleanup": {
						if (!params.id) return { isError: true, content: [{ type: "text", text: "cleanup requires id." }], details: {} };
						const deleteBranch = params.message?.trim().toLowerCase() === "delete-branch";
						const text = manager.cleanupRunWorktree(params.id, deleteBranch);
						return { content: [{ type: "text", text }], details: { id: params.id, deleteBranch } };
					}

					default:
						return { isError: true, content: [{ type: "text", text: `Unknown action "${String(params.action)}".` }], details: {} };
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return { isError: true, content: [{ type: "text", text: msg }], details: { error: msg } };
			}
		},
	});

	pi.registerCommand("subagents", {
		description: "Show available subagents and runs, or stop runs (/subagents [stop <id>|stop-all])",
		async handler(args, ctx) {
			lastCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] === "stop-all") {
				await manager.stopAll();
				ctx.ui.notify("Stopped all active subagents.", "info");
				return;
			}
			if (parts[0] === "stop" && parts[1]) {
				try {
					const msg = await manager.stopRun(parts[1]);
					ctx.ui.notify(msg, "info");
				} catch (err) {
					ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				}
				return;
			}
			const agents = manager.listAgents(ctx.cwd || process.cwd());
			const runs = manager.listRuns();
			const summary = [
				`Agents (${agents.length}): ${agents.map((a) => a.name).join(", ")}`,
				runs.length > 0 ? `Runs (${runs.length}):\n${runs.slice(0, 10).map(formatRunLine).join("\n")}` : "Runs: none",
			].join("\n");
			ctx.ui.notify(summary, "info");
		},
	});

	pi.on("session_start", (_ev, ctx) => {
		lastCtx = ctx;
		updateFooter();
	});

	pi.on("session_shutdown", async () => {
		disposed = true;
		await manager.stopAll();
	});

	return { manager };
}

export default function piLeanSubagents(pi: ExtensionAPI): void {
	registerLeanSubagents(pi);
}
