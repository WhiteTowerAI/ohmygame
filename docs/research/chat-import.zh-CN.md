# 旧版对话怎么存，怎么搬

M33 任务 1（2026-12-06）。读的是主仓库 `origin/dev`（只读）：`src/daemon/conversations.ts`、`conversation-cache.ts`、`conversation-images.ts`、`agent.ts`（把会话还原成界面条目的那段）、`agent-runtimes/native-session.ts`、`replay.ts`、`checkpoint-extension.ts`。问的是：换过来的人能不能在 Next 里看到旧对话、接着聊。

## 旧版怎么存

**所有对话都是 Pi 的会话文件**，不管用的是 Pi、Claude Code、Codex 还是 OpenCode。旧版自带 Pi（`@earendil-works/pi-coding-agent` 1.3.0），用它的 `SessionManager` 当对话的存储；Claude Code、Codex 的一轮也按 Pi 的消息格式记进同一个文件（`api: "ohmygame-native"`，`provider` 是 `claude-code-cli`、`codex-cli`、`opencode-cli`）。

- **在哪**：`<旧应用数据>/projects/<项目 id>/session/*.jsonl`，文件名是 Pi 的 `<时间>_<会话 id>.jsonl`；归档的在同一处的 `archived/` 里。项目在人自己的文件夹里（`workspacePath`）时，对话也还在旧应用的数据目录里（`storagePath`），不在项目文件夹里。
- **格式**：JSON Lines。第一行是头 `{type: "session", version, id, timestamp, cwd}`，之后每行一个条目，带 `id`、`parentId`、`timestamp`。Pi 的会话格式现在是第 3 版（Next 带的 Pi 1.8.0 也是 3）；第 1 版没有 `id`、`parentId`，按顺序连起来；第 2 版到第 3 版只把 `hookMessage` 改名成 `custom`。
- **分支**：改消息、从某条重来都是在树上开新枝，旧的留着。**当前看到的那条**是从文件里最后一个条目顺着 `parentId` 往回走到根（Pi 的 `leafId` 就是最后追加的条目）。
- **标题**：`session_info` 条目的 `name`，最后一个算；没有就用第一条用户消息（80 字以内）。

条目和界面里的样子：

| 条目 | 里面 | 界面里 |
| --- | --- | --- |
| `message`，`role: "user"` | `content` 是字符串或块：`text`、`image`（base64 和 `mimeType`）。发给 Agent 的原文里可能还包着编辑器的上下文、附件说明、`<workspace-file-references>` | 用户消息和图片 |
| `custom` `ohmygame-user-prompt` | 紧挨在用户消息前：人原本打的字 `prompt`、原文的哈希 `wirePromptHash`、附件、提到的插件 | 哈希对上时用它代替原文 |
| `message`，`role: "assistant"` | 块：`text`、`thinking`、`toolCall`（`name`、`arguments`、`id`）；`usage`、`model`、`provider`、`stopReason` | 回复、思考、步骤 |
| `message`，`role: "toolResult"` | `toolCallId`、`toolName`、`content`、`isError` | 步骤的结果、失败 |
| `custom` `ohmygame-approval` | `{version: 1, item: {type: "approvalRequest", request, status, …}}` | 确认卡和答案 |
| `custom` `ohmygame-user-input` | `{version: 1, item: {type: "userInputRequest", questions, answers, status}}` | 提问卡和答案 |
| `custom` `ohmygame-native-usage` | Claude Code、Codex 一轮用的 token（`input`、`output`、`cacheRead`、`cacheWrite`，`model`、`at`） | 每轮的用量 |
| `custom` `ohmygame-native-session` | Agent 自己的会话 id（Claude Code 的 session、Codex 的 thread），`runtime` | 不显示；接着聊时恢复 Agent 的会话 |
| `custom` `ohmygame-checkpoint`、`ohmygame-turn-end`、`ohmygame-checkpoint-undone`、`-restored` | 这一轮改文件前的快照（在旧应用的数据里），改了哪些文件 | 每轮的文件改动、撤销 |
| `custom` `ohmygame-agent-error` | 出错的消息 | 失败的回复 |
| `compaction`、`custom` `ohmygame-native-compaction` | 前面的对话被压缩成的摘要 | 「已压缩上下文」 |
| `model_change`、`thinking_level_change` | 选的模型、思考强度 | 输入框的模型和强度 |
| `custom` `ohmygame-account-profile` 等 | 用哪个账号 | 不显示 |

图片：会话里存的是 base64 原图；`conversation-images` 只是给界面用的缓存，可以不管。

## 搬成 Next 的什么

Next 的对话是项目里的 `.ohmygame/chats/<id>.jsonl`：一行 `meta`，之后每行一个条目（协议里的 `ChatItem`）。照下面搬，只搬当前那条枝：

| 旧版 | Next |
| --- | --- |
| 用户消息 | `user`：文字取 `ohmygame-user-prompt` 的 `prompt`（哈希对得上时），否则去掉原文里包着的编辑器上下文、附件说明和文件引用；图片解成文件放进对话自己的文件夹 `.ohmygame/chats/<id>/files/`（和 Next 收的图片一样），条目带路径 |
| 回复的 `text` | `agent`，一条消息里的几段连起来 |
| `toolCall` 和它的 `toolResult` | `tool`：标题是工具名，细节是参数（截短），`isError` 是 `failed`，否则 `done` |
| 确认 | `confirm`，带答案（允许、拒绝） |
| 提问 | `questions`，带答案；取消的是 `skipped` |
| 用量（Pi 的 `usage`、`ohmygame-native-usage`） | 每轮一条 `usage`，带模型 |
| 压缩、出错 | `note`：「之前的对话被压缩了」、出错的话 |
| 思考 | 不搬：Next 的对话不存思考 |
| 文件改动和撤销 | 不搬：快照在旧应用的数据里，搬过来也撤不回；改过的文件本身就在项目里 |
| 别的枝 | 不搬：旧版也只显示当前这条 |

`meta`：

- **Agent**：最后一个 `ohmygame-native-session` 的 `runtime`，或最后一条回复的 `provider`：`claude-code-cli` 是 Claude Code，`codex-cli` 是 Codex，Pi 的就是 Pi；OpenCode（Next 不驱动它）和插件的 Agent 换成 Pi（随安装包都有），在对话里留一条 `note` 说明。
- **模型**：不带过来，用 Agent 自己的默认。旧版的模型名（Pi 的 `<服务商>/<模型>`、Claude Code 和 Codex 当时的名字）搬的时候没法确定 Next 这边认不认，带错了第一条消息就被拒；换模型在菜单里一下。
- **标题**、**建的时间**、**最后更新的时间**、**归档**（在 `archived/` 里的）照旧版。
- **从哪来**：对话最前面一条 `note`「从 OhMyGame 应用搬来，下一条消息时 Agent 会收到这段对话」；`imported.json` 记着旧会话 id 对应哪个对话。

## 接着聊

搬过来的对话没有 Agent 的会话位置：旧版记的 Claude Code session、Codex thread 是这台电脑上真的，理论上能接，但它们是在旧应用起的进程、旧应用的 `HOME`、旧版的系统提示下建的，Pi 的会话也是旧版的 Pi 写的。全部照 M30 的做法：**没有会话位置就开新会话，把之前的对话交给它**（`meta.handoff`，`handoffOf` 写的那一段）。第一条新消息带着前面的对话去，之后就是 Next 自己的会话了。这样三个 Agent 一样走，不依赖旧版的会话还在不在。

## 再跑只搬新的

`<home>/imported.json` 已经按项目记着搬过什么；对话也记进去（旧会话 id → Next 的对话 id）。已经搬过的不再搬，哪怕旧版里又多了几条消息：旧版里接着聊的部分要在旧版里看（`omg import` 的说明里写清楚）。旧应用的文件只读，一个字节也不写。

## 兼容代码放哪

照计划第 7 节和 `import-app.ts` 开头的说明：读旧格式的代码只放在 `packages/engine/src/legacy/` 里（新文件 `import-chats.ts`，由 `import-app.ts` 调），旧应用下线时一起删。不用 Pi 的 `SessionManager` 读：只要读当前那条枝，自己一行一行读，不依赖 Pi 的版本，也不会把整份带图片的会话（可能几十 MB）一次读进内存。

## 测试的样例

在测试里按上面的格式写一个旧版的项目：Pi 的对话（有图片、工具、用量、改过一条消息留下的另一条枝、标题改过）、Claude Code 的对话（`ohmygame-native-session`、确认、提问）、一个归档的、一个 OpenCode 的、一个第 1 版的。真数据的副本只在任务 4 预览一次，不写回。
