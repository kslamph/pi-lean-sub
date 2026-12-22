import { loadWatchdogConfig, parseModelSpec } from "./agents.ts";
import { formatDurationMs, formatStallReport, type SubagentManager } from "./runner.ts";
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

export interface WatchdogManagerLike {
	listRuns: () => RunRecord[];
	triggerStall: (run: RunRecord, report: string) => void;
	attachWatchdog?: (hooks: { ensureStarted: () => void; maybeStop: () => void }) => void;
	getAgentDirPath?: () => string | undefined;
}

export interface WatchdogOptions {
	manager?: WatchdogManagerLike | SubagentManager;
	getConfig?: () => WatchdogConfig;
	config?: WatchdogConfig | (() => WatchdogConfig);
	loadConfig?: () => WatchdogConfig;
	getRegistry?: () => unknown;
	getModelRegistry?: () => unknown;
	registry?: unknown;
	onWake?: (message: string, details?: Record<string, unknown>) => void;
	wake?: (message: string, details?: Record<string, unknown>) => void;
	notify?: (message: string, level?: string) => void;
	completeFn?: WatchdogCompleteFn;
	complete?: WatchdogCompleteFn;
	sweepIntervalMs?: number;
	/** Longest a finished report waits to be combined with others from the same sweep. */
	reportBatchMs?: number;
}

const BUILTIN = new Set(["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor"]);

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
		stopExpected = names.every((n) => BUILTIN.has(n)) ? "likely (built-in tools kill process tree / honor abort)" : "maybe not (non-built-in tool may ignore abort)";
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

interface CandidateSnap {
	run: RunRecord;
	generation: number;
	progressSeq: number;
}

export class Watchdog {
	private readonly manager: WatchdogManagerLike;
	private readonly opts: WatchdogOptions;
	private timer: NodeJS.Timeout | undefined;
	private disposed = false;
	private sweeping = false;
	private currentAbort: AbortController | undefined;
	private disabledFingerprint: string | undefined;
	private disabledReason: string | undefined;
	private consecutiveFailures = 0;
	private pause: { fingerprint: string; until: number; count: number; reason: string } | undefined;

	constructor(managerOrOptions: WatchdogManagerLike | SubagentManager | WatchdogOptions, maybeOptions?: WatchdogOptions) {
		let manager: WatchdogManagerLike | undefined;
		let options: WatchdogOptions = {};
		if (managerOrOptions && typeof (managerOrOptions as WatchdogManagerLike).listRuns === "function") {
			manager = managerOrOptions as WatchdogManagerLike;
			options = maybeOptions ?? {};
		} else {
			options = (managerOrOptions as WatchdogOptions) ?? {};
			manager = options.manager as WatchdogManagerLike | undefined;
		}
		if (!manager) throw new Error("Watchdog requires a manager with listRuns()");
		this.manager = manager;
		this.opts = { ...options, manager };
		try { this.manager.attachWatchdog?.({ ensureStarted: () => this.ensureStarted(), maybeStop: () => this.maybeStop() }); } catch {}
	}

	start(): void { this.ensureStarted(); }

	ensureStarted(): void {
		if (this.disposed || this.timer) return;
		let interval = this.opts.sweepIntervalMs ?? 20000;
		try { interval = this.opts.sweepIntervalMs ?? this.getConfig().sweepIntervalMs ?? 20000; } catch {}
		// Timer runs even when disabled (sweep no-ops); config is re-read per sweep so enabling mid-run works.
		this.timer = setInterval(() => { void this.sweep(Date.now()); }, interval);
		this.timer.unref?.();
	}

	maybeStop(): void {
		try {
			const active = this.manager.listRuns().some((r) => r.status === "running" || r.status === "waiting_reply");
			if (!active) this.clearTimer();
		} catch {}
	}

	private clearTimer(): void {
		if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
	}

	stop(): void {
		this.disposed = true;
		this.clearTimer();
		try { this.currentAbort?.abort(); } catch {}
		this.currentAbort = undefined;
	}

	dispose(): void { this.stop(); }

	get isDisposed(): boolean { return this.disposed; }
	get isRunning(): boolean { return this.timer !== undefined; }

	private getConfig(): WatchdogConfig {
		if (typeof this.opts.getConfig === "function") return this.opts.getConfig();
		if (typeof this.opts.loadConfig === "function") return this.opts.loadConfig();
		if (this.opts.config && typeof this.opts.config === "object") return this.opts.config as WatchdogConfig;
		if (typeof this.opts.config === "function") return (this.opts.config as () => WatchdogConfig)();
		const dir = (() => { try { return this.manager.getAgentDirPath?.(); } catch { return undefined; } })();
		return loadWatchdogConfig(dir);
	}

	private getRegistry(): unknown {
		if (typeof this.opts.getRegistry === "function") return this.opts.getRegistry();
		if (typeof this.opts.getModelRegistry === "function") return this.opts.getModelRegistry();
		return this.opts.registry;
	}

	private wake(message: string, details: Record<string, unknown>): void {
		const fn = this.opts.onWake ?? this.opts.wake;
		if (!fn) return;
		try { fn(message, details); } catch {}
	}

	private notify(message: string): void {
		if (!this.opts.notify) return;
		try { this.opts.notify(message, "warning"); } catch {}
	}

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

	/** Current watchdog state for status surfaces (reads config; never throws). */
	getState(now = Date.now()): WatchdogState {
		if (this.disposed) return { state: "disabled", reason: "shut down" };
		let config: WatchdogConfig;
		try { config = this.getConfig(); } catch (err) { return { state: "disabled", reason: `config unreadable: ${err instanceof Error ? err.message : String(err)}` }; }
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
		let registry: any;
		try { registry = this.getRegistry(); } catch (err) { throw new WatchdogModelResolutionError(err instanceof Error ? err.message : String(err)); }
		if (!registry || typeof registry.streamSimple !== "function") throw new WatchdogModelResolutionError("watchdog model registry unavailable");
		const parsed = parseModelSpec(packet.modelSpec);
		let model: any;
		if (parsed.provider && parsed.modelId) {
			model = typeof registry.find === "function" ? registry.find(parsed.provider, parsed.modelId) : undefined;
			if (!model && typeof registry.getModel === "function") model = registry.getModel(parsed.provider, parsed.modelId);
			if (!model && typeof registry.getAll === "function") model = registry.getAll().find((m: any) => m.provider === parsed.provider && m.id === parsed.modelId);
			if (!model && typeof registry.getAllModels === "function") model = registry.getAllModels(parsed.provider).find((m: any) => m.id === parsed.modelId);
		} else if (parsed.modelId && typeof registry.getAll === "function") {
			model = registry.getAll().find((m: any) => m.id === parsed.modelId);
		}
		if (!model) throw new WatchdogModelResolutionError(`unknown watchdog model "${packet.modelSpec}"`);
		if (typeof registry.hasConfiguredAuth === "function") {
			const providerForAuth = model.provider ?? parsed.provider;
			// ModelRuntime.hasConfiguredAuth(providerId: string); tolerate registries keyed by model object.
			let sawFalse = false;
			let authed = false;
			for (const arg of [providerForAuth, model]) {
				try {
					const r = registry.hasConfiguredAuth(arg);
					if (r === true) { authed = true; break; }
					if (r === false) sawFalse = true;
				} catch { /* try the other shape */ }
			}
			if (!authed && sawFalse) throw new WatchdogModelResolutionError(`watchdog model "${packet.modelSpec}" has no configured auth for provider "${String(providerForAuth)}"`);
		}
		const level = packet.thinking ?? parsed.thinking;
		// pi-ai has no "off" level here: some adapters treat any non-empty value as thinking enabled.
		const thinking = level === "off" ? undefined : level;
		const systemPrompt = "You judge whether a coding subagent is hung or doing legit silent work. Reply with only JSON: {\"verdict\":\"hang\"|\"likely\"|\"legit\"|\"unknown\",\"evidence\":\"one line\",\"expectedRemainingSec\":number,\"suggestedNext\":\"short\"}.";
		// No maxTokens: openai-* APIs count reasoning tokens (including default server-side
		// reasoning when thinking is unset) against the cap, so any small cap risks empty /
		// stopReason=length replies. The model default is used; the reply is short anyway.
		const streamOptions: Record<string, unknown> = { reasoning: thinking, signal: packet.signal, maxRetries: 0, timeoutMs: packet.timeoutMs, cacheRetention: "none" };
		const stream = registry.streamSimple(
			model,
			{ systemPrompt, messages: [{ role: "user", content: [{ type: "text", text: packet.evidence }], timestamp: packet.now }] },
			streamOptions,
		);
		const msg = await stream.result();
		if (!msg) throw new Error("watchdog model returned no message");
		if (msg.stopReason === "error" || msg.stopReason === "aborted") throw new Error(msg.errorMessage ?? `watchdog stopReason=${msg.stopReason}`);
		// normalizeResultText throws a clear failure for stopReason=length with no usable text.
		return normalizeResultText(msg);
	}

	private async callOnce(packet: CompletePacket): Promise<string> {
		const completeFn = this.opts.completeFn ?? this.opts.complete;
		const rawPromise: Promise<unknown> = (async () => completeFn ? await completeFn(packet) : await this.defaultComplete(packet))();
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

	private async callWithRetry(packet: CompletePacket): Promise<{ verdict: WatchdogVerdict; failed: boolean; raw: string; resolutionError?: string }> {
		let lastError = "";
		for (let attempt = 0; attempt < 2; attempt++) {
			if (this.disposed) throw new Error("watchdog disposed");
			const controller = new AbortController();
			this.currentAbort = controller;
			// Link packet signal semantics: use our controller signal for this attempt
			const attemptPacket: CompletePacket = { ...packet, signal: controller.signal };
			try {
				const text = await this.callOnce(attemptPacket);
				const parsed = parseVerdict(text);
				if (parsed) return { verdict: parsed, failed: false, raw: text };
				return { verdict: { verdict: "unknown", evidence: text.slice(0, 500) || "unparseable watchdog response" }, failed: false, raw: text };
			} catch (err) {
				if (err instanceof WatchdogModelResolutionError) {
					return { verdict: { verdict: "unknown", evidence: err.message }, failed: false, resolutionError: err.message, raw: err.message };
				}
				lastError = err instanceof Error ? err.message : String(err);
				try { controller.abort(); } catch {}
				// retry once per check (failure policy Q-A)
			} finally {
				if (this.currentAbort === controller) this.currentAbort = undefined;
			}
		}
		return { verdict: { verdict: "unknown", evidence: lastError || "watchdog unavailable" }, failed: true, raw: lastError };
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
			const live = pending.filter(({ run, generation, progressSeq }) =>
				run.status === "running" && !run.zombie && (run.generation ?? 0) === generation && run.progress?.progressSeq === progressSeq);
			pending = [];
			if (this.disposed || live.length === 0) return;
			this.wake(`<subagent-stalled count="${live.length}">\n${live.map((r) => r.text).join("\n\n")}\n</subagent-stalled>`, { watchdog: true, runIds: live.map((r) => r.run.id) });
		};
		try {
			let config: WatchdogConfig;
			try { config = this.getConfig(); } catch { return; }
			if (!config.enabled || !config.model) return;
			const fp = this.fingerprint(config);
			if (this.disabledFingerprint !== undefined) {
				if (this.disabledFingerprint === fp) return; // Q-A: disabled until model+thinking changes
				this.disabledFingerprint = undefined;
				this.consecutiveFailures = 0;
			}
			if (this.pause) {
				if (this.pause.fingerprint !== fp) { this.pause = undefined; this.consecutiveFailures = 0; }
				else if (now < this.pause.until) return;
			}
			// If timer not running but sweep called manually (tests), proceed.
			const candidates: CandidateSnap[] = [];
			for (const run of this.manager.listRuns()) {
				try {
					if (run.status !== "running" || run.zombie || !run.progress) continue;
					const p = run.progress;
					const ws = (run.watchdog ??= { episode: p.progressSeq, reports: 0, nextCheckAt: 0, inFlight: false, unknownCount: 0 });
					if (ws.episode !== p.progressSeq) { ws.episode = p.progressSeq; ws.reports = 0; ws.unknownCount = 0; ws.notifiedUnavailable = false; ws.nextCheckAt = 0; }
					if (ws.inFlight) continue;
					if (now < ws.nextCheckAt) continue;
					const phaseIdle = p.phase === "tool" ? config.toolIdleMs : p.phase === "llm" || p.phase === "compaction" || p.phase === "idle" ? config.llmIdleMs : config.llmIdleMs;
					// S2: retry backoff gets a full llmIdleMs grace after quietUntil before a check.
					const threshold = p.phase === "retry_backoff" ? (p.quietUntil ?? p.lastProgressAt) + config.llmIdleMs : p.lastProgressAt + phaseIdle;
					const gate = Math.max(threshold, p.quietUntil ?? 0);
					if (!(now > gate)) continue;
					candidates.push({ run, generation: run.generation ?? 0, progressSeq: p.progressSeq });
				} catch {}
			}
			if (candidates.length === 0) return;

			for (const snap of candidates) {
				if (this.disposed) break;
				const run = snap.run;
				const p = run.progress;
				if (!p || run.status !== "running" || run.zombie) continue;
				if ((run.generation ?? 0) !== snap.generation || p.progressSeq !== snap.progressSeq) continue;
				const ws = run.watchdog!;
				// Episode reset on progress move
				if (ws.episode !== p.progressSeq) { ws.episode = p.progressSeq; ws.reports = 0; ws.unknownCount = 0; ws.notifiedUnavailable = false; }
				ws.inFlight = true;
				let outcome: { verdict: WatchdogVerdict; failed: boolean; raw: string; resolutionError?: string } | undefined;
				try {
					const evidence = buildEvidencePacket(run, now, config);
					outcome = await this.callWithRetry({ run, evidence, modelSpec: config.model, thinking: config.thinking, signal: new AbortController().signal, timeoutMs: config.checkTimeoutMs, config, now });
				} catch (err) {
					outcome = err instanceof WatchdogModelResolutionError
						? { verdict: { verdict: "unknown", evidence: err.message }, failed: false, resolutionError: err.message, raw: err.message }
						: { verdict: { verdict: "unknown", evidence: "watchdog unavailable" }, failed: true, raw: "" };
				} finally {
					ws.inFlight = false;
				}
				if (this.disposed) break;
				if (!outcome) continue;
				const { verdict, failed } = outcome;
				// Model health is tracked before revalidation: it does not depend on the run's progress.

				// Q-A resolution failure: notify once + disable until fingerprint changes. No report, no retries.
				if (outcome.resolutionError) {
					this.disableForFingerprint(fp, `Watchdog disabled: cannot resolve watchdog model "${config.model}": ${outcome.resolutionError} (no stall checks until the watchdog model/thinking setting changes)`, `cannot resolve model: ${outcome.resolutionError}`);
					break;
				}
				// Call failure (throw/timeout/stopReason error|aborted|length-no-text): one retry
				// already happened per check; after 2 consecutive failed checks pause with backoff.
				// Once paused, each due retry is a single check. No raw-evidence wake.
				if (failed) {
					this.consecutiveFailures += 1;
					if (this.consecutiveFailures >= 2) {
						this.pauseAfterFailures(fp, config.model, verdict.evidence ?? outcome.raw ?? "error", now + (Date.now() - sweepStartedAt));
						break;
					}
					ws.nextCheckAt = now + Math.floor(config.toolIdleMs / 2);
					continue;
				}
				// Any returned verdict (including "unknown" / unparseable text) means the model is reachable.
				this.consecutiveFailures = 0;
				this.pause = undefined;

				// Revalidate after await
				if (!run.progress || run.status !== "running" || run.zombie) continue;
				if ((run.generation ?? 0) !== snap.generation || run.progress.progressSeq !== snap.progressSeq) continue;

				const escalateSnooze = (reports: number): number => {
					if (reports <= 1) return 15 * 60 * 1000;
					if (reports === 2) return 30 * 60 * 1000;
					return 60 * 60 * 1000;
				};

				const emitReport = (evidenceLine: string, suggested?: string, prefix = ""): void => {
					if (ws.reports >= config.maxReportsPerEpisode) {
						ws.nextCheckAt = Number.MAX_SAFE_INTEGER;
						return;
					}
					ws.reports += 1;
					ws.nextCheckAt = ws.reports >= config.maxReportsPerEpisode ? now + escalateSnooze(ws.reports) : now + escalateSnooze(ws.reports);
					const reportText = formatStallReport(run, evidenceLine, suggested, now);
					if (run.parentBlocked && config.syncStallAction === "return") {
						this.notify(`Subagent ${run.id} (${run.agent}) stalled: ${evidenceLine}${prefix}`);
						try { this.manager.triggerStall(run, reportText); } catch {}
					} else if (run.parentBlocked && config.syncStallAction === "notify") {
						this.notify(`Subagent ${run.id} (${run.agent}) stalled: ${evidenceLine}${prefix}`);
					} else {
						pending.push({ ...snap, text: prefix ? `${prefix}\n${reportText}` : reportText });
						if (!flushTimer) {
							flushTimer = setTimeout(flush, this.opts.reportBatchMs ?? REPORT_BATCH_MS);
							flushTimer.unref?.();
						}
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
						const rawEvidence = `watchdog unknown (raw): ${verdict.evidence ?? outcome.raw?.slice(0, 500) ?? ""}`;
						emitReport(rawEvidence, "verify with status/logs; stop (bounded) and resume if stuck");
					}
				}
			}
		} catch {
			// Watchdog must never crash the parent
		} finally {
			flush();
			this.sweeping = false;
		}
	}
}
