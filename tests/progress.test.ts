import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapSessionEventToProgress } from "../src/progress.ts";

describe("mapSessionEventToProgress", () => {
	it("table-tests the session.subscribe -> ProgressEvent mapping", () => {
		assert.deepEqual(mapSessionEventToProgress({ type: "agent_start" }), { type: "agent_start" });
		assert.deepEqual(mapSessionEventToProgress({ type: "turn_start" }), { type: "turn_start" });
		assert.deepEqual(mapSessionEventToProgress({ type: "message_start" }), { type: "message_start" });
		assert.deepEqual(mapSessionEventToProgress({ type: "agent_end" }), { type: "agent_end" });
		assert.deepEqual(mapSessionEventToProgress({ type: "turn_end" }), { type: "turn_end" });
		// tool_execution_start with nested parentToolCallId
		assert.deepEqual(
			mapSessionEventToProgress({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "sleep 1" }, parentToolCallId: "parent-9" }),
			{ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "sleep 1" }, parentToolCallId: "parent-9" },
		);
		// tool_execution_update carries cumulative partialResult through unchanged
		const partial = { content: [{ type: "text", text: "line1\nline2" }] };
		const upd = mapSessionEventToProgress({ type: "tool_execution_update", toolCallId: "tc-1", toolName: "bash", args: { command: "sleep 1" }, partialResult: partial, parentToolCallId: "parent-9" });
		assert.equal(upd!.type, "tool_execution_update");
		assert.equal(upd!.partialResult, partial);
		assert.equal(upd!.parentToolCallId, "parent-9");
		// tool_execution_end durationMs/isError/result
		assert.deepEqual(
			mapSessionEventToProgress({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", isError: true, durationMs: 4321, result: { content: [] }, parentToolCallId: "parent-9" }),
			{ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", isError: true, durationMs: 4321, result: { content: [] }, parentToolCallId: "parent-9" },
		);
		// auto_retry_start {delayMs,errorMessage} + end
		assert.deepEqual(
			mapSessionEventToProgress({ type: "auto_retry_start", attempt: 2, maxAttempts: 5, delayMs: 30000, errorMessage: "provider boom" }),
			{ type: "auto_retry_start", attempt: 2, maxAttempts: 5, delayMs: 30000, errorMessage: "provider boom" },
		);
		assert.deepEqual(mapSessionEventToProgress({ type: "auto_retry_end", success: true, attempt: 2 }), { type: "auto_retry_end", success: true, attempt: 2 });
		// compaction_start/end
		assert.deepEqual(mapSessionEventToProgress({ type: "compaction_start", reason: "threshold" }), { type: "compaction_start", reason: "threshold" });
		assert.deepEqual(mapSessionEventToProgress({ type: "compaction_end", aborted: false, willRetry: true }), { type: "compaction_end", aborted: false, willRetry: true });
		// message_update text_delta -> text; thinking_delta preserved without text
		assert.deepEqual(
			mapSessionEventToProgress({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } }),
			{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" }, text: "hello" },
		);
		const thinking = mapSessionEventToProgress({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", thinking: "pondering", delta: "pondering" } });
		assert.equal(thinking!.assistantMessageEvent!.thinking, "pondering");
		assert.equal(thinking!.text, undefined);
		// message_end uses supplied last assistant text
		assert.equal(mapSessionEventToProgress({ type: "message_end", message: { role: "assistant", content: [] } }, "final words")!.assistantText, "final words");
		// unknown / shapeless events map to null
		assert.equal(mapSessionEventToProgress({ type: "something_else" }), null);
		assert.equal(mapSessionEventToProgress(null), null);
		assert.equal(mapSessionEventToProgress({}), null);
	});
});
