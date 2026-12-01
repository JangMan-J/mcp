/** MRTR + elicitation support using the host's Pi UI. */

import { openSystemBrowser } from "@jangmanj/mcp/auth";
import type { ConsentPort, Outcome } from "@jangmanj/mcp/core";
import {
	elicit,
	type ElicitationOptions,
	type ElicitationPort,
	type FormRequest,
	type UrlConsentRequest,
} from "@jangmanj/mcp/mrtr-cache";
import { normalizeContent, type ToolCallResult } from "@jangmanj/mcp/ops";
import type { ResourceServer } from "./resources.ts";
import type { Ui } from "./pi-api.ts";

interface TitledOption {
	readonly value: string;
	readonly label: string;
}

function titledOptions(schema: Record<string, unknown>): TitledOption[] | undefined {
	if (Array.isArray(schema.enum)) {
		const strings = schema.enum.filter((v): v is string => typeof v === "string");
		if (strings.length === 0) return undefined;
		const names = Array.isArray(schema.enumNames) ? schema.enumNames : undefined;
		return strings.map((v, i) => ({
			value: v,
			label: typeof names?.[i] === "string" ? `${names[i]} (${v})` : v,
		}));
	}
	const list = Array.isArray(schema.oneOf)
		? schema.oneOf
		: Array.isArray(schema.anyOf)
			? schema.anyOf
			: undefined;
	if (!list) return undefined;
	const out: TitledOption[] = [];
	for (const item of list) {
		if (typeof item === "object" && item !== null) {
			const rec = item as Record<string, unknown>;
			if (typeof rec.const === "string") {
				const title = typeof rec.title === "string" ? rec.title : rec.const;
				out.push({ value: rec.const, label: title === rec.const ? rec.const : `${title} (${rec.const})` });
			}
		}
	}
	return out.length > 0 ? out : undefined;
}

function parseFieldValue(
	raw: string,
	schema: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false } {
	const type = schema.type;
	if (type === "boolean") {
		const norm = raw.trim().toLowerCase();
		if (norm === "true" || norm === "yes" || norm === "y" || norm === "1") return { ok: true, value: true };
		if (norm === "false" || norm === "no" || norm === "n" || norm === "0") return { ok: true, value: false };
		return { ok: false };
	}
	if (type === "integer" || type === "number") {
		const trimmed = raw.trim();
		if (trimmed === "") return { ok: false };
		const num = Number(trimmed);
		if (!Number.isFinite(num)) return { ok: false };
		if (type === "integer" && !Number.isInteger(num)) return { ok: false };
		return { ok: true, value: num };
	}
	if (type === "array") {
		const trimmed = raw.trim();
		if (trimmed === "") return { ok: true, value: [] };
		if (trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (Array.isArray(parsed)) return { ok: true, value: parsed };
			} catch {
				return { ok: false };
			}
		}
		return {
			ok: true,
			value: trimmed
				.split(",")
				.map((s) => s.trim())
				.filter((s) => s !== ""),
		};
	}
	return { ok: true, value: raw };
}

function formPort(ui: Ui) {
	return async (request: FormRequest, signal: AbortSignal) => {
		if (!ui.input && !ui.confirm && !ui.select) return { action: "decline" as const };
		const content: Record<string, unknown> = {};
		const properties = (request.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
		const required = new Set(
			Array.isArray(request.schema.required)
				? request.schema.required.filter((r): r is string => typeof r === "string")
				: [],
		);

		for (const [key, schema] of Object.entries(properties)) {
			if (signal.aborted) return { action: "cancel" as const };
			const def = request.defaults[key] ?? schema.default;
			const isRequired = required.has(key);
			const options = titledOptions(schema);

			if (options && ui.select) {
				const selected = await ui.select(`${key}:`, options.map((o) => o.label));
				if (selected === undefined) {
					if (!isRequired) continue;
					return { action: "cancel" as const };
				}
				const match = options.find((o) => o.label === selected || o.value === selected);
				content[key] = match ? match.value : selected;
				continue;
			}

			if (schema.type === "boolean") {
				if (ui.input) {
					const answer = await ui.input(`${key} (true/false):`, def === undefined ? "" : String(def));
					if (answer === undefined) {
						if (!isRequired) continue;
						return { action: "cancel" as const };
					}
					if (answer.trim() === "" && def === undefined && !isRequired) continue;
					const parsed = parseFieldValue(answer, schema);
					if (!parsed.ok) return { action: "cancel" as const };
					content[key] = parsed.value;
					continue;
				}
				if (ui.select) {
					const selected = await ui.select(`${key}:`, ["true", "false"]);
					if (selected === undefined) {
						if (!isRequired) continue;
						return { action: "cancel" as const };
					}
					content[key] = selected === "true";
					continue;
				}
				if (ui.confirm) {
					content[key] = await ui.confirm(key, request.message);
					continue;
				}
			}

			if (ui.input) {
				const answer = await ui.input(`${key}:`, def === undefined ? "" : String(def));
				if (answer === undefined) {
					if (!isRequired) continue;
					return { action: "cancel" as const };
				}
				if (answer === "" && def === undefined && !isRequired) continue;
				const parsed = parseFieldValue(answer, schema);
				if (!parsed.ok) return { action: "cancel" as const };
				content[key] = parsed.value;
			} else if (def !== undefined) {
				content[key] = def;
			} else if (isRequired) {
				return { action: "decline" as const };
			}
		}

		if (ui.confirm) {
			const ok = await ui.confirm(
				`MCP server "${request.serverLabel}" requests information`,
				`${request.message}${request.suspectSensitiveFields.length > 0 ? "\n\nIncludes potentially sensitive fields." : ""}`,
			);
			if (!ok) return { action: "decline" as const };
		}
		if (signal.aborted) return { action: "cancel" as const };
		return { action: "accept" as const, content };
	};
}

function urlPort(ui: Ui, serverLabel: string) {
	return async (request: UrlConsentRequest) => {
		if (!ui.confirm) return "decline" as const;
		const ok = await ui.confirm(
			`MCP server "${serverLabel}" requests authorization`,
			`${request.message}\nOpen ${request.hostHighlight} in your browser?${request.punycodeWarning ? "\nWarning: host contains punycode/IDN." : ""}`,
		);
		return ok ? ("accept" as const) : ("decline" as const);
	};
}

export function elicitationPort(ui: Ui, serverLabel: string): ElicitationPort {
	return {
		form: formPort(ui),
		url: urlPort(ui, serverLabel),
	};
}

export function elicitationOptions(ui: Ui, serverLabel: string): ElicitationOptions {
	return {
		serverLabel,
		port: elicitationPort(ui, serverLabel),
		browser: { open: openSystemBrowser },
	};
}

/** ConsentPort used to declare form/url elicitation capabilities to servers. */
export function consentPort(ui: Ui, serverLabel: string): ConsentPort {
	return {
		request: async (prompt, signal) => {
			if (prompt.kind === "form-elicitation") {
				const result = await formPort(ui)(
					{
						serverLabel,
						message: prompt.message ?? "Input requested",
						schema: prompt.schema ?? { type: "object", properties: {} },
						defaults: {},
						suspectSensitiveFields: [],
						invalidPrevious: false,
					},
					signal,
				);
				return result.action === "accept"
					? { decision: "accept", content: result.content }
					: { decision: result.action };
			}
			const ok = await (ui.confirm?.(
				prompt.kind === "url-elicitation" ? "Open URL?" : "MCP consent",
				prompt.message ?? prompt.url ?? prompt.serverLabel,
			) ?? Promise.resolve(false));
			return ok ? { decision: "accept" } : { decision: "decline" };
		},
	};
}

/** Call a tool directly, fulfilling elicitation/create input requests across MRTR rounds. */
export async function callWithElicitation(
	state: ResourceServer,
	toolName: string,
	params: Record<string, unknown>,
	opts: { signal?: AbortSignal; onProgress?: (p: unknown) => void },
	ui: Ui,
): Promise<Outcome<ToolCallResult>> {
	if (!state.ops) throw new Error(`MCP server "${state.name}" is not connected`);
	const elicOpts = elicitationOptions(ui, state.name);
	let current = params;
	let extra: Record<string, unknown> = {};
	for (let round = 0; round < 8; round++) {
		const raw = await state.client!.request(
			"tools/call",
			{
				name: toolName,
				arguments: current,
				...extra,
			},
			{
				mrtr: "manual",
				...(opts.signal !== undefined ? { signal: opts.signal } : {}),
				...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
			},
		);
		if (raw.kind === "ok") {
			const value = raw.value as Record<string, unknown>;
			return {
				kind: "ok",
				value: {
					raw: value,
					content: normalizeContent(value.content),
					...(value.structuredContent !== undefined ? { structuredContent: value.structuredContent } : {}),
					validation: { status: "skipped" },
				},
				meta: raw.meta,
			};
		}
		if (raw.kind !== "mrtr-interim") return raw as Outcome<ToolCallResult>;
		const responses: Record<string, unknown> = {};
		for (const [key, request] of Object.entries(raw.inputRequests ?? {})) {
			const req = request as { method?: string; params?: Record<string, unknown> };
			if (req.method !== "elicitation/create" || !req.params) {
				throw new Error(`unsupported MRTR input request: ${req.method ?? "unknown"}`);
			}
			const result = await elicit(req.params, elicOpts, opts.signal ?? new AbortController().signal);
			responses[key] = {
				action: result.action,
				...(result.content !== undefined ? { content: result.content } : {}),
			};
		}
		extra = {
			inputResponses: responses,
			...(raw.requestState !== undefined ? { requestState: raw.requestState } : {}),
		};
	}
	throw new Error("too many MRTR rounds");
}
