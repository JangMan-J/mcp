/**
 * High-level consumer API: connect to an MCP server and call tools without
 * assembling McpClient/ops/transports or matching on Outcome for every call.
 *
 * Simple mode (this module): list()/call() return values or throw
 * McpOutcomeError. Full mode: use `connection.ops` directly and match on
 * Outcome kinds (mrtr-interim, task-handle, uncertain-write, ...).
 */
import {
	McpClient,
	unwrapOutcome,
	type McpClientOptions,
	type ServerRef,
	type Transport,
} from "@mcp/core";
import {
	createOps,
	type Ops,
	type ToolCallOptions,
	type ToolCallResult,
	type ToolEntry,
} from "@mcp/ops";
import { HttpTransport, type HttpTransportOptions } from "@mcp/transport-http";
import { StdioTransport, type StdioTransportOptions } from "@mcp/transport-stdio";
import { createEventsExtension } from "@mcp/ext-events";
import { createSkillsExtension, SkillsClient, type SkillsClientOptions } from "@mcp/ext-skills";
import { canonicalServerCardUrl, discoverCard, type DiscoverCardOptions, type ParsedServerCard } from "@mcp/ext-server-cards";
import {
	SubscriptionManager,
	createTasksExtension,
	TaskHandle,
	type TasksOptions,
	type TasksRuntime,
	type TasksExtension,
	type ListenFilter,
	type Subscription,
} from "@mcp/mrtr-cache";
import { EventsFacade, type Events } from "./events.js";

export interface ConnectBaseOptions {
	/** Server identity; defaults to the command or URL. */
	readonly server?: ServerRef;
	readonly clientInfo?: McpClientOptions["clientInfo"];
	readonly idGenerator?: McpClientOptions["idGenerator"];
	/** Per-request timeout; defaults to the library default. */
	readonly timeoutMs?: number;
	/** Probe server/discover during connect and throw on failure. Default false. */
	readonly discover?: boolean;
	/** Declare the events extension and expose connection.events. Default true. */
	readonly events?: boolean;
	/** Enable task handles and task notifications. Probes server/discover. */
	readonly tasks?: boolean | Pick<TasksOptions, "store" | "elicitation">;
	/** Enable verified skill reads. Probes server/discover. */
	readonly skills?: boolean | Pick<SkillsClientOptions, "approval" | "cache" | "allowDynamic">;
	/** Additional protocol extensions, registered on each new client. */
	readonly extensions?: McpClientOptions["extensions"];
	/**
	 * Rebuild the connection and retry once after a dropped connection
	 * (connect/closed/stream-broken/process-exit). Requires a transport factory
	 * or stdio/http options; a bare Transport instance cannot be rebuilt.
	 */
	readonly reconnectOnDrop?: boolean;
}

export type ConnectOptions = ConnectBaseOptions &
	(
		| { readonly transport: Transport | (() => Transport) }
		| { readonly stdio: StdioTransportOptions }
		| { readonly http: HttpTransportOptions }
	);

export interface SimpleTools {
	/** All tools, following pagination. Throws McpOutcomeError on failure. */
	list(): Promise<ToolEntry[]>;
	/** Call a tool. Throws McpOutcomeError on protocol/transport failure or isError. */
	call(name: string, args?: unknown, opts?: ToolCallOptions): Promise<ToolCallResult>;
}

export interface ConnectedTasks extends Pick<TasksRuntime, "resume" | "resumeAll"> {
	/** A server may return either an immediate result or a task handle. */
	call(name: string, args?: unknown, opts?: ToolCallOptions): Promise<ToolCallResult | TaskHandle>;
}

export interface Connection {
	readonly client: McpClient;
	readonly ops: Ops;
	readonly tools: SimpleTools;
	readonly tasks: ConnectedTasks | undefined;
	readonly skills: SkillsClient | undefined;
	/** Fetch the public card for the configured HTTP endpoint, without forwarding MCP credentials. */
	serverCard(options?: DiscoverCardOptions): Promise<ParsedServerCard>;
	/** Push-based event subscriptions (events extension). */
	readonly events: Events;
	/** Standard MCP subscriptions/listen (list_changed, resource updates). */
	listen(filter: ListenFilter): Subscription;
	/** Tear down and rebuild the underlying client (new transport). */
	reconnect(): Promise<void>;
	close(opts?: { readonly graceMs?: number }): Promise<void>;
}

const RETRY_KINDS = new Set(["connect", "closed", "stream-broken", "process-exit"]);

class ConnectionImpl implements Connection {
	#current: { client: McpClient; ops: Ops };
	readonly #options: ConnectOptions;
	readonly events: EventsFacade;
	readonly tasks: ConnectedTasks | undefined;
	skills: SkillsClient | undefined;
	readonly #taskExtension: TasksExtension | undefined;
	#capabilities: Record<string, unknown> = {};

	async serverCard(options?: DiscoverCardOptions): Promise<ParsedServerCard> {
		if (!("http" in this.#options)) throw new Error("Server cards require an HTTP endpoint");
		return discoverCard(canonicalServerCardUrl(this.#options.http.url), options);
	}

	#binding: "stdio" | "http" = "http";
	#manager: SubscriptionManager | undefined;
	readonly #subscriptions = new Set<Subscription>();

	constructor(options: ConnectOptions) {
		this.#options = options;
		this.#current = this.#build();
		this.events = new EventsFacade(this);
		if (options.tasks) {
			// Handles keep their store and follow the current transport across reconnects.
			const runtime = createTasksExtension({
				...(typeof options.tasks === "object" ? options.tasks : {}),
				serverKey: this.client.server.key,
				request: (method, params, opts) => this.client.request(method, params, opts),
				peerCapabilities: () => this.#capabilities,
				automaticNotifications: false,
			});
			this.#taskExtension = runtime;
			this.tasks = {
				resume: id => runtime.resume(id),
				resumeAll: () => runtime.resumeAll(),
				call: async (name, args, opts) => {
					const outcome = await this.#call(name, args, opts);
					if (outcome.kind === "task-handle" && outcome.handle instanceof TaskHandle) return outcome.handle;
					return unwrapOutcome(outcome);
				},
			};
		}
	}

	get client(): McpClient {
		return this.#current.client;
	}
	get ops(): Ops {
		return this.#current.ops;
	}

	#transport(): Transport {
		if ("transport" in this.#options) {
			const t = this.#options.transport;
			return typeof t === "function" ? t() : t;
		}
		if ("stdio" in this.#options) return new StdioTransport(this.#options.stdio);
		return new HttpTransport(this.#options.http);
	}

	listen(filter: ListenFilter): Subscription {
		if (filter.taskIds?.length && !this.tasks) throw new Error("Enable tasks to subscribe to task updates");
		if (filter.events && this.#options.events === false) throw new Error("Events are disabled");
		this.#manager ??= new SubscriptionManager({
			onTask: notification => this.#taskExtension?.notify(notification),
			open: (method, params) => this.client.openStream(method, params),
			binding: this.#binding,
			serverRef: this.client.server.key,
			reconnect: "on-abrupt",
		});
		const subscription = this.#manager.listen(filter);
		this.#subscriptions.add(subscription);
		return subscription;
	}

	#build(): { client: McpClient; ops: Ops } {
		const transport = this.#transport();
		this.#binding = transport.binding === "stdio" ? "stdio" : "http";
		const server =
			this.#options.server ??
			("stdio" in this.#options
				? { key: this.#options.stdio.command }
				: "http" in this.#options
					? { key: this.#options.http.url }
					: { key: "mcp" });
		const client = new McpClient({
			transport,
			server,
			extensions: [
				...(this.#options.events === false ? [] : [createEventsExtension({ enabled: true })]),
				...(this.#options.skills ? [createSkillsExtension()] : []),
				...(this.#options.extensions ?? []),
			],
			...(this.#options.clientInfo !== undefined ? { clientInfo: this.#options.clientInfo } : {}),
			...(this.#options.idGenerator !== undefined ? { idGenerator: this.#options.idGenerator } : {}),
			...(this.#options.timeoutMs !== undefined
				? { defaults: { timeoutMs: this.#options.timeoutMs } }
				: {}),
		});
		return { client, ops: createOps(client) };
	}

	/** Prepare the replacement before exposing it to callers or retiring the previous client. */
	async initialize(next = this.#current): Promise<void> {
		const { client } = next;
		const { discover, tasks, skills } = this.#options;
		try {
			if (this.#taskExtension) client.use(this.#taskExtension);
			if (discover || tasks || skills) {
				const result = unwrapOutcome(await client.discover());
				this.#capabilities = result.capabilities;
				this.events.setCapabilities(result.capabilities);
			}
			if (skills) {
				this.skills = new SkillsClient({
					...(typeof skills === "object" ? skills : {}),
					client,
					capabilities: this.#capabilities,
				});
			}
			this.#current = next;
		} catch (error) {
			await client.close().catch(() => {});
			throw error;
		}
	}

	async reconnect(): Promise<void> {
		const previous = this.#current;
		await this.initialize(this.#build());
		this.#manager?.reconnected();
		try {
			await previous.client.close({ graceMs: 500 });
		} catch {
			// best-effort close of the dropped connection
		}
	}

	async close(opts?: { readonly graceMs?: number }): Promise<void> {
		this.events.dispose();
		for (const subscription of this.#subscriptions) subscription.close();
		this.#subscriptions.clear();
		await this.#current.client.close(opts);
	}

	readonly tools: SimpleTools = {
		list: async (): Promise<ToolEntry[]> => {
			const outcome = await this.ops.tools.listAll();
			return unwrapOutcome(outcome).items;
		},
		call: async (name, args, opts) => unwrapOutcome(await this.#call(name, args, opts)),
	};

	async #call(name: string, args?: unknown, opts?: ToolCallOptions) {
		const outcome = await this.ops.tools.call(name, args, opts);
		if (
			this.#options.reconnectOnDrop &&
			outcome.kind === "transport-failure" &&
			RETRY_KINDS.has(outcome.failure.kind) &&
			!opts?.signal?.aborted
		) {
			await this.reconnect();
			return this.ops.tools.call(name, args, opts);
		}
		return outcome;
	}
}

/** Connect to an MCP server over stdio, streamable HTTP, or a custom transport. */
export async function connect(options: ConnectOptions): Promise<Connection> {
	const connection = new ConnectionImpl(options);
	await connection.initialize();
	return connection;
}

export { TaskHandle };
export { McpOutcomeError, unwrapOutcome } from "@mcp/core";
export type { ToolCallOptions, ToolCallResult, ToolEntry } from "@mcp/ops";
export type { Events, EventSubscription, EventsPollResult } from "./events.js";
export type { Occurrence } from "@mcp/ext-events";
export type { ListenFilter, Subscription, ChangeEvent, Acknowledgment } from "@mcp/mrtr-cache";
