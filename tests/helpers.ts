import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChildSessionFactory } from "../src/child-session.ts";
import { SubagentManager } from "../src/runner.ts";
import type { WatchdogConfig } from "../src/types.ts";
import { Watchdog, type WatchdogRegistry } from "../src/watchdog.ts";

export function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
export const tick = (ms = 15) => new Promise<void>((r) => setTimeout(r, ms));

export function cfg(over: Partial<WatchdogConfig> = {}): WatchdogConfig {
	return {
		enabled: true,
		model: "cpa/test-model",
		thinking: "low",
		toolIdleMs: 60000,
		llmIdleMs: 120000,
		checkTimeoutMs: 50,
		maxReportsPerEpisode: 3,
		syncStallAction: "return",
		stopTimeoutMs: 50,
		sweepIntervalMs: 20000,
		...over,
	};
}

export function makeFactory(
	behavior: (input: Parameters<ChildSessionFactory>[0], promptText: string) => Promise<string>,
	opts: { abortNever?: boolean } = {},
): ChildSessionFactory {
	return async (input) => {
		let finalText = "";
		fs.writeFileSync(input.sessionFile, JSON.stringify({ type: "session", id: input.run.id }) + "\n", { flag: "a" });
		return {
			handle: {
				prompt: async (text) => {
					const res = await behavior(input, text);
					finalText = res;
					input.onTextDelta(finalText);
				},
				steer: async () => {},
				abort: opts.abortNever ? () => new Promise<void>(() => {}) : async () => {},
				dispose: () => {},
			},
			getFinalText: () => finalText,
		};
	};
}

export function hangBehavior(release: Map<string, () => void>) {
	return async (input: Parameters<ChildSessionFactory>[0], text: string) => {
		if (text === "fast") {
			input.onProgress?.({ type: "tool_execution_start", toolCallId: "fast-1", toolName: "bash", args: { command: "echo fast" } });
			input.onProgress?.({ type: "tool_execution_end", toolCallId: "fast-1", toolName: "bash", isError: false, durationMs: 5 });
			return "fast-done";
		}
		if (text === "ask-question") {
			const res = await input.contactSupervisorTool.execute(
				"tc-q",
				{ reason: "need_decision", message: "Use A or B?" },
				new AbortController().signal,
				undefined,
				{} as never,
			);
			return `Proceeded: ${(res.content[0] as { text: string }).text}`;
		}
		// default hanging tool
		input.onProgress?.({ type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: "sleep infinity" } });
		await new Promise<void>((resolve) => release.set(text, resolve));
		input.onProgress?.({ type: "tool_execution_end", toolCallId: "tc1", toolName: "bash", isError: false, durationMs: 10 });
		return `done:${text}`;
	};
}

export interface Setup {
	mgr: SubagentManager;
	wd: Watchdog;
	wakes: string[];
	notifies: string[];
	cwd: string;
	config: WatchdogConfig;
	release: Map<string, () => void>;
}

export function makeSetup(args: {
	completeFn?: (packet: { evidence: string; run: import("../src/types.ts").RunRecord }) => Promise<unknown>;
	getRegistry?: () => Partial<WatchdogRegistry>;
	config?: WatchdogConfig;
	abortNever?: boolean;
	stopTimeoutMs?: number;
	behavior?: (input: Parameters<ChildSessionFactory>[0], text: string) => Promise<string>;
}): Setup {
	const cwd = makeTempDir("pi-lean-sub-wd-");
	// stopTimeoutMs is read from <agentDir>/settings.json per stop (min clamp 1000).
	fs.writeFileSync(path.join(cwd, "settings.json"), JSON.stringify({ subagents: { watchdog: { model: "cpa/test-model", stopTimeoutMs: args.stopTimeoutMs ?? 1000 } } }));
	const wakes: string[] = [];
	const notifies: string[] = [];
	const release = new Map<string, () => void>();
	const factory = makeFactory(args.behavior ?? hangBehavior(release), { abortNever: args.abortNever });
	const mgr = new SubagentManager({ factory, agentDir: cwd, callbacks: { onWake: (m) => { wakes.push(m); } } });
	const config = args.config ?? cfg();
	const wd = new Watchdog(mgr, {
		getConfig: () => config,
		completeFn: args.completeFn ? (packet) => args.completeFn!(packet) : undefined,
		getRegistry: args.getRegistry as (() => WatchdogRegistry) | undefined,
		onWake: (m) => { wakes.push(m); },
		notify: (m) => { notifies.push(m); },
	});
	return { mgr, wd, wakes, notifies, cwd, config, release };
}

export const hangJson = async () => JSON.stringify({ verdict: "hang", evidence: "bash sleeping forever", suggestedNext: "stop and resume narrower" });
