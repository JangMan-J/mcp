<div align="center">

# @jangmanj/mcp

**Build MCP clients and servers in Node.js or connect Pi to an existing server.**

**English** · [简体中文](README.zh-CN.md)

[What it does](#what-it-does) · [Get started](#get-started) · [Pi extension](#pi-extension) · [API](#api) · [How it works](#how-it-works) · [Build from source](#build-from-source)

</div>

`@jangmanj/mcp` is a Node.js library for the Model Context Protocol. A client can start a local process over stdio or send requests to a Streamable HTTP endpoint. The same package includes server hosts for both transports and a Pi extension that reads `mcp.json`.

Check the protocol version before connecting. This package targets MCP `2026-07-28` and sends metadata with each request. A server that requires the older `initialize` handshake won’t work. The package doesn’t render MCP Apps, and the Pi extension filters out `ui://` resources.

## What it does

- **Discover and call tools.** `connection.tools.list()` follows pagination. `connection.tools.call()` returns the result or throws `McpOutcomeError`.
- **Serve the same handlers over two transports.** Register a tool on `McpServer`, then choose `StdioServerHost` for a child process or `HttpServerHost` for a network service.
- **Follow changes.** Use `connection.listen()` for catalog and resource updates. Subscribe to a named event with `connection.events.subscribe()` to receive individual occurrences.
- **Track long jobs.** With `tasks: true`, `connection.tasks.call()` can return a `TaskHandle`. Keep the handle to check progress or cancel after reconnecting.
- **Use tools in Pi.** `/mcp` shows connected servers. Choose which tools appear in the session and which incoming events can start another turn.

## Get started

Use Node.js 22.19.0 or newer. If you already have an MCP server and only want to use it in Pi, skip to the [Pi extension](#pi-extension).

```sh
npm install @jangmanj/mcp
```

Save this server as `echo.mjs` in the project where you installed the package. It accepts one string and returns it as text.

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

Run the client from the same directory. It starts the server, lists its tools and calls `echo`:

```sh
node --input-type=module <<'JS'
import { connect } from "@jangmanj/mcp/client";

const connection = await connect({ stdio: { command: "node", args: ["echo.mjs"] } });
try {
  const tools = await connection.tools.list();
  console.log(tools.map(tool => tool.name).join(", "));
  const result = await connection.tools.call("echo", { message: "hello" });
  console.log(result.content[0].raw.text);
} finally {
  await connection.close();
}
JS
```

```text
echo
hello
```

The first line is the tool name. The second is the text returned by the server. The client closes the child process in `finally`. This example needs no port or credentials.

## Pi extension

Install the package in Pi to use its `/mcp` command in place of Pi’s built-in MCP support:

```sh
pi install npm:@jangmanj/mcp
```

<details>
<summary>Install from GitHub or a built checkout instead</summary>

Choose one source. The Git URL follows the default branch. For a local install, replace the example path with the checkout directory.

```sh
pi install git:github.com/JangMan-J/mcp
pi install ./path/to/mcp
```

</details>

The extension reads `~/.pi/agent/mcp.json` (or `$PI_CODING_AGENT_DIR/mcp.json`) and, in trusted projects, `.pi/mcp.json`. Review a project’s configuration before trusting it: it can launch processes, and values beginning with `!` can execute local commands.

To try the same server, put this entry in `.pi/mcp.json` in the project containing `echo.mjs`:

```json
{
  "mcpServers": {
    "demo": { "command": "node", "args": ["echo.mjs"], "exposure": "direct" }
  }
}
```

Start Pi in that directory or run `/reload` in an open session. `/mcp tools demo` lists `mcp__demo__echo`. The example server offers only a tool. For the other commands, replace `demo` with a server that supports the feature.

| Pi command | Effect |
| --- | --- |
| `/mcp` | Show configured servers and connection status. |
| `/mcp reconnect demo` | Reopen the connection and refresh the tool list. |
| `/mcp enable demo`, `/mcp disable demo` | Enable or disable the server in its configuration file. |
| `/mcp exposure demo deferred` | Change tool visibility. Add a tool pattern for a session-only override. |
| `/mcp events demo` | Inspect subscriptions. Use `/mcp subscribe demo <event>` or `/mcp unsubscribe demo <event>` to change them. |
| `/mcp prompts demo`, `/mcp resources demo` | List prompts or resources. Use `/mcp prompt demo <prompt>` to send a prompt to the session. |
| `/mcp skills demo`, `/mcp skill demo <uri>` | List skills or read one on demand. |
| `/mcp task demo <taskId>` | Read task status. Append `cancel` to stop it or `update` to supply input. |
| `/mcp card <url-or-domain>` | Fetch a public server card. Append a connected server name to compare it with live discovery. |
| `/mcp login demo`, `/mcp logout demo` | Sign in to an HTTP server with OAuth or remove its stored credentials. |

## API

| Import | Use it to |
| --- | --- |
| `@jangmanj/mcp/client` | Connect with `connect()`, track jobs with `TaskHandle` and handle call errors with `McpOutcomeError`. |
| `@jangmanj/mcp`, `@jangmanj/mcp/core` | Manage JSON-RPC requests and inspect `Outcome` values with `McpClient`. |
| `@jangmanj/mcp/ops` | Use `createOps()` for tools, resources, prompts and argument completion. |
| `@jangmanj/mcp/transport-stdio`, `@jangmanj/mcp/transport-http` | Control a child process or a Streamable HTTP connection directly. |
| `@jangmanj/mcp/server` | Register tools, prompts, resource templates and skills on `McpServer`. |
| `@jangmanj/mcp/server-transport` | Host the server over stdio or HTTP and configure bearer authentication. |
| `@jangmanj/mcp/server-events` | Publish changes and events with `SubscriptionsServer` and `EventsServer`. Manage tasks with `TaskCenter`. |
| `@jangmanj/mcp/mrtr-cache` | Handle multi-round requests, input collection, result caching and tasks. |
| `@jangmanj/mcp/ext-events` | Stream named events or poll with a cursor. |
| `@jangmanj/mcp/ext-skills` | Discover skills and verify files against their manifests. |
| `@jangmanj/mcp/ext-server-cards` | Build, fetch and compare server cards and catalogs. |
| `@jangmanj/mcp/auth`, `@jangmanj/mcp/callback` | Configure OAuth, client credentials and redirect listeners. |
| `@jangmanj/mcp/telemetry-otel` | Trace client calls and transports with OpenTelemetry. |
| `@jangmanj/mcp/testing` | Test handlers with `createToolServer()` or inject messages through `InMemoryTransport`. |

For an HTTP server with skills and tasks, the tool may finish immediately or return a handle. This helper collects the skill list and checks the task once. Both `listAll()` and `get()` return an `Outcome`; check `kind` before using `value`.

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

`connect()` builds an `McpClient` over `stdio`, `http` or a custom `transport`. The client puts protocol metadata in `_meta`. The HTTP transport strips `Mcp-Session-Id`, so a workflow that spans requests needs an explicit handle, such as a task ID. Enabling `discover`, `tasks` or `skills` runs `server/discover` on connection and before switching to a replacement.

Use `connection.ops` to distinguish a tool error from a transport failure by inspecting `Outcome.kind`.

If the connection drops after a write, the server may already have acted. Enable `reconnectOnDrop: true` only if it’s safe to repeat the call. On a dropped connection, `connection.tools.call()` and `connection.tasks.call()` reconnect and retry once unless the caller has aborted. Direct calls through `connection.ops` don’t get this retry. For a custom transport, supply a factory so the client can rebuild it.

### Notifications and named events

`connection.listen({ tools: true })` opens `subscriptions/listen`. Await `subscription.acknowledged` and check `granted` and `unsupported` before iterating `subscription.events`. A filter of `{ events: true }` reports changes to the event catalog. It won’t tell you when a particular event occurs.

For example, if the server advertises a `mail` event, call `await connection.events.subscribe("mail", { folder: "inbox" })`. Iterate the returned subscription with `for await` to open `events/stream`, or call `poll()` explicitly. Close it with `close()`. Delivery depends on cursor support, so account for duplicates and gaps.

### Server transports and authentication

`McpServer.handleRequest()` dispatches ordinary calls. `openStream()` routes subscriptions and named event streams through a `PushChannel`. The stdio host uses one JSON-RPC message per line. Reserve stdout for the protocol and write diagnostics to stderr. The HTTP host accepts POST requests at `/mcp` by default, streams replies over SSE and serves `GET /healthz`.

Pass `serverCard` to the HTTP host to expose `/mcp/server-card` and `/.well-known/ai-catalog.json` at the default path. The client’s `serverCard()` fetches the public card without forwarding MCP credentials. Use `server/discover` to check current capabilities.

For authenticated HTTP calls, configure `http.authProvider` with `ConfiguredBearer`, `ClientCredentialsAuth` or `OAuthAuthorization`. Interactive sign-in can use `startLoopbackRedirect()` or `startHostedRedirect()`. A separate `mcp-callback --redirect-uri <url> --once` process prints one JSON object per event and exits after the first relayed callback. Protect stdout: it may contain an authorization code. Use `--trust-proxy` only when a trusted proxy sets `X-Forwarded-Host` itself.

### Pi configuration and storage

The [Pi adapter](adapters/pi/) gives file entries precedence over servers registered by extensions. A trusted project can replace a user server or override only `enabled`, `exposure`, `toolExposure`, `subscribe` and `eventDelivery`. Keep `auth` and `oauth` in the user file. Configuration values can expand `${VAR}` and `${VAR:-fallback}`.

Default `codemode` exposure registers tools as `deferred` in Pi. Other choices are `direct`, `deferred` and `hidden`. An exact `toolExposure` key takes precedence over the first matching `*` pattern. Event subscriptions are off by default. Use `subscribe: ["mail"]` for an allowlist or `subscribe: true` for all advertised events. Delivery can start a turn. `eventDelivery` defaults to `followUp` and also accepts `steer` and `nextTurn`.

For HTTP servers, `auth.provider` selects a Pi provider token. In interactive OAuth, `oauth.callbackUrl` takes precedence over `oauth.callbackPort`. In Pi’s agent directory, `mcp-oauth.json` stores OAuth credentials. Diagnostics go to `mcp.log`. If the log exceeds 5 MiB, the adapter renames it to `mcp.log.1` before the next write. Long text results go to temporary files, with a preview and path in the session.

## Build from source

The workspaces use Node.js 22.19.0 or newer and npm. From the repository root, run the same checks as CI:

```sh
npm ci
npm run check
npm pack --dry-run
npm run smoke:pack
```

`npm run check` builds the workspaces, checks types and dependencies, verifies the protocol matrix and runs the tests. `npm run smoke:pack` installs the tarball in a temporary project and checks the ESM, CommonJS and TypeScript entry points and the callback CLI.

---

<div align="center">

[Protocol coverage](SPEC.md) · [Events](packages/ext-events/README.md) · [MIT License](LICENSE)

</div>
