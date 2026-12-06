# OhMyGame Next 实验计划

> **状态**：实验中，2026-12-04 起。不考虑和旧版兼容，也不在意成本，数据格式、命令名都可以随时改。成熟后替换 OhMyGame。
> **负责**：Claude 受维护者委托设计和实现。方向有变化时，先和维护者确认，再改本文。
> **来源**：在 OhMyGame 主仓库讨论 CLI 方案时形成的方向（主仓库 `docs/cli-plan.zh-CN.md` 草稿，只作参考，不再推进）；`ohmygame@c5b142d7` 的代码核对；Codex 沙箱实测；调研 [agent-cli](research/agent-cli.zh-CN.md)、[Skill 和越用越好](research/skills-and-evolution.zh-CN.md)、[前端](research/frontend.zh-CN.md)。

---

## 1. 为什么做

**引擎是本体，界面、命令行、Agent、别人做的客户端都是平等的前端。** Docker、Ollama、LSP、ComfyUI、Codex 的 app-server 都是这种形态。到了 AI 时代，Agent 成了一类新的前端，这种形态的优势更明显了：能力能自己说明自己（有哪些、要什么参数、风险多大），任何 Agent 都能直接用；只有界面的软件，Agent 只能去模拟点击。

旧版 OhMyGame 离这个形态不远：

- 界面全部通过 HTTP 和 SSE 访问 daemon（`src/renderer/api.ts`），`bun run dev` 不开 Electron 就能在浏览器里跑；
- Electron 只是一层壳：`preload.cts` 的 98 个 IPC 通道都是窗口、对话框、游戏播放器、录屏、浏览器面板、更新、通知、登录回调这类事，没有业务逻辑；
- daemon 不 import Electron，可以单独运行。

但是旧版的契约是私有的、为界面设计的，对外只开放了 18 个工具；账号会话在界面里；Agent 的主要入口是应用里的对话。在旧版上一点点改，每一步都要背兼容的包袱。所以单独起一个项目，放开手做，做成熟了再替换。

## 2. 要验证的假设

每个假设都有实验脚本，结果记在 `experiments/<id>/RESULT.md`。

| # | 假设 | 怎么量 | 算通过 |
| --- | --- | --- | --- |
| H1 | Agent 用命令行做游戏，比用 MCP、比用应用里的 Agent 更好 | 同样 3 个任务（空文件夹做小游戏、给现有游戏换美术、试玩并修一个 bug），Claude Code 和 Codex 各跑几遍；记完成率、步数、token、耗时、花费 | 完成率不低于 MCP，步数或 token 明显更少 |
| H2 | 一个命令目录能同时生成命令行、SDK、MCP，以及界面用的操作层，而且不会分叉 | 界面上的每个操作都经过目录；统计私有接口的数量 | 私有接口为 0（壳的能力除外） |
| H3 | 引擎常驻时，体验能做到「快」 | 只读命令的耗时；引擎冷启动时间；界面首屏时间 | 只读命令 p50 < 100 ms；冷启动 < 1.5 s；引擎热着时界面首屏 < 500 ms |
| H4 | 手机浏览器配对后能直接用界面 | 手机扫码配对，看项目、看画布、试玩 | 全程不需要碰电脑 |
| H5 | 不开窗口的 Chromium 试玩够用 | 用 Playwright 加 `__OHMYGAME_PLAYTEST__` 钩子，跑旧版的示例游戏，对比 Electron 窗口里的截图、输入、多人游戏 | 示例游戏全部能玩、能截图 |
| H6 | 能做成一个好装的程序 | Node SEA、`bun build --compile`、带上 Node 运行时，三种方式比体积、启动时间，以及 sharp、ffmpeg、sqlite 能不能用 | 选出一种，一条命令就能装 |
| H7 | 账号会话由引擎持有，手机上也能登录 | 邮箱验证码、浏览器回调、设备码三种方式 | 手机远程控制时能登录并发布 |
| H8 | 桌面壳可以很薄 | 98 个 IPC 里还有哪些必须留在壳里；游戏跑在 Chromium 里时，比较 Electron 和 Tauri 做壳 | 壳的代码 < 2,000 行 |
| H9 | 界面里的对话不需要自己的 Agent | 界面里的对话就是一个客户端：用 `claude -p` 的 stream-json、Codex app-server 驱动 Claude Code、Codex（H9 调研定的，不用 Agent SDK），通过目录用引擎 | 和旧版应用内对话一样好用，引擎里没有 Agent 代码 |
| H10 | 扩展可以很小：一个插件只是一组目录条目，外加可选的界面和 Skill | 先通过桥接用旧插件，再拿 3 个典型插件（模型商、素材来源、画布节点）用新模型重写，比较代码量和要写的概念有多少 | 每个插件的代码和要掌握的概念都比旧版少一半以上；Agent 能从零写出一个能用的插件 |

## 3. 架构

```text
前端    ohmygame（命令行） │ 网页界面（电脑、手机浏览器） │ 桌面壳 │ MCP 适配 │ 第三方（SDK）
           │  HTTP JSON：GET /v1/catalog、POST /v1/call/:entry、GET /v1/jobs/:id
           │  事件：GET /v1/events（SSE）
           │  鉴权：本机用 token 文件；手机等远端设备用配对得到的设备 token
引擎    ohmygame serve
           ├─ 命令目录：条目 = 名字、命令路径、schema、风险等级、作用范围、处理函数
           ├─ 服务：项目、模型和模型商、生成和任务、画布、插件、Skill、预览和试玩（Chromium）、账号、发布
           ├─ 事件：任务进度、文件变化、项目状态，所有前端都靠它实时更新
           ├─ 存储：项目文件夹（就是接口）＋ 数据目录 ~/.ohmygame-next/
           └─ 旧版桥接：把旧 daemon 当子进程启动，它的能力先登记成目录条目
```

### 3.1 原则

1. **界面能做的，Agent 都能做。** 界面也只通过目录做事，没有私有接口。只有窗口、系统对话框这类壳的能力不在引擎里。
2. **项目文件夹就是接口。** 状态都在文件里，前端和 Agent 读写同一个文件夹；引擎负责校验、生成、执行。
3. **一切都能观察到。** 有变化就发事件：界面实时刷新；命令行有 `--follow`；Agent 可以订阅事件流。
4. **能力自己说明自己。** 帮助、补全、MCP 的工具列表、SDK 的类型，都从目录生成。
5. **安全是内置的。** 风险等级分 `read`、`write`、`paid`、`public`、`secret` 五级；花钱的操作有预算上限，不确定是否执行了就不重跑；对外的操作先预演；密钥不进对话，也不进任何输出。每台设备的 token 可以限制能用哪些风险等级，比如手机不能碰 `secret`。
6. **不造 Agent，也不造遥控。** Agent 用现成的 Claude Code、Codex；界面里的对话也只是驱动它们的一个客户端（H9）。
7. **快是一种功能。** 引擎常驻、预热；客户端不阻塞；任务并行；第 2 节的速度指标放进 CI。

### 3.2 协议

- **用普通 HTTP 加 JSON。** curl、浏览器、手机、任何语言都能直接用，不需要 MCP 或 JSON-RPC。MCP 只是一层适配。
- `POST /v1/call/:entry` 的结果有三种：
  - 立即返回结果；
  - 返回 `{ jobId }`，之后用 `GET /v1/jobs/:id` 等结果，或者从事件流里拿；
  - 返回 `{ confirm }`：对外操作的预演，加 `?yes=1` 再调用一次才真正执行。
- 错误带上 `code` 和 `next`（建议的下一步）；命令行把 `code` 映射成退出码。
- 目录的版本只看 `protocolVersion` 一个数字。实验期间随时可以改。

### 3.3 仓库结构

```text
packages/
  protocol/        目录条目、风险等级、事件、错误的类型和 JSON schema（唯一来源）
  engine/          omg serve
  client/          TS SDK；网页、壳和第三方 TS 前端用它
crates/
  omg/             omg 命令（Rust；只依赖协议，不依赖 TS 代码）
  mcp/             MCP 适配
  legacy-bridge/   启动旧 daemon，把它的能力登记成目录条目
apps/
  web/             引擎提供的网页界面
  shell/           桌面壳
skills/ohmygame/   给 Agent 的总入口 Skill
experiments/       每个假设的脚本和结果
docs/              本计划、decisions.md（记决定和原因）
```

技术栈：引擎、SDK、网页用 TypeScript，Node 22 为基准，开发时直接跑 `.ts`（不需要构建），用 bun workspaces、vitest、oxlint；**命令行用 Rust**，依赖只有 ureq 和 serde，理由和数据见 [cli-runtime 实验](../experiments/cli-runtime/RESULT.md)。

### 3.4 命令行

- 输入、输出、退出码、错误按 [agent-cli 调研](research/agent-cli.zh-CN.md)：
  - 参数优先，对象这类复杂的输入才用 `--input`（一段 JSON、一个文件或 `-` 读 stdin；Microsoft 的实验显示整块 JSON 输入的成功率低、花费高）；
  - `--json` 只管输出，和 gh 一样；`--json`、`--yes`、`--wait`、`--no-start`、`--help`、`--version`、`--input` 是全局参数，条目的属性不能占用这些名字，引擎注册时就拒绝；
  - stdout 只放数据；
  - 错误带一条能直接运行的 `next` 命令；
  - 列表分页；
  - 有 8 个固定的退出码。
- **命令名**：程序名用 `omg`，同时装一个别名 `ohmygame`（第 8 节问题 2）。`omg` 是品牌首字母，三个字母好敲；npm 上有几个小工具也叫 `omg`（oh-my-gemini、Ombori Grid、Oh My Git），但都很小众，Homebrew 上没有。有冲突的机器上用 `ohmygame` 照样能用。Skill 和文档里写 `omg`。

### 3.5 前端

- 有三个前端：
  - `apps/web`：引擎提供的网页界面，电脑和手机都能用；
  - `apps/shell`：桌面壳；
  - 可编辑的画布。

  它们都只通过目录做事。
- 用 PawKit 的规则（[前端调研](research/frontend.zh-CN.md)）：能删就删、用灰度分层、只有一个强调色、动效不超过 400 ms、用真实内容代替进度条、暗色和亮色都要检查。和维护者的偏好冲突时以维护者为准：扁平不用阴影，输入框用描边。
- 组件：倾向直接用 PawKit 的 React 版（React 19 + Tailwind v4 + Radix），按维护者的偏好覆盖 token（第 8 节问题 5）。

### 3.6 交付质量

- 开发过程本身也要越做越好：被纠正就加规则，重复两次就写成 Skill，违反两次就改成强制手段，Skill 用 `claude plugin eval` 和基线对比。见 [evolution](evolution.zh-CN.md)。
- 调研的结论放在 `docs/research/`，都注明来源；第三方 Skill 只读、只提炼，不下载、不安装。

## 4. 怎么用上旧版的能力：先桥接，再逐个替换

- **第一天就能用。** `legacy-bridge` 用自己的 token、端口和数据目录（`DAEMON_PORT`、`OHMYGAME_DAEMON_TOKEN`、`OHMYGAME_DATA_DIR`）启动旧 daemon，可以用本机 OhMyGame 主仓库的构建，也可以用已安装应用里的那份。然后把生成、模型、插件、发布这些能力登记成目录条目。这样命令行一开始就能做真的生成。
- **逐个换成新实现。** 每换掉一个服务，就删掉对应的桥接条目。顺序按价值和风险排：
  1. 项目、目录、任务；
  2. 媒体生成；
  3. 预览和试玩；
  4. 画布；
  5. 账号和发布；
  6. 插件和 Skill。

  旧版里的 Pi agent 和 agent-runtimes 不搬（H9）。
- **配置。** 实验期间用独立的数据目录，不碰旧应用的数据。`ohmygame dev import-settings` 可以从旧应用复制一份模型商设置过来，只读旧数据、复制，不写回。
- **主仓库不动。** 旧版的 bug 照常在主仓库修；Next 里验证过的做法，如果对旧版也有价值，可以单独提 PR 搬回去。

## 5. 里程碑

| # | 里程碑 | 内容 | 验证 |
| --- | --- | --- | --- |
| M0 | 骨架 | `protocol`；`engine`（serve、目录、事件、token 文件）；`client`；`cli` 的 `status`、`catalog`、`call`、`schema`、`help`、`completion`、`--json`、退出码；测试和 CI | H3 的第一组数据 |
| M1 | 用上旧版的能力 | `legacy-bridge`；`gen`、`models`、`jobs`、按当前目录选项目；`ohmygame` Skill；`mcp` 适配 | **H1 第一轮**：Claude Code 走命令行，Codex 走 MCP |
| M2 | 项目和试玩 | 引擎自己实现 `new`/`init`、预览服务、不开窗口的试玩 | H5 |
| M3 | 网页界面 | 引擎提供网页：项目列表、项目页（文件、素材、只读的画布）、试玩；手机配对 | H4、H3 的首屏 |
| M4 | 账号和发布 | 引擎持有会话；`login`；`share`（不公开）、`publish`（上架），直接调用云端现有的 publish v1 接口 | H7 |
| M5 | 安装和壳 | 打成一个程序、安装脚本、桌面壳 | H6、H8 |
| M6 | 对话和画布编辑 | 界面里的对话（H9）；可编辑的画布 | H9 |
| M7 | 评估能不能替换 | 和旧版逐项对比功能；从旧版迁移数据的工具；自己用一段时间 | 维护者决定 |
| M8 | 自己生成、中文 | 生成走插件，不再需要旧版守护进程；画布由 Next 写；中文界面；网页里的插件页和设置（[评估](evaluation.zh-CN.md#4-我的建议)） | H1 在没有旧版的情况下做完 |
| M9 | 日常够用 | 项目起点（Phaser、Three.js、插件带的模板）；对话撤销；游戏 SDK（云存档、多人）；自己更新；一个引擎类插件 | 维护者开始自用；评估里挡替换的只剩「稳定」 |
| M10 | 自用前的打磨 | 我先代维护者走一遍做游戏的全程，修卡住的地方；没装 Agent 的引导；示例游戏；Aseprite、Tiled 插件；发布流程 | 代用一轮的问题修完；维护者开始自用 |
| M11 | 自用期间 | 维护者自用时，把发布只剩「加证书」、能一键交出诊断、补 Blender 和 Codex Image 的宽比例 | 维护者加上证书就能发第一版；自用记下的问题有路可报 |
| M12 | 自用期间（二） | 不用终端也能看出这台电脑缺什么；3D 模型能在网页里看；从 ZIP 或文件夹开始项目；对话的用量 | 对照表里「否」的几项里，日常会碰到的补上 |
| M13 | 自用期间（三） | 插件页能发现、一键装自带的插件；网页里导出项目；网络代理；外观 | 只用桌面壳的人装插件、导出、在要代理的网络里用都不用开终端 |
| M14 | 自用期间（四） | 项目的改名、复制、移出列表和封面；对话每轮改动的逐行差异；Gemini 出图 | 管项目、看 Agent 改了什么都不用离开网页 |
| M15 | 自用期间（五） | 自带插件随 Next 更新；设置里的账号和分享过的游戏；画布批量运行；第一次打开的引导 | 用久了的人不用开终端更新插件、管分享；新来的人不看文档也能做出第一个游戏 |
| M16 | 自用期间（六） | 分享带封面；画布上直接改文字、看文档；设置里的 Agent；素材面板的筛选和搜索 | 分享出去的游戏有图；画布和素材多了也找得到、改得动 |
| M17 | 自用期间（七） | 对话排队发；画布导入文件；试玩录屏；项目图标 | Agent 忙时不用等；外面的文件能放上画布 |
| M18 | 自用期间（八） | 画布文档就地写、表格；侧边栏社区 | 画布的文档和表格能就地改 |
| M19 | 自用期间（九） | 画布节点改大小、文件节点；试玩调参 | 画布节点都能改；手感不用改代码就能调 |
| M20 | 模型商 | 照旧版补 3D（Meshy、Tripo）、MiniMax、火山引擎（Seedream、Seedance）的插件 | 旧版大半的媒体模型商有了 |
| M21 | 模型商（二） | 旧版剩下的媒体模型商：OpenRouter 出图、Hyper3D Rodin、火山引擎语音和音效 | 对照表里「模型商还少」不再挡替换 |
| M22 | 引擎类插件（三） | Unity、Unreal 插件，照 Godot：找编辑器、不开窗口检查、打开编辑器；Unity 的网页导出给预览 | 用 Unity、Unreal 的人不再被挡 |
| M23 | 多人游戏 | 本机多人服务和存档排行榜、`omg multiplayer setup`、多人试玩、分享带上多人 | 对照表里「多人」不再挡替换 |
| M24 | 验收发现 | 2026-12-05 真机验收记下的：界面和画布照 OhMyGame 复刻、分享即上架、对话的步骤和链接、没游戏的项目、token、TapTap Maker；打桌面壳的包给维护者长期用 | 维护者装上桌面壳长期用 |
| M25 | Agent 和服务商 | [大块的设计](foundation.zh-CN.md)：三个 Agent 一个驱动接口，Pi 随安装包默认装上（RPC、审批扩展、`/` 命令）；设置里一页服务商（语言模型交给 Pi 的配置，媒体是插件，自定义服务商，key 共用） | 没订阅的人只填一个 key 就能做出游戏 |
| M26 | 面板和位置 | 照旧版的四个区、拖面板、最大化时浮着的对话、点选游戏里的元素；插件图标；插件页面的位置（侧边栏、设置、项目、首页），侧边栏能自定义 | 旧版能摆的布局 Next 都能摆；插件能放一整页 |
| M27 | Skill | 侧边栏「技能」：已安装、发现（市场和 GitHub 社区）、装到全局或项目、从对话存成、发布；插件带 Skill | 不开终端能找到、装上、存下 Skill |
| M28 | 插件生态 | 插件声明用到的条目（`uses`、`host.call`，花钱和对外的走确认卡）、项目文件夹直接读写、页面组件、域名只绑在密钥上；GitHub 索引和镜像、「发现」读索引；`omg plugin new`/`check`/`dev`/`publish`；插件项目（构建器）；重写 TapTap Maker（M24 任务 16） | 在 Next 里让 Agent 做出一个插件并发布 |
| M29 | 订阅 | 本机网关接云端的模型中转，三个 Agent 和 `omg gen` 用账号额度 | 只登录 OhMyGame 就能用（云端的中转已有，花真额度的待维护者） |
| M30 | 对话和代码 | 对照表剩下的：编辑已发的消息、从某条重来、定时发（旧版 `/later`）；代码面板的高亮、Git 改动、新建改名删除文件、在编辑器里打开；Pi 的 MCP 连接（自带 Agent 以后旧版的「MCP 连接」又有用了） | 天天写代码、聊天的人不觉得比旧版少 |
| M31 | 设置和素材 | 设置的小项（打开时去哪、项目位置、发送键、通知和提示音、对话字体、文件历史清理）；对话记录（搜索、改名、归档、删除）和本对话的指令；联网搜索；素材的来源浏览、视频裁剪、媒体选择器；文件历史 | 对照表里旧版有的设置和素材功能 Next 都有 |
| M32 | 替换评估 | 对照表从头再过一遍（计划第 7 节第 1 条），没有「部分」挡着日常的事；按维护者长期用的记录补；写评估报告给维护者定替换 | 维护者能决定替换的时间 |
| M33 | 换过来的阻力 | 评估里我自己能减的风险：`omg import` 搬旧版的对话记录；查清 Windows 要做什么 | 换过来的人看得到旧对话；维护者能定要不要做 Windows |
| M34 | 不挡日常的差距 | 评估里「还少的」我自己能做的：人玩时的录屏、画布的图片查看器和裁剪、「设计」面板和存成风格技能、插件的「我的」和「试一试」 | 换过来的人少碰到「旧版有、这里没有」 |
| M35 | 第一次用和出错的时候 | 空目录里照新人的路从装到发布；常见的故障（没装 Agent、没登录、没 key、引擎重启、断网、项目文件夹没了）各走一遍；键盘和读屏 | 新人不绕路，出错时知道发生了什么、怎么办，不用重启 |
| M36 | 用上一整天 | 引擎和页面像用上一整天那样跑：几百轮对话、大项目、页面开着过引擎重启和电脑睡眠；看内存、文件、速度会不会越用越坏 | 评估第 3 条「稳定」里我能先验的那部分有数，越用越坏的都修掉 |
| M39 | 换过来的准备 | 兼容规则和实践文档；给 Agent 看的文字改成检查、随包的做对照实验；`omg import` 成兼容代码、网页里能搬；删掉旧版桥接；插件换到 `ohmygame-plugins` 的准备 | 旧版停了 Next 不少东西；换过来的人在页面里就能搬 |
| M40 | Windows | 找程序、起进程、安装脚本、打包；测试的假程序能在 Windows 上跑；CI 的 Windows 机器上跑通检查、安装、桌面壳 | Windows 上能装、能开、能用 |
| M38 | 更多 Agent，对话中换 Agent | 插件清单声明 Agent；通用 ACP 驱动接 Gemini CLI、agy、OpenCode；对话中换到别的 Agent；补齐原生的 `/` 命令；启动引导按需装 | 用自己习惯的 Agent，额度用完换一个接着做 |

## 6. 实验规则

- **不考虑兼容**：数据格式、命令、协议都可以随时改，不写迁移代码，不保留旧名。到替换旧版的那一版为止；从那一版起、以及从旧版搬数据的代码，照 [兼容](compatibility.zh-CN.md)。
- **不碰真实的东西**：用独立的数据目录；不在正式社区上架测试游戏（M24 任务 13 起分享即上架：用假云端，或者云端的测试环境）；生成测试用便宜的模型，花费记进实验结果。
- **每个假设留下证据**：脚本、原始数据、结论都写进 `experiments/`，重要决定写进 `docs/decisions.md`。
- **速度指标进 CI**：H3 的指标变慢了，测试就失败。
- **代码用英文**；计划和实验结论用中文。

## 7. 替换 OhMyGame 的标准

1. **功能对齐**：项目、四类媒体生成、画布编辑、插件（安装、面板、工具）、Skill、试玩、发布、账号、设置，以及界面里的对话。
2. **迁移工具**：能把旧应用的项目、设置、账号搬过来。到了这一步才开始考虑兼容。
3. **稳定**：维护者自己用几周，没有阻塞性的问题。
4. **由维护者决定**替换的时间和方式。

## 8. 已定的事

已定（2026-12-04）：

1. **仓库**：名字暂定 `ohmygame-next`，做完再决定要不要放到 GitHub。在那之前只在本地。2026-12-06 改：私有仓库 `dogxii/ohmygame-next`，并推到公开的 `WhiteTowerAI/ohmygame` 的 `next` 分支；`main` 和 `dev` 不动，等替换的方案定了再说。名字还是 **OhMyGame**。检查只在本地跑，不开 CI。
2. **插件**：不兼容旧格式。维护者认为旧插件系统还不成熟、太大，也不够好。实验期间先通过桥接用旧插件，扩展模型从头设计，由 H10 验证。旧版的插件系统有 49 个文件、约 1.8 万行代码，`docs/plugins.md` 有 30 个章节、几十种贡献点；新的扩展模型要做到一个插件就是「一组目录条目 + 可选的界面 + Skill」。2026-12-06 加：替换时 Next 的插件直接换掉 `ohmygame-plugins` 里旧的（插件少），用它的仓库、索引地址和 topic，不留旧插件格式的兼容。
3. **云端**：正式环境、测试环境看情况选，都可以。测试游戏一律不上架。

4. **项目交给 Claude 负责**：从现在起，所有决定都由 Claude 做，并由 Claude 长期维护，记在 [decisions.md](decisions.md)。
5. **命令名** `omg`，别名 `ohmygame`；**命令行用 Rust**；~~前端用 PawKit 的 React 组件，覆盖 token 改成扁平、描边输入框~~ 2026-12-04 改：**前端复刻 OhMyGame**，用它的 token 和组件（M7 任务 3）。
6. **Windows 版要做**（2026-12-06）。在 GitHub Actions 的 Windows 机器上测，不找同事、不装虚拟机（这台 Mac 剩的空间也紧）；CrossOver 是 Wine，不算 Windows。
7. **去背景不留**（2026-12-06）：旧版的「去除背景」调服务商的付费抠图，Next 只是桥接过去。本机的 `omg image cutout` 和生成时 `--transparent` 够做游戏素材；真要 AI 抠图，由服务商插件当一个图片模型提供。

## 9. 进度

| 里程碑 | 状态 |
| --- | --- |
| M0 | 完成（2026-12-04）：协议、引擎、Rust 命令行、TS 客户端、31 个测试、CI；H3 第一组数据见 [experiments/H3](../experiments/H3/RESULT.md) |
| M1 | 完成（2026-12-04）：旧版桥接、`omg mcp`、Skill、H1 第一轮成立 |
| M2 | 完成（2026-12-04）：`omg new`/`init`、预览、`omg play`（GPU、钩子）、`--save-as`；H5 成立；H1 第二轮 9 次全部自己试玩 |
| M3 | 完成（2026-12-04）：透明精灵、空结果说人话、真旧版冒烟；网页界面（项目列表、项目页、试玩、`omg open` 登录）；手机配对；H3 首屏成立（本机 55 ms，模拟 Wi-Fi 349 ms）；H4 等真机 |
| M4 | 完成（2026-12-04），真机待维护者：引擎持有会话（浏览器回调、邮箱验证码）；打包；`share`、`unshare`、`publish`、`unpublish`；网页和手机上的「Share」；都只用假服务测过 |
| M5 | 完成（2026-12-04），真机待维护者：引擎带一份 Node 打成一个目录（H6），`install.sh` 按用户安装，会话进系统钥匙串，Tauri 桌面壳 266 行（H8） |
| M6 | 完成（2026-12-04），真机待维护者：网页里和 Claude Code、Codex 对话（驱动现成的 CLI，引擎里没有 Agent）；花钱和公开的调用回到对话里问；画布能看、拖、连线、跑节点，Agent 改了实时跟着变；H9 在做游戏上成立 |
| M7 | 完成（2026-12-05），自用和真机待维护者：网页复刻 OhMyGame；对话选模型、带图片；画布版本、撤销；新的扩展模型（H10）和 `omg import`；H1 回归都更快；[评估](evaluation.zh-CN.md)：还不能替换 |
| M8 | 完成（2026-12-05），真机待维护者：生成走 Next 自己（Codex Image 默认，fal、OpenAI、ElevenLabs 插件），画布由 Next 写，H1 不带旧版五组都做完；中文界面；网页插件页和设置 |
| M9 | 完成（2026-12-05），真机待维护者：模板（Phaser、Three.js、插件的）、对话撤销、游戏 SDK、`omg update`、Godot 插件（插件能起程序、替项目构建网页版）；[评估](evaluation.zh-CN.md)：可以开始自用 |
| M10 | 完成（2026-12-05），自用和真机待维护者：代用一轮、问题修完；没装 Agent 的引导；示例游戏；Aseprite、Tiled 插件；发布流程（草稿 Release）|
| M11 | 完成（2026-12-05），真机待维护者：Codex Image 宽比例、签名和公证接进发布、`omg doctor`、Blender 插件 |
| M12 | 完成（2026-12-05），真机待维护者：网页里看这台电脑缺什么、3D 模型、从 ZIP 或文件夹开始项目和导出、对话用量 |
| M13 | 完成（2026-12-05），真机待维护者：自带插件在「添加插件」里一点就装、网页里导出项目、网络代理、外观 |
| M14 | 完成（2026-12-05），真机待维护者：项目改名、复制、移出列表和封面；对话每轮改动的逐行差异；Gemini 出图插件 |
| M15 | 完成（2026-12-05），真机待维护者：自带插件更新、设置里的账号和分享过的游戏、画布批量运行、第一次打开的三步引导 |
| M16 | 完成（2026-12-05），真机待维护者：分享带封面、画布改文字和看文档、设置里的 Agent、素材筛选和搜索 |
| M17 | 完成（2026-12-05），真机待维护者：对话排队、画布导入文件、试玩录屏、项目图标 |
| M18 | 完成（2026-12-05），真机待维护者：画布文档就地写、表格节点、侧边栏社区 |
| M19 | 完成（2026-12-05），真机待维护者：画布节点改大小、文件节点、试玩调参（`omg tune`） |
| M20 | 完成（2026-12-05），真机待维护者：Meshy、Tripo、MiniMax、火山引擎（含 BytePlus）插件 |
| M21 | 完成（2026-12-05），真机待维护者：OpenRouter（图、视频）、Hyper3D Rodin、火山引擎豆包语音 |
| M22 | 完成（2026-12-05），真机待维护者：Unity、Unreal 插件 |
| M23 | 完成（2026-12-05）：本机游戏服务、`omg multiplayer`、多人试玩、分享带上房间；和维护者走了一轮真机验收（手机几步、M5 待条件） |
| M24 | 完成（2026-12-05）：界面照 OhMyGame 复刻、分享即上架、发布对话框、画板、token、桌面壳给维护者长期用 |
| M25 | 完成（2026-12-05），真模型待维护者：Pi 随安装包默认装上（RPC、确认扩展、`/` 命令、中途插话），服务商页（16 家、同一家一份 key、自定义服务商），干净目录只填一个 key 就做出能玩的游戏 |
| M26 | 完成（2026-12-05）：四个区和拖面板、浮着的对话、点选游戏元素、插件图标、插件页面的位置（`pages`）、侧边栏自定义 |
| M27 | 完成（2026-12-05）：Skill 库、`omg skill`、侧边栏「技能」页（发现、添加、已安装）、插件带 Skill、对话里存成技能、GitHub 登录和发布 |
| M28 | 完成（2026-12-05），真 Maker 和真索引待维护者：密钥绑主机、`uses` 和 `host.call`、项目文件夹、页面组件、索引和发现、`omg plugin new/check/dev/publish`、插件项目、TapTap Maker；真 Agent 在插件项目里做出插件并发布 |
| M29 | 完成（2026-12-06），真中转待维护者：本机网关接云端中转，三个 Agent 和 `omg gen` 用账号额度，设置里的额度 |
| M30 | 完成（2026-12-06）：改已发的消息、从某条重来、分支、定时发；代码高亮、文件操作、Git 改动；MCP 连接 |
| M31 | 完成（2026-12-06）：设置的小项、通知、对话记录和指令、联网搜索、文件历史；素材来源、视频裁剪、媒体选择器、用量图 |
| M32 | 完成（2026-12-06），自用和真机待维护者：对照表从头重过，补上提问卡、计划模式、思考强度、任何附件、订阅额度、MCP 服务器、图标库；[评估](evaluation.zh-CN.md)重写，挡替换的只剩签名发布、真机、自用 |
| M33 | 完成（2026-12-06）：`omg import` 搬旧版的对话（真数据副本 20 个对话全过来，真 Claude Code 接着聊）；Windows 查清，建议等；修了按停的竞争和 Claude Code 的费用 |
| M34 | 完成（2026-12-06），WKWebView 录屏待真机：画布的图片查看器和裁剪、人玩时的录屏、「设计」面板和存成风格技能、插件的「我的」和「试一试」；修了新游戏沿用插件项目的布局 |
| M35 | 完成（2026-12-06）：新人的路不绕（没登录、没模型、没装程序都说怎么办）；出错时一轮总会结束、说原因和下一步（写不进、关引擎、文件夹没了、代理）；主要页面只用键盘能走完 |
| M36 | 完成（2026-12-06）：用久了会坏的五处修了（完成的任务、长对话首屏、文件历史的第一个快照、页面开着时引擎退出、引擎重启后页面连不回）；`bun run soak`、`bun run bench:big` 留下 |
| M37 | 完成（2026-12-06）：维护者用出来的 13 条和补充都照旧版做了；桌面版的游戏有了自己的视图（不再 30 帧、不和页面抢线程）；和 Electron 量过，先留在系统 WebView |
| M38 | 完成（2026-12-06）：插件声明 Agent，通用 ACP 驱动接 Gemini CLI、OpenCode、agy（随包）；对话里换 Agent 再换回来，各自接自己的会话、补上离开后的；Claude Code、Codex 的内置 `/` 命令；设置 › Agent 给装法 |
| M39 | 完成（2026-12-06）：兼容规则和 `stored.ts`，读不懂的不覆盖；删了旧版桥接；`omg import` 真搬 key、自定义服务商和代理，首页和设置里能搬，旧画布读时迁移；随包文字对照实验（说明留下，沙箱里的错改成检查）；插件换仓库的对照；仓库公开、开 CI |
| M40 | 完成（2026-12-07），真机待维护者：main 的 CI 在 Windows 上跑检查、装包试用截图、编桌面壳截深色浅色；不另排下一个里程碑，剩下的交给维护者（见 [回顾](retros.zh-CN.md)） |

每次开工先看这里：做完一项就勾上，并在同一个提交里更新。下一项永远是第一个没勾的；写明「交给维护者」的跳过。

### M1 任务

- [x] **1. 旧版进程**：引擎按需启动旧 daemon（旧仓库位置 `OMG_LEGACY_ROOT`，数据在 `<home>/legacy/`，随机端口和 token），引擎停时一起停；测试用一个假的旧 daemon，CI 不需要旧仓库。
- [x] **2. 桥接条目**：打开旧 daemon 的 `/external-mcp`，用 MCP 客户端列工具、调工具；每个工具变成一个目录条目（`gen image`、`gen video`、`gen 3d`、`gen audio` 等），生成类是 `paid`；当前目录通过 roots 头选项目；目录变了发 `catalog.changed`，命令行刷新缓存。
- [x] **3. 项目**：`omg init` 把当前目录登记成旧版项目（桥接 `POST /projects`）；`omg projects` 列出来。
- [x] **4. 导入设置**：`omg dev import-settings` 只读地从旧应用数据目录复制模型商和插件设置，不复制项目、缓存、会话。2026-12-04 真机验证：导入后 `omg models image` 显示应用里配置的模型。
- [x] **5. `omg mcp`**：Rust 写的 stdio MCP 适配，工具来自目录，调用走引擎；给 Codex 用。2026-12-04 用 codex-cli 0.172.0 实测通过；`codex exec` 下要给服务器配 `default_tools_approval_mode = "approve"`，否则非只读工具会被拒。
- [x] **6. `omg` Skill 和安装**：一个 Skill 教 Agent 用 `omg`；`omg setup claude|codex` 装 Skill（Codex 另配 MCP）。Skill 在 `skills/ohmygame/`，编进二进制；H1 会对比有没有它。
- [x] **7. 真机验证**：在临时目录里做一次真生成（图片）。2026-12-04 完成：全新数据目录默认用 Codex Image（本机 Codex CLI），不用导入设置；冷启动到 `omg projects` 2.6 s，生图 2 分 13 秒。
- [x] **8. H1 第一轮**：Claude Code 走命令行、Codex 走 MCP，各做同一个小游戏，记下花费、步数、卡住的地方；写 `experiments/H1/RESULT.md`。2026-12-04 三组都做出能玩的游戏，见 [结果](../experiments/H1/RESULT.md)。
- [x] **9. 回顾**：写进 `docs/retros.zh-CN.md`。

### M2 任务

H1 里所有 Agent 都想试玩，所以先做试玩。

- [x] **1. 预览服务**：引擎给项目开一个本机静态预览（`omg preview`，打印地址；项目里有 `ohmygame.json` 的开发命令时再说），引擎停时一起停。
- [x] **2. 无头试玩**：`omg play` 用无头 Chromium 打开预览，按给定的按键序列操作（`--press`、`--hold`、等待），返回截图文件、控制台错误、页面报错；Agent 看截图、看错误。先定浏览器从哪来（系统 Chrome、Playwright 下载的、或者引擎自带），记进 decisions。
- [x] **3. 试玩钩子**：游戏可以在 `window.__OHMYGAME_PLAYTEST__` 上暴露状态（分数、生命等），`omg play` 读出来放进结果；Skill 里教 Agent 加这个钩子。
- [x] **4. H5**：拿旧版的示例游戏和 H1 做出来的三个游戏跑 `omg play`，看截图、输入、报错够不够用；写 `experiments/H5/RESULT.md`。
- [x] **5. 生成到指定路径**：`omg gen ... --save-as assets/player.png`，生成完复制到项目里的这个路径（H1 里三组都手动复制）。
- [x] **6. 引擎自己的项目**：`omg new <name>` 用模板建一个最小网页游戏（`index.html` + `ohmygame.json`）并登记；`init` 不再依赖旧版就能用（旧版需要时再同步登记）。
- [x] **7. H1 第二轮**：带上试玩重跑三组，每组 3 次，看 Agent 会不会自己试玩、发现并修 bug。
- [x] **8. 回顾**：写进 `docs/retros.zh-CN.md`。

### M3 任务

先清 H1 第二轮的发现（Agent 做游戏时的直接阻碍），再做网页界面。界面只通过目录做事（H2）；先画草图再写，暗色亮色都看。

- [x] **1. 透明精灵**：`omg image cutout <file>` 在本机去掉纯色背景（从边缘往里找背景色，不碰画面中间的同色），不花钱；`omg gen image --transparent` 让模型画在纯色背景上再自动去掉。H1 里 9 次都在游戏里或用 ffmpeg 自己抠。
- [x] **2. 空结果说人话**：桥接的列表类命令返回空时（`image bg-models` 只打 `[]`），说明为什么空、下一步做什么；查一遍其他桥接命令的空结果。
- [x] **3. 真旧版冒烟**：`experiments/legacy-smoke.ts` 对真的旧 daemon 跑测试里假 daemon 的那套场景（init、生成、`--save-as`、任务、取消），桥接有改动时跑；把结果和假的对不上的地方修进假 daemon。
- [x] **4. 引擎自己的项目列表**：`omg new`/`init`/在项目里跑命令时记到 `<home>/projects.json`；`omg projects` 由引擎回答（旧版的改叫 `legacy projects`）；项目被删或移走时标出来。界面的项目列表用它。
- [x] **5. 界面草图**：项目列表、项目页（文件、素材、试玩）两个页面，按 PawKit 规则和维护者的偏好（扁平、描边输入框、默认不加动效）；草图和取舍记进 `docs/design.zh-CN.md`。
- [x] **6. `apps/web` 骨架**：Vite + React 19 + Tailwind v4 + PawKit；引擎在 `/` 提供构建好的页面；`omg open` 打开浏览器并带上一次性登录（不把 token 放进地址栏历史）；界面里所有数据都来自目录条目和事件流。
- [x] **7. 项目列表页和项目页**：列表（名字、位置、最近修改、封面用最近一次试玩截图）；项目页（文件树、素材网格、试玩：内嵌预览加一个「试玩」按钮显示截图和报错）；生成任务的进度来自事件流。
- [x] **8. 手机配对**：`omg pair` 打印二维码和配对码，引擎按需监听局域网，每台设备一个 token，可撤销；先用 Playwright 的手机视口在局域网地址上验证，真机交给维护者（H4）。
- [x] **9. H3 首屏**：量引擎热着时界面首屏时间，目标 < 500 ms。
- [x] **10. 回顾**：写进 `docs/retros.zh-CN.md`。

### M4 任务

引擎持有登录状态，命令行、网页、手机都能登录、分享、上架；直接用云端现有的接口（`/v1/games`、`/v1/games/:id/deployments`、`/v1/games/:id/listing`），不改云端。测试游戏一律只分享，不上架。

- [x] **1. 手机能玩模板游戏**：`omg new` 的模板加触屏操作（拖动或虚拟摇杆），手机配对后能直接玩；H4 的「试玩」要它。2026-12-04：按住屏幕任意处，玩家朝手指走；`experiments/web-flows.ts --lan` 用真触摸事件在手机视口里验证。
- [x] **2. H7 调研**：三种登录方式在引擎里可不可行——邮箱验证码（旧版在用）、浏览器回调（OAuth PKCE 回到 `127.0.0.1`，旧版在用）、设备码（Supabase 没有，要云端支持）；查旧版和云端用的 Supabase 项目允许哪些回调地址；手机上怎么登录（手机是配对设备，回调回不到电脑）。写 `experiments/H7/RESULT.md` 和决定，不碰真账号。2026-12-04：浏览器回调（电脑）加邮箱验证码（哪里都能用），不做设备码；手机用电脑上的会话，见 [H7](../experiments/H7/RESULT.md)。
- [x] **3. 引擎持有会话**：`omg login`、`omg logout`、`omg whoami`；会话存在 `<home>/account.json`（只有本人可读），自动续期；令牌永远不出现在输出、日志和 `--json` 里；网页右上角显示登录状态，能登录。2026-12-04：`omg login github|google|<邮箱> [--code]`，浏览器回调到引擎的 `/auth/callback/<随机>`；登录服务的地址和公开 key 是设置（`auth.url`、`auth.key`），M5 打包时给默认值；只用假的登录服务测过（`test/account.test.ts`、`web-flows.ts`）。
- [x] **4. 打包**：照旧版的规则打包一个游戏（静态 `index.html`，或 `package.json` 的构建产物；不带 `.ohmygame/`）；`omg share --dry-run` 列出要上传的文件和大小，不联网。2026-12-04：`packages/engine/src/share/pack.ts`（规则、构建、自己写的 zip）；预览不构建、不联网，有构建脚本的游戏列上一次构建；不替用户装依赖；媒体压缩和 manifest 改写等用上 SDK 再做。第 5 项把 `--dry-run` 换成了 `public` 条目的预览（`omg share` 不带 `--yes`）。
- [x] **5. `omg share`**：建游戏、上传一次部署、返回能玩的链接，不上架；游戏 id 记在项目里，再分享就是新部署；用假云端测试，真云端只分享一个测试游戏，验证后删掉。2026-12-04：`share` 是 `public`，先预览再 `--yes`；状态在 `.ohmygame/share.json`；`omg unshare` 删掉；云端地址是 `cloud.url` 设置。只用假云端测过（`test/share.test.ts`）：真云端要真账号，并到第 8 项交给维护者。
- [x] **6. `omg publish`**：上架是 `public` 风险，先预览再确认；只用假云端测，真云端不上架任何测试游戏。2026-12-04：`omg publish` 先上传当前版本再上架，`omg unpublish` 下架但链接还在；都是先预览再 `--yes`。只用假云端测过。
- [x] **7. 网页和手机**：项目页加「Share」，显示链接和二维码；手机配对后也能登录和分享（H7）。2026-12-04：`web-flows.ts`（加 `--lan`）用假登录服务和假云端走完：电脑上弹层里登录、预览、分享、再分享；手机配对后用邮箱验证码登录并分享。设计见 [design](design.zh-CN.md)。
- [ ] **8. 真机（交给维护者）**：手机扫码配对、玩模板游戏、登录、分享（H4、H7）。2026-12-04 交给维护者：步骤和要看到的结果在 [真机清单](real-device.zh-CN.md)。维护者做完再勾；不挡后面的任务。
- [x] **9. 回顾**：写进 `docs/retros.zh-CN.md`。

### M5 任务

把 Next 做成别人装得上的东西：一个程序、一条命令安装、一个很薄的桌面壳（H6、H8）。还接上 M4 推后的两件：会话进系统钥匙串，登录服务和云端地址有默认值。

- [x] **1. H6 调研**：Node SEA、`bun build --compile`、带一份 Node 运行时，三种方式各打一次引擎（含 `playwright-core`、`qrcode-generator`、网页界面），比体积、冷启动到 `omg status` 的时间、能不能找到系统 Chrome；看 sharp、ffmpeg、sqlite 以后要用时各自怎么带。写 `experiments/H6/RESULT.md` 和决定。2026-12-04：选「带一份 Node 运行时 + Bun 打成一个 ESM 文件」，下载 41 MB、冷启动 195 ms；playwright-core 作为文件放在旁边。`bun --compile` 更小（29 MB）但引擎换成了 Bun，测试测不到；见 [H6](../experiments/H6/RESULT.md)。
- [x] **2. 打成一个程序**：按 H6 选的方式，`bun run package` 产出一个目录（`omg` 加引擎加网页），`omg` 从自己旁边找引擎；构建时从环境变量写进 `auth.url`、`auth.key`、`cloud.url` 的默认值（和旧版一样，不进仓库），设置仍然能覆盖。2026-12-04：`dist/omg-<系统>-<架构>/` 和同名 `.tar.gz`（macOS arm64 上 146 MB，压缩后 41 MB）；`omg` 按自己的真实路径找 `lib/omg/node` 和引擎，经符号链接也行；默认值写在引擎旁的 `defaults.json`（`OMG_DEFAULT_*`），`config list` 标「(default)」。打完自动在临时 HOME 里、PATH 没有 Node 的情况下试 `status`、`config`、`new`、`play`、网页。顺手修了：`legacy.root` 指向不存在的文件夹会让引擎崩掉。
- [x] **3. 安装脚本**：一条命令装到 `~/.local/bin`（macOS、Linux），能卸载；在系统临时目录的假 HOME 里测装、用、卸。2026-12-04：`install.sh`（`curl … | sh`，`--uninstall`）：包放 `~/.local/share/omg`，`~/.local/bin` 里链 `omg` 和 `ohmygame`；先校验 SHA-256 再动文件；不改 shell 配置，只打印加 PATH 的那行；别人的 `omg` 不碰；卸载保留 `~/.ohmygame-next`。`test/install.test.ts` 在 sh 和 dash 下各跑 6 个场景；真包在临时假 HOME 里装、`omg new`、`omg play`、卸载都通过。没测：Linux 真机（只用 dash 代替）；默认下载地址假定是 GitHub `WhiteTowerAI/ohmygame-next` 的 releases，发布时再确认。
- [x] **4. 系统钥匙串**：会话存进 macOS 钥匙串（`security`）或 Linux 的 Secret Service，拿不到就退回 `account.json`；令牌照旧不出现在任何输出里。2026-12-04：`secrets.ts`，每个引擎 home 一项（账户名是 home 的路径），会话从 stdin 交给 `security -i` / `secret-tool`，写完读回来核对；进了钥匙串就删掉 `account.json`；用不了就退回文件。`omg whoami --json` 的 `keptIn` 说存在哪。测试用临时钥匙串文件和假 `secret-tool`，vitest 统一设 `OMG_KEYCHAIN=file`。过程中发现：`security` 给一个不存在的钥匙串路径时会悄悄写进登录钥匙串——测试和我手试各漏了一项（只有假令牌），已删，代码先检查文件存在，测试也守着，并写进 AGENTS.md。没测：Linux 真 Secret Service；真 macOS 登录钥匙串留给真机清单第 6 步。
- [x] **5. H8 调研**：旧版 98 个 IPC 里哪些必须留在壳里；游戏跑在 Chromium 里时比较 Electron 和 Tauri；写 `experiments/H8/RESULT.md` 和决定。2026-12-04：选 Tauri 2。98 个方法里 23 个留在壳里，33 个进引擎，17 个浏览器本来就会，25 个不要了；最小的壳 Tauri 5 MB、163 MB 内存，Electron 289 MB、345 MB，打开同一个页面都在 230 ms 左右。代价是壳里的游戏跑在 WebKit 上，网页界面在 WebKit 里截图没问题。见 [H8](../experiments/H8/RESULT.md)。
- [x] **6. 桌面壳**：按 H8 做最小的壳：起引擎、打开网页界面、菜单栏图标；代码少于 2,000 行。2026-12-04：`apps/desktop`（Tauri 2），连配置和出错页一共 266 行：通过 `omg open --no-browser` 起引擎、拿登录地址；关窗只隐藏，菜单栏图标有「打开」「在浏览器里打开」「退出」；引擎自己的页面开新窗口（共用登录），别的地址交给浏览器；`omg` 找不到时显示自己的出错页，能重试。`bun run package --desktop` 在 macOS 上做出 `OhMyGame Next.app`（ad-hoc 签名），`install.sh` 把它链进 `~/Applications`。`bun run check:desktop` 和打包的自检都实际启动了壳、加载到网页界面。没看：菜单栏图标和窗口的样子（要真机，任务 7）。
- [ ] **7. 真机（交给维护者）**：在一台干净的电脑上用安装命令装、`omg new`、试玩、打开桌面壳。2026-12-04 交给维护者：步骤和要看到的结果在 [真机清单](real-device.zh-CN.md#m5干净电脑上安装)。维护者做完再勾；不挡后面的任务。
- [x] **8. 回顾**：写进 `docs/retros.zh-CN.md`。

### M6 任务

界面里能和 Claude Code、Codex 对话，让它们通过目录做游戏（H9）；画布从没有到能编辑。引擎里不写 Agent：对话是驱动现成 Agent 的一个客户端，Agent 照旧通过 `omg` 用引擎。

- [x] **1. H9 调研**：旧版应用内对话有哪些功能（会话、流式输出、工具调用怎么显示、附件、选模型、停止、审批），哪些真的常用；比较驱动方式：Claude Agent SDK、`claude -p` 的 stream-json、Codex app-server；驱动放在哪（引擎模块只转发，还是单独的进程；网页和手机都连不了本机进程）；Agent 要确认的操作怎么到网页和手机上。写 `experiments/H9/RESULT.md` 和决定。2026-12-04 完成：Claude 用 stream-json、Codex 用 app-server，驱动是引擎模块，确认是对话里的一条 `confirm`，见 [结果](../experiments/H9/RESULT.md)。
- [x] **2. 对话的条目和事件**：`chat_start`、`chat_send`、`chat_stop`、`chats`；消息、工具调用、等确认作为事件流出；会话存在项目的 `.ohmygame/chats/`；`omg chat` 也能用。先用假的 Agent 测。2026-12-04 完成：`chats`、`chat start/send/stop/answer/show`，事件 `chat.status`、`chat.item`、`chat.delta`；问题是一条 `confirm`；Agent 闲 10 分钟停，下条消息续上它的会话；预览不给读对话记录。
- [x] **3. 接上 Claude Code**：按 H9 选的方式；`public`、`paid` 的确认回到对话里让人点（`OMG_CHAT` 请求头）；对话里的 Agent 不能自己 `chat answer` 自己的问题。2026-12-04 完成：一个对话一个 `claude -p`（stream-json），`acceptEdits` 加放行 `omg`；它要的权限、从对话里花钱和公开的调用都成了对话里的问题；`omg` 起引擎时把自己的位置传给 Agent。用假 `claude` 测，真 Claude Code 2.1.336 在临时目录里跑通（回复 7 s，花钱确认、拒绝命令都对；修了思考块让文字重复的问题）。
- [x] **4. 接上 Codex**：同上。2026-12-04 完成：一个对话一个 `codex app-server`，`workspace-write` 沙箱加 `on-request`，命令和改文件的审批成了对话里的问题；`omg mcp` 带着这个对话的 `OMG_HOME`、`OMG_CHAT` 用 `-c` 登记，花钱和公开一样回到对话里问；Codex 没了那个线程就开新的。和 Claude Code 共用一套测试（两个假 Agent）；真 codex-cli 0.172.0 在临时目录（临时 `CODEX_HOME`，只复制登录，跑完删掉）里跑通：查状态、花钱确认、拒绝联网命令都对。
- [x] **5. 网页里的对话**：项目页的对话面板：流式消息、工具调用折叠、停止、确认；手机上也能用；亮暗两色截图。2026-12-04 完成：右栏第一个标签「Chat」，见 [设计](design.zh-CN.md#对话m6-任务-5)；`web-flows.ts` 用假 Agent 点一遍（回复、确认卡片、展开步骤、停止、`omg chat` 发的实时出现、新对话和切换）；手机视口截图，真机交给维护者（任务 10）。
- [x] **6. H9 对比**：H1 的三个任务在网页对话里各做一遍（Claude Code、Codex），和 H1 的命令行数字、旧版应用内对话比；写进 H9 结果。2026-12-04 完成：`experiments/H9/compare.ts` 走对话做 H1 的任务，两个 Agent 都做出能玩的游戏，用时在 H1 的范围里（Claude 125–224 s，Codex 282 s），见 [结果](../experiments/H9/RESULT.md#h9-对比用-h1-的任务在对话里做游戏)。当场修了：说明让 Codex 不生成，花钱的问题能「Always」并且一起答掉同类的，回复显示 Markdown，答过的问题不溢出。留给后面：`job wait` 收多个任务号，`--wait 0` 在对话里显示成失败，生成卡片没写模型和价钱。旧版没跑，只读代码比。
- [x] **7. 画布调研**：旧版画布（主仓库正在重做，见它的 `docs/canvas-plan.zh-CN.md`，只读）的数据和节点种类；Next 的画布在项目文件夹里长什么样、哪些操作做成目录条目（加节点、连线、跑生成），Agent 和界面用同一套。写 `docs/canvas.zh-CN.md` 和决定。2026-12-04 完成：文件和旧版一样，生成走旧版桥接期间只有旧 daemon 写画布；改画布、跑节点用已桥接的 `canvas edit`、`canvas gen`，Next 只加给界面读的 `canvas board` 和监听文件发的 `canvas.changed`；网页用 React Flow。见 [画布](canvas.zh-CN.md)。
- [x] **8. 画布条目**：按第 7 项实现数据和条目（`omg canvas …`）；生成节点走现有的生成（旧版桥接）；改动发事件。按[画布](canvas.zh-CN.md#条目)：`canvas_board`（读文件，读不懂的列进 `issues`）、`canvas.changed`（监听 `canvas/` 和 `.ohmygame/jobs/`，100 ms 防抖，最多 20 个项目）；真旧 daemon 冒烟：`canvas edit` 加节点、`canvas gen` 跑它、事件到了、`canvas board` 读到产物。 2026-12-04 完成：`canvas` 模块（`omg canvas board`、事件 `canvas.changed`），监听整个项目再筛出画布文件，旧版写盘时的 `.tmp` 不算；`experiments/canvas-smoke.ts` 对真旧 daemon 跑通（加节点 2.3 s 后读到，Codex Image 生成 30 s，生成中能看到，移动一次就一个带画板的事件）。
- [x] **9. 网页画布**：项目页的画布：看、拖、连线、跑节点；Agent 改了画布，界面实时跟着变；亮暗两色截图。
  - 2026-12-04 做完：左栏「Game / Canvas」切换，React Flow 13，画布单独加载（gzip 89 KB）；改动都走 `canvas edit`、跑节点走 `canvas gen`，`canvas.changed` 来了就重读。假旧版守护进程加了这两个工具（照真守护进程写文件）；`experiments/web-flows.ts` 在真浏览器里走了 6 步：加节点、写提示词并运行（生成中 → 出图）、拖动存进文件、`omg canvas edit` 加的节点实时出现、连线存进文件、删节点连同连线。截图 `docs/design/shots/canvas-{light,dark}.png`，说明在 design.zh-CN.md「画布」。
- [ ] **10. 真机（交给维护者）**：手机上对话；电脑上编辑画布。2026-12-04 交给维护者：步骤和要看到的结果在 [真机清单](real-device.zh-CN.md#m6对话和画布)。维护者做完再勾；不挡后面的任务。
- [x] **11. 回顾**。2026-12-04 完成：见 [回顾](retros.zh-CN.md#m62026-12-04)；网页脚本开头检查 `dist` 是不是最新的（漏了两次，改成强制）；「Always」的决定补进 decisions。

### M7 任务

按[第 7 节](#7-替换-ohmygame-的标准)看 Next 离替换旧版还差什么，把差的补上能补的，最后交给维护者决定。旧版只读（主仓库用 `git show origin/dev:…`），旧应用的数据只读、复制。

- [x] **1. 功能对照**：旧版的每项功能（项目、四类媒体生成、画布、插件、Skill、试玩、发布、账号、设置、对话）在 Next 里是「有」「经桥接」还是「没有」；没有的按多常用排，标出哪些挡替换。写 `docs/parity.zh-CN.md`。 2026-12-04 完成：[对照](parity.zh-CN.md)；挡替换的按先后：生成离不开旧版、插件、中文界面、要求自带 Agent CLI、项目起点、安装和更新、迁移、对话的撤销和附件、多人和云存档。生成、中文界面、Agent、起点、安装不在 M7 任务里，留给评估报告（任务 12）。
- [x] **2. 对话的后续**：H9 对比留下的三件：`omg job wait` 收多个任务号；`--wait 0` 在对话里不显示成失败；生成的确认卡片写模型和价钱。 2026-12-04 完成：`omg job wait|get|cancel` 收多个任务号、共用一个等待时间；`--wait 0` 起了任务就退出 0（退出 5 只表示等过了还在跑），Skill 改成一条 `omg job wait <id> <id> …`；花钱的条目可以给 `cost`（模型、是否另外花钱、谁付），桥接的生成问旧版 `inspect_media_models`，不另外花钱的卡片标题写「Generate」。真旧 daemon 上查过：全新数据目录里图片是「Codex Image，不另外花钱」，音频、视频、3D 没有默认模型，卡片照旧。价钱旧版不知道，等 Next 自己生成再说。真 Claude Code 在对话里再做一遍 H1 任务：没有一步显示失败，三张图一条 `omg job wait` 等完，卡片写着「Codex Image」不另外花钱；顺手修了多行命令的卡片标题（见 [H9](../experiments/H9/RESULT.md)）。
- [x] **3. 界面复刻 OhMyGame**：维护者 2026-12-04 看了截图，说和想象的差太多，要 Next 的网页尽量复刻现在的 OhMyGame：用它的 token 和组件，样子和用法都靠齐。旧版只读（主仓库 `origin/dev`），参考图在临时目录里用旧版的界面截。分几步，每步都截亮暗两色和手机，和旧版的图放在一起比：
  - [x] a. 参考图：旧版的侧栏、项目列表、项目里的面板（游戏、画布、对话）、对话的时间线和输入框、菜单和弹层，亮暗两色。 2026-12-04 完成：旧版 `origin/dev`（e7142fb33）在临时目录里起守护进程和页面，三个示例项目，Playwright 截首页、项目列表、项目（游戏、画布）的亮暗两色和窄屏，挑 7 张放在 [`docs/design/reference/`](design/reference/)。旧版窄屏时侧栏收成图标列，项目页上下叠；对话的时间线和弹层没有模型就出不来，照着旧版的代码和样式做。
  - [x] b. token 和基础组件：搬 `src/renderer/ui/`（token、按钮、表单、弹层、标签、分段控件……）和要用到的图标，替掉 PawKit。 2026-12-05 完成：`scripts/ohmygame-ui.ts` 用 `git show` 从主仓库搬 `ui/`、图标、标志和字体（原样，不改），页面样式只取网页用到的类的规则，生成 `ohmygame.css`；Next 自己的规则写 `next.css`。文字走 `t()`，键和旧版一样，先只有英文。外观跟系统，用旧版的 `data-appearance`。
  - [x] c. 外壳和项目列表：侧栏、页面框架、项目卡片。 2026-12-05 完成：旧版的侧栏（标志、Projects、Quick access、底部账号）、页面框架、项目卡片和搜索；窄屏收成图标列，和旧版一样。新建项目、登录改成旧版的对话框；没登录时点账号直接开登录框（旧版的菜单里还有设置，Next 没有）。亮暗两色、手机截图和旧版对过，`web-flows` 跟着改，全部通过。
  - [x] d. 项目页：旧版的项目框架和面板（游戏、画布、对话），手机上怎么排另想。 2026-12-05 完成：旧版的项目栏、标题栏（项目名、在浏览器里打开、Share）和两块面板：左边对话（历史、新对话在标签栏，宽度可拖），右边 Game、Canvas，「+」开 Playtest、Assets、Files（有生成在跑时 Assets 自己打开，标签上显示个数）。游戏工具栏有 Playtest 和重新加载，跑完开 Playtest 面板。Share 换成旧版的弹层。没照搬旧版的绕弯：标题栏不用 portal 插槽，面板不能在四块区域间拖，两块固定。手机上项目栏默认收起，所有面板合成一组标签，Game 在前。亮暗两色、手机截图看过，`web-flows` 17 步全过；截图前等配色过渡完。
  - [x] e. 对话：旧版的时间线（步骤、确认卡片）和输入框。 2026-12-05 完成：用旧版的 agent-pane、时间线、步骤折叠（`tool-activity-group`，行可展开看输出）、确认卡片（`approval-card`，Allow / Always allow / Deny）、答过的确认一行、「Working for」计时和输入框（`prompt-box`，Agent 选择在里面）。Markdown 用旧版的 `markdown-content`。去掉 Tailwind 的 preflight（只留 theme 和 utilities），旧版的列表、重置才生效；画布和配对页顺手换成 ui 的 Button、Input、Spinner。没照搬的：等回答的卡片固定在输入框上方，不在时间线里；不另做「Worked for」折叠，步骤本来就折着；时间只留一个 `ago()`；输入框用 textarea，不用 Lexical。亮暗两色、手机截图看过，`web-flows` 17 步全过。
  - [x] f. 其余：画布节点和工具栏、配对、登录页；`web-flows` 和截图脚本跟着改；最后去掉 PawKit 和 Tailwind。 2026-12-05 完成：画布用旧版的类（`canvas-surface`、`canvas-flow`、`canvas-node`、`canvas-media-node`，标题在图上方，选中描强调色）；节点下面是旧版的表单（`canvas-media-composer`，提示词、模型、圆形 Run）；底部浮动工具栏（「+」菜单加 Image、Text，缩放菜单），多块板时左上角选板；连线带箭头。`game-design.css` 加进搬运列表（节点状态、节点下的表单在那里）。登录、未登录、配对三页合成一个 `Gate`（标志 + 一句话 + 操作）。`styles.css`、`@pawkit/ui`、`tailwindcss`、`@tailwindcss/vite` 和 `.dark` 类都去掉了。没照搬的：旧版的选择/抓手两种模式（拖空白处就是平移），文字节点只读（Agent 写，人看）。亮暗、手机截图看过，`web-flows` 17 步全过；`design.zh-CN.md`、`AGENTS.md` 改成复刻 OhMyGame 的说法。
- [x] **4. 对话里选模型、带图片**：新对话可以选 Agent 用的模型；图片拖进或粘进输入框，存进项目，Agent 拿到路径。先画草图。2026-12-04 引擎部分和草图已提交（`chat models`、`--model`、`--images`，真 Claude Code、Codex 都试过）；网页部分等第 3 项的组件做好再做。 2026-12-05 网页部分完成：输入框里旧版的模型选择处是一个菜单，新对话先选 Agent，再选模型；模型列表在第一次打开菜单时才问 Agent（会起它的程序）。已有对话也能换模型，跟下一条消息一起发，之后都用它。「+」直接选图片（旧版的「+」是菜单，这里只有一样东西可加）；拖进或粘进输入框也行，最多 4 张、每张 5 MB，旧版的缩略图条和拖放提示；发出的图片在消息上方显示。`web-flows` 加一步（换成 Fake Large、带一张图），18 步全过。
- [x] **5. 画布补齐**：节点的版本切换、撤销（都经 `canvas edit`）、选模型和比例；视频、音频节点能播。先画草图。 2026-12-05 完成：草图就是旧版的画布（第 3 项定了复刻）。`canvas_board` 多给 `versions`（成功的生成记录做出的文件），节点标题旁是「‹ 2/3 ›」；撤销由网页从改之前的画板算反向（删掉的节点用原 id 加回、连回线），⌘Z 和工具栏按钮；表单里选模型（旧 daemon 的 `inspect_media_models`）和比例；视频、音频能播。只撤自己这一页做的。[canvas.zh-CN.md](canvas.zh-CN.md) 记了。`web-flows` 20 步全过。
- [x] **6. H10 调研**：旧插件系统里哪些贡献点真的有插件在用（读主仓库和插件仓库，只读）；新扩展模型的草案：一个插件 = 一组目录条目 + 可选界面 + Skill，怎么装、怎么登记、界面放在哪。写 `experiments/H10/RESULT.md` 和决定。 2026-12-05 完成：[结果](../experiments/H10/RESULT.md)。39 个插件只用了 13 种贡献点，Skill、模型商、命令、工具占三分之二；宿主约 2.8 万行。草案：一个插件 = 文件夹 + `omg-plugin.json`（条目模块或 MCP、密钥、网络、Skill、界面、模板），七个概念；编程 Agent、钩子、主题等不放进来。决定记进 decisions.md。
- [x] **7. 扩展的骨架**：按第 6 项实现装、卸、登记；先重写一个模型商插件，和旧版比代码量和要懂的概念。 2026-12-05 完成：`omg plugin add|list|remove|config`，插件在单独的 Node 进程里跑（权限模型只让读自己的文件夹，没有引擎的环境变量），`host.fetch` 只去 `network` 里的主机，`{{secret:…}}` 由引擎换成密钥；密钥和登录存在一处。ElevenLabs 重写后 142 行，旧版 287 行，概念从 20 多个到 7 个，见 [H10](../experiments/H10/RESULT.md#任务-7骨架和-elevenlabs2026-12-05) 和 [插件](plugins.zh-CN.md)。顺手：调用还在加载的条目时，引擎先等加载完再说没有。
- [x] **8. H10 验证**：再重写一个素材来源和一个画布节点插件；让 Claude Code 照文档从零写一个能用的插件。结果写进 H10。 2026-12-05 完成：pixel-sprites 重写（加了 `host.data`、`host.write`），真机搜索和加精灵都对；没有插件用画布节点，改做 H10 草案的面板（沙箱 iframe + `postMessage`，pixel-sprites 带一个）；Claude Code 只看文档写出能用的 `palette` 插件（第 2 次 130 s、$0.61，第 1 次暴露文档缺面板一节）。概念都少一半以上，代码只有 ElevenLabs 少一半，见 [H10](../experiments/H10/RESULT.md#任务-8素材来源面板agent-从零写2026-12-05)。
- [x] **9. 迁移**：`omg import` 把旧应用的项目和设置搬过来（只读旧数据，复制到 Next；账号重新登录）。按第 7 节，这一步开始考虑兼容：只在这个命令里。用临时目录里复制的旧数据测。 2026-12-05 完成：`omg import [--from] [--into ~/Games]`，不带 `--yes` 只列要做的。应用自己文件夹里的项目复制出来（名字取自 `.ohmygame/settings.json`，不带 node_modules，先复制到旁边再移过去），在自己文件夹里的原地登记，缺 `ohmygame.json` 时照应用的写法补；插件草稿、文件夹没了、还没有文件的不搬；`<home>/imported.json` 记着搬过哪些。设置照 `dev import-settings`。读旧格式的代码只在 `legacy/import-app.ts`，标了 compat。真机：真数据的结构副本上预览（23 个项目：19 复制、1 原地、3 草稿），再把两个真项目完整复制到临时目录导入、再导入一次，都对，旧数据没碰。
- [x] **10. H1 回归**：H1 三个任务在命令行和对话里各跑一遍，和 M1、M2、M6 的数字比。 2026-12-05 完成：五组都做出能玩的游戏、没有报错，都比 M1、M2、M6 快（命令行 133–208 s，对话 103–201 s），花费没变多；「无 Skill」组被本机一个全局 Skill 污染，不算对照。见 [H1](../experiments/H1/RESULT.md#h1-回归m7-任务-10)。
- [ ] **11. 自己用（交给维护者）**：维护者用 Next 做一个真游戏，记下卡住的地方。 2026-12-05 交给维护者：步骤在 [真机清单](real-device.zh-CN.md#m7自己用-next-做一个游戏)（含 `omg import` 真数据、pixel-sprites、ElevenLabs）。维护者做完再勾；不挡后面的任务。
- [x] **12. 评估报告**：按第 7 节逐条写现在的样子、还差什么、建议；交给维护者决定。 2026-12-05 完成：[评估](evaluation.zh-CN.md)。还不能替换；挡着的是生成靠旧版、没有中文界面、维护者还没真用过；建议 M8 做 Next 自己生成（走插件）、中文界面、网页插件页和设置，然后维护者用几周。不建议自带 Agent。
- [x] **13. 回顾**。 2026-12-05 完成：见 [回顾](retros.zh-CN.md#m72026-12-05)。

### M8 任务

按[评估](evaluation.zh-CN.md#4-我的建议)：替换的前提是 Next 自己生成，旧版守护进程只留给还没重写的旧插件；再加中文界面和网页里的插件、设置。旧版照旧只读。

- [x] **1. 生成的设计**：生成怎么走插件：`provides` 的条目和一个 `models` 条目的约定（模型、能力、价钱），`omg models`、`omg gen`、画布的模型菜单怎么同时列旧版和插件的模型、默认模型怎么定；Codex Image 放在哪（引擎自带的插件）。查旧版哪些模型商最常用（只读代码和插件仓库）。写进 `docs/plugins.zh-CN.md` 和 decisions。 2026-12-05 完成：生成就是带 `provides` 的条目，模型和选项写在输入 Schema 的 `model`、`aspectRatio`、`seconds` 里，不另设 `models` 条目；模型全名 `<插件>/<模型>`；`gen`、`models` 成为引擎自己的条目，统一做 `--save-as`、抠图、任务和确认；Codex Image 是引擎自带的条目，复用对话的 Codex 驱动。旧版的模型商没有使用数据，按覆盖面先做 fal（图片、视频、3D 一个 key）和 OpenAI 图片。见 [插件](plugins.zh-CN.md#生成m8) 和 decisions。
- [x] **2. `gen` 接插件**：按第 1 项实现；用假插件测 `omg models`、`omg gen image --model <插件>/<模型>`、`--save-as`、任务和取消、花钱的确认；画布的模型菜单列出插件的模型。 2026-12-05 完成：`generate/module.ts` 的 `gen image|video|3d|audio` 和 `models`；旧版的生成挪到 `legacy gen …`，旧版接着时它的默认仍是默认，`--model <provider>/<id>` 也能到它；设置 `gen.<媒体>` 定默认；模型不收的设置报错。`test/generate.test.ts`。画布的模型菜单挪到第 5 项（画布由 Next 写时一起换）。
- [x] **3. Codex Image**：引擎自带的图片插件，调本机 Codex CLI（和旧版一样，不另外花钱）；没有旧版守护进程时就是默认的图片模型。真机在临时目录里生成一张（临时 `CODEX_HOME`）。 2026-12-05 完成：`generate/codex-image.ts`，和旧版一样的封住的临时线程；假 Codex 学会了画图（`test/generate.test.ts`、`cli.test.ts`）。真机：临时 `CODEX_HOME`（只有 `auth.json` 的副本）里 `omg gen image … --transparent --save-as` 37 秒出一张能用的透明精灵；踩到两处：`thread/start.permissions` 要在 initialize 里声明 `experimentalApi`，macOS 沙箱不认经过链接启动的 Codex（用真实路径）。做完删了临时目录。
- [x] **4. 常用模型商**：按第 1 项查到的，把两三个最常用的重写成插件（图片、视频、3D 至少各一）；没有 key 的只测到「要密钥」。 2026-12-05 完成：`plugins/fal/`（`fal image` FLUX schnell、Nano Banana 和它的编辑；`fal video` Kling O3 首尾帧；`fal 3d` TRELLIS；`fal sound` Stable Audio）和 `plugins/openai/`（GPT Image 2.5 Flare、2、1，有参考图时走 edits）。请求照 fal.ai 公开的各模型 OpenAPI 和旧版的 OpenAI 请求写；测试用假的 host 查发出去的请求、排队、取消时撤下、出错的说法，装上后不填密钥就是 `auth_required`。没有 key，没真打过。
- [x] **5. 画布由 Next 写**：`canvas edit`、`canvas gen` 由 Next 自己实现（文件格式不变），生成走第 2 项；旧版守护进程不再写画布。旧版的画布测试场景（`canvas-smoke.ts`）对 Next 跑一遍。 2026-12-05 完成：`canvas/edit.ts`（旧版 `canvas-core` 的操作和规则）、`canvas/store.ts`；`canvas read/edit/gen` 是 Next 的条目，`gen` 做的也上画布；只有设成旧版模型的节点交给旧版跑。顺手修了网页画布只画 `edges`、不画引用连线的老问题；模型按 schema 的 `title` 显示名字。`canvas-smoke.ts` 改成对 Next、真 Codex 跑通（25 秒一张），`web-flows.ts` 全过，临时目录已删。
- [x] **6. 中文界面**：`zh-CN` 文案、跟随系统并能在账号菜单里切换；`omg` 的输出和给 Agent 的文字保持英文。亮暗、手机截图。 2026-12-05 完成：`locales/zh-CN.ts`（和旧版一样的说法尽量沿用旧版的中文），`i18n.ts` 跟随浏览器语言、选择存在这个浏览器里，切换时整页按新语言重画；账号菜单登录前后都能打开（语言 + 登录或退出）。`web-flows.ts` 加了切换、跟随系统和中文浏览器的一步，亮暗、手机截图看过。
- [x] **7. 网页插件页**：侧栏「Plugins」：已装的（版本、条目、面板、问题）、从文件夹或 GitHub 装（显示预览再确认）、卸载、填密钥（不经命令行）。 2026-12-05 完成：`pages/plugins.tsx`，照旧版「已安装」的列表 + 右边插件页（类名从旧版 `plugins.css` 搬）；没有市场，所以没有「发现」。`plugin add` 的预览数据补了描述、来源、替换哪个版本、密钥说明，`plugin list` 补了密钥说明。配对的手机上只能看。`web-flows.ts` 加了从页面装、看预览、填密钥一步；亮暗、手机截图看过。
- [x] **8. 网页设置**：`omg config` 的设置和模型商（插件的密钥）在网页里改；默认模型。 2026-12-05 完成：`pages/settings.tsx`（`/settings`，账号菜单里的「设置」进去，照旧版的分组和行，类名从旧版 `settings.css` 搬），一页：语言（从账号菜单挪到这里，一个地方）、每类媒体的默认模型（`gen.<media>`，「自动」时写现在是哪个）、模型商的密钥（有密钥、条目能生成的插件）、旧版应用的文件夹（`legacy.root`，引擎现在认 `~`）。登录和云的地址是开发用的，留在命令行。配对的手机上密钥和文件夹只能看。`web-flows.ts` 加了选默认模型、在设置里切语言；亮暗、手机截图看过。
- [x] **9. H1 不带旧版**：不设 `legacy.root`，H1 的任务在命令行和对话里各跑一遍，生成都走 Next 自己的。 2026-12-05 完成：五组都做出能玩、无错的游戏，生图全走 Next 的 Codex Image（[结果](../experiments/H1/RESULT.md#h1-不带旧版m8-任务-9)）。`run.ts`、`compare.ts` 不再要求 `OMG_LEGACY_ROOT`。修了两处让 Agent 多走一轮的：Codex Image 收 1:1、3:2、2:3 并在拒绝时说能用哪些；`image cutout --trim` 对已透明的图只裁剪。
- [ ] **10. 真机（交给维护者）**：中文界面、插件页、用自己的 key 生成。
- [x] **11. 回顾**。 2026-12-05 完成：见 [回顾](retros.zh-CN.md#m82026-12-05)。

### M9 任务

按[对照](parity.zh-CN.md#挡替换的按先后)里还挡替换的，做到维护者能天天用。旧版照旧只读。

- [x] **1. 项目起点**：`omg new --template <名字>` 和网页的新建对话框：Canvas 2D（现在的）、Phaser、Three.js，库放进模板（不联网也能跑）；查旧版的模板和示例怎么起的（只读），照它的内容，不照它的绕法。`omg templates` 列出来。 2026-12-05 完成：旧版的「网页游戏」就是一个 Canvas 模板（`canvas-game` 插件），Phaser、Three.js 只在示例里，由 Agent 自己装；Next 直接给三个模板（`project/templates/<名字>/` 加 `template.json`），库从引擎依赖（Phaser 4.2.1、three 0.187）复制进 `vendor/`，打包时放进模板文件夹。三个模板都是同一个收集小球的游戏、带试玩钩子，`omg play` 无错（含窄屏）；网页新建对话框多了「模板」，`web-flows` 选 Phaser 建项目，亮暗、手机看过。
- [x] **2. 插件带模板**：插件可以带 `templates`（一个文件夹一个模板），`omg new --template <插件>/<名字>` 认它；网页新建对话框列出来。写进 `docs/plugins.zh-CN.md`。 2026-12-05 完成：`omg-plugin.json` 的 `templates` 指向一个文件夹，每个子文件夹加 `template.json` 是一个模板，名字 `<插件>/<文件夹>`；`omg templates`、`omg new --template`、网页新建对话框都列出来，插件页和「添加插件」的预览也写出有哪些模板。复制时去掉链接。测试：`plugins.test.ts`（预览、列表、带链接的模板）、`cli.test.ts`（装插件 → `omg templates` → `omg new`），`web-flows` 加了一步。
- [x] **3. 对话撤销**：每轮开始前记下项目文件的样子（只记 Agent 能改的，排除 node_modules 之类），时间线上每轮可以「撤销这轮的改动」；命令行 `omg chat undo`。先画草图（旧版每轮文件改动的样子）。 2026-12-05 完成：草图就是旧版的「N 个文件已更改」块（`turn-changes`，类名从旧版搬）。每轮前后各记一次项目文件，有改动就在这轮末尾加一个 `changes` 条目；`omg chat undo|redo <条目>`，之后又改过的文件不选 `--conflicts keep|overwrite` 就不动。网页里点开看文件列表，「撤销」「重新应用」，冲突时问保留还是覆盖。没有逐行差异（[决定](decisions.md)）。测试：`chat.test.ts`、`cli.test.ts`，`web-flows` 加了一步（亮暗看过）。
- [x] **4. 游戏 SDK**：旧版模板里的游戏 SDK（云存档、排行榜、多人房间、游戏内登录）查清楚接口（只读主仓库和云端代码），Next 的模板带上能用的部分；只用假服务测。 2026-12-05 完成：旧版的 SDK 已经发到 npm（`@ohmygame/game-sdk` 0.0.1），云存档、排行榜、登录走 `games.ohmygame.ai`，要 `manifest.json` 里有游戏 id。`omg sdk setup` 复制客户端和指南、建 `manifest.json`；分享时先建游戏，在上传的副本里写 `cloud`、`account`（[决定](decisions.md)）。模板不默认带（单人游戏用不上），`omg sdk setup` 对任何项目都行。测试：`share.test.ts`（假云，上传的 manifest、本机条目去掉、项目里的不变）、`cli.test.ts`；真浏览器里 `init()`、存读档在分享前能用。没做多人和本机游戏服务。
- [x] **5. 自己更新**：`omg update` 从发布的地址拿新版（校验和，先下到旁边再换），桌面壳提示有新版；地址可配，测试用本地假服务。签名要证书，交给维护者。（2026-12-05：`update.ts`；装好的引擎每天看一次，提示在 `omg status` 和设置页「版本」行（壳里就是网页）；`bun run package --version`；真机第 13 步）
- [x] **6. 一个引擎类插件**：按新模型重写旧版的一个引擎插件（先看 Godot、Aseprite 哪个小、哪个常用），带模板或命令；和旧版比代码量。（2026-12-05：Godot。Aseprite 在旧版只是一个 Skill。插件加了 `programs`（`host.run`，引擎替插件起程序）和 `web`（预览、试玩、分享用插件的构建）；`plugins/godot/` 272 行，旧版 951 行加一个 MCP，见[插件](plugins.zh-CN.md#起程序)。真机：本机 Godot 4.6.1 在临时 HOME 里跑模板、报脚本错误、下网页模板（13 秒）、导出、`omg play` 能动）
- [x] **7. 评估更新**：按第 7 节重写评估里变了的；对照表跟着改。（2026-12-05：[评估](evaluation.zh-CN.md)重写：做网页游戏已不靠旧版，挡替换的主要是「稳定」，其次是签名和发布、其余引擎类插件、要自己装 Agent CLI、多人；建议维护者现在开始自用。[对照表](parity.zh-CN.md)的「挡替换的」按现在重排）
- [ ] **8. 真机（交给维护者）**：新模板、撤销、更新。
- [x] **9. 回顾**：写进 `docs/retros.zh-CN.md`。

### M10 任务

[评估](evaluation.zh-CN.md#4-我的建议)说可以开始自用。维护者用之前，我先当一回用户把路走一遍，把能修的修掉；再补对一部分人挡路的。旧版照旧只读。

- [x] **1. 代用一轮**：在系统临时目录里，只用网页（截图看）和真 Claude Code、Codex 各做一个游戏：一个 Phaser、一个 Godot；生成用 Codex Image。把每一处卡住、绕路、看不懂的记进 `experiments/M10-dogfood/RESULT.md`，按影响排序。2026-12-05 两组都做出能玩的游戏（226 s、273 s）；最大的问题是「Game」不跟着文件变、Godot 模板要在终端装、Claude Code 问了 9 次，见 [结果](../experiments/M10-dogfood/RESULT.md)。
- [x] **2. 修代用的问题**：第 1 项里排在前面的，一项一个提交；改完重走对应的那一步。2026-12-05 完成：「Game」跟着文件刷新（新事件 `preview.changed`，Agent 干活时等这一轮完），启动不了的原因显示在游戏面板里、带「重试」；Godot 导出缺模板时自己下；试玩不算页面自己取消的请求；文件列表和每轮改动跳过 `.godot`；Claude Code 的说明让 `omg` 单独跑、用编辑工具改文件，加 `omg image cutout --max-size`。重走两组：问人 9 → 1、1 → 1，Codex + Godot 273 → 211 秒，两边「Game」都是新游戏（[结果](../experiments/M10-dogfood/RESULT.md#修完重走同一天)）。顺手修了 `omg new ~/…` 不跟测试的 HOME、在真家目录建了 `~/tilde`（已删）。
- [x] **3. 没装 Agent 的引导**：本机没有 Claude Code、Codex 时，对话页和 `omg setup` 说怎么装（官方的安装命令和链接，不替人装），装好以后不用重启引擎就能用。 2026-12-05 完成：驱动带 `installed()`（每次现查，和找程序同一套位置）和官方安装命令（Claude Code 的原生安装脚本、Codex 的 npm，各带说明页和登录命令）；`omg chats` 列出谁装了，没装时说怎么装；用没装的 Agent 发消息报 `unavailable` 并给出安装命令；默认 Agent 是第一个装了的。对话页没有 Agent 时列出两条安装命令（可复制）、说明链接和「重新检查」，窗口回到前台时自己再查；`omg setup` 装 Skill 时 Agent 不在就提示怎么装。`cli.test.ts` 走一遍：没装 → 提示 → 放上程序 → 同一个引擎直接能用。亮暗、手机看过。
- [x] **4. 示例游戏**：`omg new --example <名字>` 和新建对话框里的「示例」，从 ohmygame-examples 的发布下载（校验 SHA-256），和模板并列；不联网时说清楚。 2026-12-05 完成：用旧版已经发布的那批（9 个，固定在同一个提交），目录和封面随引擎，游戏文件第一次用时从 `updates.ohmygame.ai` 下载、校验大小和 SHA-256 后缓存；`omg examples` 列出，`omg new --example`，新建对话框加「模板 / 示例」切换，示例带封面。四个 Vite 示例带构建好的游戏放进 `dist/`，一建好就能玩；预览和试玩从此认带构建脚本的 `package.json`（项目改了先构建，没装依赖先装）。不联网时报错说明、什么都不留。真下载试过：Toy Lanes 2 秒建好、试玩无错；Circuit Craftsman 2 秒建好、直接能玩，改一个文件后装依赖加构建 10 秒。见 [决定](decisions.md#2026-12-05-示例游戏用旧版发布的那份vite-游戏由引擎构建)。
- [x] **5. Aseprite 插件**：按 Godot 的路：`programs` 起 Aseprite，把 `.aseprite` 导出成精灵表和 JSON 放进 `assets/`；和旧版的 Skill 比。 2026-12-05 完成：`plugins/aseprite`（`export`、`script`、`open`、`status`，没有引擎改动）。导出用 Phaser 认的格式（hash、帧按序号命名），导出后检查帧和标签。真 Aseprite 1.3.9 试过：Lua 脚本建 4 帧、两个标签的精灵，导出紧排、网格加 2 倍，Phaser 的 `load.aseprite` + `createFromAseprite` 播放无警告。试的时候发现两处并改了：`--scale` 要放在文件后面；Phaser 要 hash 格式、帧名是序号。macOS 上 Aseprite 不认临时 HOME，改写了维护者的 `aseprite.ini`（设置和最近文件都没变）。和旧版 Skill 的比较写进 [插件文档](plugins.zh-CN.md)。
- [x] **6. Tiled 插件**：模板（一张地图 + Phaser 读它）、`omg tiled export` 把 `.tmx` 导出成 JSON；没装 Tiled 时说清楚。 2026-12-05 完成：`plugins/tiled`（`export`、`open`、`status`，模板 `tiled/phaser`：40×15 的 `.tmj` 地图，图块属性管碰撞，对象层放玩家和 13 个金币，分数在单独的场景里不跟着缩放）。`.tmj` 不用 Tiled，只查 Phaser 读得了；`.tmx` 用 Tiled 导出，图块集嵌进去。引擎改了一处：插件模板的 `vendor` 在装好的引擎里用自带模板带的同一个文件（之前会说没有 Phaser）。在临时目录里用命令行试过模板：检查通过、试玩无错误、手机上分数能看见。真 Tiled 没跑：下载的 Tiled 程序不让起，留给维护者（[真机清单](real-device.zh-CN.md#m7自己用-next-做一个游戏)第 7 行）。
- [x] **7. 发布流程**：GitHub Actions 在打 tag 时按系统打包、算校验和、传到 Release（签名一步留给维护者的证书）；本地用同一个脚本试一遍。不推送、不发布。 2026-12-05 完成：`.github/workflows/release.yml` 在 `v*` tag 上用 `scripts/release.ts` 打 macOS（arm64、x64，带桌面壳）和 Linux（arm64、x64）四个包，收齐后核对每个包的 SHA-256 和版本，加上 `install.sh` 和 `SHA256SUMS`，建成**草稿** Release：维护者签名、公证后再发布（install.sh 和 `omg update` 只读已发布的）。tag 和引擎、CLI 的版本不一致就不打。本地试过：`release package` 打出 darwin-arm64（45 MB，自带的试用全过，含桌面壳），`collect` 后 `shasum -c` 通过，`install.sh` 从这个文件夹装进临时 HOME，`omg --version` 是 0.1.0-next。没试过的：Actions 本身（没推送）、Intel Mac 和 Linux 的包、签名。Linux 包暂不带桌面壳（要 WebKitGTK）。
- [ ] **8. 真机（交给维护者）**：自用两三周，按真机清单的 M5、M7。
- [x] **9. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改。（2026-12-05：[回顾](retros.zh-CN.md#m102026-12-05)；[评估](evaluation.zh-CN.md)和[对照](parity.zh-CN.md)按 M10 改，挡替换的仍是稳定，其次签名和第一次发布）

### M11 任务

维护者自用的这几周，我做不用等他的：让发布只差证书，让他遇到问题时一条命令交出诊断，补代用里留下的和本机能真试的插件。旧版照旧只读。

- [x] **1. Codex Image 的宽比例**：16:9、9:16、21:9 这类 Codex 不直接给的比例，用最接近的尺寸生成再居中裁成要的比例（代用第 7 条）；结果说明裁过。真 Codex Image 在临时 CODEX_HOME 里试一张 16:9。 2026-12-05 完成：多了 16:9、9:16、4:3、3:4、21:9（只加常用的，选模型的列表不会太长）；按最接近的 1:1、3:2、2:3 画，请求里写明会裁成多大、要紧的放在里面，收到后居中裁成 PNG，结果写「drawn at 3:2 (1536×1024) and cropped the middle to 16:9 (1536×864)」。画布节点用 16:9 也一样。真 Codex Image：40 秒，1536×864，主体在中间没被裁到。
- [x] **2. 签名接进发布**：`bun run package` 在有 `OMG_CODESIGN_IDENTITY` 时用它签桌面壳和 `omg`（hardened runtime），有公证凭据（`OMG_NOTARY_*`）时公证并 staple；发布流程从 secrets 取，没有就照旧 ad hoc。用假的 `codesign`、`xcrun` 测命令；写清维护者要加哪几个 secret。 2026-12-05 完成：`scripts/sign.ts`：签 `bin/omg` 和桌面壳（hardened runtime、时间戳）并校验；包里的 Node 已有 Node.js 的 Developer ID 签名就保留，没有就带 V8 要的权限签；有 App Store Connect API key 时把整个包压成 zip 交公证、等结果，不通过就带上 Apple 的日志报错，通过就给 app staple。发布流程在 macOS 上有 secrets 时建一个临时钥匙串导入证书；要加的 6 个 secret 写在 `release.yml` 开头和 README。测试用记录命令的假 `run`；真 `codesign` 试过认出 Node 的签名、身份不存在时报清楚。真签名、公证要维护者的证书（任务 5）。另外查到：install.sh 用 curl 下载，不带隔离标记，所以 ad hoc 的包经 install.sh 装也能用，签名主要为浏览器下载的 app。
- [x] **3. `omg doctor`**：查这台电脑能不能用：Agent CLI、试玩用的浏览器、引擎和 CLI 版本、有没有新版、装了的插件要的程序、局域网地址；每项一行，有问题说怎么修。`--bundle <文件>` 打一个诊断包（引擎日志、去掉密钥的设置、版本、插件列表），给维护者报问题用；先查清日志里会不会有密钥。 2026-12-05 完成：模块各自登记检查（`ModuleContext.check`），按固定顺序列出：引擎、Agent、试玩的浏览器、每个插件要的程序（没装说去哪拿；没加载的说怎么重装）、局域网地址、登录、旧版目录、更新；有问题的行下面一行写怎么修。`--bundle` 用分享用的 `writeZip` 写一个 zip（不覆盖已有的）：检查结果、引擎日志最后 1 MB、设置；查过日志：引擎只记错误信息，但子进程的输出也进日志，所以按引擎令牌原文和 Bearer、JWT、`sk-…`、`token=` 这类样子去掉，测试里放了几种确认去掉了。本机真跑：七项都对（两个 Agent、playwright 的浏览器、局域网地址）。真机清单 M7「记下来」写了出错时交这个包。
- [x] **4. Blender 插件**：`omg blender export <.blend>` 在后台跑 Blender 导出 `.glb` 到 `assets/`（应用修改器、带动画），导出后说网格、面数、动画；`script`（Python，后台跑）、`open`、`status`；一个 Three.js 模板加载它。真 Blender 在临时的配置目录里试（`--factory-startup`，`BLENDER_USER_*` 指到临时目录），先查它在 macOS 上还会写哪里。 2026-12-05 完成：`plugins/blender`（`export`、`script`、`open`、`status`，没有引擎改动）。导出不开窗口、出厂设置，Blender 的用户文件夹指到插件的 `host.data`、不写 Python 缓存；查过 Blender 5.0.1 这样跑不写这个人的 Blender 文件夹和程序包。导出后读回 `.glb` 报网格、三角形、材质、动画。模板 `blender/three`：用 `omg blender script` 同样的路做了一个小机器人（`plugins/blender/make-hero.py`，11 个零件、5 种材质、Idle 和 Walk），`.glb` 是插件真导出的（116 KB、2,032 个三角形）；三个 `GLTFLoader` 文件也放进自带的 Three.js 模板，装好的引擎靠它给插件模板。真跑：导出、试玩无错、两个动画都在、机器人正面朝镜头、走起来放 Walk。
- [ ] **5. 真机（交给维护者）**：加 secrets 后打一次 tag、签名公证、发布；在另一台电脑上 `install.sh` 和 `omg update`。
- [x] **6. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：[回顾](retros.zh-CN.md#m112026-12-05)；评估、对照按 M11 改。维护者还没有自用记录，M12 先排不用等他的、日常会碰到的；有了记录再插到前面）

### M12 任务

还在等维护者自用。这一轮补对照表里「否」的几项中日常会碰到的；维护者的记录一来就排到最前。旧版照旧只读。

- [x] **1. 网页里看这台电脑**：设置页加「这台电脑」：`omg doctor` 的检查一行一项，有问题的带修法（命令可复制）和「再查一次」，「诊断包」按钮下载去掉令牌的 zip；首页在有 ✗ 时顶上一条提示，点过去。只用桌面壳的人不开终端也知道缺什么（对照表「首次运行引导」）。先画草图，亮暗、手机看。（2026-12-05：设置页「这台电脑」一组，每项带修法和可复制的命令，「再查一次」「诊断」；`GET /v1/doctor-bundle` 下载诊断包；项目页有 ✗ 时顶上一条提示，点去设置。cli 测试覆盖诊断包和没令牌 401；亮暗、手机看过）
- [x] **2. 3D 模型在网页里看**：项目的素材和文件里点 `.glb`/`.gltf` 能转着看、放动画（three.js，网页自己带）；画布的 3D 节点也一样（对照表「画布」里的 3D 播放）。用 Blender 模板的机器人测，亮暗、手机看。（2026-12-05：`ModelView`（three.js，单独一块，有模型才加载）：拖动转、滚轮缩放，有动画的带播放和选片段；素材和文件里点 .glb/.gltf 开大图，.gltf 的贴图和 bin 从项目里取；画布 3D 节点选中后才能转，没选中时拖的是节点。截图脚本加了机器人模型和画布节点，点击改成精确匹配。亮暗、手机看过）
- [x] **3. 从 ZIP 或文件夹开始项目**：`omg new <文件夹> --from <zip 或文件夹>`，新建对话框里可以拖进来：解压用 `unzip` 的限制，跳过 `node_modules`、`.git`，ZIP 只有一个顶层文件夹时取它里面（对照表「项目导出导入」）；导出用分享的打包，`omg export <zip>`。（2026-12-05：`omg new <文件夹> --from <zip|文件夹>`、`omg export [zip]`（project/archive.ts）：两头都不带 node_modules、.git、.env、有构建脚本时的 dist/build/out、Next 的运行状态（jobs、playtest、share.json、checkpoints）；画布、对话、生成的素材跟着走；顶层只有一个文件夹时取它里面，也认旧版第一版格式（workspace/）；没 ohmygame.json 的补上。网页：新建对话框加「ZIP 或文件夹」，拖进来或选；文件夹在页面里打成不压缩的 ZIP（zip.ts，走的时候就跳过 node_modules），经新加的 `PUT /v1/uploads` 交给引擎，用完即删、一天没用的启动时清。cli 测试和 web 测试覆盖；真浏览器里选 ZIP、选文件夹各建了一个项目）
- [x] **4. 对话的用量**：每轮记下 Agent 报的 token（Claude Code 的 `usage`、Codex 的 token 计数），时间线每轮末尾一行小字，对话顶上总数；`omg chat show` 也写出来。没报的不猜（对照表「对话的细节」）。（2026-12-05：新的对话条目 `usage`（`ChatUsage`：新读、缓存读、缓存写、输出，Claude Code 另有按 API 价算的费用）：Claude Code 取 result 的 usage；Codex 取 `thread/tokenUsage/updated` 的总数在这一轮里涨了多少，恢复的会话没先报总数时从这一轮第一次请求算起。时间线每轮末尾一行小字，面板栏里是整个对话的总数（手机上不显示，每轮那行还在）；`omg chat show` 每轮一行、末尾一行总数。真跑 Claude Code 和 Codex 各一轮看过数字，临时目录和 ~/.claude/projects 里的临时项目已删）
- [ ] **5. 真机（交给维护者）**：M11 任务 5 之外：设置页「这台电脑」、3D 预览在手机上。2026-12-05 交给维护者：[真机清单](real-device.zh-CN.md#m7自己用-next-做一个游戏) M7 第 8–10 步。维护者做完再勾；不挡后面的任务。
- [x] **6. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：[回顾](retros.zh-CN.md#m122026-12-05)；评估、对照按 M12 改。维护者还没有自用记录，M13 接着补对照表里日常会碰到的：插件页只能填来源装，最挡人）

### M13 任务

还在等维护者自用；记录一来就排到最前。这一轮补只用桌面壳的人会卡住的地方。旧版照旧只读。

- [x] **1. 插件页能发现自带的插件**：打包时带上 `plugins/`（fal、OpenAI、ElevenLabs、pixel-sprites、Godot、Aseprite、Tiled、Blender）；插件页加「发现」：列出没装的，说做什么、要什么程序或密钥，点了先看预览再装；`omg plugin add <名字>` 认自带的名字，`omg plugin list --all` 列出可装的。旧版的发现页只看样子，不照搬它的分栏。亮暗、手机看。（2026-12-05：没做单独的「发现」页，放进「添加插件」：上面是没装的自带插件，带「要密钥」「要 tiled」，点了看预览再装，下面是填文件夹或 GitHub 的框。安装包带 `plugins/`；自带的名字优先于同名文件夹（`./名字` 是文件夹）。cli 测试覆盖）
- [x] **2. 网页里导出项目**：项目页菜单「导出 ZIP」，`GET /v1/project-export?root=` 下载（同 `omg export` 的规则，只对认得的项目）；项目列表的卡片菜单也有。cli 或 web 测试覆盖。（2026-12-05：先在临时文件夹打好再发，发完删；卡片加「…」和右键菜单，项目页点名字出同一个菜单：导出 ZIP、复制文件夹路径。cli 测试比对和 `omg export` 一样、不留临时文件、不认得的 404、没登录 401）
- [x] **3. 网络代理**：`omg config set network.proxy <http(s)://…>`，设置页一行；引擎往外的请求（生成插件、云端、更新、示例下载）走它，起 Agent 和插件程序时带上 `HTTPS_PROXY`/`HTTP_PROXY`（`NO_PROXY` 留本机地址）。用本机的假代理测，确认请求真的经过它。（2026-12-05：`netFetch`（network.ts）：Node 上 undici 的 `ProxyAgent`，开发时的 Bun 用 fetch 的 `proxy`；设置一变就写进引擎进程的环境，之后起的程序都继承。密码在输出、设置页、诊断包里都藏掉。假代理在 Node、Bun 和打好的包上都确认了 http 转发、https 走 CONNECT、带上了认证。undici 的入口会把本机路径打进包里，只取它的几个文件）
- [x] **4. 外观**：设置页「外观」：跟随系统、亮、暗，记在这个浏览器里，桌面壳也跟着；切换不闪。亮暗、手机看。（2026-12-05：存在 localStorage，index.html 第一段脚本先读；切换那一帧关掉过渡。桌面壳给页面标上 `data-shell`，页面用一次取消掉的导航告诉它，壳 `set_theme`；`check:desktop` 查到了。web 测试看第一段脚本起 `data-appearance` 只出现选的那个）
- [ ] **5. 真机（交给维护者）**：M12 任务 5 之外：在要代理的网络里装插件、生成一次。2026-12-05 交给维护者：[真机清单](real-device.zh-CN.md#m7自己用-next-做一个游戏) M7 第 11、12 步。维护者做完再勾；不挡后面的任务。
- [x] **6. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：[回顾](retros.zh-CN.md#m132026-12-05)；评估、对照按 M13 改。还没有自用记录，M14 补项目和对话里天天碰到的：项目改名、复制、移出列表，封面，对话每轮改动的逐行差异，再一个模型商）

### M14 任务

还在等维护者自用；记录一来就排到最前。这一轮补管项目、看改动时天天碰到的。旧版照旧只读。

- [x] **1. 项目菜单补全**：卡片和项目页的菜单加「改名」（改文件夹名，引擎同步记录；对话、画布跟着；预览在跑的先停）、「复制」（`omg new <新文件夹> --from <项目>`，同导出的规则）、「移出列表」（只从列表去掉，文件不动；`omg projects forget <文件夹>`）。改名有 `omg project rename <新名字>`。cli 测试覆盖，亮暗、手机看。（2026-12-05：`omg project rename`、`omg project forget [文件夹]`（和 `project files` 一组，不用 `projects forget`：`projects` 本身是命令）。改名、移出列表前引擎先问各模块放手（新的 `onRelease`）：预览停掉，对话里空闲的 Agent 关掉；有 Agent 正在干活就不改。复制用 `omg new --from`，叫「<名字> copy」。菜单：改名、复制、导出 ZIP、复制路径、移出列表；文件夹没了的项目只剩「移出列表」。cli、对话测试和网页流程（卡片菜单改名、复制、移出）覆盖；亮暗、手机看过）
- [x] **2. 项目封面**：卡片封面现在是最近一次试玩的截图；可以换成项目里的一张图：素材里图片的菜单「设为封面」，存进 `ohmygame.json` 的 `cover`（路径），`omg project cover <图片 | --auto>`。分享时也用它当游戏封面。（2026-12-05：`omg project cover [图片] [--auto]`，不带参数说现在用的是哪张；只认项目里的 png/jpg/webp/gif，写回 `ohmygame.json` 时其他字段原样留着，读不懂的文件不覆盖；选的图被删了就回到试玩截图。素材里图片右键「设为封面」，当前封面带「封面」标记，菜单换成「改用最近试玩的画面」。分享那半没做：云端发布接口还没有封面字段，等云端加了再接。cli 测试覆盖；亮暗、手机看过）
- [x] **3. 对话改动的逐行差异**：每轮的「改了哪些文件」点开一个文件看前后的逐行差异（检查点里本来就有前后两份内容）；`omg chat diff [轮] [文件]` 出统一格式的差异。二进制和大文件只说变了多少。亮暗、手机看。（2026-12-05：比较搬旧版的 `line-diff.ts` 到引擎（`packages/engine/src/line-diff.ts`），`checkpointDiff` 从检查点读前后内容；`omg chat diff [条目] [文件]`，不给条目用对话里最近一次改动，输出 `diff -u` 格式；二进制、超过 1 MB 只说大小，一个文件超过 2,000 行只给前面的。网页照旧版：文件行点开在下面展开差异，行上换成 +N −M，打开时不被输入框挡住。cli 测试（文本、指定文件、二进制）和网页流程一步覆盖；亮暗、手机看过）
- [x] **4. Gemini 出图插件**：`plugins/gemini`：Google AI Studio 的 key，`omg gemini image`（Gemini 的图片模型，带参考图），按 fal、OpenAI 插件的样子接进 `omg gen image` 和设置页的模型商；没 key 时只测到「要密钥」。先查官方 API 的当前文档。（2026-12-05：查了官方文档（aistudio.google.com/docs/image-generation 及其 generateContent 版）：新页面主推 Interactions API，但 generateContent 照旧写着、没说要停，旧版也一直这么调，所以走 `v1beta/models/<模型>:generateContent`，`x-goog-api-key`。模型：gemini-nano-banana-2.1（默认，官方推荐）、3.1-flash-image、3.1-flash-lite-image、3-pro-image、2.5-flash-image；比例 14 种（1:4、4:1、1:8、8:1 只给 2.1 和 3.1 Flash），尺寸 1K/2K/4K（2.5 不带尺寸，512 的写法文档没说清，先不放）；参考图最多 14 张。回答里跳过 `thought` 草稿图，取最后一张。`provides: image`，所以 `omg gen image`、设置页、添加插件列表自动有它。测试：插件安装要密钥、请求形状、拒绝的比例、安全拦截、坏 key；真 key 出图在任务 5 交给维护者）
- [ ] **5. 真机（交给维护者）**：M13 任务 5 之外：用自己的 key 在 Gemini 出一张图。
- [x] **6. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：[回顾](retros.zh-CN.md#m142026-12-05)；评估、对照按 M14 改。还没有自用记录，M15 补用久了和刚来时会碰到的：自带插件的更新、账号和分享过的游戏、画布批量运行、第一次打开的引导）

### M15 任务

还在等维护者自用；记录一来就排到最前。这一轮补用了一阵子和第一次来时会碰到的。旧版照旧只读。

- [x] **1. 自带插件的更新**：Next 更新后，自带插件的版本比装着的新时，插件页那一行出「更新」；`omg plugin update [名字]`（自带的和 GitHub 来的；文件夹来的重新 `add`）。更新前先看预览：新版的网络、密钥、程序有变就列出来；密钥和设置留着。cli 测试覆盖，亮暗、手机看。（2026-12-05：`omg plugin update [名字]`：不带名字只看自带的（不联网），带名字时 GitHub 来的取最新 release；文件夹来的说怎么重装。预览列出新增、去掉的主机、新密钥、新程序；条目的预览现在可以返回「没什么要确认的」，于是已是最新时直接说、不要 `--yes`（对话里也不问）。`plugin_list` 带 `update`；插件页列表那行标「有更新」，插件页头上「更新到 x」，先弹出要变的再更新。顺手修了插件页头在手机上把名字挤成一列（旧版的三栏网格少了图标那栏）。插件测试（自带、GitHub、文件夹、没装）和 cli 测试覆盖；亮暗、手机看过）
- [x] **2. 账号和分享过的游戏**：设置页「账号」一节：登录的是谁、退出；分享过的游戏（标题、链接、公开没有、哪个项目），能复制链接、取消分享。只用假云端测；旧版的账号页只看样子。亮暗、手机看。（2026-12-05：云端本来就有 `GET /v1/me/games`（旧版账号页用的），`omg shares` 列出这个账号分享过的全部游戏，按各项目的 `share.json` 认出是哪个项目；`omg unshare --game <id>` 从哪里都能下（别的电脑分享的也行），是本机项目的顺手清掉它的 `share.json`。设置页「账号」（谁、退出或登录）和「分享过的游戏」（标题点开、仅链接或已上架、来自哪个项目、多久前、复制链接、「取消发布」，用旧版的字）。顺带发现云端约定封面放在上传包的 `__ohmygame/cover.webp`，M14 任务 2 没做的「分享时用封面」可以照这个做。分享、cli 测试和网页流程一步覆盖；亮暗、手机看过）
- [x] **3. 画布批量运行**：选几个节点「运行所选」，按连线先后跑，前面的出了结果再跑后面的；花钱的先问一次总共几次。命令行能一次跑多个节点。测试覆盖，亮暗看。 2026-12-05 完成：`canvas gen` 按所选节点之间读的关系排先后（同时最多 3 个，前面失败的跳过，互相读的不跑），最多 24 个；它的花费合起来说「N runs on …」，对话里只问一次（顺手修了按节点算花费时没去掉模型不收的设置、总算不出来的问题）；`omg` 最后一个列表位置参数收下剩下的值，`omg canvas gen a b c` 能跑。网页选几个节点或一个分组时出「Run N」，问一次再跑。generate.test、cli.test、args 单测、web-flows 一步（30 步全过），亮暗截图看过。
- [x] **4. 第一次打开的引导**：没有项目时项目页给三步：装一个 Agent（装了就跳过）、新建或打开一个示例、对它说第一句话；做完自己不再出现。不加单独的引导页，放在现有的空状态里。网页流程覆盖，亮暗、手机看。 2026-12-05 完成：项目页空状态换成「做第一个游戏」三步：Agent 用 `omg doctor` 的 Agents 判断（装了打勾，没装列出安装命令，回到页面再查），「打开示例」打开「新建项目」并选好第一个示例（引擎没有示例时退回模板），第三步指向项目对话（它的空状态本来就说「要做什么」）。有项目后自然不再出现；空状态下顶上的「缺东西」提示不再重复 Agents。网页流程加一步（31 步全过），有无 Agent 的亮暗、手机截图看过，手机上长命令不再撑出屏幕。
- [ ] **5. 真机（交给维护者）**：M14 的改名、复制、封面、逐行差异在自己的真项目上用一遍；任务 4 的引导在一台新电脑上走一遍。
- [x] **6. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：[回顾](retros.zh-CN.md#m152026-12-05)；评估、对照按 M15 改。还没有自用记录，M16 补对照表里剩下的日常几项：分享带封面、画布文字和文档、设置里的 Agent、素材筛选）

### M16 任务

还在等维护者自用；记录一来就排到最前。旧版照旧只读。

- [x] **1. 分享带封面**：分享和发布时把项目封面（`ohmygame.json` 的 `cover`，没有就用最近的试玩截图）按云端约定放进上传包的 `__ohmygame/cover.webp`。先从云端仓库（只读）弄清它收什么格式、多大；要转 webp 就在引擎里转，不加大依赖。只用假云端测；分享对话框里看得到要用的封面。（2026-12-05：云端按扩展名把它当 image/webp 发，旧版的封面本来就是 WebP，所以要真的 WebP。引擎用试玩那个无头浏览器把 PNG、JPEG、GIF 重画成 WebP（宽不过 1280，不过 5 MB，按质量往下试），已是 WebP 的原样带上，不加依赖；没有浏览器或读不了就不带封面，照样分享。预览多一行「Cover: …」或说怎么设，网页分享框里显示封面。分享测试（PNG 转出 1280 宽的 WebP、WebP 原样）和网页流程（预览里有图、上传包里有封面）覆盖；亮暗看过）
- [x] **2. 画布上改文字、看文档**：文字节点双击直接改（走 `canvas edit`，能撤销）；文档节点点开看它的 Markdown（只看）。照旧版画布的样子；亮暗看，网页流程覆盖。（2026-12-05：照旧版，不是双击：选中的文字节点就是可写的文本框，离开时存一次，撤销拿回；画布重读时（撤销、Agent 改了）跟着变，正在写时不打断。`canvas_board` 多了 `documents`（文档节点用到的标题和 Markdown，读不到文件就只有标题），文档节点显示 Markdown，选中后能滚动。画布测试、网页流程两步（33 步全过）覆盖，亮暗看过。顺手修了撤销后文字框还显示旧字）
- [x] **3. 设置里的 Agent**：设置页「Agent」一节：Claude Code、Codex 各自装没装、版本、新对话默认用哪个（存进引擎设置，对话面板的新对话跟着）。照旧版设置页的 Agent 一节，去掉 Next 用不上的。cli 测试覆盖，亮暗、手机看。（2026-12-05：新设置 `chat.agent`，装着就用它，没装或没设就用第一个装了的；`omg agents` 列出各自装没装、版本（问程序自己的 `--version`，5 秒为限）、没装的安装命令和哪个是新对话用的；`chats` 的 agents 也带 `default`，对话面板新对话跟着。设置页「Agent」一节：已装的写版本，「设为默认」或「默认」，没装的给可复制的安装命令；回到页面再查一次。对话测试（两个假 Agent 的版本、换默认、没装时退回）、cli 测试（doctor 那组里 `omg agents`）、网页流程一步（34 步全过）覆盖；亮暗、手机看过）
- [x] **4. 素材面板筛选和搜索**：按种类（图片、音频、视频、3D、其他）筛、按名字搜，在 Finder 里显示（本机时）。照旧版素材面板的工具栏；亮暗、手机看。——做了：工具栏照旧版（种类胶囊带数量、只列有的种类、只有一种时不显示；右边搜索框按路径筛；没有符合的显示空状态），手机上搜索框占满一行；新条目 `project_reveal`（`omg project reveal <file>`，macOS `open -R`、Windows `explorer /select`、其他 `xdg-open` 所在文件夹，项目外的路径拒绝），素材右键菜单里"在访达中显示"只在本机出现。素材本来就只有四种，没有"其他"。cli.test 用假 open 验证，web-flows 加一步（35 步通过）。
- [ ] **5. 真机（交给维护者）**：真分享一次看社区和链接预览里的封面；M15 的插件更新在真的新版本上、引导在新电脑上走一遍。
- [x] **6. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：回顾、评估、功能对照都改了；还没有自用记录，M17 补对照里剩下的日常小缺口）

### M17 任务

还在等维护者自用；记录一来就排到最前。这一轮补功能对照里剩下、天天会碰到的小缺口。旧版照旧只读。

- [x] **1. 对话排队发**：Agent 还在跑时写的消息排在输入框上面，这一轮完了自动发；能改、能删、能「现在就发」（先停当前这轮）。先看旧版 `/later` 和排队怎么做的，留下用得上的；`omg chat send` 在跑时也排队。对话测试、网页流程覆盖，亮暗、手机看。（2026-12-05：旧版的排队是输入框上面一行行的消息，悬停出「编辑、引导、删除」；`/later` 定时是它自己的 Pi Agent 才有的，这里不做。排队放在引擎里，网页、手机、`omg chat send` 共用一个队列：Agent 忙时发的消息排成 q1、q2…，这一轮（连同记下改动）完了按顺序发；`omg chat unqueue <id>` 拿掉（那次 send 结束、不发），`omg chat send-now <id>` 移到最前并停下当前这轮；取消排着的那次 send 也会拿掉它。`chat_show`/`chats` 带 `queued`，事件 `chat.queue`。网页照旧版：输入框上面的行，编辑（放回输入框，带图片的不能编辑）、「现在发」、删除；忙时输入框有字就是发送键、没字是停止键；手机上动作一直显示。对话测试、cli 测试、网页流程一步（36 步通过）覆盖；亮暗、手机看过）
- [x] **2. 画布导入文件**：把图片、音频、视频、模型拖到画布上（或「添加」里选文件）就成一个对应的节点，文件放进 `.ohmygame/media/`，照旧版画布的做法；走 `canvas edit`，能撤销。画布测试、网页流程覆盖，亮暗看。（2026-12-05：旧版拖进来的媒体成素材节点、Markdown 成文档、CSV 成表格、文件夹和别的成文件节点；Next 没有表格和文件节点，只做媒体和文档。新条目 `canvas_import`（`omg canvas import <文件…> [--x --y]`）：媒体复制进 `.ohmygame/media/imported/`（重名加 -2，项目里已有的原地用，网页上传的移进来），成图片、视频、音频、3D 节点（带 assetId，以后能接着跑出新版本）；.md、.txt 成文档节点；每个放在 --x/--y 附近最近的空地，三个一行；一个不行就都不进。`PUT /v1/uploads?name=` 保留扩展名。网页照旧版：拖进画布出「拖放文件」框、放在松手处，「添加」里多了「上传」，导入时右上角「正在导入文件」，新节点选中、看不到时移过去，撤销拿掉节点（文件留着）。画布测试、cli 测试、网页流程一步（37 步）覆盖；亮暗看过）
- [x] **3. 试玩录屏**：`omg play --record` 把这次试玩录成视频（无头浏览器自己录，不加依赖），试玩面板里能放。先看旧版录屏的入口和格式。cli 测试覆盖，亮暗看。（2026-12-05：旧版是桌面壳里藏起来的窗口用屏幕捕获 + mediabunny 录游戏窗口；Next 录的是试玩本身。`omg play --record`：Chromium 的 screencast 把游戏页按帧发出，同一个浏览器里另一张空白页画到 canvas 上由 MediaRecorder 编成 WebM，不加依赖；HTML 也在里面，没有声音（试玩本来静音），最多 1 分钟、50 MB。MediaRecorder 的 WebM 不写时长，播放器不能拖，所以补写 Segment Info 的 Duration。存成试玩文件夹里的 `recording.webm`，`play` 和 `playtest_list` 带 `video`。试玩面板头上多「录屏」，录好的视频在截图上面。预览测试（EBML 头、带时长、列表里有）、网页流程一步（38 步）覆盖；在浏览器里实际放过、拖到 60% 看过画面；亮暗看过）
- [x] **4. 项目图标**：照旧版，项目能有一个图标（`ohmygame.json` 里，素材右键「设为图标」），项目栏、项目卡片、分享上传里用它；没设就照现在的。cli 测试覆盖，亮暗、手机看。（2026-12-05：旧版的图标是上传的 logo 或 24 个图标里选一个加底色，侧边栏先用它、再用封面。Next 只做图片图标：`ohmygame.json` 的 `icon`（`omg project icon <图片> | --clear`，和封面共用写回的代码），项目列表带 `icon`，侧边栏和项目栏先用图标、再用封面、再用按名字挑的符号；卡片照旧用封面。素材右键「设为图标」「移除图标」，格子角上标「图标」。云端发布还没有图标字段，分享照旧只带封面。cli 测试、网页流程一步（39 步）覆盖；亮暗、手机看过）
- [ ] **5. 真机（交给维护者）**：M16 第 5 项还没走的，加上在真 Finder 里点一次「在访达中显示」。
- [x] **6. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：回顾、评估、功能对照改了；还没有自用记录，M18 补画布剩下的两种节点和首页社区）

### M18 任务

还在等维护者自用；记录一来就排到最前。这一轮补画布剩下的文档编辑和表格，再补首页的社区游戏。旧版照旧只读。

- [x] **1. 画布文档就地编辑**：文档节点选中后能改 Markdown（写回 `canvas/documents/<id>.md`，旧版也读这个文件），能改标题；离开时存一次，能撤销；Agent 改了文件时跟着变、正在写时不打断。照旧版文档节点；画布测试、网页流程覆盖，亮暗看。
  - 完成：`canvas edit` 加 `document` 编辑（节点 id，改标题和/或 Markdown，写 `canvas/documents/<id>.md` 和索引标题，节点标题跟着改）；网页文档节点选中后标签可改名、底部铅笔/眼睛切换写和看，空文档直接写，离开时存、撤销走反向编辑，Agent 改文件时正在写的不被打断；太长被截断的文档只读（`truncated`）。canvas.test、cli.test、网页流程第 23 步覆盖，亮暗看过。
- [x] **2. 画布表格节点**：照旧版的表格文件格式（先读旧版的 `canvas-table` 代码）显示表格，单元格能改、能加删行列；`omg canvas import` 收 .csv、.tsv 成表格；`canvas read` 给 Agent 看表格内容。画布测试、网页流程覆盖，亮暗看。
  - 完成：表格照旧版存 `canvas/tables/<id>.json`（列有 id、标题、类型，行按列 id 存格子），索引 `tables` 记标题；`canvas edit` 的 `add` 收 `columns`/`rows`，新的 `table` 编辑改标题、列、行（列给 id 就保留它和它的格子，数字和真假按列转换，错了整批不改）；`omg canvas import` 收 .csv/.tsv（第一行当列名，引号、换行照旧版解析）；`canvas read` 列表给表格大小，`--nodes` 给内容（制表符分隔，最多 50 行）；`canvas_board` 带 `tables`，坏文件说在 issues。网页表格节点选中后点格子写，Enter 往下、Tab 往右、Esc 放弃，底部加行加列、删当前格的行列，每次一步撤销；Add 菜单加「表格」，上传收 CSV。旧版要点开大编辑器改，这里就地改。网页最多画 200 行。canvas.test、cli.test、网页流程覆盖，亮暗看过。
- [x] **3. 首页的社区游戏**：项目页上面（或侧边栏一项，照旧版）列出社区里公开的游戏：封面、名字、作者，点开在新标签玩；读云端的公开接口（先只读地看云端仓库的接口），只用假云端测。亮暗、手机看。
  - 完成：照旧版做成侧边栏「社区」一项（旧版首页的社区热门已经拿掉了，社区是单独一页），排在「项目」后面。引擎加 `omg community [--limit n]`（读云端公开的 `GET /v1/community/games?metrics=true`，不用登录，登录了带上），给标题、作者、链接、封面、浏览和点赞。网页 `/community` 用旧版的卡片（`community.css` 加进复制样式的来源）：封面、名字、作者、浏览和点赞，整张卡点开游戏页、新标签；加载时是卡片骨架，出错能重试，空的时候说一句。点赞、评论、作者页没做，留在网站上。假云端加了社区接口和封面；分享测试、cli 测试和网页流程一步覆盖；亮暗、手机看过。
- [ ] **4. 真机（交给维护者）**：M16、M17 第 5 项还没走的，加上在真的社区里看首页的游戏。
- [x] **5. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：回顾、评估改了；还没有自用记录，M19 补画布最后两样（改大小、文件节点）和试玩的调参面板）

### M19 任务

还在等维护者自用；记录一来就排到最前。这一轮补画布最后的缺口和旧版的调参面板。旧版照旧只读。

- [x] **1. 画布节点改大小**：文字、文档、表格、分组选中后能拖边角改大小（照旧版的 resizer 和最小尺寸），放开时写回 `width`/`height`，能撤销；手机上不出现。画布测试、网页流程覆盖，亮暗看。
  - 完成：照旧版用 React Flow 的 NodeResizer（最小 240×160，文字节点高最小 100，最大 4096），文字、文档、表格、分组选中后拖边角改，放开时发一次 `update`（大小和左上角位置），撤销发回原来的（原来没有大小就去掉，回到默认）；手机上不出现。引擎检查大小在 100–4096（旧版的约束）。画布测试、网页流程一步（43 步）覆盖，亮暗看过。
- [x] **2. 画布文件节点**：照旧版，拖进来的别的文件（不是媒体、文档、表格的）和文件夹成文件节点（`data.path`，复制进项目，项目里的原地用）；节点显示文件名、类型和大小，能在访达中显示；`omg canvas import` 收它们，`canvas read` 写出路径。画布测试、cli 测试、网页流程覆盖，亮暗看。
  - 完成：照旧版，不是媒体、文档、表格的文件和文件夹成文件节点（`data.path`，文件夹带 `directory: true`），复制进 `.ohmygame/media/files/`（重名加 -2；文件夹不带 node_modules、.git；最多 1000 个文件、200 MB），项目里的原地用。`omg canvas import` 收任意文件和文件夹；网页拖进的文件夹打成 ZIP 上传、名字以 / 结尾，引擎解开（旧版会问「整个文件夹还是一个个文件」，这里不问，都成一个文件夹节点）；上传不再限文件类型。`canvas_board` 带 `files`（文件大小、文件夹里有几项、不在了），`canvas read` 写出 file/folder 和路径。网页文件节点照旧版：标签是名字和扩展名（或「文件夹」），中间图标、路径、大小，本机给「在访达中显示」。画布测试、cli 测试、网页流程一步（44 步）覆盖；文件夹拖放只在引擎测（合成的拖放没有目录项）；亮暗看过。
- [x] **3. 试玩调参面板**：先读旧版 `game-tuning-panel.tsx` 和它的约定（`tuning.json`、`window.__OHMYGAME_TUNING__`），照它做：游戏标签里打开「调参」，滑块和开关改正在跑的游戏，「保存」写回文件、能撤销；没有调参文件时一键让 Agent 加。`omg tune`（列出、设值、保存）给 Agent 和终端。预览测试、cli 测试、网页流程覆盖，亮暗、手机看。
  - 完成：照旧版的约定（`public/tuning.json` 或 `tuning.json`，`schemaVersion: 1`，数字带范围是滑块、true/false 是开关；游戏用 fetch 读、定义 `window.__OHMYGAME_TUNING__.set`）。预览给游戏的页面加一个小脚本（`/__ohmygame/tuning.js`），游戏定义了 set 之后连上 `/__ohmygame/tuning` 收值；插件构建的游戏（Godot）不加、也没有调参按钮。改动的值是引擎里的草稿（每个页面、每个前端看到的一样），保存才写文件（经 `.ohmygame/` 里的临时文件换上，不让游戏因临时文件重载），能撤销上一次保存（文件之后被别人改了就不撤）；试玩（`omg play`）用保存的值。`omg tune`：列出、`id=value` 改（on/off、`saved` 回到保存的）、`--save`、`--undo`、`--revert`，没有文件时说明约定给 Agent。网页游戏标签工具栏开「调手感」，照旧版面板（滑块、开关、单项还原、保存/撤销、还原、让 Agent 设置/接上/修复/再加几个，发到对话）；游戏重载时短暂断开不报，离开 2 秒才说没连上；手机上放在游戏下面。预览测试（真浏览器里改值、试玩用保存的、保存、撤销）、cli 测试、网页流程一步（45 步）覆盖，亮暗、手机看过。
- [ ] **4. 真机（交给维护者）**：M16–M18 第 4、5 项还没走的，加上在真游戏里调一次参。
- [x] **5. 回顾**：写进 `docs/retros.zh-CN.md`，评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：回顾、评估改了；还没有自用记录。复看时把「保存调参会重启游戏」改掉了。M20 补对照表里唯一还挡替换的功能项：模型商）

### M20 任务

还在等维护者自用；记录一来就排到最前。对照表里「生成」一行还挡替换：模型商还少。这一轮照旧版（只读）补它有、Next 没有的几家，一家一个插件，照 [插件](plugins.zh-CN.md) 的扩展模型和 fal、OpenAI 插件的写法；测试只用假服务，不花真钱。

- [x] **1. 3D：Meshy、Tripo**：先读旧版的 `meshy-provider.ts`、`tripo-provider.ts`（文生 3D、图生 3D、轮询任务、下载 GLB），各做一个插件；`omg gen 3d` 和画布 3D 节点能选它们，结果在 3D 查看器里能看。插件测试（假服务：提交、轮询、失败、取消）、cli 测试覆盖；网页插件页看一眼。
  - 完成：`plugins/meshy`、`plugins/tripo`，各一个 `3d` 条目（`omg meshy 3d`、`omg tripo 3d`，`provides: 3d`，所以 `omg gen 3d --model meshy/…`、`omg models 3d`、画布 3D 节点和「添加插件」自动有它们）。照旧版：Meshy 文字是先做形状（v2 text-to-3d preview）再上色（refine），图片 1–4 张走 v1 multi-image-to-3d，T2.5（低面数）一张走 image-to-3d；Tripo 先上传图片拿 file token，一张 image-to-model、多张按前左后右 multiview-to-model、文字 text-to-model。模型和面数范围照旧版的预设；轮询时连不上三次才放弃（旧版的做法，付了钱的任务不因一次掉线丢掉）。只做生成，旧版的绑骨动画、重贴图、减面没做。插件测试（假的 host：请求形状、轮询、掉线重试、失败、坏 key、面数和图片数的限制）、cli 测试（按名字装、`omg models 3d`、没 key 时要密钥）；网页「添加插件」里看过。真下载的主机名（`assets.meshy.ai`、`*.tripo3d.com`）照旧版和文档写的，真机时确认。
- [x] **2. MiniMax**：读旧版 `minimax-provider.ts`、`minimax-models.ts`，做一个插件：视频（海螺）、语音、音乐，图片有就带上；国内和国际两个地址照旧版。插件测试、cli 测试覆盖。
  - 完成：`plugins/minimax`，一个 `video` 条目（`omg minimax video`，`provides: video`）。读了旧版才知道它的 MiniMax 只有视频（海螺 H3、H3 Max），没有语音、音乐、图片，所以只照它做视频；声音照旧由 ElevenLabs、fal 出。照旧版：`/v2/video_generation` 发提示词和图片（data URI）的 content，第一、二张是首尾帧（画幅只能 adaptive），`imagesAs: reference` 时最多 9 张参考图、画幅随意；时长、清晰度按模型限制（H3 4–15 秒、768p/2K，Max 5–15 秒、480p/768p）；轮询到 succeeded 再下 MP4。国际（api.minimax.io）和国内（api.minimax.cn）是两个账号两个密钥（`apiKey`、`chinaKey`），所以每个模型出两次，`-cn` 结尾走国内。插件测试（请求形状、国内地址、参考图、失败、各项限制、坏 key）、cli 测试（`omg models video`、`--options` 传 `imagesAs`、要密钥）。视频下载的主机名文档没写明，网络列表放了 MiniMax 的几个域名，真机时确认。
- [x] **3. 火山引擎**：读旧版 `seedream-provider.ts`、`seedance-provider.ts`（火山方舟），做一个插件：Seedream 出图、Seedance 视频，一个密钥。插件测试、cli 测试覆盖。
  - 完成：`plugins/volcengine`，两个条目：`omg volcengine image`（Seedream 5.0 Pro、Flash、5.0；`provides: image`）和 `omg volcengine video`（Seedance 2.5、2.0；`provides: video`）。照旧版：Seedream 一次请求、回 b64 图（或链接再下），尺寸按模型和比例查表（Pro/Flash 1K、2K，5.0 是 2K、4K 并关掉组图），参考图 10 或 14 张；Seedance 是任务：content 里提示词和首尾帧或参考图，带声音、不加水印，2.5 用首尾帧时画幅只能 adaptive、4–30 秒、最多 30 张参考图，2.0 能 4K、4–15 秒、9 张。旧版的 Seedance 还接了 BytePlus ModelArk（国际版，Dreamina 模型），一起做了，用第二个密钥 `byteplusKey`。插件测试（请求形状、尺寸表、BytePlus 地址、各项限制、失败、过期、坏 key）、cli 测试（`omg models image/video`、要密钥）。视频下载在 TOS（`*.volces.com`、`*.bytepluses.com`），真机时确认。
- [ ] **4. 真机（交给维护者）**：每个新插件用真密钥各跑一次最便宜的生成；加上 M19 第 4 项。
- [x] **5. 回顾**：写进 `docs/retros.zh-CN.md`，对照表和评估跟着改；按维护者自用的记录排下一个里程碑。（2026-12-05：回顾写了，对照表、评估随各项改过；还没有自用记录。`git grep` 旧版：媒体模型商里还没有 OpenRouter 出图、Hyper3D、火山引擎语音和音效，M21 补齐）

### M21 任务

还在等维护者自用；记录一来就排到最前。把旧版剩下的媒体模型商补齐，照 M20 的做法：先读旧版的代码（只读）定范围，一家一个插件（同一家的放进已有插件），测试只用假服务。

- [x] **1. OpenRouter 出图**：读旧版 `openrouter-media.ts`，做 `plugins/openrouter`：用 OpenRouter 的出图模型（旧版怎么列模型、怎么发参考图就怎么做），`provides: image`。插件测试、cli 测试覆盖。
  - 完成：`plugins/openrouter`，三个条目。读旧版才知道它的 OpenRouter 不只出图，也出视频，所以一起做了：`omg openrouter image`（`/images` 一次请求，参考图 `input_references`）、`omg openrouter video`（`/videos` 起任务，先查 `/videos/models` 里这个模型收的秒数、清晰度、画幅和图片当首尾帧还是参考，照旧版读法；轮询连不上或 5xx 时重试三次；视频总从 OpenRouter 的 `/content` 下，不去它给的别的地址，所以插件只用 `openrouter.ai`）、`omg openrouter models [--kind video]`（列出 OpenRouter 现在有的模型）。OpenRouter 的模型常变，`--model` 只放旧版优先的几个（GPT Image 2.5 Flare、Gemini 3.1 Flash Image、Seedream 5.0 Lite；Seedance 2.0 Mini、2.5、Veo 3.1），别的用 `other`（`--options '{"other":"…"}'`）。请求带旧版的 OhMyGame 署名头。插件测试、cli 测试覆盖。
- [x] **2. Hyper3D Rodin**：读旧版 `hyper3d-provider.ts` 和它的模型列表，做 `plugins/hyper3d`：文字或图片出 GLB，`provides: 3d`。插件测试、cli 测试覆盖。
  - 完成：`plugins/hyper3d`，`omg hyper3d 3d`：一段文字或 1–5 张图（PNG、JPEG，合计 20 MB）出 GLB，照旧版用表单发 `rodin`、查 `status` 直到每一份都 Done、从 `download` 列出的 `.glb` 下载（不带密钥）。模型照旧版十档（默认 Gen 2.5 Medium，面数上限按档）；`texture`、`pbr`、`pose`（T 姿势）走 `--options`。账号同时跑满时按 retry-after 等，查状态连不上重试三次；提交时连不上就说「先看控制台再试」，免得重复扣钱。旧版的「只换贴图」没做（计划只要文字或图出 GLB）。下载地址的域名没见过真的，先放 `*.hyper3d.com`、`*.hyper3d.ai`，真机时核对。插件测试、cli 测试覆盖。
- [x] **3. 火山引擎的声音**：读旧版 `volcengine-tts-provider.ts`、`volcengine-seed-audio-provider.ts`、`doubao-speech-provider.ts`，给 `plugins/volcengine` 加 `audio` 条目（语音，音效或音乐看旧版有什么），`provides: audio`，`--kind` 照 ElevenLabs 插件的用法。插件测试、cli 测试覆盖。
  - 完成：`plugins/volcengine` 到 0.2.0，加三个条目，用豆包语音自己的密钥 `speechKey`（和方舟的 `apiKey` 不是一个产品）：`omg volcengine speak`（语音合成 2.0，一行一块的流拼成 MP3 或 Ogg；音色、复刻音色 `--cloned`、语言、方言、怎么说 `--style`、语速音高音量照旧版）、`omg volcengine audio`（Seed Audio 1.0，一段描述出音效、音乐或带人声的声音，最长 120 秒，`provides: audio`，所以 `omg gen audio --model volcengine/seed-audio-1.0` 能用；时长、语言、语气照旧版写进提示词）、`omg volcengine voices`（旧版的 249 个音色表放进插件 `voices.mjs`，不用联网）。`--kind` 没给插件条目用：照 ElevenLabs，语音是要选音色的单独命令，不进 `gen audio`。旧版的 SSML、读音词典、句尾静音、码率没做。密钥没开某个服务时说去控制台打开。插件测试、cli 测试覆盖。
- [ ] **4. 真机（交给维护者）**：新插件各用真密钥跑一次最便宜的生成；加上 M20 第 4 项。
- [x] **5. 回顾**：写进 `docs/retros.zh-CN.md`，对照表和评估跟着改（「生成」一行该不再挡替换）；按维护者自用的记录排下一个里程碑。
  - 完成：回顾写了；对照表「生成」一行改成不挡替换，评估跟着改。还没有自用记录。排了 M22：Unity、Unreal 插件。

### M22 任务

还在等维护者自用；记录一来就排到最前。旧版的 Unity、Unreal 插件只是一份 Skill 加「在编辑器里开始」的按钮（Unreal 另接编辑器的 MCP）；Next 照 Godot 把要做的事做进条目，教 Agent 的写进模板或插件说明。本机没装这两个编辑器：测试用 PATH 上的假程序，真跑交给维护者。

- [x] **1. 找对版本的编辑器**：Unity 要和 `ProjectSettings/ProjectVersion.txt` 一样的版本，Unity Hub 按版本装在 `Hub/Editor/<版本>/`；Unreal 看 `.uproject` 的 `EngineAssociation`，装在 `Epic Games/UE_<版本>/`。`programs.find` 现在只认写死的路径：让引擎支持一个版本占位（或者让条目在找到的几个里挑），`omg <插件> status` 说要哪个版本、找到了哪些。engine 测试和 cli 测试覆盖。
  - 完成：`programs.find` 的路径里某一段可以有 `*`（同一段新的版本在前，按数字比较，`6000.0.23f1` 排在 `2022.3.10f1` 前），`host.which(程序, { all: true })` 列出找到的每一个，`host.run(…, { at })` 起其中挑的那个（不是找到的地方就报错，插件借它起不了别的程序）。没做成「版本占位」：插件自己读 `ProjectVersion.txt`、`.uproject` 来挑，引擎不用懂各家的版本写法；`status` 的「要哪个、找到哪些」放进第 2、3 项的插件。发现：条目的输入叫 `version` 会和全局的 `--version` 撞，装上时条目被拒（cli 测试才看出来）；Unity、Unreal 插件的输入别叫这个。engine 测试、cli 测试覆盖。
- [x] **2. Unity 插件**：读旧版的 `plugins/unity`（只读）；`plugins/unity`：`status`、`open`（后台起编辑器）、`check`（batch mode 编译，从日志里挑出 C# 错误和位置）、`test`（`-runTests`，报结果）、`export`（WebGL 构建，插件临时放一个编辑器脚本调 `BuildPipeline`，`web` 用它给预览和分享）。说明里写 Agent 该怎么用（`.meta` 跟着资源、不碰 `Library/`）。插件测试、cli 测试覆盖。
  - 完成：`plugins/unity`，五个条目：`status`（项目要哪个版本、这台电脑有哪些）、`check`（批量模式编译，C# 错误按 `文件:行:列`）、`test`（`-runTests`，读 NUnit 结果报失败和消息）、`export`（WebGL，不压缩，进 `.ohmygame/build/web/`；构建脚本是项目里的嵌入包 `Packages/ai.ohmygame.webbuild/`，编辑器专用程序集，缺了才写）、`open`。只用项目那个版本的编辑器（第 1 项的 `*` 和 `at`），没有就给 Unity Hub 的 `unityhub://` 安装链接；编辑器开着项目、没许可证、没 WebGL 模块各有一句怎么办。引擎跟着改了两处：`web.when` 可以是子文件夹里的文件（`ProjectSettings/ProjectVersion.txt`）；扫描项目文件时跳过 Unity 项目的 `Library/`、`Temp/`、`Logs/`、`obj/`、`UserSettings/` 和 Unreal 项目的 `Binaries/`、`Intermediate/`、`Saved/`、`DerivedDataCache/`（不然 `Library` 几万个文件，预览每次都以为项目改了，对话的撤销也要扫它们）。教 Agent 的话（`.meta` 跟着资源、不碰 `Library/`）写在 `check` 的说明里。插件测试（假 Unity 装在临时的 Hub 文件夹）、cli 测试覆盖；真 Unity 交给维护者。
- [x] **3. Unreal 插件**：读旧版的 `plugins/unreal-engine`（只读）；`plugins/unreal`：`status`、`open`、`check`（`UnrealEditor-Cmd` 不开窗口编译蓝图，报错误）、`build`（有 C++ 时用 `Build.sh`/`Build.bat` 编译）。旧版接的编辑器 MCP 先不接（Next 的插件还没有 MCP 形式的条目），说明里写怎么让 Agent CLI 自己接。插件测试、cli 测试覆盖。
  - 完成：`plugins/unreal`，五个条目：`status`、`build`（引擎的 `Build.sh` 编 `<项目>Editor`，C++ 错误按 `文件:行:列`，旧版 Skill 让 Agent 自己找构建脚本）、`check`（`CompileAllBlueprints`，蓝图错误、加载不了的数目；C++ 没编译时说先 `build`）、`open`、`mcp`（看编辑器的 MCP 服务在不在，给出 Claude Code、Codex 的接法；用 POST 探，GET 会开一条不结束的事件流）。只用 `.uproject` 那个版本的引擎（第 1 项的 `*` 和 `at`，编辑器和 `Build.sh` 两个程序）。引擎加了 `host.list(文件夹)`：插件进程读不了项目文件夹，找不到 `.uproject`。插件测试（假引擎装在临时的 `Epic Games/UE_*`，假 MCP 服务）、cli 测试覆盖；真 Unreal 交给维护者。
- [ ] **4. 真机（交给维护者）**：装了 Unity、Unreal 的电脑上各跑一遍 `status`、`check`、`open`，Unity 跑一次 `export` 在预览里玩；加进[真机清单](real-device.zh-CN.md)。
- [x] **5. 回顾**：写进 `docs/retros.zh-CN.md`，对照表和评估跟着改；按维护者自用的记录排下一个里程碑。
  - 完成：回顾写了；对照表「插件」一行不再挡替换，评估跟着改；Unity、Unreal 的真机项加进[真机清单](real-device.zh-CN.md)第 15、16 行（第 4 项仍等维护者）。还没有自用记录。排了 M23：多人游戏。

### M23 任务

还在等维护者自用；记录一来就排到最前。旧版的多人：Agent 调 `multiplayer_setup`（内置玩法 gomoku、stones、arena、roam，或游戏自己的 `server/rules.ts`，或 owner），应用起一个本机的 Colyseus 服务（端口 43139），往游戏里写 SDK、`public/manifest.json`、`multiplayer.json`；分享后房间在云端。旧版的房间服务 `@ohmygame/server`、玩法 `@ohmygame/games` 是仓库里的私有包，不在 npm 上；SDK `@ohmygame/game-sdk` 在 npm 上但版本旧。只读旧版，不改它。

- [x] **1. 定怎么搬**：读旧版 `docs/multiplayer.md`、`packages/server`、`packages/games`、`packages/game-sdk` 的多人部分、`src/daemon/local-multiplayer.ts`、`multiplayer-workspace.ts`，和云端怎么起房间（`~/Git/ohmygame-cloud`，只读）。写 `docs/research/multiplayer.zh-CN.md`：哪些照搬（协议必须和云端一致）、哪些重做（Next 没有守护进程的地方由引擎管）、搬进来的代码放哪（`packages/` 下，注明来源和许可）、要哪些依赖。不写代码。
  - 完成：[`docs/research/multiplayer.zh-CN.md`](research/multiplayer.zh-CN.md)。决定：游戏服务照搬旧版 `packages/server`、`packages/games` 的代码（分享后的房间在 `games.ohmygame.ai`，就是这份代码，本机要一模一样），由脚本从固定提交复制到 `packages/game-server/`，不手改，不要 Postgres 和独立命令行；接线在引擎里重做：服务跟着引擎，预览服务器把 `/__ohmygame/game-service/` 转发过去（不用回头改 `serverUrl`，手机也连得上），规则检查用 Node 24 直接读 TS 不带 esbuild，分享前的存档、排行榜、登录也走本机服务。SDK 0.0.1 之后服务端协议没变。要先验证：Colyseus 在 Bun 打包里能不能跑、SDK 认不认相对地址。
- [x] **2. 本机服务**：引擎起本机的房间服务（只听 127.0.0.1，引擎停了它也停；预览、试玩前确保在），加本机的账号、存档、排行榜，让分享前的 SDK 调用也有地方去。engine 测试、cli 测试覆盖。
  - 完成：`scripts/game-server.ts` 从旧版 375a53f61 复制服务和内置玩法到 `packages/game-server/`（改 import、把构造函数的参数属性改成字段，Node 去类型要这样），`src/index.ts` 是 Next 自己的 `startGameService()`。引擎的 `preview/game-service.ts`：有 SDK 的游戏（`ohmygame/client.js` 或 `src/ohmygame/client.js`）的预览第一次要 `manifest.json` 时起服务（43139，被占换一个），发出去的 `manifest.json` 里 `cloud`、`account` 指向它，游戏 id 是 `local-<文件夹的哈希>`；文件不动，游戏自己写了别的服务就不换。验证改了计划：SDK 只认绝对地址、路径是 `/`、http 只认 localhost，所以没有同源转发，手机经局域网照旧只存在浏览器里；游戏要写 `init({ allowLocalhost: true })`（旧版也这样要求），`omg sdk setup` 的说明改了。`omg` 起引擎带 `--disable-warning=ExperimentalWarning`（Bun 打包把 `node:sqlite` 提到最前，代码里拦不住警告）。打包：引擎包 1.5 MB → 3.3 MB，打包后的引擎真起了服务。真浏览器里 `init`、存读档走本机服务、登录可用。测试：`preview.test.ts`（没 SDK 不改、改写、存读档、别的服务保留、跟引擎停）、`cli.test.ts`（模板加 SDK 后预览里有服务，`omg stop` 后停）。
- [x] **3. `omg multiplayer setup`**：照旧版写进游戏的文件（SDK、`manifest.json`、`multiplayer.json`、说明），内置玩法和游戏自己的规则（加载检查规则文件）；`omg sdk setup` 和它的关系理清。Skill 和模板里告诉 Agent 什么时候用。engine 测试、cli 测试覆盖。
  - 完成：`share/multiplayer.ts`、`share/rules.ts`。`omg multiplayer setup <gomoku|stones|arena|roam|custom|owner>`（`--players`、`--drop-in`、`--tick`）包含 `omg sdk setup`，加房间客户端和规则要的 SDK 文件，在 `manifest.json` 写 `multiplayer`；部署名、人数、方式照旧版。不写 `multiplayer.json`（[决定](decisions.md)）。规则在 worker 里由 Node 直接 import（`./x`、`./x.js` 找 `.ts`；游戏还没有的 SDK 副本指到引擎的），10 秒超时；没有构建的游戏要 `server/rules.js`。`omg multiplayer test` 跑 `server/rules.test.*`，有失败退出 1。预览发 `manifest.json` 时登记部署、写现在的地址。打包带上 SDK 的这些文件。Skill 加了「Online play, saves and leaderboards」：基线（旧 Skill，真 Claude Code 2.1.337，「两人联网 Nim」）两次里一次自己写了 `server.js`，一次从 `omg --help` 找到；改后一次直接用 `omg multiplayer`，没写服务器。两次都去找 Playwright 自己开两个浏览器测，第 4 项解决。真浏览器里开了 gomoku 房间（连上、拿到邀请码）。测试：`share.test.ts`（各种规则、错误、超时、规则测试、预览登记）、`cli.test.ts`。
- [x] **4. 多人试玩**：`omg play --players N` 开 N 个页面进同一个房间，截图和日志按玩家分开，Agent 能看到两边是不是同步。cli 测试覆盖。旧版的约定是 `__OHMYGAME_PLAYTEST__` 是带 `snapshot()` 的对象（SDK 的多人客户端在试玩里自己加，网址带 `ohmygamePlaytest=1`），`omg play` 现在只认值或函数，要一起认 `snapshot()`。
  - 完成：`omg play --players N`（最多 4）：N 个浏览器上下文（各自的存储，所以各是一个访客），网址带 `ohmygamePlaytest=1` 让 SDK 的房间客户端给出 `snapshot()`；`2: …` 是一个玩家的步骤，不带编号是所有人同时；`type {{1:#code}}` 打出玩家 1 页面上的字（邀请码）；截图 `<n>-p<玩家>.png`，错误标玩家，状态按玩家列（文字里每个截到 1000 字），`Rooms:` 一行比各页的房间和序号。`__OHMYGAME_PLAYTEST__` 是带 `snapshot()` 的对象也认（单人也是）。`--record` 只能一个玩家。真房间：五子棋两人，一个开房间、一个用邀请码进，同一个房间。Skill 的试玩一节加了多人写法：基线是第 3 项的两次真跑都自己找 Playwright；改后真 Claude Code 只用 `omg play --players 2` 下完一局、再来一局（$1.20）。测试：`preview.test.ts`（各自的存储、同时、传字、房间比较、步骤检查）、`cli.test.ts`（本机服务上的真房间）。
- [x] **5. 分享带上多人**：`omg share`、`publish` 把多人的部署交给云端（只用假云端测）；网页的游戏页标出这是多人游戏。
  - 完成：`sdk.ts` 的 `registerDeployment`：上传前把本机的部署照旧版登记到游戏服务（发布者的令牌），检查回答（同一个游戏、地址、玩法、人数、方式、节拍），写进上传的 `manifest.json`；被拒、连不上、回答不对都停下，不传这一版；没有游戏服务时说要设 `games.url`。`share` 的预览多一行「Rooms for up to N players go online with it」，网页「Share」卡片同样一行（中英文，浅色深色都渲染看过）。真机清单加了第 17–19 行（Agent 做多人、两个浏览器同一局、分享后两台手机）。测试：`share.test.ts`（假游戏服务：没有服务、预览、登记的请求、上传的清单、项目里不变、被拒）。
- [ ] **6. 真机（交给维护者）**：两台设备（或两个浏览器）在预览里玩同一局；分享后在两台手机上玩。
- [x] **7. 回顾**：写进 `docs/retros.zh-CN.md`，对照表和评估跟着改；按维护者自用的记录排下一个里程碑。
  - 完成：回顾写了，带上 2026-12-05 和维护者一起走的真机验收；对照表、评估里多人不再挡替换。排了 M24：验收发现。

### M24 任务

2026-12-05 和维护者一起走了真机清单（见[回顾](retros.zh-CN.md)）。维护者说：界面「有点丑」，画布也不像，**尽可能复刻 OhMyGame**；别的不用再验，之后长期用。能比旧版好的地方可以不一样（首页、类型、模板的做法和维护者对齐过，见[决定](decisions.md)最后一条）。插件里的模板之后移除、模板做成 Remix 市场，不在这个里程碑。复刻不凭印象：旧版只读，用 `git show` 读它的组件和样式，把旧版和 Next 的同一屏都渲染出来并排对照，浅色深色都看。

- [x] **1. 首页和新建**：照[决定](decisions.md)：侧边栏加「首页」（`/`），项目列表到 `/projects`；首页是旧版的三张类型卡（点了直接建项目、打开、光标在对话框）和最近项目，不放模板和示例；`omg new --kind`；新建对话框只留 ZIP 或文件夹；项目列表的「新建项目」是同样的三种加 ZIP。
  - 完成：和维护者对齐了做法（[决定](decisions.md)最后一条）：首页顶部的对话框比过利弊没做；卡片点了直接建；种类写起点文件、`AGENTS.md`（`CLAUDE.md` 引它）、先开的面板，项目不记。`scripts/ohmygame-ui.ts` 多复制首页、类型卡的样式和插图（插图的溶解遮罩改了路径）。项目页读一次 `?kind=`：素材画布先开画布，对话框的提示语按种类、光标在里面。没装 Agent 等缺的东西也在首页说。`web-flows.ts` 改成走首页（44 步）；`cli.test.ts` 覆盖 `--kind`。浅色深色截图对过旧版首页。
- [x] **2. 自动起名**：从首页建的项目先叫 `my-game`，第一轮对话后照旧版按内容起名（项目和文件夹一起改，Agent 不在干活时；起点写进 `index.html` 的 `<title>` 也跟着改，不然分享出去还叫 my-game）。
  - 完成：`omg new --auto-name` 在 `.ohmygame/unnamed` 留个记号（导出不带），首页建的项目都带。项目里第一条消息先去掉记号，再用这个对话的 Agent 起名：驱动多了一次性的 `answer`（Claude Code 用 haiku、不给工具、不留会话；Codex 用 `exec --ephemeral`、只读沙箱），请求照旧版的原话，45 秒、40 个字以内，没目标（打招呼）就不改。起好了等项目里没有 Agent 在干活再改：`<title>` 还是旧文件夹名才跟着改，然后走 `project_rename`，它现在发 `project.renamed`，页面收到就跳到新地址，手动改名也一样。真 Claude Code 约 4 秒、真 Codex 约 15 秒，中英文都对，打招呼不改。Claude Code 每个新的工作目录都会在 `~/.claude/projects` 留个空文件夹，所以起名固定在引擎目录下的 `answering/` 里跑，不用每次新建临时目录。`cli.test.ts` 用假 Agent 覆盖；`web-flows.ts` 从首页建项目后发第一条消息，看文件夹、标题和页面地址都跟着变（45 步）。整套检查第一遍有一次 `multiplayer setup` 用例失败，单跑和重跑都过，记下看是否偶发。
- [x] **3. 设置照旧版**：独立整页，左边分栏（通用、外观、Agent、服务商、网络、账户、关于、这台电脑），「返回应用」；文字全部中英文。
  - 完成：照旧版 `settings-page.tsx`、`settings-sections.ts`：设置盖住整个窗口，左栏是「返回应用」（回到打开设置前的那页）和分组的分区（通用、外观；AI：Agent、服务商；连接：网络；账户：账户、这台电脑、关于），每个分区一个地址（`/settings/<分区>`），右边一次一个分区、带标题。外观换成旧版的主题和配色缩略图，补上旧版的三种配色（`omg.palette`，和外观一样只存在浏览器里，首帧前就套上）；账户是旧版的头像头部；关于是标识和版本、更新；旧版应用的文件夹挪进「这台电脑」。手机上分区列表自己是一页，点进分区有返回。旧版的联网搜索、MCP、用量这里没有（用量是任务 10）。顺手修了 `--space-8` 这个不存在的变量：手机上设置页的内边距一直是 0。`scripts/ohmygame-ui.ts` 多复制 `theme-preview.css`；`web-flows.ts` 改走分区（45 步）。中英文、浅色深色、电脑和手机都截图对过旧版。
维护者 2026-12-05 第二次说：做个计划，一直做下去，到几乎都复刻完。所以下面每一屏都照同一个做法，一项接一项做、不停下来等确认：用参考环境（旧版 worktree `375a53f61`，守护进程 43400、页面 43410）和 `experiments/web-shots.ts` 把旧版和 Next 的同一屏都截下来（中文、浅色深色，电脑，Next 再加手机），先在这一项下面列差异，再改，改完同一组截图再看一遍；`bun run check` 和 `web-flows.ts` 过了就勾上、本地提交，接着做下一项。旧版有、Next 没有对应功能的（联网搜索、MCP、技能、文件历史这类），不为了样子造空壳，写进对照表。

- [x] **4. 项目列表、侧边栏照旧版**：排序、网格和列表切换（没有类型，不做类型筛选）；侧边栏的搜索。
  完成：排序（最近使用、名称）和网格/列表记在本机；列表照旧版的行（封面、名称、使用时间、菜单）；整页拖入文件夹或 ZIP 打开导入对话框；侧边栏的搜索和 ⌘K 打开命令菜单（页面、新建项目、项目、设置分区、切换外观），⌘, 打开设置。排序叫「最近使用」不叫「最近更新」：Next 记的是打开时间。
- [x] **5. 项目页照旧版复刻**：骨架（项目栏、顶栏、对话栏、右侧面板和标签、各自的按钮）逐处对照，差的改成一样。先列差异，再改；改完同一组截图并排看。
  完成：左栏照旧版加了搜索、⊕ 新建（悬停提示）；对话卡片的历史一直在（没有时灰着）、新对话用旧版的图标；两个区都有最大化（双击标签也行）；游戏的调参和在浏览器打开收进「更多」。没做的照对照表：面板拖到别的区、最大化游戏时浮着的对话、点选游戏里的元素、左栏显示几个项目。对话的空状态和输入框归任务 6，「分享/发布」归任务 13。
- [x] **6. 对话照旧版复刻**：消息、步骤行、确认卡片、文件改动卡片、用量、输入框和模型选择照旧版的样子和写法；步骤行用能看懂的说法（旧版怎么写工具调用就怎么写），不显示 `Used OhMyGame: gen_image` 这种原名；回复里的 Markdown 链接要渲染，指向项目里文件的链接能打开或预览；Agent 自己跑的命令失败（比如不是 git 仓库时的 `git status`）不用红色的「失败」吓人，照旧版。
  完成：引擎给每个工具步骤带上 `step`（做了什么、对什么），网页照旧版的说法用界面语言写：「编辑了 game.js」「运行了 …」，OhMyGame 的工具和 `omg` 命令写成它做的事（「生成了图片」「试玩了游戏」），几步合起来写「编辑了多个文件，运行了一个命令」；失败的步骤只在那一行打 ×，摘要说「一个操作失败」，不再用红字。一轮做完，过程收进「工作了 N 秒」，最后的回答在外面，带复制和时间；停下或出错的一轮过程照旧版摊开。确认卡片照旧版写「Claude Code 想要运行一条命令」，下面是命令或文件。回复里指向项目文件的链接能打开（3D 在查看器里，其他新标签）。空对话和输入框的话照旧版。没做的：引擎自己问的「花额度」卡片标题还是英文（任务 14）；旧版对话里的分支、编辑已发消息、生成结果条。
- [x] **7. 画布照旧版复刻**：节点、连线、工具栏（选择、拖动）、画板切换、选模型和比例、版本、运行和生成中、空画布，照旧版（`docs/canvas-plan.zh-CN.md` 做完后的样子）逐处对照。
  完成：底部工具栏照旧版加了「选择」「平移」（按住空格也能平移，触控板滚动是平移、捏合是缩放），画板名一直在左上角；节点、连线、版本、运行和生成中、空画布原本就照旧版做过（M21），对过截图没有大的差别。没做的写进对照表：对话框里带上当前画板的标签、画板菜单里新建和改名画板、画布标签上的设置按钮；工具栏多留了一个「撤销」。
- [x] **8. 没有游戏的项目**：TapTap Maker 项目、只有素材的项目、刚建的通用项目，「游戏」标签显示预览服务器的 `Not found`。标签照旧版一直在，里面照旧版给说人话的空状态。
  完成：`omg preview` 的结果多了 `page`（有没有 `index.html`，插件构建的看构建出来的文件夹），没有时「游戏」标签照旧版显示「预览会显示在这里」和怎么做出来，顶栏的试玩和「在浏览器打开」不出现。TapTap Maker 项目归任务 16。
- [x] **9. 项目页的其他面板照旧版**：试玩、素材、文件、插件面板和「+」菜单，逐个对照旧版的同名面板。
  完成（2026-12-05）：「文件」改成旧版的「代码」面板（`Code2` 图标）：文件树带折叠、筛选、刷新、按种类着色的图标，右边看文件（代码带行号、Markdown 能点项目里的链接、图片声音视频、3D 模型），列表宽度能拖，手机上点文件占满面板、能返回；工具栏「在新标签页打开」代替旧版的「在编辑器里打开」。素材卡片照旧版至少 180px，手机两列。旧版「+」只有设计、代码、素材：试玩是 Next 自己的面板，插件面板旧版没有同名的，照现在的卡片样式不动；「设计」面板、代码高亮、Git 改动、素材按时间筛和排序没做，记在对照表。网页流程加了「Code」一步（49 步）。`file-tree-file-icon` 的着色类写成整名（`tone-code`），样式复制脚本只留代码里出现的类名。
- [x] **10. 插件页照旧版**：列表、详情、发现、装和更新的样子和写法；Next 插件没有图标，照旧版的占位。
  完成（2026-12-05）：插件页换成旧版的结构：顶上「发现」「已安装」两个标签（有更新或缺密钥时带点）、搜索和「添加」。「发现」左边是分组和个数，右边按组列卡片，「全部」每组先列 8 个，多的有「全部 N 个」；没装的点开是旧版的详情浮层（提供的内容、请求的权限、密钥、信息卡，「安装」），装了的去「已安装」。「已安装」先列「有更新」（两个以上有「全部更新」），再按组；详情照旧版：头部大图块、名字、说明、「更新到 x」和「⋯」（卸载），「简介」「设置」两个标签（缺密钥时先开「设置」），右边「信息」。分组靠 manifest 新加的 `categories`（和旧版插件同样的词，引擎认得的才留）和 `displayName`（给人看的名字），17 个自带插件都写上了；没写分类的插件有密钥算 AI 模型，别的算「其他」；装在旧版本上的自带插件用这个 Next 带的那份的名字和分类。「添加」对话框只留文件夹或 GitHub，自带的都在「发现」。旧版对话框的 CSS 在 `discover-dialog.css`，加进了复制脚本的来源。没做：「我的」、插件市场、真图标（首字母占位）、试一试、浮层里的上一个下一个、项目面板的名字还用 id（「Pixel sprites」）。
- [x] **11. 社区页照旧版**：卡片、筛选、空状态、打开游戏。
  完成（2026-12-05）：卡片本来就照旧版；加了旧版的筛选行：排序（最新发布、最多浏览、最多点赞）、首次发布时间（不限、最近一周、最近一个月）、按游戏或创作者搜、「我的游戏」（Next 没有作者页，去设置的「账户」，那里列着自己分享的游戏）；筛选照旧版的 `filterCommunityGames` 在页面里做，`omg community` 的结果多了 `firstListedAt` 和 `description`，页面取最新的 50 个。空状态照旧版（游戏图标包的幽灵，「还没有已发布的游戏」「去项目里发布」），没筛到时「清除筛选」，加载失败照旧版是错误图标、原因和「重试」。游戏图标包（CC0）的 `ghost.svg` 和许可放在 `apps/web/src/game-icons/`，`game-icon.css` 加进复制脚本。打开游戏还是在新标签页开网站上的游戏页：旧版在应用里玩、点赞、评论、看作者页，Next 都留在网站上。
- [x] **12. 弹窗、菜单和提示照旧版**：项目卡片和项目页的菜单、改名、复制、导出、移出列表的弹窗，ZIP 或文件夹，账户菜单，登录和配对页，分享卡片，提示条，各自对照旧版。 2026-12-05 完成：项目菜单照旧版的字（打开、重命名、创建副本、导出项目、从 OhMyGame 移除），本机多一项「打开文件夹」（`project_reveal` 给 `.`），手机上是「复制文件夹路径」并有提示；改名弹窗只有名字框，保存一直能点，名字没变就关，输入法选词的回车不保存；移除弹窗照旧版保留文件夹时的标题、说明和按钮；账户菜单照旧版：没登录是登录、设置 ⌘,、关于，登录了是设置、账户、关于，退出登录在账户页（旧版的「我的游戏」在 Next 也是账户页，不重复）。顺手修了手机上复制没反应：局域网 http 没有 `navigator.clipboard`，换成 `copyText` 退回旧办法，流程在真局域网上点了复制；导出 ZIP 的临时文件夹在浏览器中途停下载时也会删。登录、配对页旧版没有，不对照；提示条用的就是旧版组件；分享卡片放到任务 13。
- [x] **13. 分享即上架**：维护者定的，照旧版（第一次发布就上架），不留不公开的分享，免得被当免费空间。`omg share`、网页「分享」卡片、说明文字、`unshare` 跟着改；`omg share --yes` 的链接只打一遍。云端只读，用现有的 listing 接口。 2026-12-05 完成：`share` 上传后就上架（每次都上架，网站上被撤下的随新版本回来；云端不肯上架时删掉刚建的游戏），`publish`、`unpublish` 去掉；命令行和 MCP 不再重复正文里已有的链接和文件；网页顶栏照旧版叫「发布」，卡片说「发布到 OhMyGame 社区」，再发是「发布更新」；AGENTS.md 和真机清单改成测试游戏不分享到正式云端、做完马上 `unshare`。没做旧版发布对话框里的简介、页面名称和选封面（任务 22 补上）。
2026-12-05 维护者看了进度：小的以后慢慢磨，大的先到位。M24 剩下的按这个顺序做（不按编号）：15、19、21、22、16、18、17、20；14 放最后，小的随手改。

- [x] **14. 界面里的英文**：中文界面里引擎给的英文（「这台电脑」的检查说明、步骤行、错误）改成跟着界面语言，或界面自己说；对一遍中文界面每一屏还剩哪些英文。 2026-12-05 完成：`omg doctor` 的每一项多了 `code` 和 `values`（`lan.ok` 和地址、`plugin.missing` 和版本、程序……），「这台电脑」按它用界面的话说，修法也是，不认识的 `code` 才用引擎的英文；cli 测试对每一项的 `code`。步骤行在任务 6 已经是界面自己说。中文界面各屏对过一遍（首页、项目、项目页、画布、插件、设置各节），`zh-CN.ts` 里和英文一样的只有「Agent」（有意的）。还剩的英文：插件自己写的（简介、条目说明、密钥说明，插件清单的多语言放 M28）、Agent 和用户写的内容、引擎的错误消息。错误不翻：引擎有近三百条具体的消息，Agent 读的也是它们，要翻得有一份消息目录；网页已经自己说常见的（登录、页面名称、确认），其余长期用下来常见的再说。
- [x] **15. Token**：Codex 改一行颜色输入 15.8 万、问「现在几点」8.6 万、生成一张图 30 万。量出 Next 自己加了多少（MCP 工具列表、Skill、提示），能省的省；Agent CLI 自己的部分不动。 2026-12-05 完成：Next 自己加的不多。新版 Codex 用到才加载 MCP 工具，带不带那 76 个工具，问「现在几点」都是 4.3 万；Codex 自己每次请求约 2 万，大多走缓存。贵在请求的次数：生成一张图 27.6 万，因为 Codex 先读了自己 19 KB 的生图 Skill，生成超过 45 秒又多问一次 `job_wait`。改了这几处：
  - 对话里一次等得更久：Codex 的工具超时设成 10 分钟，`omg mcp` 等 9 分钟才给任务号；Claude Code 对话里 `omg` 等 110 秒（它一条命令最多给两分钟）。等多久都用一个环境变量 `OMG_WAIT`，命令行和 MCP 都认。
  - 说明里让 Codex 用 `gen_image`，不用去读它的生图 Skill。
  - 生成的图片在结果里写尺寸和有没有透明，Agent 不用再打开图片看。
  - 模型可以只写短名（`codex-image`）；模型不存在时在确认卡之前就报错。
  
  生成一张图降到 19.7 万。Claude Code 那边没有实测，只是按同样的道理改了等待时间。
- [x] **16. TapTap Maker**：`omg import` 搬过来了 3 个 TapTap Maker 项目，Next 没有这个插件，对照表也没写。读旧版的插件（只读）定：重写进 Next，还是说明这类项目留在旧应用；对照表写上。 2026-12-05 定了：**现在不重写，这类项目先留在旧应用**。旧插件的核心是 Maker 官方的 MCP 服务器（18 个工具：构建上传、生图、配音……）、Maker CLI（Python）、Maker Runtime 的原生预览窗口和 Maker 账号；Next 的插件不能带 MCP 服务器，也没有「项目类型」和外部预览窗口，这些落在 M26（面板和位置）、M28（插件生态）要改的地方，现在照旧接口写一遍很快就要再改；而且没有 Maker 账号、不跑下载来的程序，写了也验不了。M28 做完再重写（插件带 Skill、条目包 Maker 的工具、外部预览），要维护者的 Maker 账号真机验。现在 Next 认出 Maker 项目（`.maker-mcp/config.json`）：`omg preview` 的结果是 `kind: "taptap-maker"`，说明在 OhMyGame 里打开，「游戏」标签不再说「在对话里描述你的游戏」（那会让 Agent 往 Maker 项目里写网页游戏），改说「Next 还不能预览和发布 TapTap Maker 游戏，请在 OhMyGame 里打开这个项目」。cli 测试覆盖，`OMG_SHOTS_MAKER=1` 截图看过。
- [x] **17. 复刻收尾**：所有页面再按旧版截一遍，列还不一样的地方；小的当场改，大的写进下一个里程碑；对照表每行更新。参考环境停掉、worktree 删掉。 2026-12-05 完成：首页、项目、项目页、画布、社区、插件、设置各节按旧版（375a53f61）的截图对照。当场改了画布第一次打开没有留边、右边的节点被切掉：React Flow 13 把数字的 `padding` 当像素（0.15 就是 0），三处适配都改成旧版 `0.2` 的每边 10%，也照旧版等节点量好、图片加载完再适配，人动了视图就停。剩下的是成块的功能（设置的通用和外观里的小设置、服务商页、Agent 和 MCP 节、用量、关于的链接和更新日志、插件图标和「我的」、技能页），写进[对照表](parity.zh-CN.md#m24-复刻后还不一样的2026-12-05)新的一节，各自排到 M25–M29 或待定。参考环境停了，worktree 删了（主仓库 `.git/info/exclude` 里的 `vite.harness.config.ts` 是好几次截图环境共用的，没动）。
- [x] **18. 真机清单**：准备里去掉 `legacy.root`；画布在右侧面板的「画布」标签；验收过的步骤标上。 2026-12-05 完成：M6、M7 的准备去掉 `legacy.root`（M8 起生成不经旧版；M6 改成说画布生图用 Codex Image 或 fal、OpenAI 的 key）；画布是右边面板的「画布」标签，对话在左边；界面里的名字照中文界面（「对话」「素材」「N 步」「拒绝/始终允许/允许」）；发布那几步照新的发布对话框；每份下面写了 12 月 5 日那一轮哪些通过、哪些（手机）留到下次，M7 写上维护者定的只留要人来做的。
- [x] **19. 给维护者的桌面壳**：改完打包（`bun run package --desktop`），核对 `install.sh` 的参数，给维护者一条安装命令，装上长期用。 2026-12-05 完成：打包被一处挡住：多人游戏加进来的 Colyseus 和 msgpackr，Bun 把这台电脑的文件夹写进了它们的 `__dirname`；两处都只用它找可选的文件，打包时换成引擎自己的文件夹，打出来的包里两个人进同一个房间试过。装的路上又修了两处：引擎每天看新版本时用的临时文件夹，引擎停在半路就留下了（现在只在内存里读）；`install.sh --help` 多印了一行 `set -eu`，也没写 `OMG_APPS_DIR`。在假 HOME 里装、用、卸过。给维护者的命令：`cd ~/Git/ohmygame-next && OMG_DOWNLOAD_URL=dist sh install.sh`，再 `omg config set update.url ~/Git/ohmygame-next/dist`，以后重新打包后 `omg update` 就换上。
- [x] **20. 回顾**：写进 `docs/retros.zh-CN.md`；按维护者长期用的记录排下一个里程碑。 2026-12-05 完成：见[回顾](retros.zh-CN.md#m242026-12-05)。维护者还没开始长期用，没有记录可排；下一个照[大块的设计](foundation.zh-CN.md)的顺序是 M25，任务拆在下面。任务 14 挪到回顾前做，回顾才算得上整个里程碑；任务 13 做完时漏勾了，这次补上。
- [x] **21. 画布缺的**：对话框带上当前画板的标签；画板菜单里新建、改名画板（照旧版）。 2026-12-05 完成：引擎加 `omg canvas boards`（`--add`、`--rename`、`--move up|down`、`--remove`，规则照旧版）；画板菜单照旧版有「新建画板」和每块画板的「…」（重命名、上移、下移、删除）；画布在眼前时对话框带当前画板的标签和选中的个数，能拿掉，发出去的消息留着它，引擎在消息后面告诉 Agent 画板和选中的节点。亮暗、手机看过，网页流程加了两步（画板菜单，对话带画板）。
- [x] **22. 发布对话框**：照旧版的发布对话框补简介、页面名称（地址）、选封面；云端只读，用现有的接口。 2026-12-05 完成：`omg share --title --description`（游戏已在云端时用 `PUT /v1/games/:id` 改，两个都带上，不带的简介会被云端清空），`.ohmygame/share.json` 记下简介和页面名称；新条目 `omg share-name <名字>`（`public`：预览查 `GET /v1/game-names/:name` 可不可用，被占、保留、不合规则分别报错；`--yes` 用 `PUT /v1/games/:id/name`，旧地址到下次改名前还能用）。网页顶栏「发布」换成旧版的发布对话框（旧版的 `publish-*`、`publication-*` 样式照搬）：封面（「自动」开关、「更换封面」从项目图片里挑，用 `project_cover`）、名称、简介、要传什么；发布过的是封面和时间、游戏链接（铅笔改页面地址，边输边查，✓ 保存）、复制、打开、二维码和「发布更新」。手机上旧版 280px 的封面放不下，限到一行的 45%。命令名不能是 `share name`（和 `share` 重叠），所以叫 `share-name`。share、cli 测试和 web-flows 覆盖（填简介、选封面、保留名被拒、改名、再发保留简介、手机发布和复制）。

### M25 任务

照[大块的设计](foundation.zh-CN.md)「Agent」「服务商」两节。目标：没订阅 Claude 或 ChatGPT 的人只填一个 key 就能做出游戏。旧版只读，先读它怎么接 Pi（嵌在守护进程里的库）和服务商页，再定 Next 的写法。

- [x] **1. 偶发的测试失败**：`cli.test.ts` 的 `omg multiplayer setup` 用例在整套检查里失败过四次（M24 任务 2、15、17 和之前），单跑都过。找出原因修掉，不靠重跑。 2026-12-05 完成：没能复现（三次整套、四次压着 CPU 单跑都过），失败的日志也没留下；但用例的弱点看得出：它靠两次固定的 1.5 秒等待，猜玩家 1 的邀请码已经出来、玩家 2 已经进房。机器忙时任何一处慢了，玩家 2 就打了空的码或者还没进房。改的是 `omg play` 本身（Agent 写多人试玩也会这么猜）：`type {{1:#code}}` 等那里有字再读（最多 5 秒），新的步骤 `wait <选择器>` 等到它出现（最多 10 秒）；用例去掉固定等待，改成等两个人都坐下。之后两次整套都过。下次再失败先把日志留下。
- [x] **2. 驱动接口**：把 Claude Code、Codex 两个驱动现在各自有的（开对话、发消息、步骤、确认、停止、模型、一次性的 `answer`）对一遍，定一个接口写进[决定](decisions.md)；两个驱动照它改，行为不变。 2026-12-05 完成：对下来接口 M6 起就有（`chat/driver.ts` 的 `AgentDriver`），两个驱动都照它写，不用改。定的是 Pi 多出来的本事怎么放：接口分必有的核心（开、发、停、关、经 `DriverSink` 报文字、步骤、确认、用量，模型、装没装、怎么装、版本、起名用的 `answer`）和可选的本事（`/` 命令 `commands`、中途插话 `steer`、压缩 `compact`），可选的跟着第一个真有它的驱动和用它的代码一起加，不先写空的；页面只在这个对话的驱动有它时才给按钮。写进[决定](decisions.md)。
- [x] **3. 读旧版的 Pi**：只读旧版接 Pi 的代码（版本、RPC 还是库、服务商配置、审批、`/` 命令），记下 Next 用 `pi --mode rpc` 子进程要接哪些、Pi 从哪里来（随安装包带哪个版本，大小多少）。研究写进 `docs/research/`。 2026-12-05 完成：[Pi 怎么接进 Next](research/pi.zh-CN.md)。旧版把 Pi 1.3.0 当库嵌在守护进程里，配置目录里的 `auth.json`、`models.json` 就是服务商页；Next 用 `pi --mode rpc` 子进程，驱动接口每一项 Pi 都有对应（`prompt`、`abort`、事件、`get_available_models`，可选的 `steer`、`get_commands`、`compact`）。确认靠扩展的 `tool_call` 钩子加 `ctx.ui.confirm`，RPC 下转成 `extension_ui_request`。key 不落盘：`models.json` 的 `apiKey` 写 `$变量名`，引擎起 Pi 时经环境给。命令行包 8.9 MB 加 2.2 MB 的 wasm，安装包约 52 MB。npm 上最新 1.8.0。
- [x] **4. Pi 驱动**：照接口接 `pi --mode rpc`：消息、步骤、停止、选模型、中途插话；假 Pi 测试；真 Pi 在临时目录里实测。 2026-12-05 完成：`chat/pi.ts`，跑依赖里的 Pi 1.8.0（引擎自己的 Node），设置、模型、会话都在 `<home>/pi`，key 只经环境。没写假 Pi：测试直接用真 Pi 对着假的模型接口（`test/fakes.ts` 的 `fakeModel`），六个用例：列模型、中途换模型、带图、文字和步骤、用量、恢复会话、停止、模型出错、花钱的确认卡（Pi 的 bash 跑 `omg`）、起名、没有 Pi。中途插话接在「现在发」上：Agent 能插话（`steers`）就插进这一轮，不停；两个发送随这一轮一起结束；页面的提示跟着变。`omg agents`、诊断现在列三个。实测的细节补进[研究](research/pi.zh-CN.md)，写进[决定](decisions.md)。真模型没试：要 key，留给任务 10 和维护者。
- [x] **5. Pi 的确认**：OhMyGame 带一个 Pi 扩展，把要确认的工具调用变成对话里的确认卡（经 RPC 转发）。 2026-12-05 完成：`confirmExtension`，规则照 Codex 的 workspace-write：读、项目里的改动、单独一条 `omg` 直接做，别的命令、项目外的改动、可能改东西或连外网的工具问；问题经 `ctx.ui.confirm` 到驱动，变成和 Claude Code 一样的卡（「Run rm -rf build」），「总是」对同一个工具和目标在这个进程里有效。扩展用函数自己的源码写进 Pi 的文件夹，打包不用多带文件（Bun 打包后实测过）。给 Pi 的说明补上哪些不用问。测试加了一例：命令问、总是、项目外的改动拒绝。
- [x] **6. `/` 命令**：三家各自实测哪些命令在 Next 里真能用（Pi 的 `get_commands`、Claude Code 的自定义命令和 Skill、Codex app-server 的方法），对话框的 `/` 菜单只列这些。 2026-12-05 完成：真 Claude Code（haiku，几分钱）里项目命令、Skill、`/compact`、`/context`、`/usage` 能跑，`/color` 这类终端的不列；真 Codex 的 app-server 没有 `/` 命令，但 Skill 能作为输入跟着这一轮（实测回了 Skill 里写的话），所以 `/技能名` 转成 `$技能名` 加上 Skill；Pi 列模板、Skill（`skill:名字`）、扩展命令，不列要终端对话框的 `/mcp`、`/llama`，项目的 `.agents/skills` 用 `--skill` 带上（不信任整个项目）。驱动加可选的 `commands`，新条目 `omg chat commands`；页面照旧版的 `/` 菜单（命令和技能、↑↓ 选、回车用、Esc 关），只在 Agent 有命令时出现。`web-flows.ts` 走了一遍（浅色、深色、手机）。整套检查里 Codex 的「列模型、换模型、带图」用例超时过一次（20 秒，没有别的输出），单跑三次、整套两次都过；再出现就留日志查是哪一步卡住。
- [x] **7. Pi 随安装包**：打包带上 Pi，`omg setup` 和第一次打开没有别的 Agent 时默认用它；包的大小记下来。 2026-12-05 完成：`bun run package` 把 Pi 的命令行（`dist/bundle`）、它要的 `jiti`（加载扩展）和 `@silvia-odwyer/photon-node`（缩图片）、OhMyGame 的 Skill 一起放进引擎旁边；Pi 起来时用 `--skill` 带上这个 Skill，不用先 `omg setup`。包从 161.2 MB 到 175.3 MB（`.tar.gz` 45.0 → 48.3 MB），比研究估的大，因为 Pi 自带的 `node_modules` 也要。打包的自检起一个假的模型接口，让包里的 Pi 真改一次文件、列出 `/skill:ohmygame`。没有别的 Agent 时对话本来就用第一个装了的（Pi 总在）；`omg setup` 不带参数时 Claude Code、Codex、Pi 依次选，`omg setup pi` 只说 Pi 已经有 Skill、还要在设置里填一个 key。Pi 没 key 时发消息，对话里说去设置里加 key（不是 Pi 自己的 `/login`）。诊断还不知道 Pi 有没有 key（问一次要起 Pi），留给任务 8 存 key 时直接看。
- [x] **8. 服务商页**：照旧版是一张列表，语言模型和媒体的服务商都在里面；语言模型的 key 写进 Pi 的服务商配置，媒体的在后台装插件，人只填 key；同一家的 key 存一份共用。 2026-12-05 完成：引擎里一张服务商表（`providers.ts`，16 家：Pi 认的语言模型和内置插件的媒体），新条目 `omg providers`、`omg provider key`；key 和登录一样存（钥匙串或只有自己能读的文件），只经环境给 Pi，不写进 Pi 的文件；同一家的 key 一份，插件读服务商的 key 代替自己的那个密钥（`omg plugin config openai apiKey` 改的也是它），以前给插件填过的 key 启动时挪过去。媒体服务商第一次填 key 在后台装上插件。key 一改，Pi 的模型列表重新问，等着的 Pi 进程重开（正在干活的等这一轮完）。只有 Pi 又没 key 时诊断的 Agents 一项不过（`agents.noKey`），首页的提示直接去服务商页。设置里的服务商一节照旧版：默认模型、按能力筛选、「已添加」在前、旧版的图标（LobeHub，MIT）、连接弹一个小对话框填 key（旧版是单独一页，Next 只要 key，省一步）；别的插件密钥（地区、第三方插件）列在下面。测试：Pi 用例里没 key 时对话和诊断指去设置，填了 DeepSeek 的 key（指到假模型）后等着的 Pi 重开、请求带上这个 key、Pi 的文件里没有它；插件用例里填 key 装插件、插件用共用 key、清掉、旧 key 迁移。`web-flows.ts` 走了一遍（深色、浅色、手机、填 key 的对话框）。没渲染：首页「Pi 还要一个密钥」的提示，留给任务 10 的干净目录验收。整套检查里 `multiplayer setup` 又失败一次：「No errors.」之后的「Rooms:」一行对不上；单跑、再跑整套都过。那次的日志删了，没留下；以后检查的日志都先存在临时目录里。
- [x] **9. 自定义服务商**：名字、地址、key、接口类型；语言模型的写进 Pi 的配置，图片走内置的兼容 OpenAI 的条目。 2026-12-05 完成：`omg provider add <名字> <地址> [模型...] --api --key`、`omg provider remove`；存在 `<home>/providers.json`，key 和别的一起存。语言模型的（OpenAI Chat Completions、Responses、Anthropic Messages）写进 Pi 的 `models.json`，key 只写变量名 `$OMG_PROVIDER_KEY_<ID>`，文件里别的东西不动，读不了就不改；没写模型就用服务 `/models` 列的。图片的（OpenAI Images）是引擎自己的条目 `<id> image`，调 `/images/generations`，`omg gen image`、画布都能选到。服务商页多了「自定义」：名称、Base URL、接口、密钥（本机的模型可以不填）、模型；自定义的列在「已添加」里，管理里能删。比旧版少的：旧版能先读出模型再勾选、每个模型设上限和思考方式，Next 先只要名字，用 Pi 的默认值。测试：Pi 用例里加一个假服务（读它列的模型、聊天带它的 key、`models.json` 里只有变量名、删掉后没了），生成用例里加一个图片服务（不写模型被拒、画一张、带 key、尺寸、删掉）；`web-flows.ts` 加了自定义的一步（深色、浅色）。
- [x] **10. 验收**：一个干净的引擎目录、只填一个（假服务的）key，从首页做出能玩的游戏；`web-flows.ts` 走一遍。 2026-12-05 完成：新脚本 `experiments/first-game.ts`：临时的用户目录和引擎目录、没有 Claude Code 和 Codex、环境里的真 key 都拿掉，只剩随包的 Pi。首页说「Pi 还要一个密钥才能对话」，「填密钥」到服务商页；「自定义」填假服务（`test/fakes.ts` 的 `fakeModel`）的地址和一个 key，模型从它的 `/models` 读；诊断的 Agents 一项变成通过；首页点 Web Game、发一句「make a dodge game, call it Dodge」，Pi 用这个 key 写出游戏，项目改名 Dodge（在 `~/Games` 里），游戏页里方向键能移动方块；Pi 的文件都在引擎目录里、没有 key，`~/.pi` 没出现。截图浅色、深色。`web-flows.ts` 整个走一遍也过了（54 步）。真模型没试，要真 key，交给维护者。
- [x] **11. 回顾**。 2026-12-05 完成：[回顾](retros.zh-CN.md#m252026-12-05)，对照表跟着改（自带 Agent 不再挡替换）；维护者 2026-12-05 说「持续做到和用 OhMyGame 差不多」，里程碑表在 M29 之后加了 M30–M32，把对照表剩下的「部分」排完。

### M26 任务

照[大块的设计](foundation.zh-CN.md)「项目内面板」「插件」两节。目标：旧版能摆的布局 Next 都能摆，插件能放一整页。旧版只读，先读它的面板布局（`panel-layout`、`project-frame`）再定 Next 的写法。

- [x] **1. 读旧版的面板**：四个区怎么分、面板怎么拖到别的区、布局存在哪、最大化时对话怎么浮、点选游戏元素怎么做（注入什么、发给对话什么），写进 [`docs/research/panels.zh-CN.md`](research/panels.zh-CN.md)。
- [x] **2. 面板登记表**：内置面板（游戏、画布、素材、代码……）和插件面板放进同一个登记表（id、名字、图标、内容），「+」菜单和标签都从它来；行为不变。在 `apps/web/src/pages/panels.ts`；插件被卸掉后留着的面板不再显示。
- [x] **3. 四个区和拖面板**：照旧版，面板能拖到任一个区，布局按项目记住；手机上还是一个区一次一个面板。每个面板只渲染一次，挪区用 `moveBefore` 搬节点，游戏不重新加载；所有面板都能关，「+」只列关着的；手机上标签让出工具栏的位置（以前会叠在一起）。
- [x] **4. 浮着的对话、多开对话**：最大化时对话浮在上面；对话标题旁「+」多开对话标签。浮着的对话照旧版（`floating-chat.tsx`）：对话面板看不见就出现在前面的区上，输入框是同一个节点搬过去的，写到一半的字不丢；最近 3 轮显示在上面。旧版对话标题旁的「+」其实是添加面板的菜单，任务 3 已经有了，不另做多开对话。
- [x] **5. 点选游戏元素**：预览里点一个元素，把它的位置和描述发给对话。点选加在预览注入的桥接脚本里（`preview/tuning.ts`），和网页用 `postMessage` 说话，网页只收自己要过、且来自它显示的游戏的；最多 6 个，作为小卡片放在输入框上，随下一条消息发出。`chat_send` 加 `elements`，Agent 收到的话照旧版，用户消息记下 `<button> "Start"` 这样的名字。
- [x] **6. 插件图标**：清单加 `icon`（一个 SVG），插件页、面板标签、「+」都用；自带插件照旧版配上图标，没有的才用首字母。图标也可以是 PNG、WebP（旧版 Aseprite、Blender 的是 PNG），`plugin_list` 给 data: URL，不加新的路由；17 个自带插件都配了：13 个用旧插件仓库的（连同 NOTICE），Gemini、火山引擎、OpenAI、OpenRouter 用服务商页的 LobeHub 图标；单色的（OpenAI、OpenRouter、Hyper3D）垫白底。
- [x] **7. 插件页面的位置**：清单用一种写法声明页面放在哪：侧边栏一整页、设置里一个分区、项目面板、首页卡片；装上就出现。只有密钥和开关的插件不写设置页，从清单生成。 2026-12-05 完成：清单的 `pages: [{ id, place, file, title?, area? }]` 取代 `ui`（旧的 `ui` 装时报错并给出新写法，Pixel Sprites 改成右边的项目面板）；侧边栏页是 `/plugin/<名>/<页>`，设置在「插件」组下，首页是一张卡片，项目页的在「+」里（不自己打开）。`plugin_ui` 加 `page`。只有密钥的插件用 M25 的「设置 › 服务商 › 插件密钥」，不另生成；清单还没有开关，等有了再从它生成。插件测试和 `web-flows.ts` 覆盖，深浅色、手机看过。
- [x] **8. 侧边栏自定义**：显示、隐藏、排序，内置的入口也一样，记在设置里。 2026-12-05 完成：旧版只能拖快捷访问里的项目，入口是固定的，所以这是 Next 自己的。入口（首页、项目、社区、插件和插件的侧边栏页）的顺序和隐藏记在引擎设置 `ui.sidebar`（`home,-community,plugin:notes:board…`），桌面壳和浏览器共用；没写到的（新装的插件页）排在后面。右键入口能「从侧栏隐藏」或去「自定义侧栏」；「设置 › 外观 › 侧栏」里拖动或 Alt+方向键排序、开关显示、恢复默认。插件暂时不在时它的位置留着。配对的手机只能看。引擎测试和 `web-flows.ts` 覆盖，深浅色、手机看过。
- [x] **9. 验收**：`web-flows.ts` 走一遍：拖面板、浮着的对话、点选元素、插件的侧边栏页（深色、浅色、手机）。 2026-12-05 完成：59 步全过；任务 3–8 各自加的步骤之外，补了手机上的项目页（布局怎么摆，手机上都是一个区里的「游戏、对话、画布」标签）。截图里看出并改了：手机上点过的标签留着悬停样式，关闭按钮的渐隐把名字盖成「Ch…」，现在手机上只有前面的标签有关闭按钮，名字完整；侧栏步骤等插件页列出来再比顺序（偶发）。浮着的对话手机上不出现（手机上对话本来就是一个标签），这是设计。`cli.test.ts` 多人房间号带 `-` 时的偶发失败在任务 8 的提交里修了。
- [x] **10. 回顾**。写进 `docs/retros.zh-CN.md`，决定记进 decisions，对照表跟着改；M27 的任务见下。

### M27 任务

照[大块的设计](foundation.zh-CN.md)「Skill」一节。目标：不开终端能找到、装上、存下 Skill。旧版（只读）已经有技能页、市场（skills.ohmygame.ai）和 GitHub 社区 Skill，先读它再定 Next 的写法；界面只用引擎的条目。

- [x] **1. 读旧版的技能**：旧版的 `docs/skills-plan.zh-CN.md`、`docs/skills-community-plan.zh-CN.md`、技能页的代码和市场的接口（只读，不调要 key 的写接口）：Skill 装在哪（全局、项目，每个 Agent 认的目录）、「已安装」怎么分组、市场和社区 Skill 怎么列和装、`publisher/name`、存成 Skill、发布。写进 `docs/research/skills.zh-CN.md`，定 Next 的写法。 2026-12-05 完成：范围和位置照旧版（全局在引擎目录的 `skills/`，项目在 `.agents/skills/`，`ohmygame.json` 的 `skills` 关掉全局的）；每次起 Agent 时交给它（Claude Code 用临时插件、Codex 用 `skills/extraRoots/set`、Pi 用 `--skill`），自带的 `ohmygame` 也这样给 Claude Code 和 Codex；市场直接读旧版的 v2 索引，同一个公钥验签；先不做预装合集、画布的「存成风格技能」和 `ohmygame-project-types`。
- [x] **2. `omg skill list`**：全局的、这个项目的、插件带的，每个说明哪些 Agent（Claude Code、Codex、Pi）认得到；自带的 `ohmygame` 也在里面。条目和测试。 2026-12-05 完成：`skills/library.ts` 和 `skill_list`：自带的、引擎目录 `skills/` 里给所有项目的、项目 `.agents/skills` 的，标出项目关掉的（`ohmygame.json` 的 `skills`）和被项目同名的盖住的；项目 `.claude/skills` 里的只有 Claude Code 认，单列。同时做了交给 Agent：对话起 Agent 时整理这些 Skill，Claude Code 是对话自己的插件（`--plugin-dir`，`/ohmygame:<名>`），Codex 是 `skills/extraRoots/set`，Pi 是 `--skill`；复制的放在 `chat-skills/<对话>/`，Agent 关了就删，引擎启动时清掉剩下的。所以 Claude Code、Codex 的对话现在也带着 `ohmygame` Skill，不用 `omg setup`。插件带的等任务 4。`skills.test.ts` 和三个 Agent 的测试覆盖。
- [x] **3. `omg skill add|remove`**：从文件夹、市场或 GitHub（`publisher/name`）装到全局或某个项目，写到每个 Agent 认的位置；卸载干净；装之前先给预览（名字、说明、会写到哪）。假市场、假 GitHub 测。 2026-12-05 完成：来源是文件夹、`.zip`、市场的 `发布者/名字`（连同链接的 Skill）或 GitHub（Release，没有就取仓库；`tree/<分支>/<文件夹>` 的地址）；`--project` 装进项目，`--names` 挑，`--replace` 才替换同名的；预览列出名字、说明、装到哪、有没有脚本。市场照旧版的 v2 索引：地址指向按摘要命名的索引，每个 Release 用市场的公钥验签（真索引 13 个都验过），压缩包只从索引的主机下、不跟重定向、核对大小和 sha256。来源记在 `skills.json`，`skill list` 带上。不收符号链接。写了 [Skill](skills.zh-CN.md)。
- [x] **4. 插件带 Skill**：清单加 `skills`，装插件时一起出现在「已安装」里，卸插件时一起走；照旧版只有 Skill 的插件看要不要迁。 2026-12-05 完成：清单的 `skills` 指插件里的一个文件夹（出了插件就拒装）；装着的插件的 Skill 进 `omg skill list`（范围 `plugin`，带插件名）和每个对话，卸了就没了；同名时项目的 > 给所有项目的 > 插件的 > 自带的，项目的 `ohmygame.json` 也能关掉插件的。「添加插件」的预览和 `omg plugin list`（含 `--all`）列出 Skill 名。Aseprite、Tiled、Blender 各带一个（`aseprite-assets`、`tiled-maps`、`blender-assets`），从旧版插件的 Skill（Apache-2.0）改成用这些插件的命令。迁移：旧版只有 Skill 的插件里进了市场的从市场装；Godot、Unity、Unreal 的 Skill 先不搬。测试：plugins（预览、列表、盖住、关掉、卸载、出界拒装）、cli（自带插件的 Skill）、chat-agents（插件的 Skill 到对话的 Agent）。
- [x] **5. 侧边栏「技能」页**：照旧版：「已安装」（全局、项目、插件带的）、点开看 `SKILL.md`、卸载；搜索。 2026-12-05 完成：`/skills`，侧边栏「技能」在「插件」前面（`ui.sidebar` 认 `skills`）。照旧版的布局：左边「所有项目」、每个项目一组，插件带的和 OhMyGame 自带的折叠在最下面（搜到时展开）；右边头部、「介绍 / 文件」两个页签（文件树加查看，Markdown 照读，别的文本原样，不是文本的说不能预览）和「信息」（用于、来源、只给 Claude Code 的标出来）。删除只在这台电脑上、先确认；插件的 Skill 只能看，有「打开插件」。引擎：`skill_list --everywhere` 加上每个认得的项目自己的 Skill，新条目 `skill_show`（`SKILL.md` 或一个列出的文件，最多 512 KB，带 NUL 的不当文本）。CSS 从 OhMyGame 同一个提交（375a53f61）照抄 `skills.css` 用到的规则，只多不少。没做：改范围（全局和项目之间搬）、在文件夹中显示、市场的更新提示（任务 6 的市场接上再看）。看过：深浅色、手机、中文；web-flows 59 步全过（侧边栏顺序加了 `skills`）；页面的流程留给任务 10。
- [x] **6. 发现**：市场和 GitHub 社区的 Skill（读市场的索引，离线时说清楚），装到全局或选一个项目。 2026-12-05 完成：新条目 `skill_market`（`omg skill market`）：验过签名的 Skill 和合集，封面、动图换成市场自己主机上的地址（别的主机丢掉），列出装过的 id；读不到时用存的（`saved`），`skills.url` 为 `off` 时说关了。社区的 Skill（带 `ohmygame-skill` 标签的 GitHub 仓库）本来就在同一个索引里。技能页加「发现」和「添加」，照旧版：分类筛选、合集和 Skill 的封面卡片、浮层里看介绍和包含的 Skill、「安装 / 安装合集」菜单（所有项目或一个项目）、同名先问替换；装完转到「已安装」选中它。合集里主 Skill 已经带上的链接 Skill 不再重装（真市场上第一次试时撞上「已存在」，改了）。「添加」填 GitHub 地址或这台电脑上的文件夹、ZIP，先预览再装。真市场（13 个 Skill、2 个合集）在临时目录里看过、装过 Game Studio 合集；深浅色、手机、中文截图看过。测试：skills（列表、封面地址、装过的 id、离线用存的、关掉）。没做：浮层里 ← → 翻、市场的更新提示。
- [x] **7. 从对话存成 Skill**：对话里「存成 Skill」，存到项目或全局，存之前能看能改。 2026-12-05 完成：`/` 菜单第一项是 Next 自己的「存成技能」（Agent 没有命令时也有），输入框上带标记，可以写要留下什么；`chat_send` 的 `skill` 附英文说明让 Agent 写 `.agents/skills/<名>/SKILL.md`，用户那条记 `skill`。这一轮结束后引擎比较前后的 `SKILL.md`，新的或改过的加一条 `skill` 项（`chat show` 里也有），对话里一行「存成技能 X」带「查看」（技能页选中它）和「给所有项目用」。新条目 `skill_move`（`omg skill move --to global|project`），技能页项目 Skill 的菜单里也有。和计划不同：不是存之前弹窗改，而是发之前写要留下什么、存好后在技能页看，改就接着在对话里说，少一步；画布的「存成风格技能」和从页面把所有项目的挪进一个项目没做。假 Claude Code、假 Codex 端到端测（存成、`chat show`、普通消息不加、挪到全局），`skill_move` 测冲突、替换、挪回、记录跟着走；亮暗、手机、中文看过。
- [x] **8. 发布**：`omg skill publish` 照旧版（GitHub 上的 topic 和 Release，`publisher/name`），界面有按钮；只用假服务测，不对真 GitHub、真市场跑。 2026-12-05 完成：Next 原来没有 GitHub 登录，新加 `github/`：设备码登录（旧版插件发布的同一个 OAuth App，`public_repo`），令牌存在引擎目录的机密里；`omg github login [--background]|status|logout`（`--wait` 是 CLI 自己的参数，所以默认等、`--background` 立刻返回码）。`skill_publish` 照旧版 `skill-github.ts` 搬：一个发到 `<账号>/<名>`，几个发成合集（`--repository`、`--title`、`--description`、`--cover`），topic、内容哈希的 Release、没变不发、删掉的文件跟着删、同名别的仓库不动；只发自己的（来源不是 `market:`、`github:`），发之前按市场的规则查名字、说明、大小和对旁边 Skill 的链接；是 `public`，先给预览。技能页自己的 Skill 菜单里「发布到发现」，弹窗照旧版（登录、码、勾选合集、仓库、标题、简介、封面、发好后在 GitHub 查看）。`test/fixtures/fake-github.ts` 是本地端口上的假 GitHub，测一个、再发没变、改了再发、同名仓库、令牌失效退出、合集带 README 和封面、链接要一起发、不是自己的不发；`web-shots` 加 `OMG_SHOTS_GITHUB`（`signed-in` 预先登录），打开的弹窗里点文字只点弹窗里的。亮暗、手机、中文看过。没有对真 GitHub 发过。
- [x] **9. Token**：Skill 每轮都算 token：量自带的 `ohmygame` 和多装几个 Skill 时每轮多多少，定 Skill 写多长、什么时候装到项目而不是全局，记进决定。 2026-12-05 完成：`experiments/skill-tokens.ts` 让真 Claude Code、Codex 在临时目录各答一句话（Codex 用只放了 auth.json 的临时 CODEX_HOME，Claude Code 的项目记录事后删掉），读输入 token：自带的 `ohmygame` 每步 +85（Claude Code）、+142（Codex）；每个 110 字符说明的 Skill +55、+44，每个 1,000 字符的 +317、+241；两次基线差 40 内。正文用到才读。定下：说明一两句、300 字符内；细节放正文和旁边的文件；只对一个游戏有用的装到项目；写进决定和 `docs/skills.zh-CN.md`「写多长」，对话里「存成技能」给 Agent 的说明加了 300 字符的上限。Pi 没量（要模型的 key）。
- [x] **10. 验收**：`web-flows.ts`：发现、装、看、存成、卸载（深色、浅色、手机）。 2026-12-05 完成：`test/fakes.ts` 加 `fakeSkillsMarket`（自己的密钥签名的 v2 索引：dash，和 juice 链接 feel 组成的合集 Arcade kit），web-flows 用它（`OMG_SKILLS_URL`、`OMG_SKILLS_KEYS`），不碰真市场。两步：发现列出 Skill 和合集，dash 装给所有项目，合集装进项目（连带链接的），已安装里看介绍和文件；对话「存成技能」存进项目，那一行「给所有项目用」挪过去、「查看」打开技能页，删除拿掉。测试的假 Agent 认「存成技能」的说明，写 `level-tips`。61 步全过，亮暗、手机看过。发布没进 web-flows：`web-shots` 的 `OMG_SHOTS_GITHUB` 和 skills 测试覆盖了。
- [x] **11. 回顾**。 2026-12-05 完成：[回顾](retros.zh-CN.md#m272026-12-05)，GitHub 登录记进决定，对照表里 Skill 改成「有」；M28 的任务见下。

### M28 任务

照[大块的设计](foundation.zh-CN.md)「插件」一节。目标：在 Next 里让 Agent 做出一个插件并发布。旧版（只读）有插件构建器、GitHub 发布、`ohmygame-plugins` 索引和镜像，先读它们再定 Next 的写法；放宽的地方（`uses`、项目文件夹、任意 https）和留着的（密钥不进插件、沙箱页面、装前列出）照设计。

- [x] **1. 读旧版的插件生态**：插件构建器（草稿、阶段、界面）、`plugin-github.ts` 的发布、`ohmygame-plugins` 仓库的索引格式、Release、镜像和签名、应用里的锁文件，发现页怎么读索引。写进 `docs/research/plugin-ecosystem.zh-CN.md`，定 Next 读哪种索引、插件仓库的约定（topic、Release 资产）、和 Next 清单的差别怎么办。 2026-12-05 完成：[研究](research/plugin-ecosystem.zh-CN.md)。旧版的索引由 `ohmygame-plugins` 的任务搜 `ohmygame-plugin` topic、镜像、签名，应用读 v2 索引；Next 照这个形状读自己的索引（topic `ohmygame-next-plugin`、单独的公钥、`plugins.url` 默认关着，索引任务要维护者在 `ohmygame-plugins` 里加）；发布照 `plugin-github.ts`，Release 带 `.tar.gz`，不要 npm；作者工具就是 `omg plugin new|check|dev`；页面组件依赖 npm 上的 `@ohmygame/plugin-ui`（2.39.0），只用样式和组件、桥用 Next 自己的；插件项目是一种项目；不做多索引、打分、锁文件、版本并排。
- [x] **2. 域名只绑在密钥上**：清单的密钥写成 `{ about, hosts }`，只填进发往这些主机的请求；不带密钥的 `host.fetch` 能去任意 https，安装预览只说「会联网」。旧写法（字符串的密钥加 `network`）照[兼容](compatibility.md)在读的地方迁移，标上何时删；自带插件改成新写法。测试：密钥不进别的主机、旧清单还能装。 2026-12-05 完成：`secrets` 写成 `{ about, hosts }`，`network` 不要了；`host.fetch` 能去任何 https（本机 http），用到的密钥只有地址的主机在它的 `hosts` 里才发，重定向到别处照跟但不带密钥。旧写法在 `readManifest` 里迁移（每个密钥当作发往 `network` 的全部），标着 Next 第一次发布前删。13 个自带插件改成新写法、各升一个小版本（下载结果的 CDN 不再列）。预览和插件页说「会联网」，每个密钥后面写「只发往 …」；更新说哪个密钥新发往哪里。测试：密钥不进别的主机、重定向不带、不带密钥去任意主机、旧清单装上能用并能更新。
- [x] **3. `uses` 和 `host.call`**：清单列出插件代码和页面要调的条目（包括引擎的），装的时候列出来；插件代码 `host.call(entry, input)`，页面也能调声明过的。只读的直接调；写的只在当前项目；花钱和对外的走确认卡（在页面里弹，在对话里问人）。没声明的拒绝。端到端测试。 2026-12-05 完成：清单的 `uses` 列条目名字，安装预览、插件页（「使用这些命令」）、更新（「Now calls」）都列出命令。`host.call` 和页面同一套规则：只能调自己的和 `uses` 里的；只读直接跑；写的只能是项目里的，在这次调用的项目里跑，改项目以外的拒绝；比插件自己的条目说的更多的（读写条目去花钱、公开发布、要先确认的）要人点头：插件代码在来源对话里弹确认卡，不在对话里拒绝；页面在页面上弹确认框。`paid` 的条目调花钱的不再问。模块多了 `ask`（在对话里问人）。测试：引擎端到端（各种风险、对话里同意和拒绝、没声明的、不存在的、项目外的写），网页流程里面板调用用到的条目、花钱前弹框、取消和允许。
- [x] **4. 项目文件夹**：在项目里跑的条目，插件进程能读写这个项目的文件夹（Node 的权限模型加上这一个），别的还是只读自己的文件夹；要文件路径的库能用。测试读写和越界。 2026-12-05 完成：权限在进程起来时定，所以一个插件在项目外一个进程、每个项目各一个（`PluginProcesses`），项目的进程多了这个项目真实路径的读写；各自闲 60 秒停。测试：用 `node:fs` 读项目文件、建文件夹写回；项目外读写、自己建链接都被拒；项目外的进程读不了项目。Node 的限制：项目里已有的、指向外面的链接会被跟过去，写进了文档和测试（Node 修了测试会提醒）。
- [x] **5. 页面组件**：给插件页面一份 OhMyGame 的样式和几个组件（按钮、输入框、列表、空状态），不自己写样式也像 OhMyGame，深浅色跟着；文档给例子。照旧版的 `plugin-ui.css` 看要什么。 2026-12-05 完成：依赖 npm 上的 `@ohmygame/plugin-ui` 2.39.0（网页的开发依赖），不重写。页面照旧版写 `/_ohmygame/plugin-ui.css` 和 `/_ohmygame/ui/1/index.js` 两行，网页把它们换成内联的样式（放进 CSS layer，Next 的颜色变量和页面自己的样式盖过它）和打成一个模块的组件（Vite 插件 `virtual:plugin-ui`，约 100 KB，只有写了的页面才加载）；框架的根上标 `data-appearance`，组件的深浅色跟着。组件引的旧版桥换成 Next 的（`src/plugin-kit/bridge.ts`）：`omg-command-button` 跑条目（规则同 `host.call`），读项目文件的没有，会说。文档有例子；网页流程里 notes 插件的设置页用这些组件，点按钮跑条目，深浅色截图。后续：设置分区和首页卡片的框高度固定（420、240），长页面要在框里滚。
- [x] **6. 索引和发现**：照任务 1 定的格式读 GitHub 上的插件索引（验签，读不到用存的），国内走镜像的地址；插件页「发现」列出索引里的插件，不只自带的；装、更新从 Release 下载并核对。假索引测，不碰真索引的写接口。 2026-12-05 完成：`src/plugins/market.ts` 读旧版 v2 形状的索引（指针按摘要指向索引，每个 id 只留验过签的最新版本，名字、仓库主人和 id 对得上），存在 `plugins-index.json`，半小时内不重读，读不到用存的（`saved`）；图标读索引时取来存成 data: 地址（只取索引主机上的）。设置 `plugins.url`（默认关，等维护者在 `ohmygame-plugins` 里起 Next 的索引任务）、`plugins.download`（auto 按时区先镜像或先 GitHub、mirror、github）。新条目 `plugin_market`；`omg plugin add owner/name` 先查索引，从镜像或 GitHub 下载，大小、sha256 对上签名才装，来源记 `market:<id>`，`plugin update` 和插件列表的更新提示照索引；索引来的和别处来的同名插件不互相替换（conflict，先 remove）。插件页「发现」把索引里没装的插件和自带的一起分组列出，浮层显示仓库、密钥和主机、调用的条目；窄屏浮层的按钮挪到名字下面（自带插件的浮层在手机上原来也挤成一列）。测试：plugins「the plugin index」（列出、镜像失败换 GitHub 的顺序、篡改的包装不上、更新、和自带 openai 冲突、离线用存的、关掉）；web-flows 从假索引装 ada/tint（深浅色、手机截图看过）。没做：真索引（要维护者起任务、生成 Next 的市场钥匙，`KEYS` 现在是空的）、星数排序和推荐。
- [x] **7. `omg plugin new|check|dev`**：`new` 搭一个最小插件（清单、一个条目、一个页面、一个 Skill 可选）；`check` 查清单、条目的 schema、页面文件、`uses`，试跑每个条目的例子；`dev` 把文件夹链接装上，改了就重载。Agent 和命令行都能用；测试。 2026-12-05 完成：三个条目 `plugin_new`、`plugin_check`、`plugin_dev`。`new` 写清单、`entries.mjs`（一个只读条目带例子）、README、`.gitignore`，`--page` 用 OhMyGame 组件的项目面板，`--skill` 一个 Skill（`src/plugins/scaffold.ts`）。条目多了可选的 `examples`；`check` 查清单引用的文件、导出的条目（重名）、`uses`、`web.build`、大小（同一份文件列表留给任务 8 打包），例子对 schema 校验，只读的真跑（项目条目在当前项目里跑），有问题列全、退出码 2。`dev` 用链接装（`plugins.json` 记 `dev: true`），`fs.watch` 递归盯着，存后 200 ms 重载并更新版本，发新事件 `plugin.changed`；网页的插件面板、页面列表、插件页收到就重读（`onNewEvents` 只听新的，不重放旧事件）；引擎重启后接着盯；`remove` 只拆链接。测试：plugins「working on a plugin」（新建→检查→链接→改条目和版本→重启后再改→拆掉留文件夹；各种问题一次列全、写的不跑、项目条目在项目里跑；自带的 17 个插件都过 check）；web-flows 用真 `omg` 新建带面板的插件、`dev` 链接、点按钮、改 HTML 后面板跟着变；真 CLI 在临时目录跑过 new 和 check（例子不对时退出码 2）。
- [x] **8. `omg plugin publish`**：用 M27 的 GitHub 登录，照旧版：仓库、`ohmygame-plugin` topic、版本号的 Release 带打好的包；同一个版本再发拒绝。只用假 GitHub 测。 2026-12-05 完成：`src/plugins/publish.ts`，topic 用任务 1 定的 `ohmygame-next-plugin`（不是旧版的）。先跑 `check` 那一套，有问题不碰 GitHub；仓库 `<login>/<name>`（`--repository` 可换），已有的仓库顶上的 `omg-plugin.json` 名字对得上才算这个插件的；先查 `v<version>` 标签，有就拒绝（Release 建了、包没传上的补传）；文件提交照 Skill 发布的做法，这部分抽成 `github/commit.ts` 两边共用；Release 上传 `<name>-<version>.tar.gz`（GitHub 客户端加了 `upload`）。假 GitHub 加了 Release 的 id、上传地址、附件和不登录就能下的 Release，所以测试能「发布 → `omg plugin add Octo/tinter` 装回来」走一遍。测试：plugins「publish puts…」（没登录、预览、发布内容和 topic、同版本拒绝、有问题不发、新版本删掉不要的文件、补传、从 GitHub 装回来、别人的同名仓库不动）。
- [x] **9. 插件项目**：一种项目，打开就是插件构建器：左边对话（Agent 带着写插件的 Skill），右边清单表单、条目试跑（表单从 schema 生成）、页面预览、发布。照旧版构建器的布局，先出草图再做。 2026-12-05 完成：`omg new --kind plugin`（首页第四张卡）建插件项目，`ohmygame.json` 记 `"plugin": "plugin"`，插件搭在 `plugin/`，带 `ohmygame-plugin` Skill（`pluginSkill()`，例子就是 `new` 写的文件）和 AGENTS.md 说明；`project_plugin` 说插件在哪、装上没有。网页的「插件」面板（`plugin-builder.tsx`）：布局照插件页（草图在代码里定：头上检查、使用、发布；命令带从 schema 生成的试跑表；页面预览；旁边权限、密钥、来源），保存后跟着 `plugin.changed` 刷新；第一次打开换成「对话 + 插件」的布局，不继承别的项目，不显示分享。清单不做表单：Agent 改文件比表单直接，头上只显示。顺手修了 `load()` 在 `catalog.changed` 之后才登记插件、页面偶尔说「没有页面」的竞争。测试：引擎测试建插件项目、检查、链接、读页面；`web-flows.ts` 从首页建插件项目、试跑命令、检查、发布要登录（深色、浅色、手机）。
- [x] **10. TapTap Maker**：M24 任务 16 定的，M28 做完再重写：条目包 Maker 的工具、带 Skill、外部预览。先看任务 2–4 之后还缺什么；要 Maker 账号、跑 Maker 的程序的部分交给维护者真机验，Next 这边用假的测。 2026-12-05 完成：自带插件 [`plugins/taptap-maker/`](../plugins/taptap-maker/)（[说明](plugins.zh-CN.md#起程序)）。照旧版用 Maker 自己的命令行 `@taptap/maker` 0.0.39：`prepare` 从 npm 下载并核对 sha512、建 Python 环境装 Lua 检查；`sign-in`、`projects`、`create`、`connect`（Maker 的 `init`，中途停了再跑接着做）、`preview`（Maker Runtime 自己的窗口）、`tools`/`tool`/`publish`（Maker 的 MCP 工具，构建等三个拿给别人看的走 `public`）；面板三步加预览，两个 Skill。「游戏」标签对 Maker 游戏说在单独窗口里跑、按钮打开面板，标题栏不显示发布。任务 2–4 之后还缺的，引擎补了：`programs` 的 `@node`（跑 Next 的 Node）和 `@data/`（插件下载的程序），`host.run` 的 `progress: false` 和分开的 `stdout`、`stderr`（Maker 的输出可能带令牌），`host.mcp`（插件和 stdio 的 MCP 服务器对话，引擎管起停），插件条目能是 `public`（引擎替它写确认文字）；插件页面拿到 `<html lang>`。测试：假的 Maker 命令行（`test/fixtures/fake-maker.mjs`）走准备好之后的全程，失败和登录的输出里的令牌不出现；下载包的核对；`@node`、`@data/`、分开的输出；`web-flows.ts` 走面板的步骤、预览和「游戏」标签（深色、浅色、手机）。真 Maker（账号、下载、Runtime、构建）交给维护者：[真机清单](real-device.zh-CN.md)第 20 行。没做：新建项目时选「Maker 游戏」（先建通用项目再在面板里连）、发消息前检查连没连上。
- [x] **11. 验收**：真 Agent（临时目录里的 Claude Code）在插件项目里做出一个插件（一个条目加一个页面），`check` 过、`dev` 装上能用、发布到假 GitHub；`web-flows.ts` 走插件项目和发现（深色、浅色、手机）。 2026-12-05 完成：新脚本 `experiments/plugin-project.ts`：临时引擎目录、这台电脑的 Claude Code（2.1.337）、假 GitHub；`omg new --kind plugin`，一句话要一个配色插件（`palette` 条目，3–8 个颜色、同一个 seed 同样的颜色，带例子；页面画色块、换一组的按钮），它问的都答是。之后脚本自己查：`check` 过（Agent 写了两个例子都跑过），`dev` 装上，同一个 seed 两次一样，页面调这个条目；发到假 GitHub 再 `plugin add Octo/swatches` 装回来答得一样；插件面板里试跑、页面预览（深色、浅色、手机）。最后一次 127 秒、0.66 美元、35 步、3 个确认。走了五次，前四次停在脚本自己（`chat send` 默认 45 秒就转成任务；同步调用堵住了同进程的假 GitHub；`plugin ui` 的 HTML 在 `--json` 里；登录没等完就跳页），插件本身每次都做对了。验收里看出并改了：Agent 不知道页面组件怎么用，跑去翻 Next 的源码和 `node_modules`（13 个确认、1.04 美元），写插件的 Skill 的「页面」一节重写成组件和属性的清单、事件、调用、怎么试页面，测试核对它提到的组件都在 `@ohmygame/plugin-ui` 里，之后降到 3 个确认；插件项目以后再打开，对话的提示也是插件的；TapTap Maker 面板的颜色和步骤状态写错了值（`success`/`danger`/`upcoming`）。留给 M29：Agent 还会找一次 Next 的源码；它看不到页面在 OhMyGame 组件下画出来的样子（自己的无头浏览器载不了组件），要一个给插件页面截图的命令。`web-flows.ts` 64 步全过。
- [x] **12. 回顾**。 2026-12-05 完成：[回顾](retros.zh-CN.md#m282026-12-05)，插件生态记进决定，对照表里插件构建器改成「有」；M29 的任务见下。

### M29 任务

照[大块的设计](foundation.zh-CN.md)「订阅」一节。目标：只登录 OhMyGame 就能用。云端的中转已经有了（2026-12-05 读 `ohmygame-cloud`）：带账号令牌 `POST /api/credential` 换出 NewAPI 中转的地址（`https://api.ohmygame.ai/v1`）和一个 `sk-` key，余额和 30 天用量在 `GET /api/usage`，免费的 3D 额度在 `/v1/cloud/*`。先读它们再定写法；只对假中转测，花真额度的交给维护者。

- [x] **1. 插件页面截图**（M28 留下的）：一个条目把插件的页面在 OhMyGame 的组件和颜色下画出来存成 PNG（深色、浅色，能给尺寸），Agent 能看到自己写的页面长什么样；写插件的 Skill 说怎么用，也说清楚不用读 Next 的源码。测试。 2026-12-06 完成：`omg plugin shot <插件>`（条目 `plugin_shot`，只读）：引擎用无头浏览器以 `omg open` 的一次性码登录网页，打开只放这一个页面的 `/shot/plugin/<名>/<页>`（在项目里跑带上项目，页面的调用在项目里跑），等框架加载完、页面没有在等的调用（框架上标 `data-calls`）再截，深浅色各一张（`--appearance`、`--width` 默认 480、`--height`、`--language`、`--out`），存进项目的 `.ohmygame/shots/` 或引擎目录的 `shots/`；同时列出页面上的脚本错误和失败的调用（页面的调用失败时网页也打到控制台）。一次约 2 秒。写插件的 Skill 和插件文档说了怎么用，Skill 也写明别去找 Next 的源码和 `node_modules`。测试：没有的页面不开浏览器就报；`web-flows.ts` 在项目里截 tinter（两张、在项目里、没有问题），再给页面加一个脚本错误和一个没声明的调用，截图报出这两条。64 步全过。
- [x] **2. 读中转**：云端（只读）的 `/api/credential`、`/api/usage`、免费云端模型的接口，NewAPI 中转提供的格式（Chat Completions、Responses、Anthropic Messages、模型列表、图片），旧版怎么用它们。写进 `docs/research/subscription.zh-CN.md`，定网关的地址、本机怎么认、换出的 key 存哪、模型列表从哪来、三个 Agent 各怎么指过来。 2026-12-06 完成：[研究](research/subscription.zh-CN.md)。中转是 New API（`api.ohmygame.ai`），`POST /api/credential` 换出的是同一个账号长期的 `sk-` key，余额和用量在 `/api/usage`；旧版 2026-09 前用它给内嵌的 Pi 登记 `ohmygame` 服务商（`openai-responses`，只留 Pi 认得的模型、价格记 0）、出图。定下：网关是引擎上的 `/gateway/v1/*`（只听本机，认引擎发的本机 key，换上中转的 key，流式原样转，401 重换一次）；Pi 用 `models.json` 的 `ohmygame`；Claude Code 用 `ANTHROPIC_BASE_URL`、Codex 用 `-c model_providers`，只在对话选了额度时给；引擎端口每次不同，终端里的 Agent 用启动器、不改它们的配置；`omg gen` 先做图片和免费 3D，视频不做。真中转开着哪些模型、新账号有没有赠送额度要维护者答。
- [x] **3. 网关**：引擎上的网关（只认本机和引擎发的本机 key），转发时换上账号换出的 key（存在机密里，中转不认时重换一次），流式原样转；账号令牌和中转的 key 不进 Agent、配置文件、日志。假中转测三种格式、流式、换 key、没登录。 2026-12-06 完成：`src/gateway.ts`。引擎地址上的 `/gateway/v1/*` 原样转给中转（方法、路径、查询、请求体；流式一块一块转回，调用方断了就断上游；去掉进来的认证、cookie 等头），认的是引擎自己的令牌（`Bearer` 或 `x-api-key`），所以不用另发本机 key：引擎起的 Agent 和 `omg` 本来就有它，它和端口同生同灭。中转的 key 第一次用时用账号在云端换（`/api/credential`，地址要 https），存成机密 `relay.json`（记着云端和账号，换了不算），中转答 401 时重换一次；退出登录时删（`Account.onSignOut`）。中转的错误（额度不足的 403 等）原样回去；没登录、云端不通时用 OpenAI 和 Anthropic 都能读的错误形状。新条目 `gateway_status`（`omg gateway`）：网关地址和模型列表（缓存 5 分钟）。流式回答期间引擎不算闲着。测试 `test/gateway.test.ts`：假云端加了 `/api/credential` 和中转（`/relay/v1`：模型、三种格式的流式和整段、换 key、额度不足），没登录、错的令牌、三种格式、只换一次、重启后不再换、输出里没有 key、退出登录删掉。
- [x] **4. Pi 用账号额度**：服务商页有「OhMyGame」一项（登录了就能用，显示余额）；Pi 的配置里一个 `ohmygame` 服务商指向网关，模型照中转的列表；没别的 key 时默认它。真 Pi 对假中转测。 2026-12-06 完成：登录了，引擎就把中转的聊天模型（去掉出图、视频、语音、向量的）写进 Pi 的 `models.json` 的 `ohmygame` 服务商：`baseUrl` 是这次引擎的网关（每次启动重写），`api` 用 `openai-completions`（New API 最稳的一种，研究里说 `/v1/responses` 在一些渠道上有问题），`apiKey` 是 `$OMG_GATEWAY_KEY`，Pi 起的时候从引擎的 endpoint 文件读令牌放进环境，文件里没有令牌。换账号、退出登录时跟着改（`Account.onChange`），读不到中转时留着上次的模型；变了就发新事件 `providers.changed`，等着的 Pi 对话重开。别的 key 都没有时 Pi 自己从第一个开始。`omg providers` 第一行说 OhMyGame 的模型；服务商页最上面一行「OhMyGame」：没登录是「登录」按钮，登录了说几个模型、已连接（余额等任务 7）。doctor 的「没有 key」把它算进去。测试：真 Pi 对着假中转（假中转把聊天交给 `fakeModel`）在没有 key 时用 `ohmygame/gpt-5.1` 答话，中转只见到账号的 key、没见过引擎的令牌，退出登录后服务商没了；网关测试多了「同时问两次模型只问一次」；`web-flows.ts` 服务商页没登录和登录后两种（深色、浅色）。顺带：假云端的 `seen` 不再记中转的请求；网关只在退出登录时删 key（假的 secret-tool 只存一份，换账号时删会删掉账号的登录）。真中转交给维护者：[真机清单](real-device.zh-CN.md)第 21 行。
- [x] **5. Claude Code 和 Codex 用账号额度**：对话的 Agent 菜单能选用 OhMyGame 额度（Claude Code 用自定义地址，Codex 用自定义服务商指向网关），不改人自己的配置；`omg setup` 能把终端里的 Agent 配过来（先说改哪个文件，能撤销）。假 Agent 测环境和配置，真 Claude Code、Codex 对假中转各跑一句。 2026-12-06 完成：对话里，登录了的话 Claude Code 的模型菜单在它自己的后面多出中转的 Claude 模型（`ohmygame/<id>`，走 Messages），Codex 多出别的（走 Responses），都从 Pi 的 OhMyGame 服务商读，账号一变就清掉模型缓存。选了这种模型：Claude Code 起的时候 `ANTHROPIC_BASE_URL` 指网关、`ANTHROPIC_AUTH_TOKEN` 是引擎令牌、去掉人自己的 `ANTHROPIC_API_KEY`、小模型也用同一个（中转未必有 Haiku）；Codex 用 `-c` 加一个只在这个进程里的 `ohmygame` 服务商，key 从环境变量读，人的 `config.toml` 不动。在自己的模型和 OhMyGame 的之间换，Agent 重起（环境不同）。终端：`omg setup` 不改配置（端口每次变），改成启动器 `omg claude` 和 `omg codex`：确保引擎在跑，从 `gateway_status`（多了 `chat` 一项）挑第一个合适的模型或 `--model`，设好环境或 `-c` 再起 Agent，后面的参数原样给它，退出码原样回来；跑着的时候每 4 分钟碰一下引擎，免得它闲着自己停了。测试：假 Claude Code、Codex 在对话里拿到的参数和环境、换模型重起；CLI 用假 Agent 真的经网关问假中转（中转只见到账号的 key，没见过令牌），没登录时说 `omg login`。真 Claude Code 2.1.337 和 Codex 0.172.0 在临时目录里（`CLAUDE_CONFIG_DIR`、`CODEX_HOME` 都在里面）经 `omg claude -p`、`omg codex exec` 对假中转各答了一句；为此假中转的 Messages 和 Responses 流补全了事件。真中转交给维护者：[真机清单](real-device.zh-CN.md)第 21 行。
- [x] **6. `omg gen` 用账号额度**：「OhMyGame」媒体服务商：中转能出的图片，云端免费额度的 3D（照旧版的 `cloud-models.ts`）；确认里说花的是账号额度。假云端测。 2026-12-06 完成：登录了，引擎往目录里放两个条目（一组，跟着账号换，退出登录就拿掉）：`ohmygame image`（中转模型里画图的那些，走 `/v1/images/generations`，有参考图走 `/v1/images/edits`；`1:1`、`3:2`、`2:3` 换成 OpenAI 的尺寸），`ohmygame 3d`（云端 `/v1/cloud/catalog` 里今天还能用的 3D 模型，照旧版 `cloud-models.ts`：先看 `/v1/me/quotas`，用完了直接说、不建任务；建任务带 `Idempotency-Key`，丢了回答用同一个 key 再建一次；按云端说的间隔问，1 秒到 1 分钟；下载 GLB 查头）。确认里说「花你 OhMyGame 账号的额度」或「免费：今天还剩 N 次」；中转说额度不足时说去 account.ohmygame.ai 充值（`relayError`，任务 7 给对话用）。没 Codex 时默认不再是跑不了的 Codex Image。`omg gen` 没有模型时提示登录。网关多了 `relay()` 和 `cloud()` 两个带账号的请求。顺带：`omg codex image` 仍是引擎的命令（`omg codex` 启动器让开目录里 `codex` 下的命令）。测试：假云端加了画图、edits（表单）和免费 3D（任务、轮询、结果、额度）；登录前没有、登录后 `omg models` 列出来、出图、带参考图、额度用完、3D 不收提示词、做出 GLB、今天用完不建任务、退出登录后没了。视频没做（要中转分支的上传），记在[对照表](parity.zh-CN.md)。
- [x] **7. 余额和用量**：设置「账户」里显示余额和 30 天用量（照旧版的用量页），`omg account usage`；额度用完时对话和生成说清楚，给充值的链接。 2026-12-06 完成：新条目 `omg account usage`（`account_usage`）读云端的 `/api/usage`：余额、近 30 天花了多少、多少次请求，下面每页 20 条（时间、模型、输入输出 token、花费），多于一页说用 `--page`，最后一行是充值地址。设置「账户」在头像下面多一组「额度」：余额（大一号）、近 30 天花费和次数、最近 5 次请求，右上「充值」打开 account.ohmygame.ai；服务商页 OhMyGame 那一行加「剩 $x」。额度用完：网关把中转的 403 额度不足换成「你的 OhMyGame 额度用完了，去 account.ohmygame.ai 充值」（OpenAI 和 Anthropic 都认的错误格式），所以 Pi、Claude Code、Codex 在对话里都照这句说；`omg gen` 的图片也说这句（任务 6 的 `relayError`）。金额：一分以上两位小数，更小的四位（一次请求常常不到一分）。测试：假云端加了 `/api/usage`；用量的文字、翻页、两种格式的额度用完、Pi 对话里额度用完的话；`web-flows.ts` 账户页的额度（深色、浅色、手机）和服务商行的余额。顺带：`<a>` 做的按钮不再是浏览器的链接蓝；Claude Code 走网关时 Opus、Sonnet、Haiku 三档默认模型都设成选的那个（继承来的别的档位中转未必有）；测试前先把模型商的 key、地址、模型变量从环境里拿掉（`test/hermetic.ts`）：从 Agent 里起的会话带着它自己的 `ANTHROPIC_BASE_URL` 和令牌，假 Agent 曾经拿它真发了一次请求。
- [x] **8. 验收**：干净的目录、只登录 OhMyGame（假云端加假中转）、不填任何 key，从首页做出能玩的游戏（照 `first-game.ts`）；`web-flows.ts` 走登录后的服务商页、对话用额度、用量（深色、浅色、手机）。 2026-12-06 完成：`experiments/first-game.ts` 加了 `--account`：同样干净的用户目录和引擎目录、只有随包的 Pi，环境里模型商的 key、地址、模型变量都拿掉，一个 key 也不填，只连假登录和假云端（假中转把聊天交给 `fakeModel`）。首页提示「Pi 还要一个模型才能对话」，里面「登录」「填密钥」两个按钮；点登录、填邮箱和验证码，账号的模型一到 Pi 那里提示就消失（首页的诊断跟着 `providers.changed` 再查一次），诊断的 Agents 通过，`omg providers` 第一行是账号的模型；首页点 Web Game、发一句话，Pi 经引擎的网关、用账号的 key 让假中转答话，写出游戏、项目改名 Dodge，游戏页方向键能移；设置「账户」的额度有余额；Pi 的文件里没有中转的 key 也没有引擎的令牌。不带 `--account` 的原样也过。截图：首页没模型（深色、浅色、手机）、登录后、游戏、额度。服务商页登录后和用量（深色、浅色、手机）在 `web-flows.ts` 里（任务 4、7），65 步都过。验收中改的：首页提示原来只说填 key，现在先给登录（引擎的诊断、Pi 没模型时的话、两种语言都改）；手机上两个按钮挤窄了文字，改成按钮换到文字下面。
- [x] **9. 回顾**。 2026-12-06 完成：[回顾](retros.zh-CN.md#m292026-12-06)，订阅做完时补进决定，对照表里「让 Agent 做游戏」「账号」「设置 › 服务商」改了；M30 的任务见下。

### M30 任务

目标：天天写代码、聊天的人不觉得比旧版少。对照表里「对话的细节」和「项目页布局」剩下的，加上 MCP 连接（Pi 随 Next 带着以后，旧版的「MCP 连接」又有用了）。旧版（只读）都有，先读再定写法；三个 Agent 能做的不一样的地方，照各自的能力做，做不到的在界面上说清楚。

- [x] **1. 读旧版**：对话的编辑已发消息、从某条重来（分支）、`/later` 定时发；代码面板的高亮（用的什么库、多大）、Git 改动、新建改名删除文件、在编辑器里打开；设置的「MCP 连接」怎么存、怎么交给 Agent。再查三个 Agent 各自能不能回到某一条（Claude Code 的 resume 到某条、Codex 的 thread 回滚、Pi 的分支）、Pi 能不能接 MCP。写进 `docs/research/chat-code.zh-CN.md`，定 Next 每一项的做法。 2026-12-06 完成：见[对话和代码](research/chat-code.zh-CN.md)。三个 Agent 都能回到某一条（Pi `fork`、Claude Code `--resume-session-at` + `--fork-session`、Codex `thread/fork`），任何一条都能改；Pi 1.8.0 自带 MCP，读引擎自己的 `pi/mcp.json`；高亮照旧版用 Prism（约 25 KB）；删除进项目的「最近删除」能撤销。
- [x] **2. 编辑和重来**：已发的消息能改了重发、从某条重来；之后的轮次收起来（照旧版），文件改动跟着撤回到那一条之前（用 M9 的撤销）。三个 Agent 各按自己的能力；做不到的说清楚。`omg chat` 也能用。测试三个假 Agent。 2026-12-06 完成：`chat_edit`（`omg chat edit <条> [文字]`，`--conflicts`）回到任何一条已发的消息，之后的收成「之前的版本」（`rewound` 条目，记录不删），之后各轮改的文件从新到旧撤回；`chat_branch`（`omg chat branch`）把到某一轮为止的对话做成新对话。每轮记下 Agent 自己的位置（`{"turn"}` 行：Pi 是这轮第一条消息的 entry，Claude Code 是最后一条回复的 uuid，Codex 是 turn id），Pi `fork`/`clone`、Claude Code `--resume-session-at` + `--fork-session`、Codex `thread/fork lastTurnId` 接着；记不到的（老对话、插进一轮里的消息）开新会话、把之前的对话交给它。网页：消息下复制、编辑、从这里重新发送，回复下「分支到新对话」，文件被改过时问保留还是覆盖。测试三个假 Agent 加真 Pi；web-flows 66 步。真 Claude Code 留给任务 8。
- [x] **3. 定时发**：照旧版 `/later`：定一个时间或「额度恢复后」发；对话里看得到、能改能取消；引擎没开着时到点了怎么办照旧版。测试。 2026-12-06 完成：`chat_later`（`omg chat later <时间> [文字]`、对话里 `/later`，`/` 菜单里也有）：30m、2h、1d、02:30（只写数字按小时），或 `limit`（Claude Code 的 `rate_limit_event`、Codex 的 `account/rateLimits/updated` 报的额度恢复时间加 30 秒；没报就说清楚）；不写文字就是「Continue where you left off.」。存在引擎的 `chat-later.json`，每 30 秒看一次，有没发的就不让引擎因空闲停下；引擎没开着时到点的下次启动标「已错过」，不自己发（照旧版）。`chat_unschedule` 拿掉；`chat_show` 和事件 `chat.later` 带着。网页照旧版：输入框上面一行行（时间、文字、编辑放回 `/later Nm …`、移除），只能发文字。项目改名后旧路径的定时消息到点时只记日志（少见，没做搬过去）。测试：对话测试（到点发、拿掉、错过、额度）、时间解析、额度解析、cli；web-flows 67 步。
- [x] **4. 代码高亮**：代码面板的文件带语法高亮，深浅色跟着；不让网页的包大太多（量一下前后），没认出来的语言照旧显示纯文本。 2026-12-06 完成：照旧版用 Prism 1.30.0，放进单独的 Worker（`code-highlight.worker.ts`），点开代码才载入：Worker 33.8 kB（压缩后 11.8 kB）；主包 710.7 → 711.7 kB（压缩后多 0.48 kB）。TypeScript、JSX、TSX、JSON、Markdown、Python、YAML、GDScript 加 Prism 自带的 HTML、CSS、JavaScript；超过 200 KB 和认不出的语言照旧纯文本，Worker 没回之前先显示纯文本。颜色用旧版复制过来的 `--syntax-*`，深浅色跟着。网页流程「Code」一步看 HTML 和 JS 的着色（浅色、深色）。
- [x] **5. 文件操作**：代码面板的文件树能新建文件和文件夹、改名、删除（删除先问，进系统废纸篓或能撤销，照旧版）、在编辑器里打开（本机；找到的编辑器照旧版的顺序）。只在项目里；条目给 Agent 和命令行也能用。测试越界。 2026-12-06 完成：条目 `file_new`、`file_rename`、`file_delete`、`file_restore`、`file_open`（`omg file …`；研究里写的 `files_*` 改成单数，和命令一致），在 `project/edit.ts`。只在项目里：`..`、经符号链接出去、`.ohmygame`、`.git`、`ohmygame.json` 都拒；改名不盖已有的。删除先问，进 `.ohmygame/trash/`，提示里能「撤销」，「更多 › 最近删除」7 天内能恢复（导出不带它）。本机「打开方式」照旧版：默认应用、在访达中显示、VS Code、Zed（macOS 用 `open -Ra` 找，别处看 PATH）、文本编辑；代码面板工具栏的按钮变成这个菜单，最后是「在新标签页打开」；别的设备照旧只有新标签页。文件树也列空文件夹（`project_files` 多了 `folders`）。命令行测试走一遍越界和恢复；网页流程加了一步（68 步），也抓到改名框再次聚焦会只选中一部分的毛病，改成只在打开时选中。
- [x] **6. Git 改动**：项目是 Git 仓库时，代码面板标出改过、新加的文件，点开看和上次提交的差异（用 M14 的逐行差异）；不是仓库就不显示。不替人提交。测试。 2026-12-06 完成：条目 `file_changes`、`file_diff`（`project/git.ts`），照旧版：`git diff --name-status`/`--numstat` 加 `ls-files --others`，没提交过就和空树比；项目在别的仓库里面不算（不显示上层的改动）；git 不带人的 `GIT_*` 环境、不加锁，测试确认没暂存任何东西。差异和对话里一轮的改动共用一套规则（`compareBytes`：1 MB、二进制、2000 行）和同一个网页组件（`diff-view.tsx`）。代码面板照旧版：仓库里才有「文件 | 更改 N」，更改能筛、点开看差异（标「自上次提交以来」或「首次提交之前」），手机上占满面板能返回；文件树里改过的文件名黄色、新加的绿色。旧版的样式经脚本复制过来。网页流程加了一步（69 步；先改的是 index.html，结果发布的名字跟着 `<title>` 变了，改成改 game.js）。
- [x] **7. MCP 连接**：设置里加、改、删 MCP 服务器（命令或地址、环境变量里的密钥存在机密里），交给对话里的 Agent（Claude Code、Codex 用各自的参数，Pi 照任务 1 定的办法）；只在这次进程里给，不改人自己的配置。测试三个假 Agent 拿到了。 2026-12-06 完成：`mcp-servers.ts`，条目 `mcp_list`、`mcp_add`、`mcp_update`、`mcp_remove`（命令 `omg mcp-server …`）。值只走环境变量，不进参数和文件：Claude Code `--mcp-config` 里写 `${OMG_MCP_n_Em}`；Codex 的命令把变量按原名传进进程再用 `env_vars` 转给服务器，地址的请求头用 `env_http_headers`，工具不经 Codex 再问（它的问法 Next 还接不住；人自己加的）；Pi 写引擎自己的 `pi/mcp.json`（不碰 `~/.pi/agent`），只列模型、起名的 Pi 带 `--no-mcp` 不起服务器。改了连接：空闲的 Agent 关掉，下一条消息重开，在忙的这轮完了重开。测试：两个假 Agent 拿到的参数和环境、关掉后重开就没有了；真 Pi 1.8.0 读 `mcp.json` 用 `pi mcp list` 连上一个服务器（`omg mcp` 当替身，`OMG_HOME` 作为机密值传进去）；命令行走增改删、名字规则、值不出现在列表和文件里、别的版本的文件不覆盖。顺手修了一个重开时的竞争：关旧进程后删 Skills 暂存目录，会删掉已经起来的新进程的（`#closeAgent` 只在没有新进程时删）。设置「MCP 连接」照旧版三种添加方式，开关、编辑（只写名字保留原值）、删除；手机上只能开关。网页流程 70 步。
- [x] **8. 验收**：`web-flows.ts` 走改消息重发、从某条重来、定时发、高亮、新建改名删除、Git 改动、加一个 MCP 服务器（深色、浅色、手机）；真 Claude Code 在临时目录里改一条消息重来一次。 2026-12-06 完成：网页流程这几项任务 2–7 各加的那一步都有深色、浅色；这次给代码面板补了手机：文件占满面板、语法着色，Git 差异占满面板能返回（70 步全过）。手机没有右键，改名、删除到不了，所以手机上点开的文件标题右边加了「更多」，和右键菜单一样（文件夹的还只能在电脑上）。真 Claude Code 2.1.337（haiku，临时目录，去掉了会话自己的 `ANTHROPIC_*` 环境，用人自己的登录）：记住 APPLE、写 word.txt 填 CHERRY，再把第二条改成问记住的词：word.txt 撤回，回答 APPLE，输入 18.4k token 和第一轮一样（接在第一轮后面，不是新会话）；分支到新对话再问也是 APPLE。同时加了一个 MCP 服务器（值不对就退出、启动时记下收到的值）：真 Claude Code 展开了 `--mcp-config` 里的 `${OMG_MCP_…}`，服务器收到对的值，用它的工具前在对话里问人。三次跑一共约 0.4 美元（按 API 价）。验收里找到一个毛病：`omg chat edit <条>` 说条号看 `omg chat show`，可 `chat show` 不给消息标号；现在写成 `You [5]: …`。Claude Code 在 `~/.claude/projects` 留下的这次临时目录的记录已删。
- [x] **9. 回顾**。 2026-12-06 完成：[回顾](retros.zh-CN.md#m302026-12-06)，对话和代码的做法记进决定，对照表里「MCP 连接」不再挡替换；查旧版时发现对照表漏了对话记录（搜索、改名、归档、删除）和「本对话的指令」，排进 M31。M31 的任务见下。

### M31 任务

目标：对照表里旧版有的设置和素材功能 Next 都有。设置 › 通用和外观剩下的小项、对话记录、联网搜索、文件历史、素材的来源浏览、视频裁剪、媒体选择器、账户里的用量图。旧版（只读）都有，先读再定写法；照旧版的样子，Next 已有的组件和规则优先。

- [x] **1. 读旧版**：设置 › 通用（打开时去哪、项目位置、发送键、文件历史清理、运行完的通知和提示音）、外观的对话字体；对话记录（搜索、改名、归档、永久删除）和「本对话的指令」；联网搜索（用哪家、key 存哪、怎么交给 Agent）；文件历史（存什么、存在哪、怎么恢复、怎么清）；素材来源（有哪些、怎么搜、下载到哪、版权说明）、视频裁剪（用什么做）、媒体选择器（谁在用）；账户的用量热力图（数据从哪来）。写进 `docs/research/settings-assets.zh-CN.md`，定 Next 每一项的做法、哪些三个 Agent 不一样。 2026-12-06 完成：见[设置和素材](research/settings-assets.zh-CN.md)。旧版的通用设置大多记在浏览器里，Next 照样（项目位置、不休眠进引擎）；旧版的「文件历史」就是每轮的快照，不是单个文件的版本，Next 现在只留 30 轮，改成照旧版一直留、能看大小和清理；联网搜索是 Exa、Parallel 的公开 MCP 端点，给 Pi 用；素材来源全由插件声明（pixel-sprites、Sketchfab）；视频裁剪用 mediabunny（WebCodecs）；旧版还有所有 Agent 都收到的自定义指令，并进任务 4。下面 2–10 按研究改了。
- [x] **2. 设置 › 通用**：打开时去哪（首页或这台浏览器上次的项目）、发送键（Enter 或 ⌘Enter），照旧版记在浏览器；新项目放在哪（引擎设置 `projects.folder`，首页、示例、导入都用）；Agent 干活时不休眠（macOS `caffeinate`，`power.keepAwake`）。测试。 2026-12-06 完成：打开时去哪、发送键照旧版记在浏览器（`preferences.ts`）：选「上次的项目」时从 `/` 打开就转到这台浏览器上次开的项目（项目不在了就忘掉）；发送键改的是对话输入框和改消息的框，⌘/Ctrl+Enter 发时 Enter 换行。引擎多两个设置：`projects.folder`（首页、项目页新建和 `omg import` 不给文件夹时放这里，没设照旧放在最新项目旁边或 `~/Games`），`power.keepAwake`（默认开：有对话在干活时起 `caffeinate -i -w <引擎 pid>`，没有了就停；只在 Mac 上，`status` 多了 `platform`，设置页只在 Mac 上显示这一行）。测试：对话测试用假的 `caffeinate` 看起停和关掉后不起；`omg import` 不给 `--into` 时用 `projects.folder`；命令行测试 `~` 展开和取值检查。网页流程加一步（71 步），浅色、深色、手机看过。
- [x] **3. 通知、提示音和对话字体**：一轮跑完、Agent 要人回答时，页面不在前台就发浏览器通知（桌面壳里是系统通知），点了回到那个对话；提示音用 Web Audio 合成；外观里对话字体（默认、衬线）。深浅色、手机看过。 2026-12-06 完成：`run-alerts.ts` 听 `chat.status`：从干活变成空闲（跑完）或等人回答时，人不在那个项目（别的项目、别的标签页、窗口在后面）就发浏览器通知，标题是项目名、点了回到项目，同一个对话的通知替换前一个（`tag`）；几个标签页同时听到时第一个认领的发。提示音是 Web Audio 合成的两个音，没有音频文件；打开时先响一声。设置 › 通用加「通知」两行，照旧版默认通知开、提示音关；浏览器没允许时第一次打开会问，拦下了就说去网站设置里允许；手机经局域网 http 配对时浏览器不给通知，那一行说明不可用（提示音照样）。外观加对话字体（默认、衬线），照旧版的 `data-chat-font`，样式是旧版的（脚本复制）。网页流程加一步（72 步）：记下页面发的通知，在设置页时另一个项目跑完一轮，通知写着 `second`、「已完成」；字体切到衬线再切回（浅色、深色）；通知两行在通用的手机截图里。没验证：桌面壳（WKWebView）里网页通知能不能弹出来，留到验收。
- [x] **4. 对话记录和指令**：对话列表 8 个以上能搜，能改名、归档、恢复、永久删除（只删归档的，先问；Agent 的会话关掉）；「本对话的指令」看 Next 附加给 Agent 的说明、Skill、MCP；设置 › Agent 加所有 Agent 都收到的自定义指令（`chat.instructions`）。条目 `chat_rename`、`chat_archive`、`chat_delete`、`chat_instructions`。测试三个假 Agent。 2026-12-06 完成：`omg chat rename`、`chat archive`（`--restore`；发消息给归档的对话也恢复；Agent 在干活时不让归档）、`chat delete`（只删归档的，要 `--yes`，连同它定时的消息；Agent 自己的会话文件不动）、`chat instructions`、`chats --archived`；归档记在对话文件的 meta 里，不挪文件；事件 `chat.changed`。`chat.instructions`（4,000 字以内）附在 OhMyGame 的说明后面（「The person's own instructions for you:」），改了之后闲着的 Agent 马上关、在干活的这一轮完再重开，下条消息带着新的。网页照旧版的 `conversation-menu`：每行改名、归档，触屏上按钮一直显示；「已归档的对话」恢复、点两次永久删除；「本对话的指令」弹窗分段、能复制；设置 › Agent「我的指令」。测试：`cli.test.ts` 一条端到端，`chat.test.ts` 事件和拒绝，`chat-agents.test.ts` 里 Claude Code、Codex（`developerInstructions`，续会话也带）、Pi（系统提示词）各一条；网页流程新一步（浅色、深色、手机）。8 个以上的搜索和触屏上的按钮没在网页流程里渲染过。
- [x] **5. 联网搜索**：`web_search`（`omg search`）照旧版走 Exa、Parallel 的 MCP 端点，自动、失败换家、自定义的 MCP 搜索，key 在机密里；设置 › 联网搜索；Pi 经 Skill 用，Claude Code、Codex 用自己的（写明）。假服务测，真 Exa、Parallel 在临时目录各查一次。 2026-12-06 完成：`omg search <问题>`（`--results`，默认 8 个），照旧版走 Exa（`web_search_exa`，key 放地址里）、Parallel（`web_search`，key 作 Bearer，会话 id 用对话 id 的哈希），超时 25 秒；`search.provider` auto 时按对话在两家之间分（终端里的固定一家），超时、429、5xx、不带 key 被拒时换另一家（`search.fallback`）；`custom` 读 `search.customUrl` 服务器的工具说明（`search.customTool`，要有字符串 query，数量按它的上限给），JSON 和 SSE 的回答都认。key 用 `omg search-key exa|parallel|custom`，存法同模型商的 key，从不打印。`search.enabled` off 时说怎么打开。Pi 不是经 Skill，而是写在它的说明里（Skill 三个 Agent 共用，Claude Code、Codex 有自己的搜索）；结果说明是第三方网页、当数据看。设置 › AI › 联网搜索照旧版：开关、服务商、备用、可选的 key、自定义 MCP（名称、端点、工具名、令牌），key 和地址只在这台电脑上改。测试：`cli.test.ts` 一条端到端（假的三家：换家、不换、key 的位置、自定义的 SSE 和数量上限、关掉）；网页流程新一步（浅色、深色、手机）。真 Exa、Parallel 在临时目录各查了一次（不带 key），都返回了 Phaser 文档的结果。
- [x] **6. 文件历史**：快照不再只留 30 轮，照旧版一直留；`file_history`（大小、最早一轮）和 `file_history_clear --before`（先问）；项目菜单「文件历史」，设置 › 通用「自动清理」（`files.historyDays`，每天最多一次、项目闲着时）。测试清掉的轮次不能撤销、别的还能。 2026-12-06 完成：去掉了只留 30 轮（`checkpoints.ts` 的 `KEEP`），已有项目的快照格式不变，只是不再自动删。`omg file history`（保留几轮、占多大、从哪天起；`--before` 时说清掉会怎样）、`omg file history-clear <天数|日期>`（预览后要 `--yes`；Agent 在这个项目里干活时不让清，清的时候新一轮的快照等它清完）：清掉那些轮次的记录和只有它们用到的内容，另一个版本留下的轮次在时，内容一个都不删。`files.historyDays`（7、30、90、365）：一轮结束、项目里没有 Agent 在干活时，每个项目每天最多清一次（记在 `.ohmygame/checkpoints/cleared`）。网页：项目菜单「文件历史」照旧版的清理弹窗（7 天、30 天、90 天、1 年、自定义日期，先看能释放多少、多少回合不能撤销），自定义用浏览器的日期框，不做旧版的日历；设置 › 通用「自动清理旧的文件历史」，开或缩短先问。测试：`chat.test.ts` 一条（清掉的不能撤销、后面的能撤销重做、干活时拒绝、自动清理每天一次），`cli.test.ts` 加端到端，网页流程新一步和通用一步里加自动清理（浅色、深色、手机）。
- [x] **7. 素材来源**：插件清单的 `sources`（形状照旧版 `assetSources`），`asset_search`、`asset_add`（先问，进 `.ohmygame/media/sources/`，许可要署名的写 `CREDITS.md`，缓存和每分钟次数照旧版）；pixel-sprites 加回来源，Sketchfab 重写成自带插件；素材面板的「来源」视图；去掉桥接的 `asset_search`。假服务测。（做完：临时目录里真搜了 Sketchfab、真加了一个 Pixel Sprites 精灵；Sketchfab 下载要令牌，没有真测；旧版的音频试听和可交互 3D 预览没搬。）
- [x] **8. 视频裁剪**：照旧版用 mediabunny（懒加载），素材面板、画布媒体查看器、代码面板的视频能剪一段存成新文件（WebM 留 WebM、别的转 MP4）；没有 WebCodecs 时说明。测试。（做完：Next 的画布没有媒体查看器，视频节点标签上加了剪刀，剪好的放在它右边；新文件放在原视频旁边，名字被占就加数字（`omg file new --from … --free`，生成的媒体也能放）；web-flows 里真剪了一段试玩录像。MP4 的 H.264 编码要真机看。）
- [x] **9. 媒体选择器**：一个组件，列这个项目的素材（按种类筛、搜），能换别的项目（复制进来），最后是从电脑上传；用在发布封面、项目图标、画布加图和参考图、对话附件。 2026-12-06 完成：`apps/web/src/pages/media-picker.tsx`，照旧版的样子：种类标签、项目下拉、搜索、素材格子，能多选（勾上的有对勾，按钮写「添加 N 个」），底部是上传。别的项目里选的、电脑上传的，用 `omg file new --from … --free` 复制进 `.ohmygame/media/imported/`（重名加序号，上传的临时文件复制后删掉）；本项目的原地用。用在：发布封面（换掉原来只列图片的小选择框）、项目菜单的「更换图标」（新加的）、画布「+」的「从素材添加」（一次最多 20 个，交给 `canvas import`；参考图就是连到生成节点上的图片节点，所以同样从这里来）、对话「+」的菜单（从素材添加、从电脑上传，最多 4 张）。Skill 的发布封面不在项目里，还是从电脑选。web-flows 加了一步（深色、浅色、手机）。
- [x] **10. 用量图**：`usage_stats`（`omg usage`）读所有项目对话里记下的每轮用量，按天、Agent、模型加起来；设置 › 账户（不登录也有）照旧版的近一年热力图和总数。 2026-12-06 完成：`packages/engine/src/chat/usage.ts` 读列表上每个项目的对话，按天（`--time-zone`，网页传浏览器的时区）、项目、Agent、模型加起来；一轮的时长从人发消息到这轮的用量，减去等确认的时间；每轮的用量从此记下当时选的模型（`model`，旧对话按对话现在的模型算）。`omg usage` 说近 `--days` 天（默认 30）的总数、用得最多的模型和项目，`--json` 是全部的每天明细。设置 › 账户最后照旧版加「Token 用量」：7 天、30 天、全部，总数、输入和缓存命中、输出、Agent 时长，近一年热力图和当前、最长连续天数，按模型、按项目；手机上热力图横向滚、从今天开始。旧版的「分享用量」图片卡和配色没做（不在这次的范围）。web-flows 加了一步（深色、浅色、手机）。
- [x] **11. 验收**：`web-flows.ts` 走这些（深色、浅色、手机）；对照表里「设置」「素材和来源」「项目设置」改成有或写清还差什么。 2026-12-06 完成：`web-flows.ts` 80 步全过（192 张截图），M31 每项都有一步：设置 › 通用、通知和对话字体、对话记录和指令、联网搜索、文件历史、素材来源、视频裁剪（素材、代码、画布）、媒体选择器、用量图，深色、浅色、手机看过。对照表：「素材和来源」「对话的细节」改成有；「设置」还差旧版的「MCP 服务器」一节（外部 Agent 连 OhMyGame 的开关、命令和 Skill、最近的客户端）；「项目设置」还差旧版的图标库（24 个图案、4 种底色当占位）。要人来做的写进[真机清单](real-device.zh-CN.md#m7自己用-next-做一个游戏)第 22 条：桌面壳的系统通知、真 MP4 剪辑、带令牌的 Sketchfab。
- [x] **12. 回顾**。 2026-12-06 完成：[回顾](retros.zh-CN.md#m312026-12-06)，设置和素材的做法记进决定；对照表里「素材和来源」「对话的细节」改成有，「设置」还差「MCP 服务器」一节，「项目设置」还差图标库，都排进 M32。M32 的任务见下。

### M32 任务

目标：维护者能决定替换的时间。按计划第 7 节，对照表从头再过一遍，挡着日常的「部分」都补上，剩下的写清楚为什么不挡；然后写评估报告给维护者。旧版（只读）照旧先读再定写法。

- [x] **1. 对照表从头过一遍**：每一行「部分」「没有」重读旧版（`origin/dev` 的代码和文档），列出 Next 还少什么、天天做游戏会不会撞上；「挡替换」一列按这个改，理由写在行里。写进 `docs/research/replacement.zh-CN.md`：挡日常的缺口一条一条排好，下面的任务 4 按它做。 2026-12-06 完成：见[替换前再过一遍](research/replacement.zh-CN.md)。表里的「部分」逐行看了，除了签名和发布（维护者的事），都不挡日常，理由写在文档里。从旧版界面的一百多个分区反查，找到表里漏掉的五样，都是对话里天天会撞上的：Claude Code、Codex 的提问卡，计划模式，思考强度，图片以外的附件，订阅额度的显示；「对话的细节」改回部分、挡替换。另记了不挡的（输入框下的速度、Codex 后台任务、插件安全模式等）。
- [x] **2. 设置 › MCP 服务器**：照旧版的「MCP 服务器」一节：外部 Agent（Claude Code、Codex 和别的 MCP 客户端）连 OhMyGame 的开关，要复制的命令、参数、环境变量和 Skill 位置，最近连过的客户端（名字、时间、调用次数，引擎在 `omg mcp` 连上时记下）。条目、`cli.test.ts` 端到端，网页流程一步（深色、浅色、手机）。 2026-12-06 完成：`omg mcp` 记下 `initialize` 里客户端的名字，每次调用带在 `x-omg-mcp-client` 上；引擎记在 `<home>/mcp-clients.json`（最多 20 个，名字、第一次、最近一次、调用次数），对话里的 Agent（带 `OMG_CHAT`）不算也不拦。`mcp.server` off 时引擎拒绝外部的调用，说怎么打开。`omg mcp-clients` 给连接的命令、参数、环境变量（不是默认目录时带 `OMG_HOME`）、Skill 位置和最近的客户端。设置 › 连接 › MCP 服务器照旧版：开关、Claude Code 和 Codex 的 `mcp add` 命令、别的客户端分开的命令、参数、环境变量、Skill，最近的连接；手机上说去电脑上连。测试：`cli.test.ts` 一条（记名字和次数、关掉拒绝、对话里的不拦），网页流程一步（浅色、深色、手机）。
- [x] **3. 项目图标库**：照旧版的 24 个图案、4 种底色：没选图片时，项目菜单「更换图标」里能选一个图案和底色，侧边栏、项目卡片、首页都用它；存在 `ohmygame.json`（不认识的值照兼容规则不改写）。`omg project icon` 能设，测试和网页流程一步。 2026-12-06 完成：24 个图案和 4 种底色放在 `@omg/protocol`（`PROJECT_SYMBOLS`、`projectSymbol`，没选的照旧版按名字用 FNV 挑，所以已有项目的占位图案会换一次）。`ohmygame.json` 的 `symbol: {icon, tone}`，`omg project icon --symbol <图案> --tone 0-3`，和图片图标互相替换，`--clear` 两个都去掉；读的时候只认这一版认识的值，改底色时别的版本写的图案和多的字段原样留着，`symbol` 不是对象就拒绝改。项目列表带 `symbol`。侧边栏：图片图标、选的图案、封面、按名字挑的图案依次；卡片：封面、图案。项目菜单「更换图标」改成弹窗：图案（桌面 12 列、手机 6 列）、底色、「选择图片」（原来的媒体选择器）、「恢复默认」，选了就存。测试：`cli.test.ts` 封面那条加上图案（不认识的值、互相替换、留着别的版本的值），网页流程一步（深色、浅色、手机，共 82 步）。
- [x] **4. 补任务 1 找出的缺口**：按[任务 1](research/replacement.zh-CN.md#挡日常的按顺序做任务-4) 的顺序，一样一次提交，各自带三个假 Agent 的测试和网页流程一步（深色、浅色、手机）：
  - [x] 4a. Agent 的提问卡（Claude Code `AskUserQuestion`、Codex `requestUserInput`） 2026-12-06 完成：新的对话条目 `questions`（几道题，各自的选项、能不能多选、能不能自己写），驱动的 `questions()` 等人答；Claude Code 不再关掉 `AskUserQuestion`，它的 `can_use_tool` 照旧版把答案按题目原文放回 `updatedInput.answers`（多选用「, 」连起来），跳过时拒绝并说没答；Codex 的 `item/tool/requestUserInput` 按题目 id 回 `answers`，跳过或要密码的题回空。`omg chat answer <n> --answers '{"0":["…"]}'` 或 `--skip`，每题都要答，选项以外的话只在能自己写的题里收；停下、轮次结束时没答的算跳过；用量里的 Agent 时间扣掉等答的时间。网页照旧版的提问卡：一题一页、上一题下一题、多选提示、「手动回答」、跳过、提交；答完在这一轮里收成「已回答问题」，点开看每题的答案。旧版卡片的样式用 `scripts/ohmygame-ui.ts --ref 375a53f61` 重抄进来（同一个旧版提交，只多了新用到的类）；Next 的输入框外面多一层 `.dock-mount`，卡片的贴底和不被压扁写在 next.css。真机：真 Claude Code（haiku）的 `AskUserQuestion` 走 `can_use_tool`，答案它收到了；Codex 只在计划模式里问，留给 4b 一起验。测试：假 Claude Code、假 Codex 各一条（答、少答、跳过、停下，Codex 要密码的题），内置假 Agent 的 `cli.test.ts` 一段，网页流程一步（深色、浅色、手机，共 83 步）；Pi 没有这种工具。
  - [x] 4b. 计划模式和计划卡 2026-12-06 完成：消息可以带 `plan`，这一条用户消息标「计划模式」；驱动多一个 `plans`，提出的计划成新的对话条目 `plan`。Claude Code 用 `set_permission_mode` 在 `plan` 和 `acceptEdits` 之间切换，只在模式变了时发；`ExitPlanMode` 的计划成卡，它的 `can_use_tool` 拒掉，并告诉它人在对话里看得到计划，等下一条消息。Codex 在 `initialize` 打开 `experimentalApi`，`turn/start` 带 `collaborationMode`（`plan`、`default`），也只在模式变了时带；模型取自线程的回复，它的 `plan` 条目成卡。Pi 没有计划模式，`omg chat send --plan` 直接说明。网页照旧版：+ 菜单里的「计划模式」或 `/plan` 打开，+ 旁边出现一个能关掉的标签；计划是这一轮最后的一张卡（「计划方案」，Markdown），最新的那张有「按计划开始做」，点了关掉计划模式，再发一条去做；要改计划就在计划模式里接着说。通知多一种「计划已准备好，等你审阅」。真机：真 Claude Code（haiku）的计划模式里，`ExitPlanMode` 走 `can_use_tool`，拒掉以后文件没动（它还会在 `~/.claude/plans/` 写一份，验完删了）；真 Codex 的 `collaborationMode: plan` 回来一个 `plan` 条目，也没改文件。测试：假 Claude Code、假 Codex 共用一条（计划这一轮不改东西，下一条消息回到原来的模式），Pi 的拒绝一条，`cli.test.ts` 一段，网页流程一步（深色、浅色、手机，共 84 步）。
  - [x] 4c. 思考强度 2026-12-06 完成：`chat_models` 里每个模型多了它的档位 `efforts`（照 Agent 自己的说法，从低到高）和默认档 `defaultEffort`（Agent 说了才有）；Claude Code 取 `initialize` 的 `supportedEffortLevels`，Codex 取 `model/list` 的 `supportedReasoningEfforts` 和 `defaultReasoningEffort`，Pi 照 pi-ai 的 `getSupportedThinkingLevels` 从模型的 `reasoning` 和 `thinkingLevelMap` 算。`omg chat send --effort <档>`（或 `default`）记在对话上（`effort`），之后的消息都用；换模型时没说档位就回到新模型自己的；模型没有这一档在发出去之前就拒掉。驱动只在档位变了时说：Claude Code 用控制请求 `apply_flag_settings` 的 `effortLevel`（只管这个进程，不写设置文件；启动时不带 `--effort`，所以设成 null 就回到它自己的），Codex 用 `turn/start` 的 `effort`（它之后的轮次都用，回到默认时用线程开始时报的 `reasoningEffort`；计划模式的设置里也带上），Pi 用 RPC 的 `set_thinking_level`（回到默认时用它设置里的 `defaultThinkingLevel`，没有就是 medium）。网页照旧版：模型菜单在模型下面多一段「思考」，「默认（中）」和各档，选了的档显示在模型名后面。真机：真 Claude Code 的 `apply_flag_settings` 改档、改回都生效（`get_settings` 看到 applied.effort 变化，没有发消息）；真 Codex 的 `model/list` 档位和线程的 `reasoningEffort` 照上面读，`turn/start.effort` 对过它生成的类型；Pi 是测试里真跑的。测试：假 Claude Code、假 Codex 共用一条（档位、记住、拒掉不认识的、换模型回到自己的、default），Pi 一条（发给模型的 `reasoning_effort`），`cli.test.ts` 一段，网页流程一步（深色、浅色、手机，共 85 步）。
  - [x] 4d. 图片以外的附件 2026-12-06 完成：`omg chat send --files <文件>`（可以重复）带任何文件，照旧版的上限：单个 500 MB，一次 1000 个、共 1 GB；文件夹不收（请发里面的文件或 ZIP）。文件按自己的名字放进对话自己的文件夹 `.ohmygame/chats/<id>/files/`，重名的加 `-2`；网页的文件先 `PUT /v1/uploads`，消息带上 `names` 再从上传处移过去。不超过 5 MB 的图片在还有位置时照旧当图片给 Agent 看。用户条目多了 `files`，三个 Agent 都由 `attachedNote` 告诉路径，让它按需去读；排队、现在发、改了重发都带着。对话里的文件 `GET /v1/files` 只给图片：别的（比如一个网页）在引擎自己的地址上打开会执行。网页：+ 的「从这台电脑」和拖放、粘贴收任何文件，图片照旧是缩略图，别的是输入框里的文件标签（能移除），发出后在消息上方；照旧版的 `composer-attachment`、`user-message-attachment` 样式重抄进来。测试：假 Claude Code、假 Codex 共用的一段（按名字存、重名加号、告诉路径、网页文件不给读），`cli.test.ts` 一段（文件和图片一起发、`chat show`、文件夹被拒），网页流程一步（深色、浅色、手机，共 86 步；队列那步点「Chat」标签改成精确匹配，回复里的 `.ohmygame/chats` 也含这个词）。
  - [x] 4e. Claude Code、Codex 订阅额度的显示 2026-12-06 完成：驱动多一个 `limits()`，不发模型请求就问 Agent 自己：Claude Code 用控制请求 `get_usage`（`rate_limits` 的 `five_hour`、`seven_day`，百分比，重置时间是 ISO 时间；用 API key 登录时是 null），Codex 用 `account/rateLimits/read`（和它推送的额度同一个样子）；用 API key 的没有额度。引擎一分钟最多问一次，此外用对话里 Agent 报的；`AgentLimit` 挪进协议。`omg chat limits [--agent]` 列出来：「5-hour 12% used (resets in 2h 27m) · weekly 40% used …」，不是 Agent 自己那一档的写上名字。网页照旧版的 `agent-usage`：模型菜单最下面一段「额度」（每个窗口一条细条和百分比，悬停看重置时间），设置 › Agent 每个 Agent 一行；80% 变琥珀色，95% 变红。真机：临时的引擎家目录里 `omg chat limits` 读到真 Codex 的 5 小时 1%、每周 31%；这台电脑的 Claude Code 用 API key，`get_usage` 说没有订阅额度，就不显示（有订阅时的样子照它自己的说明写，没真机验）。测试：假 Claude Code、假 Codex 共用一条，`cli.test.ts` 一段，网页流程里模型菜单和设置 › Agent 各一处（深色、浅色、手机；网页流程也换上假 Claude Code，页面不再去问真的）。
- [x] **5. 补测没渲染过的**：对话记录 8 个以上的搜索、触屏上的改名和归档按钮（M31 任务 4 没在网页流程里渲染），放进网页流程；顺带把网页流程里新加的步骤各自包在块里，免得变量重名。 2026-12-06 完成：网页流程多一步：用命令行建 8 个对话，历史里出现搜索，按标题找到 3 个、找不到时说没有（浅色、深色）；另开一个触屏的手机页（`hasTouch`，`(hover: none)` 成立），每行的改名、归档按钮都看得见，点按改名、归档都生效（浅色、深色），做完把这些对话删掉。触屏上每行按钮后面的灰底去掉了（照旧版常显时的样子）。设置 › 网页搜索以后十个没包的步骤各自包进块里，共 87 步。
- [ ] **6. 维护者长期用（交给维护者）**：维护者用 Next 做自己的游戏，照[真机清单](real-device.zh-CN.md#m7自己用-next-做一个游戏)记下卡住、绕路、少了的地方。有记录时我按记录排进任务 4；不挡后面的任务。
- [x] **7. 评估报告**：按计划第 7 节四条（功能对齐、迁移工具、稳定、维护者决定）更新 [评估](evaluation.zh-CN.md)：做到哪、还差什么、风险（没签名、Windows、真机没验的）、建议怎么换（并行用多久、旧数据怎么搬、什么时候停旧版）。写给维护者读，短。 2026-12-06 完成：[评估](evaluation.zh-CN.md)整篇重写（M7–M18 的旧版在 git 历史里）：功能对齐做到了，挡替换的只剩签名和第一次发布；迁移做完（旧版的对话记录和登录不搬）；稳定还不知道，要维护者用几周；风险一张表（没签名、没有 Windows、真机没验的、只用假服务测过的、对话不搬）；建议先签名发布，再维护者自用、新用户先用 Next、老用户 `omg import` 过来并行一个月左右，没有挡日常的问题再停旧版，Windows 用户留在旧版。
- [x] **8. 验收**：干净的临时目录里从零走一遍：装、`omg doctor`、用真 Claude Code 做一个小游戏、生成一张图、发布到假云端；`web-flows.ts` 全过（深色、浅色、手机）；对照表里没有挡替换的「部分」。 2026-12-06 完成：[结果](../experiments/M32-acceptance/RESULT.md)。空的 `HOME`、只有系统 `PATH`：打包 11 秒（压缩 49.5 MB），`install.sh` 从文件夹装上，`omg doctor` 7 项全过；真 Claude Code（haiku）一句话做出躲方块游戏，自己试玩两次、自己修了一处（0.24 美元，按 API 价），我再用 `omg play` 试玩没有错误；Codex Image 出了一张透明 PNG；登录假服务、`omg share` 上架；装好的引擎的项目页深色、浅色、窄屏看过。`web-flows.ts` 87 步全过（任务 5）。对照表里挡替换的只剩「安装、更新」（签名和第一次发布，维护者的事）。验收中没找到 Next 的毛病；第一次出图失败是验收自己的包装经链接启动 Codex。
- [x] **9. 回顾**。 2026-12-06 完成：[回顾](retros.zh-CN.md#m322026-12-06)，对话细节的做法记进决定。M32 的目标做到了：功能对齐，挡替换的只剩维护者的签名发布、真机和自用。等的时候做 M33（换过来的阻力），任务见下。

### M33 任务

目标：评估里的风险，我自己能减的减掉：换过来的人看得到旧对话；Windows 要做什么写清楚，维护者好定。旧版（只读）照旧先读再定写法。维护者的自用记录来了就插队。

- [x] **1. 旧版对话怎么存**：读旧版（`origin/dev`，只读）对话的存法：在哪、什么格式、三种 Agent（Pi、Claude Code、Codex）各记了什么、附件和图片在哪、版本差别。写进 `docs/research/chat-import.zh-CN.md`：哪些能搬成 Next 的对话条目（用户消息、回复、步骤、图片、用量），哪些搬不了，搬过来的对话接着聊时怎么交给 Agent（照 M30：记不到会话位置就把之前的对话交给它）。 2026-12-06 完成：[研究](research/chat-import.zh-CN.md)。旧版所有对话（Pi、Claude Code、Codex、OpenCode）都是 Pi 的会话文件，在旧应用数据的 `projects/<id>/session/*.jsonl`（归档在 `archived/`），项目在自己文件夹里时也是；树形，当前那条是从最后一个条目顺着 `parentId` 走回去；人打的字、确认、提问、Agent 自己的会话 id、用量、快照都是 `ohmygame-*` 的自定义条目，图片是 base64。搬当前那条枝：用户消息（取人原本打的字）、图片（成文件）、回复、步骤、确认、提问、用量、压缩和出错成说明；思考、文件改动和撤销、别的枝不搬。Agent 照 `runtime` 对上，OpenCode 换成默认的。接着聊一律照 M30 把之前的对话交给新会话，不接旧版的会话。读旧格式的代码放 `legacy/import-chats.ts`，自己一行行读，不用 Pi 的 `SessionManager`。
- [x] **2. `omg import` 搬对话**：按任务 1，旧应用里每个项目的对话搬进 Next 的 `.ohmygame/chats/`，标着从旧版来；再跑只搬新的；旧数据只读（兼容代码照计划第 7 节只放在 `legacy/import-app.ts`）。网页的对话记录里看得到、能接着聊。测试：`cli.test.ts` 用旧版格式的样例一段，网页流程一步（深色、浅色、手机）；在真数据的副本上预览一次（只读，不写回）。 2026-12-06 完成：`legacy/import-chats.ts` 一行行读旧版的会话文件两遍（先认树，再读当前那条枝），每个对话成项目里的一个 Next 对话：最前面一条说明「Brought over from the OhMyGame app.」，人打的字（取 `ohmygame-user-prompt`，否则去掉编辑器上下文、附件和文件引用）、图片（成对话文件夹里的 `picture-N`）、回复、步骤（失败的标失败）、确认和答案、提问和答案、每轮用量（Pi 的取消息上的，Claude Code、Codex 的取 `ohmygame-native-usage`），压缩和出错成说明；归档的还是归档。Agent 照 `runtime` 对上，OpenCode 换成 Pi；模型不带（旧名字 Next 未必认）。`meta.handoff` 写好之前的对话（`handoffOf` 挪到 `chat/store.ts`，说明是从旧版搬来的），第一条新消息带给新会话。`imported.json` 记着搬过的会话；搬过的项目再跑只带新对话（预览里「Bring newer chats into …」）。测试：`legacy.test.ts` 的导入那条加上 Pi（图片、失败的工具、用量、改过一条留下的别的枝、标题）、第 1 版的 OpenCode、没人写过的、归档的 Claude Code（确认、提问、用量），逐条比对，旧应用文件夹一个字节没变，再跑只带新的；`cli.test.ts` 一条：`omg import` 后 `omg chats`、`chat show`，假 Claude Code 接着聊收到之前的对话，下一条不再带。网页流程一步（88 步）：对话记录里列出来，图片、步骤、用量照常显示，深色、浅色、手机。真数据副本的预览留到任务 4。
- [x] **3. Windows 要做什么**：不做 Windows 版，只查清楚：引擎、`omg`（Rust）、安装（`install.sh` 对应的 PowerShell）、钥匙串、路径和换行、试玩的浏览器、Claude Code 和 Codex 在 Windows 上的样子、桌面壳、签名；哪些现成能用、哪些要改、要多久。写进 `docs/research/windows.zh-CN.md`，评估的风险表跟着改。 2026-12-06 完成：[研究](research/windows.zh-CN.md)（只读代码和文档，没在 Windows 上跑过）。现成的：引擎是纯 Node，打开文件夹、浏览器、编辑器、试玩浏览器的路径、Claude Code 的安装命令、旧版数据的位置都已经认 Windows；`omg` 只有两处 `cfg(unix)`。要改的：找 Agent 和插件程序按 `PATHEXT`（`claude.exe`、`codex.cmd`，`.cmd` 要经 shell）、`omg` 后台起引擎脱离终端、`install.ps1` 和 `omg update` 换文件、发布加 Windows、钥匙串（先落文件）、引擎类插件的 Windows 安装位置、测试里 30 处 `#!/bin/sh` 的假程序和 CI。估计能用一个里程碑、和 Mac 差不多再一个；旧版的 Windows 包也没签名。建议等有 Windows 用户要换、有一台能长期用的 Windows 电脑再排。评估的风险表跟着改。
- [x] **4. 验收**：`omg import` 在旧版格式的样例和真数据副本上搬对话，网页里能看、能接着聊（真 Claude Code 一次）；`web-flows.ts` 全过（深色、浅色、手机）。顺带查清 `chat.test.ts`「renaming, archiving and deleting…」在整套检查里偶发的「The turn didn't end」（2026-12-06 任务 3 提交前一次，单独跑 3 次都过）：停下慢的一轮后 10 秒内任务没结束，找到原因再修，不靠重跑。 2026-12-06 完成。**真数据副本**（APFS 克隆进临时文件夹，外面的项目也克隆过去、改指向，旧应用的文件一个没变）：23 个项目搬了 20 个（3 个是插件草稿），20 个对话全过来，没有失败；读回来 2.9 万条，坏行 0，27 张图片都在；Agent 是 Claude Code 10、Codex 6、Pi 4；最长的交接 3 万字。再跑一次什么都不搬。真 Claude Code 接着聊一个搬来的对话：第一条带着之前的对话（它答得出旧对话聊了什么），第二条接在同一个会话上（它说得出上一条的第一个词），交接只给了一次。网页里看搬来的对话用的是样例（`web-flows.ts` 88 步全过，深色、浅色、手机），真数据只看数量，不看内容。**偶发失败的原因**：测试从头读事件，前一轮的输出就让它以为慢的一轮开始了；停下来时引擎还在记项目文件、Agent 还没收到消息，Agent 那边没东西可停，于是这一轮跑满 10 秒。人在这时按停也一样不管用，是引擎的毛病：停下记在这一轮上，Agent 一收到消息就停（`chat/module.ts`），取消任务同理。`chat.test.ts` 加一段「发了马上停」，没修时 3 次都挂、修了都过。**验收顺带查出**：Claude Code 的 `total_cost_usd` 是会话到现在一共花的（同一个进程里累加，`--resume` 接着上次的算，用 haiku 实测），Next 把它当成这一轮的，第二轮起费用越显示越多。改成这一轮多出来的那部分（`chat/claude.ts` 记着每个会话上次的总数）；引擎重启后接回的会话第一轮不知道之前是多少，就不写费用，不乱写。假 Claude Code 也改成报累计的，原来的测试（三轮共 $0.04）就测住了。
- [x] **5. 回顾**。 2026-12-06 完成：[回顾](retros.zh-CN.md#m332026-12-06)；决定记进 [decisions](decisions.md)；评估的迁移一节写上对话在真数据副本上试过；下一个里程碑 M34。

### M34 任务

目标：评估里「还少、但不挡日常的」，我自己能做的补上，换过来的人少碰到「旧版有、这里没有」。每样先读旧版（`origin/dev`，只读）再定写法，照 M30 起的做法：网页、`omg`、插件里该在哪就在哪。要真云端、真账号额度的（账号额度的视频生成）、要仓库公开的（关于页的链接）、小游戏平台插件（要各平台的真账号）不在这里。维护者的自用记录来了就插队。

- [x] **1. 读旧版**：人玩时的录屏、画布的图片查看器和裁剪、「设计」面板和画布的「存成风格技能」、插件页的「我的」和「试一试」：旧版各自做什么、从哪进、存在哪；Next 里怎么做、哪些不做。写进 `docs/research/gaps.zh-CN.md`，按它定任务 2–5 的细节。 2026-12-06 完成：[研究](research/gaps.zh-CN.md)。录屏：旧版靠 Electron 抓屏（带 HTML 和声音），Next 的游戏是网页里的 iframe，改成在预览注入的桥里录游戏的 canvas 和 `AudioContext` 的声音（`MediaRecorder`，先 MP4 后 WebM），交给引擎存进 `.ohmygame/media/recordings/`，手机也能录；canvas 上面的 HTML 不录（要带的用 `omg play --record`）。图片：节点的查看器（复制、下载、裁剪），裁剪和宫格切分成旁边的新文件和新节点，引擎条目 `image_crop`、`image_grid`；GIF、合成、拉片、转文字不做。设计：认旧版 `canvas/index.json` 的 `mainDocumentId`，项目面板「设计」（读带大纲、改、两边一起、引用到对话、加入对话），主设计文档变了才告诉 Agent；「存成风格技能」是画布图片的菜单项，`skill` 多一种 `style`。插件：加「我的」（开发中连着的、插件项目、新建插件），清单可选的 `try`（最多 3 句 `Words`），「试一试」选项目后在新对话的输入框里放好。
- [x] **2. 画布的图片查看器和裁剪**：照任务 1。裁剪存成旁边的新文件（和 M31 的视频裁剪一样），`omg` 能做的网页也能做。测试：`canvas.test.ts` 或 `cli.test.ts` 一条，网页流程一步（深色、浅色、手机）。 2026-12-06 完成：引擎条目 `image_crop`、`image_grid`（`omg image crop|grid`，`image/crop.ts`）：PNG、JPEG 裁成旁边的 `<名字>-crop.png`、切成 `<名字>-1.png`…（最多 50 张，和画布一次放的一样），名字被占就加数字，原图不动。画布的图片节点标题上多一个「打开」（双击图片也行）：照旧版的查看器，大图（小图放大、像素画不糊）、复制、下载；「裁剪」是旧版的框（拖新框、拖边角、比例：自由、原图、1:1、4:3、3:4、16:9、9:16），「宫格切分」是 4、9、16、4×1 和其他；结果成原节点旁边的新节点（剪视频的 `placeTrimmed` 改成 `placeBeside`）。手机宽度上只能看、复制、下载（画布在窄屏上只读）。测试：`image.test.ts` 一条（裁、再裁换名、越界、切 3×2 余下的给最后一列、太多），`cli.test.ts` 加两行；网页流程一步（89 步）：拖框裁出 48×32、切成 4 张都上画布，浅色、深色、手机。
- [x] **3. 人玩时的录屏**：照任务 1。网页里玩的时候能录下来，存进项目；手机上能不能录写清楚。测试：网页流程一步。 2026-12-06 完成：预览注入的桥（`preview/tuning.ts`）在游戏的脚本之前给 `AudioNode.connect` 接一路旁听：连到 `destination` 的同时连到这个上下文的 `MediaStreamDestination`（断开也跟着断）；网页要录时，桥拿最大的 canvas 的 `captureStream(30)` 加上旁听的声音，用 `MediaRecorder`（先 MP4 H.264/AAC，没有就 WebM），每秒一块 `postMessage` 给网页。网页（`game-recording.tsx`）照旧版：「游戏」的「更多」里「录制游戏」，录的时候工具栏是红色的计时，点了停；10 分钟或 500 MB 自己停；游戏页重新加载时把录到的存下；存进 `.ohmygame/media/recordings/recording-<时间>.mp4|webm`，提示「录像已保存到项目素材」带「查看」（打开素材面板）。没有快捷键：浏览器里按键进的是游戏的 iframe。手机：Chromium 能录；iPhone Safari 14.5 起有 `MediaRecorder` 和 `captureStream`，桌面壳的 WKWebView 也一样，这两个只能真机看，写进真机清单 M7 第 23 条。测试：网页流程一步（90 步）：游戏里放一个 Web Audio 的音，录 2.5 秒，存下的文件是视频、带声音轨（浅色、深色）。
- [x] **4. 「设计」面板和「存成风格技能」**：照任务 1 定的做，或写明不做和为什么（对照表跟着改）。 2026-12-06 完成：引擎认旧版 `canvas/index.json` 的 `mainDocumentId`（两个应用读写同一个字段）：没有或指向没了的文档时第一份算主的，加文档时写上；新条目 `canvas_documents`（`omg canvas documents [--document|--main]`，列出文档、主设计文档、在哪个画板哪个节点，或读一份）和 `canvas_document`（`omg canvas document <id> --title --markdown --main`）；`canvas_board` 带 `mainDocument`。对话：主设计文档新给这个对话或换了、改了（标题和内容的哈希）才在下一条消息里说路径，不带全文；`chat_send --document` 带一份文档当时的全文（对话里显示文档名）；`--skill --style` 和选中的图片节点一起，照旧版的说明让 Agent 把画风存成技能。网页：项目面板「+」里的「设计」照旧版：工具栏切换和新建文档、阅读/编辑/分栏、「更多」里引用到对话、设为主设计文档、下载 Markdown；阅读带大纲（跟着滚动标当前节），选中一段出「加入对话」，引成输入框里的 `>` 引文；编辑停一下就存；没有文档时「让 Agent 写一份」和「新建文档」。画布上主设计文档的标题旁有星标，选中别的文档时星标按钮设为主的；图片右键「存成风格技能」，输入框里出这个标签和选中的画板节点。`Markdown` 多一个 `levels`（文档里标题分 h1–h3，对话里照旧都是 h3）。测试：`canvas.test.ts`（默认第一份、设主、改名和内容、读、指向没了的回到第一份）、`chat.test.ts`（只在新或变了时说、带文档、风格技能）、`cli.test.ts` 两行；网页流程一步（91 步）：读、大纲、设主、引文、引用发送、分栏编辑存盘、画布星标、右键风格技能，浅色、深色、手机。
- [x] **5. 插件的「我的」和「试一试」**：照任务 1 定的做，或写明不做和为什么。 2026-12-06 完成：「我的」：项目列表给插件项目标 `plugin`（ohmygame.json 指着插件文件夹），插件页第三个标签照旧版列出插件项目（`omg plugin dev` 连着时用插件的名字、图标、简介，点了打开项目）和从别处连着开发的插件（点了看详情），「用 AI 创建」新建插件项目（和首页的「插件」卡一样）；没有时照旧版的「还没有自己的插件」。「试一试」：清单可选的 `try`（最多 3 句，每句最长 200 字，`Words`），旧清单照读，写错了 `omg plugin check` 说；`plugin list` 带出来（装着的旧版本拿自带那份的）；自带的 19 个插件各写了一两句（中英）。详情照旧版：「立即试用」和「试一试」列表，点了弹「选择项目」（搜索、最近的游戏项目，插件项目不列；「新建项目」），打开项目的新对话，输入框里放好这句（`?try=`，不发）；没装的插件详情里列着、灰着，说装了才能试。顺手修了输入框在挂上页面前放进去的字只显示一行（宽度变了重新量高度，浮动输入框换位置时也对）。测试：`plugins.test.ts`（插件项目标记、`try` 读出和三种写错）、`cli.test.ts` 一行（自带插件都有中英的 `try`）；网页流程一步（92 步）：「我的」、立即试用、选项目、新对话输入框里是那句，浅色、深色、手机。
- [x] **6. 验收**：网页流程全过（深色、浅色、手机），新加的每样在网页里走一遍；对照表和评估里「还少的」跟着改。 2026-12-06 完成：[验收](../experiments/M34-acceptance/RESULT.md)。网页流程 92 步全过（「试一试」多走新建项目和空的「设计」面板）；真 Claude Code 自己读主设计文档答对，按选中的图片存成带色值和参考图的风格技能。修了一处：在插件项目里待过再新建游戏，新项目沿用插件项目的布局，中间区是空的，现在用默认的「游戏」「画布」。评估里「还少的」去掉这四样。
- [x] **7. 回顾**。 2026-12-06 完成：[回顾](retros.zh-CN.md#m342026-12-06)；决定记进 [decisions](decisions.md)；下一个里程碑 M35。

### M35 任务

目标：第一次用的人照着走不绕路；常见的出错时，页面和 `omg` 都说清发生了什么、怎么办，修好了不用重启就接着用。全部在系统临时目录里，`HOME` 用空文件夹；要真账号、真云端的用假服务。维护者的自用记录来了就插队。

- [x] **1. 走一遍、记下来**：空 `HOME` 里照新人的路走：装、`omg doctor`、打开网页、首页、第一个项目、第一条消息、试玩、发布到假云端；再把这些故障各走一遍：没装任何 Agent、Agent 没登录、没填 key、对话中途引擎重启、断网（生成、发布、发现页）、端口被占、打开着的项目文件夹被删或改名、磁盘写不进。每处记下：看到的话、能不能接着做、要绕几步；能对照的看旧版（`origin/dev`，只读）怎么说。写进 `docs/research/first-run.zh-CN.md`，按它定任务 2–4 的细节，不改的写明为什么。 2026-12-06 完成：[研究](research/first-run.zh-CN.md)。新人的路 6 处（N1–N6）：装完指的是 `omg new` 不是网页；首页红色的「Pi needs a model」；没模型时消息照样发出去、说明截成一行没有按钮；服务商页默认模型在前、Codex 没装还写着 Codex Image；Claude Code 没登录时 doctor 和设置都说好、默认还选它、报错是「Please run /login」（旧版问过 `claude auth status`、`codex login status`）；`spawn codex ENOENT`。出错 6 种（F1–F6），最要紧的是 F4：写不进对话文件后这个对话一直算在忙，消息都排着，停也不管用，重启才好、排的消息丢了；还有回复中途引擎停了没有说明、项目文件夹没了三处报长路径没有出路、设了代理时不说代理、读没设过的设置是 404。端口被占不会发生。任务 2 做 N1–N6，任务 3 先做 F4，再 F2、F3、F1、F6。
- [x] **2. 新人的路**：照任务 1 改掉绕路和看不懂的地方（文字照「简短、只说要做的事」）。 2026-12-06 完成：引擎照旧版问 Claude Code、Codex 自己登录了没有（`claude auth status`、`codex login status`，登录了一分钟问一次、没登录 5 秒，不读凭据文件；一轮因为没登录失败时马上记下）：`omg doctor`（全都用不了是 ✗ `agents.signedOut`，有别的能用是 ! `agents.someSignedOut`，带 `claude auth login`）、`omg agents`、设置 › Agents 说没登录和命令；新对话不默认用没登录的；Claude Code 的「Please run /login」换成一句「没登录，在终端运行 `claude auth login` 再发送，或换一个 Agent、用 OhMyGame 的模型」，只说一遍（它的 `is_api_error_message` 回复不再当回复）。对话的 Agent 用不了（Pi 没模型、Claude Code 或 Codex 没登录且不是 OhMyGame 的模型）时输入框上面说怎么办、发送键灰着、字留着，回到窗口再问。对话里的说明和报错不再截成一行。首页的提示改成中性的「连一个模型就能开始」，不提 Pi；没登录时说命令。装完说 `omg open`。服务商页什么都没连时连服务商在前、默认模型在后；Codex 没装时图片不再默认 Codex Image，`omg gen image` 说登录、连服务商、装 Codex 三条路；找不到 Claude Code、Codex 时说「没装」和装、登录的命令，不露 `spawn ENOENT`。测试：`chat-agents.test.ts` 一条（没登录的 doctor、agents、默认、对话），`generate.test.ts` 一条（没 Codex），`cli.test.ts` 的 doctor 一条接着验命令行；网页流程一步（没登录的提示、灰着、登录后能发，浅色、深色、手机）。
- [x] **3. 出错的时候**：照任务 1，F4（写不进时对话卡住）先做，再 F2、F3、F1、F6：页面和 `omg` 都说出原因和下一步，修好以后不用重启引擎或刷新页面就接着用。测试每种一条，放在最能证明它的那层，不重复。
  - 做了：F4 对话的一轮不管哪里出错都结束（`#turn` 出错时结束这一轮、放下忙的状态）；写对话文件失败时，人的消息不发出去并说原因，Agent 回复中途写不进时照样显示、结束，加一条「这次回复没存下」；`EACCES`、`EPERM`、`EROFS`、`ENOSPC` 在 `errorBody` 里统一说成「Can't write <项目里的路径>: …」，不露临时文件名，`omg` 和网页都一样。F2 引擎关的时候（`omg stop`、退出）先于取消 job 给正在回复和排着消息的对话补一条说明，列出没发的消息；引擎被强杀时不补（排队只在内存里）。F3 项目页回到窗口或调用出错时重读项目列表，文件夹没了就只显示「这个项目的文件夹不见了」+ 路径 +「回到项目」「从列表移除」。F1 连不上（`unavailable`）且设了代理时，报错后面加「经过代理 <地址，密码藏起>；在设置 › 网络检查」，技能 › 发现把原因折在详情里。F6 `config_get` 读没设过的设置返回「not set」而不是 404。
  - 测试：`chat.test.ts` 两条（写不进、引擎关时的说明），`engine.test.ts` 的代理和设置各加一句断言，网页流程加「文件夹被删」一步（浅、深、手机截图）。
- [x] **4. 键盘和读屏、验收**：主要的页面（首页、项目页、设置、插件、技能、社区）只用键盘能走完，焦点看得见，图标按钮都有名字，对话框关了焦点回去；网页流程里一步自己检查（按 Tab 走过每页，能聚焦的都有名字）。然后验收：网页流程全过（深色、浅色、手机），任务 1 的路和故障在临时目录里再走一遍，写进 `experiments/M35-acceptance/RESULT.md`，评估跟着改。
  - 做了：网页流程加一步按 Tab 走 16 个页面（首页、项目、项目页、插件、技能、社区、设置的 10 个分区），每一处要有名字、看得出焦点（在它自己、外面的框或它的一部分上）。找到并改了：从菜单开的对话框关了焦点丢（8 个对话框的 `autoFocus` 抢在对话框记下来处之前，去掉，对话框自己聚焦第一个输入框）；登录对话框改用 `useModal`（Tab 圈住、Esc、焦点回去）；项目页侧栏账户按钮、侧栏排序的行没有名字；主题方块、游戏画面看不出焦点。验收在空 `HOME` 里装好重走任务 1 的路和故障，记在 `experiments/M35-acceptance/RESULT.md`：顺带改了文件夹被删时「设计」面板多弹的提示、引擎关时被取消的 job 说原因、代理那句少的句号。网页流程 95 步全过；评估加了一段。
- [x] **5. 回顾**：写进 `docs/retros.zh-CN.md`，决定记进 `docs/decisions.md`；下一个是 M36（用上一整天）。

2026-12-06 计划外：去掉调参（「游戏」的「更多」里的面板、`omg tune`、`preview.tuning` 事件）。旧版在去掉这个功能，维护者让 Next 也去掉。预览注入的桥只留点选元素和录屏，改叫 `preview/bridge.ts`（`/__ohmygame/bridge.js`）。

### M36 任务

2026-12-06 先暂缓，M38 做完后维护者同意接着做。

目标：不等维护者自用，先把「用久了会不会坏」能自动验的验掉。全部在系统临时目录里，Agent 用假驱动（要真 Agent 的地方用便宜的模型、记花费）；量出来的数写进 `experiments/M36-soak/RESULT.md`，指标进速度基准。任务少而大，每个任务自己带验收。

- [x] **1. 几百轮对话**：一个脚本让引擎连着跑几百轮对话（几个项目、几个对话同时，带工具步骤、提问、停、排队、改已发的消息、定时发），中间重启引擎几次；看引擎的内存、打开的文件、定时器、子进程是不是越来越多，对话文件、文件历史、日志、录屏占的地方是不是只按该长的长，第一屏和发一条消息的速度是不是变慢。越用越坏的找到原因修掉；量出来的数和一个能重复跑的脚本（`experiments/soak.ts`）留下。
  - 做了：`bun run soak`（`experiments/soak.ts`），6000 轮，数在 [M36-soak](../experiments/M36-soak/RESULT.md)。修了两处越用越坏的：完成的任务在 6 小时内也只留最近 200 个（`chat show` 的结果带整段对话，堆原来一直涨）；对话先画最近 60 轮，顶上「显示更早的消息」（长对话的首屏原来跟着长度变慢）。打开的文件、句柄、定时器、子进程、日志都平；打开过的对话留在内存里，照内容涨，没改。引擎加了测试用的 `omg test vitals`。
- [x] **2. 大项目**：几千个文件、几百 MB 素材、几百个节点的画布、很长的对话：打开项目、文件树、搜索、画布、一轮的文件快照和撤销、`omg import`、分享打包各要多久，页面卡不卡；慢的、占内存的改掉，加进速度基准。
  - 做了：`bun run bench:big`（`experiments/big-project.ts`，3000 个文件、306 MB 素材、300 个画布节点、300 轮对话），数在 [M36-soak](../experiments/M36-soak/RESULT.md#2-大项目2026-12-06)，都在目标内。修了一处：文件历史的第一个快照把整个项目复制一份（306 MB 的项目多占 325 MB），大文件改成克隆（macOS `cp -c`，Linux `cp --reflink=auto`），现在多占 15 MB，第一轮也快了。
- [x] **3. 页面开很久**：页面开着时引擎重启、电脑睡眠再醒、网络断了又好、同一个项目开两个标签页、手机和电脑同时看：事件流接回来，没收到的补上，不重复、不丢，状态（在忙、排队、生成中）对得上；不用刷新。网页流程加一步。
  - 做了：页面开着时引擎原来照样空闲 30 分钟就退，退了或重启后换端口、登录失效，开着的页面再也连不上；事件流断了也不重连。现在事件流开着算在用；浏览器登录 30 天、和端口一起记在 `<home>/web.json`（只存 SHA-256），重启后同一个地址；页面的事件流自己重连，从看到的最后一条接着收，引擎重启过或漏的不在了就重读数据（输入框的字留着）。网页流程加一步（两个标签页、断流、重启），100 步全过。见 [M36-soak](../experiments/M36-soak/RESULT.md#3-页面开很久2026-12-06)。
- [x] **4. 回顾**。
  - 做了：写进 [retros](retros.zh-CN.md)，决定记进 [decisions](decisions.md)。下一个不另排，交给维护者。

### M37 任务

维护者 2026-12-06 装上打包的桌面版，用出来 13 条（编号是维护者的）。照旧版做，旧版照旧只读。定下的：插件照旧版只在「插件 › 我的」里做和列（第 9 条）；项目还是普通文件夹，新建弹窗照旧版（选类型、写第一句话），第一句话给文件夹起名，重名加数字（第 5 条）。

- [x] **1. 桌面壳**：项目页的游戏（另一个本机端口的 iframe）被当成外面的网址开进浏览器（1）；界面文字能被选中，桌面版照原生应用只让内容可选（2）；滚动条照旧版（8）；本地打的包没有登录和云端的默认值，社区、登录用不了，打包时没有就提醒（10）。
  - 做了：WebKit 把每个 frame 的跳转都交给壳，游戏预览（本机另一个端口）就被开进浏览器；现在本机地址留在应用里，外面的网址才开浏览器。桌面版界面文字不可选，消息、文档、代码、路径、要复制的码和输入框可选。WebKit 不认 `scrollbar-color`，`scrollbar-width` 又让它不用 `::-webkit-scrollbar`，滚动条一直宽宽地显示；桌面版改用 `::-webkit-scrollbar`（8px），「悬停才显示」的区域只在指针在上面时显示（用系统 WKWebView 量过）。打包的提醒说清楚没有默认值就登录、社区、分享都用不了；本机打包从旧仓库的公开值传 `OMG_DEFAULT_*`。
- [x] **2. 首页和新建**：左栏能拖宽（3）；「新建项目」右边照旧版是问号和 +（4）；新建弹窗照旧版，项目页的 + 也用它，重名加数字（5、11）；首页去掉插件卡片，插件项目只在「插件 › 我的」（9）。
  - 做了：左栏右边拖宽（200–360），双击回默认，方向键也行，记在本机。首页卡片、+、⌘N、命令菜单、项目页左栏的 +、项目页的「新建项目」都开同一个弹窗：类型在上，下面写第一句话、选模型，「空白项目」「选择项目」在底下；发出去就建项目、开对话、打开项目，第一句话给文件夹起名。`omg new --auto-name` 遇到占用的文件夹往后加数字（my-game-2），不再报「已经有文件」。插件卡片拿掉了，插件项目不出现在首页、项目页和快速访问，只在「插件 › 我的」（「用 AI 创建」）。模型选择（第 6 条）一起做了：照旧版先是卡片（思考强度、最近用过的），「全部模型」按来源分组，Claude Code、Codex 用它们的图标，Pi 的按公司；新对话列出所有能用的 Agent 的模型，选了哪个就用哪个 Agent。
- [x] **3. 项目页**：模型选择照旧版（6，任务 2 里做了）；「发布」是下拉菜单，没登录时在菜单里说（12）。
  - 做了：「发布」点开是菜单：「发布到 OhMyGame 社区」（没登录时下面写「登录后才能发布」，点了仍是原来的登录再发布）和「导出网页包」。导出网页包是新的 `omg export --web`：有构建的先构建，ZIP 里只有能直接放到网站上的文件（`index.html` 在最上层，没有 `ohmygame.json`）。顺带修了桌面版：WebKit 默认不存下载，导出 ZIP、网页包在桌面版里都没反应；现在存进「下载」（重名加数字），存好在 Finder 里显示。红绿灯照旧版和左栏折叠按钮对齐（tao 的 y 算法和 Electron 不同，换算成 19）。
- [x] **4. 画布**：双击空白处新建节点，能加的节点和旧版一样多，图片、文本节点两边的连接点照旧版（7）。
  - 做了：双击画布空白处在那里弹「添加节点」：文本、文档、表格、图片、视频、音频、3D 模型，工具栏的「添加」也是这些（旧版另有 3D 动画和插件节点，Next 还生成不了、插件也不带画布节点，没放）。文本、文档和图片、视频、音频、3D 节点两边是旧版的连接点：悬停或选中时出现 +，拖到别的节点上连线，点一下弹出能连上的节点（右边「引用此节点创建」只列能读它的，左边「添加上下文」只列它能读的，照引擎 `connect` 的规则），选了就在旁边加上、连好线，挡着别的节点就往下挪；撤销一次拿掉。+ 的大小随缩放调，屏幕上差不多一样大。
- [x] **5. 设置**：Agents 照旧版；服务商去掉多余的字、默认的放最上面，选择框带图标（13）。
  - 做了：Agents 照旧版：「本机 Agent」一组，右上角重新检测；每行是 Agent 的图标、名字和「默认」标记，下面一行「已安装 · v2.1.337」，没登录、没安装时下面给命令；订阅额度缩成一行放右边，旁边「设为默认」。服务商：「默认模型」不管有没有连服务商都在最上面，只列有模型的种类；选项带服务商图标，「自动」写明是哪个模型；去掉分组下的说明，OhMyGame 一行缩成「用账号额度，不用填密钥」。
- [x] **6. 维护者补充（和旧版截图对比）**：有些字大、有多余空白；对话里的输入、输出 token 要不要常驻。
  - 做了：标题栏项目名是 Next 自己的规则把旧版的 13px、中等字重盖成了 16px 常规，去掉；箭头照旧版小一号。对话头上的总 token 和每轮下面的「输入…输出…」一行去掉（旧版都没有），一轮的用量放进它时间的提示里；总用量在设置 › 账户。没改：旧版输入框左下的上下文用量圈 Next 没有；项目页多出来的代码、AI 试玩、设计标签是用的时候打开的，默认照旧版只有游戏、画布。
- [x] **7. 维护者补充（桌面）**：旧版能 ⌘R 刷新、开开发者工具；改动的文件没有绿红的增删数；游戏在桌面版里比浏览器卡，按键时指针会消失。
  - 做了：桌面壳照旧版有应用菜单，「显示」里是重新加载（⌘R）、开发者工具（⌥⌘I）、缩放、全屏，系统是中文就显示中文。一轮的改动在对话里显示增删的行数（引擎存检查点时算）。游戏卡是 WebKit 的：没交互过的跨源 iframe 压到 30 帧、重新加载又回到 30，iframe 和页面共用主线程，游戏收按键时还藏指针。桌面版的游戏改成壳放在面板上的独立 WebView（照旧版的 WebContentsView，`game_view.rs`、`native-game.tsx`）：被菜单、对话框盖住时藏起来，用截图代替；选取元素、录屏经壳转发；对它关掉 60 帧上限，它有键盘时不藏指针。浏览器里照旧是 iframe。`OMG_DESKTOP_DEV_URL` 带路径时登录后打开那一页。量的数据和 Electron 的对比在 [experiments/webview-vs-chromium](../experiments/webview-vs-chromium/RESULT.md)；桌面用系统 WebView 还是自带 Chromium，维护者还没定。
- [x] **8. 验收**：网页流程全过（深色、浅色、手机），重新打包装上，交给维护者再用。
  - 做了：网页流程 97 步全过（新加一步用假壳查桌面版的游戏视图：放到面板上、菜单盖住时换截图、选取经壳、离开项目就拿掉）。带登录和云端默认值重新打包（52.6 MB，包里自检试玩、网页、Pi、桌面壳都过），装上了。桌面用系统 WebView 还是自带 Chromium 和维护者定了：先用 WebKit，以后切 Tauri 3 的 CEF（[决定](decisions.md)）。

### M38 任务

和维护者定的（[决定](decisions.md)、[调研](research/agents.zh-CN.md)）：Claude Code、Codex、Pi 保持原生驱动，别的 Agent 走一个通用 ACP 驱动，都由插件清单声明。旧版照旧只读，ACP 驱动可以参考旧版的 `acp.ts`。

- [x] **1. 插件声明 Agent，ACP 驱动**：插件清单加 `agents`（id、名字、图标、驱动 `acp` 时的命令和参数、登录命令、安装地址），内置三个也写成清单；引擎加通用 ACP 驱动：握手、新建和接续会话（`session/load`、`resume`，有 `fork` 就用来回到某轮和分支，没有就新会话加交接）、发消息、停、`session/request_permission` 成确认卡（照现在的规则：单独的 `omg` 命令不问）、`session/update` 成对话里的消息、思考、工具、计划，`available_commands_update` 成 `/` 菜单，`configOptions` 成模型、思考强度、计划模式，`usage_update` 成用量；MCP 服务器经 `session/new` 交给它，OhMyGame 的说明和 Skill 能交就交（客户端系统提示、额外目录），不能就放进第一条消息。agy、Gemini CLI、OpenCode 三个插件随包预装（照旧版插件的清单）。设置 › Agent 列出插件的 Agent。测试用一个假的 ACP Agent；真机：三个 CLI 在临时家目录里握手，OpenCode 用免费模型真聊一轮。
  - 做了：清单 `agents`（`readAgents` 校验）；`chat/acp.ts` 一个驱动（握手、`resume`/`load`/新建、确认卡、消息和工具、`/` 命令、模型和思考强度、计划模式：有自己的 plan 模式就切过去，没有就在消息前说明并拒掉改东西的步骤、用量：回答里的 token 和 `usage_update` 的费用差）；`chat/agents.ts` 读随包和装了的插件；`OMG_<ID>` 像 `OMG_CLAUDE` 一样指程序；三个插件随包。假 Agent `test/fixtures/fake-acp.ts` 8 个测试。真机（临时家目录）：agy、Gemini 没登录各自说要登录，OpenCode 列出 10 个模型和 `/init /review /compact`，免费模型真回了一轮。
  - 没做：`session/fork`（ACP 还是草案），回到某轮和分支走新会话加交接；思考过程和 `plan` 更新（待办清单）不显示，和别的驱动一样；ACP Agent 不在启动时探登录（会在它的历史里留会话），聊的时候报没登录就记下。随包的 Agent 插件在插件页还是「可添加」，任务 4 一起理。
- [x] **2. 对话中换 Agent**：模型菜单在对话里也列别的 Agent 的模型（本 Agent 的在前）；选了别的 Agent，下一条消息起换过去：对话记下每个 Agent 的会话和它看到哪一条，第一次去带交接（说过的话、`omg chat show` 能看全部），换回来接着它自己的会话，补上离开后说的和改了的文件；时间线上一条「换成 …」；思考强度、计划模式跟着各自的 Agent；`omg chat send --agent`。测试：假 Agent 来回换只开两个会话、换回来接的是原会话、补的内容对；真机 Claude Code → Codex → Claude Code 一遍。
  - 做了：对话元数据 `others` 记下离开的 Agent 的会话、看到的最后一条、模型和思考强度；`chat_send --chat --agent` 换过去，时间线一条 `switched`（「换成 …」）；第一次去带整段对话（别的 Agent 的回复标它的名字），回来接自己的会话，只补离开后说的和改过的文件；回到某条消息时那一点不是当前 Agent 的会话就走交接，并清掉 `others`（别的 Agent 再来时重新带整段）；对一个要换 Agent 的消息不插话。模型菜单在对话里也列别的已就绪 Agent 的模型（本 Agent 的在前），选了就随下一条换。测试：两个假 ACP Agent 来回换只开两个会话、回来接原会话、补的内容和改过的文件对、回退后重来。截图（深色、浅色、手机）在 `experiments/web-shots.ts` 的示例对话里（先 Claude Code 后换假 Agent），截图里的 OpenCode 是假 ACP Agent。
  - 留给验收：真机 Claude Code → Codex → Claude Code（要用维护者的登录，会进他们的会话历史）。
- [x] **3. 原生的 `/` 命令**：Claude Code、Codex 的内置命令里在对话里有意义的，一个个在真 CLI 上试，能用的进 `/` 菜单（Codex 的 `/review`、`/compact`、`/init` 走 App Server 对应的方法）；`/model`、`/clear` 这类界面已经有的不列。
  - Claude Code（2.1.337，临时 Git 项目里用 haiku 每个跑一次，记录目录和 `/insights` 写的 `~/.claude/usage-data` 都删了）：能用、进菜单的加了 `/init`、`/code-review`、`/simplify`、`/verify`、`/goal`（原有 `/compact`、`/context`、`/usage`）；`/security-review` 要 Git 远端，`/insights` 读所有项目的会话，`/recap`、`/mcp`、`/rename` 界面已有，都不列。注意这台电脑的环境里有 `ANTHROPIC_API_KEY`，这几次花的是它。
  - Codex：`/review`（`review/start`，带话就按话看，没有就看未提交的改动，不是 Git 项目就看代码）、`/compact`（`thread/compact/start`，自己一轮，轮 id 从 `turn/started` 来）、`/init`（照它自己的做法发一段请求写 AGENTS.md）；接口照 codex-cli 0.172.0 生成的类型写，假 Codex 测过。在真 Codex 上跑一轮被权限拦下了，留给验收。
  - ACP Agent 的命令本来就是它自己报的（任务 1），Pi 照旧。
- [x] **4. 启动引导和添加 Agent**：推荐 Claude Code、Codex、Gemini CLI、OpenCode、agy，自带 Pi；检测本机已装的 CLI，装了的直接能用，没装的给装法和登录命令；设置 › Agent 能加别的 ACP Agent（插件）。网页流程加一步（深色、浅色、手机）。
  - 照 M32 定的不做弹窗引导：设置 › Agent 分「本机」和「更多 Agent」，后者按推荐顺序（Gemini CLI、OpenCode、agy）给安装说明链接和安装命令，最后一行「其他 Agent」去插件页；首页「连一个模型就能开始」多一个「用 Agent」；随包的 Agent 插件不在插件页「发现」里列（不用添加就能用）。网页流程加两步：模型菜单换 Agent 再换回来、设置 › Agent（深色、浅色、手机），99 步全过。流程和截图脚本里本机的 Gemini、agy 不出现，OpenCode 是假 ACP Agent，免得列模型时在真 CLI 的历史里开会话。
- [x] **5. 验收和回顾**：网页流程全过，重新打包装上，交给维护者；写回顾和下一个里程碑。
  - 做了：网页流程 99 步全过，重新打包装上，装好的引擎在这台电脑上认出 6 个 Agent（Claude Code、Codex、Pi、Gemini CLI、OpenCode、agy）。回顾在 [retros](retros.zh-CN.md)。下一个里程碑不另排：要维护者做的是下面三项真机验收和照旧的自用，有记录时插队；M36 照旧暂缓。
  - 交给维护者：① 一个对话里 Claude Code → Codex → Claude Code（回来时它该知道 Codex 做了什么）；② 真 Codex 上 `/review`、`/compact`、`/init` 各一次；③ 登录 Gemini CLI、agy 后各聊一轮（模型菜单、确认卡、停）。

### M39 任务

维护者 2026-12-06 定的（[已定的事](#8-已定的事)）：先放在 `WhiteTowerAI/ohmygame` 的 `next` 分支（推过一次，之后不跟着推，还在「初始化」，只在 `dogxii/ohmygame-next`）；插件替换时直接换掉旧的；导入做成到期删的兼容代码；去背景不留；旧版的实践文档搬过来。替换的时间和方式还没定，这里只做换过来之前 Next 自己要做好的。

- [x] **1. 兼容规则和实践文档**：照旧版写 [兼容](compatibility.zh-CN.md)；`AGENTS.md` 加不写冗余代码、测试和文档聚焦的规则。照新规则查一遍存下的数据：都带 `version`，读不懂的不覆盖（`plugins/module.ts` 读到别的版本就当空的，会写掉），各修掉并加测试。
  - 做了：[兼容](compatibility.zh-CN.md)、`AGENTS.md` 的两节。存下的数据一处一处查：设置、插件状态、插件密钥、服务商密钥、搜索密钥、自定义服务商、定时消息、MCP 服务器的值、MCP 客户端（坏了的）、分享状态读不懂时原来都当空的再写掉（分享会把游戏当新的再上架一次），现在都不覆盖、改动被拒绝并说原因。各处原来各写一遍的读法合成 `stored.ts` 一个，项目列表、配对设备、网页登录也改用它。`config.json` 加上 `version`。测试：`test/stored.test.ts` 一张表（每个存储放别的版本和坏了的文件），插件和分享的各在原来的测试里加一段。画布的文件原来就拒绝；旧版的 v1 画布让人「用旧版打开一次」，旧版停了以后不成立，放进任务 4。
- [x] **2. 给 Agent 看的文字：仓库里的**：照 [poteto 的提示词](https://github.com/InDreamer/agent-text-audit-prompt)第 1、2 步（维护者 2026-12-06 同意）：列出 `AGENTS.md` 和它叫人读的文档，每条分成「重复代码的」（删）、「能机器查的」（改成检查、测试，再删文字）、「只能靠判断的」（留，写短）。比如 `compat:` 过期由 `bun run check` 查；`AGENTS.md` 叫人先读整份计划（300 KB），改成只读第 9 节和当前里程碑。不做对照实验（仓库里的文字只给我自己用，跑一轮不值）。
  - 做了：`AGENTS.md` 和它叫人读的 `docs/evolution.zh-CN.md` 逐条过。删掉重复代码和类型的：条目要声明风险等级（`defineEntry` 的类型要它）、两份语言文件的 key 都要有（`zh-CN.ts` 的类型是 `typeof en`）、包只能用自己列的依赖（Bun 装法本来就挡）。改成检查再删文字的：`compat:` 标记要写清什么时候删、过期就失败（`scripts/check-compat.ts`，在 `bun run lint` 里；现有的 5 处照它改写）；测试的局域网地址和钥匙串由 `vitest.config.ts` 设（原来靠 `bun run check` 前手动带 `OMG_LAN_ADDRESS`）。剩下的只能靠判断，合并写短。「改之前先读计划」从整份 300 KB 改成第 9 节和当前里程碑。`evolution` 里没做过的 `devkit`、`claude plugin eval` 那套换成这次的做法。`AGENTS.md` 5.7 KB → 4.3 KB。
- [x] **3. 给 Agent 看的文字：随包的**：照提示词第 3、4 步，对随包给用户 Agent 的文字做盲评对照实验：每个驱动的说明（`chat/*.ts` 的 `INSTRUCTIONS`）、`skills/ohmygame/SKILL.md`、MCP 条目的说明。用 Codex 跑（维护者的登录，记花费），1–2 个照 H1 的真任务，A 全部、B 只留领域的、C 最少，各 3 次，新的临时文件夹；先写下删的规则再跑；查记录里实际读了哪些文件；只给评分的模型看去掉名字的改动和做出来的游戏，加自动探测（能不能开、能不能玩、素材在不在）。输不了的删掉，反复出的错改成测试，不加文字。结果写进 `experiments/M39-text/RESULT.md`。
  - 做了：A、B、C 各 3 次（Codex `gpt-6.2-sol`，H1 的任务，约 45 分钟），盲评用 `gpt-6.1-sol`。9 次全是 8/8 和 10/10：任务太容易，分数到顶分不出来。记录里看得出：9 次没有一次读 `ohmygame` Skill（A 对 B 没差别）；没有说明的 C 去用命令行，在沙箱里连不上引擎、想自己起一个，再请人批准在沙箱外跑，每次要点 5–11 张卡（A、B 1 张）。所以说明留着，Skill 也留着（它主要给对话外的 Agent，这次没量）。反复出的错改成检查：对话里 `omg` 连不上引擎时不再起野引擎、等 15 秒，直接说用这个对话的 MCP 条目（`cli.test.ts` 测）。探测量错的两处（job 状态、jobs 被轮询挤满）修了、统一重算，偏离写在 [结果](../experiments/M39-text/RESULT.md)。
- [x] **4. 导入成兼容代码、网页里能搬**：`legacy/import-*.ts` 标 `compat:`；首页发现旧版的数据、还没搬过时说一句，点了照 `omg import` 的计划给人看要搬什么、再搬，搬完不再说；设置 › 这台电脑里也能再搬。真数据的副本里验：服务商的 key 搬没搬过来（没验过），没搬的说清楚；旧版 v1 的画布板子和 `assets.json` 现在叫人「用旧版打开一次」，改成 Next 读的时候迁移。
  - 做了：`legacy/import-settings.ts` 把旧版的服务商 key（Pi 的 `auth.json` 里的 key、`meshy.json`、`tripo.json`、插件里加密存的、属于某个服务商的 key）、自定义服务商（Pi 的 `models.json`，连同 key）、手动设的代理搬进 Next 自己的设置；key 走 `provider key`，媒体服务商的插件随之装上；Next 已有的不覆盖。不搬的（OpenAI、Copilot 的登录，豆包语音，GitHub 插件的 token）预览和结果里一句说清，OhMyGame 的登录并进同一句。`omg import` 的预览总会回答（带 `count`），首页拿它判断有没有要搬的：有就说一句，「看看要搬什么」打开一张逐行列的表（项目、Key、自定义服务商、代理），搬完不再说，「以后再说」记在这台浏览器；设置 › 这台电脑多一行，随时再搬。旧版 v1 的画布板子（位置在 `canvas/editor/<id>.json`）和 v1 的 `assets.json`（按路径记，加上 `canvas/assets.json`）由 `legacy/old-canvas.ts` 读成第 2 版，Next 下次改动时写第 2 版；读不懂的照旧不覆盖。测试：`omg import` 那条命令行测试加上旧版设置（key、登录、自定义服务商、插件的加密 key、代理，Next 已有的 fal 不被覆盖，输出不带任何 key，再跑什么都不搬）；画布测试加 v1 板子和 v1 素材记录，改一次写成第 2 版，布局文件坏了不覆盖。测试和截图不再碰这台电脑的旧版（`OMG_APP_FOLDER`）。**真数据副本**（只复制设置文件）预览：DeepSeek、Meshy、Tripo 的 key 和 4 个自定义服务商要搬；OpenAI、Copilot 登录，豆包语音，GitHub token 不搬，都说了；在真的旧版文件夹上只预览一次（1.1 秒，19 个复制、1 个原地）。截图看过浅色、深色、中文、手机。
- [x] **5. 删掉旧版桥接**：旧版停了它就没了。`legacy/bridge.ts`、`daemon.ts`、`mcp.ts`、`fake-legacy*.ts`、`legacy-smoke.ts`、`legacy.root` 设置、画布里交给旧版跑的节点都删；去背景（`omg image remove-bg`、`bg-models`）不留；3D 动画（`gen animate`）看 Meshy、Tripo 插件能不能做，不能就记进对照表的「还少的」；对照表、Skill、文档跟着改。
  - 做了：`legacy/bridge.ts`、`daemon.ts`、`mcp.ts`、`import-settings.ts`、假旧版和它的画布、`legacy.test.ts`、`legacy-smoke.ts`、`legacy.root` 设置和它的检查、设置 › 这台电脑里「OhMyGame 应用」一栏都删了；`gen`、`models`、`canvas gen` 只走插件和 Codex Image。`omg import` 拆成自己的 `legacy/import.ts`。随之没了的：去背景（定了不留）、3D 动画（Meshy、Tripo 插件都不做，记进对照表）、用旧版的模型生成、`project guide`、`web fetch`、`plugin fork`（旧插件的）。原来 `omg import` 搬的「设置」只是拷给旧版守护进程用，Next 自己一样都没读到：服务商的 key 其实没搬过来，放进任务 4。命令行测试里旧版那组改成 Codex Image 加画布的一组；网页流程画布那几步改用 Codex Image。
- [x] **6. 插件换到 `ohmygame-plugins` 的准备**：列出旧仓库里的插件和 Next 随包的对照（哪些 Next 已有、哪些要写、哪些不要了）；索引照旧版 v2 的形状，替换时用旧的地址、topic 和公钥。在 `ohmygame-plugins` 起分支或改仓库之前先问维护者。
  - 做了：只读对照了旧仓库 `origin/main` 的 36 个插件和 Next 自带的 22 个，写进 [插件 › 换掉旧版的插件仓库](plugins.zh-CN.md#换掉旧版的插件仓库)：16 个两边都有、2 个改了名、13 个要写、5 个不要了，以及换的四步。Next 现在就认旧市场的签名公钥 `ohmygame-market-1`（索引默认还关着，不影响什么）；topic 和索引地址到换的时候再改，现在改会让旧版的索引任务扫到 Next 的插件仓库。`ohmygame-plugins` 没动。
- [x] **7. 验收和回顾**：检查和网页流程全过；回顾，下一个是 M40。
  - 做了：`bun run check` 全过，网页流程 101 步全过，CI（Ubuntu、macOS）见下一次推送；[回顾](retros.zh-CN.md#m392026-12-06)。

### M40 任务

照 [Windows 调研](research/windows.zh-CN.md)，先做到「能装、能开、能用 Claude Code 做游戏」。任务 1 在 Mac 上就能做。任务 2 起在 GitHub Actions 的 `windows-latest` 上跑（维护者 2026-12-06：不找同事、不装虚拟机；2026-12-06 `dogxii/ohmygame-next` 已公开、开了 Actions）。

- [x] **1. Mac 上能做的**：`findProgram` 和插件的 `programs.find` 按 `PATHEXT` 找，`.cmd` 的经 shell 起并转义参数（分享时的 `npm` 同样）；`omg` 后台起引擎加 `DETACHED_PROCESS`、`CREATE_NEW_PROCESS_GROUP`；`install.ps1`（下 zip、核 SHA-256、解到 `%LOCALAPPDATA%\omg`、加进 PATH）和 `omg update` 先改名再换 `.exe`；打包出 `windows-x64` 的 zip；测试里 `#!/bin/sh` 的假程序改成 Node 脚本加一个起法；Rust 在 Mac 上交叉编译过一遍。 2026-12-07 完成（在 `windows` 分支上和 CI 来回九轮，合进 main）：`process.ts` 的 `programIn`（按 PATHEXT）、`spawnProgram`（cross-spawn 起 `.cmd`）、`killProgram`（Windows 上 `taskkill /T` 连同 `.cmd` 起的程序一起停，不然 npm 装的 Codex、Claude Code 停不掉、文件夹一直被占）、`openProgram`（按 PATH 找，不让 Windows 目录里的 explorer 先上）；`OMG_CLAUDE` 这类路径也补扩展名（引擎和 Rust 都是）。`omg` 起引擎：分离、新进程组，**不把自己的标准句柄传下去**（Windows 默认把能继承的句柄全给子进程，调 `omg` 的脚本会一直等到引擎退出——测试大面积超时就是这个），工作目录放在引擎的 home；`omg project rename` 先离开要改名的文件夹。`canonicalize` 去掉 `\\?\`。项目里的相对路径一律用 `/`（`relative.ts`，命令行显示也是）。插件进程在临时目录里跑、带 `SystemRoot`；`programs.find` 带 `*` 的路径和 `@data/` 也按 PATHEXT。画布和预览的监视在项目要移动时放手；改名在 Windows 上等几秒让刚停的程序放手。`omg stop` 等引擎真退出再返回（顺带修好了 main 上 Ubuntu 偶尔留下临时目录）。包**还是 `.tar.gz`**（Windows 10 起自带 tar，`install.ps1` 和 `omg update` 用 System32 的那个；Git 的 tar 把 `C:` 当远程主机），不另做 zip。`install.ps1`（核 SHA-256 用 .NET：从 PowerShell 7 起的 Windows PowerShell 载不了 `Get-FileHash`；`OMG_KEEP_PATH` 给测试）；`omg update` 在 Windows 上整个目录挪不动时逐个挪，跑着的旧文件留到下次更新删；release 加 `win32-x64`。测试：假程序改成 `writeProgram`（Windows 上写 `.cmd`），Windows 上 `PATH` 只留一个名字、临时目录用长路径名；跳过的：Unix 权限位、Linux 钥匙串、`install.sh`、macOS 签名、保持唤醒（Windows 上还没有）、Unity 和 Unreal（按 macOS 的安装位置布置，任务 3）、Blender（假的是 `.cmd`，不收多行参数）。Rust 在 Mac 上用 `--target x86_64-pc-windows-msvc` 跑 clippy。CI：`ci.yml` 加 `windows-latest`（测速只在 macOS、Linux 跑），`windows.yml` 删掉。
- [x] **2. Windows 上跑通**：CI 加 `windows-latest`：`bun run check` 全过；`install.ps1` 从打出的包装上、`omg doctor`、起引擎、开网页截图；修出来的问题。真 Agent 做游戏在 CI 上不跑（要登录）。 2026-12-07 完成：`ci.yml` 的 `install-windows` 在 Windows 上打包（包自己的试跑：引擎跑在包里的 Node 上、`omg new`、`omg play`、Pi 和假模型改文件），用 Windows PowerShell 跑 `install.ps1` 装到临时目录，`scripts/installed-shots.ts` 跑 `omg doctor`、新建并试玩一个游戏、登录网页，首页和游戏页深色浅色各截一张（传成 Actions 的附件），页面报错或请求失败就算失败，最后 `install.ps1 -Uninstall` 并确认删干净。修的：打包脚本给 `import()` 的路径改成 `file://` 地址（Windows 上 `D:\` 被当成协议），认得 Windows 写法的仓库路径；网页按项目根找文件时认 `\`（`paths.ts` 的 `within`：封面、图标、Markdown 链接、任务归属、插件来源；之前 Windows 上封面 404）；测试里本机多人服务用任意端口（几个测试文件的引擎同时起，都看到 43139 空着，抢输的那个挂住，Ubuntu 上偶发）；ACP 的 Agent 还在启动、或正在设模型时按停止，停止被丢掉、消息照发，这一轮停不下来（慢的 Windows 机器上撞到；现在记住停止、不再发消息，有测试）。看到没改的：模型菜单没打开时写「Loading models…」（打开才去问，macOS 一样）。
- [x] **3. 桌面壳和剩下的**：Tauri（WebView2）编出来、开得起引擎、关窗照 macOS；钥匙串先放文件；引擎类插件补 Windows 的安装位置；截图看深色、浅色。 2026-12-07 完成：CI 的 `desktop-windows` 编桌面壳（clippy 在 Windows 上跑）、`check:desktop` 用它起引擎、开网页、没有 `omg` 时显示自己的页面，再 `--shot` 存屏幕：浅色一张，把 Windows 的应用外观改成深色再一张（标题栏、菜单跟着变）。壳在 Windows 上：先找 `OMG_BIN`、包里旁边的 `omg.exe`、`install.ps1` 装的 `%LOCALAPPDATA%\omg\bin\omg.exe`；调 `omg` 不弹控制台窗口；链接用默认浏览器（`explorer <地址>`），下载完在资源管理器里选中（`explorer /select,`），下载到 `%USERPROFILE%\Downloads`；窗口里的菜单只有「文件」（退出）和「显示」（重新加载、开发者工具、缩放、F11 全屏），编辑快捷键 WebView2 自己有；菜单按系统界面语言出中文；托盘用彩色图标；关窗是隐藏，托盘还在，和 macOS 一样；`icons/icon.ico`（Windows 编译要它）从 icon.png 做。标题栏用系统的（旧版在 Windows 上把窗口按钮放进页面，要时再做）。钥匙串：Windows 本来就落到文件（`secrets.ts`，在用户目录下，Windows 默认只有本人能读），不改。引擎类插件：Unity 找 `C:/Program Files/Unity/Hub/Editor/*/Editor/Unity.exe`，Unreal 找 `C:/Program Files/Epic Games/UE_*`，`check` 在 Windows 上用 `UnrealEditor-Cmd.exe`（插件里新的程序 `commandlet`；`UnrealEditor.exe` 是窗口程序，不往终端打），`build` 用 `Build.bat`、平台 `Win64`；路径里认 `\`（版本号、编译错误的文件名用 `/`）；`programs.find` 里 `C:/…` 从盘的根开始（之前成了「C 盘的当前目录」）。两个插件的测试按所在系统布置安装目录，Windows 上不再跳过。顺带修了 Codex 偶发卡死：`turn/start` 的回复和这一轮的开始、结束在同一次读到时，结束先处理，回复又把做完的那一轮记成进行中，下一轮的结束对不上就一直等（Ubuntu 上几次 20 秒超时都是它；假 Codex 加 `FAKE_CODEX_ONE_WRITE` 一次写出，有测试）。没做：窗口比屏幕大时缩小（CI 的屏幕 1024×768，窗口 1280 宽）、开第二次时回到已开的窗口（单实例）、开始菜单的快捷方式。
- [x] **4. 验收和回顾**：CI 上的截图和安装都过；真机走一遍留到维护者有 Windows 时；签名等维护者定。 2026-12-07 完成：main 上五个 CI 任务全绿（三个系统的检查、Windows 安装、Windows 桌面壳），截图看过：网页的首页和游戏页、桌面壳的深色浅色都对；回顾写进 [retros](retros.zh-CN.md)，决定记进 [decisions](decisions.md)。验收时发现 Windows 的 Release 没带桌面壳（只有 macOS 加 `--desktop`），改成也带，CI 的安装那一项按 Release 的样子打包（带桌面壳），包自己的试跑也在 Windows 上起一次桌面壳；[真机清单](real-device.zh-CN.md)加了 Windows 一份。

