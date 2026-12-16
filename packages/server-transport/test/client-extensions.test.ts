import { once } from "node:events";
import { FakeJsonRpcError, InMemoryTransport } from "@mcp/testing";
import { expect, it } from "vitest";
import { connect, TaskHandle } from "@mcp/client";
import { McpServer, taskResult } from "@mcp/server";
import { EventsServer, SubscriptionsServer, TaskCenter } from "@mcp/server-events";
import { HttpServerHost } from "../src/index.js";

async function start() {
	const tasks = new TaskCenter();
	const subscriptions = new SubscriptionsServer({ capabilities: { events: { listChanged: true } } });
	const events = new EventsServer({ subscriptions, listChanged: true });
	const serverInfo = { name: "example", version: "1" };
	const server = new McpServer({ serverInfo, tasks, subscriptions, events });
	server.registerTool({ name: "start", handler: () => taskResult(tasks.create({ taskId: "job" })) });
	server.registerTool({
		name: "capabilities",
		handler: (_, { meta }) => ({
			content: [], structuredContent: meta["io.modelcontextprotocol/clientCapabilities"],
		}),
	});
	const uri = "mcp://skills/greet";
	const file = uri + "/SKILL.md";
	const text = "---\nname: greet\ndescription: Say hello\n---\nHello!";
	server.registerSkill({ uri, name: "greet", description: "Say hello", files: [{ uri: file, text }] });
	const host = new HttpServerHost({
		server,
		serverCard: { ...serverInfo, $schema: "https://modelcontextprotocol.io/schemas/server-card.json", description: "Example" },
	}).createServer();
	host.listen(0, "127.0.0.1");
	await once(host, "listening");
	const address = host.address();
	if (!address || typeof address === "string") throw new Error("no bind");
	const url = `http://127.0.0.1:${address.port}/mcp`;
	return { url, events, tasks, uri, file, text, close: () => host.close() };
}

it("negotiates enabled extensions and keeps task handles usable after reconnect", async () => {
	const s = await start();
	const c = await connect({
		http: { url: s.url }, tasks: true, skills: true, events: false,
		extensions: [{ id: "example.org/demo", capabilities: () => ({ extensions: { "example.org/demo": {} } }) }],
	});
	try {
		const capabilities = { extensions: {
			"io.modelcontextprotocol/tasks": {}, "io.modelcontextprotocol/skills": {}, "example.org/demo": {},
		} };
		expect((await c.tools.call("capabilities")).structuredContent).toEqual(capabilities);
		const task = await c.tasks!.call("start");
		if (!(task instanceof TaskHandle)) throw new Error("expected task");
		expect(task.status()).toBe("working");
		await c.reconnect();
		expect(await c.tasks!.call("capabilities")).toMatchObject({ structuredContent: capabilities });
		s.tasks.complete("job", { answer: 42 });
		expect(await task.get()).toMatchObject({ kind: "ok", value: { status: "completed", result: { answer: 42 } } });
		expect(c.tasks!.resume("job").status()).toBe("completed");
	} finally {
		await c.close();
		s.close();
	}
});

it("delivers only granted task IDs and event catalog changes over one HTTP subscription", async () => {
	const s = await start();
	const c = await connect({ http: { url: s.url }, tasks: true });
	try {
		const sub = c.listen({ taskIds: ["job", "job"], events: true });
		expect(await sub.acknowledged).toEqual({
			granted: { taskIds: ["job"], eventsListChanged: true }, unsupported: {},
		});
		const changes = sub.events[Symbol.asyncIterator]();
		s.tasks.create({ taskId: "other" });
		s.tasks.create({ taskId: "job" });
		s.events.registerEvent({ name: "news", delivery: ["push"] });
		expect((await changes.next()).value).toMatchObject({ method: "notifications/tasks", params: { taskId: "job" } });
		expect(c.tasks!.resume("job").status()).toBe("working");
		expect(c.tasks!.resume("other").status()).toBeUndefined();
		s.tasks.complete("job", { answer: 42 });
		await expect(c.tasks!.resume("job").get()).resolves.toMatchObject({
			kind: "ok", value: { status: "completed", result: { answer: 42 } },
		});
		expect((await changes.next()).value).toMatchObject({ method: "notifications/events/list_changed" });
	} finally {
		await c.close();
		s.close();
	}
});

it("discovers skills and reads verified files again after reconnect", async () => {
	const s = await start();
	const c = await connect({ http: { url: s.url }, skills: true });
	try {
		for (let i = 0; i < 2; i++) {
			if (i) await c.reconnect();
			await expect(c.skills?.listAll()).resolves.toMatchObject({ kind: "ok", value: { skills: [{ uri: s.uri }] } });
			await expect(c.skills!.readFile(s.uri, s.file)).resolves.toMatchObject({ kind: "ok", value: { text: s.text } });
		}
	} finally {
		await c.close();
		s.close();
	}
});

it("retains the previous client when replacement setup fails", async () => {
	let generation = 0;
	const c = await connect({
		tasks: true,
		transport: () => {
			const g = ++generation;
			return new InMemoryTransport(msg => {
				if (msg.method === "server/discover") {
					if (g > 1) throw new FakeJsonRpcError(-32603, "replacement unavailable");
					return { supportedVersions: ["2026-07-28"], capabilities: {}, ttlMs: 0, cacheScope: "private" };
				}
				return { content: [{ type: "text", text: String(g) }] };
			});
		},
	});
	try {
		await expect(c.reconnect()).rejects.toThrow("replacement unavailable");
		await expect(c.tools.call("current")).resolves.toMatchObject({ content: [{ raw: { type: "text", text: "1" } }] });
	} finally {
		await c.close();
	}
});

it("fetches the canonical HTTP card separately from negotiated capabilities", async () => {
	const s = await start();
	const c = await connect({ http: { url: s.url + "?tenant=test" } });
	try {
		await expect(c.serverCard({ allowInsecureDev: true })).resolves.toMatchObject({
			url: s.url + "/server-card", card: { name: "example" }, inferredCapabilities: {},
		});
		await expect(c.serverCard()).rejects.toMatchObject({ code: "insecure-url" });
	} finally {
		await c.close();
		s.close();
	}
});
