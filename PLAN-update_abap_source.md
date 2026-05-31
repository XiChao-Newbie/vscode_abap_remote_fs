# 给 MCP 加一个写 ABAP 源代码的工具：`update_abap_source`（MCP-only）

## Context

项目已经把 ~40 个 LM tool 通过 `abap-fs` tag 自动暴露给 MCP server（[mcpServer.ts:220-309](client/src/services/mcpServer.ts#L220-L309)），但目前涉及 ABAP **源代码写入**的工具只有：

- `create_object_programmatically` — 只能**创建空壳**对象
- `manage_text_elements` — 只能改文本元素表
- `create_test_include` — 只能添加测试 include 骨架

GitHub Copilot 现在能改 ABAP 代码，靠的是 **VSCode 内置的 file edit 工具**直接对 `adt://` URI 上的 document 做编辑——保存时由 [FsProvider.writeFile()](client/src/fs/FsProvider.ts#L223-L250) 自动走 lock → 选 transport → write → unlock 的流程。**外部 MCP 客户端（Claude Desktop / Cursor / 其它 agent）拿不到这个能力**，所以它们没法用本扩展真正修改 ABAP 代码。

新增 `update_abap_source` 工具补齐这个缺口：给定一个 ABAP 对象的 `adt://` workspace URI 和新的源代码，把代码写回 SAP，并自动激活；激活失败时返回结构化错误供 agent 自行修源后重试。

## 关键约束：不影响 Copilot 现有行为

新工具**只能被外部 MCP 客户端看到**，不得进入 VSCode 的 `vscode.lm.tools` 列表，否则 Copilot Chat（agent 模式）会自动发现并选用，可能干扰它当前依赖原生 file edit 工具+FsProvider 的工作流。

机制上：[toolRegistry.ts](client/src/services/lm-tools/toolRegistry.ts) 中的 `registerToolWithRegistry` 同时调用 `vscode.lm.registerTool()`（注册到全局 LM API，Copilot 可见）和 `toolRegistry.set()`（MCP server 直查的本地映射）。Copilot 还要求工具同时在 [client/package.json](client/package.json) 的 `contributes.languageModelTools` 里声明。

→ **新工具一律不走这两条路**，单独搞一个 **MCP-only registry**，并修改 mcpServer 的发现逻辑同时从两处收集 tool。

## 设计要点

| 维度 | 决策 |
|---|---|
| 暴露面 | **仅 MCP**：不调用 `vscode.lm.registerTool`，不在 `package.json` 声明 `languageModelTools` |
| 编辑粒度 | **整段源码替换**（与 ADT `setObjectSource` 语义一致；agent 应先 `get_abap_object_lines` 拿原文再传完整新内容回来） |
| 范围 | **仅更新已存在对象**（创建空对象继续走 `create_object_programmatically`） |
| 激活 | **始终自动激活**。失败时**保留写入**（代码已落 SAP，对象处于 inactive），把每条 syntax/check 错误（含 file/line/severity/message）以**结构化文本**返回给 agent，agent 据此修源后再次调用本工具 → 自动重新写入并再次激活 |
| Transport 选择 | **复用现有 UI**：通过 `workspace.fs.writeFile()` 走 [FsProvider.writeFile](client/src/fs/FsProvider.ts#L223-L250)，会自动调 [`selectTransportIfNeeded`](client/src/adt/AdtTransports.ts#L151) 弹出 transport dialog。这是 VSCode 端的 UI，不是 LM 工具 confirmation——不会影响 Copilot 的工具列表 |
| 输入 | `workspaceUri`（形如 `adt://dev100/.../zfoo.prog.abap`，由现有 `get_abap_object_workspace_uri` 工具产生）+ `source`（新源码） |

## 实施步骤

### 1. 新文件：`client/src/services/mcp-only-tools/mcpOnlyRegistry.ts`

新增一个独立的 registry，**完全不接触 `vscode.lm` API**：

```ts
import { z } from "zod"

export interface McpOnlyTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>     // JSON Schema，复用 mcpServer 已有的 jsonSchemaToZod
  invoke: (args: Record<string, unknown>) => Promise<string>  // 直接返回 markdown 文本
}

export const mcpOnlyRegistry = new Map<string, McpOnlyTool>()

export function registerMcpOnlyTool(tool: McpOnlyTool): void {
  mcpOnlyRegistry.set(tool.name, tool)
}
```

> 故意定义比 `vscode.LanguageModelTool` 更瘦的接口——不需要 prepareInvocation/confirmation（MCP server 反正会绕过它），返回 string 直接当 markdown，由 mcpServer 包成 `{ type: "text", text }`。

### 2. 新文件：`client/src/services/mcp-only-tools/updateAbapSourceTool.ts`

```ts
import * as vscode from "vscode"
import { Buffer } from "buffer"
import { isAbapFile } from "abapfs"
import { getOrCreateRoot } from "../../adt/conections"
import { AdtObjectActivator } from "../../adt/operations/AdtObjectActivator"
import { logTelemetry } from "../telemetry"
import { registerMcpOnlyTool } from "./mcpOnlyRegistry"

interface IParams { workspaceUri: string; source: string }

export function registerUpdateAbapSourceTool(): void {
  registerMcpOnlyTool({
    name: "update_abap_source",
    description:
      "Replace the full source code of an EXISTING ABAP object and automatically activate. " +
      "Use after get_abap_object_workspace_uri. The tool writes via the VSCode adt:// FileSystemProvider, " +
      "which handles lock acquisition and transport-request selection (a dialog may appear in VSCode). " +
      "If activation fails, the source is still saved and the tool returns structured syntax/check errors so " +
      "the agent can fix the source and call this tool again.",
    inputSchema: {
      type: "object",
      required: ["workspaceUri", "source"],
      properties: {
        workspaceUri: { type: "string", description: "adt:// workspace URI from get_abap_object_workspace_uri" },
        source:       { type: "string", description: "Complete new source code (replaces entire object source)" }
      }
    },
    invoke: async (args) => {
      const { workspaceUri, source } = args as unknown as IParams
      logTelemetry("tool_update_abap_source_called", {})

      const uri = vscode.Uri.parse(workspaceUri)
      if (uri.scheme !== "adt") throw new Error("workspaceUri must use adt:// scheme")

      const root = await getOrCreateRoot(uri.authority)
      const node = await root.getNodeAsync(uri.path)
      if (!isAbapFile(node)) throw new Error(`Not a writable ABAP source: ${workspaceUri}`)

      // Refuse if the user has unsaved edits to the same object — avoid clobbering them.
      const dirty = vscode.workspace.textDocuments.find(
        d => d.uri.toString() === uri.toString() && d.isDirty
      )
      if (dirty) throw new Error(`Editor for ${workspaceUri} has unsaved changes; save or revert first`)

      // 1) Write — FsProvider handles lock / transport dialog / unlock
      await vscode.workspace.fs.writeFile(uri, Buffer.from(source, "utf8"))

      // 2) Activate (interactive=false → no UI dialog)
      const activator = AdtObjectActivator.get(uri.authority)
      const result = await activator.activate(node.object, uri, false)

      if (result.ok) {
        return `**✅ Updated and activated** ${node.object.name}\n` +
               `• Workspace URI: \`${workspaceUri}\`\n` +
               `• Source bytes: ${source.length}`
      }
      return `**⚠️ Source written but activation failed** for ${node.object.name}\n\n` +
             `**Summary:** ${result.summary ?? "(no summary)"}\n\n` +
             `**Details:**\n\`\`\`\n${result.details ?? "(no details)"}\n\`\`\`\n\n` +
             `**Next step:** fix the syntax/check errors and call \`update_abap_source\` again with the corrected full source. ` +
             `The object is currently inactive in SAP.`
    }
  })
}
```

**关于错误循环**：[AdtObjectActivator.activate](client/src/adt/operations/AdtObjectActivator.ts#L544) 已经把 ADT 返回的 syntax check messages 通过 [summarizeFailure](client/src/adt/operations/AdtObjectActivator.ts#L380-L398) 聚合成 `summary` + `details`（grouped by source location），可以直接序列化给 agent。MCP server 拿到文本后会原样转给外部 agent，agent 收到的就是带文件名/行号的明确错误，足以修源后再次调用。**关键不变量**：写入永远先于激活；写失败 → 工具直接 throw（agent 不会拿到"已部分写入"的错觉）；写成功但激活失败 → 返回结构化错误，对象保留为 inactive 等待下一次 `update_abap_source` 修补。

### 3. 修改：[client/src/services/mcpServer.ts](client/src/services/mcpServer.ts)

在 `createMcpServer()` 里，紧跟现有的 `for (const tool of abapTools)` 循环之后追加一段：

```ts
// MCP-only tools (not registered with vscode.lm — invisible to Copilot)
for (const tool of mcpOnlyRegistry.values()) {
  const zodSchema = jsonSchemaToZod(tool.inputSchema)
  server.registerTool(
    tool.name,
    { title: tool.name.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase()),
      description: tool.description,
      inputSchema: zodSchema },
    async (args) => {
      try {
        const text = await tool.invoke(args)
        return { content: [{ type: "text" as const, text }] }
      } catch (e) {
        return { content: [{ type: "text" as const, text: `❌ Error invoking ${tool.name}: ${e instanceof Error ? e.message : String(e)}` }],
                 isError: true }
      }
    }
  )
}
```

注意复用模块顶部已经有的 `jsonSchemaToZod` 函数，无需重写。

### 4. 修改：[client/src/extension.ts](client/src/extension.ts)

在 `initializeMcpServer(context)` **之前**调用 `registerUpdateAbapSourceTool()`（顺序很关键——MCP 服务器启动时会读取 registry 快照）。具体位置：紧挨现有 `registerAllTools(context)` 之后加一行。

### 5. 不动的地方（重点确认）

- **不**修改 `client/package.json`（不加 `languageModelTools` 条目 → Copilot 看不到这个工具）
- **不**调 `vscode.lm.registerTool` / `registerToolWithRegistry`（→ `vscode.lm.tools` 列表里没有它，agent-mode Copilot 自动选工具时也跳过）
- 现有 ~40 个 lm-tools 一行不动

### 6. 测试

新文件 `client/src/services/mcp-only-tools/updateAbapSourceTool.test.ts`，对照 [createObjectTool.test.ts](client/src/services/lm-tools/createObjectTool.test.ts) 的 mock 风格写：
- 非 `adt://` URI → throw
- 节点不是 AbapFile → throw
- 同 URI 上有 dirty editor → throw
- 成功路径：mock `workspace.fs.writeFile` + `AdtObjectActivator.get().activate()` 返回 `{ ok: true }`，验证返回 markdown 含 `Updated and activated`
- **激活失败路径**：mock activate 返回 `{ ok: false, summary, details }`，验证返回 markdown 含 summary/details 且明确提示 agent 重试

## 验证

新工具的真正使命是给**外部 agent**通过 MCP 使用，所以验证以 MCP 端到端为主，并且必须确认 **Copilot 那一侧零变化**。

1. **本地编译**：`cd client && npm run compile`
2. **在 VSCode 中起插件**（F5 launch），连接到 dev SAP；确认 `abapfs.mcpServer.autoStart` 已开（默认 4847 端口）
3. **Copilot 隔离回归**：在 Copilot Chat 里输入 `#`，确认列出的工具中**没有** `update_abap_source`；切到 agent 模式让 Copilot 改一段 ABAP 代码，确认它仍然走"原生 file edit + 保存"路径，行为与改动前一致
4. **MCP 工具发现**：`curl -H "Authorization: Bearer <apiKey>" -X POST http://127.0.0.1:4847/mcp` 发 `tools/list`，确认结果里出现 `update_abap_source`，schema 两字段齐全
5. **从外部 agent 端到端调用**（推荐用本机另一份 Claude Code / mcp-inspector）：
   - 先调 `get_abap_object_workspace_uri` 拿一个测试 program（如 `ZTEST_UPDATE`）的 workspace URI
   - 调 `update_abap_source`，传 URI + 故意有 syntax 错误的源码
   - 验证返回 markdown 含 `activation failed` + 错误位置/消息
   - 再次调 `update_abap_source` 传修复后的源码 → 返回 `Updated and activated`
   - `get_abap_object_lines` 读回确认 SAP 端最终源码正确且对象 active
   - 中途 transport dialog 在 VSCode 端正常弹出（外部 agent 等 RPC 返回 → 用户在 VSCode 选 transport → agent 收到结果，符合预期）
6. **错误路径**：传不存在的 URI / 非 `adt://` URI / 同 URI 上有 dirty editor，确认报错信息清晰且不会留下未释放的 lock
7. **回归**：`cd client && npm test` 确保现有 lm-tool 测试全部通过

## 不在范围内

- **行范围片段替换**（`startLine`/`endLine`）—— ADT 没有原生 patch API，行号管理/CRLF/lockId 之间易错；如未来真需要再加 `patch_abap_source`
- **创建新对象** —— 继续用现有的 `create_object_programmatically`
- **批量更新多个对象** —— agent 多次调用即可
