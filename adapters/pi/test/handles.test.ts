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
		expect(isDestroyTool("create_basket")).toBe(false);
		expect(isDestroyTool("add_item")).toBe(false);
	});
});

describe("injectStateHandles compaction survival", () => {
	const minted = { role: "assistant", content: [{ type: "text", text: "created" }] };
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
		const messages = [minted, resultWithHandle];
		expect(injectStateHandles(messages, trackerWithHandle())).toBeUndefined();
	});

	it("[SESS-3] re-injects the handle after compaction dropped the minting result", () => {
		const t = trackerWithHandle();
		const summary = { role: "user", content: "Summary of earlier work: bought shoes." };
		const out = injectStateHandles([summary], t, () => 42);
		expect(out).toHaveLength(2);
		const injected = out![1] as { role: string; content: { type: string; text: string }[]; timestamp: number };
		expect(injected.role).toBe("user");
		expect(injected.timestamp).toBe(42);
		expect(injected.content[0]!.text).toContain(HANDLE_MESSAGE_MARKER);
		expect(injected.content[0]!.text).toContain("shop/create_basket: basket_id=bsk_a1b2c3");
	});

	it("[SESS-3] replaces a stale injection instead of accumulating copies, and drops it when handles are gone", () => {
		const t = trackerWithHandle();
		const stale = {
			role: "user",
			content: [{ type: "text", text: `${HANDLE_MESSAGE_MARKER} old block basket_id=bsk_a1b2c3` }],
		};
		// Handle value only present in the stale injection: it must not count as retained.
		const out = injectStateHandles([stale], t, () => 1);
		expect(out).toHaveLength(1); // stale block stripped, fresh block injected
		expect(JSON.stringify(out).split(HANDLE_MESSAGE_MARKER)).toHaveLength(2); // exactly one block

		t.clear();
		const cleaned = injectStateHandles(out!, t);
		expect(cleaned).toHaveLength(0);
		expect(JSON.stringify(cleaned)).not.toContain(HANDLE_MESSAGE_MARKER);
		expect(injectStateHandles([minted], t)).toBeUndefined();
	});

	it("[SESS-3] injects only the handles missing from retained context", () => {
		const t = trackerWithHandle();
		t.observe("shop", "create_browser", { browser_id: "brw_z9" });
		const out = injectStateHandles([resultWithHandle], t, () => 0);
		expect(out).toHaveLength(2);
		const text = (out![1] as { content: { text: string }[] }).content[0]!.text;
		expect(text).toContain("brw_z9");
		expect(text).not.toContain("bsk_a1b2c3");
	});
});
