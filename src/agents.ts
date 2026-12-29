import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BUILTIN_AGENTS } from "./builtins.ts";
import type { AgentDef, AgentOverride, AgentSource, ThinkingLevel, WatchdogConfig } from "./types.ts";

const VALID_THINKING = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function normalizeThinking(value: string | undefined): ThinkingLevel | undefined {
	if (!value) return undefined;
	const lower = value.trim().toLowerCase();
	return VALID_THINKING.has(lower as ThinkingLevel) ? (lower as ThinkingLevel) : undefined;
}

export function parseModelSpec(spec: string | undefined): { provider?: string; modelId?: string; thinking?: ThinkingLevel } {
	if (!spec || !spec.trim()) return {};
	let raw = spec.trim();
	let thinking: ThinkingLevel | undefined;
	const lastColon = raw.lastIndexOf(":");
	if (lastColon > 0) {
		const maybeThinking = normalizeThinking(raw.slice(lastColon + 1));
		if (maybeThinking) {
			thinking = maybeThinking;
			raw = raw.slice(0, lastColon);
		}
	}
	const slash = raw.indexOf("/");
	if (slash > 0) {
		return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1), thinking };
	}
	return { modelId: raw, thinking };
}

function parseList(raw: string | undefined): string[] | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	const items = inner
		.split(",")
		.map((s) => s.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
	return items.length > 0 ? items : undefined;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
	if (raw === undefined) return fallback;
	const v = raw.trim().toLowerCase();
	if (v === "true" || v === "yes") return true;
	if (v === "false" || v === "no") return false;
	return fallback;
}

export function parseAgentMarkdown(content: string, source: AgentSource, filePath: string): AgentDef | undefined {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	const fmRaw = match?.[1] ?? "";
	const body = (match?.[2] ?? content).trim();
	const fields: Record<string, string> = {};

	for (const line of fmRaw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const colon = trimmed.indexOf(":");
		if (colon <= 0) continue;
		const key = trimmed.slice(0, colon).trim();
		const val = trimmed.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
		fields[key] = val;
	}

	const fallbackName = path.basename(filePath, path.extname(filePath));
	const name = (fields.name || fallbackName).trim();
	if (!name) return undefined;

	return {
		name,
		description: fields.description || `Custom ${source} agent (${name})`,
		aliases: parseList(fields.aliases) ?? [],
		model: fields.model || undefined,
		thinking: normalizeThinking(fields.thinking),
		tools: parseList(fields.tools),
		inheritProjectContext: parseBool(fields.inheritProjectContext, true),
		inheritSkills: parseBool(fields.inheritSkills, false),
		disabled: parseBool(fields.disabled, false),
		review: parseBool(fields.review, false),
		source,
		filePath,
		systemPrompt: body,
	};
}

function loadDirAgents(dir: string, source: AgentSource): AgentDef[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: AgentDef[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const full = path.join(dir, entry.name);
		try {
			const parsed = parseAgentMarkdown(fs.readFileSync(full, "utf8"), source, full);
			if (parsed) out.push(parsed);
		} catch {
			// Skip unreadable agent file
		}
	}
	return out;
}

export function loadSettingsOverrides(agentDir = getAgentDir()): Record<string, AgentOverride> {
	const settingsPath = path.join(agentDir, "settings.json");
	try {
		const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
			subagents?: { agentOverrides?: Record<string, AgentOverride> };
		};
		const overrides = raw?.subagents?.agentOverrides;
		return overrides && typeof overrides === "object" ? overrides : {};
	} catch {
		return {};
	}
}

/** Parsed settings.json; {} when missing or empty. Throws when it exists but is not a readable JSON object. */
function readSettingsFile(settingsPath: string): Record<string, unknown> {
	let text: string;
	try {
		text = fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`cannot read ${settingsPath} (${err instanceof Error ? err.message : String(err)})`);
	}
	if (!text.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		throw new Error(`${settingsPath} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${settingsPath} is not a JSON object`);
	return parsed as Record<string, unknown>;
}

/** Bounded-stop wait range (ms) for `subagents.watchdog.stopTimeoutMs`. */
const STOP_TIMEOUT_MIN_MS = 1000;
const STOP_TIMEOUT_MAX_MS = 60000;

function clampNum(value: unknown, fallback: number, min: number, max: number): number {
	const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
	return Math.min(max, Math.max(min, n));
}

/** Read + validate `subagents.watchdog` from global settings.json. No model => disabled. */
export function loadWatchdogConfig(agentDir = getAgentDir()): WatchdogConfig {
	let rawWatchdog: Record<string, unknown> = {};
	let settingsError: string | undefined;
	try {
		const raw = readSettingsFile(path.join(agentDir, "settings.json")) as { subagents?: { watchdog?: unknown } };
		if (raw?.subagents?.watchdog && typeof raw.subagents.watchdog === "object" && !Array.isArray(raw.subagents.watchdog)) {
			rawWatchdog = raw.subagents.watchdog as Record<string, unknown>;
		}
	} catch (err) {
		settingsError = (err as Error).message; // disabled, and the status line says why
	}
	const modelRaw = typeof rawWatchdog.model === "string" && rawWatchdog.model.trim() ? rawWatchdog.model.trim() : undefined;
	const thinking = normalizeThinking(typeof rawWatchdog.thinking === "string" ? rawWatchdog.thinking : undefined) ?? parseModelSpec(modelRaw).thinking;
	const enabled = modelRaw !== undefined && rawWatchdog.enabled !== false;
	return {
		...(settingsError ? { settingsError } : {}),
		enabled,
		model: modelRaw,
		thinking,
		toolIdleMs: Math.round(clampNum(rawWatchdog.toolIdleMs, 300000, 60000, 7_200_000)),
		llmIdleMs: Math.round(clampNum(rawWatchdog.llmIdleMs, 600000, 60000, 7_200_000)),
		checkTimeoutMs: Math.round(clampNum(rawWatchdog.checkTimeoutMs, 60000, 5000, 180000)),
		maxReportsPerEpisode: Math.round(clampNum(rawWatchdog.maxReportsPerEpisode, 3, 1, 10)),
		syncStallAction: rawWatchdog.syncStallAction === "notify" ? "notify" : "return",
		stopTimeoutMs: Math.round(clampNum(rawWatchdog.stopTimeoutMs, 10000, STOP_TIMEOUT_MIN_MS, STOP_TIMEOUT_MAX_MS)),
		sweepIntervalMs: Math.round(clampNum(rawWatchdog.sweepIntervalMs, 20000, 5000, 120000)),
	};
}

/** Read settings.json before a rewrite; refuses (throws) when it is unreadable so the save cannot wipe it. */
function readSettingsForUpdate(settingsPath: string): Record<string, unknown> {
	try {
		return readSettingsFile(settingsPath);
	} catch (err) {
		throw new Error(`Settings not saved: ${(err as Error).message}. Fix the file and retry.`);
	}
}

export function saveAgentOverride(
	agentName: string,
	patch: AgentOverride | null,
	agentDir = getAgentDir(),
): void {
	const settingsPath = path.join(agentDir, "settings.json");
	fs.mkdirSync(agentDir, { recursive: true });
	const root = readSettingsForUpdate(settingsPath);
	const subagents =
		root.subagents && typeof root.subagents === "object" && !Array.isArray(root.subagents)
			? { ...(root.subagents as Record<string, unknown>) }
			: {};
	const overrides =
		subagents.agentOverrides && typeof subagents.agentOverrides === "object" && !Array.isArray(subagents.agentOverrides)
			? { ...(subagents.agentOverrides as Record<string, AgentOverride>) }
			: {};

	if (patch === null) {
		delete overrides[agentName];
	} else {
		const merged: AgentOverride = { ...(overrides[agentName] ?? {}), ...patch };
		if (merged.model === undefined) delete merged.model;
		if (merged.thinking === undefined) delete merged.thinking;
		if (merged.disabled === undefined) delete merged.disabled;
		if (merged.review === undefined) delete merged.review;
		if (Object.keys(merged).length === 0) delete overrides[agentName];
		else overrides[agentName] = merged;
	}

	subagents.agentOverrides = overrides;
	root.subagents = subagents;

	const tmpPath = `${settingsPath}.${process.pid}.tmp`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
	fs.renameSync(tmpPath, settingsPath);
}

/** Merge a patch into `subagents.watchdog` in settings.json (undefined deletes a key), preserving all other settings. Returns the normalized/clamped config. */
export function saveWatchdogConfig(patch: Partial<WatchdogConfig>, agentDir = getAgentDir()): WatchdogConfig {
	const settingsPath = path.join(agentDir, "settings.json");
	fs.mkdirSync(agentDir, { recursive: true });
	const root = readSettingsForUpdate(settingsPath);
	const subagents =
		root.subagents && typeof root.subagents === "object" && !Array.isArray(root.subagents)
			? { ...(root.subagents as Record<string, unknown>) }
			: {};
	const watchdog =
		subagents.watchdog && typeof subagents.watchdog === "object" && !Array.isArray(subagents.watchdog)
			? { ...(subagents.watchdog as Record<string, unknown>) }
			: {};

	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) delete watchdog[key];
		else watchdog[key] = value;
	}

	subagents.watchdog = watchdog;
	root.subagents = subagents;

	const tmpPath = `${settingsPath}.${process.pid}.tmp`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
	fs.renameSync(tmpPath, settingsPath);
	return loadWatchdogConfig(agentDir);
}

export function discoverAgents(options: { cwd: string; agentDir?: string; includeDisabled?: boolean }): AgentDef[] {
	const agentDir = options.agentDir ?? getAgentDir();
	const byName = new Map<string, AgentDef>();

	for (const a of BUILTIN_AGENTS) {
		byName.set(a.name, { ...a, aliases: [...a.aliases], tools: a.tools ? [...a.tools] : undefined });
	}

	const userDirs = [path.join(agentDir, "agents")];
	for (const d of userDirs) {
		for (const a of loadDirAgents(d, "user")) {
			byName.set(a.name, a);
		}
	}

	const projectDir = path.join(options.cwd, ".pi", "agents");
	for (const a of loadDirAgents(projectDir, "project")) {
		byName.set(a.name, a);
	}

	const overrides = loadSettingsOverrides(agentDir);
	for (const [name, ov] of Object.entries(overrides)) {
		const existing = byName.get(name);
		if (!existing || !ov || typeof ov !== "object") continue;
		if (typeof ov.model === "string" && ov.model.trim()) existing.model = ov.model.trim();
		const thinking = normalizeThinking(ov.thinking);
		if (thinking) existing.thinking = thinking;
		if (typeof ov.disabled === "boolean") existing.disabled = ov.disabled;
		if (typeof ov.review === "boolean") existing.review = ov.review;
	}

	const all = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
	return options.includeDisabled ? all : all.filter((a) => !a.disabled);
}

export function resolveAgent(name: string, agents: readonly AgentDef[]): AgentDef | undefined {
	const target = name.trim().toLowerCase();
	if (!target) return undefined;
	return agents.find((a) => a.name.toLowerCase() === target || a.aliases.some((al) => al.toLowerCase() === target));
}
