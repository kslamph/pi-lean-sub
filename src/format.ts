import { isActive, isUnwinding } from "./run-state.ts";
import type { ReviewStage, RunRecord } from "./types.ts";

const INLINE_OUTPUT_MAX = 16_000;
/** Per-run output floor when several runs share the INLINE_OUTPUT_MAX budget. */
const MULTI_OUTPUT_MIN = 2_000;
const REVIEW_MAX = 6_000;

export const WORKTREE_CLEANUP_NOTE =
	'Before cleanup, commit these changes and merge the branch: cleanup discards uncommitted changes, and "delete-branch" drops unmerged commits.';

export function formatDurationMs(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const m = Math.floor(secs / 60);
	const s = secs % 60;
	if (m < 60) return `${m}m${s.toString().padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${(m % 60).toString().padStart(2, "0")}m`;
}

const REVIEW_STAGE_LABELS: Record<ReviewStage, string> = {
	review: "first review",
	repair: "repair round after findings",
	recheck: "recheck after repair",
};

/** The automatic-review stage of an active run; a bare `reviewing` flag counts as the first review. */
export function reviewStageOf(run: RunRecord): ReviewStage | undefined {
	if (!isActive(run)) return undefined;
	if (run.reviewStage) return run.reviewStage;
	return run.reviewing ? "review" : undefined;
}

/** Human label for a run's review stage, with the reviewer run id during a review/recheck when known. */
export function formatReviewStage(run: RunRecord, stage: ReviewStage | undefined = reviewStageOf(run)): string | undefined {
	if (!stage) return undefined;
	const label = REVIEW_STAGE_LABELS[stage];
	return stage !== "repair" && run.reviewRunId ? `${label} (reviewer run ${run.reviewRunId})` : label;
}

/** One-line progress summary for status surfaces. */
export function formatProgressSummary(run: RunRecord, now = Date.now()): string {
	const stage = reviewStageOf(run);
	// While a reviewer runs, the child's phase/idle only measures waiting, so name the stage instead.
	if (stage === "review" || stage === "recheck") return `stage=${formatReviewStage(run, stage)}`;
	const p = run.progress;
	if (!p) return stage ? `stage=${formatReviewStage(run, stage)}` : run.currentTool ? `tool=${run.currentTool}` : "";
	const idle = formatDurationMs(now - p.lastProgressAt);
	const parts = [`phase=${p.phase}`, `idle=${idle}`];
	if (stage === "repair") parts.unshift(`stage=${formatReviewStage(run, stage)}`);
	if (p.inFlight.size > 0) {
		const tools = [...p.inFlight.values()].map((t) => `${t.name}(${formatDurationMs(now - t.startedAt)})`);
		parts.push(`in-flight=${tools.join(",")}`);
	}
	return parts.join(" ");
}

/**
 * What the coordinator can do about a stall. Killing a hung bash command makes its tool call return, so the run
 * continues in the same turn with the steer message; any other stall needs stop + resume.
 */
function stallNextSteps(run: RunRecord): string[] {
	const verify = `Verify with subagent_manage({ action: "status", id: "${run.id}" }) / logs`;
	const bashInFlight = [...(run.progress?.inFlight.values() ?? [])].some((t) => t.name === "bash");
	if (!bashInFlight) return [`${verify}; stop is bounded, then resume if needed.`];
	return [
		`${verify} first.`,
		"If only a bash command above is hung, interrupt just that command; the run then continues in the same turn:",
		`1. Steer first: subagent_manage({ action: "steer", id: "${run.id}", message: "..." }). Say that you are killing the command, what to do instead, and not to rerun it. The message is delivered when the current tool calls return.`,
		"2. Then kill only the hung process, by PID. Find it by the args and elapsed time above; other subagents may be running similar commands.",
		"If you can't identify the process, killing it doesn't help, or the subagent is on the wrong track: stop (bounded), then resume with new instructions.",
	];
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
	lines.push(...stallNextSteps(run));
	lines.push(`</subagent-stalled>`);
	return lines.join("\n");
}

function truncateInline(text: string, logFile: string, runId: string, max = INLINE_OUTPUT_MAX): string {
	if (text.length <= max) return text;
	const head = text.slice(0, max);
	const more = max < INLINE_OUTPUT_MAX ? `subagent_manage({ action: "status", id: "${runId}" }), ` : "";
	return `${head}\n\n[truncated ${text.length - max} chars; use ${more}subagent_manage({ action: "logs", id: "${runId}" }) or read ${logFile}]`;
}

function worktreeHasChanges(run: RunRecord): boolean {
	return Boolean(
		run.worktree &&
		!run.worktree.cleaned &&
		run.worktreeSummary &&
		!run.worktreeSummary.endsWith("\nno changes"),
	);
}

/** Several runs' results sharing one INLINE_OUTPUT_MAX output budget (floor MULTI_OUTPUT_MIN each). */
export function formatResults(runs: readonly RunRecord[]): string {
	const perRun = runs.length > 1 ? Math.max(MULTI_OUTPUT_MIN, Math.floor(INLINE_OUTPUT_MAX / runs.length)) : INLINE_OUTPUT_MAX;
	return runs.map((r) => formatCompactResult(r, perRun)).join("\n\n---\n\n");
}

/** A run's status, question, error, progress, and (truncated) output for the coordinator. */
export function formatCompactResult(run: RunRecord, maxOutput = INLINE_OUTPUT_MAX): string {
	const dur = ((run.endedAt ?? Date.now()) - run.startedAt) / 1000;
	const header = `[${run.id}] ${run.agent} (${run.status}, ${dur.toFixed(1)}s)`;
	const lines = [header];
	if (run.pendingQuestion) {
		lines.push(`Question (${run.pendingQuestion.reason}): ${run.pendingQuestion.question}`);
		lines.push(`Reply with: subagent_manage({ action: "reply", id: "${run.id}", message: "..." })`);
	}
	if (run.error) lines.push(`Error: ${run.error}`);
	// A still-running run has no verdict yet: reviewResult may already hold the provisional
	// "repair did not finish" text, which only becomes the outcome once the run ends.
	if (run.reviewResult && !isActive(run)) lines.push(`Review: ${truncateInline(run.reviewResult, run.logFile, run.id, REVIEW_MAX)}`);
	if (run.zombie) {
		lines.push(isUnwinding(run)
			? "zombie: abort requested but tool did not acknowledge; run marked stopped"
			: "zombie: hung tool has since exited; resume and cleanup are available");
	}
	if (run.stalledReport) lines.push(run.stalledReport);
	const stage = reviewStageOf(run);
	if (stage === "review" || stage === "recheck") {
		// The child is only waiting for the reviewer; its phase/idle would look like a hang.
		lines.push(`stage: ${formatReviewStage(run, stage)}`);
	} else if (run.status === "running" && run.progress) {
		const now = Date.now();
		const p = run.progress;
		const stagePrefix = stage === "repair" ? `stage=${formatReviewStage(run, stage)} ` : "";
		lines.push(`${stagePrefix}phase=${p.phase} idle=${formatDurationMs(now - p.lastProgressAt)} elapsed=${formatDurationMs(now - run.startedAt)}`);
		for (const t of p.inFlight.values()) {
			lines.push(`in-flight: ${t.name} ${t.argsFull.slice(0, 200)} (elapsed ${formatDurationMs(now - t.startedAt)}, idle ${formatDurationMs(now - t.lastUpdateAt)})`);
			if (t.outputTail) lines.push(`tail: ${t.outputTail.slice(-300).replace(/\s+/g, " ")}`);
		}
	} else if (stage === "repair") {
		lines.push(`stage: ${formatReviewStage(run, stage)}`);
	}
	if (run.output) lines.push(truncateInline(run.output, run.logFile, run.id, maxOutput));
	if (run.worktreeSummary) lines.push(`Worktree:\n${run.worktreeSummary}`);
	if (worktreeHasChanges(run)) lines.push(WORKTREE_CLEANUP_NOTE);
	return lines.join("\n");
}

/** One line per run for list/status. */
export function formatRunLine(r: RunRecord): string {
	const dur = ((r.endedAt ?? Date.now()) - r.startedAt) / 1000;
	let extra = "";
	if (r.status === "waiting_reply" && r.pendingQuestion) extra = ` — QUESTION: ${r.pendingQuestion.question.slice(0, 120)}`;
	else if (r.worktree && !r.worktree.cleaned) extra = ` — branch:${r.worktree.branch}`;
	if (r.status === "running") {
		const summary = formatProgressSummary(r);
		if (summary) extra += ` · ${summary}`;
		const stage = reviewStageOf(r);
		// During a review/recheck the child's tools are done; their tail would pose as activity.
		if (stage !== "review" && stage !== "recheck") {
			const firstTool = r.progress ? [...r.progress.inFlight.values()][0] : undefined;
			if (firstTool) extra += ` · ${firstTool.name} ${firstTool.argsFull.slice(0, 80)}`;
			const tail = firstTool?.outputTail;
			if (tail) extra += ` · tail:${tail.slice(-120).replace(/\s+/g, " ")}`;
		}
	}
	if (r.status === "failed" && r.error) extra += ` — ERROR: ${r.error.replace(/\s+/g, " ").slice(0, 160)}`;
	if (r.reviewResult && !isActive(r)) extra += ` · review: ${r.reviewResult.split("\n", 1)[0]}`;
	if (r.zombie) extra += isUnwinding(r) ? " · zombie" : " · zombie (tool exited)";
	return `- ${r.id} [${r.status}] ${r.agent} (${r.label}, ${dur.toFixed(1)}s)${extra}`;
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
