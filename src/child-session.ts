import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	SessionManager,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir, parseModelSpec } from "./agents.ts";
import { extractAssistantText, mapSessionEventToProgress } from "./progress.ts";
import type { AgentDef, ProgressEvent, RunRecord, RunSessionHandle, ThinkingLevel } from "./types.ts";

export const BUILTIN_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor", "consult"]);
/** Provided per run by the runner, never by pi. */
const CHILD_TOOLS = new Set(["contact_supervisor", "consult"]);

const PARALLEL_TOOLS_PROMPT =
	"You can call multiple tools in a single response, and they run concurrently. Use parallel calls wherever applicable: whenever calls don't depend on each other's results, send them together.";

const CHILD_SCOPE_PROMPT =
	"Change only what the task asks; report other problems instead of fixing them.\n" +
	"Unless the task explicitly orders it, never run git commit, merge, tag, push, reset, stash, clean, checkout or restore on the project, publish a release, or delete or discard anything you did not create. If you think one is needed, say so in your answer.";

/** Agent prompt as pi's custom prompt. Empty stays undefined so pi's default prompt applies (the notes below are appended, not substituted). */
export function childSystemPrompt(agentPrompt: string): string | undefined {
	return agentPrompt || undefined;
}

/** Harness notes appended to every child's system prompt, preserving any append prompt pi already discovered. */
export function childAppendSystemPrompt(base: string[] = []): string[] {
	return [...base, PARALLEL_TOOLS_PROMPT, CHILD_SCOPE_PROMPT];
}

export interface ChildSessionFactoryInput {
	run: RunRecord;
	agent: AgentDef;
	cwd: string;
	sessionFile: string;
	resume: boolean;
	parentCtx?: ExtensionContext;
	contactSupervisorTool: ToolDefinition;
	/** Only for agents that list `consult`, and only when a consultant model is configured. */
	consultTool?: ToolDefinition;
	onTextDelta: (text: string) => void;
	onProgress: (ev: ProgressEvent) => void;
}

export type ChildSessionFactory = (input: ChildSessionFactoryInput) => Promise<{
	handle: RunSessionHandle;
	getFinalText: () => string;
	/** Set when the last model call failed: pi's prompt() resolves normally in that case. */
	getFailure?: () => { error: string; partialText: string } | undefined;
}>;

function needsExtensionTools(tools: readonly string[] | undefined): boolean {
	if (!tools || tools.length === 0) return false;
	return tools.some((t) => !BUILTIN_TOOLS.has(t));
}

/** The run-specific tools of a child and its full tool list (undefined = pi's defaults). A helper (consultation or automatic review) gets no run-specific tools. */
export function childTools(input: Pick<ChildSessionFactoryInput, "run" | "agent" | "contactSupervisorTool" | "consultTool">): { custom: ToolDefinition[]; names: string[] | undefined } {
	const custom = input.run.helperFor ? [] : [input.contactSupervisorTool, ...(input.consultTool ? [input.consultTool] : [])];
	const names = input.agent.tools && [...input.agent.tools.filter((t) => !CHILD_TOOLS.has(t)), ...custom.map((t) => t.name)];
	return { custom, names };
}

interface ParentProvider { id: string; native: unknown; config: unknown }

function parentProviders(ctx: ExtensionContext | undefined): ParentProvider[] {
	const reg = ctx?.modelRegistry;
	if (!reg) return [];
	return reg.getRegisteredProviderIds().map((id) => ({ id, native: reg.getRegisteredNativeProvider(id), config: reg.getRegisteredProviderConfig(id) }));
}

function inheritParentProviders(
	targetRuntime: {
		getRegisteredProviderIds(): readonly string[];
		registerNativeProvider(provider: unknown): void;
		registerProvider(id: string, config: unknown): void;
	},
	providers: ParentProvider[],
): void {
	const existing = new Set(targetRuntime.getRegisteredProviderIds());
	for (const { id, native, config } of providers) {
		if (existing.has(id)) continue;
		if (native) targetRuntime.registerNativeProvider(native);
		else if (config) targetRuntime.registerProvider(id, config);
	}
}

/** Error of a finished assistant message whose model call failed, else undefined. */
export function assistantFailure(message: unknown): string | undefined {
	const m = message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
	if (m?.role !== "assistant" || (m.stopReason !== "error" && m.stopReason !== "aborted")) return undefined;
	return m.errorMessage || (m.stopReason === "aborted" ? "model call aborted" : "model call failed");
}

export async function defaultChildSessionFactory(input: ChildSessionFactoryInput): ReturnType<ChildSessionFactory> {
	const { run, agent, cwd, sessionFile, parentCtx, onTextDelta, onProgress } = input;
	const agentDir = getAgentDir();
	// Read everything from the parent before the first await: its ctx is unusable once pi reloads.
	const providers = parentProviders(parentCtx);
	let resolvedModel = parentCtx?.model;
	const loadExtensions = needsExtensionTools(agent.tools);

	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: {
			noExtensions: !loadExtensions,
			noSkills: !agent.inheritSkills,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: !agent.inheritProjectContext,
			systemPrompt: childSystemPrompt(agent.systemPrompt),
			appendSystemPromptOverride: childAppendSystemPrompt,
		},
	});

	inheritParentProviders(services.modelRuntime as unknown as Parameters<typeof inheritParentProviders>[0], providers);

	const parsedSpec = parseModelSpec(run.modelSpec ?? agent.model);
	const thinkingLevel: ThinkingLevel | undefined = run.thinking ?? parsedSpec.thinking ?? agent.thinking;

	if (parsedSpec.modelId) {
		const candidates = services.modelRuntime.getAllModels(parsedSpec.provider);
		const exact = candidates.find((m) => m.id === parsedSpec.modelId && "maxTokens" in m);
		if (!exact || !("maxTokens" in exact)) {
			throw new Error(`Unknown model "${run.modelSpec ?? agent.model}" for agent "${agent.name}".`);
		}
		resolvedModel = exact;
	}

	const sessionManager = SessionManager.open(sessionFile);
	const tools = childTools(input);

	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager,
		model: resolvedModel,
		thinkingLevel,
		tools: tools.names,
		excludeTools: ["subagent", "subagent_manage"],
		customTools: tools.custom,
	});

	let lastAssistantText = "";
	let lastFailure: string | undefined; // from the latest assistant message, so a successful retry clears it
	const unsubscribe = session.subscribe((event) => {
		try {
			if (event.type === "message_update") {
				const ae = event.assistantMessageEvent;
				if (ae.type === "text_delta") onTextDelta(ae.delta);
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				lastAssistantText = extractAssistantText([event.message]) || lastAssistantText;
				lastFailure = assistantFailure(event.message);
			}
			const mapped = mapSessionEventToProgress(event, lastAssistantText);
			if (mapped) onProgress(mapped);
		} catch {
			// Progress reporting must never break the child session
		}
	});

	const handle: RunSessionHandle = {
		prompt: (text) => session.prompt(text),
		steer: async (text) => {
			await session.steer(text);
		},
		abort: () => session.abort(),
		dispose: () => {
			unsubscribe();
			session.dispose();
		},
	};

	return {
		handle,
		getFinalText: () => lastAssistantText || extractAssistantText(session.messages),
		getFailure: () => (lastFailure === undefined ? undefined : { error: lastFailure, partialText: lastAssistantText }),
	};
}
