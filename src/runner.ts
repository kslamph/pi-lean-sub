import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { discoverAgents, loadWatchdogConfig, normalizeThinking, parseModelSpec, resolveAgent } from "./agents.ts";
import { ChangeTracker } from "./changes.ts";
import { defaultChildSessionFactory, type ChildSessionFactory } from "./child-session.ts";
import { cancelledTasksNote, formatCompactResult, formatResults } from "./format.ts";
import { applyProgress, bumpProgress, makeRunProgress } from "./progress.ts";
import { parseVerdict, recheckTask, repairPrompt, reviewTask } from "./review.ts";
import { appendLogBounded } from "./run-log.ts";
import { isActive, isUnwinding } from "./run-state.ts";
import type { AgentDef, RunRecord, RunSessionHandle, SingleTaskInput } from "./types.ts";
import { cleanupWorktree, createWorktree, summarizeWorktree } from "./worktree.ts";

const DEFAULT_CONCURRENCY = 4;
const CONSULTANT = "consultant";
const MAX_CONSULTS = 2;
const CONSULT_TIMEOUT_MS = 5 * 60_000;
const REVIEWER = "reviewer";
const REVIEW_TIMEOUT_MS = 15 * 60_000;

export interface RunnerCallbacks {
	onWake?: (message: string, details: Record<string, unknown>) => void;
	onStateChange?: () => void;
	/** The live parent context; read at each launch, because pi invalidates old ones on reload. */
	getParentCtx?: () => ExtensionContext | undefined;
}

export interface WatchdogHooks {
	ensureStarted: () => void;
	maybeStop: () => void;
}

function shortId(): string {
	return crypto.randomBytes(4).toString("hex");
}

function newRun(id: string, task: SingleTaskInput, baseCwd: string, fields: Partial<RunRecord> & { agent: string }): RunRecord {
	return {
		id,
		label: (task.label || `${fields.agent} task`).slice(0, 60),
		task: task.task,
		cwd: path.resolve(baseCwd, task.cwd ?? "."),
		modelSpec: task.model,
		status: "running",
		async: true,
		startedAt: Date.now(),
		logFile: path.join(baseCwd, ".pi", "subagents", `${id}.log`),
		output: "",
		toolCalls: 0,
		...fields,
	};
}

interface Deferred { promise: Promise<void>; resolve: () => void }

function newDeferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => { resolve = res; });
	return { promise, resolve };
}

function signalFor(signals: Map<string, Deferred>, runId: string): Deferred {
	let signal = signals.get(runId);
	if (!signal) signals.set(runId, (signal = newDeferred()));
	return signal;
}

export class SubagentManager {
	private readonly runs = new Map<string, RunRecord>();
	private readonly factory: ChildSessionFactory;
	private callbacks: RunnerCallbacks;
	/** Set between suspend() and attach(): wakes are held and queued tasks wait. */
	private suspended?: Deferred & { wakes: Parameters<NonNullable<RunnerCallbacks["onWake"]>>[] };
	private readonly agentDir?: string;
	private readonly consultTimeoutMs: number;
	private readonly reviewTimeoutMs: number;
	private watchdogHooks?: WatchdogHooks;
	/** Per run: resolved when a sync caller must stop waiting for it although it has not finished. */
	private detachSignals = new Map<string, Deferred>();
	private detachListeners = new Set<(run: RunRecord) => void>();
	/** Per run: resolved when it becomes a zombie, whose donePromise may never settle. */
	private zombieSignals = new Map<string, Deferred>();
	/** Unfinished parallel groups; `cancelled` keeps queued tasks from launching after a group stop / stopAll. */
	private groups = new Map<string, { cancelled: boolean; queued: number }>();

	constructor(options?: { factory?: ChildSessionFactory; callbacks?: RunnerCallbacks; agentDir?: string; consultTimeoutMs?: number; reviewTimeoutMs?: number }) {
		this.factory = options?.factory ?? defaultChildSessionFactory;
		this.callbacks = options?.callbacks ?? {};
		this.agentDir = options?.agentDir;
		this.consultTimeoutMs = options?.consultTimeoutMs ?? CONSULT_TIMEOUT_MS;
		this.reviewTimeoutMs = options?.reviewTimeoutMs ?? REVIEW_TIMEOUT_MS;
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
		this.wake(
			`<subagent-batch-complete groupId="${groupId}" count="${runs.length}">\n${formatResults(runs.filter(Boolean))}${note}\n</subagent-batch-complete>`,
			{ groupId, count: runs.length },
		);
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

	/** Detach from an extension instance that is going away (/reload) while runs continue. */
	suspend(): void {
		this.callbacks = {};
		this.watchdogHooks = undefined;
		this.suspended = { ...newDeferred(), wakes: [] };
	}

	/** Continue under a new extension instance: deliver held wakes and launch waiting tasks. */
	attach(callbacks: RunnerCallbacks): void {
		this.callbacks = callbacks;
		const held = this.suspended;
		this.suspended = undefined;
		held?.resolve();
		for (const [message, details] of held?.wakes ?? []) this.wake(message, details);
		this.notifyChange();
	}

	private wake(message: string, details: Record<string, unknown>): void {
		if (this.suspended) this.suspended.wakes.push([message, details]);
		else this.callbacks.onWake?.(message, details);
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
					this.wake(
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

					bumpProgress(run);
					run.status = "waiting_reply";
					run.pendingQuestion = {
						reason,
						question,
						askedAt: Date.now(),
						resolve: (ans) => {
							signal?.removeEventListener("abort", onAbort);
							run.pendingQuestion = undefined;
							bumpProgress(run);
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
						this.wake(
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

	/** Run an agent on behalf of `run` and return its answer; throws with the reason if there is none. The parent is not woken. `onHelperRun` fires as soon as the helper run exists. */
	private async runHelper(
		run: RunRecord,
		helper: { agent: string; task: string; model?: string; label: string; timeoutMs: number },
		baseCwd: string,
		signal?: AbortSignal,
		onHelperRun?: (helperRun: RunRecord) => void,
	): Promise<RunRecord> {
		await this.suspended?.promise; // the parent context is missing during a reload
		if (run.status !== "running") throw new Error("run stopped");
		const timeout = AbortSignal.timeout(helper.timeoutMs);
		const done = await this.launchSingle(
			{ agent: helper.agent, task: helper.task, model: helper.model, label: helper.label, cwd: run.cwd, async: false, suppressWake: true, review: false, helperFor: run.id, onCreated: onHelperRun },
			baseCwd,
			signal ? AbortSignal.any([signal, timeout]) : timeout,
		);
		appendLogBounded(run.logFile, `\n[${helper.agent} ${done.id}: ${done.status}]\n`);
		if (done.status === "completed" && done.output) return done;
		throw new Error(timeout.aborted && done.status === "stopped" ? "timed out" : done.error ?? `${done.status} without an answer`);
	}

	/**
	 * Review the child's change, let it repair once, recheck, and stop there whatever the outcome.
	 * Sets run.reviewResult; returns the first report when a repair replaced it as the child's final text.
	 */
	private async reviewAndRepair(
		run: RunRecord,
		task: string,
		changes: ChangeTracker | undefined,
		child: { prompt: (text: string) => Promise<void>; text: () => string; ok: () => boolean },
		baseCwd: string,
	): Promise<string | undefined> {
		const diffFile = run.logFile.replace(/\.log$/, ".diff");
		const review = async (stage: "review" | "recheck", buildTask: (changed: string | undefined) => string) => {
			const changed = changes?.write(diffFile);
			run.reviewing = true;
			run.reviewStage = stage;
			run.reviewRunId = undefined;
			run.currentTool = "review";
			this.notifyChange();
			try {
				const done = await this.runHelper(run, { agent: REVIEWER, task: buildTask(changed), label: `review of ${run.id}`, timeoutMs: this.reviewTimeoutMs }, baseCwd, undefined, (helperRun) => {
					run.reviewRunId = helperRun.id;
					this.notifyChange();
				});
				const verdict = parseVerdict(done.output);
				if (!verdict) throw new Error(`no verdict; see run ${done.id}`);
				return { id: done.id, verdict, text: done.output, note: changed === undefined ? "no diff available; " : "" };
			} finally {
				run.reviewing = false;
				run.reviewStage = undefined;
				run.reviewRunId = undefined;
				run.currentTool = undefined;
				bumpProgress(run);
			}
		};
		const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

		const report = child.text();
		if (changes?.write(diffFile) === "") {
			run.reviewResult = "NOT REVIEWED (no file changes)";
			return undefined;
		}
		let first: Awaited<ReturnType<typeof review>>;
		try {
			first = await review("review", (changed) => reviewTask({ task, report, changes: changed, diffFile }));
		} catch (err) {
			run.reviewResult = `NOT REVIEWED (${reason(err)})`;
			return undefined;
		}
		if (first.verdict === "PASS") {
			run.reviewResult = `PASSED (${first.note}details: run ${first.id})`;
			return undefined;
		}
		if (!child.ok()) return undefined;

		// Preset now so a stop/failure during the repair or recheck still ends with these findings;
		// format.ts hides reviewResult while the run is active, so this is never shown as a verdict yet.
		run.reviewResult = `UNRESOLVED (repair did not finish)\n${first.text}`;
		run.reviewStage = "repair";
		this.notifyChange();
		appendLogBounded(run.logFile, "\n[repair round]\n");
		try {
			await child.prompt(repairPrompt(first.text));
		} catch (err) {
			run.reviewStage = undefined;
			throw err;
		}
		if (!child.ok()) {
			run.reviewStage = undefined;
			return report;
		}
		try {
			const second = await review("recheck", (changed) => recheckTask({ task, findings: first.text, answer: child.text(), changes: changed, diffFile }));
			run.reviewResult = second.verdict === "PASS"
				? `PASSED after one repair round (${second.note}details: runs ${first.id}, ${second.id})`
				: `UNRESOLVED after one repair round\n${second.text}`;
		} catch (err) {
			run.reviewResult = `REPAIRED, NOT RECHECKED (${reason(err)}). Findings before the repair:\n${first.text}`;
		}
		return report;
	}

	/**
	 * One question to the `consultant` agent, one answer. Offered only when that agent has a model of its own:
	 * without one the consultation would run on the parent's model, which may be an expensive one.
	 */
	private buildConsultTool(run: RunRecord, agent: AgentDef, gen: number, baseCwd: string): ToolDefinition | undefined {
		if (run.helperFor || !agent.tools?.includes("consult")) return undefined;
		const model = resolveAgent(CONSULTANT, this.listAgents(baseCwd))?.model;
		if (!model) return undefined;
		const reply = (text: string, details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text }], details });
		const noAdvice = (reason: string) =>
			reply(`No advice (${reason}). Decide from the evidence you have, or call contact_supervisor if you are blocked.`, { advice: false });
		return {
			name: "consult",
			label: "Consult",
			description: `Ask a second model one technical question, at most ${MAX_CONSULTS} times per run. It reads the working dir but not your conversation: give goal, evidence, file paths, and what you tried. Its advice is unverified; test it and decide yourself. For scope, requirements, or authorization use contact_supervisor.`,
			parameters: Type.Object({
				question: Type.String({ minLength: 1, description: "Self-contained technical question." }),
			}),
			execute: async (_toolCallId, rawParams, signal) => {
				if ((run.generation ?? 0) !== gen) return reply("Stale session generation; ignored.", { stale: true });
				// Counted before the first await, so parallel calls cannot pass the limit.
				if ((run.consults ?? 0) >= MAX_CONSULTS) return noAdvice(`limit of ${MAX_CONSULTS} consultations per run reached`);
				run.consults = (run.consults ?? 0) + 1;
				const question = (rawParams as { question: string }).question.trim();
				appendLogBounded(run.logFile, `\n[consult] ${question}\n`);
				try {
					const answer = await this.runHelper(run, { agent: CONSULTANT, task: question, model, label: `consult for ${run.id}`, timeoutMs: this.consultTimeoutMs }, baseCwd, signal);
					return reply(`Unverified advice from ${model}:\n${answer.output}`, { advice: true, runId: answer.id });
				} catch (err) {
					return noAdvice(err instanceof Error ? err.message : String(err));
				}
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
	private async launchMember(task: SingleTaskInput, groupId: string, parentBlocked: boolean, baseCwd: string): Promise<RunRecord> {
		try {
			return await this.launchSingle({ ...task, async: true, groupId, parentBlocked, suppressWake: true }, baseCwd);
		} catch (err) {
			const now = Date.now();
			const run = newRun(shortId(), task, baseCwd, { agent: task.agent, status: "failed", startedAt: now, endedAt: now, groupId, error: `launch failed: ${err instanceof Error ? err.message : String(err)}` });
			run.donePromise = Promise.resolve(run);
			this.runs.set(run.id, run);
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
		input: SingleTaskInput & { async: boolean; groupId?: string; suppressWake?: boolean; parentBlocked?: boolean; helperFor?: string; onCreated?: (run: RunRecord) => void },
		baseCwd: string,
		signal?: AbortSignal,
	): Promise<RunRecord> {
		this.assertDepthAllowed();
		const agent = this.requireAgent(input.agent, this.listAgents(baseCwd));

		const id = shortId();
		const run = newRun(id, input, baseCwd, {
			agent: agent.name,
			async: input.async,
			modelSpec: input.model ?? agent.model,
			thinking: parseModelSpec(input.model).thinking ?? normalizeThinking(agent.thinking),
			groupId: input.groupId,
			helperFor: input.helperFor,
			review: input.review ?? agent.review,
			parentBlocked: input.parentBlocked ?? !input.async,
			progress: makeRunProgress(),
			generation: 0,
		});
		const sessionsDir = path.join(path.dirname(run.logFile), "sessions");
		fs.mkdirSync(sessionsDir, { recursive: true });
		run.sessionFile = path.join(sessionsDir, `${id}.jsonl`);
		if (input.worktree) {
			run.worktree = createWorktree(run.cwd, id);
			run.cwd = run.worktree.path;
		}

		this.runs.set(id, run);
		input.onCreated?.(run);
		appendLogBounded(run.logFile, `# subagent ${id} (${agent.name}) cwd=${run.cwd}\n# task: ${input.task}\n\n`);
		this.notifyChange();
		this.watchdogHooks?.ensureStarted();

		const execPromise = this.executeRun(run, agent, false, input.task, input.suppressWake ?? false, baseCwd);
		run.donePromise = execPromise;

		if (!input.async) await this.waitSync(run, signal);
		return run;
	}

	async resumeRun(
		idOrPrefix: string,
		message: string,
		isAsync: boolean,
		baseCwd: string,
		signal?: AbortSignal,
		review?: boolean,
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
		if (review !== undefined) run.review = review;
		run.reviewResult = undefined;
		run.reviewing = false;
		run.reviewStage = undefined;
		run.reviewRunId = undefined;
		run.helperFor = undefined; // resumed by the coordinator, it is an ordinary run
		run.stalledReport = undefined;
		run.parentBlocked = !isAsync;
		if (!run.progress) run.progress = makeRunProgress();
		run.progress.inFlight.clear();
		run.progress.quietUntil = undefined;
		run.progress.phase = "idle";
		bumpProgress(run);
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
		const execPromise = this.executeRun(run, agent, true, message, false, baseCwd);
		run.donePromise = execPromise;

		if (!isAsync) await this.waitSync(run, signal);
		return run;
	}

	private async executeRun(
		run: RunRecord,
		agent: AgentDef,
		isResume: boolean,
		promptText: string,
		suppressWake: boolean,
		baseCwd: string,
	): Promise<RunRecord> {
		// Each resume bumps the generation. If an older executeRun finishes late, it must not touch the record.
		const gen = run.generation ?? 0;
		const isCurrent = () => (run.generation ?? 0) === gen;
		const isStopped = () => run.status === "stopped";
		let handle: RunSessionHandle | undefined;
		let changes: ChangeTracker | undefined;
		try {
			const created = await this.factory({
				run,
				agent,
				cwd: run.cwd,
				sessionFile: run.sessionFile!,
				resume: isResume,
				parentCtx: this.callbacks.getParentCtx?.(),
				contactSupervisorTool: this.buildContactSupervisorTool(run, gen),
				consultTool: this.buildConsultTool(run, agent, gen, baseCwd),
				onTextDelta: (delta) => { if (isCurrent()) appendLogBounded(run.logFile, delta); },
				onProgress: (ev) => {
					if (!isCurrent()) return;
					// session.abort() is a no-op during prompt preflight; abort again once the agent loop starts.
					if (ev.type === "agent_start" && isStopped()) {
						void handle?.abort().catch(() => {});
					}
					applyProgress(run, ev);
					if (ev.type !== "message_update") this.notifyChange();
				},
			});
			handle = created.handle;
			if (isCurrent()) run.session = handle;

			// Stopped (or superseded) while the session was being created: never start the prompt.
			if (!isCurrent() || isStopped()) return run;

			if (run.review) changes = ChangeTracker.start(run.cwd);
			await handle.prompt(promptText);

			const ok = () => isCurrent() && !isStopped() && !created.getFailure?.();
			const prompt = handle.prompt.bind(handle);
			const task = isResume ? `${run.task}\n\nFollow-up:\n${promptText}` : promptText;
			const reviewedReport = run.review && ok()
				? await this.reviewAndRepair(run, task, changes, { prompt, text: () => created.getFinalText().trim(), ok }, baseCwd)
				: undefined;

			if (isCurrent() && !isStopped()) {
				const failure = created.getFailure?.();
				run.output = (failure ? failure.partialText : created.getFinalText()).trim();
				if (reviewedReport) run.output = `${reviewedReport}\n\nRepair after review:\n${run.output}`;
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
			changes?.dispose();
			if (isCurrent()) {
				run.endedAt = Date.now();
				run.session = undefined;
				run.currentTool = undefined;
				run.reviewing = false;
				run.reviewStage = undefined;
				run.reviewRunId = undefined;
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
					this.wake(this.formatWakeMessage(run), {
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
		baseCwd: string,
		signal?: AbortSignal,
	): Promise<{ groupId: string; runs: RunRecord[]; queued: number; cancelled: number }> {
		// Reject bad input before anything launches.
		this.assertDepthAllowed();
		const agents = this.listAgents(baseCwd);
		for (const t of tasks) this.requireAgent(t.agent, agents);

		const groupId = `grp-${shortId()}`;
		const maxConc = Math.max(1, Number(process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY ?? String(DEFAULT_CONCURRENCY)));
		const runs: RunRecord[] = new Array(tasks.length); // sparse until every task has launched
		const group = { cancelled: false, queued: tasks.length };
		this.groups.set(groupId, group);
		let parentBlocked = !isAsync;
		let nextIdx = 0;
		const launchNext = async (): Promise<RunRecord | undefined> => {
			await this.suspended?.promise;
			if (nextIdx >= tasks.length || group.cancelled) return undefined;
			const idx = nextIdx++;
			group.queued -= 1;
			return (runs[idx] = await this.launchMember(tasks[idx]!, groupId, parentBlocked, baseCwd));
		};

		let removeListener!: () => void;
		const detached = new Promise<void>((resolve) => {
			removeListener = this.onDetach((run) => { if (run.groupId === groupId) resolve(); });
		});
		// The first batch launches before returning so its ids are available right away.
		const first: (RunRecord | undefined)[] = [];
		for (let i = 0; i < Math.min(maxConc, tasks.length); i++) first.push(await launchNext());
		const finished = Promise.all(first.map(async (run) => {
			for (let r = run; r; r = await launchNext()) await this.waitSettled(r);
		})).finally(() => { this.groups.delete(groupId); });

		const result = () => ({
			groupId,
			runs: runs.filter(Boolean),
			queued: group.cancelled ? 0 : group.queued,
			cancelled: group.cancelled ? group.queued : 0,
		});
		if (!isAsync) {
			const release = this.stopOnAbort(signal, groupId);
			await Promise.race([finished, detached]);
			release();
			parentBlocked = false;
			for (const r of result().runs) { r.async = true; r.parentBlocked = false; }
		}
		removeListener();
		// A sync call that has nothing left to wait for returns the final result; otherwise a batch wake follows.
		if (isAsync || result().queued > 0 || runs.some(isActive)) {
			void finished.then(() => this.sendBatchWake(groupId, runs, result().cancelled));
		}
		return result();
	}

	async steerRun(idOrPrefix: string, message: string): Promise<string> {
		const run = this.resolveRun(idOrPrefix);
		if (!run) throw new Error(`Unknown run ID "${idOrPrefix}".`);
		if (!run.session || run.status !== "running") {
			return `Run ${run.id} is ${run.status}; cannot steer (running only).\n${formatCompactResult(run)}`;
		}
		if (run.reviewing) return `Run ${run.id} is idle while its change is reviewed; steer it later, or stop it.`;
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
			const helpers = [...this.runs.values()].filter((r) => r.helperFor === run.id && isActive(r));
			const abortPromise = (async () => {
				await Promise.all([run.session ? run.session.abort() : run.donePromise, ...helpers.map((r) => this.stopRun(r.id))]);
			})();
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

	/** Stops every unfinished run, cancels queued tasks, and returns the ids of the stopped runs. */
	async stopAll(): Promise<string[]> {
		for (const g of this.groups.values()) g.cancelled = true;
		this.suspended?.resolve(); // let waiting queues see the cancellation
		const active = [...this.runs.values()].filter(isActive).map((r) => r.id);
		await Promise.all(active.map((id) => this.stopRun(id)));
		return active;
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

	private formatWakeMessage(run: RunRecord): string {
		return `<subagent-complete id="${run.id}" agent="${run.agent}" status="${run.status}">\n${formatCompactResult(run)}\n</subagent-complete>`;
	}
}
