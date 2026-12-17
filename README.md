<div align="center">

# @jangmanj/mcp

**A Node.js library for building MCP clients and servers, with a Pi extension for using those servers in a session.**

[What it does](#what-it-does) · [Get started](#get-started) · [Pi extension](#pi-extension) · [API](#api) · [How it works](#how-it-works) · [Build from source](#build-from-source)

</div>

`@jangmanj/mcp` runs a local server over stdio or connects to a remote endpoint over streamable HTTP. The client calls tools, reads resources and follows events. The server handles JSON-RPC requests and streams notifications. The same npm package ships the Pi extension, which reads your existing `mcp.json`.

The library targets **MCP 2026-07-28**. It sends protocol metadata with each request and does not implement the older `initialize` handshake. It can carry tool results and resources, but it does not render MCP Apps. The Pi extension filters out `ui://` app resources.

## What it does

- **Call tools.** `connection.tools.list()` follows pagination. `connection.tools.call()` returns the result or throws `McpOutcomeError`.
- **Follow changes.** Use `connection.listen()` for catalog changes, resource updates and task status, or `connection.events.subscribe()` for named event streams.
- **Host a server.** Register handlers on `McpServer` and run them through `StdioServerHost` or `HttpServerHost` without changing the handlers.
- **Run long jobs.** With `tasks: true`, a call can return a `TaskHandle` that still works after the client reconnects.
- **Use servers in Pi.** Inspect tools with `/mcp tools`, read remote skills on demand and choose which events can start a new turn.

## Get started

Requires Node.js 22.19.0 or newer. For Pi alone, skip to the [Pi extension](#pi-extension).

```sh
npm install @jangmanj/mcp
```

Save this local server as `echo.mjs` in the project where you installed the package:

```js
import { McpServer } from "@jangmanj/mcp/server";
import { StdioServerHost } from "@jangmanj/mcp/server-transport";

const server = new McpServer({ serverInfo: { name: "demo", version: "1" } });
server.registerTool({
  name: "echo",
  inputSchema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
  },
  handler: ({ message }) => ({ content: [{ type: "text", text: message }] }),
});

await new StdioServerHost({ server }).listen();
```

Run the client from the same directory. It starts the server for you:

```sh
node --input-type=module <<'JS'
import { connect } from "@jangmanj/mcp/client";

const connection = await connect({ stdio: { command: "node", args: ["echo.mjs"] } });
try {
  const result = await connection.tools.call("echo", { message: "hello" });
  console.log(result.content[0].raw.text);
} finally {
  await connection.close();
}
JS
```

The client prints `hello` and closes the child process. No network service or credentials are needed.

## Pi extension

Install the package in Pi. The adapter and library share one version. The npm command installs the current release of both:

```sh
pi install npm:@jangmanj/mcp
```

<details>
<summary>Install from GitHub or a local checkout instead</summary>

Choose one source. The Git command follows the repository’s default branch. From a built checkout, the local command uses that directory directly.

```sh
pi install git:github.com/JangMan-J/mcp
pi install ./path/to/mcp
```

</details>

The extension takes over `/mcp` from Pi’s built-in MCP support. Start Pi or run `/reload` in an existing session, then use `/mcp` to see connection status. It reads `~/.pi/agent/mcp.json` (or `$PI_CODING_AGENT_DIR/mcp.json`) and `.pi/mcp.json` in trusted projects.

To try the server above, add this entry to `.pi/mcp.json` in the directory containing `echo.mjs`:

```json
{
  "mcpServers": {
    "demo": { "command": "node", "args": ["echo.mjs"], "exposure": "direct" }
  }
}
```

After `/reload`, `/mcp tools demo` lists `mcp__demo__echo`. For other servers, replace `demo` with the configured name.

| Pi command | Effect |
| --- | --- |
| `/mcp reconnect demo` | Reopen the connection and refresh the tool list. |
| `/mcp enable demo`, `/mcp disable demo` | Start or stop using a configured server. |
| `/mcp exposure demo deferred` | Change how Pi exposes the server’s tools. Append a tool pattern for a session-only override. |
| `/mcp events demo` | Inspect active subscriptions. Use `/mcp subscribe demo <event>` or `/mcp unsubscribe demo <event>` to change them. |
| `/mcp prompts demo`, `/mcp resources demo` | List prompts or resources. `/mcp prompt demo <prompt>` sends a prompt to the session. |
| `/mcp skills demo`, `/mcp skill demo <uri>` | List advertised skills or read a skill from its server. |
| `/mcp task demo <taskId>` | Get task status. Append `cancel` to cancel the task or `update` to respond to a request for input. |
| `/mcp card <url-or-domain>` | Inspect server cards. Append a connected server’s name to compare the first card with live discovery. |
| `/mcp login demo`, `/mcp logout demo` | Start OAuth sign-in for an HTTP server or remove stored credentials. |

## API

| Import | Use it for |
| --- | --- |
| `@jangmanj/mcp/client` | `connect()`, `TaskHandle` and the high-level connection API. |
| `@jangmanj/mcp`, `@jangmanj/mcp/core` | `McpClient`, request lifecycle, JSON-RPC and `Outcome` handling. |
| `@jangmanj/mcp/ops` | Tool, prompt, resource and completion operations through `createOps()`. |
| `@jangmanj/mcp/transport-stdio`, `@jangmanj/mcp/transport-http` | Child-process and HTTP client transports. |
| `@jangmanj/mcp/server` | `McpServer`, tool schemas, resource templates, prompts and skill manifests. |
| `@jangmanj/mcp/server-transport` | stdio and HTTP hosts, bearer authentication and protected resource metadata. |
| `@jangmanj/mcp/server-events` | `EventBus`, `EventsServer`, `SubscriptionsServer`, `TaskCenter` and notices. |
| `@jangmanj/mcp/mrtr-cache` | Multi-round tool requests, elicitation, result caching, subscriptions and tasks. |
| `@jangmanj/mcp/ext-events` | Named event streams and polling with cursors. |
| `@jangmanj/mcp/ext-skills` | Skill discovery, caching and verified file reads. |
| `@jangmanj/mcp/ext-server-cards` | Build, fetch and compare server cards and catalogs. |
| `@jangmanj/mcp/auth`, `@jangmanj/mcp/callback` | Bearer tokens, OAuth, client credentials and redirect listeners. |
| `@jangmanj/mcp/telemetry-otel` | OpenTelemetry client spans and transport instrumentation. |
| `@jangmanj/mcp/testing` | `createToolServer()` and `InMemoryTransport` for tests without sockets or subprocesses. |

For an HTTP server that offers tasks and skills, enable both when connecting. This example returns the skill catalog alongside a tool result or a task’s current status. `listAll()` and `get()` return `Outcome` objects. Check `kind` before reading `value`.

```js
import { connect, TaskHandle } from "@jangmanj/mcp/client";

export async function startJob(url, tool, args) {
  const connection = await connect({ http: { url }, tasks: true, skills: true });
  try {
    const skills = await connection.skills.listAll();
    const result = await connection.tasks.call(tool, args);
    if (result instanceof TaskHandle) {
      return { skills, taskId: result.id, status: await result.get() };
    }
    return { skills, result };
  } finally {
    await connection.close();
  }
}
```

## How it works

### Requests and reconnects

`connect()` accepts `stdio`, `http` or a custom `transport`. It builds an `McpClient` and exposes the operations as `connection.ops`. Use that interface when you need to branch on `Outcome.kind`, for example to distinguish a tool error from a transport failure where a write may already have reached the server. Request options include `signal`, `timeoutMs` and `onProgress`.

HTTP requests carry protocol metadata in `_meta`. The client strips `Mcp-Session-Id`. For workflows that span calls, pass the handle returned by the first tool to subsequent calls. The lower-level `StatefulClient` can reuse a `ResultCache` across connections. Entries expire by TTL or when a change notification invalidates them.

`reconnectOnDrop: true` lets the client rebuild a dropped connection and retry a tool call once. Use it for calls that are safe to repeat. A custom transport needs a factory for this to work. With `discover`, `tasks` or `skills` enabled, the client runs `server/discover` on connection and again before switching to a replacement. `connection.serverCard()` fetches the HTTP endpoint’s public card without forwarding MCP credentials. Card metadata does not grant capabilities.

For tests, pass `createToolServer()` a map of tool names to handlers and use the returned transport with `connect({ transport })`. Throw `FakeJsonRpcError` from a handler to simulate a server error. `transport.push(notification, requestId)` injects a notification into an active stream.

### Notifications and events

`connection.listen({ tools: true })` opens `subscriptions/listen`. Await `subscription.acknowledged` to check `granted` and `unsupported`, then iterate `subscription.events`. The filter also accepts `prompts`, `resources`, `resourceUris`, `taskIds` and `events`. The last flag reports changes to the event **catalog**, not occurrences of a named event.

For occurrences, call `await connection.events.subscribe("mail", { folder: "inbox" })` and iterate the returned subscription with `for await`. Iteration opens `events/stream`. Use `subscription.poll()` for explicit pull and `subscription.close()` when finished. The client checks event support lazily if it has not already discovered capabilities.

### Serving requests and streams

`McpServer.handleRequest()` dispatches ordinary calls. `openStream()` routes `subscriptions/listen` and `events/stream` to a `PushChannel`. Both hosts supply the channel and handle cancellation. `StdioServerHost` uses newline-delimited JSON-RPC, so reserve stdout for the protocol. `HttpServerHost` accepts POST requests at `/mcp`, streams replies over SSE and serves `GET /healthz`. It checks the origin, accepted media types and the protocol, method, name and parameter headers against the request body.

Use `SubscriptionsServer` for list changes and resource updates, `EventsServer` for named streams and `TaskCenter` for task state. `registerSkill()` publishes a manifest with file sizes and SHA-256 hashes. Clients read files through `resources/read`. For multi-round requests, `inputRequired()` asks for more input and `MrtrRegistry` tracks single-use retries. The `requestState` helpers use HMAC to detect tampering.

For HTTP discovery, pass `serverCard` to `HttpServerHost` to serve `/mcp/server-card` and `/.well-known/ai-catalog.json` with the default endpoint path. To serve those documents yourself, use `buildServerCard()` and `buildAiCatalog()` from `@jangmanj/mcp/ext-server-cards`.

### Authentication and callbacks

Set `http.authProvider` to `ConfiguredBearer`, `ClientCredentialsAuth` or `OAuthAuthorization`. Interactive OAuth uses browser, consent and redirect callbacks. `startLoopbackRedirect()` listens on an ephemeral loopback port. `startHostedRedirect()` accepts a configured redirect URI, checks the host and matches pending requests by `state`.

If the callback runs in a separate process, `mcp-callback --redirect-uri <url> --once` prints one JSON object per event to stdout and exits after the first relayed callback. Treat that output as sensitive: it can contain an authorization code. Use `--trust-proxy` only behind a proxy that sets `X-Forwarded-Host` itself. `mcp-callback --help` lists the bind, TLS and timeout options.

### Pi configuration and storage

The adapter in `adapters/pi/` uses the library’s core client and extensions directly. File entries take precedence over servers registered by other Pi extensions. A trusted project can replace a user server or override just `enabled`, `exposure`, `toolExposure`, `subscribe` and `eventDelivery`. Keep `auth` and `oauth` in the user file. Values can interpolate `${VAR}` or `${VAR:-fallback}`. A value starting with `!` runs a local command, so review project configuration before trusting it.

The default `codemode` exposure registers tools as `deferred` in Pi. Other choices are `direct`, `deferred` and `hidden`. An exact `toolExposure` key wins over the first matching `*` pattern. To receive push events, set `subscribe` to an allowlist such as `["mail"]` or `true` for all advertised events. Delivery can trigger a turn. `eventDelivery` defaults to `followUp` and also accepts `steer` or `nextTurn`.

For HTTP servers, `auth.provider` selects a Pi provider token. For interactive OAuth, `/mcp login <name>` opens the browser for sign-in with PKCE. The `oauth` settings include `clientId`, `clientSecret`, `clientName`, `scope`, `callbackUrl`, `callbackPort` and `authServerMetadataUrl`. An explicit `callbackUrl` takes precedence over `callbackPort`.

The adapter stores OAuth credentials in `mcp-oauth.json` and rotates `mcp.log` in the Pi agent directory. It saves long text results to temporary files and shows the beginning, end and file path in the session.

## Build from source

The TypeScript workspaces use `NodeNext` module resolution. From a checkout with Node.js 22.19.0 or newer and npm, run the same checks as CI:

```sh
npm ci
npm run check
npm pack --dry-run
npm run smoke:pack
```

`npm run check` builds the workspaces, checks types and dependencies, verifies the [protocol coverage matrix](SPEC.md) and runs the tests. `npm run smoke:pack` installs the tarball in a temporary project, checks ESM imports, CommonJS and TypeScript, and exercises the callback CLI.

---

<div align="center">

[MIT License](LICENSE)

</div>
