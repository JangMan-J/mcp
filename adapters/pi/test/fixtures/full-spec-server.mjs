#!/usr/bin/env node
/** Full MCP 2026-07-28 + SEP-3415/2663/2640 stdio fixture for adapter parity tests. */
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

const skillMd = "---\nname: demo-skill\ndescription: Demo remote skill\n---\n# Demo\nUse carefully.\n";
const skillGuide = "Supporting guide text.\n";
const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");

let promptVersion = 1;
let resourceText = "initial resource v1";
let resourceReadCount = 0;
let listenSubId = null;
const subscribedUris = new Set();
const activeEventStreams = new Map(); // streamKey -> { id, name, args }
const polledEvents = [
	{
		name: "roger.mail",
		eventId: "poll-only-1",
		timestamp: "2026-12-01T12:00:00.000Z",
		cursor: "r-10",
		data: { from: "carbonman", body: "POLLED_MSG", session: "rw_123" },
	},
];

rl.on("line", (line) => {
	if (!line.trim()) return;
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (msg.id === undefined || msg.method === undefined) return;
	const result = (value) => send({ jsonrpc: "2.0", id: msg.id, result: value });
	const error = (code, message) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

	switch (msg.method) {
		case "server/discover":
			return result({
				resultType: "complete",
				cacheScope: "public",
				ttlMs: 60_000,
				supportedVersions: ["2026-07-28"],
				capabilities: {
					// NOTE: tools.listChanged intentionally false to test subscriptions/listen opening for resources/prompts/tasks!
					tools: { listChanged: false },
					resources: { listChanged: true, subscribe: true },
					prompts: { listChanged: true },
					completions: {},
					extensions: {
						"io.modelcontextprotocol/events": { revision: "2026-07-28" },
						"io.modelcontextprotocol/tasks": { revision: "2026-07-28" },
						"io.modelcontextprotocol/skills": { revision: "2026-10-30", directoryRead: true },
					},
				},
				instructions: "Full-spec 2026-07-28 test fixture.",
			});

		case "tools/list":
			return result({
				resultType: "complete",
				cacheScope: "public",
				ttlMs: 60_000,
				tools: [
					{
						name: "typed_form",
						description: "Multi-field typed elicitation + outputSchema validation",
						inputSchema: { type: "object", properties: { failOutput: { type: "boolean" } } },
						outputSchema: {
							type: "object",
							properties: {
								action: { type: "string" },
								count: { type: "integer" },
								enabled: { type: "boolean" },
							},
							required: ["action"],
						},
					},
					{
						name: "trigger_push",
						description: "Push an event to matching roger.mail stream(s)",
						inputSchema: {
							type: "object",
							properties: {
								session: { type: "string" },
								eventId: { type: "string" },
								body: { type: "string" },
								terminate: { type: "boolean" },
							},
							required: ["eventId", "body"],
						},
					},
					{
						name: "bump_resource",
						description: "Update resource text and emit notifications/resources/updated + prompts/list_changed",
						inputSchema: {
							type: "object",
							properties: {
								uri: { type: "string" },
								text: { type: "string" },
							},
							required: ["uri", "text"],
						},
					},
					{
						name: "read_count",
						description: "Return how many times resources/read ran over the wire",
						inputSchema: { type: "object", properties: {} },
					},
					{
						name: "input_task",
						description: "Start a task that enters input_required",
						inputSchema: { type: "object", properties: {} },
					},
				],
			});

		case "tools/call": {
			const { name, arguments: args = {} } = msg.params ?? {};
			if (name === "typed_form") {
				if (!msg.params?.inputResponses) {
					return result({
						resultType: "input_required",
						requestState: "round-1",
						inputRequests: {
							form1: {
								method: "elicitation/create",
								params: {
									mode: "form",
									message: "Configure options",
									requestedSchema: {
										type: "object",
										properties: {
											enabled: { type: "boolean" },
											count: { type: "integer" },
											env: { type: "string", enum: ["dev", "prod"] },
										},
										required: ["enabled", "count", "env"],
									},
								},
							},
						},
					});
				}
				const resp = msg.params.inputResponses.form1;
				if (resp?.action !== "accept") {
					return result({
						resultType: "complete",
						content: [{ type: "text", text: `user ${resp?.action}` }],
						structuredContent: { action: String(resp?.action ?? "unknown") },
					});
				}
				if (args.failOutput) {
					return result({
						resultType: "complete",
						content: [{ type: "text", text: "bad output" }],
						structuredContent: { action: 123 },
					});
				}
				return result({
					resultType: "complete",
					content: [{ type: "text", text: JSON.stringify(resp.content) }],
					structuredContent: {
						action: "accept",
						count: resp.content.count,
						enabled: resp.content.enabled,
					},
				});
			}

			if (name === "trigger_push") {
				for (const [key, sub] of activeEventStreams) {
					if (sub.name !== "roger.mail") continue;
					if (args.session && sub.args?.session !== args.session) continue;
					if (args.terminate) {
						send({
							jsonrpc: "2.0",
							method: "notifications/events/terminated",
							params: {
								error: { code: -32000, message: "session ended" },
								_meta: { "io.modelcontextprotocol/subscriptionId": sub.id },
							},
						});
						activeEventStreams.delete(key);
					} else {
						send({
							jsonrpc: "2.0",
							method: "notifications/events/event",
							params: {
								name: "roger.mail",
								eventId: String(args.eventId),
								timestamp: "2026-12-01T12:01:00.000Z",
								cursor: `c-${args.eventId}`,
								data: { session: sub.args?.session ?? null, body: String(args.body) },
								_meta: { "io.modelcontextprotocol/subscriptionId": sub.id },
							},
						});
					}
				}
				return result({ resultType: "complete", content: [{ type: "text", text: "ok" }] });
			}

			if (name === "bump_resource") {
				resourceText = String(args.text);
				promptVersion++;
				if (listenSubId !== null) {
					if (subscribedUris.has(args.uri)) {
						send({
							jsonrpc: "2.0",
							method: "notifications/resources/updated",
							params: {
								uri: args.uri,
								_meta: { "io.modelcontextprotocol/subscriptionId": listenSubId },
							},
						});
					}
					send({
						jsonrpc: "2.0",
						method: "notifications/prompts/list_changed",
						params: { _meta: { "io.modelcontextprotocol/subscriptionId": listenSubId } },
					});
				}
				return result({ resultType: "complete", content: [{ type: "text", text: "bumped" }] });
			}

			if (name === "read_count") {
				return result({
					resultType: "complete",
					content: [{ type: "text", text: String(resourceReadCount) }],
					structuredContent: { count: resourceReadCount },
				});
			}

			if (name === "input_task") {
				if (listenSubId !== null) {
					setTimeout(() => {
						send({
							jsonrpc: "2.0",
							method: "notifications/tasks",
							params: {
								taskId: "t-input",
								status: "input_required",
								inputRequests: {
									answer: {
										method: "elicitation/create",
										params: {
											mode: "form",
											message: "Task needs approval",
											requestedSchema: {
												type: "object",
												properties: { ok: { type: "boolean" } },
												required: ["ok"],
											},
										},
									},
								},
								_meta: { "io.modelcontextprotocol/subscriptionId": listenSubId },
							},
						});
					}, 20);
				}
				return result({ resultType: "task", taskId: "t-input", status: "working" });
			}

			return error(-32602, `unknown tool: ${name}`);
		}

		case "events/list":
			return result({
				resultType: "complete",
				events: [
					{ name: "roger.mail", delivery: ["push", "poll"] },
					{ name: "roger.board", delivery: ["push"] },
				],
			});

		case "events/poll": {
			const session = msg.params?.arguments?.session;
			if (!session) return error(-32602, "expected arguments.session");
			const cursor = msg.params?.cursor;
			const fresh = cursor === "r-10" ? [] : polledEvents;
			return result({
				resultType: "complete",
				events: fresh,
				cursor: "r-10",
				hasMore: false,
				truncated: false,
			});
		}

		case "events/stream": {
			const subName = msg.params?.name;
			const subArgs = msg.params?.arguments ?? {};
			if (subName === "roger.mail" && typeof subArgs.session !== "string") {
				return error(-32602, "expected arguments.session to be a string");
			}
			const key = `${subName}:${JSON.stringify(subArgs)}`;
			activeEventStreams.set(key, { id: msg.id, name: subName, args: subArgs });
			send({
				jsonrpc: "2.0",
				method: "notifications/events/active",
				params: {
					cursor: msg.params?.cursor ?? "c0",
					heartbeatMs: 30_000,
					truncated: Boolean(msg.params?.cursor === "stale"),
					_meta: { "io.modelcontextprotocol/subscriptionId": msg.id },
				},
			});
			return;
		}

		case "resources/list":
			return result({
				resultType: "complete",
				cacheScope: "public",
				ttlMs: 60_000,
				resources: [{ uri: "file:///live.txt", name: "live", mimeType: "text/plain" }],
			});

		case "resources/templates/list": {
			const cursor = msg.params?.cursor;
			if (!cursor) {
				return result({
					resultType: "complete",
					resourceTemplates: [{ uriTemplate: "file:///p1/{id}", name: "p1" }],
					nextCursor: "page2",
				});
			}
			return result({
				resultType: "complete",
				resourceTemplates: [{ uriTemplate: "file:///p2/{id}", name: "p2" }],
			});
		}

		case "resources/read":
			resourceReadCount++;
			return result({
				resultType: "complete",
				cacheScope: "public",
				ttlMs: 60_000,
				contents: [{ uri: msg.params?.uri, text: resourceText, mimeType: "text/plain" }],
			});

		case "prompts/list":
			return result({
				resultType: "complete",
				prompts: [
					{
						name: `review_v${promptVersion}`,
						title: "Review",
						arguments: [{ name: "lang", required: true }],
					},
				],
			});

		case "prompts/get":
			return result({
				resultType: "complete",
				description: "Code review",
				messages: [
					{
						role: "user",
						content: { type: "text", text: `Review ${msg.params?.arguments?.lang ?? "any"} (v${promptVersion})` },
					},
				],
			});

		case "completion/complete":
			return result({
				resultType: "complete",
				completion: {
					values: ["typescript", "rust"].filter((v) =>
						v.startsWith(String(msg.params?.argument?.value ?? "")),
					),
					total: 2,
					hasMore: false,
				},
			});

		case "tasks/get":
			return result({
				resultType: "complete",
				taskId: msg.params?.taskId ?? "t-input",
				status: "input_required",
				inputRequests: {
					answer: {
						method: "elicitation/create",
						params: {
							mode: "form",
							message: "Task needs approval",
							requestedSchema: {
								type: "object",
								properties: { ok: { type: "boolean" } },
								required: ["ok"],
							},
						},
					},
				},
			});

		case "tasks/update":
			return result({
				resultType: "complete",
				taskId: msg.params?.taskId ?? "t-input",
				status: "completed",
				result: { approved: msg.params?.inputResponses?.answer?.content?.ok ?? false },
			});

		case "skills/list":
			return result({
				resultType: "complete",
				skills: [
					{
						uri: "skill://demo/SKILL.md",
						name: "demo-skill",
						description: "Demo remote skill",
						files: [
							{ uri: "skill://demo/SKILL.md", size: Buffer.byteLength(skillMd), sha256: sha256(skillMd) },
							{ uri: "skill://demo/guide.md", size: Buffer.byteLength(skillGuide), sha256: sha256(skillGuide) },
						],
					},
				],
			});

		case "resources/directory/read":
			return result({
				resultType: "complete",
				uris: ["skill://demo/SKILL.md", "skill://demo/guide.md", "skill://demo/unlisted.md"],
			});

		case "subscriptions/listen": {
			listenSubId = msg.id;
			const requested = msg.params?.notifications ?? {};
			for (const u of requested.resourceSubscriptions ?? []) subscribedUris.add(u);
			send({
				jsonrpc: "2.0",
				method: "notifications/subscriptions/acknowledged",
				params: {
					notifications: {
						promptsListChanged: Boolean(requested.promptsListChanged),
						resourcesListChanged: Boolean(requested.resourcesListChanged),
						...(Array.isArray(requested.resourceSubscriptions)
							? { resourceSubscriptions: requested.resourceSubscriptions }
							: {}),
					},
					_meta: { "io.modelcontextprotocol/subscriptionId": msg.id },
				},
			});
			return;
		}

		default:
			return error(-32601, `method not found: ${msg.method}`);
	}
});
