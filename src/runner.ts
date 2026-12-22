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
import { discoverAgents, getAgentDir, loadWatchdogConfig, normalizeThinking, parseModelSpec, resolveAgent } from "./agents.ts";
import { isActive, isUnwinding } from "./run-state.ts";
import type { AgentDef, InFlightTool, ProgressEvent, ProgressPhase, RunProgress, RunRecord, RunSessionHandle, SingleTaskInput, ThinkingLevel } from "./types.ts";
import { cleanupWorktree, createWorktree, summarizeWorktree } from "./worktree.ts";

export const BUILTIN_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor"]);
const INLINE_OUTPUT_MAX = 16_000;
/** Per-run output floor when several runs share the INLINE_OUTPUT_MAX budget. */
const MULTI_OUTPUT_MIN = 2_000;
const LOG_MAX_BYTES = 2 * 1024 * 1024;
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
	onProgress: (ev: ProgressEvent) => void;
}

export type ChildSessionFactory = (input: ChildSessionFactoryInput) => Promise<{
	handle: RunSessionHandle;
	getFinalText: () => string;
	/** Set when the last model call failed: pi's prompt() resolves normally in that case. */
	getFailure?: () => { error: string; partialText: string } | undefined;
}>;

export interface RunnerCallbacks {
	onWake?: (message: string, details: Record<string, unknown>) => void;
	onStateChange?: () => void;
}

export interface WatchdogHooks {
	ensureStarted: () => void;
	maybeStop: () => void;
}

export function formatDurationMs(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const m = Math.floor(secs / 60);
	const s = secs % 60;
	if (m < 60) return `${m}m${s.toString().padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${(m % 60).toString().padStart(2, "0")}m`;
}

function stringifyArgs(args: unknown, max = 4000): string {
	if (args === undefined || args === null) return "";
	if (typeof args === "string") return args.slice(0, max);
	try {
		return JSON.stringify(args)?.slice(0, max) ?? "";
	} catch {
		return String(args).slice(0, max);
	}
}

function extractPartialText(partial: unknown): string {
	if (partial === undefined || partial === null) return "";
	if (typeof partial === "string") return partial;
	if (typeof partial === "object") {
		const rec = partial as Record<string, unknown>;
		if (Array.isArray(rec.content)) {
			return rec.content
				.map((c) => {
					if (typeof c === "string") return c;
					if (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string") return (c as { text: string }).text;
					return "";
				})
				.join("");
		}
		for (const key of ["output", "text", "delta"]) {
			if (typeof rec[key] === "string") return rec[key] as string;
		}
		try { return JSON.stringify(partial) ?? ""; } catch { return ""; }
	}
	return String(partial);
}

export function makeRunProgress(now = Date.now()): RunProgress {
	return { phase: "idle", lastProgressAt: now, progressSeq: 0, inFlight: new Map(), history: [], lastAssistantExcerpt: "" };
}

function summarizeArgs60(argsFull: string): string {
	if (!argsFull) return "";
	try {
		const parsed = JSON.parse(argsFull) as Record<string, unknown>;
		for (const key of ["path", "file", "command", "pattern", "query", "url", "message"]) {
			if (typeof parsed[key] === "string" && parsed[key]) return (parsed[key] as string).replace(/\s+/g, " ").slice(0, 60);
		}
	} catch { /* fall through */ }
	return argsFull.replace(/\s+/g, " ").slice(0, 60);
}

/** One-line progress summary for status surfaces. */
export function formatProgressSummary(run: RunRecord, now = Date.now()): string {
	const p = run.progress;
	if (!p) return run.currentTool ? `tool=${run.currentTool}` : "";
	const idle = formatDurationMs(now - p.lastProgressAt);
	const parts = [`phase=${p.phase}`, `idle=${idle}`];
	if (p.inFlight.size > 0) {
		const tools = [...p.inFlight.values()].map((t) => `${t.name}(${formatDurationMs(now - t.startedAt)})`);
		parts.push(`in-flight=${tools.join(",")}`);
	}
	return parts.join(" ");
}

export function formatStallReport(run: RunRecord, evidence?: string, suggestedNext?: string, now = Date.now()): string {
	const p = run.progress;
	const lines = [`<subagent-stalled id="${run.id}" agent="${run.agent}">`];
	lines.push(`Run ${run.id} (${run.agent}) appears stalled.`);
	if (p) {
		lines.push(`phase=${p.phase} idle=${formatDurationMs(now - p.lastProgressAt)} elapsed=${formatDurationMs(now - run.startedAt)}`);
		for (const t of p.inFlight.values()) {
			lines.push(`in-flight tool: ${t.name} args=${t.argsFull.slice(0, 1000)} elapsed=${formatDurationMs(now - t.startedAt)} idle=${formatDurationMs(now - t.lastUpdateAt)}${t.parentToolCallId ? ` parentToolCallId=${t.parentToolCallId}` : ""}`);
			if (t.outputTail) lines.push(`output tail: ${t.outputTail.slice(-500).replace(/\s+/g, " ")}`);
		}
	}
	if (evidence) lines.push(`evidence: ${evidence}`);
	if (suggestedNext) lines.push(`suggested: ${suggestedNext}`);
	lines.push(`Verify with subagent_manage({ action: "status", id: "${run.id}" }) / logs; stop is bounded, then resume if needed.`);
	lines.push(`</subagent-stalled>`);
	return lines.join("\n");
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

/** Pure mapping from a pi-coding-agent session event to a ProgressEvent. */
export function mapSessionEventToProgress(event: unknown, lastAssistantText?: string): ProgressEvent | null {
	if (!event || typeof event !== "object") return null;
	const e = event as Record<string, unknown>;
	const type = typeof e.type === "string" ? e.type : "";
	if (!type) return null;
	switch (type) {
		case "agent_start": case "turn_start": case "message_start": case "agent_end": case "turn_end":
			return { type };
		case "message_update": {
			const ae = (event as { assistantMessageEvent?: { type?: string; delta?: string; text?: string; thinking?: string } }).assistantMessageEvent;
			return { type, assistantMessageEvent: ae, text: ae?.type === "text_delta" && typeof ae.delta === "string" ? ae.delta : typeof ae?.text === "string" ? ae.text : undefined };
		}
		case "message_end": {
			const message = (event as { message?: { role?: string; content?: unknown } }).message;
			const txt = lastAssistantText || (message ? extractAssistantText([message]) : "");
			return { type, assistantText: txt || undefined, message: message as ProgressEvent["message"] };
		}
		case "tool_execution_start":
			return { type, toolCallId: String(e.toolCallId ?? ""), toolName: String(e.toolName ?? ""), args: e.args, parentToolCallId: e.parentToolCallId ? String(e.parentToolCallId) : undefined };
		case "tool_execution_update":
			return { type, toolCallId: String(e.toolCallId ?? ""), toolName: String(e.toolName ?? ""), args: e.args, partialResult: e.partialResult, parentToolCallId: e.parentToolCallId ? String(e.parentToolCallId) : undefined };
		case "tool_execution_end":
			return { type, toolCallId: String(e.toolCallId ?? ""), toolName: String(e.toolName ?? ""), isError: e.isError === true, durationMs: typeof e.durationMs === "number" ? e.durationMs : undefined, result: e.result, parentToolCallId: e.parentToolCallId ? String(e.parentToolCallId) : undefined };
		case "auto_retry_start":
			return { type, attempt: typeof e.attempt === "number" ? e.attempt : undefined, maxAttempts: typeof e.maxAttempts === "number" ? e.maxAttempts : undefined, delayMs: typeof e.delayMs === "number" ? e.delayMs : undefined, errorMessage: typeof e.errorMessage === "string" ? e.errorMessage : undefined };
		case "auto_retry_end":
			return { type, success: e.success === true, attempt: typeof e.attempt === "number" ? e.attempt : undefined };
		case "compaction_start":
			return { type, reason: typeof e.reason === "string" ? e.reason : undefined };
		case "compaction_end":
			return { type, aborted: e.aborted === true, willRetry: e.willRetry === true };
		default:
			return null;
	}
}

/** Note appended to sync single/resume results when the call returned early (child still running). */
export function syncEarlyReturnNote(run: RunRecord): string {
	if (run.status === "waiting_reply") return "Note: this call returned early because the child is waiting for your reply. It continues in the background once you reply, and you will be woken on completion. Do not relaunch a duplicate.";
	if (run.status !== "running") return "";
	return "Note: this call returned early due to a suspected stall; the child KEEPS RUNNING in the background and you will be woken on completion. Do not relaunch a duplicate (resume/status will show it running).";
}

/** Note appended to a sync-parallel early return. */
export function syncParallelEarlyReturnNote(groupId: string, queued: number, runs: readonly RunRecord[]): string {
	if (!runs.some(isActive)) return "";
	const reason = runs.some((r) => r.status === "waiting_reply")
		? "a child is waiting for your reply (reply with subagent_manage)"
		: "of a suspected stall";
	return `Note: this call returned early because ${reason}. Unfinished tasks KEEP RUNNING in the background; do not relaunch duplicates. ${queued} task(s) still queued behind maxConc; a batch wake for group ${groupId} follows when all tasks in the group finish.`;
}

/** Note for parallel tasks dropped from the queue by a group stop / stopAll. */
export function cancelledTasksNote(cancelled: number): string {
	return cancelled > 0 ? `${cancelled} queued task(s) cancelled by stop; never launched.` : "";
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

/** Error of a finished assistant message whose model call failed, else undefined. */
export function assistantFailure(message: unknown): string | undefined {
	const m = message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
	if (m?.role !== "assistant" || (m.stopReason !== "error" && m.stopReason !== "aborted")) return undefined;
	return m.errorMessage || (m.stopReason === "aborted" ? "model call aborted" : "model call failed");
}

export async function defaultChildSessionFactory(input: ChildSessionFactoryInput): ReturnType<ChildSessionFactory> {
	const { run, agent, cwd, sessionFile, parentCtx, contactSupervisorTool, onTextDelta, onProgress } = input;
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
	let lastFailure: string | undefined; // from the latest assistant message, so a successful retry clears it
	const unsubscribe = session.subscribe((event) => {
		try {
			if (event.type === "message_update") {
				const ae = event.assistantMessageEvent;
				if (ae.type === "text_delta") onTextDelta(ae.delta);
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				lastAssistantText = extractAssistantText([event.message]) || lastAssistantText;
				lastFailure = assistantFailure(event.message);
			}
			const mapped = mapSessionEventToProgress(event, lastAssistantText);
			if (mapped) onProgress(mapped);
		} catch {
			// Progress reporting must never break the child session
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
		getFailure: () => (lastFailure === undefined ? undefined : { error: lastFailure, partialText: lastAssistantText }),
	};
}

interface Deferred { promise: Promise<void>; resolve: () => void }

function signalFor(signals: Map<string, Deferred>, runId: string): Deferred {
	let signal = signals.get(runId);
	if (!signal) {
		let resolve!: () => void;
		const promise = new Promise<void>((res) => { resolve = res; });
		signal = { promise, resolve };
		signals.set(runId, signal);
	}
	return signal;
}

export class SubagentManager {
	private readonly runs = new Map<string, RunRecord>();
	private readonly factory: ChildSessionFactory;
	private readonly callbacks: RunnerCallbacks;
	private readonly agentDir?: string;
	private watchdogHooks?: WatchdogHooks;
	/** Per run: resolved when a sync caller must stop waiting for it although it has not finished. */
	private detachSignals = new Map<string, Deferred>();
	private detachListeners = new Set<(run: RunRecord) => void>();
	/** Per run: resolved when it becomes a zombie, whose donePromise may never settle. */
	private zombieSignals = new Map<string, Deferred>();
	/** Unfinished parallel groups; `cancelled` keeps queued tasks from launching after a group stop / stopAll. */
	private groups = new Map<string, { cancelled: boolean; queued: number }>();

	constructor(options?: { factory?: ChildSessionFactory; callbacks?: RunnerCallbacks; agentDir?: string }) {
		this.factory = options?.factory ?? defaultChildSessionFactory;
		this.callbacks = options?.callbacks ?? {};
		this.agentDir = options?.agentDir;
	}

	/** Read per stop, so it applies even when the watchdog is disabled. The loader clamps it. */
	private resolveStopTimeoutMs(): number {
		return loadWatchdogConfig(this.agentDir).stopTimeoutMs;
	}

	attachWatchdog(hooks: WatchdogHooks): void { this.watchdogHooks = hooks; }

	private onDetach(fn: (run: RunRecord) => void): () => void {
		this.detachListeners.add(fn);
		return () => { this.detachListeners.delete(fn); };
	}

	/** Let a blocked sync caller return while the run is unfinished (stall, question, or zombie). `stallReport` is shown until the next progress. */
	detachFromParent(run: RunRecord, stallReport?: string): void {
		run.stalledReport = stallReport;
		run.async = true;
		run.parentBlocked = false;
		signalFor(this.detachSignals, run.id).resolve();
		this.notifyChange();
		for (const fn of [...this.detachListeners]) fn(run);
	}

	/** Resolves when the run finishes or becomes a zombie. */
	private async waitSettled(run: RunRecord): Promise<void> {
		if (run.zombie) return;
		await Promise.race([run.donePromise, signalFor(this.zombieSignals, run.id).promise]);
	}

	private sendBatchWake(groupId: string, runs: readonly RunRecord[], cancelled: number): void {
		const note = cancelled > 0 ? `\n\n${cancelledTasksNote(cancelled)}` : "";
		this.callbacks.onWake?.(
			`<subagent-batch-complete groupId="${groupId}" count="${runs.length}">\n${this.formatResults(runs.filter(Boolean))}${note}\n</subagent-batch-complete>`,
			{ groupId, count: runs.length },
		);
	}

	bumpProgress(run: RunRecord, now = Date.now()): void {
		run.stalledReport = undefined; // it described a quiet run
		if (!run.progress) run.progress = makeRunProgress(now);
		run.progress.lastProgressAt = now;
		run.progress.progressSeq += 1;
	}

	applyProgress(run: RunRecord, ev: ProgressEvent, now = Date.now()): void {
		run.stalledReport = undefined; // it described a quiet run
		if (!run.progress) run.progress = makeRunProgress(now);
		const p = run.progress;
		p.lastProgressAt = now;
		p.progressSeq += 1;
		const type = ev.type;
		let phase: ProgressPhase | undefined;
		const toolName = ev.toolName || "tool";
		switch (type) {
			case "agent_start": case "turn_start": case "message_start":
				phase = p.inFlight.size > 0 ? "tool" : "llm"; break;
			case "message_update": {
				phase = p.inFlight.size > 0 ? "tool" : "llm";
				const txt = typeof ev.text === "string" ? ev.text : ev.assistantMessageEvent?.delta;
				// text deltas are logged via onTextDelta in factory; here just track phase/excerpt
				if (typeof txt === "string" && txt && ev.assistantMessageEvent?.type !== "thinking_delta") {
					p.lastAssistantExcerpt = (p.lastAssistantExcerpt + txt).slice(-1000);
				}
				break;
			}
			case "message_end": {
				// A finished user/tool-result message is followed by a model call; only an assistant message ends one.
				phase = p.inFlight.size > 0 ? "tool" : ev.message?.role && ev.message.role !== "assistant" ? "llm" : "idle";
				let txt = typeof ev.assistantText === "string" ? ev.assistantText : "";
				if (!txt && ev.message) txt = extractAssistantText([ev.message]);
				if (txt) p.lastAssistantExcerpt = txt.slice(-1000);
				break;
			}
			case "agent_end": case "turn_end":
				phase = p.inFlight.size > 0 ? "tool" : "idle"; break;
			case "tool_execution_start": {
				phase = "tool";
				const id = ev.toolCallId ?? toolName;
				const argsFull = stringifyArgs(ev.args);
				const entry: InFlightTool = { toolCallId: id, name: toolName, argsFull, argsExcerpt: summarizeArgs60(argsFull), startedAt: now, lastUpdateAt: now, outputTail: "", parentToolCallId: ev.parentToolCallId };
				p.inFlight.set(entry.toolCallId, entry);
				run.toolCalls += 1;
				run.lastActivity = entry.argsExcerpt ? `${entry.name} ${entry.argsExcerpt}` : entry.name;
				appendLogBounded(run.logFile, `\n[tool] ${run.lastActivity}\n`);
				break;
			}
			case "tool_execution_update": {
				phase = "tool";
				const id = ev.toolCallId ?? toolName;
				let entry = p.inFlight.get(id);
				if (!entry) {
					const argsFull = stringifyArgs(ev.args);
					entry = { toolCallId: id, name: toolName, argsFull, argsExcerpt: summarizeArgs60(argsFull), startedAt: now, lastUpdateAt: now, outputTail: "", parentToolCallId: ev.parentToolCallId };
					p.inFlight.set(id, entry);
				} else {
					if (ev.args !== undefined) { entry.argsFull = stringifyArgs(ev.args); entry.argsExcerpt = summarizeArgs60(entry.argsFull); }
					if (ev.parentToolCallId) entry.parentToolCallId = ev.parentToolCallId;
				}
				entry.lastUpdateAt = now;
				if (ev.partialResult !== undefined) {
					const text = extractPartialText(ev.partialResult);
					entry.outputTail = text.slice(-2000);
				}
				break;
			}
			case "tool_execution_end": {
				const id = ev.toolCallId ?? toolName;
				const entry = p.inFlight.get(id);
				p.inFlight.delete(id);
				const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : entry ? now - entry.startedAt : 0;
				p.history.push({ name: entry?.name ?? toolName, argsExcerpt: entry?.argsExcerpt ?? "", durationMs, isError: ev.isError === true });
				if (p.history.length > 8) p.history = p.history.slice(-8);
				phase = p.inFlight.size > 0 ? "tool" : "idle";
				break;
			}
			case "auto_retry_start": {
				phase = "retry_backoff";
				const delayMs = typeof ev.delayMs === "number" ? ev.delayMs : 0;
				p.quietUntil = now + delayMs;
				p.lastRetry = { attempt: ev.attempt ?? 0, maxAttempts: ev.maxAttempts ?? 0, delayMs, errorMessage: ev.errorMessage ?? "" };
				break;
			}
			case "auto_retry_end":
				phase = ev.success ? "llm" : "idle";
				p.quietUntil = undefined;
				break;
			case "compaction_start":
				phase = "compaction"; break;
			case "compaction_end":
				phase = "idle"; p.quietUntil = undefined; break;
		}
		if (phase) p.phase = phase;
		if (type === "message_update" || type === "tool_execution_start" || type === "tool_execution_update") p.quietUntil = undefined;
		// Derived display: most recent in-flight tool
		if (p.inFlight.size > 0) {
			let latest: InFlightTool | undefined;
			for (const t of p.inFlight.values()) if (!latest || t.lastUpdateAt >= latest.lastUpdateAt) latest = t;
			if (latest) run.currentTool = latest.argsExcerpt ? `${latest.name} ${latest.argsExcerpt}` : latest.name;
		} else if (type === "tool_execution_end") {
			run.currentTool = undefined;
		}
		if (type !== "message_update") this.notifyChange();
	}

	listAgents(cwd: string): AgentDef[] {
		return discoverAgents({ cwd, agentDir: this.agentDir });
	}

	listRuns(): RunRecord[] {
		return [...this.runs.values()].sort((a, b) => b.startedAt - a.startedAt);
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
		this.callbacks.onStateChange?.();
	}

	private buildContactSupervisorTool(run: RunRecord, gen: number): ToolDefinition {
		return {
			name: "contact_supervisor",
			label: "Contact Supervisor",
			description: "Ask the coordinator session for a blocking decision (reason: need_decision) or send a non-blocking progress_update.",
			parameters: Type.Object({
				reason: Type.Optional(Type.String({ enum: ["need_decision", "progress_update"] })),
				message: Type.String({ minLength: 1, description: "Question or progress update for the coordinator." }),
			}),
			execute: async (_toolCallId, rawParams, signal) => {
				// A session from before a resume must not mutate the current run record.
				if ((run.generation ?? 0) !== gen) {
					return { content: [{ type: "text", text: "Stale session generation; ignored." }], details: { stale: true } };
				}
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

					this.bumpProgress(run);
					run.status = "waiting_reply";
					run.pendingQuestion = {
						reason,
						question,
						askedAt: Date.now(),
						resolve: (ans) => {
							signal?.removeEventListener("abort", onAbort);
							run.pendingQuestion = undefined;
							this.bumpProgress(run);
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
					if (run.parentBlocked) {
						// The blocked parent cannot receive a wake: return its call early; the result shows the question.
						this.detachFromParent(run);
					} else {
						this.callbacks.onWake?.(
							`<subagent-question id="${run.id}" agent="${run.agent}" label="${run.label}">\n${question}\n\nReply with: subagent_manage({ action: "reply", id: "${run.id}", message: "..." })\n</subagent-question>`,
							{ runId: run.id, agent: run.agent, reason },
						);
					}
				});

				appendLogBounded(run.logFile, `[coordinator-reply] ${answer}\n`);
				return { content: [{ type: "text", text: `Coordinator reply:\n${answer}` }], details: { replied: true } };
			},
		};
	}

	private assertDepthAllowed(): void {
		const maxDepth = Number(process.env.PI_LEAN_SUBAGENTS_MAX_DEPTH ?? "1");
		const curDepth = Number(process.env.PI_LEAN_SUBAGENT_DEPTH ?? "0");
		if (curDepth >= maxDepth) {
			throw new Error(`Subagent recursion limit reached (depth ${curDepth} >= max ${maxDepth}).`);
		}
	}

	private requireAgent(name: string, agents: AgentDef[]): AgentDef {
		const agent = resolveAgent(name, agents);
		if (!agent) {
			const available = agents.map((a) => a.name).join(", ");
			throw new Error(`Unknown agent "${name}". Available: ${available || "(none)"}`);
		}
		return agent;
	}

	/** Launch one parallel task. A launch error becomes a failed run, so it reaches the batch result without losing the other tasks. */
	private async launchMember(task: SingleTaskInput, groupId: string, parentCtx: ExtensionContext | undefined, baseCwd: string): Promise<RunRecord> {
		try {
			return await this.launchSingle({ ...task, async: true, groupId, suppressWake: true }, parentCtx, baseCwd);
		} catch (err) {
			const id = shortId();
			const now = Date.now();
			const run: RunRecord = {
				id,
				agent: task.agent,
				label: (task.label || `${task.agent} task`).slice(0, 60),
				task: task.task,
				cwd: path.resolve(baseCwd, task.cwd ?? "."),
				modelSpec: task.model,
				status: "failed",
				async: true,
				startedAt: now,
				endedAt: now,
				logFile: path.join(baseCwd, ".pi", "subagents", `${id}.log`),
				output: "",
				error: `launch failed: ${err instanceof Error ? err.message : String(err)}`,
				groupId,
				toolCalls: 0,
			};
			run.donePromise = Promise.resolve(run);
			this.runs.set(id, run);
			appendLogBounded(run.logFile, `[error] ${run.error}\n`);
			this.notifyChange();
			return run;
		}
	}

	/** While a sync call blocks the parent, aborting that call (Esc) stops the run or group it waits for. */
	private stopOnAbort(signal: AbortSignal | undefined, id: string): () => void {
		if (!signal) return () => {};
		const onAbort = () => { void this.stopRun(id).catch(() => {}); };
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		return () => signal.removeEventListener("abort", onAbort);
	}

	/** Block a sync caller until the run ends, stalls/asks (then it is detached), or the call is aborted. */
	private async waitSync(run: RunRecord, signal: AbortSignal | undefined): Promise<void> {
		const release = this.stopOnAbort(signal, run.id);
		await Promise.race([run.donePromise, signalFor(this.detachSignals, run.id).promise]);
		release();
	}

	async launchSingle(
		input: SingleTaskInput & { async: boolean; groupId?: string; suppressWake?: boolean },
		parentCtx: ExtensionContext | undefined,
		baseCwd: string,
		signal?: AbortSignal,
	): Promise<RunRecord> {
		this.assertDepthAllowed();
		const agent = this.requireAgent(input.agent, this.listAgents(baseCwd));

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
			progress: makeRunProgress(),
			generation: 0,
			parentBlocked: !input.async,
		};

		this.runs.set(id, run);
		appendLogBounded(logFile, `# subagent ${id} (${agent.name}) cwd=${effectiveCwd}\n# task: ${input.task}\n\n`);
		this.notifyChange();
		this.watchdogHooks?.ensureStarted();

		const execPromise = this.executeRun(run, agent, false, input.task, parentCtx, input.suppressWake ?? false);
		run.donePromise = execPromise;

		if (!input.async) await this.waitSync(run, signal);
		return run;
	}

	async resumeRun(
		idOrPrefix: string,
		message: string,
		isAsync: boolean,
		parentCtx: ExtensionContext | undefined,
		baseCwd: string,
		signal?: AbortSignal,
	): Promise<RunRecord> {
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (isActive(run)) {
			throw new Error(`Run ${run.id} is still ${run.status}; use steer or reply instead of resume.`);
		}
		if (isUnwinding(run)) {
			throw new Error(`Run ${run.id} is still unwinding a hung tool; launch a fresh run instead`);
		}
		if (!run.sessionFile || !fs.existsSync(run.sessionFile)) {
			throw new Error(`Run ${run.id} has no persisted session file to resume.`);
		}

		const agents = this.listAgents(baseCwd);
		const agent = resolveAgent(run.agent, agents);
		if (!agent) throw new Error(`Agent "${run.agent}" is no longer available.`);

		run.generation = (run.generation ?? 0) + 1;
		run.zombie = false;
		run.stalledReport = undefined;
		run.parentBlocked = !isAsync;
		if (!run.progress) run.progress = makeRunProgress();
		run.progress.inFlight.clear();
		run.progress.quietUntil = undefined;
		run.progress.phase = "idle";
		this.bumpProgress(run);
		run.status = "running";
		run.startedAt = Date.now(); // durations describe this resume, not the idle time since the first launch
		run.endedAt = undefined;
		run.error = undefined;
		run.output = "";
		run.async = isAsync;
		appendLogBounded(run.logFile, `\n\n# resume: ${message}\n\n`);
		this.notifyChange();

		// fresh signals for this generation
		this.detachSignals.delete(run.id);
		this.zombieSignals.delete(run.id);
		this.watchdogHooks?.ensureStarted();
		const execPromise = this.executeRun(run, agent, true, message, parentCtx, false);
		run.donePromise = execPromise;

		if (!isAsync) await this.waitSync(run, signal);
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
		// Each resume bumps the generation. If an older executeRun finishes late, it must not touch the record.
		const gen = run.generation ?? 0;
		const isCurrent = () => (run.generation ?? 0) === gen;
		const isStopped = () => run.status === "stopped";
		let handle: RunSessionHandle | undefined;
		try {
			const created = await this.factory({
				run,
				agent,
				cwd: run.cwd,
				sessionFile: run.sessionFile!,
				resume: isResume,
				parentCtx,
				contactSupervisorTool: this.buildContactSupervisorTool(run, gen),
				onTextDelta: (delta) => { if (isCurrent()) appendLogBounded(run.logFile, delta); },
				onProgress: (ev) => {
					if (!isCurrent()) return;
					// session.abort() is a no-op during prompt preflight; abort again once the agent loop starts.
					if (ev.type === "agent_start" && isStopped()) {
						void handle?.abort().catch(() => {});
					}
					this.applyProgress(run, ev);
				},
			});
			handle = created.handle;
			if (isCurrent()) run.session = handle;

			// Stopped (or superseded) while the session was being created: never start the prompt.
			if (!isCurrent() || isStopped()) return run;

			await handle.prompt(promptText);

			if (isCurrent() && !isStopped()) {
				const failure = created.getFailure?.();
				run.output = (failure ? failure.partialText : created.getFinalText()).trim();
				run.status = failure ? "failed" : "completed";
				if (failure) {
					run.error = failure.error;
					appendLogBounded(run.logFile, `\n[error] ${run.error}\n`);
				}
			}
		} catch (err) {
			if (isCurrent() && !isStopped()) {
				run.status = "failed";
				run.error = err instanceof Error ? err.message : String(err);
				appendLogBounded(run.logFile, `\n[error] ${run.error}\n`);
			}
		} finally {
			try {
				handle?.dispose();
			} catch {
				// ignore dispose errors
			}
			if (isCurrent()) {
				run.endedAt = Date.now();
				run.session = undefined;
				run.currentTool = undefined;
				run.stalledReport = undefined;
				if (run.pendingQuestion) {
					run.pendingQuestion.reject(new Error(`Run ${run.id} ended (${run.status}).`));
					run.pendingQuestion = undefined;
				}
				if (run.worktree) {
					run.worktreeSummary = summarizeWorktree(run.worktree);
				}
				this.notifyChange();
				this.watchdogHooks?.maybeStop();

				if (run.async && !suppressWake && !run.zombie) {
					this.callbacks.onWake?.(this.formatWakeMessage(run), {
						runId: run.id,
						agent: run.agent,
						status: run.status,
					});
				}
			}
		}
		return run;
	}

	async launchParallel(
		tasks: readonly SingleTaskInput[],
		isAsync: boolean,
		parentCtx: ExtensionContext | undefined,
		baseCwd: string,
		signal?: AbortSignal,
	): Promise<{ groupId: string; runs: RunRecord[]; queued: number; cancelled: number }> {
		// Reject bad input before anything launches.
		this.assertDepthAllowed();
		const agents = this.listAgents(baseCwd);
		for (const t of tasks) this.requireAgent(t.agent, agents);

		const groupId = `grp-${shortId()}`;
		const maxConc = Math.max(1, Number(process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY ?? String(DEFAULT_CONCURRENCY)));
		const runs: RunRecord[] = new Array(tasks.length);
		let detached = false;
		const group = { cancelled: false, queued: tasks.length };
		this.groups.set(groupId, group);
		const cancelledCount = () => (group.cancelled ? group.queued : 0);

		const runAll = async () => {
			let nextIdx = 0;
			const workers = Array.from({ length: Math.min(maxConc, tasks.length) }, async () => {
				while (nextIdx < tasks.length && !group.cancelled) {
					const idx = nextIdx++;
					group.queued -= 1;
					const t = tasks[idx]!;
					const r = await this.launchMember(t, groupId, parentCtx, baseCwd);
					runs[idx] = r;
					if (!detached) r.parentBlocked = true;
					await this.waitSettled(r);
				}
			});
			try {
				await Promise.all(workers);
			} finally {
				this.groups.delete(groupId);
			}
		};

		if (isAsync) {
			// Launch first batch immediately so IDs are available right away
			const initial = Math.min(maxConc, tasks.length);
			for (let i = 0; i < initial; i++) {
				const t = tasks[i]!;
				group.queued -= 1;
				runs[i] = await this.launchMember(t, groupId, parentCtx, baseCwd);
			}
			let nextIdx = initial;
			const finishBatch = async () => {
				const slots = Array.from({ length: initial }, async (_, slotIdx) => {
					await this.waitSettled(runs[slotIdx]!);
					while (nextIdx < tasks.length && !group.cancelled) {
						const idx = nextIdx++;
						group.queued -= 1;
						const t = tasks[idx]!;
						runs[idx] = await this.launchMember(t, groupId, parentCtx, baseCwd);
						await this.waitSettled(runs[idx]!);
					}
				});
				try {
					await Promise.all(slots);
				} finally {
					this.groups.delete(groupId);
				}
				this.sendBatchWake(groupId, runs, cancelledCount());
			};
			void finishBatch();
			return { groupId, runs: runs.filter(Boolean), queued: group.queued, cancelled: 0 };
		}

		const runAllPromise = runAll();
		let removeListener: (() => void) | undefined;
		const detachPromise = new Promise<RunRecord>((resolve) => {
			removeListener = this.onDetach((run) => {
				if (run.groupId === groupId) resolve(run);
			});
		});
		const release = this.stopOnAbort(signal, groupId);
		const raced = await Promise.race([
			runAllPromise.then(() => null as RunRecord | null),
			detachPromise,
		]);
		removeListener?.();
		release();
		if (raced) {
			detached = true;
			for (const r of runs) { if (r) { r.async = true; r.parentBlocked = false; } }
			const launched = runs.filter(Boolean);
			const queued = group.cancelled ? 0 : group.queued;
			const pending = queued > 0 || launched.some(isActive);
			// Nothing left to wait for (e.g. the last member became a zombie): this result is final, no batch wake.
			if (pending) void runAllPromise.then(() => this.sendBatchWake(groupId, runs, cancelledCount())).catch(() => {});
			return { groupId, runs: launched, queued, cancelled: cancelledCount() };
		}
		return { groupId, runs: runs.filter(Boolean), queued: 0, cancelled: cancelledCount() };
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
			// Cancel queued tasks first, or freed slots would launch them while we stop the active ones.
			let cancelled = 0;
			for (const [id, g] of this.groups) {
				if (!id.startsWith(idOrPrefix.trim()) || g.cancelled) continue;
				g.cancelled = true;
				cancelled += g.queued;
			}
			const lines = await Promise.all(group.map((r) => this.stopRun(r.id)));
			if (cancelled > 0) lines.push(cancelledTasksNote(cancelled));
			return lines.join("\n");
		}
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (!isActive(run)) {
			return `Run ${run.id} already ${run.status}.`;
		}
		run.status = "stopped";
		run.stalledReport = undefined;
		if (run.pendingQuestion) {
			run.pendingQuestion.reject(new Error("Stopped by coordinator."));
			run.pendingQuestion = undefined;
		}
		const stopTimeoutMs = this.resolveStopTimeoutMs();
		let timedOut = false;
		try {
			// No session yet: it is still being created. executeRun skips the prompt once creation returns, so wait for that.
			const abortPromise = (async () => { await (run.session ? run.session.abort() : run.donePromise); })();
			abortPromise.catch(() => {});
			let timer: NodeJS.Timeout | undefined;
			const timeoutPromise = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), stopTimeoutMs);
				timer.unref?.();
			});
			const winner = await Promise.race([abortPromise.then(() => "aborted" as const), timeoutPromise]);
			if (timer) clearTimeout(timer);
			if (winner === "timeout") timedOut = true;
		} catch {
			// ignore abort errors
		}
		this.notifyChange();
		if (timedOut) {
			run.zombie = true;
			signalFor(this.zombieSignals, run.id).resolve(); // frees the parallel slot held by this run
			const secs = `${Math.round(stopTimeoutMs / 1000)}s`;
			this.detachFromParent(run); // executeRun may never settle, so release a waiting sync parent here
			return `abort requested; tool did not acknowledge after ${secs}; run marked stopped (zombie)`;
		}
		return `Stopped ${run.id} (${run.agent}).`;
	}

	async stopAll(): Promise<void> {
		for (const g of this.groups.values()) g.cancelled = true;
		const active = [...this.runs.values()].filter(isActive);
		await Promise.all(active.map((r) => this.stopRun(r.id)));
	}

	cleanupRunWorktree(idOrPrefix: string, deleteBranch = false): string {
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (!run.worktree) return `Run ${run.id} has no worktree.`;
		if (isActive(run)) {
			throw new Error(`Run ${run.id} is still ${run.status}; stop it before cleaning up its worktree.`);
		}
		if (isUnwinding(run)) {
			throw new Error(`Run ${run.id} is stopped but its tool has not exited and may still write to ${run.worktree.path}; retry cleanup once status shows it exited.`);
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
		if (run.zombie) {
			lines.push(isUnwinding(run)
				? "zombie: abort requested but tool did not acknowledge; run marked stopped"
				: "zombie: hung tool has since exited; resume and cleanup are available");
		}
		if (run.stalledReport) lines.push(run.stalledReport);
		if (run.status === "running" && run.progress) {
			const now = Date.now();
			const p = run.progress;
			lines.push(`phase=${p.phase} idle=${formatDurationMs(now - p.lastProgressAt)} elapsed=${formatDurationMs(now - run.startedAt)}`);
			for (const t of p.inFlight.values()) {
				lines.push(`in-flight: ${t.name} ${t.argsFull.slice(0, 200)} (elapsed ${formatDurationMs(now - t.startedAt)}, idle ${formatDurationMs(now - t.lastUpdateAt)})`);
				if (t.outputTail) lines.push(`tail: ${t.outputTail.slice(-300).replace(/\s+/g, " ")}`);
			}
		}
		if (run.output) lines.push(truncateInline(run.output, run.logFile, run.id, maxOutput));
		if (run.worktreeSummary) lines.push(`Worktree:\n${run.worktreeSummary}`);
		return lines.join("\n");
	}

	private formatWakeMessage(run: RunRecord): string {
		return `<subagent-complete id="${run.id}" agent="${run.agent}" status="${run.status}">\n${this.formatCompactResult(run)}\n</subagent-complete>`;
	}
}
