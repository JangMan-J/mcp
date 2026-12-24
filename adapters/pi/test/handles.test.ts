import { describe, expect, it } from "vitest";
import {
	HandleTracker,
	HANDLE_MESSAGE_MARKER,
	injectStateHandles,
	isDestroyTool,
} from "../handles.ts";

describe("HandleTracker (SEP-2567 explicit state handles)", () => {
	it("[SESS-3] observes handle-shaped structuredContent fields and ignores ordinary data", () => {
		const t = new HandleTracker({ now: () => 1 });
		t.observe("shop", "create_basket", {
			basket_id: "bsk_a1b2c3",
			taskId: "tsk_9",
			connectionHandle: "conn-1",
			item_count: 3,
			name: "shoes",
			empty_id: "",
			long_id: "x".repeat(257),
			spaced_id: "has space",
			nested: { inner_id: "nope" },
		});
		expect(t.list().map((h) => h.value).sort()).toEqual(["bsk_a1b2c3", "conn-1", "tsk_9"]);
		expect(t.list()[0]).toMatchObject({ server: "shop", tool: "create_basket", atMs: 1 });
	});

	it("[SESS-3] dedupes per server+value, evicts oldest past the cap, and forgets destroyed handles", () => {
		const t = new HandleTracker({ max: 2, now: () => 0 });
		t.observe("s", "create_a", { a_id: "aaa" });
		t.observe("s", "create_b", { b_id: "bbb" });
		t.observe("s", "create_b", { b_id: "bbb" }); // refresh, not duplicate
		expect(t.size).toBe(2);
		t.observe("s", "create_c", { c_id: "ccc" }); // evicts aaa
		expect(t.list().map((h) => h.value)).toEqual(["bbb", "ccc"]);
		// Same value on another server is a distinct handle.
		t.observe("other", "create_b", { b_id: "bbb" });
		expect(t.size).toBe(2); // evicts s/bbb
		expect(t.forgetValues({ b_id: "bbb", unrelated: 1 })).toBe(1);
		expect(t.list().map((h) => h.server)).toEqual(["s"]);
	});

	it("[SESS-3] recognizes destroy-style tool names", () => {
		expect(isDestroyTool("destroy_basket")).toBe(true);
		expect(isDestroyTool("delete-browser")).toBe(true);
		expect(isDestroyTool("close_session")).toBe(true);
		expect(isDestroyTool("stream_stop")).toBe(true);
		expect(isDestroyTool("create_basket")).toBe(false);
		expect(isDestroyTool("add_item")).toBe(false);
	});
});

describe("injectStateHandles compaction survival", () => {
	const summary = { role: "compactionSummary", timestamp: 42, summary: "Bought shoes." };
	const resultWithHandle = {
		role: "user",
		content: [{ type: "text", text: "Created basket bsk_a1b2c3" }],
	};

	function trackerWithHandle() {
		const t = new HandleTracker();
		t.observe("shop", "create_basket", { basket_id: "bsk_a1b2c3" });
		return t;
	}

	it("[SESS-3] leaves context untouched while the handle is still in the retained transcript", () => {
		const quoted = { role: "toolResult", content: [{ type: "text", text: "quoted " + HANDLE_MESSAGE_MARKER }] };
		const messages = [summary, resultWithHandle, quoted];
		const t = trackerWithHandle();
		expect(injectStateHandles(messages, t)).toBeUndefined();
		t.observe("shop", "create_browser", { browser_id: "brw_z9" });
		expect(injectStateHandles(messages, t)).toBeUndefined();
	});

	it("[SESS-3] re-injects the handle after compaction dropped the minting result", () => {
		const t = trackerWithHandle();
		const out = injectStateHandles([summary], t);
		expect(out).toHaveLength(2);
		const injected = out![1] as { role: string; content: { type: string; text: string }[]; timestamp: number };
		expect(injected.role).toBe("user");
		expect(injected.timestamp).toBe(42);
		expect(injected.content[0]!.text).toContain(HANDLE_MESSAGE_MARKER);
		expect(injected.content[0]!.text).toContain("shop/create_basket: basket_id=bsk_a1b2c3");

		// Pi rebuilds context from the original history, not the last hook result.
		const reply = { role: "assistant", content: [{ type: "thinking", thinking: "..." }] };
		const result = { role: "toolResult", content: [{ type: "text", text: "ok" }] };
		const next = injectStateHandles([summary, reply, result], t);
		expect(next).toEqual([...out!, reply, result]);
	});

	it("[SESS-3] does not inject before compaction or carry a snapshot into a new session", () => {
		const t = trackerWithHandle();
		expect(injectStateHandles([], t)).toBeUndefined();
		expect(injectStateHandles([summary], t)).toHaveLength(2);
		t.clear();
		expect(injectStateHandles([summary], t)).toBeUndefined();
	});

	it("[SESS-3] injects only the handles missing from retained context", () => {
		const t = trackerWithHandle();
		t.observe("shop", "create_browser", { browser_id: "brw_z9" });
		const out = injectStateHandles([summary, resultWithHandle], t);
		expect(out).toHaveLength(3);
		expect(out![2]).toBe(resultWithHandle);
		const text = (out![1] as { content: { text: string }[] }).content[0]!.text;
		expect(text).toContain("brw_z9");
		expect(text).not.toContain("bsk_a1b2c3");
	});
});
