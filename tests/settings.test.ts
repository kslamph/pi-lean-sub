import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadWatchdogConfig, saveAgentOverride, saveWatchdogConfig } from "../src/agents.ts";
import { formatWatchdogSettingsRows, openModelConfigTui, openWatchdogConfigTui } from "../src/tui.ts";
import { formatWatchdogState, Watchdog } from "../src/watchdog.ts";
import { makeTempDir, cfg } from "./helpers.ts";

describe("settings saves never wipe an unreadable settings.json", () => {
	it("refuses invalid JSON and non-objects, leaving the file untouched", () => {
		const tmp = makeTempDir("pi-lean-sub-badsettings-");
		const file = path.join(tmp, "settings.json");
		for (const bad of ['{ "theme": "dark", // note\n "packages": ["a"], }', "[1]"]) {
			fs.writeFileSync(file, bad);
			assert.throws(() => saveWatchdogConfig({ model: "cpa/x" }, tmp), /Settings not saved/);
			assert.throws(() => saveAgentOverride("worker", { model: "cpa/x" }, tmp), /Settings not saved/);
			assert.equal(fs.readFileSync(file, "utf8"), bad);
			const wd = new Watchdog({ listRuns: () => [], detachFromParent: () => {} }, { getConfig: () => loadWatchdogConfig(tmp) });
			assert.match(formatWatchdogState(wd.getState()), /^watchdog: disabled \(.*settings\.json is not /, "status names the broken file, not a missing model");
			wd.stop();
		}
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("still starts fresh for a missing or empty file", () => {
		const tmp = makeTempDir("pi-lean-sub-nosettings-");
		assert.equal(saveWatchdogConfig({ model: "cpa/x" }, tmp).model, "cpa/x");
		fs.writeFileSync(path.join(tmp, "settings.json"), "");
		assert.equal(saveWatchdogConfig({ model: "cpa/y" }, tmp).model, "cpa/y");
		fs.rmSync(tmp, { recursive: true, force: true });
	});
});

describe("watchdog settings TUI rows & save", () => {
	it("formatWatchdogSettingsRows: 3 rows in order, seconds not ms, tips", () => {
		const rows = formatWatchdogSettingsRows(cfg({ model: "cpa/x", toolIdleMs: 180000, llmIdleMs: 600000 }));
		assert.equal(rows.length, 3);
		assert.deepEqual(rows.map((r) => r.id), ["model", "toolIdle", "llmIdle"]);
		assert.match(rows[0]!.label, /Watchdog model: cpa\/x/);
		assert.match(rows[1]!.label, /Tool idle: 180s/);
		assert.doesNotMatch(rows[1]!.label, /180000/);
		assert.match(rows[2]!.label, /LLM idle: 600s/);
		assert.match(rows[0]!.tip, /hung.*watchdog off/);
		assert.match(rows[1]!.tip, /No tool progress.*watchdog model/);
		assert.match(rows[2]!.tip, /LLM\/compaction quiet.*watchdog model/);
		for (const r of rows) assert.ok(r.tip.trim().length > 0);
		const off = formatWatchdogSettingsRows(cfg({ enabled: false, model: undefined }));
		assert.match(off[0]!.label, /\(disabled \u2014 no model\)/);
	});

	it("saveWatchdogConfig round-trip: set, seconds semantics, clear model, preserves other keys", () => {
		const tmp = makeTempDir("pi-lean-sub-wdsave-");
		try {
			fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ packages: ["pkg-a"], theme: "dark", subagents: { agentOverrides: { worker: { model: "cpa/w" } }, watchdog: { thinking: "low", checkTimeoutMs: 45000 } } }));
			let c = saveWatchdogConfig({ model: "cpa/x", toolIdleMs: 180000 }, tmp);
			assert.equal(c.enabled, true);
			assert.equal(c.model, "cpa/x");
			assert.equal(c.toolIdleMs, 180000);
			assert.equal(loadWatchdogConfig(tmp).toolIdleMs, 180000);
			// seconds semantics: caller passes sec*1000
			c = saveWatchdogConfig({ toolIdleMs: 240 * 1000, llmIdleMs: 900 * 1000 }, tmp);
			assert.equal(c.toolIdleMs, 240000);
			assert.equal(c.llmIdleMs, 900000);
			assert.equal(c.model, "cpa/x"); // preserved
			// clear model with undefined -> disabled, other watchdog keys preserved
			c = saveWatchdogConfig({ model: undefined }, tmp);
			assert.equal(c.enabled, false);
			assert.equal(c.model, undefined);
			assert.equal(c.toolIdleMs, 240000);
			assert.equal(c.llmIdleMs, 900000);
			const raw = JSON.parse(fs.readFileSync(path.join(tmp, "settings.json"), "utf8"));
			assert.equal("model" in raw.subagents.watchdog, false);
			assert.equal(raw.subagents.watchdog.toolIdleMs, 240000);
			assert.equal(raw.subagents.watchdog.thinking, "low");
			assert.equal(raw.subagents.watchdog.checkTimeoutMs, 45000);
			assert.deepEqual(raw.packages, ["pkg-a"]);
			assert.equal(raw.theme, "dark");
			assert.deepEqual(raw.subagents.agentOverrides, { worker: { model: "cpa/w" } });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	const tuiCtx = (cwd: string, answers: { custom?: unknown[]; select?: (string | undefined)[]; input?: string[] }) => {
		const notifies: string[] = [];
		const model = { provider: "cpa", id: "x", reasoning: false, maxTokens: 8192 };
		const ctx = {
			cwd, hasUI: true, model,
			modelRegistry: { getAvailable: () => [model], getAll: () => [model], find: () => model },
			ui: {
				notify: (m: string, t?: string) => { notifies.push(`${t}:${m}`); },
				custom: async () => answers.custom?.shift(),
				select: async (_t: string, items: string[]) => { const want = answers.select?.shift(); return want && items.find((i) => i.includes(want)); },
				input: async () => answers.input?.shift(),
			},
		};
		return { ctx: ctx as never, notifies };
	};

	it("picking a model turns on a watchdog left at enabled: false, and the row shows that state", async () => {
		const tmp = makeTempDir("pi-lean-sub-wdenable-");
		const file = path.join(tmp, "settings.json");
		fs.writeFileSync(file, JSON.stringify({ subagents: { watchdog: { model: "cpa/old", enabled: false } } }));
		assert.match(formatWatchdogSettingsRows(loadWatchdogConfig(tmp))[0]!.label, /cpa\/old \(off \u2014 enabled: false\)/);
		const { ctx, notifies } = tuiCtx(tmp, { custom: ["model", "cpa/x"] });
		await openWatchdogConfigTui(ctx, tmp);
		const c = loadWatchdogConfig(tmp);
		assert.equal(c.enabled, true);
		assert.equal(c.model, "cpa/x");
		assert.deepEqual(notifies, ["info:\u266a updated -> cpa/x"]);
		assert.doesNotMatch(formatWatchdogSettingsRows(c)[0]!.label, /off/);
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("both TUIs show an error, not success, when settings.json is invalid", async () => {
		const tmp = makeTempDir("pi-lean-sub-tuibad-");
		const file = path.join(tmp, "settings.json");
		const bad = '{ "theme": "dark", }';
		fs.writeFileSync(file, bad);
		const wd = tuiCtx(tmp, { custom: ["toolIdle", "model", "cpa/x"], input: ["120"] });
		await openWatchdogConfigTui(wd.ctx, tmp);
		const models = tuiCtx(tmp, { select: ["worker", "Disable agent"] });
		await openModelConfigTui(models.ctx, tmp);
		assert.equal(wd.notifies.length, 2);
		assert.equal(models.notifies.length, 1);
		for (const n of [...wd.notifies, ...models.notifies]) assert.match(n, /^error:Settings not saved: .*not valid JSON/);
		assert.equal(fs.readFileSync(file, "utf8"), bad);
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("openWatchdogConfigTui without UI notifies warning", async () => {
		const notifies: string[] = [];
		const ctx = { hasUI: false, ui: { notify: (m: string, t?: string) => notifies.push(`${t}:${m}`) } };
		await openWatchdogConfigTui(ctx as never);
		assert.equal(notifies.length, 1);
		assert.match(notifies[0]!, /warning:.*requires interactive UI/);
	});
});
