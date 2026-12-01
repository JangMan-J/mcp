/**
 * SEP-3415 push/poll event wiring and dynamic `mcp_events` tool for the Pi MCP bridge.
 *
 * Subscribes to server-advertised `events/list` streams matching `subscribe` config or
 * runtime `mcp_events` calls, supports multiple parameterized `(name, arguments)` streams
 * per server, deduplicates `eventId`s, carries `cursor` across stream reconnects, handles
 * `notifications/events/terminated` and gap markers, and wakes Pi via `pi.sendMessage()`.
 */

import type { McpClient } from "@jangmanj/mcp/core";
import {
	EVENTS_EXTENSION_ID,
	EventsClient,
	type EventsExtension,
	type PushMessage,
} from "@jangmanj/mcp/ext-events";
import type { Exposure } from "./config.ts";
import type { EventDeliveryMode, ExtensionAPI, McpSubscriptionSpecEntry, ToolExposure, ToolResult } from "./pi-api.ts";
import { offloadText } from "./result-files.ts";

export const EVENT_TOOL_NAMES = ["mcp_events"] as const;

export interface McpEvent {
	readonly server: string;
	readonly name: string;
	readonly eventId: string;
	readonly timestamp: string;
	readonly data: unknown;
}

export type McpSubscribeItem = string | McpSubscriptionSpecEntry;

export interface EventDescriptor {
	readonly name: string;
	readonly description?: string;
	readonly delivery: readonly string[];
	readonly raw: Record<string, unknown>;
}

export interface ActiveEventSubscription {
	readonly id: number;
	readonly server: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
	readonly mode: "push" | "poll";
	readonly eventDelivery?: EventDeliveryMode;
	readonly cursor: string | null;
	readonly lastError?: string;
}

export interface EventSubscribeRequest {
	readonly name: string;
	readonly arguments?: Record<string, unknown>;
	readonly cursor?: string | null;
	readonly delivery?: "push" | "poll";
	readonly eventDelivery?: EventDeliveryMode;
	readonly maxAgeMs?: number;
	readonly heartbeatMs?: number;
	readonly holdSettle?: boolean;
}

const DATA_LIMIT = 16 * 1024;
const TRUNCATED = "…(truncated)";
const MAX_SEEN_EVENT_IDS = 4_096;

function escapeAttr(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

/** Canonical JSON string with sorted keys so identical argument objects share one key. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) {
		return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function eventSubKey(name: string, args: Record<string, unknown> = {}): string {
	return `${name}\0${canonicalJson(args)}`;
}

export function formatMcpEvent(event: McpEvent): string {
	let data = JSON.stringify(event.data, null, 2) ?? "null";
	if (Buffer.byteLength(data) > DATA_LIMIT) {
		const bytes = Buffer.from(data);
		let end = DATA_LIMIT - Buffer.byteLength(TRUNCATED);
		while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
		data = bytes.subarray(0, end).toString("utf8") + TRUNCATED;
	}
	return `<mcp_event server="${escapeAttr(event.server)}" name="${escapeAttr(event.name)}" event_id="${escapeAttr(event.eventId)}" timestamp="${escapeAttr(event.timestamp)}">\n${data}\n</mcp_event>`;
}

export function formatMcpEventGap(server: string, name: string): string {
	return `<mcp_event_gap server="${escapeAttr(server)}" name="${escapeAttr(name)}" truncated="true">\ngap: events before this point may have been missed (truncated)\n</mcp_event_gap>`;
}

function patternMatches(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
	return name === pattern;
}

export function matchSubscription(
	name: string,
	subscribe: boolean | readonly McpSubscribeItem[] | undefined,
): McpSubscriptionSpecEntry | undefined {
	return matchAllSubscriptions(name, subscribe)[0];
}

export function matchAllSubscriptions(
	name: string,
	subscribe: boolean | readonly McpSubscribeItem[] | undefined,
): McpSubscriptionSpecEntry[] {
	if (subscribe === undefined || subscribe === false) return [];
	if (subscribe === true) return [{ name }];
	const out: McpSubscriptionSpecEntry[] = [];
	for (const item of subscribe) {
		if (typeof item === "string") {
			if (patternMatches(name, item)) out.push({ name });
		} else if (patternMatches(name, item.name)) {
			out.push({ ...item, name });
		}
	}
	return out;
}

function rememberEventId(seen: Set<string>, key: string): boolean {
	if (seen.has(key)) return false;
	seen.add(key);
	while (seen.size > MAX_SEEN_EVENT_IDS) {
		const oldest = seen.values().next().value;
		if (oldest === undefined) break;
		seen.delete(oldest);
	}
	return true;
}

export interface ServerEventsOptions {
	readonly serverName: string;
	readonly client: McpClient;
	readonly extension: EventsExtension;
	readonly peerCapabilities: () => unknown;
	/** Session-scoped cursor map (`<server>:<subKey> -> cursor`) surviving reconnects. */
	readonly cursors: Map<string, string>;
	/** Session-scoped bounded dedup set (`<server>:<eventId>`) surviving reconnects. */
	readonly seenEventIds: Set<string>;
	deliver(
		text: string,
		event: McpEvent,
		deliveryOverride?: EventDeliveryMode,
	): Promise<void> | void;
	onDiagnostic?(message: string): void;
	onTerminated?(sub: ActiveEventSubscription, error: unknown): void;
}

interface InternalSub {
	readonly id: number;
	readonly key: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
	readonly mode: "push" | "poll";
	readonly eventDelivery?: EventDeliveryMode;
	readonly maxAgeMs?: number;
	readonly heartbeatMs?: number;
	cursor: string | null;
	lastError?: string;
	stop: () => void;
}

export interface PiMcpEventsHandle {
	readonly supported: boolean;
	readonly subscribed: readonly string[];
	readonly advertised: readonly string[];
	list(cursor?: string): Promise<{ events: EventDescriptor[]; nextCursor?: string }>;
	listAll(): Promise<EventDescriptor[]>;
	subscribe(req: EventSubscribeRequest): Promise<{ status: "subscribed" | "already_subscribed"; subscription: ActiveEventSubscription }>;
	unsubscribe(target: { name: string; arguments?: Record<string, unknown> } | { id: number }): boolean;
	subscriptions(): ActiveEventSubscription[];
	poll(req: {
		name: string;
		arguments?: Record<string, unknown>;
		cursor?: string;
		maxAgeMs?: number;
		maxEvents?: number;
	}): Promise<{
		events: McpEvent[];
		cursor: string | null;
		truncated: boolean;
		hasMore: boolean;
		nextPollMs?: number;
	}>;
	close(): Promise<void>;
}

export class ServerEventsManager implements PiMcpEventsHandle {
	readonly #opts: ServerEventsOptions;
	readonly #subsByKey = new Map<string, InternalSub>();
	readonly #pendingByStreamId = new Map<number, { key: string; spec: EventSubscribeRequest }>();
	readonly #events: EventsClient;
	#advertised: EventDescriptor[] = [];
	#supported = false;
	#chain = Promise.resolve();
	#closed = false;

	constructor(options: ServerEventsOptions) {
		this.#opts = options;
		this.#events = new EventsClient({
			extension: options.extension,
			peerCapabilities: options.peerCapabilities,
			request: (method, params, opts) => options.client.request(method, params, opts),
			openStream: (method, params, opts) => {
				const subName = typeof params.name === "string" ? params.name : "";
				const subArgs =
					typeof params.arguments === "object" && params.arguments !== null
						? (params.arguments as Record<string, unknown>)
						: {};
				const key = eventSubKey(subName, subArgs);
				const cursorKey = `${options.serverName}:${key}`;
				const activeSub = this.#subsByKey.get(key);
				const pending = [...this.#pendingByStreamId.values()].find((p) => p.key === key);
				const spec = pending?.spec ?? activeSub;
				const liveCursor =
					typeof params.cursor === "string" && params.cursor.length > 0 ? params.cursor : undefined;
				const storedCursor = !liveCursor ? options.cursors.get(cursorKey) : undefined;
				const effectiveCursor = liveCursor ?? storedCursor;
				const stream = options.client.openStream(
					method,
					{
						...params,
						...(effectiveCursor ? { cursor: effectiveCursor } : {}),
						...(spec?.maxAgeMs !== undefined ? { maxAgeMs: spec.maxAgeMs } : {}),
						heartbeatMs: spec?.heartbeatMs ?? 30_000,
					},
					{ ...opts, stream: true, timeoutMs: 0 },
				);
				void stream.done.then((out) => {
					if (out.kind === "jsonrpc-error") {
						const msg = `events/stream ${subName} failed (${out.code}): ${out.message}`;
						const sub = this.#subsByKey.get(key);
						if (sub) sub.lastError = msg;
						options.onDiagnostic?.(msg);
						if (out.code === -32601 || out.code === -32602) {
							this.#removeSub(key);
						}
					} else if (out.kind === "protocol-violation") {
						const msg = `events/stream ${subName} protocol violation`;
						const sub = this.#subsByKey.get(key);
						if (sub) sub.lastError = msg;
						options.onDiagnostic?.(msg);
					}
				}).catch(() => {});
				return stream;
			},
		});
	}

	get supported(): boolean {
		return this.#supported;
	}

	get advertised(): readonly string[] {
		return this.#advertised.map((e) => e.name);
	}

	get subscribed(): readonly string[] {
		return [...new Set([...this.#subsByKey.values()].map((s) => s.name))];
	}

	private toPublic(sub: InternalSub): ActiveEventSubscription {
		return {
			id: sub.id,
			server: this.#opts.serverName,
			name: sub.name,
			arguments: structuredClone(sub.arguments),
			mode: sub.mode,
			...(sub.eventDelivery !== undefined ? { eventDelivery: sub.eventDelivery } : {}),
			cursor: sub.cursor,
			...(sub.lastError !== undefined ? { lastError: sub.lastError } : {}),
		};
	}

	#removeSub(key: string): boolean {
		const sub = this.#subsByKey.get(key);
		if (!sub) return false;
		this.#subsByKey.delete(key);
		try {
			sub.stop();
		} catch {
			// ignore
		}
		try {
			this.#events.forget(sub.id);
		} catch {
			// ignore
		}
		return true;
	}

	async probeAdvertised(): Promise<boolean> {
		try {
			this.#advertised = await this.listAll();
			this.#supported = true;
			return true;
		} catch {
			this.#advertised = [];
			this.#supported = false;
			return false;
		}
	}

	async list(cursor?: string): Promise<{ events: EventDescriptor[]; nextCursor?: string }> {
		const res = await this.#events.list(cursor);
		this.#supported = true;
		const rawEvents = Array.isArray(res.events) ? res.events : [];
		const events: EventDescriptor[] = [];
		for (const entry of rawEvents) {
			if (!entry || typeof entry !== "object") continue;
			const rec = entry as Record<string, unknown>;
			if (typeof rec.name !== "string" || rec.name === "") continue;
			const delivery = Array.isArray(rec.delivery)
				? rec.delivery.filter((d): d is string => typeof d === "string")
				: ["push"];
			events.push({
				name: rec.name,
				...(typeof rec.description === "string" ? { description: rec.description } : {}),
				delivery,
				raw: rec,
			});
		}
		const nextCursor = typeof res.nextCursor === "string" ? res.nextCursor : undefined;
		return { events, ...(nextCursor !== undefined ? { nextCursor } : {}) };
	}

	async listAll(): Promise<EventDescriptor[]> {
		const all: EventDescriptor[] = [];
		let page: string | undefined;
		do {
			const res = await this.list(page);
			all.push(...res.events);
			page = res.nextCursor;
		} while (page);
		this.#advertised = all;
		return all;
	}

	async subscribe(
		req: EventSubscribeRequest,
	): Promise<{ status: "subscribed" | "already_subscribed"; subscription: ActiveEventSubscription }> {
		if (this.#closed) throw new Error(`MCP server "${this.#opts.serverName}" events manager is closed`);
		const args = structuredClone(req.arguments ?? {});
		const key = eventSubKey(req.name, args);
		const existing = this.#subsByKey.get(key);
		if (existing) {
			return { status: "already_subscribed", subscription: this.toPublic(existing) };
		}

		if (!this.#supported) await this.listAll();
		const descriptor = this.#advertised.find((e) => e.name === req.name);
		if (descriptor && !descriptor.delivery.includes("push") && !descriptor.delivery.includes("poll")) {
			throw new Error(`Event "${req.name}" on "${this.#opts.serverName}" only supports webhook delivery`);
		}

		const mode: "push" | "poll" =
			req.delivery === "poll" || (descriptor !== undefined && !descriptor.delivery.includes("push") && descriptor.delivery.includes("poll"))
				? "poll"
				: "push";

		const cursorKey = `${this.#opts.serverName}:${key}`;
		if (typeof req.cursor === "string" && req.cursor.length > 0) {
			this.#opts.cursors.set(cursorKey, req.cursor);
		}
		const initialCursor =
			(typeof req.cursor === "string" && req.cursor.length > 0 ? req.cursor : undefined) ??
			this.#opts.cursors.get(cursorKey) ??
			null;

		const id = this.#events.subscription(req.name, args);
		const sub: InternalSub = {
			id,
			key,
			name: req.name,
			arguments: args,
			mode,
			...(req.eventDelivery !== undefined ? { eventDelivery: req.eventDelivery } : {}),
			...(req.maxAgeMs !== undefined ? { maxAgeMs: req.maxAgeMs } : {}),
			...(req.heartbeatMs !== undefined ? { heartbeatMs: req.heartbeatMs } : {}),
			cursor: initialCursor,
			stop: () => {},
		};
		this.#subsByKey.set(key, sub);

		const enqueueOccurrence = (occ: {
			name?: string;
			eventId: string;
			timestamp: string;
			data: unknown;
			cursor?: string | null;
		}) => {
			if (
				typeof occ.name !== "string" ||
				occ.name.length === 0 ||
				typeof occ.eventId !== "string" ||
				typeof occ.timestamp !== "string" ||
				Number.isNaN(Date.parse(occ.timestamp))
			) {
				return;
			}
			if (typeof occ.cursor === "string" && occ.cursor.length > 0) {
				sub.cursor = occ.cursor;
				this.#opts.cursors.set(cursorKey, occ.cursor);
			}
			const dedupeKey = `${this.#opts.serverName}:${key}:${occ.eventId}`;
			if (!rememberEventId(this.#opts.seenEventIds, dedupeKey)) return;

			let data: unknown = occ.data;
			try {
				const json = JSON.stringify(data);
				data = json === undefined ? null : JSON.parse(json);
			} catch {
				data = null;
			}
			const event: McpEvent = {
				server: this.#opts.serverName,
				name: occ.name,
				eventId: occ.eventId,
				timestamp: occ.timestamp,
				data,
			};
			this.#chain = this.#chain
				.then(() => this.#opts.deliver(formatMcpEvent(event), event, sub.eventDelivery))
				.catch(() => {});
		};

		if (mode === "push") {
			this.#pendingByStreamId.set(id, { key, spec: req });
			let gapDelivered = false;
			try {
				const handle = this.#events.push(id, (message: PushMessage) => {
					if (message.type === "active") {
						if (typeof message.cursor === "string" && message.cursor.length > 0) {
							sub.cursor = message.cursor;
							this.#opts.cursors.set(cursorKey, message.cursor);
						}
						if (message.truncated && !gapDelivered) {
							gapDelivered = true;
							const gapEvent: McpEvent = {
								server: this.#opts.serverName,
								name: sub.name,
								eventId: `gap:${id}:${Date.now()}`,
								timestamp: new Date().toISOString(),
								data: { truncated: true },
							};
							this.#chain = this.#chain
								.then(() =>
									this.#opts.deliver(
										formatMcpEventGap(this.#opts.serverName, sub.name),
										gapEvent,
										sub.eventDelivery,
									),
								)
								.catch(() => {});
						}
						return;
					}
					if (message.type === "event") {
						enqueueOccurrence(message.event);
						return;
					}
					if (message.type === "error") {
						const msg = message.error instanceof Error ? message.error.message : JSON.stringify(message.error);
						sub.lastError = msg;
						this.#opts.onDiagnostic?.(`events/stream ${sub.name} error: ${msg}`);
						return;
					}
					if (message.type === "terminated") {
						const pub = this.toPublic(sub);
						this.#subsByKey.delete(key);
						try {
							this.#events.forget(id);
						} catch {
							// ignore
						}
						this.#opts.onDiagnostic?.(`events/stream ${sub.name} terminated`);
						this.#opts.onTerminated?.(pub, message.error);
					}
				});
				sub.stop = () => handle.close();
			} finally {
				this.#pendingByStreamId.delete(id);
			}
		} else {
			let stopped = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const runPoll = async () => {
				if (stopped || this.#closed || this.#subsByKey.get(key) !== sub) return;
				let delay = 1_000;
				try {
					const polled = await this.poll({
						name: req.name,
						arguments: args,
						...(sub.cursor !== null ? { cursor: sub.cursor } : {}),
						...(req.maxAgeMs !== undefined ? { maxAgeMs: req.maxAgeMs } : {}),
					});
					if (polled.cursor !== null) sub.cursor = polled.cursor;
					for (const ev of polled.events) {
						this.#chain = this.#chain
							.then(() => this.#opts.deliver(formatMcpEvent(ev), ev, sub.eventDelivery))
							.catch(() => {});
					}
					delay = polled.hasMore ? 0 : Math.max(1_000, polled.nextPollMs ?? 1_000);
				} catch (err) {
					sub.lastError = err instanceof Error ? err.message : String(err);
					this.#opts.onDiagnostic?.(`events/poll ${sub.name} error: ${sub.lastError}`);
					delay = 2_000;
				}
				if (!stopped && !this.#closed && this.#subsByKey.get(key) === sub) {
					timer = setTimeout(() => {
						void runPoll();
					}, delay);
					timer.unref?.();
				}
			};
			sub.stop = () => {
				stopped = true;
				if (timer !== undefined) clearTimeout(timer);
			};
			timer = setTimeout(() => {
				void runPoll();
			}, 0);
			timer.unref?.();
		}

		return { status: "subscribed", subscription: this.toPublic(sub) };
	}

	unsubscribe(target: { name: string; arguments?: Record<string, unknown> } | { id: number }): boolean {
		if ("id" in target) {
			for (const [key, sub] of this.#subsByKey) {
				if (sub.id === target.id) return this.#removeSub(key);
			}
			return false;
		}
		return this.#removeSub(eventSubKey(target.name, target.arguments ?? {}));
	}

	subscriptions(): ActiveEventSubscription[] {
		return [...this.#subsByKey.values()].map((s) => this.toPublic(s));
	}

	async poll(req: {
		name: string;
		arguments?: Record<string, unknown>;
		cursor?: string;
		maxAgeMs?: number;
		maxEvents?: number;
	}): Promise<{
		events: McpEvent[];
		cursor: string | null;
		truncated: boolean;
		hasMore: boolean;
		nextPollMs?: number;
	}> {
		const args = req.arguments ?? {};
		const key = eventSubKey(req.name, args);
		const cursorKey = `${this.#opts.serverName}:${key}`;
		const activeSub = this.#subsByKey.get(key);
		const effectiveCursor =
			req.cursor ?? activeSub?.cursor ?? this.#opts.cursors.get(cursorKey) ?? null;

		const out = await this.#opts.client.request<Record<string, unknown>>(
			"events/poll",
			{
				name: req.name,
				arguments: args,
				cursor: effectiveCursor,
				...(req.maxAgeMs !== undefined ? { maxAgeMs: req.maxAgeMs } : {}),
				...(req.maxEvents !== undefined ? { maxEvents: req.maxEvents } : {}),
			},
			{ headersHint: { name: req.name } },
		);
		if (out.kind !== "ok") {
			throw new Error(`events/poll failed: ${out.kind}`);
		}
		const r = out.value;
		const rawList = Array.isArray(r.events) ? r.events : [];
		const nextCursor = typeof r.cursor === "string" && r.cursor.length > 0 ? r.cursor : effectiveCursor;
		if (nextCursor !== null) {
			if (activeSub) activeSub.cursor = nextCursor;
			this.#opts.cursors.set(cursorKey, nextCursor);
		}
		const events: McpEvent[] = [];
		for (const item of rawList) {
			if (!item || typeof item !== "object") continue;
			const occ = item as Record<string, unknown>;
			if (
				typeof occ.eventId !== "string" ||
				typeof occ.timestamp !== "string" ||
				typeof occ.name !== "string"
			) {
				continue;
			}
			if (typeof occ.cursor === "string" && occ.cursor.length > 0) {
				if (activeSub) activeSub.cursor = occ.cursor;
				this.#opts.cursors.set(cursorKey, occ.cursor);
			}
			const dedupeKey = `${this.#opts.serverName}:${key}:${occ.eventId}`;
			if (!rememberEventId(this.#opts.seenEventIds, dedupeKey)) continue;
			events.push({
				server: this.#opts.serverName,
				name: occ.name,
				eventId: occ.eventId,
				timestamp: occ.timestamp,
				data: occ.data ?? null,
			});
		}
		return {
			events,
			cursor: nextCursor,
			truncated: r.truncated === true,
			hasMore: r.hasMore === true,
			...(typeof r.nextPollMs === "number" ? { nextPollMs: r.nextPollMs } : {}),
		};
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const key of [...this.#subsByKey.keys()]) {
			this.#removeSub(key);
		}
		await this.#chain;
		this.#events.dispose();
	}
}

export interface StartPiMcpEventsOptions extends ServerEventsOptions {
	readonly subscribe: boolean | readonly McpSubscribeItem[];
}

export async function startPiMcpEvents(options: StartPiMcpEventsOptions): Promise<PiMcpEventsHandle> {
	const manager = new ServerEventsManager(options);
	const supported = await manager.probeAdvertised();
	if (!supported) {
		await manager.close();
		return {
			supported: false,
			subscribed: [],
			advertised: [],
			list: async () => ({ events: [] }),
			listAll: async () => [],
			subscribe: async () => {
				throw new Error(`MCP server "${options.serverName}" does not advertise io.modelcontextprotocol/events`);
			},
			unsubscribe: () => false,
			subscriptions: () => [],
			poll: async () => {
				throw new Error(`MCP server "${options.serverName}" does not advertise io.modelcontextprotocol/events`);
			},
			close: async () => {},
		};
	}

	if (options.subscribe !== false) {
		for (const name of manager.advertised) {
			const specs = matchAllSubscriptions(name, options.subscribe);
			for (const spec of specs) {
				await manager.subscribe({
					name: spec.name,
					...(spec.arguments !== undefined ? { arguments: spec.arguments } : {}),
					...(spec.delivery !== undefined ? { delivery: spec.delivery } : {}),
					...(spec.eventDelivery !== undefined ? { eventDelivery: spec.eventDelivery } : {}),
					...(spec.maxAgeMs !== undefined ? { maxAgeMs: spec.maxAgeMs } : {}),
					...(spec.heartbeatMs !== undefined ? { heartbeatMs: spec.heartbeatMs } : {}),
					...(spec.holdSettle !== undefined ? { holdSettle: spec.holdSettle } : {}),
				});
			}
		}
	}

	return manager;
}

export interface EventServer {
	readonly name: string;
	readonly status: string;
	readonly enabled?: boolean;
	readonly capabilities?: Record<string, unknown> | undefined;
	readonly eventsHandle?: PiMcpEventsHandle | undefined;
}

export function hasEvents(state: EventServer): boolean {
	const exts = state.capabilities?.extensions;
	if (exts && typeof exts === "object" && !Array.isArray(exts)) {
		const e = (exts as Record<string, unknown>)[EVENTS_EXTENSION_ID];
		if (typeof e === "object" && e !== null && !Array.isArray(e)) return true;
	}
	return state.eventsHandle?.supported === true;
}

function exposureRank(e: Exposure): number {
	return e === "direct" ? 3 : e === "codemode" ? 2 : e === "deferred" ? 1 : 0;
}

function toPiExposure(e: Exposure): ToolExposure {
	return e === "codemode" ? "deferred" : e;
}

export function widestEventExposure(
	states: readonly EventServer[],
	exposures: ReadonlyMap<string, Exposure>,
): Exposure {
	let best: Exposure = "hidden";
	for (const state of states) {
		if (state.status !== "connected" || state.enabled === false || !hasEvents(state)) continue;
		const e = exposures.get(state.name) ?? "codemode";
		if (exposureRank(e) > exposureRank(best)) best = e;
	}
	return best;
}

async function jsonToolResult(value: unknown): Promise<ToolResult> {
	const offloaded = await offloadText(JSON.stringify(value, null, 2));
	return {
		content: [{ type: "text", text: offloaded.text }],
		details: offloaded.filePath !== undefined ? { fullTextPath: offloaded.filePath } : {},
		structuredContent: value,
	};
}

export interface EventToolsCallbacks {
	onSubscribed?(server: string, req: EventSubscribeRequest): void;
	onUnsubscribed?(server: string, target: { name: string; arguments?: Record<string, unknown> } | { id: number }): void;
}

export class EventTools {
	readonly #pi: ExtensionAPI;
	readonly #states: () => EventServer[];
	readonly #exposures: ReadonlyMap<string, Exposure>;
	readonly #callbacks: EventToolsCallbacks;
	#lastExposure: Exposure | undefined;

	constructor(
		pi: ExtensionAPI,
		states: () => EventServer[],
		exposures: ReadonlyMap<string, Exposure>,
		callbacks: EventToolsCallbacks = {},
	) {
		this.#pi = pi;
		this.#states = states;
		this.#exposures = exposures;
		this.#callbacks = callbacks;
	}

	ensure(): void {
		const next = widestEventExposure(this.#states(), this.#exposures);
		if (next === this.#lastExposure || (this.#lastExposure === undefined && next === "hidden")) return;
		const wasDirect = this.#lastExposure === "direct";
		this.#lastExposure = next;
		const exposure = toPiExposure(next);

		this.#pi.registerTool({
			name: "mcp_events",
			label: "MCP Events",
			description:
				"Discover, subscribe/unsubscribe (with optional filter arguments like session), poll, or inspect SEP-3415 push/poll event streams on connected MCP servers.",
			parameters: {
				type: "object",
				properties: {
					action: {
						type: "string",
						enum: ["servers", "list", "subscribe", "unsubscribe", "subscriptions", "poll"],
					},
					server: { type: "string" },
					name: { type: "string" },
					cursor: { type: "string" },
					arguments: { type: "object" },
					delivery: { type: "string", enum: ["push", "poll"] },
					eventDelivery: { type: "string", enum: ["followUp", "steer", "nextTurn"] },
					maxAgeMs: { type: "number" },
					maxEvents: { type: "number" },
					heartbeatMs: { type: "number" },
					id: { type: "number" },
				},
				required: ["action"],
			},
			exposure,
			annotations: { readOnlyHint: false },
			execute: (_id, params) => this.execute(params),
		});

		if (wasDirect && exposure !== "direct") {
			const drop = new Set<string>(EVENT_TOOL_NAMES);
			this.#pi.setActiveTools(this.#pi.getActiveTools().filter((n) => !drop.has(n)));
		}
	}

	private server(name: string): EventServer & { eventsHandle: PiMcpEventsHandle } {
		const state = this.#states().find((s) => s.name === name);
		if (!state?.eventsHandle || !state.eventsHandle.supported || state.status !== "connected" || state.enabled === false) {
			throw new Error(`MCP server "${name}" does not have an active SEP-3415 events manager`);
		}
		return state as EventServer & { eventsHandle: PiMcpEventsHandle };
	}

	private async execute(params: Record<string, unknown>): Promise<ToolResult> {
		const action = String(params.action ?? "");
		switch (action) {
			case "servers": {
				const servers = this.#states()
					.filter((s) => s.status === "connected" && s.enabled !== false && hasEvents(s))
					.map((s) => ({
						server: s.name,
						advertised: s.eventsHandle?.advertised ?? [],
						subscriptions: s.eventsHandle?.subscriptions() ?? [],
					}));
				return jsonToolResult({ servers });
			}
			case "list": {
				if (typeof params.server !== "string") throw new Error('mcp_events action "list" requires server');
				const state = this.server(params.server);
				if (typeof params.cursor === "string") {
					const page = await state.eventsHandle.list(params.cursor);
					return jsonToolResult({ server: state.name, ...page });
				}
				const events = await state.eventsHandle.listAll();
				return jsonToolResult({ server: state.name, events });
			}
			case "subscribe": {
				if (typeof params.server !== "string" || typeof params.name !== "string") {
					throw new Error('mcp_events action "subscribe" requires server and name');
				}
				const state = this.server(params.server);
				const req: EventSubscribeRequest = {
					name: params.name,
					...(typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
						? { arguments: params.arguments as Record<string, unknown> }
						: {}),
					...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
					...(params.delivery === "push" || params.delivery === "poll" ? { delivery: params.delivery } : {}),
					...(params.eventDelivery === "followUp" ||
					params.eventDelivery === "steer" ||
					params.eventDelivery === "nextTurn"
						? { eventDelivery: params.eventDelivery }
						: {}),
					...(typeof params.maxAgeMs === "number" ? { maxAgeMs: params.maxAgeMs } : {}),
					...(typeof params.heartbeatMs === "number" ? { heartbeatMs: params.heartbeatMs } : {}),
				};
				const res = await state.eventsHandle.subscribe(req);
				this.#callbacks.onSubscribed?.(state.name, req);
				return jsonToolResult({ server: state.name, ...res });
			}
			case "unsubscribe": {
				if (typeof params.server !== "string") {
					throw new Error('mcp_events action "unsubscribe" requires server');
				}
				const state = this.server(params.server);
				const target =
					typeof params.id === "number"
						? { id: params.id }
						: typeof params.name === "string"
							? {
									name: params.name,
									...(typeof params.arguments === "object" &&
									params.arguments !== null &&
									!Array.isArray(params.arguments)
										? { arguments: params.arguments as Record<string, unknown> }
										: {}),
								}
							: undefined;
				if (!target) throw new Error('mcp_events action "unsubscribe" requires name or id');
				const removed = state.eventsHandle.unsubscribe(target);
				if (removed) this.#callbacks.onUnsubscribed?.(state.name, target);
				return jsonToolResult({ server: state.name, removed });
			}
			case "subscriptions": {
				if (typeof params.server === "string") {
					const state = this.server(params.server);
					return jsonToolResult({ server: state.name, subscriptions: state.eventsHandle.subscriptions() });
				}
				const subscriptions = this.#states()
					.filter((s) => s.status === "connected" && s.enabled !== false && s.eventsHandle?.supported)
					.flatMap((s) => s.eventsHandle!.subscriptions());
				return jsonToolResult({ subscriptions });
			}
			case "poll": {
				if (typeof params.server !== "string" || typeof params.name !== "string") {
					throw new Error('mcp_events action "poll" requires server and name');
				}
				const state = this.server(params.server);
				const res = await state.eventsHandle.poll({
					name: params.name,
					...(typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
						? { arguments: params.arguments as Record<string, unknown> }
						: {}),
					...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
					...(typeof params.maxAgeMs === "number" ? { maxAgeMs: params.maxAgeMs } : {}),
					...(typeof params.maxEvents === "number" ? { maxEvents: params.maxEvents } : {}),
				});
				return jsonToolResult({ server: state.name, name: params.name, ...res });
			}
			default:
				throw new Error(`Unknown mcp_events action "${action}"`);
		}
	}
}
