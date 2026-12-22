import { appendLogBounded } from "./run-log.ts";
import type { InFlightTool, ProgressEvent, ProgressPhase, RunProgress, RunRecord } from "./types.ts";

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

export function extractAssistantText(messages: readonly unknown[]): string {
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

function newInFlightTool(toolCallId: string, name: string, ev: ProgressEvent, now: number): InFlightTool {
	const argsFull = stringifyArgs(ev.args);
	return { toolCallId, name, argsFull, argsExcerpt: summarizeArgs60(argsFull), startedAt: now, lastUpdateAt: now, outputTail: "", parentToolCallId: ev.parentToolCallId };
}

function describeTool(tool: InFlightTool): string {
	return tool.argsExcerpt ? `${tool.name} ${tool.argsExcerpt}` : tool.name;
}

/** Record that the run did something just now. */
export function bumpProgress(run: RunRecord, now = Date.now()): RunProgress {
	run.stalledReport = undefined; // it described a quiet run
	if (!run.progress) run.progress = makeRunProgress(now);
	run.progress.lastProgressAt = now;
	run.progress.progressSeq += 1;
	return run.progress;
}

/** Update phase, in-flight tools, and history from one child session event. */
export function applyProgress(run: RunRecord, ev: ProgressEvent, now = Date.now()): void {
	const p = bumpProgress(run, now);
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
			const entry = newInFlightTool(id, toolName, ev, now);
			p.inFlight.set(entry.toolCallId, entry);
			run.toolCalls += 1;
			run.lastActivity = describeTool(entry);
			appendLogBounded(run.logFile, `\n[tool] ${run.lastActivity}\n`);
			break;
		}
		case "tool_execution_update": {
			phase = "tool";
			const id = ev.toolCallId ?? toolName;
			let entry = p.inFlight.get(id);
			if (!entry) {
				entry = newInFlightTool(id, toolName, ev, now);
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
		if (latest) run.currentTool = describeTool(latest);
	} else if (type === "tool_execution_end") {
		run.currentTool = undefined;
	}
}
