import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	SessionManager,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents, getAgentDir, normalizeThinking, parseModelSpec, resolveAgent } from "./agents.ts";
import type { AgentDef, RunRecord, RunSessionHandle, SingleTaskInput, ThinkingLevel } from "./types.ts";
import { cleanupWorktree, createWorktree, summarizeWorktree } from "./worktree.ts";

const BUILTIN_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor"]);
const INLINE_OUTPUT_MAX = 16_000;
/** Per-run output floor when several runs share the INLINE_OUTPUT_MAX budget. */
const MULTI_OUTPUT_MIN = 2_000;
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_WAIT_MS = 300_000;
const DEFAULT_CONCURRENCY = 4;

export interface ChildSessionFactoryInput {
	run: RunRecord;
	agent: AgentDef;
	cwd: string;
	sessionFile: string;
	resume: boolean;
	parentCtx?: ExtensionContext;
	contactSupervisorTool: ToolDefinition;
	onTextDelta: (text: string) => void;
	onToolEvent?: (ev: { type: "start" | "end"; toolName: string; detail?: string }) => void;
}

export type ChildSessionFactory = (input: ChildSessionFactoryInput) => Promise<{
	handle: RunSessionHandle;
	getFinalText: () => string;
}>;

export interface RunnerCallbacks {
	onWake?: (message: string, details: Record<string, unknown>) => void;
	onStateChange?: () => void;
}

function shortId(): string {
	return crypto.randomBytes(4).toString("hex");
}

function extractAssistantText(messages: readonly unknown[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as { role?: string; content?: unknown } | undefined;
		if (!msg || msg.role !== "assistant") continue;
		if (typeof msg.content === "string") return msg.content;
		if (Array.isArray(msg.content)) {
			const texts = msg.content
				.filter((c): c is { type: string; text: string } => typeof c === "object" && c !== null && (c as { type?: string }).type === "text" && typeof (c as { text?: string }).text === "string")
				.map((c) => c.text);
			if (texts.length > 0) return texts.join("\n");
		}
	}
	return "";
}

function truncateInline(text: string, logFile: string, runId: string, max = INLINE_OUTPUT_MAX): string {
	if (text.length <= max) return text;
	const head = text.slice(0, max);
	const more = max < INLINE_OUTPUT_MAX ? `subagent_manage({ action: "status", id: "${runId}" }), ` : "";
	return `${head}\n\n[truncated ${text.length - max} chars; use ${more}subagent_manage({ action: "logs", id: "${runId}" }) or read ${logFile}]`;
}

function appendLogBounded(logFile: string, chunk: string): void {
	try {
		const stat = fs.existsSync(logFile) ? fs.statSync(logFile) : undefined;
		if (stat && stat.size >= LOG_MAX_BYTES) return;
		fs.appendFileSync(logFile, chunk, "utf8");
	} catch {
		// Best-effort log write
	}
}

export function readLogTail(logFile: string, maxBytes = 16_384): string {
	const capped = Math.min(Math.max(256, maxBytes), 51_200);
	if (!fs.existsSync(logFile)) return "(no log file)";
	const stat = fs.statSync(logFile);
	if (stat.size === 0) return "(empty log)";
	const start = Math.max(0, stat.size - capped);
	const fd = fs.openSync(logFile, "r");
	try {
		const buf = Buffer.alloc(stat.size - start);
		fs.readSync(fd, buf, 0, buf.length, start);
		const prefix = start > 0 ? `[showing last ${buf.length} of ${stat.size} bytes]\n` : "";
		return prefix + buf.toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

function needsExtensionTools(tools: readonly string[] | undefined): boolean {
	if (!tools || tools.length === 0) return false;
	return tools.some((t) => !BUILTIN_TOOLS.has(t));
}

function inheritParentProviders(
	targetRuntime: {
		getRegisteredProviderIds(): readonly string[];
		registerNativeProvider(provider: unknown): void;
		registerProvider(id: string, config: unknown): void;
	},
	parentCtx: ExtensionContext | undefined,
): void {
	const reg = parentCtx?.modelRegistry;
	if (!reg) return;
	const existing = new Set(targetRuntime.getRegisteredProviderIds());
	for (const id of reg.getRegisteredProviderIds()) {
		if (existing.has(id)) continue;
		const native = reg.getRegisteredNativeProvider(id);
		if (native) {
			targetRuntime.registerNativeProvider(native);
			continue;
		}
		const cfg = reg.getRegisteredProviderConfig(id);
		if (cfg) {
			targetRuntime.registerProvider(id, cfg);
		}
	}
}

export async function defaultChildSessionFactory(input: ChildSessionFactoryInput): Promise<{
	handle: RunSessionHandle;
	getFinalText: () => string;
}> {
	const { run, agent, cwd, sessionFile, parentCtx, contactSupervisorTool, onTextDelta, onToolEvent } = input;
	const agentDir = getAgentDir();
	const loadExtensions = needsExtensionTools(agent.tools);

	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: {
			noExtensions: !loadExtensions,
			noSkills: !agent.inheritSkills,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: !agent.inheritProjectContext,
			systemPrompt: agent.systemPrompt || undefined,
		},
	});

	inheritParentProviders(services.modelRuntime as unknown as Parameters<typeof inheritParentProviders>[0], parentCtx);

	const parsedSpec = parseModelSpec(run.modelSpec ?? agent.model);
	const thinkingLevel: ThinkingLevel | undefined = run.thinking ?? parsedSpec.thinking ?? agent.thinking;

	let resolvedModel = parentCtx?.model;
	if (parsedSpec.modelId) {
		const candidates = services.modelRuntime.getAllModels(parsedSpec.provider);
		const exact = candidates.find((m) => m.id === parsedSpec.modelId && "maxTokens" in m);
		if (!exact || !("maxTokens" in exact)) {
			throw new Error(`Unknown model "${run.modelSpec ?? agent.model}" for agent "${agent.name}".`);
		}
		resolvedModel = exact;
	}

	const sessionManager = SessionManager.open(sessionFile);
	const toolList = agent.tools ? [...agent.tools] : undefined;
	if (toolList && !toolList.includes("contact_supervisor")) {
		toolList.push("contact_supervisor");
	}

	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager,
		model: resolvedModel,
		thinkingLevel,
		tools: toolList,
		excludeTools: ["subagent", "subagent_manage"],
		customTools: [contactSupervisorTool],
	});

	let lastAssistantText = "";
	const summarizeToolArgs = (args: unknown): string | undefined => {
		if (!args || typeof args !== "object") return undefined;
		const rec = args as Record<string, unknown>;
		for (const key of ["path", "file", "command", "pattern", "query", "url", "message"]) {
			if (typeof rec[key] === "string" && rec[key]) {
				return rec[key].replace(/\s+/g, " ").slice(0, 60);
			}
		}
		return undefined;
	};
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_start") {
			const e = event as { toolName?: string; args?: unknown };
			if (e.toolName) onToolEvent?.({ type: "start", toolName: e.toolName, detail: summarizeToolArgs(e.args) });
		} else if (event.type === "tool_execution_end") {
			const e = event as { toolName?: string };
			if (e.toolName) onToolEvent?.({ type: "end", toolName: e.toolName });
		} else if (event.type === "message_update") {
			const ae = event.assistantMessageEvent;
			if (ae && ae.type === "text_delta" && typeof ae.delta === "string") {
				onTextDelta(ae.delta);
			}
		} else if (event.type === "message_end" && event.message?.role === "assistant") {
			const txt = extractAssistantText([event.message]);
			if (txt) lastAssistantText = txt;
		}
	});

	const handle: RunSessionHandle = {
		prompt: (text) => session.prompt(text),
		steer: async (text) => {
			await session.steer(text);
		},
		abort: () => session.abort(),
		dispose: () => {
			unsubscribe();
			session.dispose();
		},
	};

	return {
		handle,
		getFinalText: () => lastAssistantText || extractAssistantText(session.messages),
	};
}

export class SubagentManager {
	private readonly runs = new Map<string, RunRecord>();
	private readonly waiters = new Set<() => void>();
	private readonly factory: ChildSessionFactory;
	private readonly callbacks: RunnerCallbacks;
	private readonly agentDir?: string;

	constructor(options?: { factory?: ChildSessionFactory; callbacks?: RunnerCallbacks; agentDir?: string }) {
		this.factory = options?.factory ?? defaultChildSessionFactory;
		this.callbacks = options?.callbacks ?? {};
		this.agentDir = options?.agentDir;
	}

	listAgents(cwd: string): AgentDef[] {
		return discoverAgents({ cwd, agentDir: this.agentDir });
	}

	listRuns(): RunRecord[] {
		return [...this.runs.values()].sort((a, b) => b.startedAt - a.startedAt);
	}

	activeCount(): number {
		let n = 0;
		for (const r of this.runs.values()) {
			if (r.status === "running" || r.status === "waiting_reply") n++;
		}
		return n;
	}

	resolveRun(idOrPrefix: string): RunRecord | undefined {
		const q = idOrPrefix.trim();
		if (!q) return undefined;
		const exact = this.runs.get(q);
		if (exact) return exact;
		const matches = [...this.runs.values()].filter((r) => r.id.startsWith(q));
		return matches.length === 1 ? matches[0] : undefined;
	}

	private notifyChange(): void {
		for (const wake of this.waiters) wake();
		this.callbacks.onStateChange?.();
	}

	private buildContactSupervisorTool(run: RunRecord): ToolDefinition {
		return {
			name: "contact_supervisor",
			label: "Contact Supervisor",
			description: "Ask the coordinator session for a blocking decision (reason: need_decision) or send a non-blocking progress_update.",
			parameters: Type.Object({
				reason: Type.Optional(Type.String({ enum: ["need_decision", "progress_update"] })),
				message: Type.String({ minLength: 1, description: "Question or progress update for the coordinator." }),
			}),
			execute: async (_toolCallId, rawParams, signal) => {
				const params = rawParams as { reason?: string; message?: string };
				const reason = params.reason ?? "need_decision";
				const question = (params.message ?? "").trim();
				appendLogBounded(run.logFile, `\n[contact_supervisor:${reason}] ${question}\n`);

				if (reason === "progress_update") {
					this.callbacks.onWake?.(
						`<subagent-progress id="${run.id}" agent="${run.agent}">\n${question}\n</subagent-progress>`,
						{ runId: run.id, agent: run.agent, reason },
					);
					return { content: [{ type: "text", text: "Progress update sent to coordinator." }], details: { delivered: true } };
				}

				const answer = await new Promise<string>((resolve, reject) => {
					const onAbort = () => {
						if (run.pendingQuestion) run.pendingQuestion = undefined;
						reject(new Error("Aborted while waiting for coordinator reply."));
					};
					if (signal?.aborted) {
						onAbort();
						return;
					}
					signal?.addEventListener("abort", onAbort, { once: true });

					run.status = "waiting_reply";
					run.pendingQuestion = {
						reason,
						question,
						askedAt: Date.now(),
						resolve: (ans) => {
							signal?.removeEventListener("abort", onAbort);
							run.pendingQuestion = undefined;
							run.status = "running";
							this.notifyChange();
							resolve(ans);
						},
						reject: (err) => {
							signal?.removeEventListener("abort", onAbort);
							run.pendingQuestion = undefined;
							reject(err);
						},
					};
					this.notifyChange();
					this.callbacks.onWake?.(
						`<subagent-question id="${run.id}" agent="${run.agent}" label="${run.label}">\n${question}\n\nReply with: subagent_manage({ action: "reply", id: "${run.id}", message: "..." })\n</subagent-question>`,
						{ runId: run.id, agent: run.agent, reason },
					);
				});

				appendLogBounded(run.logFile, `[coordinator-reply] ${answer}\n`);
				return { content: [{ type: "text", text: `Coordinator reply:\n${answer}` }], details: { replied: true } };
			},
		};
	}

	async launchSingle(
		input: SingleTaskInput & { async: boolean; groupId?: string; suppressWake?: boolean },
		parentCtx: ExtensionContext | undefined,
		baseCwd: string,
	): Promise<RunRecord> {
		const maxDepth = Number(process.env.PI_LEAN_SUBAGENTS_MAX_DEPTH ?? "1");
		const curDepth = Number(process.env.PI_LEAN_SUBAGENT_DEPTH ?? "0");
		if (curDepth >= maxDepth) {
			throw new Error(`Subagent recursion limit reached (depth ${curDepth} >= max ${maxDepth}).`);
		}

		const agents = this.listAgents(baseCwd);
		const agent = resolveAgent(input.agent, agents);
		if (!agent) {
			const available = agents.map((a) => a.name).join(", ");
			throw new Error(`Unknown agent "${input.agent}". Available: ${available || "(none)"}`);
		}

		const id = shortId();
		const targetCwd = input.cwd ? path.resolve(baseCwd, input.cwd) : baseCwd;
		const subDir = path.join(baseCwd, ".pi", "subagents");
		const sessionsDir = path.join(subDir, "sessions");
		fs.mkdirSync(sessionsDir, { recursive: true });

		const logFile = path.join(subDir, `${id}.log`);
		const sessionFile = path.join(sessionsDir, `${id}.jsonl`);

		let worktree = undefined;
		let effectiveCwd = targetCwd;
		if (input.worktree) {
			worktree = createWorktree(targetCwd, id);
			effectiveCwd = worktree.path;
		}

		const parsedOverride = parseModelSpec(input.model);
		const run: RunRecord = {
			id,
			agent: agent.name,
			label: (input.label || `${agent.name} task`).slice(0, 60),
			task: input.task,
			cwd: effectiveCwd,
			modelSpec: input.model ?? agent.model,
			thinking: parsedOverride.thinking ?? normalizeThinking(agent.thinking),
			status: "running",
			async: input.async,
			startedAt: Date.now(),
			sessionFile,
			logFile,
			output: "",
			worktree,
			groupId: input.groupId,
			toolCalls: 0,
		};

		this.runs.set(id, run);
		appendLogBounded(logFile, `# subagent ${id} (${agent.name}) cwd=${effectiveCwd}\n# task: ${input.task}\n\n`);
		this.notifyChange();

		const execPromise = this.executeRun(run, agent, false, input.task, parentCtx, input.suppressWake ?? false);
		run.donePromise = execPromise;

		if (!input.async) {
			await execPromise;
		}
		return run;
	}

	async resumeRun(
		idOrPrefix: string,
		message: string,
		isAsync: boolean,
		parentCtx: ExtensionContext | undefined,
		baseCwd: string,
	): Promise<RunRecord> {
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (run.status === "running" || run.status === "waiting_reply") {
			throw new Error(`Run ${run.id} is still ${run.status}; use steer or reply instead of resume.`);
		}
		if (!run.sessionFile || !fs.existsSync(run.sessionFile)) {
			throw new Error(`Run ${run.id} has no persisted session file to resume.`);
		}

		const agents = this.listAgents(baseCwd);
		const agent = resolveAgent(run.agent, agents);
		if (!agent) throw new Error(`Agent "${run.agent}" is no longer available.`);

		run.status = "running";
		run.endedAt = undefined;
		run.error = undefined;
		run.async = isAsync;
		appendLogBounded(run.logFile, `\n\n# resume: ${message}\n\n`);
		this.notifyChange();

		const execPromise = this.executeRun(run, agent, true, message, parentCtx, false);
		run.donePromise = execPromise;

		if (!isAsync) {
			await execPromise;
		}
		return run;
	}

	private async executeRun(
		run: RunRecord,
		agent: AgentDef,
		isResume: boolean,
		promptText: string,
		parentCtx: ExtensionContext | undefined,
		suppressWake: boolean,
	): Promise<RunRecord> {
		let handle: RunSessionHandle | undefined;
		try {
			const created = await this.factory({
				run,
				agent,
				cwd: run.cwd,
				sessionFile: run.sessionFile!,
				resume: isResume,
				parentCtx,
				contactSupervisorTool: this.buildContactSupervisorTool(run),
				onTextDelta: (delta) => appendLogBounded(run.logFile, delta),
				onToolEvent: (ev) => {
					if (ev.type === "start") {
						run.toolCalls += 1;
						run.currentTool = ev.detail ? `${ev.toolName} ${ev.detail}` : ev.toolName;
						run.lastActivity = run.currentTool;
						appendLogBounded(run.logFile, `\n[tool] ${run.currentTool}\n`);
					} else {
						run.currentTool = undefined;
					}
					this.notifyChange();
				},
			});
			handle = created.handle;
			run.session = handle;

			await handle.prompt(promptText);

			if (run.status !== "stopped") {
				run.output = created.getFinalText().trim();
				run.status = "completed";
			}
		} catch (err) {
			if (run.status !== "stopped") {
				run.status = "failed";
				run.error = err instanceof Error ? err.message : String(err);
				appendLogBounded(run.logFile, `\n[error] ${run.error}\n`);
			}
		} finally {
			run.endedAt = Date.now();
			run.session = undefined;
			run.currentTool = undefined;
			if (run.pendingQuestion) {
				run.pendingQuestion.reject(new Error(`Run ${run.id} ended (${run.status}).`));
				run.pendingQuestion = undefined;
			}
			try {
				handle?.dispose();
			} catch {
				// ignore dispose errors
			}
			if (run.worktree) {
				run.worktreeSummary = summarizeWorktree(run.worktree);
			}
			this.notifyChange();

			if (run.async && !suppressWake) {
				this.callbacks.onWake?.(this.formatWakeMessage(run), {
					runId: run.id,
					agent: run.agent,
					status: run.status,
				});
			}
		}
		return run;
	}

	async launchParallel(
		tasks: readonly SingleTaskInput[],
		isAsync: boolean,
		parentCtx: ExtensionContext | undefined,
		baseCwd: string,
	): Promise<{ groupId: string; runs: RunRecord[] }> {
		const groupId = `grp-${shortId()}`;
		const maxConc = Math.max(1, Number(process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY ?? String(DEFAULT_CONCURRENCY)));
		const runs: RunRecord[] = new Array(tasks.length);

		const runAll = async () => {
			let nextIdx = 0;
			const workers = Array.from({ length: Math.min(maxConc, tasks.length) }, async () => {
				while (nextIdx < tasks.length) {
					const idx = nextIdx++;
					const t = tasks[idx]!;
					const r = await this.launchSingle(
						{ ...t, async: true, groupId, suppressWake: true },
						parentCtx,
						baseCwd,
					);
					runs[idx] = r;
					await r.donePromise;
				}
			});
			await Promise.all(workers);
			if (isAsync) {
				const summary = this.formatResults(runs);
				this.callbacks.onWake?.(
					`<subagent-batch-complete groupId="${groupId}" count="${runs.length}">\n${summary}\n</subagent-batch-complete>`,
					{ groupId, count: runs.length },
				);
			}
		};

		if (isAsync) {
			// Launch first batch immediately so IDs are available right away
			const initial = Math.min(maxConc, tasks.length);
			for (let i = 0; i < initial; i++) {
				const t = tasks[i]!;
				runs[i] = await this.launchSingle(
					{ ...t, async: true, groupId, suppressWake: true },
					parentCtx,
					baseCwd,
				);
			}
			let nextIdx = initial;
			const finishBatch = async () => {
				const slots = Array.from({ length: initial }, async (_, slotIdx) => {
					await runs[slotIdx]?.donePromise;
					while (nextIdx < tasks.length) {
						const idx = nextIdx++;
						const t = tasks[idx]!;
						runs[idx] = await this.launchSingle(
							{ ...t, async: true, groupId, suppressWake: true },
							parentCtx,
							baseCwd,
						);
						await runs[idx]?.donePromise;
					}
				});
				await Promise.all(slots);
				const summary = this.formatResults(runs.filter(Boolean));
				this.callbacks.onWake?.(
					`<subagent-batch-complete groupId="${groupId}" count="${runs.length}">\n${summary}\n</subagent-batch-complete>`,
					{ groupId, count: runs.length },
				);
			};
			void finishBatch();
			return { groupId, runs: runs.filter(Boolean) };
		}

		await runAll();
		return { groupId, runs };
	}

	async steerRun(idOrPrefix: string, message: string): Promise<string> {
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (!run.session || run.status !== "running") {
			return `Run ${run.id} is ${run.status}; cannot steer (running only).\n${this.formatCompactResult(run)}`;
		}
		await run.session.steer(message);
		appendLogBounded(run.logFile, `\n[steer] ${message}\n`);
		return `Steered ${run.id} (${run.agent}).`;
	}

	replyRun(idOrPrefix: string, message: string): string {
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (!run.pendingQuestion || run.status !== "waiting_reply") {
			throw new Error(`Run ${run.id} is not waiting for a reply (status: ${run.status}).`);
		}
		run.pendingQuestion.resolve(message);
		return `Replied to ${run.id} (${run.agent}).`;
	}

	/** Runs belonging to a group id (grp-...); empty if none. */
	resolveGroup(idOrPrefix: string): RunRecord[] {
		const q = idOrPrefix.trim();
		if (!q.startsWith("grp-")) return [];
		return [...this.runs.values()].filter((r) => r.groupId?.startsWith(q));
	}

	async stopRun(idOrPrefix: string): Promise<string> {
		const group = this.resolveGroup(idOrPrefix);
		if (group.length > 0) {
			return (await Promise.all(group.map((r) => this.stopRun(r.id)))).join("\n");
		}
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (run.status !== "running" && run.status !== "waiting_reply") {
			return `Run ${run.id} already ${run.status}.`;
		}
		run.status = "stopped";
		if (run.pendingQuestion) {
			run.pendingQuestion.reject(new Error("Stopped by coordinator."));
			run.pendingQuestion = undefined;
		}
		try {
			await run.session?.abort();
		} catch {
			// ignore abort errors
		}
		this.notifyChange();
		return `Stopped ${run.id} (${run.agent}).`;
	}

	async stopAll(): Promise<void> {
		const active = [...this.runs.values()].filter((r) => r.status === "running" || r.status === "waiting_reply");
		await Promise.all(active.map((r) => this.stopRun(r.id)));
	}

	async waitForRuns(options: { id?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
		const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
		const targets = options.id
			? (() => {
					const q = options.id.trim();
					const byGroup = [...this.runs.values()].filter((r) => r.groupId === q || (r.groupId && r.groupId.startsWith(q)));
					if (byGroup.length > 0) return byGroup;
					const r = this.resolveRun(q);
					if (!r) throw new Error(`Unknown run ID "${options.id}".`);
					return [r];
				})()
			: [...this.runs.values()].filter((r) => r.status === "running" || r.status === "waiting_reply");

		if (targets.length === 0) {
			return "No active subagents to wait for.";
		}

		const isSettled = () =>
			targets.every((r) => r.status !== "running") || targets.some((r) => r.status === "waiting_reply");

		if (!isSettled()) {
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					this.waiters.delete(check);
					options.signal?.removeEventListener("abort", finish);
					resolve();
				};
				const check = () => {
					if (isSettled()) finish();
				};
				const timer = setTimeout(finish, timeoutMs);
				this.waiters.add(check);
				options.signal?.addEventListener("abort", finish, { once: true });
			});
		}

		return this.formatResults(targets);
	}

	cleanupRunWorktree(idOrPrefix: string, deleteBranch = false): string {
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (!run.worktree) return `Run ${run.id} has no worktree.`;
		if (run.status === "running" || run.status === "waiting_reply") {
			throw new Error(`Run ${run.id} is still ${run.status}; stop it before cleaning up its worktree.`);
		}
		return cleanupWorktree(run.worktree, deleteBranch);
	}

	/** Several runs' results sharing one INLINE_OUTPUT_MAX output budget (floor MULTI_OUTPUT_MIN each). */
	formatResults(runs: readonly RunRecord[]): string {
		const perRun = runs.length > 1 ? Math.max(MULTI_OUTPUT_MIN, Math.floor(INLINE_OUTPUT_MAX / runs.length)) : INLINE_OUTPUT_MAX;
		return runs.map((r) => this.formatCompactResult(r, perRun)).join("\n\n---\n\n");
	}

	formatCompactResult(run: RunRecord, maxOutput = INLINE_OUTPUT_MAX): string {
		const dur = ((run.endedAt ?? Date.now()) - run.startedAt) / 1000;
		const header = `[${run.id}] ${run.agent} (${run.status}, ${dur.toFixed(1)}s)`;
		const lines = [header];
		if (run.pendingQuestion) {
			lines.push(`Question (${run.pendingQuestion.reason}): ${run.pendingQuestion.question}`);
			lines.push(`Reply with: subagent_manage({ action: "reply", id: "${run.id}", message: "..." })`);
		}
		if (run.error) lines.push(`Error: ${run.error}`);
		if (run.output) lines.push(truncateInline(run.output, run.logFile, run.id, maxOutput));
		if (run.worktreeSummary) lines.push(`Worktree:\n${run.worktreeSummary}`);
		return lines.join("\n");
	}

	private formatWakeMessage(run: RunRecord): string {
		return `<subagent-complete id="${run.id}" agent="${run.agent}" status="${run.status}">\n${this.formatCompactResult(run)}\n</subagent-complete>`;
	}
}
