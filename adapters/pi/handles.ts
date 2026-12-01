/**
 * SEP-2567 explicit state handles: client-side survival across compaction.
 *
 * Handles are ordinary strings in tool results (no wire construct). The one
 * client responsibility the SEP names is keeping them alive when context
 * compaction discards the tool result that minted them (SESS-3). This module
 * observes handle-shaped fields in `structuredContent`, forgets them when a
 * destroy-style tool consumes them, and re-injects any handle that no longer
 * appears in the retained transcript as a compact context message.
 */

export interface TrackedHandle {
	readonly server: string;
	readonly tool: string;
	readonly field: string;
	readonly value: string;
	readonly atMs: number;
}

export interface HandleTrackerOptions {
	/** Most handles retained; oldest evicted first. Default 32. */
	readonly max?: number;
	readonly now?: () => number;
}

/** snake_case/kebab-case id/handle/token suffix (any case), or camelCase Id/Handle/Token suffix. */
const HANDLE_KEY_SNAKE = /(^|[_-])(id|handle|token)$/i;
const HANDLE_KEY_CAMEL = /[a-z0-9](Id|Handle|Token)$/;
const MAX_VALUE_CHARS = 256;

/** Tools whose success consumes the handles passed as arguments. */
const DESTROY_TOOL = /^(destroy|delete|close|release|terminate|remove|drop|end)[_-]/i;

export function isDestroyTool(toolName: string): boolean {
	return DESTROY_TOOL.test(toolName);
}

function isHandleKey(key: string): boolean {
	return HANDLE_KEY_SNAKE.test(key) || HANDLE_KEY_CAMEL.test(key);
}

function isHandleValue(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_VALUE_CHARS &&
		!/\s/.test(value)
	);
}

export class HandleTracker {
	private readonly entries = new Map<string, TrackedHandle>();
	private readonly max: number;
	private readonly now: () => number;

	constructor(opts: HandleTrackerOptions = {}) {
		this.max = opts.max ?? 32;
		this.now = opts.now ?? (() => Date.now());
	}

	/** Record handle-shaped top-level string fields of a tool's structuredContent. */
	observe(server: string, tool: string, structuredContent: unknown): void {
		if (typeof structuredContent !== "object" || structuredContent === null || Array.isArray(structuredContent)) {
			return;
		}
		for (const [field, value] of Object.entries(structuredContent)) {
			if (!isHandleKey(field) || !isHandleValue(value)) continue;
			const key = `${server}\u0000${value}`;
			this.entries.delete(key);
			this.entries.set(key, { server, tool, field, value, atMs: this.now() });
			while (this.entries.size > this.max) {
				const oldest = this.entries.keys().next().value;
				if (oldest === undefined) break;
				this.entries.delete(oldest);
			}
		}
	}

	/** Forget tracked handles whose value appears among a destroy tool's arguments. */
	forgetValues(args: unknown): number {
		if (typeof args !== "object" || args === null) return 0;
		const values = new Set(
			Object.values(args).filter((v): v is string => typeof v === "string"),
		);
		let removed = 0;
		for (const [key, entry] of this.entries) {
			if (values.has(entry.value)) {
				this.entries.delete(key);
				removed++;
			}
		}
		return removed;
	}

	list(): TrackedHandle[] {
		return [...this.entries.values()];
	}

	get size(): number {
		return this.entries.size;
	}

	clear(): void {
		this.entries.clear();
	}
}

/** Marker identifying an injected handle-survival message in the transcript. */
export const HANDLE_MESSAGE_MARKER = "[MCP STATE HANDLES]";

function messageText(message: unknown): string {
	if (typeof message !== "object" || message === null) return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((b) =>
				typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text"
					? String((b as { text?: unknown }).text ?? "")
					: "",
			)
			.join("\n");
	}
	return "";
}

function renderBlock(handles: readonly TrackedHandle[]): string {
	const lines = handles.map((h) => `- ${h.server}/${h.tool}: ${h.field}=${h.value}`);
	return (
		`${HANDLE_MESSAGE_MARKER} Opaque server state handles from earlier tool results (sessionless MCP). ` +
		`Pass them verbatim as tool arguments; do not invent or modify them.\n${lines.join("\n")}`
	);
}

/**
 * Compaction-survival hook for `pi.on("context")` (SESS-3). Strips any previous
 * injection, then re-injects one compact user message listing tracked handles
 * that no longer appear anywhere in the retained messages. Returns undefined
 * when nothing changes, so the prompt cache prefix is untouched in the common
 * case where the minting tool results are still in context.
 */
export function injectStateHandles(
	messages: readonly unknown[],
	tracker: HandleTracker,
	now: () => number = () => Date.now(),
): unknown[] | undefined {
	const kept = messages.filter((m) => !messageText(m).includes(HANDLE_MESSAGE_MARKER));
	const stripped = kept.length !== messages.length;
	if (tracker.size === 0) return stripped ? kept : undefined;
	const haystack = JSON.stringify(kept);
	const missing = tracker.list().filter((h) => !haystack.includes(h.value));
	if (missing.length === 0) return stripped ? kept : undefined;
	return [
		...kept,
		{
			role: "user",
			content: [{ type: "text", text: renderBlock(missing) }],
			timestamp: now(),
		},
	];
}
