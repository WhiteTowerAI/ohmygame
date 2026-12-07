# H9 调研：界面里的对话怎么驱动 Claude Code 和 Codex

日期：2026-12-04 · M6 任务 1 · 复现：`node experiments/H9/run.ts [claude|codex]`
（在系统临时目录里跑，用本机两个 CLI 自己的登录，花几美分；做完删掉临时目录和 CLI 为这次存下的会话）

这一节是调研和定方案（任务 1）。H9 本身（「和旧版应用内对话一样好用，引擎里没有 Agent 代码」）的对比在[后面](#h9-对比用-h1-的任务在对话里做游戏)（任务 6）。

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

# H9 对比：用 H1 的任务在对话里做游戏

日期：2026-12-04 · M6 任务 6 · 复现：`OMG_LEGACY_ROOT=<OhMyGame 仓库> node experiments/H9/compare.ts claude|codex`
（每次一个系统临时目录，里面是项目、引擎目录和只放了 `auth.json` 副本的 `CODEX_HOME`；做完全删，Claude 在 `~/.claude/projects` 下的文件夹按名字删）

## 结论

**H9 在做游戏这件事上成立。** 在对话里交给 Claude Code 和 Codex 同一个 H1 任务，都做出了能玩的太空射击：用生成的三张图，自己试玩过，统一试玩没有报错。用时和 H1 命令行在同一个范围。引擎里只有两个驱动，它们只翻译协议：不调模型，也不跑工具循环。

**和旧版比，少的是功能，多的是询问。** 旧版的对话默认什么都不问；Next 在对话里花钱要人点头，这是故意的。修完下面的问题以后，一次任务问 3 次：生成 1 次（点「Always」），另外 2 次是 Claude Code 问自己要跑的命令。

对比里发现并当场修了四个问题（第 1、2、6、7 条）。另外三个记进后续任务。

## 设置

- 任务：H1 的 `task.md`，一字不改。项目用 `omg new` 建，Skill 放在项目里，和 `omg setup <agent> --project` 一样。
- 走的路和网页一样：`omg chat start`、`omg chat send`，问题用 `omg chat answer` 回答。脚本扮演人：卡片一出现就答，有「Always」就点「Always」，否则点「Yes」。
- Claude Code 2.1.336（claude-opus-5-5）；codex-cli 0.172.0（gpt-6.2-sol）。生图都是 Codex Image（本机 Codex CLI），和 H1 一样。
- 做完以后用 H1 的统一试玩脚本再玩一遍，并截一张项目页（`screens/`）。

## 数据

| 组 | 用时 | 用量 | 步数 | 问人 | 生成 | 统一试玩 |
| --- | --- | --- | ---: | --- | ---: | --- |
| 对话 · Claude Code，修之前（3 次） | 224 / 191 / 125 s | 缓存读 506k / 440k，输出 7.6k / 8.4k（第一次没量到） | 18 / 19 / 15 | 4 / 5 / 5 | 各 3 | 无错 |
| 对话 · Claude Code，修完 | 125 s | 缓存读 343k，输出 6.0k | 13 | 3 | 3 | 无错 |
| 对话 · Codex，修之前 | 219 s | — | 13 | 0 | **0** | 无错，但用的是画布画的占位图 |
| 对话 · Codex，改了说明后 | 282 s | 输入 1.31M（1.28M 命中缓存），输出 6.5k | 23 | 3 | 3 | 无错 |
| H1 第二轮 · Claude Code + Skill（3 次） | 均 152 s（135–179） | 均 $0.62 | 21–35 轮 | 0 | 各 3 | 无错 |
| H1 第二轮 · Codex + Skill（3 次） | 均 252 s | 输入 762k–1163k | — | 0 | 各 3 | 无错 |

还有一次 Claude 的早期运行，测量脚本中途出错，只记下 116 s、18 步、问 3 次。对话里的 Claude 每次都自己试玩了（1–2 次）；Codex 试玩了 5 次，和 H1 一样爱试玩。

截图：`screens/claude-chat.png` 是修完后的项目页，`screens/codex-before-fixes.png` 是修之前的样子（原样的 Markdown、答过的问题溢出），`screens/*-final.png` 是统一试玩。

## 看到的

1. **我们自己的说明让 Codex 没生成图（已修）。** 原来的说明写着「花钱和公开会在对话里问人」。Codex 读成了「先在回复里问」：它写了一句「我可以花额度生成三张图吗？」，没有等回答就接着做，最后交了画布画的占位图。H1 在命令行里没有这句话，它照常生成了。现在两边的说明都改成：直接调用，OhMyGame 会在对话里给人一张卡片，调用会等人答。改完后 Codex 照常生成了三张。
2. **并行生成，一次问三遍（已修）。** 两个 Agent 都按 Skill 同时起三张图（`--wait 0`），三张卡片一起出现。现在花钱的卡片有「Always」：点了以后，这个对话里同一条命令不再问，已经打开的同类卡片也一起答掉。这只记在引擎内存里，引擎重启就重新问。公开每次都问。
3. **Claude Code 每次都问它自己的两条命令。** 一条是 `for j in …; do omg job wait $j; done`：里面只跑 `omg`，但开头不是 `omg`，所以 `Bash(omg:*)` 不放行。另一条是用 `python3` 检查图片是不是透明。旧版默认用 `bypassPermissions`，所以不问。前一条可以让 `omg job wait` 一次收多个任务号，这样就是一条 `omg`。后一条留着，是 Claude Code 自己的规矩。
4. **`--wait 0` 退出码是 5（「还在跑」），对话里每次显示一步红色的「失败」。** 这本来是约定：退出码 5 就是「还在跑」。但在对话里看起来像出错了。要么起任务时退出 0，要么驱动认出这种情况，这要定一下。
5. **生成卡片说「Spend credits」，但用的是不花钱的 Codex Image，卡片上也没有写用哪个模型、花多少。** 旧版桥接的生成没有预演，所以卡片只有标题。等 Next 有自己的生成，就要在卡片上写模型和价钱。
6. **真回复里的 Markdown 原样显示（已修）。** 两个 Agent 的最后一段都是粗体加列表加代码，假 Agent 的回复测不出来。现在网页对话会显示段落、列表、标题、代码块、`代码`、**粗体**和 http(s) 链接。它生成的是 React 元素，不是 HTML。
7. **答过的问题很长时溢出了右栏（已修）。** 现在标题在一行里截断，回答始终看得见。
8. **Claude 的工具步骤出现在它的问题前面。** 它先报工具调用，再来问能不能做，所以「Ran …」排在「Run …? Yes」上面。读起来有点怪，但不影响什么。
9. **Codex 照旧更慢、更费 token。** 和 H1 一样，主要是因为它试玩次数多。

## 和旧版应用内对话比

旧版没有跑：要跑就得用这台电脑上旧版的数据和维护者的账号。下面是读旧版代码和 `docs/agent-runtimes.md` 得出的：

| | 旧版 | Next |
| --- | --- | --- |
| 默认权限 | 什么都不问：Claude `bypassPermissions`，Codex `danger-full-access` | Claude `acceptEdits` 加放行 `omg`；Codex `workspace-write` 加 `on-request` |
| 花钱、公开 | 自家工具不问 | 每次问；花钱可以「Always」 |
| 做 H1 任务问几次 | 0 | 3（修完） |
| 选模型、附件、排队、压缩和用量显示、检查点 | 有 | 没有（H9 任务 1 定的，后面按需加） |
| 实现 | 驱动加自己的 Agent（Pi），约 3.6 万行 | 两个驱动，约 600 行，没有 Agent |

## 接下来

- `omg job wait` 一次收多个任务号，让「等几张图」是一条 `omg` 命令（第 3 条）。M7 任务 2 做了。
- 定 `--wait 0` 的退出码在对话里怎么显示（第 4 条）。M7 任务 2：起了任务就退出 0。
- 生成卡片写明模型和价钱，不花钱的不说「Spend credits」（第 5 条）。M7 任务 2：写模型和谁付钱；旧版没有价钱。

M7 任务 2 改完后用 Claude Code 再跑一次（`compare.ts claude`，2026-12-04）：175 s，14 步，没有一步显示失败（以前每个 `--wait 0` 一步红）；三张图用一条 `omg job wait <id> <id> <id>` 等；生成卡片写「Generate」和「Codex Image. No extra cost: it runs on your own agent sign-in.」，点一次「Always」答掉三张。问了 5 次，比上次的 3 次多：4 次是 Claude Code 问自己的命令（多行起三张图、`rm game.js && omg job wait …`、`python3` 查透明、`sed` 改大小），每次跑法不同，这和 `omg` 无关。还发现多行命令的卡片标题只剩 `Run \`，当场改成把命令接成一行。
- 选模型、拖图片进来：按 H9 任务 1 的表，用户要了再做。

