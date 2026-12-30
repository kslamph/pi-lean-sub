import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadWatchdogConfig } from "./agents.ts";
import type { ChildSessionFactory } from "./child-session.ts";
import { cancelledTasksNote, formatCompactResult, formatResults, formatRunLine, syncEarlyReturnNote, syncParallelEarlyReturnNote } from "./format.ts";
import { readLogTail } from "./run-log.ts";
import { claimAfterReload, parkForReload } from "./reload.ts";
import { SubagentManager, type RunnerCallbacks } from "./runner.ts";
import { formatWatchdogState, Watchdog, type WatchdogCompleteFn, type WatchdogOptions } from "./watchdog.ts";
import {
	SUBAGENT_DESCRIPTION,
	SUBAGENT_MANAGE_DESCRIPTION,
	SUBAGENT_MANAGE_SNIPPET,
	SUBAGENT_SNIPPET,
	SubagentManageParams,
	SubagentParams,
} from "./schemas.ts";
import { openModelConfigTui, openWatchdogConfigTui, renderProgressTreeLines, SubagentDock } from "./tui.ts";
import { isActive } from "./run-state.ts";

const STATUS_KEY = "pi-lean-sub";
const WIDGET_KEY = "pi-lean-sub-tree";
const WAKE_CUSTOM_TYPE = "pi-lean-sub-wake";
const ASYNC_WAKE_NOTE =
	"Do not poll, and do not redo the child's task. With no other independent work, end your turn now.";

export function registerLeanSubagents(
	pi: ExtensionAPI,
	options?: { factory?: ChildSessionFactory; agentDir?: string; watchdog?: { completeFn?: WatchdogCompleteFn; getRegistry?: WatchdogOptions["getRegistry"]; getConfig?: WatchdogOptions["getConfig"] } },
): { manager: SubagentManager; watchdog: Watchdog } {
	let lastCtx: ExtensionContext | undefined;
	let disposed = false;
	let treeCollapsed = false;
	let dockOpen = false;
	let refreshTimer: NodeJS.Timeout | undefined;
	let capturedRegistry: ExtensionContext["modelRegistry"] | undefined;
	const captureRegistry = (ctx: ExtensionContext | undefined) => { try { if (ctx) capturedRegistry = ctx.modelRegistry; } catch {} };
	const sendWake = (content: string, details: Record<string, unknown>) => { if (disposed) return; try { pi.sendMessage({ customType: WAKE_CUSTOM_TYPE, content, display: true, details }, { deliverAs: "followUp", triggerTurn: true }); } catch {} };

	const stopRefreshTimer = () => {
		if (refreshTimer) {
			clearInterval(refreshTimer);
			refreshTimer = undefined;
		}
	};

	const updateUi = (ctx = lastCtx) => {
		if (disposed || !ctx?.hasUI) return;
		const runs = manager.listRuns();
		const running = runs.filter((r) => r.status === "running").length;
		const waiting = runs.filter((r) => r.status === "waiting_reply").length;

		if (running === 0 && waiting === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			stopRefreshTimer();
			return;
		}

		const parts: string[] = [];
		if (running > 0) parts.push(`${running} running`);
		if (waiting > 0) parts.push(`${waiting} needs reply`);
		parts.push(dockOpen ? "inspecting" : "Alt+S");
		ctx.ui.setStatus(STATUS_KEY, ` subagents: ${parts.join(" · ")} `);
		ctx.ui.setWidget(WIDGET_KEY, renderProgressTreeLines(runs, treeCollapsed), { placement: "belowEditor" });

		if (!refreshTimer) {
			refreshTimer = setInterval(() => updateUi(), 1000);
			refreshTimer.unref();
		}
	};

	const openInspector = async (ctx: ExtensionContext): Promise<void> => {
		lastCtx = ctx; captureRegistry(ctx);
		if (!ctx.hasUI) {
			const agents = manager.listAgents(ctx.cwd || process.cwd());
			const runs = manager.listRuns();
			const summary = [
				`Agents (${agents.length}): ${agents.map((a) => a.name).join(", ")}`,
				runs.length > 0 ? `Runs (${runs.length}):\n${runs.slice(0, 10).map(formatRunLine).join("\n")}` : "Runs: none",
			].join("\n");
			ctx.ui.notify(summary, "info");
			return;
		}
		dockOpen = true;
		updateUi(ctx);
		let nextAction: "close" | "models" = "close";
		try {
			nextAction = await ctx.ui.custom<"close" | "models">(
				(tui, theme, _kb, done) =>
					new SubagentDock(tui, theme, (res) => done(res), {
						getRuns: () => manager.listRuns(),
						stopRun: async (id) => {
							await manager.stopRun(id);
							updateUi(ctx);
						},
						openModels: async () => {
							await openModelConfigTui(ctx, options?.agentDir);
						},
					}),
				{
					overlay: true,
					overlayOptions: {
						anchor: "bottom-center",
						width: "96%",
						minWidth: 64,
						maxHeight: "65%",
						margin: { bottom: 1, left: 1, right: 1 },
					},
				},
			);
		} finally {
			dockOpen = false;
			updateUi(ctx);
		}
		if (nextAction === "models") {
			await openModelConfigTui(ctx, options?.agentDir);
		}
	};

	const callbacks: RunnerCallbacks = {
		onStateChange: () => updateUi(),
		onWake: sendWake,
		getParentCtx: () => lastCtx,
	};
	const createWatchdog = () => new Watchdog(manager, {
		getConfig: options?.watchdog?.getConfig ?? (() => loadWatchdogConfig(options?.agentDir)),
		getRegistry: options?.watchdog?.getRegistry ?? (() => capturedRegistry),
		completeFn: options?.watchdog?.completeFn,
		onWake: sendWake,
		notify: (msg) => { try { if (lastCtx?.hasUI) lastCtx.ui.notify(msg, "warning"); } catch {} },
	});
	let manager = new SubagentManager({ factory: options?.factory, agentDir: options?.agentDir, callbacks });
	let watchdog = createWatchdog();

	/** After /reload, continue with the runs of the previous extension instance. */
	const adoptRuns = (ctx: ExtensionContext): void => {
		const parked = claimAfterReload<SubagentManager>(ctx);
		if (!parked) return;
		if ("stop" in parked) {
			void parked.stop().then((ids) => {
				if (ids.length === 0) return;
				sendWake(`<subagents-stopped ids="${ids.join(",")}">\npi-lean-sub was updated by /reload, so its unfinished subagents and queued tasks were stopped; their ids no longer work. Relaunch what is still needed.\n</subagents-stopped>`, { runIds: ids });
			});
			return;
		}
		watchdog.stop();
		manager = parked.manager;
		for (const run of manager.listRuns()) run.watchdog = undefined; // its last report may not have been sent
		watchdog = createWatchdog();
		if (manager.listRuns().some(isActive)) watchdog.ensureStarted();
		manager.attach(callbacks);
	};

	const watchdogLine = (): string => formatWatchdogState(watchdog.getState());

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: SUBAGENT_DESCRIPTION,
		promptSnippet: SUBAGENT_SNIPPET,
		parameters: SubagentParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			lastCtx = ctx; captureRegistry(ctx);
			const isAsync = params.async ?? true;
			const baseCwd = ctx.cwd || process.cwd();

			try {
				if (params.resume) {
					if (!params.task?.trim()) {
						return { isError: true, content: [{ type: "text", text: "resume requires a non-empty task message." }], details: {} };
					}
					const run = await manager.resumeRun(params.resume, params.task, isAsync, baseCwd, signal, params.review);
					const earlyNote = isAsync ? "" : syncEarlyReturnNote(run);
					const text = isAsync
						? `Resumed ${run.id} (${run.agent}) in background. You will be woken with the result. ${ASYNC_WAKE_NOTE}`
						: formatCompactResult(run) + (earlyNote ? `\n${earlyNote}` : "");
					return { content: [{ type: "text", text }], details: { runId: run.id, status: run.status } };
				}

				if (params.tasks && params.tasks.length > 0) {
					const { groupId, runs, queued, cancelled } = await manager.launchParallel(params.tasks, isAsync, baseCwd, signal);
					if (isAsync) {
						const sharedCwd = new Map<string, number>();
						for (const t of params.tasks) {
							if (t.worktree) continue;
							const key = t.cwd ?? baseCwd;
							sharedCwd.set(key, (sharedCwd.get(key) ?? 0) + 1);
						}
						const collide = [...sharedCwd.values()].some((n) => n > 1);
						const lines = [
							`Started ${params.tasks.length} parallel subagents (group ${groupId}; status/stop accept it). You will be woken when all finish. ${ASYNC_WAKE_NOTE}`,
							...(collide
								? [`WARNING: 2+ tasks share a directory without worktree:true. If 2+ of them edit files: stop this group (subagent_manage stop ${groupId}), then relaunch with worktree:true.`]
								: []),
							...runs.map(formatRunLine),
						];
						return { content: [{ type: "text", text: lines.join("\n") }], details: { groupId, runIds: runs.map((r) => r.id) } };
					}
					const parNote = [syncParallelEarlyReturnNote(groupId, queued, runs), cancelledTasksNote(cancelled)].filter(Boolean).join("\n");
					const summary = formatResults(runs) + (parNote ? `\n${parNote}` : "");
					return { content: [{ type: "text", text: summary }], details: { groupId, runIds: runs.map((r) => r.id) } };
				}

				if (!params.agent?.trim() || !params.task?.trim()) {
					return {
						isError: true,
						content: [{ type: "text", text: "Provide { agent, task }, { tasks: [...] }, or { resume, task }. status/steer/reply/stop/logs live on subagent_manage." }],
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
						review: params.review,
						label: params.label,
						async: isAsync,
					},
					baseCwd,
					signal,
				);

				if (isAsync) {
					const wtNote = run.worktree ? ` (worktree: ${run.worktree.branch})` : "";
					return {
						content: [{ type: "text", text: `Started ${run.id} (${run.agent})${wtNote} in background. You will be woken with the result. ${ASYNC_WAKE_NOTE}` }],
						details: { runId: run.id, agent: run.agent, status: run.status },
					};
				}

				const earlyNote = syncEarlyReturnNote(run);
				return {
					content: [{ type: "text", text: formatCompactResult(run) + (earlyNote ? `\n${earlyNote}` : "") }],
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
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx; captureRegistry(ctx);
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
							content: [{ type: "text", text: `Agents:\n${agentLines.join("\n")}\n\nRuns:\n${runLines.join("\n")}\n\n${watchdogLine()}` }],
							details: { agentCount: agents.length, runCount: runs.length },
						};
					}

					case "status": {
						if (params.id) {
							const group = manager.resolveGroup(params.id);
							if (group.length > 0) {
								return { content: [{ type: "text", text: `${group.map(formatRunLine).join("\n")}\n${watchdogLine()}` }], details: { groupId: params.id, runIds: group.map((r) => r.id) } };
							}
							const run = manager.resolveRun(params.id);
							if (!run) return { isError: true, content: [{ type: "text", text: `Unknown run ID "${params.id}".` }], details: {} };
							return { content: [{ type: "text", text: `${formatCompactResult(run)}\n${watchdogLine()}` }], details: { runId: run.id, status: run.status } };
						}
						const runs = manager.listRuns();
						const text = `${runs.length > 0 ? runs.slice(0, 20).map(formatRunLine).join("\n") : "No subagent runs in this session."}\n${watchdogLine()}`;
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
		description: "Open interactive subagent progress tree & log inspector (/subagents [models|list|stop <id>|stop-all])",
		getArgumentCompletions(prefix) {
			const trimmed = prefix.trimStart();
			if (trimmed.startsWith("stop ")) {
				const idPrefix = trimmed.slice(5).trim().toLowerCase();
				const active = manager
					.listRuns()
					.filter((r) => isActive(r) && r.id.toLowerCase().startsWith(idPrefix));
				return active.map((r) => ({
					value: `stop ${r.id}`,
					label: r.id,
					description: `${r.agent} (${r.label}, ${r.status})`,
				}));
			}
			const subcommands = [
				{ value: "models", label: "models", description: "Configure per-agent model, thinking, automatic review, and enabled state" },
				{ value: "watchdog", label: "watchdog", description: "Configure hang watchdog model and idle thresholds" },
				{ value: "list", label: "list", description: "Print available agents and recent runs" },
				{ value: "stop ", label: "stop <id>", description: "Stop one active subagent by ID" },
				{ value: "stop-all", label: "stop-all", description: "Stop all active subagents" },
			];
			const lower = trimmed.toLowerCase();
			return subcommands.filter((c) => c.value.startsWith(lower) || c.label.startsWith(lower));
		},
		async handler(args, ctx) {
			lastCtx = ctx; captureRegistry(ctx);
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] === "models") {
				await openModelConfigTui(ctx, options?.agentDir);
				return;
			}
			if (parts[0] === "watchdog") {
				await openWatchdogConfigTui(ctx, options?.agentDir);
				return;
			}
			if (parts[0] === "list") {
				const agents = manager.listAgents(ctx.cwd || process.cwd());
				const runs = manager.listRuns();
				const summary = [
					`Agents (${agents.length}): ${agents.map((a) => a.name).join(", ")}`,
					runs.length > 0 ? `Runs (${runs.length}):\n${runs.slice(0, 10).map(formatRunLine).join("\n")}` : "Runs: none",
				].join("\n");
				ctx.ui.notify(summary, "info");
				return;
			}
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
			await openInspector(ctx);
		},
	});

	pi.registerCommand("subagents-models", {
		description: "Configure per-agent model, thinking level, automatic review, and enabled state in settings.json",
		async handler(_args, ctx) {
			lastCtx = ctx; captureRegistry(ctx);
			await openModelConfigTui(ctx, options?.agentDir);
		},
	});

	pi.registerCommand("subagents-watchdog", {
		description: "Configure subagent hang watchdog: model and idle thresholds in settings.json",
		async handler(_args, ctx) {
			lastCtx = ctx; captureRegistry(ctx);
			await openWatchdogConfigTui(ctx, options?.agentDir);
		},
	});

	pi.registerShortcut("alt+s", {
		description: "Open subagent progress tree & detail inspector",
		async handler(ctx) {
			await openInspector(ctx);
		},
	});

	pi.registerShortcut("alt+t", {
		description: "Collapse/expand live subagent progress tree",
		handler(ctx) {
			lastCtx = ctx; captureRegistry(ctx);
			treeCollapsed = !treeCollapsed;
			updateUi(ctx);
		},
	});

	pi.on("session_start", (ev, ctx) => {
		lastCtx = ctx; captureRegistry(ctx);
		if (ev.reason === "reload") adoptRuns(ctx);
		updateUi(ctx);
	});

	pi.on("session_shutdown", async (ev, ctx) => {
		disposed = true;
		stopRefreshTimer();
		watchdog.stop();
		if (ev.reason === "reload" && manager.listRuns().length > 0) {
			const parked = manager;
			parked.suspend();
			parkForReload(ctx, parked, () => parked.stopAll());
			return;
		}
		await manager.stopAll();
	});

	return { get manager() { return manager; }, get watchdog() { return watchdog; } };
}

export default function piLeanSubagents(pi: ExtensionAPI): void {
	registerLeanSubagents(pi);
}
