# H9 调研：界面里的对话怎么驱动 Claude Code 和 Codex

日期：2026-12-04 · M6 任务 1 · 复现：`node experiments/H9/run.ts [claude|codex]`
（在系统临时目录里跑，用本机两个 CLI 自己的登录，花几美分；做完删掉临时目录和 CLI 为这次存下的会话）

这一轮只是调研和定方案。H9 本身（「和旧版应用内对话一样好用，引擎里没有 Agent 代码」）要等任务 6 用 H1 的任务对比后才算数。

## 结论

- **Claude Code 用 `claude -p` 的 stream-json，Codex 用 `codex app-server`，都直接驱动本机装好的 CLI。** 不用 Claude Agent SDK。
- **驱动是引擎里的一个模块。** 每个对话一个 CLI 子进程，事件走引擎现有的事件流，网页、手机和 `omg chat` 都看同一份。
- **确认只有一条路：对话里出现一条 `confirm`（`chat.item` 事件），谁先答算谁的。** 要确认的有两类：
  - Agent 自己要问的：写文件、跑命令。
  - `omg` 自己的 `paid`/`public` 条目：在对话里，`--yes` 不再算数，要人点。
- **第一版只做常用的那几样**，旧版的其他功能先不搬（见下）。

## 驱动方式

|  | Claude Agent SDK | `claude -p` stream-json | Codex app-server | `codex exec --json` |
| --- | --- | --- | --- | --- |
| 能继续发消息 | 能 | 能（stdin 一行一条） | 能（JSON-RPC） | 不能，一次一轮 |
| 停止 | 能 | `interrupt` 控制请求，10 ms 收尾 | `turn/interrupt`，5 ms 收尾 | 只能杀进程 |
| 把要确认的交给我们 | 回调 | `can_use_tool` 控制请求 | `item/*/requestApproval` 请求 | 不能 |
| 用本机装的 CLI | 自带一份（见下） | 是 | 是 | 是 |

**Agent SDK 不用。** 0.3.336 和 Claude Code 2.1.336 一一对应，靠平台包自带一份 Claude Code：darwin-arm64 那个包解开后 410 MB（`npm view` 查的，没下载）。Next 整个安装包才 41 MB（H6）。而且它带三个 peer 依赖。SDK 底下说的也是 stream-json 这套协议，直接说它就够了，还能用这个人自己装的、自己登录的 CLI。旧版用 0.3.302 评估时也是这个结论（主仓库 `docs/agent-runtimes.md`）。

**Codex 只有 app-server 能来回说话。** `codex exec --json` 一轮就结束，也没法把审批交给我们，旧版同样不用它。app-server 的类型可以用 `codex app-server generate-ts` 生成；以后要写驱动，就从生成的类型里只抄用到的那几条。

## 实测

本机 Claude Code 2.1.336（默认模型），codex-cli 0.172.0（gpt-6.2-astra，high）。每个 Agent 一个进程，连着跑三轮：

1. 「在当前文件夹建 h9.txt」：这一轮会弹确认，脚本立刻点同意。
2. 「只回 second」：同一个进程里的第二轮。
3. 「从 1 写到 400」：收到第一段文字后马上停。

| | Claude Code | Codex |
| --- | ---: | ---: |
| 起进程到能用 | 255 ms | 5,601 ms（载入这个人配置里的 MCP 服务器） |
| 第 1 轮：问确认 | 4.4 s | 7.7 s |
| 第 1 轮：总时间 | 5.2 s，$0.069 | 12.0 s |
| 第 2 轮：第一段文字 | 0.8 s | 1.6 s |
| 第 3 轮：停下用了 | 10 ms（结果 `error_during_execution`） | 5 ms（`interrupted`） |
| 文件建好了 | 是，`h9-ok` | 是，`h9-ok` |

两边的确认请求带的东西够在界面上写一张卡片：

- **Claude：**
  ```
  {type: "control_request", request_id, request: {subtype: "can_use_tool", tool_name: "Write",
   display_name, input: {file_path, content}, description: "h9.txt", permission_suggestions, tool_use_id}}
  ```
  回 `{behavior: "allow", updatedInput}` 或 `{behavior: "deny", message}`。`permission_suggestions` 用来做「以后都允许」。
- **Codex：**
  ```
  item/commandExecution/requestApproval {threadId, turnId, itemId, reason, command, cwd,
   commandActions, proposedExecpolicyAmendment, availableDecisions}
  ```
  回 `{decision: "accept" | "acceptForSession" | "decline" | "cancel"}`。只读沙箱里它是用 shell 写的文件，所以来的是命令审批，不是文件审批。

流式文字：Claude 是 `stream_event` 里的 `text_delta`（要 `--include-partial-messages`）；Codex 是 `item/agentMessage/delta`。工具调用在 Claude 是 `assistant` 消息里的 `tool_use` 块，在 Codex 是 `item/started`/`item/completed`。

**清理时发现：** Claude 即使加了 `--no-session-persistence`，也会在 `~/.claude/projects/` 下按工作目录建一个文件夹。脚本按临时目录的名字把它删了，事后检查：家目录没多东西，`~/.codex/sessions` 没有新文件（Codex 的线程是 `ephemeral`），钥匙串里没有新条目。真对话里会话要能续，就要留下，那是 Agent 自己的数据，归它管。

**Codex 起得慢**，是因为 app-server 照这个人的配置把 MCP 服务器全都起了一遍。所以引擎在对话面板打开时就起进程，不等发消息。

## 驱动放在哪

**引擎里一个模块（`chat`），不另起进程。**

- 对话面板在网页上，也可能在手机上，它们都起不了本机进程。能起的只有一直在跑的那个：引擎。
- 引擎已经有事件流（SSE，带 `since` 续传）和局域网配对，对话的事件放进去，网页、手机、`omg chat` 就都能看、都能答。
- 另起一个「驱动进程」只是多一跳，还要再管一遍它的生死。

这不违背「引擎里没有 Agent」：模块只起进程、转发消息、把事件翻译成我们的格式，不调模型，也不跑工具循环。Agent 做游戏照旧通过 `omg`（Claude 用命令行，Codex 用 `omg mcp`）。

进程和存储：

- **进程：** 每个对话最多一个 CLI 进程，对话面板打开或发消息时起。闲 10 分钟停掉，下次用 Agent 自己的续接接着聊：Claude 是 `--resume <session_id>`，Codex 是 `thread/resume`。有对话在跑的时候，引擎不因为闲而自己停。
- **存储：** 项目里存 `.ohmygame/chats/<id>.jsonl`，是给人看的记录：消息、工具调用的一行摘要、确认和回答，再加上 Agent 的会话 ID。Agent 的完整上下文由 Agent 自己存，我们不重建，也不在 Agent 之间搬。

## 要确认的操作怎么到网页和手机

一个事件，一个条目：

1. 需要确认时，对话里加一条 `confirm`（发 `chat.item` 事件）：`{id, title, detail, always}`，对话状态变成 `waiting`。网页、手机、`omg chat` 都显示成一张卡片。
2. 谁先用 `chat_answer {chat, question, answer: "yes" | "always" | "no"}` 答了，就算谁的。那条 `confirm` 带上回答再发一次，其他地方的卡片跟着收起。
3. 没人答就一直等。停止这一轮的话，按「不」处理。

需要确认的有两类：

- **Agent 自己要问的：** Claude 的 `can_use_tool`、Codex 的 `requestApproval`，驱动翻译成上面那个事件。
- **`omg` 自己的 `paid`/`public` 条目：** 驱动起 Agent 时带上 `OMG_CHAT=<对话 id>`（Codex 的 `omg mcp` 用 `-c mcp_servers.<名字>.env.OMG_CHAT=…` 传进去），`omg` 把它放进请求头。引擎看到这个头，就不认 `yes=1`：先在对话里加一条 `confirm`，内容是条目自己的预演，等人答。答「不」的话，这次调用返回「对方没同意」。这样 Agent 什么都不用学，Skill 也不用改。这不是安全边界，Agent 是这个人自己的工具，目的是让花钱和公开这两件事经人点头。

默认权限：Claude 用 `acceptEdits`，再放行 `Bash(omg:*)`；Codex 用 `workspace-write` 沙箱加 `on-request`。这样，项目里改文件不问；花钱、公开由引擎问；其他命令由 Agent 自己问。人以后可以在设置里改。

## 旧版对话有什么，第一版做哪些

旧版里文件名带 agent、conversation、composer、session 等的代码约 3.6 万行，覆盖 Pi 自己的 Agent、三个 CLI 驱动、界面和共用类型。我读的是代码和文档，没有使用数据。所以「常用」是按 H1 那种做游戏任务要用到什么来判断的，任务 6 再验证。

| 功能 | 第一版 | 理由 |
| --- | --- | --- |
| 多个对话（列表、标题、接着聊） | 做 | 基本 |
| 流式文字 | 做 | 基本 |
| 工具调用一行摘要，点开看详情 | 做 | H1 里一轮二三十步，全展开没法看 |
| 停止 | 做 | 基本，两边都 10 ms 内停 |
| 确认卡片（含「以后都允许」） | 做 | 花钱、公开必须经人 |
| 选 Agent（Claude Code / Codex） | 做 | 两个都要接 |
| 选模型 | 先用 CLI 自己的默认 | 两边都能列模型，下一步再做选择器 |
| 图片附件（拖截图进来） | 后做 | 游戏截图描述 bug 有用；Claude 用 image 块，Codex 用 `localImage` |
| 运行中再发一条（排队/插话） | 后做 | Codex 有 `turn/steer`，Claude 可以在一轮中途收消息 |
| Agent 提问（AskUserQuestion、`requestUserInput`） | 后做 | 和确认卡片同一套事件就能接 |
| 分支、撤销、检查点 | 不做 | 撤销文件改动交给 git |
| 压缩、上下文用量、额度、快速模式、多账号、计划模式、到点自动继续、斜杠命令、@ 提及 | 不做 | 归 Agent 自己，旧版把它们搬进界面，花掉了大部分代码 |
| OhMyGame 自己的 Agent（Pi） | 不做 | H9 的前提：不造 Agent |

## 没测的

- Linux、Windows 上的两个 CLI。
- 长对话：续接（`--resume`、`thread/resume`）和 Agent 自己的压缩，到任务 3、4 再测。
- 手机上答确认：任务 5 用手机视口测，真机交给维护者。
