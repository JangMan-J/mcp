<div align="center">

# @jangmanj/mcp

**用 Node.js 构建 MCP 客户端和服务器，或将 Pi 接入已有的 MCP 服务器。**

[English](README.md) · **简体中文**

[主要功能](#主要功能) · [快速上手](#快速上手) · [Pi 扩展](#pi-扩展) · [API](#api) · [工作原理](#工作原理) · [从源码构建](#从源码构建)

</div>

`@jangmanj/mcp` 是实现模型上下文协议（MCP）的 Node.js 库。客户端既可以启动本地进程，通过标准输入和标准输出与它通信，也可以通过流式 HTTP（Streamable HTTP）访问远程服务器。同一个包还提供这两种传输方式的服务器实现，以及读取 `mcp.json` 的 Pi 扩展。

连接前请先核对协议版本。本包面向 MCP `2026-07-28`，随每个请求发送协议元数据，无法连接要求先执行旧版 `initialize` 握手的服务器。本包不渲染 MCP Apps，Pi 扩展也会过滤掉 `ui://` 资源。

## 主要功能

- **发现并调用工具。** `connection.tools.list()` 自动遍历分页结果。`connection.tools.call()` 返回调用结果，失败时抛出 `McpOutcomeError`。
- **两种传输方式共用同一套处理函数。** 在 `McpServer` 上注册工具后，选择 `StdioServerHost` 作为子进程运行，或用 `HttpServerHost` 提供网络服务。
- **监听变更。** 用 `connection.listen()` 跟踪工具列表、资源等的变化。要在某个事件发生时收到通知，用 `connection.events.subscribe()` 按事件名订阅。
- **跟踪长时间运行的任务。** 启用 `tasks: true` 后，`connection.tasks.call()` 可能返回 `TaskHandle`。保留这个句柄，重新连接后仍能查询进度或取消任务。
- **在 Pi 中使用工具。** 用 `/mcp` 查看已连接的服务器，指定哪些工具在会话中可见，以及哪些事件可以触发新一轮对话。

## 快速上手

需要 Node.js 22.19.0 或更高版本。如果已有 MCP 服务器，只想在 Pi 中使用，可以直接查看 [Pi 扩展](#pi-扩展)。

```sh
npm install @jangmanj/mcp
```

在安装了该包的项目中，将下面的服务器代码保存为 `echo.mjs`。它接收一个字符串，再把原文作为文本结果返回。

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

在同一目录下运行客户端。它会启动服务器，列出可用工具，然后调用 `echo`：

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

第一行是工具名，第二行是服务器返回的文本。客户端在 `finally` 中关闭子进程。这个示例不需要监听端口或提供凭据。

## Pi 扩展

在 Pi 中安装此包后，扩展会接管 `/mcp` 命令，替代 Pi 内置的 MCP 功能：

```sh
pi install npm:@jangmanj/mcp
```

<details>
<summary>从 GitHub 或已构建的本地仓库安装</summary>

选择一种来源即可。Git 地址使用仓库的默认分支。本地安装时，将示例路径换成实际的仓库目录。

```sh
pi install git:github.com/JangMan-J/mcp
pi install ./path/to/mcp
```

</details>

扩展读取 `~/.pi/agent/mcp.json`（或 `$PI_CODING_AGENT_DIR/mcp.json`），在受信任的项目中还会读取 `.pi/mcp.json`。信任项目前请先检查配置：项目可以启动进程，以 `!` 开头的值还可能执行本地命令。

要试用上面的服务器，在包含 `echo.mjs` 的项目中将以下配置加入 `.pi/mcp.json`：

```json
{
  "mcpServers": {
    "demo": { "command": "node", "args": ["echo.mjs"], "exposure": "direct" }
  }
}
```

在该目录启动 Pi，或在已打开的会话中运行 `/reload`。执行 `/mcp tools demo` 应能看到 `mcp__demo__echo`。示例服务器只提供一个工具。试用其他命令时，请将 `demo` 换成支持相应功能的服务器名称。

| Pi 命令 | 用途 |
| --- | --- |
| `/mcp` | 查看已配置的服务器和连接状态。 |
| `/mcp reconnect demo` | 重新连接并刷新工具列表。 |
| `/mcp enable demo`、`/mcp disable demo` | 在配置文件中启用或停用服务器。 |
| `/mcp exposure demo deferred` | 更改工具的可见性。追加工具匹配模式时，只在当前会话生效。 |
| `/mcp events demo` | 查看订阅。用 `/mcp subscribe demo <event>` 订阅，或用 `/mcp unsubscribe demo <event>` 取消订阅。 |
| `/mcp prompts demo`、`/mcp resources demo` | 列出提示词或资源。用 `/mcp prompt demo <prompt>` 把提示词发到会话中。 |
| `/mcp skills demo`、`/mcp skill demo <uri>` | 列出技能，或按需读取指定技能。 |
| `/mcp task demo <taskId>` | 查询任务状态。追加 `cancel` 取消任务，或追加 `update` 提供输入。 |
| `/mcp card <url-or-domain>` | 获取公开的服务器卡片。追加已连接的服务器名称，可与实时发现结果比较。 |
| `/mcp login demo`、`/mcp logout demo` | 通过 OAuth 登录 HTTP 服务器，或删除本地保存的凭据。 |

## API

| 导入路径 | 用途 |
| --- | --- |
| `@jangmanj/mcp/client` | 用 `connect()` 建立连接，用 `TaskHandle` 跟踪任务，用 `McpOutcomeError` 处理调用错误。 |
| `@jangmanj/mcp`、`@jangmanj/mcp/core` | 用 `McpClient` 管理 JSON-RPC 请求并检查 `Outcome`。 |
| `@jangmanj/mcp/ops` | 用 `createOps()` 调用工具、访问资源、获取提示词和补全参数。 |
| `@jangmanj/mcp/transport-stdio`、`@jangmanj/mcp/transport-http` | 直接管理子进程或流式 HTTP 连接。 |
| `@jangmanj/mcp/server` | 在 `McpServer` 上注册工具、提示词、资源模板和技能。 |
| `@jangmanj/mcp/server-transport` | 通过标准输入输出或 HTTP 提供服务，配置 Bearer 认证。 |
| `@jangmanj/mcp/server-events` | 用 `SubscriptionsServer` 和 `EventsServer` 发布变更和事件，用 `TaskCenter` 管理任务。 |
| `@jangmanj/mcp/mrtr-cache` | 处理多轮请求、收集输入、缓存结果和管理任务。 |
| `@jangmanj/mcp/ext-events` | 订阅指定名称的事件流，或用游标轮询。 |
| `@jangmanj/mcp/ext-skills` | 发现技能并按清单校验文件。 |
| `@jangmanj/mcp/ext-server-cards` | 生成、获取和比较服务器卡片及目录。 |
| `@jangmanj/mcp/auth`、`@jangmanj/mcp/callback` | 配置 OAuth、客户端凭据和重定向监听器。 |
| `@jangmanj/mcp/telemetry-otel` | 用 OpenTelemetry 跟踪客户端调用和传输过程。 |
| `@jangmanj/mcp/testing` | 用 `createToolServer()` 测试处理函数，或通过 `InMemoryTransport` 注入消息。 |

对于同时支持技能和任务的 HTTP 服务器，工具可能直接返回结果，也可能返回任务句柄。下面的函数获取技能列表，如果拿到任务句柄，就查询一次状态。`listAll()` 和 `get()` 都返回 `Outcome`，读取 `value` 前先检查 `kind`。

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

## 工作原理

### 请求与重连

`connect()` 使用 `stdio`、`http` 或自定义的 `transport` 创建 `McpClient`。客户端把协议元数据放入 `_meta`。HTTP 传输层会移除 `Mcp-Session-Id`，因此跨请求的操作需要显式传递任务 ID 等句柄。启用 `discover`、`tasks` 或 `skills` 后，客户端会在初次连接时和切换到新连接前运行 `server/discover`。

要区分工具报错和传输失败，可以通过 `connection.ops` 发起调用，检查返回值中的 `Outcome.kind`。

如果请求发出后连接断开，服务器可能已经执行了操作。只有确认重复执行不会造成问题时，才开启 `reconnectOnDrop: true`。开启后，`connection.tools.call()` 和 `connection.tasks.call()` 遇到断线会重连并重试一次，除非调用方已取消请求。直接通过 `connection.ops` 发起的调用不会这样重试。使用自定义传输时，需要提供工厂函数，让客户端能重新建立连接。

### 变更通知与具名事件

`connection.listen({ tools: true })` 会打开 `subscriptions/listen`。先等待 `subscription.acknowledged`，检查 `granted` 和 `unsupported`，再遍历 `subscription.events`。过滤条件 `{ events: true }` 只报告事件目录的变化，不会在某个具体事件发生时通知你。

例如，若服务器提供 `mail` 事件，可以调用 `await connection.events.subscribe("mail", { folder: "inbox" })`。用 `for await` 遍历返回的订阅会打开 `events/stream`，也可以显式调用 `poll()` 轮询。结束时调用 `close()`。事件投递取决于服务器的游标支持，处理时要考虑重复或遗漏。

### 服务器传输与认证

`McpServer.handleRequest()` 分发普通请求。`openStream()` 通过 `PushChannel` 处理订阅和具名事件流。标准输入输出模式下，每行是一条 JSON-RPC 消息。请将标准输出留给协议，把诊断信息写到标准错误。HTTP 服务器默认在 `/mcp` 接收 POST 请求，通过 SSE 发送流式响应，并提供 `GET /healthz`。

如果沿用默认路径，给 HTTP 服务器传入 `serverCard` 即可访问 `/mcp/server-card` 和 `/.well-known/ai-catalog.json`。客户端的 `serverCard()` 在获取公开卡片时不转发 MCP 凭据。要确认服务器当前支持哪些功能，请通过 `server/discover` 实时查询。

需要认证时，将 `http.authProvider` 设为 `ConfiguredBearer`、`ClientCredentialsAuth` 或 `OAuthAuthorization` 的实例。交互式登录可以使用 `startLoopbackRedirect()` 或 `startHostedRedirect()`。单独运行 `mcp-callback --redirect-uri <url> --once` 时，进程为每个事件输出一行 JSON，在转发首个回调后退出。标准输出可能含有授权码，请妥善保护。只有在可信代理自行设置 `X-Forwarded-Host` 时才使用 `--trust-proxy`。

### Pi 配置与存储

[Pi 适配器](adapters/pi/) 优先使用文件中的配置，而非其他扩展注册的同名服务器。受信任的项目可以替换用户配置中的服务器，也可以只覆盖 `enabled`、`exposure`、`toolExposure`、`subscribe` 和 `eventDelivery`。`auth` 和 `oauth` 只放在用户配置中。配置值支持 `${VAR}` 和 `${VAR:-fallback}` 形式的变量展开。

工具的可见性默认为 `codemode`，此时扩展会以 `deferred` 的方式向 Pi 注册工具。也可以显式设置为 `direct`、`deferred` 或 `hidden`。`toolExposure` 优先采用精确匹配，其次才是第一个匹配的 `*` 模式。默认不订阅事件。设置 `subscribe: ["mail"]` 可限定订阅范围，`subscribe: true` 则订阅服务器公布的所有事件。事件到达后可能触发新一轮对话。`eventDelivery` 默认为 `followUp`，也可选 `steer` 或 `nextTurn`。

对于 HTTP 服务器，用 `auth.provider` 选择 Pi 中对应服务商的令牌。交互式 OAuth 登录时，`oauth.callbackUrl` 优先于 `oauth.callbackPort`。在 Pi 的智能体目录下，`mcp-oauth.json` 保存 OAuth 凭据，`mcp.log` 记录诊断信息。日志超过 5 MiB 后，适配器会在下次写入前把它重命名为 `mcp.log.1`。过长的文本结果会写入临时文件，会话中只显示预览和路径。

## 从源码构建

工作区需要 Node.js 22.19.0 或更高版本和 npm。在仓库根目录运行与 CI 相同的检查：

```sh
npm ci
npm run check
npm pack --dry-run
npm run smoke:pack
```

`npm run check` 构建各工作区，检查类型、依赖和协议覆盖矩阵，并运行测试。`npm run smoke:pack` 在临时项目中安装打包产物，验证 ESM、CommonJS、TypeScript 入口和回调命令行工具。

---

<div align="center">

[协议覆盖矩阵](SPEC.md) · [事件说明](packages/ext-events/README.md) · [MIT 许可证](LICENSE)

</div>
