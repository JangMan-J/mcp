/** MCP 2026-07-28 Prompts & Argument Completion tools (`prompts/list`, `prompts/get`, `completion/complete`). */

import type { Ops } from "@jangmanj/mcp/ops";
import type { Exposure } from "./config.ts";
import { convertBlocksOffloaded } from "./content-offloaded.ts";
import type { ExtensionAPI, PiContent, ToolExposure, ToolResult } from "./pi-api.ts";
import { offloadText } from "./result-files.ts";

export const PROMPT_TOOL_NAMES = ["mcp_prompts"] as const;

export interface PromptServer {
	readonly name: string;
	readonly status: string;
	readonly enabled?: boolean;
	readonly ops?: Ops | undefined;
	readonly capabilities?: Record<string, unknown> | undefined;
}

export function hasPrompts(state: PromptServer): boolean {
	return typeof state.capabilities?.prompts === "object" && state.capabilities.prompts !== null;
}

function exposureRank(e: Exposure): number {
	return e === "direct" ? 3 : e === "codemode" ? 2 : e === "deferred" ? 1 : 0;
}

function toPiExposure(e: Exposure): ToolExposure {
	return e === "codemode" ? "deferred" : e;
}

export function widestPromptExposure(
	states: readonly PromptServer[],
	exposures: ReadonlyMap<string, Exposure>,
): Exposure {
	let best: Exposure = "hidden";
	for (const state of states) {
		if (state.status !== "connected" || state.enabled === false || !hasPrompts(state)) continue;
		const e = exposures.get(state.name) ?? "codemode";
		if (exposureRank(e) > exposureRank(best)) best = e;
	}
	return best;
}

async function jsonResult(value: unknown): Promise<ToolResult> {
	const offloaded = await offloadText(JSON.stringify(value, null, 2));
	return {
		content: [{ type: "text", text: offloaded.text }],
		details: offloaded.filePath !== undefined ? { fullTextPath: offloaded.filePath } : {},
		structuredContent: value,
	};
}

export async function renderPromptToPiContent(promptResult: {
	description?: string;
	messages: ReadonlyArray<{ role: string; content: Parameters<typeof convertBlocksOffloaded>[0][number] }>;
}): Promise<PiContent[]> {
	const out: PiContent[] = [];
	if (promptResult.description) {
		out.push({ type: "text", text: promptResult.description });
	}
	for (const msg of promptResult.messages) {
		const converted = await convertBlocksOffloaded([msg.content]);
		for (const block of converted) {
			if (block.type === "text") {
				out.push({ type: "text", text: msg.role ? `[${msg.role}] ${block.text}` : block.text });
			} else {
				out.push(block);
			}
		}
	}
	if (out.length === 0) out.push({ type: "text", text: "(empty prompt)" });
	return out;
}

export class PromptTools {
	readonly #pi: ExtensionAPI;
	readonly #states: () => PromptServer[];
	readonly #exposures: ReadonlyMap<string, Exposure>;
	#lastExposure: Exposure | undefined;

	constructor(
		pi: ExtensionAPI,
		states: () => PromptServer[],
		exposures: ReadonlyMap<string, Exposure>,
	) {
		this.#pi = pi;
		this.#states = states;
		this.#exposures = exposures;
	}

	ensure(): void {
		const next = widestPromptExposure(this.#states(), this.#exposures);
		if (next === this.#lastExposure || (this.#lastExposure === undefined && next === "hidden")) return;
		const wasDirect = this.#lastExposure === "direct";
		this.#lastExposure = next;
		const exposure = toPiExposure(next);

		this.#pi.registerTool({
			name: "mcp_prompts",
			label: "MCP Prompts",
			description:
				"List MCP prompt templates, resolve a prompt with arguments, or auto-complete prompt/resource arguments (completion/complete).",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["list", "get", "complete"] },
					server: { type: "string" },
					cursor: { type: "string" },
					name: { type: "string", description: "Prompt name (for get or refType=prompt completion)" },
					arguments: { type: "object", description: "Prompt string arguments" },
					refType: { type: "string", enum: ["prompt", "resource"] },
					uri: { type: "string", description: "Resource URI template for refType=resource completion" },
					argumentName: { type: "string" },
					argumentValue: { type: "string" },
					contextArguments: { type: "object" },
				},
				required: ["action"],
			},
			exposure,
			annotations: { readOnlyHint: true },
			execute: (_id, params) => this.execute(params),
		});

		if (wasDirect && exposure !== "direct") {
			const drop = new Set<string>(PROMPT_TOOL_NAMES);
			this.#pi.setActiveTools(this.#pi.getActiveTools().filter((n) => !drop.has(n)));
		}
	}

	private server(name: string): PromptServer & { ops: Ops } {
		const state = this.#states().find((s) => s.name === name);
		if (!state?.ops || state.status !== "connected" || state.enabled === false) {
			throw new Error(`MCP server "${name}" is not connected`);
		}
		return state as PromptServer & { ops: Ops };
	}

	private async execute(params: Record<string, unknown>): Promise<ToolResult> {
		const action = String(params.action ?? "");
		switch (action) {
			case "list": {
				const server = params.server;
				const cursor = params.cursor;
				if (typeof server === "string") {
					const state = this.server(server);
					const out =
						typeof cursor === "string"
							? await state.ops.prompts.list({ cursor })
							: await state.ops.prompts.listAll();
					if (out.kind !== "ok") throw new Error(`prompts/list failed: ${out.kind}`);
					const prompts = "prompts" in out.value ? out.value.prompts : out.value.items;
					return jsonResult({
						server,
						prompts: prompts.map((p) => {
							const copy: Record<string, unknown> = { server, ...p };
							delete copy.icons;
							return copy;
						}),
						...("nextCursor" in out.value && out.value.nextCursor !== undefined
							? { nextCursor: out.value.nextCursor }
							: {}),
					});
				}
				const prompts: unknown[] = [];
				for (const s of this.#states()) {
					if (s.status !== "connected" || s.enabled === false || !s.ops || !hasPrompts(s)) continue;
					const out = await s.ops.prompts.listAll();
					if (out.kind !== "ok") continue;
					for (const p of out.value.items) {
						const copy: Record<string, unknown> = { server: s.name, ...p };
						delete copy.icons;
						prompts.push(copy);
					}
				}
				return jsonResult({ prompts });
			}
			case "get": {
				if (typeof params.server !== "string" || typeof params.name !== "string") {
					throw new Error('mcp_prompts action "get" requires server and name');
				}
				const state = this.server(params.server);
				const rawArgs =
					typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
						? Object.fromEntries(
								Object.entries(params.arguments as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
							)
						: undefined;
				const out = await state.ops.prompts.get(params.name, rawArgs);
				if (out.kind !== "ok") throw new Error(`prompts/get failed: ${out.kind}`);
				const content = await renderPromptToPiContent(out.value);
				return {
					content,
					details: { server: state.name, name: params.name },
					structuredContent: {
						server: state.name,
						name: params.name,
						...(out.value.description !== undefined ? { description: out.value.description } : {}),
						messages: out.value.messages,
					},
				};
			}
			case "complete": {
				if (typeof params.server !== "string" || typeof params.argumentName !== "string") {
					throw new Error('mcp_prompts action "complete" requires server and argumentName');
				}
				const state = this.server(params.server);
				const refType = params.refType === "resource" ? "resource" : "prompt";
				const ref =
					refType === "resource"
						? { type: "ref/resource" as const, uri: String(params.uri ?? "") }
						: { type: "ref/prompt" as const, name: String(params.name ?? "") };
				if ((ref.type === "ref/resource" && !ref.uri) || (ref.type === "ref/prompt" && !ref.name)) {
					throw new Error(
						refType === "resource"
							? 'mcp_prompts completion with refType="resource" requires uri'
							: 'mcp_prompts completion with refType="prompt" requires name',
					);
				}
				const ctxArgs =
					typeof params.contextArguments === "object" &&
					params.contextArguments !== null &&
					!Array.isArray(params.contextArguments)
						? Object.fromEntries(
								Object.entries(params.contextArguments as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
							)
						: undefined;
				const out = await state.ops.completion.latestWins(
					`${state.name}:${refType}:${ref.type === "ref/prompt" ? ref.name : ref.uri}:${params.argumentName}`,
					{
						ref,
						argument: { name: params.argumentName, value: String(params.argumentValue ?? "") },
						...(ctxArgs ? { context: { arguments: ctxArgs } } : {}),
					},
				);
				if (out.kind !== "ok") throw new Error(`completion/complete failed: ${out.kind}`);
				return jsonResult({ server: state.name, ...out.value });
			}
			default:
				throw new Error(`Unknown mcp_prompts action "${action}"`);
		}
	}
}
