import type { Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { discoverAgents, getAgentDir, loadWatchdogConfig, parseModelSpec, saveAgentOverride, saveWatchdogConfig } from "./agents.ts";
import { formatReviewStage, reviewStageOf } from "./format.ts";
import { readLogTail } from "./run-log.ts";
import { isActive } from "./run-state.ts";
import type { AgentDef, RunRecord, ThinkingLevel, WatchdogConfig } from "./types.ts";

const DETAIL_TAIL_BYTES = 48 * 1024;
const LIST_ROWS = 12;
const DETAIL_ROWS = 16;
const REFRESH_MS = 1000;
const BORDER_COLOR = "\x1b[38;2;122;162;247m";
const RESET = "\x1b[0m";

const THINKING_CHOICES: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function padRight(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function border(text: string): string {
	return `${BORDER_COLOR}${text}${RESET}`;
}

function formatDuration(run: RunRecord): string {
	const secs = Math.max(0, ((run.endedAt ?? Date.now()) - run.startedAt) / 1000);
	if (secs < 60) return `${secs.toFixed(0)}s`;
	const m = Math.floor(secs / 60);
	const s = Math.floor(secs % 60);
	return `${m}m${s.toString().padStart(2, "0")}s`;
}

function statusIcon(status: RunRecord["status"]): string {
	switch (status) {
		case "running":
			return "●";
		case "waiting_reply":
			return "?";
		case "completed":
			return "✓";
		case "failed":
			return "✗";
		case "stopped":
			return "■";
	}
}

function statusBadge(theme: Theme, status: RunRecord["status"]): string {
	switch (status) {
		case "running":
			return theme.fg("accent", "● running");
		case "waiting_reply":
			return theme.fg("warning", "? waiting");
		case "completed":
			return theme.fg("success", "✓ done   ");
		case "failed":
			return theme.fg("error", "✗ failed ");
		case "stopped":
			return theme.fg("warning", "■ stopped");
	}
}

function runActivityText(run: RunRecord): string {
	if (run.status === "waiting_reply" && run.pendingQuestion) {
		return `QUESTION: ${run.pendingQuestion.question.replace(/\s+/g, " ").slice(0, 70)}`;
	}
	const stage = reviewStageOf(run);
	// During a review/recheck the child is only waiting; name the stage instead of its stale tool.
	if (stage === "review" || stage === "recheck") return `⚙ ${formatReviewStage(run, stage)}`;
	if (run.currentTool) return `⚙ ${run.currentTool}`;
	if (stage === "repair") return `⚙ ${formatReviewStage(run, stage)}`;
	if (run.lastActivity) return `last: ${run.lastActivity}`;
	if (run.error) return `err: ${run.error.slice(0, 70)}`;
	if (run.worktree && !run.worktree.cleaned) return `wt:${run.worktree.branch}`;
	return run.label;
}

interface TreeGroup {
	key: string;
	groupId?: string;
	runs: RunRecord[];
}

function groupRuns(runs: readonly RunRecord[]): TreeGroup[] {
	const groups = new Map<string, TreeGroup>();
	const order: string[] = [];
	const sorted = [...runs].sort((a, b) => {
		const aActive = isActive(a) ? 0 : 1;
		const bActive = isActive(b) ? 0 : 1;
		if (aActive !== bActive) return aActive - bActive;
		return b.startedAt - a.startedAt;
	});

	for (const r of sorted) {
		const key = r.groupId ?? `single:${r.id}`;
		let g = groups.get(key);
		if (!g) {
			g = { key, groupId: r.groupId, runs: [] };
			groups.set(key, g);
			order.push(key);
		}
		g.runs.push(r);
	}
	return order.map((k) => groups.get(k)!);
}

/** Compact live progress tree shown via ctx.ui.setWidget while subagents are active. */
export function renderProgressTreeLines(runs: readonly RunRecord[], collapsed: boolean): string[] | undefined {
	const active = runs.filter(isActive);
	if (active.length === 0) return undefined;

	const running = active.filter((r) => r.status === "running").length;
	const waiting = active.filter((r) => r.status === "waiting_reply").length;
	const summaryParts: string[] = [];
	if (running > 0) summaryParts.push(`${running} running`);
	if (waiting > 0) summaryParts.push(`${waiting} needs reply`);

	const header = `${collapsed ? "▸" : "▾"} subagents (${summaryParts.join(" · ")})  [Alt+S inspect · Alt+T ${collapsed ? "expand" : "fold"}]`;
	if (collapsed) return [header];

	const lines = [header];
	const groups = groupRuns(active);
	groups.forEach((g, groupIdx) => {
		if (g.groupId && g.runs.length > 1) {
			lines.push(`  ▾ ${g.groupId} (${g.runs.length} parallel)`);
			g.runs.forEach((r, idx) => {
				const branch = idx === g.runs.length - 1 ? "└─" : "├─";
				const tools = r.toolCalls > 0 ? ` · ${r.toolCalls} tools` : "";
				lines.push(`    ${branch} ${statusIcon(r.status)} ${r.agent} [${r.id}] ${formatDuration(r)}${tools} — ${runActivityText(r)}`);
			});
		} else {
			g.runs.forEach((r, runIdx) => {
				const isLast = groupIdx === groups.length - 1 && runIdx === g.runs.length - 1;
				const branch = isLast ? "└─" : "├─";
				const tools = r.toolCalls > 0 ? ` · ${r.toolCalls} tools` : "";
				lines.push(`  ${branch} ${statusIcon(r.status)} ${r.agent} [${r.id}] ${formatDuration(r)}${tools} — ${runActivityText(r)}`);
			});
		}
	});
	return lines;
}

export interface SubagentDockOptions {
	getRuns: () => RunRecord[];
	stopRun: (id: string) => Promise<void>;
	openModels: () => Promise<void>;
}

type TreeRow =
	| { kind: "group"; groupId: string; runs: RunRecord[]; collapsed: boolean }
	| { kind: "run"; run: RunRecord; indent: boolean; isLast: boolean };

export class SubagentDock implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly done: (result: "close" | "models") => void;
	private readonly opts: SubagentDockOptions;

	private view: "tree" | "detail" = "tree";
	private selectedIdx = 0;
	private detailRunId: string | undefined;
	private collapsedGroups = new Set<string>();
	private scrollOffset = 0;
	private followTail = true;
	private statusMessage = "";
	private timer: NodeJS.Timeout | undefined;

	constructor(tui: TUI, theme: Theme, done: (result: "close" | "models") => void, opts: SubagentDockOptions) {
		this.tui = tui;
		this.theme = theme;
		this.done = done;
		this.opts = opts;

		this.timer = setInterval(() => {
			this.tui.requestRender();
		}, REFRESH_MS);
		this.timer.unref();
	}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	invalidate(): void {
		// Stateless per render
	}

	private buildRows(): TreeRow[] {
		const groups = groupRuns(this.opts.getRuns());
		const rows: TreeRow[] = [];
		for (const g of groups) {
			if (g.groupId && g.runs.length > 1) {
				const collapsed = this.collapsedGroups.has(g.groupId);
				rows.push({ kind: "group", groupId: g.groupId, runs: g.runs, collapsed });
				if (!collapsed) {
					g.runs.forEach((run, i) => {
						rows.push({ kind: "run", run, indent: true, isLast: i === g.runs.length - 1 });
					});
				}
			} else {
				for (const run of g.runs) {
					rows.push({ kind: "run", run, indent: false, isLast: false });
				}
			}
		}
		return rows;
	}

	handleInput(data: string): void {
		if (data === "q" || data === "Q") {
			this.dispose();
			this.done("close");
			return;
		}

		if (this.view === "detail") {
			if (matchesKey(data, "escape") || matchesKey(data, "left") || matchesKey(data, "backspace")) {
				this.view = "tree";
				this.statusMessage = "";
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "up") || data === "k") {
				this.followTail = false;
				this.scrollOffset = Math.max(0, this.scrollOffset - 1);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "down") || data === "j") {
				this.scrollOffset += 1;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.followTail = false;
				this.scrollOffset = Math.max(0, this.scrollOffset - DETAIL_ROWS);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.scrollOffset += DETAIL_ROWS;
				this.tui.requestRender();
				return;
			}
			if (data === "G" || data === "g") {
				this.followTail = true;
				this.tui.requestRender();
				return;
			}
			if ((data === "x" || data === "X") && this.detailRunId) {
				const id = this.detailRunId;
				void this.opts.stopRun(id).then(() => {
					this.statusMessage = `Stopped ${id}`;
					this.tui.requestRender();
				});
				return;
			}
			return;
		}

		// Tree view
		const rows = this.buildRows();
		if (matchesKey(data, "escape")) {
			this.dispose();
			this.done("close");
			return;
		}
		if (data === "m" || data === "M") {
			this.dispose();
			this.done("models");
			return;
		}
		if (rows.length === 0) return;
		this.selectedIdx = Math.max(0, Math.min(this.selectedIdx, rows.length - 1));
		const sel = rows[this.selectedIdx]!;

		if (matchesKey(data, "up") || data === "k") {
			this.selectedIdx = Math.max(0, this.selectedIdx - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.selectedIdx = Math.min(rows.length - 1, this.selectedIdx + 1);
			this.tui.requestRender();
			return;
		}
		if (data === " " && sel.kind === "group") {
			if (this.collapsedGroups.has(sel.groupId)) this.collapsedGroups.delete(sel.groupId);
			else this.collapsedGroups.add(sel.groupId);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "right")) {
			if (sel.kind === "group") {
				if (this.collapsedGroups.has(sel.groupId)) this.collapsedGroups.delete(sel.groupId);
				else this.collapsedGroups.add(sel.groupId);
			} else {
				this.detailRunId = sel.run.id;
				this.view = "detail";
				this.followTail = true;
				this.scrollOffset = 0;
				this.statusMessage = "";
			}
			this.tui.requestRender();
			return;
		}
		if ((data === "x" || data === "X") && sel.kind === "run") {
			const id = sel.run.id;
			void this.opts.stopRun(id).then(() => {
				this.statusMessage = `Stopped ${id}`;
				this.tui.requestRender();
			});
		}
	}

	render(width: number): string[] {
		const innerW = Math.max(20, width - 4);
		const top = border(`╭${"─".repeat(width - 2)}╮`);
		const bot = border(`╰${"─".repeat(width - 2)}╯`);
		const boxLine = (text: string) => `${border("│")} ${padRight(truncateToWidth(text, innerW), innerW)} ${border("│")}`;

		if (this.view === "detail") {
			const run = this.opts.getRuns().find((r) => r.id === this.detailRunId);
			if (!run) {
				this.view = "tree";
				return this.render(width);
			}
			const title = `${this.theme.fg("accent", run.agent)} [${run.id}] ${statusBadge(this.theme, run.status)} · ${formatDuration(run)} · ${run.toolCalls} tools${run.modelSpec ? ` · ${run.modelSpec}` : ""}`;
			const rawLog = readLogTail(run.logFile, DETAIL_TAIL_BYTES).replace(/\r/g, "");
			const logLines = rawLog.split("\n");
			const maxOffset = Math.max(0, logLines.length - DETAIL_ROWS);
			if (this.followTail) this.scrollOffset = maxOffset;
			else this.scrollOffset = Math.min(this.scrollOffset, maxOffset);

			const slice = logLines.slice(this.scrollOffset, this.scrollOffset + DETAIL_ROWS);
			while (slice.length < DETAIL_ROWS) slice.push("");

			const footer = this.theme.fg(
				"dim",
				`${this.statusMessage ? `${this.statusMessage} · ` : ""}Esc/← back · ↑↓/PgUp/PgDn scroll · G ${this.followTail ? "tailing" : "resume tail"} · x stop · q close`,
			);
			return [top, boxLine(title), boxLine(this.theme.fg("dim", "─".repeat(innerW))), ...slice.map((l) => boxLine(l)), boxLine(footer), bot];
		}

		// Tree view
		const rows = this.buildRows();
		this.selectedIdx = rows.length > 0 ? Math.max(0, Math.min(this.selectedIdx, rows.length - 1)) : 0;
		const title = `${this.theme.fg("accent", "Subagents")} (${this.opts.getRuns().length} runs)  ${this.theme.fg("dim", "Enter detail · Space fold · x stop · m models · Esc close")}`;

		const body: string[] = [];
		if (rows.length === 0) {
			body.push(this.theme.fg("dim", "No subagent runs in this session yet. Press m to configure agent models."));
		} else {
			const start = Math.max(0, Math.min(this.selectedIdx - Math.floor(LIST_ROWS / 2), Math.max(0, rows.length - LIST_ROWS)));
			const visible = rows.slice(start, start + LIST_ROWS);
			visible.forEach((row, i) => {
				const absIdx = start + i;
				const cursor = absIdx === this.selectedIdx ? this.theme.fg("accent", "▸ ") : "  ";
				if (row.kind === "group") {
					const activeInGroup = row.runs.filter(isActive).length;
					const arrow = row.collapsed ? "▸" : "▾";
					const gText = `${cursor}${arrow} ${this.theme.fg("accent", row.groupId)} (${row.runs.length} parallel${activeInGroup > 0 ? `, ${activeInGroup} active` : ""})`;
					body.push(gText);
				} else {
					const r = row.run;
					const prefix = row.indent ? (row.isLast ? "  └─ " : "  ├─ ") : "";
					const tools = r.toolCalls > 0 ? ` ${r.toolCalls}t` : "";
					const line = `${cursor}${prefix}${statusBadge(this.theme, r.status)} ${this.theme.fg("accent", r.agent)} [${r.id}] ${formatDuration(r)}${tools}  ${this.theme.fg("dim", runActivityText(r))}`;
					body.push(line);
				}
			});
		}
		while (body.length < Math.min(LIST_ROWS, Math.max(4, rows.length))) body.push("");

		const footer = this.statusMessage ? this.theme.fg("warning", this.statusMessage) : this.theme.fg("dim", "Tip: /subagents-models opens model config directly");
		return [top, boxLine(title), boxLine(this.theme.fg("dim", "─".repeat(innerW))), ...body.map((l) => boxLine(l)), boxLine(footer), bot];
	}
}

export function filterPickerItems(items: readonly string[], query: string): string[] {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return [...items];
	return items.filter((item) => {
		const lower = item.toLowerCase();
		return tokens.every((tok) => lower.includes(tok));
	});
}

export function resolveCandidateModels(ctx: Pick<ExtensionContext, "modelRegistry" | "scopedModels">): string[] {
	const scoped = (ctx.scopedModels ?? [])
		.map((s) => s.model)
		.filter((m) => m && "maxTokens" in m);
	const available =
		scoped.length > 0
			? scoped
			: (ctx.modelRegistry.getAvailable?.() ?? []).filter((m) => "maxTokens" in m);
	const source = available.length > 0 ? available : ctx.modelRegistry.getAll().filter((m) => "maxTokens" in m);
	return [...new Set(source.map((m) => `${m.provider}/${m.id}`))].sort();
}

/** Thinking levels a model accepts; delegates to pi's own model capability logic. */
export function supportedThinkingLevels(model: Model<any> | undefined): ThinkingLevel[] {
	if (!model) return [...THINKING_CHOICES];
	return getSupportedThinkingLevels(model);
}

/** Effective model for an agent: its configured model spec, else the parent session model. */
export function resolveAgentModel(
	ctx: Pick<ExtensionContext, "modelRegistry" | "model">,
	modelSpec: string | undefined,
): Model<any> | undefined {
	const parsed = parseModelSpec(modelSpec);
	if (!parsed.modelId) return ctx.model;
	if (parsed.provider) {
		const exact = ctx.modelRegistry.find(parsed.provider, parsed.modelId);
		if (exact) return exact;
		return ctx.modelRegistry
			.getAll()
			.find((m) => m.provider === parsed.provider && m.id === parsed.modelId && "maxTokens" in m);
	}
	return ctx.modelRegistry.getAll().find((m) => m.id === parsed.modelId && "maxTokens" in m);
}

class SearchablePicker implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly title: string;
	private readonly items: readonly string[];
	private readonly done: (value: string | undefined) => void;
	private query = "";
	private selectedIdx = 0;

	constructor(
		tui: TUI,
		theme: Theme,
		title: string,
		items: readonly string[],
		done: (value: string | undefined) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.title = title;
		this.items = items;
		this.done = done;
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.done(undefined);
			return;
		}
		const filtered = filterPickerItems(this.items, this.query);
		if (matchesKey(data, "enter")) {
			this.done(filtered[this.selectedIdx]);
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			if (filtered.length > 0) this.selectedIdx = (this.selectedIdx - 1 + filtered.length) % filtered.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (filtered.length > 0) this.selectedIdx = (this.selectedIdx + 1) % filtered.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.query = this.query.slice(0, -1);
			this.selectedIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.query = "";
			this.selectedIdx = 0;
			this.tui.requestRender();
			return;
		}
		// Printable ASCII/UTF-8 text input
		if (data.length > 0 && !data.startsWith("\x1b") && data.charCodeAt(0) >= 32) {
			this.query += data.replace(/[\r\n]/g, "");
			this.selectedIdx = 0;
			this.tui.requestRender();
		}
	}

	render(width: number): string[] {
		const innerW = Math.max(20, width - 4);
		const top = border(`╭${"─".repeat(width - 2)}╮`);
		const bot = border(`╰${"─".repeat(width - 2)}╯`);
		const boxLine = (text: string) => `${border("│")} ${padRight(truncateToWidth(text, innerW), innerW)} ${border("│")}`;

		const filtered = filterPickerItems(this.items, this.query);
		this.selectedIdx = filtered.length > 0 ? Math.max(0, Math.min(this.selectedIdx, filtered.length - 1)) : 0;

		const header = `${this.theme.fg("accent", this.title)}  ${this.theme.fg("dim", `(${filtered.length}/${this.items.length})`)}`;
		const searchLine = `${this.theme.fg("dim", "Search: ")}${this.query}${this.theme.fg("accent", "▏")}`;

		const maxRows = 12;
		const start = Math.max(0, Math.min(this.selectedIdx - Math.floor(maxRows / 2), Math.max(0, filtered.length - maxRows)));
		const visible = filtered.slice(start, start + maxRows);

		const body =
			visible.length === 0
				? [this.theme.fg("dim", "No matching models.")]
				: visible.map((item, i) => {
						const absIdx = start + i;
						const prefix = absIdx === this.selectedIdx ? this.theme.fg("accent", "▸ ") : "  ";
						return `${prefix}${absIdx === this.selectedIdx ? this.theme.fg("accent", item) : item}`;
					});

		const footer = this.theme.fg("dim", "Type to filter · ↑↓ move · Enter select · Ctrl+U clear · Esc cancel");
		return [top, boxLine(header), boxLine(searchLine), boxLine(this.theme.fg("dim", "─".repeat(innerW))), ...body.map(boxLine), boxLine(footer), bot];
	}
}

/** Run a settings save; on failure show the error and return false. */
function trySave(ctx: ExtensionContext, save: () => void): boolean {
	try {
		save();
		return true;
	} catch (err) {
		ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
		return false;
	}
}

/** Automatic review only makes sense for agents that can edit files. */
function canEdit(agent: AgentDef): boolean {
	return !agent.tools || agent.tools.some((t) => t === "edit" || t === "write");
}

/** Interactive TUI to configure per-agent model, thinking level, automatic review, and enabled state in settings.json. */
export async function openModelConfigTui(ctx: ExtensionContext, agentDir = getAgentDir()): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("Model configuration TUI requires interactive UI.", "warning");
		return;
	}

	while (true) {
		const agents = discoverAgents({ cwd: ctx.cwd || process.cwd(), agentDir, includeDisabled: true });
		const agentLabels = agents.map((a) => {
			const state = a.disabled ? "[disabled]" : "[enabled] ";
			const model = a.model ?? "(inherit parent)";
			const thinking = a.thinking ?? "default";
			const review = canEdit(a) ? `, review: ${a.review ? "on" : "off"}` : "";
			return `${state} ${a.name}  —  ${model}  (thinking: ${thinking}${review})`;
		});
		const picked = await ctx.ui.select("Configure Subagent Models (Esc to finish)", [...agentLabels, "Done"]);
		if (!picked || picked === "Done") return;

		const idx = agentLabels.indexOf(picked);
		const agent = idx >= 0 ? agents[idx] : undefined;
		if (!agent) return;

		const action = await ctx.ui.select(`Configure "${agent.name}"`, [
			`Set model (current: ${agent.model ?? "inherit"})`,
			`Set thinking (current: ${agent.thinking ?? "default"})`,
			...(canEdit(agent) ? [`Turn automatic review ${agent.review ? "off" : "on"} (reviewer checks edits, one repair round)`] : []),
			agent.disabled ? "Enable agent" : "Disable agent",
			"Reset overrides to default",
			"Back",
		]);
		if (!action || action === "Back") continue;

		if (action.startsWith("Set model")) {
			const models = resolveCandidateModels(ctx);
			const items = ["(inherit parent model)", ...models];
			const choice = await ctx.ui.custom<string | undefined>(
				(tui, theme, _kb, done) => new SearchablePicker(tui, theme, `Select model for "${agent.name}"`, items, done),
				{
					overlay: true,
					overlayOptions: {
						anchor: "bottom-center",
						width: "80%",
						minWidth: 56,
						maxHeight: "65%",
						margin: { bottom: 1, left: 1, right: 1 },
					},
				},
			);
			if (!choice) continue;
			if (!trySave(ctx, () => saveAgentOverride(agent.name, { model: choice === "(inherit parent model)" ? undefined : choice }, agentDir))) continue;
			ctx.ui.notify(`Updated ${agent.name} model → ${choice}`, "info");
		} else if (action.startsWith("Set thinking")) {
			const model = resolveAgentModel(ctx, agent.model);
			const levels = supportedThinkingLevels(model);
			const modelLabel = model ? `${model.provider}/${model.id}` : (agent.model ?? "parent model");
			const choice = await ctx.ui.select(`Select thinking level for "${agent.name}" (${modelLabel})`, [
				"(default)",
				...levels,
			]);
			if (!choice) continue;
			if (!trySave(ctx, () => saveAgentOverride(agent.name, { thinking: choice === "(default)" ? undefined : choice }, agentDir))) continue;
			ctx.ui.notify(`Updated ${agent.name} thinking → ${choice}`, "info");
		} else if (action.startsWith("Turn automatic review")) {
			const review = !agent.review;
			if (!trySave(ctx, () => saveAgentOverride(agent.name, { review }, agentDir))) continue;
			ctx.ui.notify(`Automatic review for ${agent.name}: ${review ? "on" : "off"}`, "info");
		} else if (action === "Enable agent" || action === "Disable agent") {
			const disabled = action === "Disable agent";
			if (!trySave(ctx, () => saveAgentOverride(agent.name, { disabled }, agentDir))) continue;
			ctx.ui.notify(`${disabled ? "Disabled" : "Enabled"} ${agent.name}`, "info");
		} else if (action === "Reset overrides to default") {
			if (!trySave(ctx, () => saveAgentOverride(agent.name, null, agentDir))) continue;
			ctx.ui.notify(`Reset overrides for ${agent.name}`, "info");
		}
	}
}

export type WatchdogSettingsRowId = "model" | "toolIdle" | "llmIdle";

export interface WatchdogSettingsRow {
	id: WatchdogSettingsRowId;
	label: string;
	tip: string;
}

/** Pure row model for the watchdog settings picker (idle values shown in seconds, never ms). */
export function formatWatchdogSettingsRows(config: WatchdogConfig): WatchdogSettingsRow[] {
	return [
		{
			id: "model",
			label: `Watchdog model: ${config.model ?? "(disabled — no model)"}${config.model && !config.enabled ? " (off — enabled: false)" : ""}`,
			tip: "Judges if a quiet subagent is hung. No model = watchdog off.",
		},
		{
			id: "toolIdle",
			label: `Tool idle: ${Math.round(config.toolIdleMs / 1000)}s`,
			tip: "No tool progress this long -> ask watchdog model.",
		},
		{
			id: "llmIdle",
			label: `LLM idle: ${Math.round(config.llmIdleMs / 1000)}s`,
			tip: "LLM/compaction quiet this long -> ask watchdog model.",
		},
	];
}

class WatchdogSettingsPicker implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly rows: readonly WatchdogSettingsRow[];
	private readonly done: (value: WatchdogSettingsRowId | undefined) => void;
	private selectedIdx = 0;

	constructor(tui: TUI, theme: Theme, rows: readonly WatchdogSettingsRow[], done: (value: WatchdogSettingsRowId | undefined) => void) {
		this.tui = tui;
		this.theme = theme;
		this.rows = rows;
		this.done = done;
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "enter")) {
			this.done(this.rows[this.selectedIdx]?.id);
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			if (this.rows.length > 0) this.selectedIdx = (this.selectedIdx - 1 + this.rows.length) % this.rows.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (this.rows.length > 0) this.selectedIdx = (this.selectedIdx + 1) % this.rows.length;
			this.tui.requestRender();
		}
	}

	render(width: number): string[] {
		const innerW = Math.max(20, width - 4);
		const top = border(`╭${"─".repeat(width - 2)}╮`);
		const bot = border(`╰${"─".repeat(width - 2)}╯`);
		const boxLine = (text: string) => `${border("│")} ${padRight(truncateToWidth(text, innerW), innerW)} ${border("│")}`;

		this.selectedIdx = this.rows.length > 0 ? Math.max(0, Math.min(this.selectedIdx, this.rows.length - 1)) : 0;
		const header = this.theme.fg("accent", "Subagent Hang Watchdog");
		const body = this.rows.map((row, i) => {
			const prefix = i === this.selectedIdx ? this.theme.fg("accent", "▸ ") : "  ";
			return `${prefix}${i === this.selectedIdx ? this.theme.fg("accent", row.label) : row.label}`;
		});
		const tip = this.rows[this.selectedIdx]?.tip ?? "";
		const footer = this.theme.fg("dim", tip);
		return [top, boxLine(header), boxLine(this.theme.fg("dim", "─".repeat(innerW))), ...body.map(boxLine), boxLine(footer), bot];
	}
}

const WATCHDOG_DISABLED_MODEL = "(disabled — no model)";
const WATCHDOG_IDLE_MIN_SEC = 60;
const WATCHDOG_IDLE_MAX_SEC = 7200;

/** Interactive TUI to configure the hang watchdog model and idle thresholds in settings.json. */
export async function openWatchdogConfigTui(ctx: ExtensionContext, agentDir = getAgentDir()): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("Watchdog configuration TUI requires interactive UI.", "warning");
		return;
	}

	while (true) {
		const config = loadWatchdogConfig(agentDir);
		const rows = formatWatchdogSettingsRows(config);
		const picked = await ctx.ui.custom<WatchdogSettingsRowId | undefined>(
			(tui, theme, _kb, done) => new WatchdogSettingsPicker(tui, theme, rows, done),
			{
				overlay: true,
				overlayOptions: {
					anchor: "bottom-center",
					width: "80%",
					minWidth: 56,
					maxHeight: "65%",
					margin: { bottom: 1, left: 1, right: 1 },
				},
			},
		);
		if (!picked) return;

		if (picked === "model") {
			const items = [WATCHDOG_DISABLED_MODEL, ...resolveCandidateModels(ctx)];
			const choice = await ctx.ui.custom<string | undefined>(
				(tui, theme, _kb, done) => new SearchablePicker(tui, theme, "Select watchdog model", items, done),
				{
					overlay: true,
					overlayOptions: {
						anchor: "bottom-center",
						width: "80%",
						minWidth: 56,
						maxHeight: "65%",
						margin: { bottom: 1, left: 1, right: 1 },
					},
				},
			);
			if (!choice) continue;
			if (choice === WATCHDOG_DISABLED_MODEL) {
				if (!trySave(ctx, () => saveWatchdogConfig({ model: undefined }, agentDir))) continue;
				ctx.ui.notify("♪ updated -> watchdog off (no model)", "info");
			} else {
				const fresh = loadWatchdogConfig(agentDir);
				const supported = supportedThinkingLevels(resolveAgentModel(ctx, choice));
				const patch: Partial<WatchdogConfig> = {
					model: choice,
					enabled: undefined, // picking a model turns the watchdog on: drop a leftover `enabled: false`
					thinking: fresh.thinking && supported.includes(fresh.thinking) ? fresh.thinking : undefined,
				};
				if (!trySave(ctx, () => saveWatchdogConfig(patch, agentDir))) continue;
				ctx.ui.notify(`♪ updated -> ${choice}`, "info");
			}
			continue;
		}

		// Idle rows: prompt for seconds via ctx.ui.input(title, placeholder)
		const isTool = picked === "toolIdle";
		const currentSec = Math.round((isTool ? config.toolIdleMs : config.llmIdleMs) / 1000);
		const title = isTool ? "Tool idle seconds (60-7200)" : "LLM idle seconds (60-7200)";
		const raw = await ctx.ui.input(title, String(currentSec));
		if (raw === undefined) continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		if (!/^\d+$/.test(trimmed)) {
			ctx.ui.notify(`Invalid idle time "${trimmed}": enter whole seconds between ${WATCHDOG_IDLE_MIN_SEC} and ${WATCHDOG_IDLE_MAX_SEC}.`, "error");
			continue;
		}
		const sec = Number.parseInt(trimmed, 10);
		if (sec < WATCHDOG_IDLE_MIN_SEC || sec > WATCHDOG_IDLE_MAX_SEC) {
			ctx.ui.notify(`Invalid idle time ${sec}s: must be between ${WATCHDOG_IDLE_MIN_SEC} and ${WATCHDOG_IDLE_MAX_SEC} seconds.`, "error");
			continue;
		}
		if (!trySave(ctx, () => saveWatchdogConfig(isTool ? { toolIdleMs: sec * 1000 } : { llmIdleMs: sec * 1000 }, agentDir))) continue;
		ctx.ui.notify(`♪ updated -> ${sec}s`, "info");
	}
}
