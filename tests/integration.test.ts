// Real pi child sessions (defaultChildSessionFactory) against a scripted local model.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { SubagentManager } from "../src/runner.ts";

type Step = { say: string } | { bash: string } | { ask: string } | { status: number };
interface ChatMessage { role: string; content: unknown }

const SCRIPTS: Record<string, Step[]> = {
	quick: [{ say: "quick-done" }],
	bash: [{ bash: "echo from-bash" }, { say: "bash-done" }],
	hang: [{ bash: "sleep 60" }, { say: "never" }],
	ask: [{ ask: "A or B?" }, { say: "ask-done" }],
	fail: [{ status: 400 }],
	flaky: [{ say: "flaky-done" }],
	failLate: [{ bash: "echo step-one" }, { status: 400 }],
};

const contentText = (c: unknown): string =>
	typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x.text ?? "").join("") : "";

describe("real child sessions with a scripted model", () => {
	const requests: { script: string; messages: ChatMessage[] }[] = [];
	const wakes: string[] = [];
	let flakyFailures = 0;
	let root: string;
	let server: http.Server;
	let mgr: SubagentManager;
	const savedEnv = { dir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE };

	function respond(res: http.ServerResponse, step: Step): void {
		if ("status" in step) {
			res.writeHead(step.status, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `scripted ${step.status}` } }));
			return;
		}
		const call = "bash" in step ? { name: "bash", args: { command: step.bash } }
			: "ask" in step ? { name: "contact_supervisor", args: { reason: "need_decision", message: step.ask } }
				: undefined;
		const delta = call
			? { role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
			: { role: "assistant", content: (step as { say: string }).say };
		const chunk = (choices: unknown[], extra = {}) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "child", choices, ...extra })}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			chunk([{ index: 0, delta, finish_reason: null }])
			+ chunk([{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }])
			+ chunk([], { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
			+ "data: [DONE]\n\n",
		);
	}

	before(async () => {
		server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (d) => { body += d; });
			req.on("end", () => {
				const { messages } = JSON.parse(body) as { messages: ChatMessage[] };
				const start = messages.findLastIndex((m) => m.role === "user" && contentText(m.content).startsWith("SCRIPT:"));
				const script = contentText(messages[start]!.content).slice("SCRIPT:".length);
				requests.push({ script, messages });
				if (script === "flaky" && flakyFailures++ < 1) return respond(res, { status: 503 });
				const done = messages.slice(start).filter((m) => m.role === "assistant").length;
				respond(res, SCRIPTS[script]![done]!);
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lean-sub-int-"));
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 10 }, subagents: { watchdog: { stopTimeoutMs: 3000 } } }));
		fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
			providers: {
				mock: {
					baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
					api: "openai-completions",
					apiKey: "mock",
					models: [{ id: "child", contextWindow: 100000, maxTokens: 8000, input: ["text"], reasoning: false }],
				},
			},
		}));
		fs.writeFileSync(path.join(agentDir, "agents", "scripted.md"), "---\nname: scripted\ndescription: test\nmodel: mock/child\ntools: read, bash\n---\nTest agent.\n");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.PI_OFFLINE = "1";
		mgr = new SubagentManager({ agentDir, callbacks: { onWake: (m) => { wakes.push(m); } } });
	});

	after(async () => {
		await mgr.stopAll();
		server.closeAllConnections();
		await new Promise((r) => server.close(r));
		for (const [key, value] of [["PI_CODING_AGENT_DIR", savedEnv.dir], ["PI_OFFLINE", savedEnv.offline]] as const) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	});

	const launch = (script: string, async = false) => mgr.launchSingle({ agent: "scripted", task: `SCRIPT:${script}`, async }, undefined, root);
	const until = async (cond: () => boolean) => {
		const deadline = Date.now() + 10_000;
		while (!cond()) {
			assert.ok(Date.now() < deadline, "timed out waiting for the child session");
			await new Promise((r) => setTimeout(r, 10));
		}
	};

	it("runs tools, records progress, and returns the final text", async () => {
		const run = await launch("bash");
		assert.equal(run.status, "completed");
		assert.equal(run.output, "bash-done");
		assert.equal(run.toolCalls, 1);
		assert.equal(run.progress!.history[0]!.name, "bash");
		assert.match(contentText(requests.at(-1)!.messages.at(-1)!.content), /from-bash/);
	});

	it("resume continues the persisted conversation", async () => {
		const run = await launch("bash");
		await mgr.resumeRun(run.id, "SCRIPT:quick", false, undefined, root);
		assert.equal(run.output, "quick-done");
		assert.ok(requests.at(-1)!.messages.some((m) => contentText(m.content) === "SCRIPT:bash"));
	});

	it("a failed model call fails the run, first turn or later", async () => {
		for (const script of ["fail", "failLate"]) {
			const run = await launch(script);
			assert.equal(run.status, "failed", script);
			assert.match(run.error ?? "", /scripted 400/);
		}
	});

	it("a call that succeeds after pi's automatic retry completes", async () => {
		const run = await launch("flaky");
		assert.equal(requests.filter((r) => r.script === "flaky").length, 2);
		assert.equal(run.status, "completed");
		assert.equal(run.output, "flaky-done");
	});

	it("a sync question returns early and the reply reaches the child", async () => {
		const run = await launch("ask");
		assert.equal(run.status, "waiting_reply");
		mgr.replyRun(run.id, "pick B");
		await run.donePromise;
		assert.equal(run.output, "ask-done");
		assert.match(contentText(requests.at(-1)!.messages.at(-1)!.content), /pick B/);
	});

	it("stop aborts a running tool without leaving a zombie", async () => {
		const run = await launch("hang", true);
		await until(() => (run.progress?.inFlight.size ?? 0) > 0);
		assert.match(await mgr.stopRun(run.id), /^Stopped/);
		await run.donePromise;
		assert.equal(run.status, "stopped");
		assert.equal(run.zombie, undefined);
		assert.ok(wakes.some((w) => w.includes(`<subagent-complete id="${run.id}"`)));
	});

	it("stop right after launch never reaches the model", async () => {
		const before = requests.length;
		const run = await launch("quick", true);
		await mgr.stopRun(run.id);
		await run.donePromise;
		assert.equal(run.status, "stopped");
		assert.equal(requests.length, before);
	});
});
