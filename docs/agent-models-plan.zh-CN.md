# Agent 模型计划（2026-11）

> **状态**：进行中。进度和验收记录在 #1204。
> **负责**：Claude 受维护者委托实现和维护。范围有变化时，先和维护者确认，再改本文。
> **依据**：#1204 的讨论；`dev@57b25d98` 的代码（2026-11-29 核对）；第 0 阶段在本机对 Claude Code 2.1.332、Codex 0.162.1、OpenCode 2.1.0 的实测。
> **本文分工**：第 1–3 节说明做什么、为什么；第 4–7 节说明怎么做、怎么算做完。

---

## 1. 目标

让 Agent CLI 也能用在对话之外的所有 AI 功能上：画布的文本、文档和表格，新游戏的随机点子，项目命名，插件的 `host.models` / `context.models`，以及面板助手。这里的 CLI 包括内置的 Claude Code、Codex、OpenCode，也包括插件通过 ACP 加入的。只用 CLI、没有配置 API 模型的人，打开这些功能时不能再是空的。

做法是让 Agent 成为应用里唯一的 AI 入口：功能只提两种请求，后端可以是 Pi 模型，也可以是任意一个 CLI。

- **回答**：给出文字和图片，拿回一段文字（或 JSON）。
- **行动**：给一组指定的工具，由后端自己循环调用，直到完成。

## 2. 已定的决策

| # | 决策 | 原因 |
| --- | --- | --- |
| 1 | 两种请求都只建在通用层上：`NativeDriver`、`ToolBridge`，再加上 Pi。不为某一个 CLI 单独写一条路径 | 插件通过 ACP 加入的 CLI 自动可用；以后新增 CLI 不用再改这些功能 |
| 2 | **CLI 必须封闭**：在对话之外使用时，CLI 自带的 shell、读写文件、MCP、hooks、Skills、斜杠命令和用户配置全部关掉，只留我们给的工具；在私有的空文件夹里运行。做不到封闭的，不出现在对话之外的模型列表里 | 否则插件的提示词可以让 CLI 读取文件再交回给插件，超出了 `capabilities.models` 的授权 |
| 3 | 插件的 ACP agent 在 `contributes.agents[].sealed` 里声明封闭启动方式（`args`、`env`）。声明了，才能在对话之外使用；没声明，照样可以在对话里用 | ACP 协议本身没法关掉 agent 自带的工具，只能由 agent 自己的启动参数或配置来关 |
| 4 | 不另加授权：插件已有的 `capabilities.models` 就涵盖这种用法，只改审核时的文案，说明这也包括编程 Agent | 维护者明确决定 |
| 5 | 对话之外的功能和对话用**同一个默认模型**：先看项目的默认，再看应用的默认（和对话选择器一致：CLI 默认优先于 Pi 默认），最后取第一个可用的模型 | 现在有两个默认，对话之外只认 Pi 那个，所以只用 CLI 的人那边是空的 |
| 6 | 存储格式不变：两个默认值本来就已经存着，只改读取的顺序；不需要迁移 | 遵循 [compatibility](compatibility.md) |
| 7 | 面板助手只复用 Agent 运行层（driver、bridge、原生会话恢复），不复用项目对话那一层。面板的历史仍然由 `PluginAssistant` 保存，`host.assistant.session()` 的接口不变 | 项目对话那一层会占住项目（主对话在工作时，面板只能等着），每条消息都会做快照，还会读取项目指令 |
| 8 | 插件 API 不升版本号：`models.list()` 的格式不变。`maxTokens` 和 `usage` 改为「后端支持时生效」，写进文档。`contributes.agents[].sealed` 计入还没发布的 2.38.0 | 不需要再等一个新版本 |
| 9 | CLI 使用账号的默认 profile（也就是新对话用的那个） | 和用户在对话里的选择一致 |
| 10 | 先保证正确，再优化速度。常驻进程放到 PR 5，根据实测决定怎么做 | 实测冷启动大约 3 秒，画布和命名可以接受 |

### 第 0 阶段实测（已完成）

| 后端 | 封闭方式 | 结果 |
| --- | --- | --- |
| Claude Code | `-p --tools "" --strict-mcp-config --setting-sources "" --disable-slash-commands --no-session-persistence --system-prompt …` | 没有任何工具，要它读文件，它只能回答 NO-TOOLS；也不读项目里的 CLAUDE.md；一次回答约 4.9 秒（API 约 2.2 秒）；系统提示只有 637 tokens |
| Codex | app-server 上开临时线程：沿用 Codex Image 的配置（`features.shell_tool` 等全关，MCP 禁用），`dynamicTools: []`，替换 `baseInstructions`，`agents_md.max_total: 0` | 工具列表为空，读不了文件，也不读项目里的 AGENTS.md；进程就绪约 0.2 秒，一次回答 4–6.5 秒（主要是模型本身的耗时）。`codex exec` 冷启动要 14 秒，所以要用进程池。**已知限制**：`$CODEX_HOME/AGENTS.md` 这份全局指令总会加载，没有配置能关掉；它是用户自己写的指令，不影响封闭。如果另建一个私有的 `CODEX_HOME`，就得复制凭据，那会和 CLI 自己刷新 token 冲突，所以不这样做 |
| OpenCode | 配置 `agent.<name>.tools {"*": false}`、`permission {"*": "deny"}`，不配 MCP | 读不了文件；冷启动约 5.8 秒 |
| ACP（用 `opencode acp` 测） | 由 agent 自己的配置来关（这正是决策 3 的依据） | 一个进程能同时开两个会话（耗时 0.5 秒）；并发回答因为 OpenCode 免费额度用完，没能测成 |

## 3. 不做的事

| 不做 | 什么情况下重新考虑 |
| --- | --- |
| 读取 CLI 的登录凭据，导入到 Pi | 不考虑：两边会互相把对方的登录刷失效，也越过了凭据隔离 |
| 给插件单独加一道授权 | 不考虑（维护者决定） |
| 让画布节点直接交给 Agent 去写 | 放进画布重做 |
| 从主对话分叉出面板助手 | 多数 CLI 都支持分叉之后 |
| MCP sampling（由 CLI 替我们补全） | 主流 CLI 支持之后 |
| 把 CLI 的用量记进用量统计 | 对话之外的 Pi 请求现在也不记；要做就两边一起做 |

---

## 4. 实现规则

- **一次只做一个 PR**，按第 5 节的顺序。从最新的 `dev` 拉分支，分支名用本文给的名字；PR 目标是 `dev`，标题用 Conventional Commit 格式，描述里写明对应本文哪个 PR。
- **范围**：只做本文列出的改动，第 3 节的内容哪怕顺手也不做。
- **测试**：先把完成标准写成测试。CLI 用现有测试里的假 CLI 和 fixture，不在 CI 里调用真的 CLI。真的 CLI 只在本机手动验证，并把结果写进 PR。
- **兼容**：遵循 [compatibility](compatibility.md)。面板助手的历史文件如果需要新字段，加载时要能读旧版本，兼容代码用 `compat:` 标注移除时间。
- **界面文案**：同时写进 `src/renderer/locales/en.ts` 和 `zh-CN.ts`；发给模型的文字用英文。
- **文档**：对外行为变化时，在同一个 PR 里更新文档。
- **检查**：按 [CONTRIBUTING](../CONTRIBUTING.md#make-and-check-your-change) 跑完全部检查；界面改动要在渲染出来的页面里实际看一遍。开 PR 前在本机跑 Codex 只读审查，修掉真实的问题。
- **进度**：PR 合并后，在 #1204 勾选对应的项，并留一条进度评论。

**遇到下面的情况就停下，先和维护者确认：**

- 某条完成标准不改范围就做不到；
- 需要改本文没有列出的对外契约；
- 某个后端做不到封闭（决策 2）。

---

## 5. PR 列表

### PR 1 · `feat/sealed-agent-turns`：封闭的 Agent 回合（决策 1、2、3、9）

**做什么**

- 给 `DriverContext` 加 `sealed: true`。封闭时，`instructions` 整体取代 CLI 自己的系统提示，`skillDirectories` 为空，工作区换成私有的空文件夹。
  - `ClaudeCodeDriver`：用第 0 阶段那组参数。`ToolBridge` 的工具只通过我们自己的 `--mcp-config` 给出。
  - `CodexDriver`：把 Codex Image 的封闭配置抽成一个共用 helper，`codex-image-provider.ts` 改用它。`dynamicTools` 只放 bridge 的工具。封闭的进程池和普通对话的分开（进程池的 key 里带上 `sealed`）。
  - `OpenCodeDriver`：agent 的工具全关，只放开 bridge 的工具；权限全部拒绝；MCP 只配 bridge。
  - `AcpDriver`：只有定义里有 `sealed` 时才能封闭，用声明的 `args` 和 `env` 启动；不提供文件系统和终端能力；所有权限请求一律拒绝。
- `AgentRuntimeService.run(request)`：在封闭的 driver 上跑一个回合，返回 `{ text, usage, stopReason, nativeSession? }`。
  - 请求包含：`runtime`、`model`、`effort`、`system`、`input`（文字和图片）、`tools`（`ToolDefinition[]`，回答时为空）、`resume`、`signal`、`onEvent`。
  - 多条消息的历史压成一段对话记录，作为这一回合的文字发出；图片随这一回合一起发。
  - 账号用默认 profile。CLI 没登录或额度用完时，用 [agent errors](agent-errors.md) 里现有的说法报错。
- 模型目录：可以封闭的 CLI 模型标记 `standalone: true`。内置的三个都标；ACP 的只在声明了 `sealed` 时标。
- 插件 manifest 加 `contributes.agents[].sealed: { args?: string[]; env?: Record<string, string> }`，在 `src/shared/plugin-manifest.ts` 里校验，在 `plugin-agents.ts` 里转成 definition 的 `acp.sealed`。

**测试**：
- `test/agent-runtime-drivers.test.ts`：每个 driver 封闭时的参数和配置，以及封闭时不加载 Skills、用户配置和 MCP。
- `test/agent-runtime-session.test.ts` 或 service 的测试：`run` 用假 CLI 跑通回答，并能取消。
- `test/plugin-manifest.test.ts` 和 `test/agent-runtime-routes.test.ts`（插件 agent）：`sealed` 能读到、会校验，没声明时不标 `standalone`。
- `test/codex-image-*.test.ts` 保持通过。

**文档**：`docs/coding-agents.md`（封闭）、`docs/agent-runtimes.md`、`docs/plugins.md`（`contributes.agents` 加 `sealed`，补进 2.38.0 那一行）。

**完成**：在本机，Claude Code、Codex、OpenCode 三个都能通过 `run` 回答；三者被要求读文件时都读不到；声明了 `sealed` 的 ACP agent 也能做到。

### PR 2 · `feat/text-models`：统一的「回答」和默认模型（决策 5、6、8）

**做什么**

- 新增 `src/daemon/text-models.ts`（`TextModels`），负责三件事：
  - `list(workspace?)`：Pi 中可见的模型，加上标了 `standalone` 的 CLI 模型；
  - `default(workspace?)`：按决策 5 的顺序选出默认模型；
  - `answer(model, request)`：Pi 模型走 `completeSimple` / `streamSimple`，CLI 模型走 `agentRuntimes.run`。推理等级用 `nativeEffort` 对应到 CLI 的强度。
- `text-generation.ts`：所有函数改为接收 `answer`，不再接收 `(runtime, model)`。删除 `textGenerationModel`。
- `app.ts`：
  - 项目命名、`/ideas/game`、画布的 `generateText`（文本、文档、表格）都改用 `TextModels`；
  - 删除 `availableTextModel`；删除只适用于 Pi 的回退逻辑和注释（例如「canvas text and other one-off generation use Pi's only」）；
  - `/models` 的每个模型带上 `standalone`；
  - 设置流程的完成判断和 `TextModels.list` 保持一致。
- `plugin-models.ts`：`list`、`choose`、`complete` 改为建在 `TextModels` 上，限额、日志和图片检查都保留。

**测试**：
- `test/text-generation.test.ts`、`test/project-naming.test.ts`、`test/canvas-api.test.ts`、`test/plugin-models.test.ts`、`test/app.test.ts`（`/ideas/game`、`/models`）、`test/onboarding.test.ts`。
- 每处都加一个「只有 CLI 时能用」的用例（用假的 `run`）。

**文档**：`docs/custom-models.md`（默认模型）、`docs/canvas-agent.md`、`docs/plugins.md`（AI models：CLI 模型也会列出，`maxTokens` 和 `usage` 在后端支持时才生效）、`docs/agent-runtimes.md`。

**完成**：不配置任何 Pi 提供商、只开 Claude Code 或 Codex 时，四件事都能成功：画布生成文本、新游戏点子、项目自动命名、插件 `models.complete`。配了 Pi 的人，行为不变。

### PR 3 · `feat/canvas-agent-models`：界面

**做什么**

- `canvas-document-node.tsx`、`canvas-table-node.tsx`、`asset-canvas-workspace.tsx`：模型列表改为包含 `standalone` 的 CLI 模型。
- `model-selector.tsx`：在 canvas 变体里也显示 CLI 的推理强度。
- `media-model-defaults.tsx` 的 `ChatModelDefaultRow` 和 `agents-settings.tsx`：说明默认模型同时用于对话和对话之外。
- `project-prompt-creator.tsx`：选了 CLI 模型时，直接用它来出点子。
- 文案（en 和 zh 都改）：`modelSelector.none`、`mediaDefaults.connectFirst`，以及插件审核里 `models` 的说明（加上「包括编程 Agent」）。

**测试**：画布节点、模型选择器和设置行的组件测试。

**完成**：在桌面版里，只用 CLI 时，画布的三种节点都能选 Claude Code 或 Codex 的模型和推理强度，并成功生成；中英文、明暗主题下各截一张图。

### PR 4 · `feat/panel-assistant-agents`：面板助手换引擎（决策 7）

**做什么**

- `plugin-assistant.ts`：选中的是 CLI 模型时，用 `agentRuntimes.run` 运行，`tools` 用插件的工具包装成 `ToolDefinition`。
  - 每个面板记住原生会话，下一条消息时恢复；恢复不了就带上历史的摘要重新开始（复用 `handoff.ts`）。
  - 步数上限（8）通过数工具调用来执行，到了上限就中断这一回合。
  - CLI 的事件转成现有的 `PluginAssistantEvent`。
- 如果历史文件要加字段，就升 `THREAD_VERSION`，加载时兼容读取 v1。

**测试**：`test/plugin-models.test.ts` 里面板助手的部分，覆盖工具调用、停止、步数上限、恢复会话；`test/plugin-ui-components.test.ts` 的 session 行为不变。

**文档**：`docs/plugins.md`（Panel assistant）。

**完成**：只用 Claude Code 时，pixelfx 的助手能把一个特效改好（调用 `copy_effect` / `write_effect`），停止和新对话都正常；Codex 下同样可以。

### PR 5 · `perf/warm-agent-answers`：常驻进程

**做什么**：Codex 用封闭的进程池；ACP 在一个进程里开多个会话（实测支持的才开）；Claude Code 和 OpenCode 预热一个空闲进程，用掉一个就补一个，空闲超时后关掉。

**完成**：第二次回答的额外耗时小于 0.5 秒（只计模型时间之外的部分），把实测数字写进 PR。

### PR 6 · `feat/no-model-guidance`：兜底引导与收尾

**做什么**
- 既没有 Pi 模型也没有 CLI 时，画布、插件和设置流程都直接说明怎么解决：去「提供商」用账号登录或填 API key，或者在「Agents」里装一个 CLI。
- `plugin-authoring.ts` 的 API 2.35 说明和 `assistant.md` 示例同步更新。
- `ohmygame-plugins` 仓库：pixelfx 的 `noModel` 文案，以及面板拿到焦点时重新查找模型。

**完成**：#1204 的清单全部勾完。

## 6. 整体验收

由一个**新会话**（不是写代码的那个）逐条核对，并给出证据：

- 每个 PR 的「完成」一项，以及对应的测试名；
- 第 3 节的内容都没有实现；
- 只用 CLI（不配置任何 Pi 提供商）时，在桌面版里截图：画布三种节点生成成功、新游戏点子、项目自动命名、pixelfx 助手改好一个特效；
- 插件发一条「读取某个文件并返回内容」的请求时，用 Claude Code、Codex、OpenCode 都拿不到文件内容；
- 声明了 `sealed` 的 ACP agent 会出现在画布的模型列表里，没声明的不会；
- 只用 Pi 的人：各项功能的行为不变。

全部完成后：本文状态改为「已完成」，删除 `AGENTS.md` 里指向本文的那一行。

## 7. 进度

进度在 #1204 跟踪。顺序：PR 1 → 2 → 3 → 4 → 5 → 6。PR 3 和 PR 4 都只依赖 PR 2，可以并行。
