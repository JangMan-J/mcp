import { once } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { McpServer } from "@mcp/server";
import { SubscriptionsServer, TaskCenter } from "@mcp/server-events";
import { HostChannel, HttpServerHost, StdioServerHost } from "../src/index.js";

// Schema/2026-07-28 examples vendored under fixtures/upstream (unmodified).
const example = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/upstream/${name}.json`, import.meta.url), "utf8"));
const version = "2026-07-28";
const meta = {
	"io.modelcontextprotocol/protocolVersion": version,
	"io.modelcontextprotocol/clientInfo": { name: "ExampleClient", version: "1.0.0" },
	"io.modelcontextprotocol/clientCapabilities": {},
};
const serverInfo = { name: "example", version: "1" };
const cancel = example("user-requested-cancellation");

async function httpServer() {
	const server = new McpServer({ serverInfo });
	const host = new HttpServerHost({ server }).createServer();
	host.listen(0, "127.0.0.1");
	await once(host, "listening");
	const address = host.address();
	if (!address || typeof address === "string") throw new Error("no bind");
	return {
		close: () => host.close(),
		post: (message: { method: string }, headers: Record<string, string>) =>
			fetch(`http://127.0.0.1:${address.port}/mcp`, {
				method: "POST",
				headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", ...headers },
				body: JSON.stringify(message),
			}),
	};
}

it.each([
	{ "Mcp-Method": cancel.method },
	{ "MCP-Protocol-Version": version },
])("rejects incomplete POST headers on notifications: %j", async (headers) => {
	const host = await httpServer();
	try {
		const response = await host.post(cancel, headers);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ id: null, error: { code: -32020 } });
	} finally {
		host.close();
	}
});

it("ignores cancellation for unknown and finished IDs, including when the ID is reused", async () => {
	const host = await httpServer();
	const discover = { ...example("server-discover-request"), id: cancel.params.requestId };
	try {
		for (let round = 0; round < 2; round++) {
			const cancelled = await host.post(cancel, { "MCP-Protocol-Version": version, "Mcp-Method": cancel.method });
			expect(cancelled.status).toBe(202);
			const response = await host.post(discover, { "MCP-Protocol-Version": version, "Mcp-Method": discover.method });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ id: discover.id, result: { supportedVersions: [version] } });
		}
	} finally {
		host.close();
	}
});

it("dispatches listen with an acknowledgment first, then changes and a graceful close", () => {
	const subscriptions = new SubscriptionsServer({
		capabilities: { tools: { listChanged: true }, resources: { subscribe: true } },
	});
	const server = new McpServer({ serverInfo, subscriptions });
	const listen = example("listen-for-list-changes");
	const messages: unknown[] = [];
	const channel = new HostChannel(listen.id, n => messages.push(n), result => messages.push(result));
	expect(() => server.openStream(listen, channel)).not.toThrow();
	subscriptions.notifyToolsChanged();
	subscriptions.end(channel);
	const _meta = { "io.modelcontextprotocol/subscriptionId": listen.id };
	expect(messages).toEqual([
		example("listen-acknowledged"),
		{ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { _meta } },
		example("listen-closed"),
	]);
});

it("stdio does not send task updates omitted from the grant", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const tasks = new TaskCenter();
	const subscriptions = new SubscriptionsServer({ capabilities: { tasks: false } });
	const server = new McpServer({ serverInfo, subscriptions, tasks });
	const messages: string[] = [];
	output.on("data", chunk => messages.push(String(chunk)));
	const listening = new StdioServerHost({ server, input, output }).listen();
	const ack = once(output, "data");
	input.write(JSON.stringify({
		jsonrpc: "2.0", id: 1, method: "subscriptions/listen",
		params: {
			_meta: { ...meta, "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } },
			notifications: { taskIds: ["job"] },
		},
	}) + "\n");
	await ack;
	tasks.create({ taskId: "job" });
	input.end();
	await listening;
	expect(messages.map(line => JSON.parse(line))).toMatchObject([
		{ method: "notifications/subscriptions/acknowledged", params: { notifications: {} } },
		{ id: 1, result: { resultType: "complete" } },
	]);
});
