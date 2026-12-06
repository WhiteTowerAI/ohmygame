# 调研：更多 Agent、ACP 和对话中换 Agent（2026-12-06）

M38 之前做的。结论见[决定](../decisions.md)：Claude Code、Codex、Pi 保持原生驱动，别的走一个通用 ACP 驱动，都由插件清单声明。

## 旧版和 Next 现在

- 旧版：插件清单的 `contributes.agents` 写命令、参数、登录命令、安装地址、图标，应用里一个通用 ACP 驱动（`src/daemon/agent-runtimes/acp.ts`，约 1000 行）。ohmygame-plugins 里有 Antigravity（`agy acp --process-per-session`）、Gemini CLI（`gemini --acp`）、CodeBuddy（`codebuddy --acp`）、Command Code（`command-code acp`）。换 Agent 时把对话整理成一段交接（`handoff.ts`），新 Agent 能用 `recall_history` 翻细节。
- Next：引擎里写死三个驱动（`chat/claude.ts`、`codex.ts`、`pi.ts`，各约 600 行），没有 ACP，插件不能加 Agent。对话里能换同一个 Agent 的模型，换不了 Agent。「改了重发」接不上原会话时开新会话、带上说过的话（`handoffOf`），换 Agent 可以用同一套。
- `/` 菜单：Claude Code 只开了 `/compact`、`/context`、`/usage`（别的内置命令在 `claude -p` 里没意义或界面已经有）加 Skill 和自己的命令；Codex 只列 Skill；Pi 列自己的命令。

## ACP 现在有什么

来源：[协议概览](https://agentclientprotocol.com/protocol/overview)、[斜杠命令](https://agentclientprotocol.com/protocol/slash-commands)、[RFD 进展](https://agentclientprotocol.com/rfds/updates.md)、[会话配置](https://agentclientprotocol.com/rfds/session-config-options)、[用量](https://agentclientprotocol.com/rfds/session-usage)、[注册表](https://agentclientprotocol.com/rfds/acp-agent-registry)。

- 基本：`initialize`、`authenticate`、`session/new`、`session/prompt`、`session/cancel`；Agent 问客户端 `session/request_permission`；进度都在 `session/update`（消息、思考、工具调用、计划、命令列表、模式、提示、压缩、子 Agent）。
- 已完成的 RFD：`session/list`、`resume`、`close`、`delete`，会话配置（`configOptions`，类别 `model`、`mode`、`thought_level`，用 `session/set_config_option` 改；单独的 `set_model` 已删），用量（`usage_update`：上下文大小、累计费用），提问（elicitation），登录方式，客户端给的系统提示，额外目录，注册表。
- 还没定的：`session/fork`（草案，另有按位置分叉的 Session Cursors 草案），每轮 token（草案），ACP v2（Preview）。订阅额度（5 小时、每周）不在 ACP 里，RFD 说以后另议。
- 斜杠命令：Agent 用 `available_commands_update` 报（名字、说明、输入提示），客户端把 `/名字 参数` 当普通文字发。
- 扩展：`_meta` 字段、下划线开头的方法、握手时声明的能力。
- 注册表：`registry.json`（`cdn.agentclientprotocol.com/registry/v1/latest/`），每个 Agent 写 id、名字、版本、说明、分发方式（各平台的二进制、`npx`、`uvx`），要求支持一种登录方式。

## 实测：本机的 CLI 握手

临时家目录（`HOME`、`XDG_*`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME` 都指到临时目录），所以都没登录；做完删了，真实家目录里没有新文件。

| Agent | 版本 | 握手报的能力 | 没登录时新建会话 |
| --- | --- | --- | --- |
| agy `acp --process-per-session` | 1.5.25 | 接续、关闭、加载、列出、额外目录、分叉；MCP 走 HTTP；`_meta.antigravity.systemPrompt.append`；四种登录（Google、企业、Gemini key、Vertex） | 「Authentication required」 |
| OpenCode `acp` | 2.1.0 | 加载、接续、关闭、删除、列出、额外目录、分叉；MCP 走 HTTP | 能建：`configOptions` 有模型（免费模型 10 个）和模式（build、plan），命令 `/init`、`/review`、`/compact` |
| Gemini CLI `--acp` | 0.72.0 | 加载；图片、音频；MCP 走 HTTP、SSE；四种登录 | 「Gemini API key is missing」 |

## 主流 Agent 的官方转接程序

- `@agentclientprotocol/claude-agent-acp`（Apache-2.0）：底下是 Claude Agent SDK；自己的命令、`/mcp`、`/plugin`，v2（Preview）有列出、接续、分叉（按位置）、删除、标题；带一份 `claude`（darwin-arm64 约 384 MB），`CLAUDE_CODE_EXECUTABLE` 可以指到装好的。
- `@agentclientprotocol/codex-acp`（Apache-2.0，原 `zed-industries/codex-acp` 已归档）：底下是 Codex App Server；`/status`、`/mcp`、`/skills`、`/goal`、`/review`、`/compact`、`/logout` 和 Skill；分叉、回滚、插话是它自己的扩展；带一份 `codex`（约 413 MB），`CODEX_PATH` 可以指到装好的。
- `pi-acp`（MIT，个人维护）：驱动 `pi --mode rpc`；不转 MCP，不转权限。

实测（临时家目录，`HOME`、`XDG_*`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME` 指到临时目录，做完删了）：

- `claude-agent-acp` 0.115.0：没登录也能握手、建会话。能力有加载、接续、关闭、删除、分叉、列出、额外目录、标题、覆盖系统提示；`_meta` 里有插话（steering）、排队。模式五个（Manual、Accept edits、Plan、Auto、Bypass permissions），`configOptions` 有模型、思考强度（`thought_level`）、快速模式（`speed`）、Ultracode（`model_config`）、模式；命令列表连 Skill 一起报。
- `codex-acp`：`CODEX_HOME` 指的文件夹不存在时底下的 Codex 直接退出，握手报错（`Codex process has exited with code 1`），没再试。

这些都是我们的原生驱动已经有的，换成转接程序没多得什么，结论不变。

和我们的原生驱动比，转接程序底下是同一个接口，多一层进程，少的是 ACP 没有的东西：订阅额度、按轮分叉（要 v2 或各自扩展）、每轮费用。所以这三个保持原生。

## 别人怎么做

维护者提到，T3 Code 和 Orca 都是混合的：主流几家写专门的对接，长尾的走 ACP。

## 对话中换 Agent

- A 每次换都开新会话加交接：简单，但每次只剩摘要，来回换会话越来越多。
- B 同一个对话里每个 Agent 一个会话，换回来接着用，只补离开后的：会话数不超过用过的 Agent 数，换回来有它自己的完整上下文；要处理它记得的文件可能已经变了（列出改过的文件）。
- C 换 Agent 就开新对话：一件事拆成几个对话。

最常见的是额度用完换一个、恢复了换回来，选 B；回到某条消息、分支跨过换 Agent 的地方时，退回 A。
