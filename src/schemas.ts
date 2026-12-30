import { Type } from "typebox";

const ParallelTaskSchema = Type.Object(
	{
		agent: Type.String(),
		task: Type.String(),
		model: Type.Optional(Type.String()),
		cwd: Type.Optional(Type.String()),
		worktree: Type.Optional(Type.Boolean()),
		review: Type.Optional(Type.Boolean()),
		label: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

export const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Required unless tasks or resume. Builtins: worker (edits), reviewer, oracle (second opinion), researcher (web); others: subagent_manage list." })),
	task: Type.Optional(Type.String({ description: "Task or resume message." })),
	tasks: Type.Optional(Type.Array(ParallelTaskSchema, { minItems: 1, description: "Parallel tasks." })),
	resume: Type.Optional(Type.String({ description: "Run ID to resume." })),
	model: Type.Optional(Type.String({ description: "provider/id[:thinking]. Omit unless the user names a model." })),
	cwd: Type.Optional(Type.String({ description: "Working dir." })),
	worktree: Type.Optional(Type.Boolean({ description: "Git worktree isolation." })),
	review: Type.Optional(Type.Boolean({ description: "Reviewer checks edits; one fix round." })),
	async: Type.Optional(Type.Boolean({ description: "Default true. false only if this turn cannot continue without the result." })),
	label: Type.Optional(Type.String({ description: "Short label." })),
});

export const SUBAGENT_DESCRIPTION = [
	"Run a subagent (single, parallel via tasks, or resume). Async runs wake you on completion.",
	"The child does not see this conversation: task must state the goal, files in scope, constraints and a pass/fail check.",
	"If 2+ children edit one repo, set worktree:true on each: separate file lists are not enough, since review and tests see the whole tree. A worktree starts from HEAD: commit what the child needs first and name files by repo-relative path.",
	"While a child is editing a directory, do not edit or commit there.",
	"Children do not commit, merge or push; do that yourself.",
].join("\n");
export const SUBAGENT_SNIPPET = "Delegate work to child agents (single, parallel, or resume).";

export const SubagentManageParams = Type.Object({
	action: Type.String({
		enum: ["list", "status", "steer", "reply", "stop", "logs", "cleanup"],
	}),
	id: Type.Optional(Type.String({ description: "Run ID/prefix (status/stop also take grp- id)." })),
	message: Type.Optional(Type.String({ description: "Steer/reply text." })),
	maxBytes: Type.Optional(Type.Integer({ minimum: 256, description: "Log tail bytes." })),
});

export const SUBAGENT_MANAGE_DESCRIPTION =
	"Control subagents: list, status, steer (running only), reply (to child question), stop (no id = all), logs, or cleanup worktree.";
export const SUBAGENT_MANAGE_SNIPPET = "List, inspect, steer, reply to, stop, or read logs of subagents.";
