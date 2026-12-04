# Skills 计划（2026-12）

> **状态**：已完成（2026-12-04）。进度和验收记录在 #1276。Skills 入口仍由 `SKILLS_ENTRY_VISIBLE` 控制，打开它是单独的决定。
> **负责**：Claude 受维护者委托实现和维护。范围有变化时，先和维护者确认，再改本文。
> **依据**：2026-12-02 和维护者的讨论（#1276）；`dev@5cc6917f` 的代码；`ohmygame-plugins` 里 35 个插件的清单（2026-12-02 核对）。
> **本文分工**：第 1–3 节说明做什么、为什么；第 4–7 节说明怎么做、怎么算做完。契约细节以 [skills.md](skills.md) 为准。

---

## 1. 目标

主导航加一个 **Skills** 页，放比插件轻的 Skill：只有知识和文件，不在应用里跑代码，不要授权，没有设置。可以装到**所有项目**，也可以只装到**一个项目**。Skill 的页面要能好好预览图片、动图、视频、音频和 3D 模型，因为做游戏的 Skill（美术风格、打击感、音效、低多边形资产）离开图就说不清。

现状（2026-12-02）：

- Skill 只能装在插件里。35 个官方插件里有 7 个只装了 Skill：aseprite、blender、tiled、web-game-studio、game-studio、douyin-minigame、wechat-minigame。它们照样要走插件的清单、授权和开关。
- 所有插件里的 Skill 加起来 0 张图，插件页没地方展示。
- claude-code-game-studios 的 78 个 Skill 在项目模板里，它是模板插件，不在本计划里。

## 2. 已定的决策

| # | 决策 | 原因 |
| --- | --- | --- |
| 1 | 导航名英文叫 **Skills**，中文叫**技能**（2026-12-03 由 Skills 改），放在「插件」前面 | 和首页、项目、社区、插件一样用中文；输入框菜单里本来就叫技能 |
| 2 | Skill 就是标准 [Agent Skills](https://agentskills.io) 文件夹，不另起格式。OhMyGame 只多读三样，都是可选的：`README.md`（给人看的页面）、`cover.*`（封面）、`preview/`（README 用的媒体） | 同一个文件夹在 Claude Code、Codex 里也能用；会写 README 就会做 Skill 页面 |
| 3 | **不加 `preview.json`**。分类和标签由市场仓库维护；适用的项目类型写在 SKILL.md 标准的 `metadata` 里（见决策 11） | 少一种格式；GitHub 上已有的 Skill 装上就能看 |
| 4 | 封面：文件夹根目录的 `cover.*`，没有就用 README 里第一张本地图片。README 只加载 Skill 文件夹里的文件，外链图片不加载 | 不能借图片追踪谁打开了页面 |
| 5 | 所有项目的 Skill 装在 `<data>/skill-library/skills/<name>/`；一个项目的装在 `<project>/.agents/skills/<name>/` | Pi、Codex、OpenCode 自己就读 `.agents/skills`，Claude Code 和插件提供的 Agent 由 OhMyGame 交给它们；随项目进 Git 和导出，发布游戏时点开头的目录本来就跳过 |
| 6 | 项目在 `ohmygame.json` 的 `skills` 里关掉某个全局 Skill：`{"skills": {"hit-feel": false}}`。项目自己有同名 Skill 时，全局的不加载 | 和插件的 `plugins` 开关同一种写法；旧版本会忽略这个键 |
| 7 | 交给编程 Agent 时，不复制 `cover.*` 和 `preview/`；`README.md` 照带 | 媒体不占复制时间；SKILL.md 可能引用 README |
| 8 | 和工具配套的 Skill（Godot、Unity、TapTap 等）留在插件里。Skills 页列出来，但只读，在插件里管理 | 它们要和插件的工具、MCP 一起开关 |
| 9 | 市场：新仓库 `WhiteTowerAI/ohmygame-skills`，签名索引和镜像沿用插件市场那一套。版本取内容哈希，内容变了就算有更新。社区通过 PR 投稿，合并就是审核 | 比插件简单：没有每个插件一个 release 和 tag |
| 10 | 只迁 web-game-studio 和 game-studio，改成预装的全局 Skill。aseprite、blender、tiled、微信小游戏、抖音小游戏继续做插件，它们的 Skill 不进 Skills 市场 | 维护者 2026-12-03 确认（#1276）：这 5 个以后要加工具，避免迁两次 |
| 11 | Skill 可以在 SKILL.md 里写 `metadata: { ohmygame-project-types: "web-game" }`（空格分隔），只在这些类型的项目里加载；不写就是所有类型。大多数 Skill 不用写，只装在需要的项目里就行；这个字段给预装和迁移来的官方 Skill 用（web-game-studio 只用于 Web 游戏，game-studio 用于通用和 Godot）。维护者 2026-12-02 确认 | 预装的 Skill 要按项目类型自动出现。逐个项目复制会有很多份、难更新、弄乱项目的 Git；全部加载又会让 Godot 项目带上 10 个 Web Skill，占上下文、容易用错 |

## 3. 不做的事

| 不做 | 什么情况下重新考虑 |
| --- | --- |
| 给 Skill 加权限或授权 | 不考虑：Skill 不在应用里运行代码，脚本由 Agent 运行，照现有规则问人 |
| 评分、评论、下载量 | 社区投稿多起来以后 |
| 精选列表 | 和插件页一样先不显示 |
| 改插件里 Skill 的加载方式 | 不考虑 |
| 搬运 claude-code-game-studios 的模板 Skill | 它是项目模板，不是 Skill 插件 |
| 跨 scope 移动时连带移动它链接的其他 Skill | 有人真的遇到时；现在写在 [skills.md](skills.md) 里 |

---

## 4. 实现规则

- **一次只做一个 PR**，按第 5 节的顺序。从最新的 `dev` 拉分支，分支名用本文给的；PR 目标是 `dev`，标题用 Conventional Commit，描述写「做了什么、为什么、怎么检查的」，并写明是本文哪个 PR。
- **范围**：只做本文列出的改动，第 3 节的内容哪怕顺手也不做。
- **界面先出草图**：PR 2、2b、4、6 动手前，先把界面在真实页面里渲染出来给维护者看（见下面「本机环境」），确认后再写代码。2026-12-02 维护者认可的草图方向：
  - 发现：合集用宽卡片（标「N 个 Skill」），下面是四列大封面网格，分类用一排圆角标签，悬停播放动图；
  - 详情：左边大预览和缩略图条，下面「介绍 / 文件」；右边名称、一句描述、「安装到这个项目 ▾」（这个项目 / 所有项目 / 选择其他项目）、信息行、「试试」示例、标签；
  - 已安装：按「所有项目 / 项目名」分组的列表，每行一个小图标（不放封面）；插件带的 Skill 折叠在最下面，默认收起；
  - 项目里：面板的 Skills 页签，分「这个项目 / 所有项目（开关）/ 来自插件」，底部「Agent 能用 N 个 Skill」和「添加 Skill」。
- **文案**：短、自然，事实放成一行一行的，不写实现细节（文件名、格式名）。同时写进 `src/renderer/locales/en.ts` 和 `zh-CN.ts`；发给 Agent 的文字用英文。
- **README**：改动主导航或对外功能时，`README.md`、`README.zh-CN.md`、`README.ja.md` 在同一个 PR 里一起改。
- **兼容**：遵循 [compatibility](compatibility.md)。`sources.json` 和 `ohmygame.json` 读不了时不覆盖；迁移代码用 `compat:` 标注移除时间。
- **检查**：按 [CONTRIBUTING](../CONTRIBUTING.md#make-and-check-your-change) 跑完全部检查；界面改动要在渲染出来的页面里实际看一遍，PR 里附截图（中英文、明暗主题）。开 PR 前在本机跑 Codex 只读审查，只修真实的问题，不加过度防御。
- **进度**：PR 合并后，在 #1276 勾选对应的项，留一条进度评论，并更新第 7 节。

### 本机环境（容易踩的坑）

- 新 worktree：先 `bun install --frozen-lockfile`，再 `bun run prepare:preinstalled-plugins`，否则插件相关的测试会大面积失败。不要把主目录的 `node_modules` 链过来，`@ohmygame/*` 会解析到别的代码。
- `bun install` 可能卡在下载 Electron；这时 `node_modules/ffmpeg-static/ffmpeg` 还没有执行权限，FFmpeg 相关测试会失败，与改动无关。
- 截图：daemon 用 `DAEMON_PORT=43210`、独立的 `OHMYGAME_DATA_DIR`，renderer 用 43220 端口（`vite.harness.config.ts`），不要占用维护者自己开发用的 43110/43120。只改 hash 不会重新运行 `main.tsx`，切换主题或语言后要 reload。`ohmygame:language` 在 localStorage 里是纯文本。
- Codex 审查：`codex exec -m gpt-6.1-sol -s read-only -c model_reasoning_effort=high -C <worktree> -o .runtime/codex-review/review-<name>.md "$(cat brief)" < /dev/null`，后台运行。brief 里写清改了什么、哪些是有意的决定。

**遇到下面的情况就停下，先和维护者确认：**

- 某条完成标准不改范围就做不到；
- 需要改本文没有列出的对外契约（插件 API、`ohmygame.json` 的其他字段、项目导出格式）；
- 需要新建 GitHub 仓库、R2 路径、签名 key 或 CI 密钥（这些由维护者创建）。

---

## 5. PR 列表

### PR 1 · `feat/skills-library`：安装和加载（决策 2、5、6、7）— #1277

**做了什么**

- `src/daemon/skill-library.ts`（`SkillLibrary`）：从 GitHub 地址（分支或 tag 可以带斜杠，可以指向仓库里的文件夹或 `/blob/…/SKILL.md`）、本机文件夹或 ZIP 安装；列出、删除、在两个 scope 之间移动；项目开关；列出和打开 Skill 的文件。
- 找 Skill 和复制的逻辑从 `packageSkills` 拆出 `copySkills`（`src/daemon/plugin-conversion.ts`），打包行为不变。只装一部分时，会带上它们链接到的 Skill（`../other/…`）。
- `app.ts` 的 `projectPluginSkills`：插件的 Skill，加上项目没关掉的全局 Skill；Claude Code 和插件提供的 Agent 再加上项目的 `.agents/skills`。安装和移动时的临时文件夹不进项目导出。
- `src/daemon/skill-routes.ts`：`/skills` 系列路由，见 [skills.md](skills.md#routes)。
- `ohmygame.json` 加 `skills`，`schemas/project-1.json` 重新生成。
- `<data>/skill-library/sources.json`（`version: 1`）记录来源；新版本或损坏的文件不覆盖。

**测试**：`test/skill-library.test.ts`。

**文档**：`docs/skills.md`、`docs/README.md`、`docs/plugins.md`。

### PR 2 · `feat/skills-page`：Skills 页（决策 1、3、4、8）

**做什么**

- 导航：`src/renderer/routes.ts` 的 `SidebarPage` 加 `skills`，地址 `#/skills`（PR 4 之前只有已安装的列表，不显示页签；PR 4 加 `?tab=discover`）和 `#/skills/<scope>/<name>?project=`；`src/renderer/app-sidebar.tsx` 的 `SECTIONS` 在「插件」前加一项。
- 新文件 `src/renderer/skills.tsx`（页面）和 `src/renderer/skill-detail.tsx`（详情），`src/renderer/api.ts` 加 `/skills` 的调用。
- **已安装**：按「所有项目 / 每个项目」分组，插件带的 Skill 折叠在最下面（2026-12-03 改：默认收起，避免和自己装的混在一起）。每行有小图标、名称、描述、来源；「⋯」菜单：改范围、在文件夹中显示、删除（「试试」在详情页）。来自插件的 Skill 从 `/plugin-store/plugins` 的 Skill 列表来，每个插件一行，点开跳到插件页。
- daemon 补充：`GET /skills?projects=all`（所有项目各自的 Skill）、`POST /skills/inspect` 和 `/skills/archive/inspect`（安装前先读来源，供选择）、`GET /skills/:scope/:name/folder`（桌面版「在文件夹中显示」）。
- **详情**：左边大预览加缩略图条（封面和 README 里的媒体），下面「介绍 / 文件」两个页签；右边名称、描述、安装范围按钮、信息行（来源、更新时间、大小、包含脚本）、标签。
  - README 用 `src/renderer/markdown-content.tsx` 渲染，图片、视频、音频指向 `/skills/:scope/:name/file`；`.glb` 用 `src/renderer/model-preview.tsx`；外链图片不加载，只显示链接。
  - 「文件」页签：左边文件树，右边预览（Markdown 渲染、代码原样、媒体播放）。
- **添加**菜单：从 GitHub 添加、从这台电脑添加（文件夹或 ZIP）。添加时选范围：从项目里打开默认「这个项目」，否则默认「所有项目」。有同名的问「替换吗」。一个来源有多个 Skill 时，列出来让人选。
- 「在项目中试用」：打开项目，把 `$<name> ` 放进输入框。
- 文案（en、zh-CN），README 三份里提到 Skills 页。

**测试**：`test/skills-page.test.tsx`（分组、详情、添加流程、范围切换）；`test/app-sidebar.test.tsx`（新导航项）。

**文档**：`docs/runtime.md`（项目导航）、`docs/skills.md`（页面）。

**完成**：在桌面版里，从 GitHub 装一个带 README 和图片的 Skill，到所有项目和到一个项目各一次；详情页能看到封面、图片、视频、音频；中英文、明暗主题各截一张图。

### PR 2b · `feat/project-plugins-sheet`：重做项目里的插件面板

维护者 2026-12-02 提出：现在项目里的插件面板（`src/renderer/project-plugins-sheet.tsx`）做得不够好，和 Skills 一起重做。

**做什么**

- 先出草图给维护者看：标题改成「插件与 Skills」，两个页签「插件」「Skills」。
- Skills 页签：「这个项目」（`.agents/skills`）、「所有项目」（每个一个开关，调 `PUT /projects/:id/skills/:name`）、「来自插件」（跟着插件开关，只读）。底部显示 Agent 能用几个 Skill，和「添加 Skill」（打开 Skills 页并带上这个项目）。
- 插件页签按草图重做；保留现有能力：开关、授权、复制到项目、修改历史。
- `project-shell.tsx` 里打开面板的入口文案同步。

**测试**：扩展现有的项目插件面板测试；新增 Skills 页签的开关测试。

**实现说明**：「添加 Skill」直接在面板上打开添加对话框，并选好这个项目，不跳到 Skills 页。底部写「这里开着 N 个 Skill」，不写「Agent 能用」：Pi 还会读用户自己 `~/.agents/skills` 里的 Skill，面板不知道这些。

**完成**：维护者认可草图；关掉一个全局 Skill 后，新对话里 `$` 菜单不再出现它。

### PR 3 · `ohmygame-skills` 仓库（决策 9）

仓库由维护者创建；签名 key、R2 路径和 CI 变量也由维护者配置。

**做什么**

- 结构：`skills/<name>/` 放单个 Skill，`collections/<name>/<skill>/` 放合集（合集根目录的 `README.md` 和 `cover.*` 是合集页）；`categories.json` 给每个 Skill 定分类：玩法类型、美术风格、资产制作、引擎与框架、手感与系统、关卡与数值、剧情与世界观、测试、发布。
- CI 检查：SKILL.md 有 `name`、`description`，名称和文件夹一致；单个 Skill 不超过 20 MB；媒体只能是 `src/shared/media-files.ts` 里的格式；README 里的本地链接都存在；没有符号链接。
- 发布：合并到 main 后，每个 Skill 打一个 zip，生成签名索引 `skills/v1/index.json`（名称、描述、分类、合集、封面、大小、sha256、内容哈希版本），传到 Skills 自己的镜像 `skills.ohmygame.ai`（R2 桶 `ohmygame-skills`），用 Skills 自己的签名 key `ohmygame-skills-1`。参考 `ohmygame-plugins` 的 `src/build-index.ts`、`signing.ts` 和 `.github/workflows/index.yml`。
- 先放 7 个迁移来的 Skill，每个补 `README.md` 和封面（图片可以用 Codex 生成，见维护者的说明）。

**完成**：索引能从镜像下载，签名能用应用里的公钥验证；7 个 Skill 的页面在 GitHub 上渲染正常。

### PR 4 · `feat/skills-discover`：发现页

**做什么**

- daemon：读取并验证签名索引（复用 `plugin-market.ts` 的验证和下载顺序：镜像、GitHub、代理），安装时校验 sha256；来源记成 `{ type: "market", id, version }`（`SkillSource` 加一种）。
- 「发现」页签：合集在上，下面是封面网格，分类筛选；鼠标移到卡片上播放动图或视频。已安装的标「已安装」，有更新的在「已安装」页签显示。
- 更新：市场版本的内容哈希变了就提示更新；本地改过的不自动覆盖。

**测试**：索引验证（签名错、哈希错）、安装、更新提示；页面测试。

**完成**：从发现页装一个 Skill 到项目；市场里改一个 Skill 后，应用提示更新并能更新。

**实现说明**：来源记成 `{ type: "market", version }`（名称就是 Skill 名，不另存 id），并在安装记录里存文件哈希，用来判断「本地改过」。Skill 只从镜像下载（索引里的 `url`），不走 GitHub 和代理：签名和 sha256 已经保证内容。索引沿用插件市场的 `MarketSource`（保存一份，先显示保存的，半小时刷新一次）。合集里的 Skill 只在合集页里显示，浏览时不重复出现在网格里。

### PR 5 · `feat/skills-migration`：预装 Studio Skill（决策 10、11）

**做什么**

- 预装：`config/preinstalled-skills.json` 锁定 web-game-studio、game-studio 两个合集的签名 release（`bun run pin:preinstalled-skills` 更新）；`prepare:preinstalled-plugins` 下载校验到 `.runtime/preinstalled-plugins/skills/`，随应用发布。启动时缺的装到所有项目；只更新自己装的、没改过的那份；删掉或移到项目里的不再装回。
- 迁移（compat，beta.9 和 2027-03-01 后删）：第一次启动时，原来删掉或在所有项目里关掉插件的人，不装对应 Skill；装好后卸载这两个插件；Skill 装不上时保留插件，下次再试。在所有项目里关掉、只在部分项目打开的，先给其余项目的 `ohmygame.json` 写上插件的 `false`；项目 `ohmygame.json` 里插件写了 `false` 的，读的时候当作它的 Skill 关掉，项目里打开某个 Skill 写 `skills` 的 `true`。
- `config/preinstalled-plugins.json` 去掉这两个插件。
- 决策 11：`sessionSkills` 按项目在应用里是什么读 `metadata.ohmygame-project-types`；Skill 详情和发现页显示「项目类型」。
- `ohmygame-skills`：去掉 aseprite、blender、tiled、两个小游戏的 Skill（skills#4）。
- `ohmygame-plugins`：两个插件从插件市场下架，等带预装 Skill 的版本发布之后再做。

**测试**：`test/skill-library.test.ts` 的 preinstalled Skills（全新安装、插件原来关掉、删掉后不装回、只更新没改过的、装不上保留插件、项目开关）；`test/preinstalled-plugins.test.ts` 全新安装时装好 Skill。

**完成**：从上一个版本升级后，原来能用的 Skill 照样能用，原来关掉的照样关着；新装的应用里，Web 游戏项目能用 web-game-studio 的 Skill。

### PR 6 · `feat/save-as-skill`：存成技能

**做什么**（2026-12-03 维护者同意开始，设计如下）

三个入口，同一个做法：在项目的对话里发一条带「存成技能」标签的消息，由 Agent 把技能写进这个项目的 `.agents/skills/<name>/`。不加新的 daemon 接口：项目里的技能本来就能装、能列、能在技能页改成「所有项目」。

- **标签**：`PromptContext` 加一种 `skill-request`。对话里只显示标签（「存成技能」或「存成风格技能」），Agent 读英文的写法说明：文件夹和名称规则、`SKILL.md` 的 `name` 和 `description`、要用的文件放 `assets/`、给人看的 `README.md`、封面 `cover.*`、不写密钥和绝对路径、写完告诉用户名称和 `$<name>`，以及现在只在这个项目里。说明放在 `src/shared/skill-request.ts`。
- **对话**：`/` 菜单加「存成技能」，选了在输入框上方挂上标签，可以再补一句要点，没写也能直接发。Agent 把这次对话里有效的做法存下来；对话还是空的，就按用户这条消息的描述做一个。
- **画布**：选中图片后，右键菜单里有「存成风格技能」。挂上风格标签并打开对话；画布本来就会带上选中的节点。Agent 读图，写出配色（十六进制）、线条、明暗、比例、质感等，把图片复制进 `assets/` 作为参考图，挑一张做封面；`.ohmygame/assets.json` 里记着的 prompt 和模型也写进去。README 直接引用 `assets/` 里的图，不再另复制一份到 `preview/`。
- **技能页**：「添加」菜单加「用 AI 做一个」。从项目里打开时直接用这个项目；否则先选项目（和「试用」同一个选择器）。打开新对话，挂上标签，用户描述要做什么。
- **Plugin Builder**：技能入口显示时，去掉开始页的「技能」起手式。
- **写好以后**：带标签的消息跑完，应用比较这个项目前后的技能，提示「已存成技能 X」，可以点「查看」打开它的详情；`$` 菜单同时刷新。
- 这些入口和技能页一样跟着 `SKILLS_ENTRY_VISIBLE`，打开它就一起上线。

**不做**：Agent 直接装到「所有项目」（在技能页改范围就行）；专门检查技能的工具（规则少，写法说明里写清楚）；画布新编辑器里的入口（画布计划的 PR 8 照着这个右键菜单项做）。

**测试**：`test/composer-context-menu.test.ts`（`/` 菜单的「存成技能」）、`test/composer.test.tsx`（标签挂上、可以只发标签、随消息发出）、`test/prompt-context.test.ts`（新标签的显示）、`test/skills-page.test.tsx`（「用 AI 做一个」）、画布右键菜单的测试。

**完成**：从画布存一个风格技能，新对话里用 `$` 调用它，Agent 能按它画图；从对话存一个，技能页的这个项目下能看到它。

**实现说明**：
- 只挂标签、不写字的消息也能发：daemon 接受带 `skill-request` 的空消息，对话记录保留只有标签的消息，排队的消息带上标签，编辑时标签还在。
- Agent 这一轮改了 `.agents/skills/` 时，这个项目的会话会重新读技能（`onTurnEnded`），所以 `$` 里马上能看到。
- 在桌面版里用 Codex 实测过两次：从画布存出 `etched-foundry-art`，从技能页做出 `aged-brass-ui-buttons`，都出现在项目的技能页签里。

## 6. 整体验收

由一个**新会话**（不是写代码的那个）逐条核对，并给出证据：

- 每个 PR 的「完成」一项，以及对应的测试名；
- 第 3 节的内容都没有实现；
- 在桌面版里截图：发现页、详情页（图片、视频、音频、3D）、已安装、项目里的 Skills 页签；
- 一个项目关掉某个全局 Skill 后，Pi、Claude Code、Codex 的新对话里都不再有它；项目自己的 Skill 四种 Agent 都能用；
- 从上一个版本升级后，web-game-studio 和 game-studio 原来的开关状态保持不变（见 PR 5）。

全部完成后：本文状态改为「已完成」，删除 `AGENTS.md` 里指向本文的那一行。

## 7. 进度

进度在 #1276 跟踪。顺序：PR 1 → 2 → 2b → 4 → 5 → 6。PR 3 可以和 PR 2、2b 并行；PR 4 依赖 PR 3；PR 5 依赖 PR 3 和 PR 4。

| PR | 状态 |
| --- | --- |
| 1 | #1277 已合并（2026-12-03） |
| 2 | #1279 已合并（2026-12-03） |
| 2b | #1285 已合并（2026-12-03） |
| 3 | WhiteTowerAI/ohmygame-skills#1 已合并（2026-12-03）；#3 改用独立签名 key 并在构建时核对，2026-12-03 已发布到 `skills.ohmygame.ai`（18 个 Skill）；应用改地址和 key 见 #1297 |
| 4 | #1283 已合并（2026-12-03） |
| 5 | #1301 和 skills#4 已合并（2026-12-03），随 v0.0.0-beta.5.13 发布；插件市场已下架 web-game-studio、game-studio（ohmygame-plugins#98，删掉 release，2026-12-04）；整体验收发现的迁移缺口由 #1339 修好 |
| 6 | #1334 已合并（2026-12-03） |
