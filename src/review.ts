export type ReviewVerdict = "PASS" | "FIX";

const VERDICT_RULE = "End with a line that is exactly `VERDICT: FIX` if any P0 or P1 finding stands, otherwise `VERDICT: PASS`.";

function changeSection(changes: string | undefined, diffFile: string): string {
	return changes === undefined
		? "No diff is available (not a git checkout, or git failed). Use the report to find the changed files."
		: `Diff of this change: ${diffFile}\nChanged files:\n${changes.slice(0, 4000)}`;
}

export function reviewTask(input: { task: string; report: string; changes: string | undefined; diffFile: string }): string {
	return [
		"Review a change another agent just made in this working directory. Judge it against the task; the agent's report is a claim to check. Review only this change, and do not edit it.",
		`<task>\n${input.task}\n</task>`,
		`<report>\n${input.report}\n</report>`,
		changeSection(input.changes, input.diffFile),
		VERDICT_RULE,
	].join("\n\n");
}

export function recheckTask(input: { task: string; findings: string; answer: string; changes: string | undefined; diffFile: string }): string {
	return [
		"Recheck a change after its one repair round. Rerun the reproduction of each P0/P1 finding below and say whether it is fixed, still open, or was wrong. Report a new problem only if the repair caused it. Do not edit files.",
		`<task>\n${input.task}\n</task>`,
		`<findings>\n${input.findings}\n</findings>`,
		`<repair-report>\n${input.answer}\n</repair-report>`,
		changeSection(input.changes, input.diffFile),
		VERDICT_RULE,
	].join("\n\n");
}

export function repairPrompt(findings: string): string {
	return [
		"An independent reviewer checked your change. Verify each P0/P1 finding against the task and the code. Fix the real ones with the smallest change and rerun the relevant checks. If a finding is wrong, leave the code alone and give the evidence. This is the only repair round.",
		`<findings>\n${findings}\n</findings>`,
		"Return, per finding: fixed or rejected, why, and the check you ran.",
	].join("\n\n");
}

/** The last verdict line, or undefined if the reviewer gave none. */
export function parseVerdict(text: string): ReviewVerdict | undefined {
	const last = [...text.matchAll(/^\W*VERDICT:\W*(PASS|FIX)\b/gim)].at(-1);
	return last?.[1]!.toUpperCase() as ReviewVerdict | undefined;
}
