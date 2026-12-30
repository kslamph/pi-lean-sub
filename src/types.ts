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
	/** Default for the `review` parameter. */
	review?: boolean;
	source: AgentSource;
	filePath?: string;
	systemPrompt: string;
}

export interface AgentOverride {
	model?: string;
	thinking?: string;
	disabled?: boolean;
	review?: boolean;
}

export type RunStatus = "running" | "waiting_reply" | "completed" | "failed" | "stopped";

/** Automatic-review stage of an active run: first review, the repair round after findings, or the recheck. */
export type ReviewStage = "review" | "repair" | "recheck";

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

export type ProgressPhase = "llm" | "tool" | "retry_backoff" | "compaction" | "idle";

export interface InFlightTool {
	toolCallId: string;
	name: string;
	argsFull: string;
	argsExcerpt?: string;
	startedAt: number;
	lastUpdateAt: number;
	outputTail: string;
	parentToolCallId?: string;
}

export interface ToolHistoryEntry {
	name: string;
	argsExcerpt: string;
	durationMs: number;
	isError: boolean;
}

export interface RunProgress {
	phase: ProgressPhase;
	lastProgressAt: number;
	progressSeq: number;
	quietUntil?: number;
	inFlight: Map<string, InFlightTool>;
	history: ToolHistoryEntry[];
	lastAssistantExcerpt: string;
	lastRetry?: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string };
}

export interface WatchdogRunState {
	episode: number;
	reports: number;
	nextCheckAt: number;
	unknownCount: number;
}

export type SyncStallAction = "return" | "notify";

export interface WatchdogConfig {
	enabled: boolean;
	model?: string;
	thinking?: ThinkingLevel;
	toolIdleMs: number;
	llmIdleMs: number;
	checkTimeoutMs: number;
	maxReportsPerEpisode: number;
	syncStallAction: SyncStallAction;
	stopTimeoutMs: number;
	sweepIntervalMs: number;
	/** Set when settings.json exists but could not be read (all other fields are defaults). */
	settingsError?: string;
}

/** Generic progress event emitted by child-session factories (mirrors pi session events, tolerant shapes). */
export interface ProgressEvent {
	type: string;
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	partialResult?: unknown;
	result?: unknown;
	isError?: boolean;
	durationMs?: number;
	parentToolCallId?: string;
	attempt?: number;
	maxAttempts?: number;
	delayMs?: number;
	errorMessage?: string;
	success?: boolean;
	reason?: string;
	aborted?: boolean;
	willRetry?: boolean;
	assistantText?: string;
	text?: string;
	assistantMessageEvent?: { type?: string; delta?: string; text?: string; thinking?: string };
	message?: { role?: string; content?: unknown };
	[key: string]: unknown;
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
	progress?: RunProgress;
	generation?: number;
	parentBlocked?: boolean;
	zombie?: boolean;
	watchdog?: WatchdogRunState;
	stalledReport?: string;
	/** Set on a consultation or automatic review: id of the run it serves. */
	helperFor?: string;
	/** `consult` calls made by this run, resumes included. */
	consults?: number;
	/** Have `reviewer` check the changes before the run counts as finished. */
	review?: boolean;
	/** The child is idle while its change is being reviewed (first review or recheck). */
	reviewing?: boolean;
	/** Which automatic-review stage an active run is in; shown instead of the waiting child's idle time. */
	reviewStage?: ReviewStage;
	/** Id of the reviewer run of the current first review / recheck, once it has launched. */
	reviewRunId?: string;
	/** Outcome of the automatic review; the first line is a summary. */
	reviewResult?: string;
}

export interface SingleTaskInput {
	agent: string;
	task: string;
	model?: string;
	cwd?: string;
	worktree?: boolean;
	review?: boolean;
	label?: string;
}
