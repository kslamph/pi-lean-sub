import type { RunRecord, RunStatus } from "./types.ts";

/** The run has not reached a final status. */
export function isActive(run: { status: RunStatus }): boolean {
	return run.status === "running" || run.status === "waiting_reply";
}

/** Marked stopped, but its tool or session startup has not returned yet, so it may still have side effects. */
export function isUnwinding(run: Pick<RunRecord, "status" | "endedAt">): boolean {
	return run.status === "stopped" && run.endedAt === undefined;
}
