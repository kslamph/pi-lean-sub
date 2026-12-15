export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type AgentSource = "builtin" | "user" | "project";

export interface AgentDef {
	name: string;
	description: string;
	aliases: string[];
	model?: string;
	thinking?: ThinkingLevel;
	tools?: string[];
	inheritProjectContext: boolean;
	inheritSkills: boolean;
	disabled: boolean;
	source: AgentSource;
	filePath?: string;
	systemPrompt: string;
}

export interface AgentOverride {
	model?: string;
	thinking?: string;
	disabled?: boolean;
}

export type RunStatus = "running" | "waiting_reply" | "completed" | "failed" | "stopped";

export interface WorktreeInfo {
	repoRoot: string;
	path: string;
	branch: string;
	baseRef: string;
	cleaned: boolean;
}

export interface PendingQuestion {
	reason: string;
	question: string;
	askedAt: number;
	resolve: (answer: string) => void;
	reject: (err: Error) => void;
}

export interface RunSessionHandle {
	prompt: (text: string) => Promise<void>;
	steer: (text: string) => Promise<void>;
	abort: () => Promise<void>;
	dispose: () => void;
}

export interface RunRecord {
	id: string;
	agent: string;
	label: string;
	task: string;
	cwd: string;
	modelSpec?: string;
	thinking?: ThinkingLevel;
	status: RunStatus;
	async: boolean;
	startedAt: number;
	endedAt?: number;
	sessionFile?: string;
	logFile: string;
	output: string;
	error?: string;
	worktree?: WorktreeInfo;
	worktreeSummary?: string;
	pendingQuestion?: PendingQuestion;
	session?: RunSessionHandle;
	donePromise?: Promise<RunRecord>;
	groupId?: string;
	currentTool?: string;
	lastActivity?: string;
	toolCalls: number;
}

export interface SingleTaskInput {
	agent: string;
	task: string;
	model?: string;
	cwd?: string;
	worktree?: boolean;
	label?: string;
}
