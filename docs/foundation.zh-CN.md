# 架构总览

引擎为核心，命令行、网页、桌面壳、MCP 和插件都是同一套命令目录的平等前端。各块的细则见[引擎](engine.md)、[插件](plugins.zh-CN.md)、[Skill](skills.zh-CN.md)和[决策记录](decisions.md)。

## Agent

- **三个原生驱动 + 通用 ACP 驱动**：Claude Code（`claude -p` stream-json）、Codex（`codex app-server`）、Pi（`pi --mode rpc`）用引擎的原生驱动；Gemini CLI、OpenCode、Antigravity 以及更多支持 ACP 的 Agent 由插件清单的 `agents` 声明，走引擎的通用 ACP 驱动。引擎只转发，里面没有 Agent 循环。
- **Pi 随安装包内置**：没订阅 Claude 或 ChatGPT 的人填上模型服务商密钥就能开箱即用。OhMyGame 带一个 Pi 扩展，把需要确认的工具调用转成对话里的确认卡。
- **原生的命令和能力**：`/` 菜单只列各 Agent 在非终端模式下真能跑通的命令和 Skill；提问卡、计划模式、思考强度、额度等走各 Agent 自己的机制，不支持就不显示对应控件。
- **怎么用 OhMyGame**：Claude Code 在 Bash 里跑 `omg`，由自带 Skill 引导；Codex、ACP Agent 通过 `omg mcp`（Pi 走 Bash）。对话里的调用都带对话 id，花钱和对外的操作回到对话里确认。

## 订阅与中转

- 云端模型中转同时提供 OpenAI（Chat Completions、Responses）和 Anthropic（Messages）格式，用 OhMyGame 账号额度调用各家模型。
- 本机引擎在仅限本机的监听端口上提供 `/gateway/v1/*`，认引擎自己的令牌（不把中转密钥写进 Agent 配置），转发时换上由账号 `POST /api/credential` 换来的中转 key。
- 对话里的 Pi、Claude Code、Codex 以及终端启动器 `omg claude` / `omg codex` 都指向这个网关；`omg gen` 的 `ohmygame/<模型>` 条目同样走账号额度或每日免费额度。

## 服务商

- **插件是包，服务商是角色**：语言模型的服务商是配置，交给 Pi 的服务商列表与 `models.json`；图片、视频、3D、音频接口各不相同，用插件实现。
- **统一的「服务商」设置页**：语言模型和媒体服务商列在一起，按服务商存一份 key（例如 OpenAI 的 key 同时给 Pi 和 GPT Image 用）；首次为媒体服务商填 key 时自动安装对应自带插件。
- **自定义服务商**：支持填写名字、地址、key 和接口类型（语言模型写入 Pi 的 `models.json`，图片走内置兼容 OpenAI 的通用条目）。

## 插件

**插件是目录的又一个前端**，作者只需掌握三件事（完整规范见[插件](plugins.zh-CN.md)）：

1. **条目**：插件导出的能力，自动成为 `omg` 命令与 MCP 工具，支持通过 `provides` 接入 `omg gen` / `omg models` 和画布。
2. **页面与位置（`pages`）**：沙箱 iframe 里的 HTML 页面，可放到侧边栏（`sidebar`）、设置（`settings`）、项目面板（`project`）或首页（`home`）；可选用 `@ohmygame/plugin-ui` 组件库保持界面一致。
3. **声明式权限与扩展**：
   - `uses` 声明页面与 `host.call` 可调用的其他条目（只读直通，写限于当前项目，花钱/对外走确认卡）；
   - 密钥不给插件代码，仅绑定到 `secrets.<name>.hosts`，由引擎在 `host.fetch` 发出时注入；
   - `programs` 声明允许由引擎代为启动的本机程序（支持 `host.run` 与 stdio `host.mcp`）；
   - 插件还可附带 `icon`、`skills`、`templates`、`web`、`sources`、`try` 和 `agents`。

配套工具均为引擎条目：`omg plugin new`、`check`、`dev`、`publish`，以及专门的「插件项目」工作区。

## Skill

- 侧边栏「技能」页分为「发现」（`skills.ohmygame.ai` 签名市场）与「已安装」（所有项目、单个项目、插件自带、OhMyGame 自带），命令对应 `omg skill list|add|remove|show|move|publish`。
- 支持按全局或项目安装，从对话通过「存成技能」沉淀为 `.agents/skills/<名>/SKILL.md`，并发布到自己的 GitHub 公开仓库进入市场。
- 每个 Agent 的每一步都携带全部 Skill 的名字和简短说明（300 字符内），正文按需读取；细则见[Skill](skills.zh-CN.md)。

## 项目内面板

- 桌面端沿用四区灵活布局（左、中、右、下），内置面板与插件面板在同一登记表里平起平坐，支持拖拽换区、最大化时浮出对话，以及在游戏预览里点选元素发给对话。
- 手机端扫码配对以玩游戏与轻量查看为主，单区一次显示一个面板。
