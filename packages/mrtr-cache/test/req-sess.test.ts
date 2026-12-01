import { describe, expect, it, vi } from "vitest";
import type { Outcome } from "@mcp/core";
import { ResultCache, StatefulClient, type RequestFn } from "../src/index.js";

const meta = { binding: "test", requestId: 1, method: "tools/list", attempts: 1 };
const listOk = (tools: string[]): Outcome<unknown> => ({
  kind: "ok",
  value: { resultType: "complete", ttlMs: 60_000, tools: tools.map((name) => ({ name })) },
  meta,
});

describe("SEP-2567 sessionless list caching", () => {
  it("[SESS-2] a ResultCache reused across StatefulClient connections serves lists without a new wire request", async () => {
    let now = 0;
    const cache = new ResultCache({ now: () => now });
    const wire1 = vi.fn(async () => listOk(["echo"]));
    const first = new StatefulClient({
      request: wire1 as unknown as RequestFn,
      serverRef: "server",
      serverLabel: "server",
      resultCache: cache,
    });
    const a = await first.request("tools/list");
    expect(a.kind).toBe("ok");
    expect(wire1).toHaveBeenCalledTimes(1);

    // Reconnect: a fresh StatefulClient (new transport/connection) reusing the cache.
    const wire2 = vi.fn(async () => listOk(["echo", "new"]));
    const second = new StatefulClient({
      request: wire2 as unknown as RequestFn,
      serverRef: "server",
      serverLabel: "server",
      resultCache: cache,
    });
    expect(second.cache).toBe(cache);
    const b = await second.request("tools/list");
    expect(b.kind).toBe("ok");
    expect(b.meta.cache).toBe("hit");
    expect(wire2).not.toHaveBeenCalled();

    // TTL expiry still retires the entry; the session boundary itself does not.
    now = 60_001;
    const c = await second.request("tools/list");
    expect(c.meta.cache).toBe("miss");
    expect(wire2).toHaveBeenCalledTimes(1);
  });

  it("[SESS-2] reuse is scoped by serverRef and auth principal, and list_changed still invalidates", async () => {
    const cache = new ResultCache({ now: () => 0 });
    const wireA = vi.fn(async () => listOk(["a"]));
    const a = new StatefulClient({ request: wireA as unknown as RequestFn, serverRef: "a", serverLabel: "a", resultCache: cache });
    await a.request("tools/list");

    // Different server identity: no cross-server hit.
    const wireB = vi.fn(async () => listOk(["b"]));
    const b = new StatefulClient({ request: wireB as unknown as RequestFn, serverRef: "b", serverLabel: "b", resultCache: cache });
    const outB = await b.request("tools/list");
    expect(outB.meta.cache).toBe("miss");
    expect(wireB).toHaveBeenCalledTimes(1);

    // Different auth principal on the same server: no cross-principal hit.
    const wireA2 = vi.fn(async () => listOk(["a"]));
    const a2 = new StatefulClient({
      request: wireA2 as unknown as RequestFn,
      serverRef: "a",
      serverLabel: "a",
      auth: { contextId: () => "other-grant" },
      resultCache: cache,
    });
    const outA2 = await a2.request("tools/list");
    expect(outA2.meta.cache).toBe("miss");

    // list_changed invalidates the reused cache for the affected server only.
    cache.notification("a", "notifications/tools/list_changed");
    const wireA3 = vi.fn(async () => listOk(["a"]));
    const a3 = new StatefulClient({ request: wireA3 as unknown as RequestFn, serverRef: "a", serverLabel: "a", resultCache: cache });
    const outA3 = await a3.request("tools/list");
    expect(outA3.meta.cache).toBe("miss");
    const outB2 = await b.request("tools/list");
    expect(outB2.meta.cache).toBe("hit");
  });

  it("[SESS-2] without resultCache each connection keeps its own cache (previous behavior)", async () => {
    const wire1 = vi.fn(async () => listOk(["x"]));
    const wire2 = vi.fn(async () => listOk(["x"]));
    const opts = { serverRef: "server", serverLabel: "server", cache: { now: () => 0 } };
    const first = new StatefulClient({ request: wire1 as unknown as RequestFn, ...opts });
    const second = new StatefulClient({ request: wire2 as unknown as RequestFn, ...opts });
    await first.request("tools/list");
    const out = await second.request("tools/list");
    expect(out.meta.cache).toBe("miss");
    expect(wire2).toHaveBeenCalledTimes(1);
    expect(second.cache).not.toBe(first.cache);
  });
});
