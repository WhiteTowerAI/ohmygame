# 对话和代码：旧版怎么做、Next 怎么做（M30 任务 1）

2026-12-06。旧版按 `~/Git/ohmygame` 的 `dev`（只读）；三个 Agent 按本机装的版本：Pi 1.8.0（`packages/engine/node_modules`）、Claude Code 2.1.337、Codex 0.172.0。

## 1. 编辑已发的消息、从某条重来

**旧版**

- 只能改**最后一条**用户消息（`reviseLast`，Pi 的 `navigateTree` 回到它之前再发）。最后一轮失败了有「重试」。
- 回复做完后有「分支」：把对话到这一条复制成一个新对话，标题加「（分支）」（`createBranchedSession`）。
- 「恢复到这里」（`restoreCheckpoint`）把文件和对话一起退回去。
- Claude Code、Codex 这类外部 Agent 回不到某一条：重开会话，把之前的对话当「交接」重放进去（`native-session.ts`）。

**三个 Agent 能做什么**

| Agent | 回到某一条 | 怎么用 |
| --- | --- | --- |
| Pi | RPC `fork {entryId}`：从一条用户消息之前分出新会话，返回那条的文字；`get_fork_messages` 列出 `{entryId, text}` | 第 N 条用户消息对应第 N 个 entryId |
| Claude Code | `--resume <id> --resume-session-at <uuid> --fork-session`：从某条助手消息之后接着，另存成新会话（`--resume-session-at` 不在帮助里，但 2.1.337 认） | 记下每轮最后一条助手消息的 `uuid` |
| Codex | app-server `thread/fork {threadId, lastTurnId}`：新线程保留到这一轮（含）为止；没有 `thread/rollback` | 记下每轮的 turn id |

**Next 的做法**

- 任何一条已发的用户消息都能改了重发（比旧版多：不只最后一条）；「从这里重来」= 同一条原样再发。最后一轮失败的「重试」也走这条路。
- 改第 N 轮：先用 M9 的撤销把第 N 轮及之后各轮改的文件退回去（有冲突照 M9 的规则停下来问），再让 Agent 回到第 N−1 轮结束时：Pi `fork` 第 N 条的 entryId；Claude Code `--resume-session-at` 第 N−1 轮最后一条助手消息并 `--fork-session`；Codex `thread/fork` 到第 N−1 轮。改第 1 轮就是新会话。
- 引擎里的对话记录：第 N 轮及之后收起来（照旧版，不删：展开能看，标「已改写」），新的一轮接在后面。会话 id 换成分出来的那个。
- 回不到（老会话没记 uuid、turn id，或 Agent 报错）：开新会话，把前 N−1 轮的文字当交接放进第一条消息，界面说一句「这个 Agent 从头接着，前面的对话作为背景交给它」。
- 「分支到新对话」：同样的分法，但原对话不动、文件不撤，新对话标题加「（分支）」。做在任务 2 里，和改消息共用一条路。
- 条目：`chat_edit`（对话、第几轮、新文字）、`chat_branch`；`omg chat edit <轮> <文字>`、`omg chat branch <轮>`。

## 2. 定时发（`/later`）

**旧版**（`src/daemon/scheduled-messages.ts`、`limit-continuation.ts`）

- `/later <时间> <文字>`：`30m`、`2h`、`1d`，或钟点 `02:30`（今天过了就明天）；只写数字算小时。只能发文字，计划模式下不能用。
- 存在 `scheduled-messages.json`，每 30 秒看一次到没到。对话里一条「定时」消息，能改时间和文字、能取消。
- 应用没开着时到点了：标「错过了 {{时间}}」，**不补发**，人自己点发。
- 额度用完时另有「额度恢复后继续」：Agent 报了恢复时间就到点发「继续」，项目忙就 30 秒后再看。

**Next 的做法**

- 照旧版：`/later` 和输入框旁「定时发」，同样的时间写法；存在引擎数据目录的 `scheduled.json`；引擎每 30 秒看一次。
- 引擎没开着时到点了：下次启动标「错过了」，不补发（和旧版一样，免得人不在时 Agent 自己跑起来花钱）。
- 「额度恢复后」：Claude Code、Codex 报了额度和恢复时间（stream-json 的 `rate_limit_event`、app-server 的 `account/rateLimits/updated`）才给这个选项；Pi 没有额度，不给。
- Agent 忙时到点：进 M17 的排队，不打断。
- 条目：`chat_schedule`（对话、时间或 `limit`、文字）、`chat_unschedule`、列表在对话的状态里；`omg chat later <时间> <文字>`。

## 3. 代码面板

### 高亮

- 旧版：Prism 1.30.0，打了一个补丁（不把不换行空格换成普通空格），放在 Web Worker 里；只带 TypeScript、JSX、TSX、JSON、Markdown、Python、YAML（加 Prism 自带的 markup、CSS、C-like、JavaScript）。核心 7.5 KB，这几种语言约 14 KB（都是压缩后），合起来不到 25 KB。
- Next：同样用 Prism，同样的语言，再加 GDScript（Godot 项目，`prism-gdscript` 压缩后不到 1 KB）。放进 Worker，大文件（> 200 KB）不高亮。颜色用 token，深浅色跟着；没认出来的语言照旧纯文本。量网页包前后的大小写进任务记录。补丁不需要：Next 不靠 Prism 的输出做行号对齐（每行单独渲染）。

### 文件操作

- 旧版：树上右键新建文件、新建文件夹、改名；删除先问（「删除后不能恢复」，直接删）；文件右上「打开」：默认应用、在文件夹里显示、VS Code、Zed、文本编辑（macOS 用 `open -a TextEdit`，Windows 记事本）。装了哪些编辑器看系统认不认 `vscode://`、`zed://`。
- Next：条目 `files_create`（文件或文件夹）、`files_rename`、`files_delete`，只在项目里（复用 M8 的路径检查，`..`、符号链接越界都拒）；删除先问，移到项目的 `.ohmygame/trash/<时间>/`，能撤销，7 天后清掉（引擎没有 Electron 的 `shell.trashItem`，各系统的废纸篓接口不一样；自己的「最近删除」手机上也能撤销），比旧版的直接删安全。「在编辑器里打开」是 `files_open`：本机才有（手机、局域网不显示）；编辑器照旧版的顺序找 VS Code、Zed，再是系统默认应用，在文件夹里显示也有；找编辑器在 macOS 用 `open -Ra`，Windows、Linux 看 PATH 里的 `code`、`zed`。

### Git 改动

- 旧版：代码面板顶上「文件 | 改动」两个视图；改动列出和上次提交比改过、新加、删掉的文件（`git diff --raw --numstat -z HEAD` 加未跟踪的），点开看差异；没有提交时和空树比；链接、子模块、太大（> 1 MB）的不出差异；不替人提交。
- Next：照旧版两个视图；文件树里改过的文件名着色（改过、新加）。条目 `files_changes`（列表）、`files_diff`（一个文件和 HEAD 比，用 M14 的逐行差异）。不是 Git 仓库、没装 git 就不显示「改动」。git 调用带 `--no-optional-locks -c core.fsmonitor=false`，和旧版一样不碰人的索引。

## 4. MCP 连接

**旧版**

- 设置「MCP 连接」：人自己加的 MCP 服务器，所有项目的 Agent 都能用，可以限定项目类型。粘贴 `mcpServers` JSON 也能加，每个键一个连接。
- 名字、开关存在 `connections.json`；命令、地址、环境变量、请求头和里面的密钥存在插件配置（加密）里，值用 `${字段}` 填进去。
- 交给 Agent：Pi 用 `pi-mcp-adapter` 扩展；外部 Agent 由旧版自己当 MCP 客户端，把服务器的工具包成一个桥接工具给它们。

**Next 的做法**

- 设置里新的一节「MCP 连接」：加、改、删、开关；每个是命令（加参数、环境变量）或地址（加请求头）。环境变量、请求头的值存在机密里（M4 的 Secret），配置文件里只有名字。
- 只在这次进程里交给 Agent，不改人自己的配置：
  - **Pi**：Pi 1.8.0 自带 MCP，读 `PI_CODING_AGENT_DIR/mcp.json`（Next 里是 `<home>/pi/mcp.json`，本来就是引擎自己的，不是人的 `~/.pi/agent`）。引擎写这个文件，密钥写成 `${OMG_MCP_<名字>_<键>}`，值放进 Pi 进程的环境。工具名 `mcp__<服务器>__<工具>`。
  - **Claude Code**：`--mcp-config '<JSON>'`（可以给多次，和人自己的配置合起来）；密钥同样走 `${VAR}` 和环境。
  - **Codex**：`-c mcp_servers.<名字>.command=…`、`args`、`env`（或 `url`、`http_headers`），和现在的 `ohmygame` 服务器一样；`default_tools_approval_mode="approve"`。
- 名字只能字母、数字、`-`、`_`；不能叫 `ohmygame`。改了连接，下一轮新开的 Agent 进程用新的（正在跑的不动）。
- 条目：`mcp_list`、`mcp_add`、`mcp_update`、`mcp_remove`；`omg mcp-server list|add|remove`（`omg mcp` 已经是「把 OhMyGame 当 MCP 服务器」，不能重名）。
- 不做旧版的「限定项目类型」：Next 没有项目类型。

## 5. 任务 2–7 的范围据此定下

| 任务 | 做 | 不做 |
| --- | --- | --- |
| 2 编辑和重来 | 任何一条改了重发、从这里重来、分支到新对话、文件撤回 | 改图片附件（只改文字，附件原样带上） |
| 3 定时发 | `/later`、额度恢复后、错过不补发 | 重复定时 |
| 4 高亮 | Prism + 8 种语言、Worker | 别的语言、主题选择 |
| 5 文件操作 | 新建、改名、删除进「最近删除」能撤销、打开方式 | 拖动移动文件 |
| 6 Git 改动 | 改动视图、树上着色、和 HEAD 的差异 | 提交、暂存、分支 |
| 7 MCP 连接 | 三个 Agent 各自的参数、密钥在机密里 | OAuth 登录的远程服务器（Pi 自己能登，Claude Code、Codex 各自登，Next 不管） |
