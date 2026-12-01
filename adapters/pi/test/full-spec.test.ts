import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import extensionFactory from "../index.ts";
import type { ExtensionAPI, SessionContext, ToolDefinition, ToolInfo } from "../pi-api.ts";

const fullSpecFixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "full-spec-server.mjs");

function createMockPiHost(opts: {
	cwd: string;
	uiOverrides?: Partial<SessionContext["ui"]>;
}) {
	const handlers = new Map<string, ((event: any, ctx: SessionContext) => any)[]>();
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => any }>();
	const sentMessages: any[] = [];
	const sentUserMessages: any[] = [];
	const notifications: { message: string; level: string }[] = [];
	let activeTools: string[] = ["read", "bash", "codemode"];

	const ctx: SessionContext = {
		cwd: opts.cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		ui: {
			notify: (message, level = "info") => notifications.push({ message, level }),
			confirm: async () => true,
			input: async (title) => {
				if (title.startsWith("enabled")) return "true";
				if (title.startsWith("count")) return "42";
				if (title.startsWith("ok")) return "true";
				return "value";
			},
			select: async (_title, options) => options[1] ?? options[0],
			...opts.uiOverrides,
		},
	};

	const pi: ExtensionAPI = {
		on(event: string, handler: any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(def) {
			tools.set(def.name, def);
			if (def.exposure === "direct" && !activeTools.includes(def.name)) {
				activeTools = [...activeTools, def.name];
			}
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		sendMessage(message, options) {
			sentMessages.push({ message, options });
		},
		sendUserMessage(content, options) {
			sentUserMessages.push({ content, options });
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names) => {
			activeTools = [...names];
		},
		getAllTools: () => [
			{ name: "codemode", exposure: "direct", reachesTools: () => "all" },
			...[...tools.values()].map((t) => ({ name: t.name, exposure: t.exposure })),
		] as ToolInfo[],
		getMcpServers: () => [],
	};

	const emit = async (event: string, payload: any = {}) => {
		for (const h of handlers.get(event) ?? []) {
			await h(payload, ctx);
		}
	};

	return { pi, ctx, tools, commands, sentMessages, sentUserMessages, notifications, emit };
}

describe("Pi adapter full MCP 2026-07-28 + SEP parity", () => {
	let dir: string;
	let prevAgentDir: string | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-mcp-fullspec-"));
		mkdirSync(join(dir, "agent"), { recursive: true });
		mkdirSync(join(dir, "proj"), { recursive: true });
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
		writeFileSync(
			join(dir, "agent", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					srv: {
						command: process.execPath,
						args: [fullSpecFixture],
						exposure: "direct",
					},
				},
			}),
		);
	});

	afterEach(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(dir, { recursive: true, force: true });
	});

	it("1. dynamic mcp_events: subscribes with arguments after startup, handles multiple distinct streams, polls & dedups, and removes terminated streams", async () => {
		const host = createMockPiHost({ cwd: join(dir, "proj") });
		extensionFactory(host.pi);
		await host.emit("session_start", {});
		await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });

		try {
			const mcpEvents = host.tools.get("mcp_events");
			expect(mcpEvents).toBeDefined();

			// List events
			const listed = await mcpEvents!.execute("e1", { action: "list", server: "srv" }, undefined, undefined, host.ctx);
			expect(JSON.stringify(listed.structuredContent)).toContain("roger.mail");

			// Subscribe two distinct parameterized streams on the same event name
			await mcpEvents!.execute(
				"e2",
				{ action: "subscribe", server: "srv", name: "roger.mail", arguments: { session: "rw_123" } },
				undefined,
				undefined,
				host.ctx,
			);
			await mcpEvents!.execute(
				"e3",
				{ action: "subscribe", server: "srv", name: "roger.mail", arguments: { session: "rw_456" } },
				undefined,
				undefined,
				host.ctx,
			);

			// Idempotent repeat subscribe
			await mcpEvents!.execute(
				"e4",
				{ action: "subscribe", server: "srv", name: "roger.mail", arguments: { session: "rw_123" } },
				undefined,
				undefined,
				host.ctx,
			);

			const subs1 = await mcpEvents!.execute("e5", { action: "subscriptions", server: "srv" }, undefined, undefined, host.ctx);
			expect((subs1.structuredContent as { subscriptions: unknown[] }).subscriptions).toHaveLength(2);

			// Trigger push only to rw_123
			await host.tools.get("mcp__srv__trigger_push")!.execute(
				"t1",
				{ session: "rw_123", eventId: "ev-1", body: "HELLO_RW123" },
				undefined,
				undefined,
				host.ctx,
			);

			const deadline = Date.now() + 2_500;
			while (Date.now() < deadline && host.sentMessages.length < 1) {
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(host.sentMessages).toHaveLength(1);
			expect(String(host.sentMessages[0].message.content)).toContain("HELLO_RW123");

			// Poll events/poll explicitly with arguments
			const polled = await mcpEvents!.execute(
				"e6",
				{ action: "poll", server: "srv", name: "roger.mail", arguments: { session: "rw_123" } },
				undefined,
				undefined,
				host.ctx,
			);
			expect(JSON.stringify(polled.structuredContent)).toContain("POLLED_MSG");

			// Terminate rw_456 from server -> should remove rw_456 from active subscriptions
			await host.tools.get("mcp__srv__trigger_push")!.execute(
				"t2",
				{ session: "rw_456", eventId: "term-1", body: "bye", terminate: true },
				undefined,
				undefined,
				host.ctx,
			);
			const termDeadline = Date.now() + 2_500;
			while (Date.now() < termDeadline) {
				const s = await mcpEvents!.execute("e7", { action: "subscriptions", server: "srv" }, undefined, undefined, host.ctx);
				if ((s.structuredContent as { subscriptions: unknown[] }).subscriptions.length === 1) break;
				await new Promise((r) => setTimeout(r, 20));
			}
			const subsAfterTerm = await mcpEvents!.execute("e8", { action: "subscriptions", server: "srv" }, undefined, undefined, host.ctx);
			expect((subsAfterTerm.structuredContent as { subscriptions: unknown[] }).subscriptions).toHaveLength(1);

			// Unsubscribe rw_123 explicitly
			await mcpEvents!.execute(
				"e9",
				{ action: "unsubscribe", server: "srv", name: "roger.mail", arguments: { session: "rw_123" } },
				undefined,
				undefined,
				host.ctx,
			);
			const subsEnd = await mcpEvents!.execute("e10", { action: "subscriptions", server: "srv" }, undefined, undefined, host.ctx);
			expect((subsEnd.structuredContent as { subscriptions: unknown[] }).subscriptions).toHaveLength(0);
		} finally {
			await host.emit("session_shutdown", {});
		}
	}, 15_000);

	it("2. prompts, completion/complete, /mcp prompt delivery, and prompt list_changed refresh", async () => {
		const host = createMockPiHost({ cwd: join(dir, "proj") });
		extensionFactory(host.pi);
		await host.emit("session_start", {});
		await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });

		try {
			const mcpPrompts = host.tools.get("mcp_prompts");
			expect(mcpPrompts).toBeDefined();

			const listed = await mcpPrompts!.execute("p1", { action: "list", server: "srv" }, undefined, undefined, host.ctx);
			expect(JSON.stringify(listed.structuredContent)).toContain("review_v1");

			const completed = await mcpPrompts!.execute(
				"p2",
				{
					action: "complete",
					server: "srv",
					refType: "prompt",
					name: "review_v1",
					argumentName: "lang",
					argumentValue: "type",
				},
				undefined,
				undefined,
				host.ctx,
			);
			expect((completed.structuredContent as { values: string[] }).values).toEqual(["typescript"]);

			// /mcp prompt delivers rendered user message instead of raw JSON notify
			await host.commands.get("mcp")!.handler("prompt srv review_v1 {\"lang\":\"rust\"}", host.ctx);
			expect(host.sentUserMessages.length).toBe(1);
			expect(JSON.stringify(host.sentUserMessages[0].content)).toContain("Review rust (v1)");
		} finally {
			await host.emit("session_shutdown", {});
		}
	}, 15_000);

	it("3. templates pagination, resource subscriptions, ResultCache hit + notification invalidation, and directoryRead skills", async () => {
		const host = createMockPiHost({ cwd: join(dir, "proj") });
		extensionFactory(host.pi);
		await host.emit("session_start", {});
		await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });

		try {
			// Paginates all template pages when server is omitted
			const allTemplates = await host.tools.get("list_mcp_resource_templates")!.execute("rt1", {}, undefined, undefined, host.ctx);
			const tplStr = JSON.stringify(allTemplates.structuredContent);
			expect(tplStr).toContain("file:///p1/{id}");
			expect(tplStr).toContain("file:///p2/{id}");

			// ResultCache caches resources/read within ttlMs
			const r1 = await host.tools.get("read_mcp_resource")!.execute("rr1", { server: "srv", uri: "file:///live.txt" }, undefined, undefined, host.ctx);
			expect(r1.content[0]).toEqual({ type: "text", text: "initial resource v1" });
			const r2 = await host.tools.get("read_mcp_resource")!.execute("rr2", { server: "srv", uri: "file:///live.txt" }, undefined, undefined, host.ctx);
			expect(r2.content[0]).toEqual({ type: "text", text: "initial resource v1" });

			const c1 = await host.tools.get("mcp__srv__read_count")!.execute("rc1", {}, undefined, undefined, host.ctx);
			expect((c1.structuredContent as { structuredContent: { count: number } }).structuredContent.count).toBe(1);

			// Resource subscription over subscriptions/listen even when tools.listChanged is false!
			const subTool = host.tools.get("subscribe_mcp_resource");
			expect(subTool).toBeDefined();
			await subTool!.execute("rs1", { server: "srv", uri: "file:///live.txt" }, undefined, undefined, host.ctx);

			// Bump resource -> triggers notifications/resources/updated -> invalidates ResultCache + wakes turn
			await host.tools.get("mcp__srv__bump_resource")!.execute(
				"br1",
				{ uri: "file:///live.txt", text: "updated resource v2" },
				undefined,
				undefined,
				host.ctx,
			);
			const deadline = Date.now() + 2_500;
			while (Date.now() < deadline && host.sentMessages.length < 1) {
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(host.sentMessages.some((m) => m.message.customType === "mcp-resource-updated")).toBe(true);

			// Next read sees fresh v2
			const r3 = await host.tools.get("read_mcp_resource")!.execute("rr3", { server: "srv", uri: "file:///live.txt" }, undefined, undefined, host.ctx);
			expect(r3.content[0]).toEqual({ type: "text", text: "updated resource v2" });

			// Prompts list_changed also refreshed prompts!
			const listedPrompts = await host.tools.get("mcp_prompts")!.execute("p3", { action: "list", server: "srv" }, undefined, undefined, host.ctx);
			expect(JSON.stringify(listedPrompts.structuredContent)).toContain("review_v2");

			// SEP-2640 directoryRead
			const dirTool = host.tools.get("read_mcp_skill_directory");
			expect(dirTool).toBeDefined();
			const dirRes = await dirTool!.execute(
				"sd1",
				{ server: "srv", skillUri: "skill://demo/SKILL.md", dirUri: "skill://demo" },
				undefined,
				undefined,
				host.ctx,
			);
			expect((dirRes.structuredContent as { uris: string[] }).uris).toEqual([
				"skill://demo/SKILL.md",
				"skill://demo/guide.md",
			]);
		} finally {
			await host.emit("session_shutdown", {});
		}
	}, 15_000);

	it("4. typed form elicitation, outputSchema validation, decline passthrough, and tasks update with elicitation", async () => {
		const host = createMockPiHost({ cwd: join(dir, "proj") });
		extensionFactory(host.pi);
		await host.emit("session_start", {});
		await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });

		try {
			// Typed form elicitation (boolean/integer/enum) + valid outputSchema
			const okRes = await host.tools.get("mcp__srv__typed_form")!.execute("tf1", {}, undefined, undefined, host.ctx);
			expect(okRes.details).toMatchObject({ validation: "valid" });
			expect((okRes.structuredContent as { structuredContent: unknown }).structuredContent).toEqual({
				action: "accept",
				count: 42,
				enabled: true,
			});

			// outputSchema mismatch reported in details.validation
			const badOut = await host.tools.get("mcp__srv__typed_form")!.execute("tf2", { failOutput: true }, undefined, undefined, host.ctx);
			expect(badOut.details).toMatchObject({ validation: "invalid" });

			// Input task -> notifications/tasks + update_mcp_task without explicit inputResponses uses UI elicitation
			const taskStart = await host.tools.get("mcp__srv__input_task")!.execute("it1", {}, undefined, undefined, host.ctx);
			expect(taskStart.structuredContent).toEqual({ taskId: "t-input", status: "working" });
			await new Promise((r) => setTimeout(r, 80));
			const updated = await host.tools.get("update_mcp_task")!.execute(
				"ut1",
				{ server: "srv", taskId: "t-input" },
				undefined,
				undefined,
				host.ctx,
			);
			expect(updated.structuredContent).toMatchObject({
				taskId: "t-input",
				status: "completed",
				result: { approved: true },
			});
		} finally {
			await host.emit("session_shutdown", {});
		}
	}, 15_000);

	it("5. user decline on elicitation sends { action: 'decline' } to server instead of throwing locally", async () => {
		const host = createMockPiHost({
			cwd: join(dir, "proj"),
			uiOverrides: { confirm: async () => false },
		});
		extensionFactory(host.pi);
		await host.emit("session_start", {});
		await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });

		try {
			const res = await host.tools.get("mcp__srv__typed_form")!.execute("tf3", {}, undefined, undefined, host.ctx);
			expect(res.content[0]).toEqual({ type: "text", text: "user decline" });
		} finally {
			await host.emit("session_shutdown", {});
		}
	}, 15_000);
});
