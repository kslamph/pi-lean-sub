import { parseModelSpec } from "./agents.ts";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { isActive } from "./run-state.ts";
import { BUILTIN_TOOLS, formatDurationMs, formatStallReport, type WatchdogHooks } from "./runner.ts";
import type { RunRecord, ThinkingLevel, WatchdogConfig } from "./types.ts";

export interface WatchdogVerdict {
	verdict: "hang" | "likely" | "legit" | "unknown";
	evidence?: string;
	expectedRemainingSec?: number;
	suggestedNext?: string;
}

export interface CompletePacket {
	run: RunRecord;
	evidence: string;
	modelSpec: string;
	thinking?: ThinkingLevel;
	signal: AbortSignal;
	timeoutMs: number;
	config: WatchdogConfig;
	now: number;
}

export type WatchdogCompleteFn = (packet: CompletePacket) => Promise<unknown>;

export interface WatchdogState {
	state: "active" | "paused" | "disabled";
	model?: string;
	reason?: string;
}

/** Pause after repeated call failures: 5m, doubling per failed retry, capped at 60m. */
const PAUSE_BASE_MS = 5 * 60 * 1000;
const PAUSE_MAX_MS = 60 * 60 * 1000;
const REPORT_BATCH_MS = 15 * 1000;

/** One status line, e.g. `watchdog: active (cpa/x)` or `watchdog: disabled (no model configured)`. */
export function formatWatchdogState(s: WatchdogState): string {
	if (s.state === "active") return `watchdog: active (${s.model ?? "?"})`;
	const reason = s.model && s.reason !== "no model configured" ? `${s.model}: ${s.reason ?? "disabled"}` : s.reason ?? "disabled";
	return `watchdog: ${s.state} (${reason.replace(/\s+/g, " ").slice(0, 200)})`;
}

/** Model could not be resolved/used at check time (unknown model or no configured auth). Notify once and disable until the model+thinking fingerprint changes. */
export class WatchdogModelResolutionError extends Error {
	constructor(message: string) { super(message); this.name = "WatchdogModelResolutionError"; }
}

/** What the watchdog needs from SubagentManager. */
export interface WatchdogManager {
	listRuns: () => RunRecord[];
	detachFromParent: (run: RunRecord, stallReport?: string) => void;
	attachWatchdog?: (hooks: WatchdogHooks) => void;
}

export type WatchdogRegistry = Pick<ModelRegistry, "find" | "getAll" | "hasConfiguredAuth" | "streamSimple">;

export interface WatchdogOptions {
	getConfig: () => WatchdogConfig;
	getRegistry?: () => WatchdogRegistry | undefined;
	onWake?: (message: string, details: Record<string, unknown>) => void;
	notify?: (message: string) => void;
	/** Replaces the model call (tests). */
	completeFn?: WatchdogCompleteFn;
	/** Longest a finished report waits to be combined with others from the same sweep. */
	reportBatchMs?: number;
}

export function buildEvidencePacket(run: RunRecord, now: number, config: WatchdogConfig): string {
	const p = run.progress;
	const lines: string[] = [
		`agent=${run.agent} label=${run.label}`,
		`task=${(run.task ?? "").slice(0, 1500)}`,
		`cwd=${run.cwd}`,
		`modelSpec=${run.modelSpec ?? "(inherit)"}${run.thinking ? ` thinking=${run.thinking}` : ""}`,
		`phase=${p?.phase ?? "idle"} elapsed=${formatDurationMs(now - run.startedAt)} idle=${p ? formatDurationMs(now - p.lastProgressAt) : "?"}`,
		`parentBlocked=${run.parentBlocked === true}`,
	];
	if (p && p.inFlight.size > 0) {
		for (const t of p.inFlight.values()) {
			lines.push(`in-flight tool=${t.name} args=${t.argsFull.slice(0, 1000)} elapsed=${formatDurationMs(now - t.startedAt)} idle=${formatDurationMs(now - t.lastUpdateAt)}${t.parentToolCallId ? ` parentToolCallId=${t.parentToolCallId}` : ""}`);
			if (t.outputTail) lines.push(`outputTail=${t.outputTail.slice(-2000)}`);
		}
	} else {
		lines.push("in-flight tools: none");
	}
	if (p?.history?.length) {
		for (const h of p.history.slice(-8)) lines.push(`history tool=${h.name} args=${h.argsExcerpt.slice(0, 300)} durationMs=${h.durationMs} isError=${h.isError}`);
	}
	if (p?.lastAssistantExcerpt) lines.push(`lastAssistant=${p.lastAssistantExcerpt.slice(-1000)}`);
	if (p?.lastRetry) lines.push(`lastRetry attempt=${p.lastRetry.attempt}/${p.lastRetry.maxAttempts} delayMs=${p.lastRetry.delayMs} error=${p.lastRetry.errorMessage.slice(0, 500)} quietUntil=${p.quietUntil ?? ""}`);
	// stopExpected hint
	let stopExpected = "unknown";
	if (p?.phase === "llm" || p?.phase === "compaction") stopExpected = "yes (LLM fetch honors abort)";
	else if (p?.phase === "tool" && p.inFlight.size > 0) {
		const names = [...p.inFlight.values()].map((t) => t.name);
		stopExpected = names.every((n) => BUILTIN_TOOLS.has(n)) ? "likely (built-in tools kill process tree / honor abort)" : "maybe not (non-built-in tool may ignore abort)";
	} else if (p?.phase === "retry_backoff") stopExpected = "yes (backoff timer)";
	lines.push(`stopExpected=${stopExpected}`);
	lines.push(`watchdogModel=${config.model ?? ""}`);
	return lines.join("\n");
}

export function parseVerdict(text: string): WatchdogVerdict | null {
	if (!text) return null;
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
		const v = obj.verdict;
		if (v !== "hang" && v !== "likely" && v !== "legit" && v !== "unknown") return null;
		return {
			verdict: v,
			evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 1000) : undefined,
			expectedRemainingSec: typeof obj.expectedRemainingSec === "number" && Number.isFinite(obj.expectedRemainingSec) ? obj.expectedRemainingSec : undefined,
			suggestedNext: typeof obj.suggestedNext === "string" ? obj.suggestedNext.slice(0, 500) : undefined,
		};
	} catch {
		return null;
	}
}

function normalizeResultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (result && typeof result === "object") {
		const rec = result as Record<string, unknown>;
		if (typeof rec.verdict === "string") return JSON.stringify(rec);
		if (rec.stopReason === "error" || rec.stopReason === "aborted") {
			throw new Error(typeof rec.errorMessage === "string" ? rec.errorMessage : `watchdog stopReason=${String(rec.stopReason)}`);
		}
		if (Array.isArray(rec.content)) {
			const text = rec.content
				.map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
				.join("");
			if (rec.stopReason === "length" && !text.trim()) throw new Error("watchdog stopReason=length with no text (response truncated before any usable verdict)");
			return text;
		}
		if (rec.stopReason === "length" && !(typeof rec.text === "string" && rec.text.trim())) {
			throw new Error("watchdog stopReason=length with no text (response truncated before any usable verdict)");
		}
		if (typeof rec.text === "string") return rec.text;
		try { return JSON.stringify(result) ?? ""; } catch { return ""; }
	}
	return result === undefined || result === null ? "" : String(result);
}

/** A quiet run at a point in time; stale once the run progresses, ends, or is resumed. */
interface CandidateSnap {
	run: RunRecord;
	generation: number;
	progressSeq: number;
}

function isStillQuiet({ run, generation, progressSeq }: CandidateSnap): boolean {
	return run.status === "running" && (run.generation ?? 0) === generation && run.progress?.progressSeq === progressSeq;
}

interface CheckOutcome {
	verdict: WatchdogVerdict;
	/** The model call failed (after one retry). */
	failed?: boolean;
	/** The model cannot be used at all; retrying is pointless. */
	resolutionError?: string;
}

/** Wait after the 1st, 2nd, and later reports of one stall. */
const REPORT_SNOOZE_MS = [15, 30, 60].map((min) => min * 60 * 1000);

export class Watchdog {
	private readonly manager: WatchdogManager;
	private readonly opts: WatchdogOptions;
	private timer: NodeJS.Timeout | undefined;
	private disposed = false;
	private sweeping = false;
	private currentAbort: AbortController | undefined;
	private disabledFingerprint: string | undefined;
	private disabledReason: string | undefined;
	private consecutiveFailures = 0;
	private internalErrorNotified = false;
	private pause: { fingerprint: string; until: number; count: number; reason: string } | undefined;

	constructor(manager: WatchdogManager, options: WatchdogOptions) {
		this.manager = manager;
		this.opts = options;
		manager.attachWatchdog?.({ ensureStarted: () => this.ensureStarted(), maybeStop: () => this.maybeStop() });
	}

	ensureStarted(): void {
		if (this.disposed || this.timer) return;
		// Timer runs even when disabled (sweep no-ops); config is re-read per sweep so enabling mid-run works.
		this.timer = setInterval(() => { void this.sweep(); }, this.opts.getConfig().sweepIntervalMs);
		this.timer.unref?.();
	}

	maybeStop(): void {
		if (!this.manager.listRuns().some(isActive)) this.clearTimer();
	}

	private clearTimer(): void {
		if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
	}

	stop(): void {
		this.disposed = true;
		this.clearTimer();
		this.currentAbort?.abort();
		this.currentAbort = undefined;
	}

	get isDisposed(): boolean { return this.disposed; }
	get isRunning(): boolean { return this.timer !== undefined; }

	private notify(message: string): void { this.opts.notify?.(message); }

	private fingerprint(config: WatchdogConfig): string { return `${config.model ?? ""}|${config.thinking ?? ""}`; }

	private disableForFingerprint(fp: string, message: string, reason: string): void {
		if (this.disabledFingerprint === fp) return;
		this.disabledFingerprint = fp;
		this.disabledReason = reason;
		this.notify(message);
	}

	/** Transient call failures: back off and retry instead of disabling. Notifies once per outage. */
	private pauseAfterFailures(fp: string, model: string, reason: string, now: number): void {
		const count = (this.pause?.count ?? 0) + 1;
		const delay = Math.min(PAUSE_MAX_MS, PAUSE_BASE_MS * 2 ** (count - 1));
		const first = this.pause === undefined;
		this.pause = { fingerprint: fp, until: now + delay, count, reason };
		if (first) this.notify(`Watchdog paused: calls failing (${reason}) after 2 consecutive failed checks for model "${model}"; retrying in ${formatDurationMs(delay)}, then with backoff`);
	}

	/** Current watchdog state for status surfaces (reads config). */
	getState(now = Date.now()): WatchdogState {
		if (this.disposed) return { state: "disabled", reason: "shut down" };
		const config = this.opts.getConfig();
		if (config.settingsError) return { state: "disabled", reason: config.settingsError };
		if (!config.model) return { state: "disabled", reason: "no model configured" };
		if (!config.enabled) return { state: "disabled", model: config.model, reason: "enabled: false in settings" };
		if (this.disabledFingerprint !== undefined && this.disabledFingerprint === this.fingerprint(config)) {
			return { state: "disabled", model: config.model, reason: this.disabledReason ?? "disabled after failures" };
		}
		if (this.pause && this.pause.fingerprint === this.fingerprint(config)) {
			const retry = this.pause.until > now ? `retry in ${formatDurationMs(this.pause.until - now)}` : "retry due at next stall check";
			return { state: "paused", model: config.model, reason: `${retry}; calls failing: ${this.pause.reason}` };
		}
		return { state: "active", model: config.model };
	}

	private async defaultComplete(packet: CompletePacket): Promise<string> {
		const registry = this.opts.getRegistry?.();
		if (!registry) throw new WatchdogModelResolutionError("watchdog model registry unavailable");
		const parsed = parseModelSpec(packet.modelSpec);
		const model = parsed.provider && parsed.modelId
			? registry.find(parsed.provider, parsed.modelId)
			: registry.getAll().find((m) => m.id === parsed.modelId);
		if (!model) throw new WatchdogModelResolutionError(`unknown watchdog model "${packet.modelSpec}"`);
		if (!registry.hasConfiguredAuth(model)) {
			throw new WatchdogModelResolutionError(`watchdog model "${packet.modelSpec}" has no configured auth for provider "${model.provider}"`);
		}
		const level = packet.thinking ?? parsed.thinking;
		// pi-ai has no "off" level here: some adapters treat any non-empty value as thinking enabled.
		const thinking = level === "off" ? undefined : level;
		const systemPrompt = "You judge whether a coding subagent is hung or doing legit silent work. Reply with only JSON: {\"verdict\":\"hang\"|\"likely\"|\"legit\"|\"unknown\",\"evidence\":\"one line\",\"expectedRemainingSec\":number,\"suggestedNext\":\"short\"}.";
		// No maxTokens: openai-* APIs count reasoning tokens (including default server-side
		// reasoning when thinking is unset) against the cap, so any small cap risks empty /
		// stopReason=length replies. The model default is used; the reply is short anyway.
		const stream = registry.streamSimple(
			model,
			{ systemPrompt, messages: [{ role: "user", content: [{ type: "text", text: packet.evidence }], timestamp: packet.now }] },
			{ reasoning: thinking, signal: packet.signal, maxRetries: 0, timeoutMs: packet.timeoutMs, cacheRetention: "none" },
		);
		return normalizeResultText(await stream.result());
	}

	private async callOnce(packet: CompletePacket): Promise<string> {
		const rawPromise = (async () => this.opts.completeFn ? await this.opts.completeFn(packet) : await this.defaultComplete(packet))();
		// Avoid unhandled rejection if abandoned by hard timeout and later rejects
		rawPromise.catch(() => {});
		let timer: NodeJS.Timeout | undefined;
		const timeoutPromise = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`watchdog check timed out after ${packet.timeoutMs}ms`)), packet.timeoutMs);
			timer.unref?.();
		});
		try {
			const result = await Promise.race([rawPromise, timeoutPromise]);
			return normalizeResultText(result);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/** One check: a model call with one retry. Never throws. */
	private async callWithRetry(packet: Omit<CompletePacket, "signal">): Promise<CheckOutcome> {
		let lastError = "";
		for (let attempt = 0; attempt < 2 && !this.disposed; attempt++) {
			const controller = new AbortController();
			this.currentAbort = controller;
			try {
				const text = await this.callOnce({ ...packet, signal: controller.signal });
				return { verdict: parseVerdict(text) ?? { verdict: "unknown", evidence: text.slice(0, 500) || "unparseable watchdog response" } };
			} catch (err) {
				lastError = err instanceof Error ? err.message : String(err);
				if (err instanceof WatchdogModelResolutionError) return { verdict: { verdict: "unknown" }, resolutionError: lastError };
				controller.abort();
			} finally {
				if (this.currentAbort === controller) this.currentAbort = undefined;
			}
		}
		return { verdict: { verdict: "unknown", evidence: lastError || "watchdog unavailable" }, failed: true };
	}

	async sweep(now = Date.now()): Promise<void> {
		if (this.disposed || this.sweeping) return;
		this.sweeping = true;
		const sweepStartedAt = Date.now();
		let pending: Array<CandidateSnap & { text: string }> = [];
		let flushTimer: NodeJS.Timeout | undefined;
		// Checks run one by one and can be slow, so a report waits only briefly for others,
		// and is dropped if its run moved on while it was queued.
		const flush = (): void => {
			clearTimeout(flushTimer);
			flushTimer = undefined;
			const live = pending.filter(isStillQuiet);
			pending = [];
			if (this.disposed || live.length === 0) return;
			this.opts.onWake?.(`<subagent-stalled count="${live.length}">\n${live.map((r) => r.text).join("\n\n")}\n</subagent-stalled>`, { watchdog: true, runIds: live.map((r) => r.run.id) });
		};
		try {
			const config = this.opts.getConfig();
			if (!config.enabled || !config.model) return;
			const fp = this.fingerprint(config);
			if (this.disabledFingerprint !== undefined) {
				if (this.disabledFingerprint === fp) return;
				this.disabledFingerprint = undefined;
				this.consecutiveFailures = 0;
			}
			if (this.pause) {
				if (this.pause.fingerprint !== fp) { this.pause = undefined; this.consecutiveFailures = 0; }
				else if (now < this.pause.until) return;
			}
			const candidates: CandidateSnap[] = [];
			for (const run of this.manager.listRuns()) {
				const p = run.progress;
				if (run.status !== "running" || !p) continue;
				const ws = (run.watchdog ??= { episode: p.progressSeq, reports: 0, nextCheckAt: 0, inFlight: false, unknownCount: 0 });
				if (ws.episode !== p.progressSeq) { ws.episode = p.progressSeq; ws.reports = 0; ws.unknownCount = 0; ws.nextCheckAt = 0; }
				if (ws.inFlight || now < ws.nextCheckAt) continue;
				// A retry backoff is expected silence; the idle threshold starts when it ends.
				const quietFrom = p.phase === "retry_backoff" ? p.quietUntil ?? p.lastProgressAt : p.lastProgressAt;
				const gate = Math.max(quietFrom + (p.phase === "tool" ? config.toolIdleMs : config.llmIdleMs), p.quietUntil ?? 0);
				if (now > gate) candidates.push({ run, generation: run.generation ?? 0, progressSeq: p.progressSeq });
			}

			for (const snap of candidates) {
				if (this.disposed) break;
				if (!isStillQuiet(snap)) continue;
				const run = snap.run;
				const ws = run.watchdog!;
				ws.inFlight = true;
				const { verdict, failed, resolutionError } = await this.callWithRetry({
					run, evidence: buildEvidencePacket(run, now, config), modelSpec: config.model, thinking: config.thinking, timeoutMs: config.checkTimeoutMs, config, now,
				});
				ws.inFlight = false;
				if (this.disposed) break;

				// Model health is tracked first: it does not depend on whether the run has progressed.
				if (resolutionError) {
					this.disableForFingerprint(fp, `Watchdog disabled: cannot resolve watchdog model "${config.model}": ${resolutionError} (no stall checks until the watchdog model/thinking setting changes)`, `cannot resolve model: ${resolutionError}`);
					break;
				}
				// Call failure (throw/timeout/stopReason error|aborted|length-no-text): one retry
				// already happened per check; after 2 consecutive failed checks pause with backoff.
				// Once paused, each due retry is a single check. No raw-evidence wake.
				if (failed) {
					this.consecutiveFailures += 1;
					if (this.consecutiveFailures >= 2) {
						this.pauseAfterFailures(fp, config.model, verdict.evidence ?? "error", now + (Date.now() - sweepStartedAt));
						break;
					}
					ws.nextCheckAt = now + Math.floor(config.toolIdleMs / 2);
					continue;
				}
				// Any returned verdict (including "unknown" / unparseable text) means the model is reachable.
				this.consecutiveFailures = 0;
				this.pause = undefined;

				if (!isStillQuiet(snap)) continue;

				const emitReport = (evidence: string, suggested?: string): void => {
					ws.reports += 1;
					ws.nextCheckAt = ws.reports >= config.maxReportsPerEpisode
						? Number.MAX_SAFE_INTEGER // silent until the run progresses, which starts a new episode
						: now + REPORT_SNOOZE_MS[Math.min(ws.reports, REPORT_SNOOZE_MS.length) - 1]!;
					const report = formatStallReport(run, evidence, suggested, now);
					if (run.parentBlocked) {
						this.notify(`Subagent ${run.id} (${run.agent}) stalled: ${evidence}`);
						if (config.syncStallAction === "return") this.manager.detachFromParent(run, report);
						return;
					}
					pending.push({ ...snap, text: report });
					if (!flushTimer) {
						flushTimer = setTimeout(flush, this.opts.reportBatchMs ?? REPORT_BATCH_MS);
						flushTimer.unref?.();
					}
				};

				if (verdict.verdict === "hang" || verdict.verdict === "likely") {
					ws.unknownCount = 0;
					emitReport(verdict.evidence ?? verdict.verdict, verdict.suggestedNext);
				} else if (verdict.verdict === "legit") {
					ws.unknownCount = 0;
					const secs = Math.min(3600, Math.max(300, verdict.expectedRemainingSec ?? 900));
					ws.nextCheckAt = now + secs * 1000;
				} else {
					// Parsed unknown verdict / unparseable reply: recheck at toolIdle/2;
					// after 2 unknowns treat as likely and report (model verdict, not failure).
					ws.unknownCount += 1;
					ws.nextCheckAt = now + Math.floor(config.toolIdleMs / 2);
					if (ws.unknownCount >= 2) {
						emitReport(`watchdog unknown (raw): ${verdict.evidence ?? ""}`, "verify with status/logs; stop (bounded) and resume if stuck");
					}
				}
			}
		} catch (err) {
			// Must never crash the parent, but must not go silently blind either.
			if (!this.internalErrorNotified) {
				this.internalErrorNotified = true;
				this.notify(`Watchdog internal error: ${err instanceof Error ? err.message : String(err)}`);
			}
		} finally {
			flush();
			this.sweeping = false;
		}
	}
}
