# H10 调研：旧插件真正在用的，和新扩展模型的草案

日期：2026-12-05 · M7 任务 6 · 只读了主仓库 `origin/dev`（06b1fa5c0）和插件仓库 `ohmygame-plugins`（0fd5388）

## 结论

**旧插件系统的大部分贡献点没人用。** 插件仓库 39 个插件只用到 13 种贡献点，一共用了 72 次，其中 4 种（Skill、模型商、命令、工具）占了 46 次（64%）；
文档里有、却没有一个插件用的有：画布节点、预设、主题、预览设备、预览滤镜、输入映射、浏览器快捷键、路由、模块。
宿主这边是 105 个文件、约 2.8 万行（不算测试和样式），文档 30 节、3,000 行。

**用得上的都能放进「一组目录条目 + 可选界面 + Skill」**，只多两样：密钥和网络白名单（模型商离不开），以及模板（`omg new` 用）。
写插件要懂的概念从旧版的二十多个降到 7 个。

## 数据

### 39 个插件用了哪些贡献点

| 贡献点 | 插件数 | 例子 | 新模型里是什么 |
| --- | ---: | --- | --- |
| `skills` | 17 | aseprite、godot、tiled | Skill（插件里的 `skills/`） |
| `providers`（模型商） | 15 | fal、minimax、elevenlabs、meshy | 带 `provides` 的目录条目 |
| `commands` | 9 | godot「在编辑器里打开」、feishu | 目录条目 |
| `tools`（给 Agent 的工具） | 5 | godot、pixelfx、game-tests | 目录条目（每个条目本来就是 Agent 的工具） |
| `panels` | 5 | level-editor、pixelfx、taptap | 界面 |
| `agents`（编程 Agent） | 4 | gemini-cli、codebuddy-code | 对话的驱动（另一回事，见「不放进来的」） |
| `mcpServers` | 4 | godot、unreal-engine、computer-use | 目录条目（引擎把 MCP 工具登记成条目，和旧版桥接一样） |
| `settings` / `configuration` | 4 / 21 | 密钥、路径 | `secrets`、`settings` |
| `assetSources` | 3 | pixel-sprites、sketchfab | 带 `provides: "assets"` 的目录条目 |
| `instructions` | 2 | computer-use、game-tests | Skill |
| `projectTypes` / `templates` | 2 / 1 | godot、taptap-maker | 模板 |
| `hooks` | 1 | computer-use | 不做 |

没人用的：`canvasNodes`、`canvasPresets`、`themes`、`previewDevices`、`previewFilters`、`inputMaps`、`browserShortcuts`，以及文档里的「模块」「路由」。

### 插件有多大

| 插件 | 代码行 | manifest 行 | 说明 |
| --- | ---: | ---: | --- |
| elevenlabs（模型商） | 162 | 125 | 一个 `media/adapter.js`：`start`、`check`、`cancel`、`models`、`voices` |
| minimax（模型商） | 182 | 337 | manifest 比代码长：每个模型的比例、时长、声音都写在 manifest 里 |
| fal（模型商） | 599 | 231 | 模型从 fal 的接口现查 |
| pixel-sprites（素材来源） | 1,045 | 104 | |
| sketchfab（素材来源） | 797 | 113 | 加命令和设置 |
| godot（项目类型 + MCP） | 723 | 116 | |
| level-editor（界面） | 3,687 | 42 | 一个面板 |
| pixelfx（界面 + 工具） | 50,844 | 139 | 大头是打包进去的界面 |

模型商插件的代码本身不大，大的是 manifest：模型能力（比例、分辨率、时长、声音）是写死在 JSON 里的，宿主要懂几十个字段。
旧版要懂的概念（manifest 顶层字段、贡献点、`activation`、`appliesTo`、`capabilities`、`entrypoints`、`ui`、`configuration`、`%key%` 翻译、API 版本、沙箱的 `host.*`）超过 20 个。

## 新扩展模型（草案）

**一个插件是一个文件夹**，根上一个 `omg-plugin.json`：

```json
{
  "name": "fal",
  "version": "0.1.0",
  "description": "fal.ai's image, video and audio models",
  "secrets": { "apiKey": "fal.ai API key, from fal.ai/dashboard/keys" },
  "network": ["queue.fal.run", "api.fal.ai", "*.fal.media"],
  "entries": "./entries.mjs",
  "skills": "./skills",
  "ui": "./ui/index.html",
  "templates": "./templates"
}
```

除了 `name`、`version`、`description`，都可以没有。七个概念：

1. **目录条目**（`entries`）：一个 ES 模块，导出和引擎自己一样的条目定义：名字、命令、一句话、风险（read、write、paid、public）、输入的 JSON Schema、`run(input, host)`。
   装上以后条目名加插件名前缀（`fal_generate` → `omg fal generate`），命令行、MCP、Skill、网页都看得见，风险和确认照引擎的规矩来。
   - `provides: "image" | "video" | "audio" | "3d"` 的条目是模型商：引擎的 `gen` 和画布的模型菜单会列它的 `models` 条目、用它跑。
   - `provides: "assets"` 的是素材来源：`assets search` 会一起搜。
   - 想直接用现成的 MCP 服务器，`entries` 写成 `{ "mcp": ["node", "server.mjs"] }`，引擎把它的工具登记成条目，和旧版桥接的做法一样。
2. **host**：`run` 拿到的第二个参数，只有几样：`host.fetch`（只到 `network` 里的地址，`auth: true` 时引擎替它加密钥，插件看不见密钥）、`host.progress`、`host.signal`、`host.project`（当前项目的路径和读写，出不了项目）、`host.save(file, bytes)`（存进 `.ohmygame/media/`，登记成素材）。
3. **密钥**（`secrets`）：名字和一句说明。存在系统钥匙串里（和登录一样），`omg plugin config fal apiKey` 或网页的插件页里填。
4. **网络**（`network`）：能连哪些地址。装的时候给人看；`host.fetch` 照着拦。
5. **Skill**（`skills`）：放进去的 Skill 装到引擎的 Skill 目录，`omg setup` 给 Agent 的时候一起给。旧版的 `instructions` 也写成 Skill。
6. **界面**（`ui`）：一个网页，项目页「+」菜单里多一个面板，放在不带同源权限的 iframe 里。它只能通过 `postMessage` 调这个插件自己的条目和只读条目，和 `@omg/client` 同一套调用。
7. **模板**（`templates`）：`omg new --template fal/<名字>` 用的文件夹。

**装和登记**：

- `omg plugin add <GitHub owner/repo[@tag] | 文件夹>`：下载 release 的压缩包（或复制文件夹）到 `~/.ohmygame-next/plugins/<name>/`，校验 `omg-plugin.json`，把要用的网络、密钥、风险最高的条目给人看，`--yes` 才装。
  `plugins.json` 记下来源、版本和压缩包的 sha256。
- `omg plugin list | remove | config`。引擎启动时、`plugins.json` 变了时加载；条目随 `catalog.changed` 事件出现、消失。
- 插件的代码在单独的 Node 子进程里跑（一个插件一个，闲了就停），崩了不带倒引擎；`run` 超时由引擎的任务管。

**不放进来的**：

- 编程 Agent（gemini-cli 这类）：它们是对话的驱动，不是条目。Next 的对话已经有驱动接口（Claude Code、Codex、测试用的假 Agent），等有人要第三个时，按 ACP 加一个通用驱动，比每个 Agent 一个插件省事。
- 钩子、主题、预览设备和滤镜、输入映射、画布预设：没人用。
- `%key%` 翻译：manifest 里的文字直接写英文；界面上的翻译插件自己带。
- 模型能力写在 manifest 里：改成 `models` 条目现返回（fal 已经是这样查的），manifest 不用懂比例、时长这些字段。

## 怎么验证（任务 7、8）

- 任务 7：实现 `omg plugin add/list/remove/config`、加载、子进程、`host`，再用新模型重写 elevenlabs（旧版 162 行代码 + 125 行 manifest）。比代码量和要懂的概念。
- 任务 8：再重写一个素材来源（pixel-sprites）和一个界面插件；让 Claude Code 只看文档从零写一个能用的插件。

H10 成立的标准不变：每个插件的代码和概念都比旧版少一半以上；Agent 能从零写出能用的插件。

## 任务 7：骨架和 ElevenLabs（2026-12-05）

照草案实现了装、卸、配置、子进程和 `host`（见 [插件](../../docs/plugins.zh-CN.md)），然后把 ElevenLabs 重写成 [`plugins/elevenlabs/`](../../plugins/elevenlabs/)：五个条目（`speak`、`sound`、`music`、`transcribe`、`voices`），功能和旧版一样。

| | 旧版 | 新版 |
| --- | ---: | ---: |
| 代码 | 162 行 | 134 行 |
| manifest | 125 行 | 8 行 |
| 合计 | 287 行 | 142 行（49%） |
| 要懂的概念 | 20 多个（贡献点、`providers.media`、`auth.header`、模型能力字段、`host.submit`、`responseType`、`%key%`……） | 7 个：manifest 的 `secrets`、`network`、`entries`；条目（名字、风险、输入的 JSON Schema、`run`）；`host` 的 `fetch`、`save`、`read` |

合计少了一半多；代码本身只少 17%，因为模型的限制（字数、时长、比例）从 manifest 挪进了条目的输入 Schema。新版多得到的：每个模型能力直接是命令行参数和 MCP 工具参数，Agent 能用 `--help` 看；旧版只有应用的生成界面认得这些字段。

没做到的：真 ElevenLabs 没调（要付费的密钥），只测了装、条目、要密钥；`provides` 还没接进 `gen` 和画布。

## 任务 8：素材来源、面板、Agent 从零写（2026-12-05）

**pixel-sprites**（素材来源）重写成 [`plugins/pixel-sprites/`](../../plugins/pixel-sprites/)：`search`（按意思搜 140 万个 16×16 精灵，中文常用词也行）、`add`（存成清楚、透明的 PNG，1、4、8 倍）。为它加了 `host.data`（插件自己能写的文件夹，放 12 MB 的搜索数据和页）和 `host.write`（写到项目里的路径）。真机：临时目录里装上、搜「red dragon」「剑」、加一个 8 倍的进项目，都对；第一次下载 Hugging Face 的数据 27 s 到 3 分钟（网速），之后一次搜索 150 ms。

| | 旧版 | 新版 |
| --- | ---: | ---: |
| 插件代码（不算原样照搬的查询引擎 507 行） | 538 行 | 376 行 + 面板 128 行 |
| manifest 和翻译 | 104 + 42 行 | 8 行 |
| 要懂的概念 | 素材来源贡献点、`activate(context)`、`registerCommand` 的 search/fetch 约定（cursor、items、mediaType、thumbnail）、`configuration`、`cacheSeconds`、`dataFolder`、`%key%`…… | 条目、`host.fetch`、`host.data`、`host.write`；面板多一个 `postMessage` 调用 |

代码只少了 30%：大头是数据格式、PNG 编码和中文词表，这些换什么模型都要写。概念少了一半多。新版多了：Agent 能直接 `omg pixel-sprites search`、`add`；旧版只有应用的素材库界面能用。

**面板**：H10 草案的「界面」。插件的一个 HTML 文件放进项目页「+」菜单，在没有源的沙箱 iframe（`srcdoc`）里，用 `postMessage` 只能调自己的条目；页面的颜色、字体、圆角作为 CSS 变量传进去，亮暗跟着换。pixel-sprites 的面板（搜索、分类、缩略图、点一下加进项目）补回了旧版素材库里的样子。没有现成的「画布节点」插件可以重写（旧版 39 个插件没有一个用画布节点，见上面），所以用面板代替；`web-flows.ts` 加了一步：面板调自己的条目成功、调别的条目被拒。

**Agent 从零写**：[`author.ts`](author.ts) 在临时目录里只给 Claude Code 2.1.336 这份[插件文档](../../docs/plugins.zh-CN.md)和 `omg`，[任务](task.md)是写一个 `palette` 插件（条目 + 面板）。脚本之后自己重装、跑、查文件。

| | 第 1 次 | 第 2 次（补了文档） |
| --- | ---: | ---: |
| 用时 | 226 s | 130 s |
| 轮数 | 49 | 27 |
| 花费 | $1.08 | $0.61 |
| 条目能用 | 是 | 是 |
| 面板能用 | 否 | 是（在真网页里点过，亮暗都对） |

第 1 次的面板用了自己猜的消息格式：文档里没写面板怎么调条目、有哪些变量（我先写了代码后补文档漏了）。补上「面板」一节后第 2 次一次写对；但它用了 `<form>`，沙箱没给 `allow-forms`，按钮没反应。这是我们的问题，已加上。它还猜对了文档里没有的 `host.write`，也补进了文档。

**结论**：H10 成立一半。概念都少了一半以上，Agent 照文档 2 分钟写出能用的插件（条目和面板）；代码量只有 ElevenLabs 合计少一半（manifest 几乎没了），pixel-sprites 的代码少 30%，因为大部分是领域代码。
