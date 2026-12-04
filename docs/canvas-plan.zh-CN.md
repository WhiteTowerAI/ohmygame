# 画布重做计划（2026-12）

> **状态**：已完成（2026-12-05）。进度和验收记录在 #1281。用付费服务真实生成 3D 模型、重新生成和动画这一段没有验证：fal 和 Meshy 账户余额不足，验收改用本地仿 Meshy 服务跑通。
> **负责**：Claude 受维护者委托实现和维护。范围有变化时，先和维护者确认，再改本文。
> **依据**：#767 的讨论；`dev@2b8ba971` 的代码（2026-12-03 核对）；维护者 2026-11-24 至 12-03 的决定。
> **本文分工**：第 1–4 节说明做什么、为什么；第 5–8 节说明怎么做、怎么算做完。

---

## 1. 目标

画布成为项目里所有媒体的家：不管是人在画布上点生成、Agent 调用生成工具还是插件节点，产物都以同一种方式出现在画板上，带着它是怎么做出来的，可以再生成、比较版本。Agent 和人用同一套操作改画布，改动实时出现在对方眼前。

起因是 #767：Agent 用 `generate_image`、`generate_3d_asset`、`animate_3d_asset`、`generate_audio` 等直接工具生成的东西不会出现在画布上。现在游戏默认打开「游戏 + 画布」两个面板（#1240），打开画布就会创建 `canvas/`，这个缺口在每个游戏项目里都看得见。

## 2. 现状

#767 只是表现。根子在画布的结构：

| 问题 | 位置 | 后果 |
| --- | --- | --- |
| 素材登记有两份：画布 ID → 路径的 `canvas/assets.json`，按路径记 prompt、来源、朝向的 `.ohmygame/assets.json` | `src/daemon/canvas-assets.ts`、`src/daemon/asset-metadata.ts` | 直接工具只写后一份（`projects.addGeneratedAsset`），画布看不见 |
| 生成请求拼了两遍：画布节点在 `CanvasStore.generateNode`，直接工具在 `agent-tools.ts` | `src/daemon/canvas-workspace.ts`、`src/daemon/agent-tools.ts` | 两边能力不一样：`generate_image` 不能带参考图，`animate-3d` 节点只收动作 ID（Meshy 要数字，Agent 查不到），直接工具收动作名 |
| 节点既是配方又是唯一的产物，重新生成就覆盖 `assetId` | `src/shared/asset-canvas-schema.ts` | 没有版本。#767 里画布上是第一版 11 个模型，游戏用的是重新生成的那批 |
| Agent 改画布要手写 JSON（必填字段、ID、引用），再跑 `canvas_check` | `canvas/AGENTS.md`（`CANVAS_INSTRUCTIONS`） | 比直接工具难得多，Agent 一调参就离开画布；`canvas/AGENTS.md` 也没写 `model-3d`、`animate-3d` 节点 |
| 预设的专用字段在核心 schema 里，生成时再展开：`presetId`、`promptExpanded`、`pixelStyle`、`effect*`、`quickReskinMode`、`generationMode`、`actionDescription`、`materialStyle`、`sourceInput*`、`exampleImage` | `asset-canvas-schema.ts`、`CanvasStore.generateNode`、`src/shared/canvas-pixel-prompts.ts` | 节点存的不是真正发给模型的内容；插件预设（`canvasPresets`）和内置像素包是两条路 |
| 编辑器集中在 `CanvasBoardEditor` 一个组件（`asset-canvas-workspace.tsx` 4,149 行，86 个 `useState`），没有 store，节点不做 memo | `src/renderer/asset-canvas-workspace.tsx` | 拖动一帧就重建整份文档；状态来源约 9 处；画板、文档、表格各有一套草稿、三方合并和冲突界面 |
| 每次保存整板 PUT，客户端三方合并；外部改动靠文件监听 | `canvas-board-storage.ts`、`canvas-sync.ts`、`canvas-watch.ts` | 2026-10 以来画布相关文件改了 240 次，其中约 93 次是修复，很多在同步、合并和冲突上；`jobs.json` 曾涨到 146 MB 卡住画布锁（#1145、#1151） |

已经做掉的部分，本计划直接沿用：Library 已移除，素材以项目路径为准（#1166–#1190）；画布任务是唯一的任务列表（#1153、#1151）；产物写盘经过项目写入门（#1150）；图片模型能声明自己的参数（`modelParams`）；画布文本走 `TextModels`，可用封闭的 Agent CLI（#1208、#1210）；素材画布支持多画板（#1235）；`scripts/bench-canvas/` 能量拖动性能（#1267）。

## 3. 已定的决策

| # | 决策 | 原因 |
| --- | --- | --- |
| 1 | **一个素材登记**：`.ohmygame/assets.json` 升到 v2，并入 `canvas/assets.json`。一个文件一条，键是稳定的 ID（沿用现有画布 ID，画板文件因此不用改引用），记名称、路径和它是怎么来的（prompt、预览、来源、3D 信息）；按路径记的 v1 字段并进对应的条目 | 一处登记，谁生成的都看得见；保留 ID 让迁移只动登记文件 |
| 2 | **一次生成就是一个新版本**：产物是新文件、新条目，生成后不再改。版本不另存在登记里，而是从生成记录（任务）推出：节点的各次生成就是它的版本，节点的 `assetId` 就是当前版本，切换版本只改 `assetId`。任务记下配方快照、模型和来源（人、Agent、插件） | 能比较、能回到上一版；登记保持一个文件一条，版本和生成记录不会两处对不上 |
| 3 | **一个生成服务**：画布的生成按钮、`generate_canvas_media`、直接工具和插件节点都交给它；每种媒体只在这里拼请求。写盘经过 `ProjectWrites`（#1150）。任务一个文件一条，放在 `.ohmygame/jobs/` | 拼两遍是 #767 的根源；单个大文件拖慢了画布锁 |
| 4 | **直接工具的产物一律放上画板**（游戏和素材画布项目；还没有画布就先建）。新增可选参数 `boardId`（默认第一个画板）和 `nodeId`（给已有节点加新版本）；输入路径若是已有节点的产物，就引用那个节点，来源连线自动出现。结果里返回 `boardId`、`nodeId`、素材 ID 和路径 | 画布是游戏的默认面板；只靠提示词已经证明不够（系统提示词一直写着「Show final media deliverables on the relevant canvas board」） |
| 5 | **Agent 用操作工具改画布**：`canvas_read`（精简摘要：节点、状态、当前版本路径、是否过期、问题）和 `canvas_edit`（增、改、删、移动、分组、连线，返回 ID）。`canvas_check`、`canvas_initialize` 并进这两个。文件照样可读，外部直接改文件也照样同步，但指令只教工具 | 由工具校验和布局，Agent 不再手写必填字段和 ID；工具描述就在用的地方（Anthropic 的工具设计建议） |
| 6 | **画布不再有预设**：去掉 Asset presets（内置像素包、特效包）和插件的 `canvasPresets`，核心 schema 去掉第 2 节列出的预设专用字段，生成时不再展开。多节点的工作流改成 Skill，由 Agent 用画布工具搭到画板上（维护者 2026-12-03 决定，取代原来「预设在添加时展开成普通节点」） | 节点存的就是发给模型的内容，Agent 读得懂；工作流的知识放进 Skill，不再是画布和插件 API 的一部分 |
| 7 | **模型参数统一**：所有生成节点和文本节点都是 `model` 加 `params`，按模型声明的能力校验。图片的 `modelParams`、音频设置、视频和 3D 的选项、文本的 `reasoningLevel` / `nativeReasoningLevel` 都并进来 | 新模型、插件模型不用再改 schema |
| 8 | **一个画板一个文件**：`canvas/boards/<id>.json` 带上位置和尺寸，不再拆出 `editor/<id>.json`；视口留在本机 | 由 daemon 统一写盘后，不需要靠拆文件保持 Agent 的 diff 干净；少一处两份文件对不上 |
| 9 | **daemon 持有画板的权威状态，改动以操作提交**。`src/shared/canvas-core/` 是纯 TS 的核心（类型、校验、`apply`、反向操作），daemon 和前端用同一份。daemon 应用后写盘，经现有的 `/canvas/events` 推送操作；前端用同一份 `apply` 先行显示；外部改文件由监听转成整板替换。撤销用反向操作 | 去掉客户端三方合并、整板 PUT、本机草稿和冲突选择界面；人和 Agent 的改动走同一条路 |
| 10 | **参数表单留在节点下方**，就是现在的输入框（prompt、参考图、模型、设置）；只修它和工具栏、菜单的遮挡与溢出 | 维护者 2026-12-03 决定 |
| 11 | **新编辑器在开关下开发**：数据格式的改动（PR 2、3、5）同时让旧编辑器能用；新编辑器在项目级开关下逐步做完，验收后切为默认，再删旧的 | 每个 PR 都能单独上线和回退 |
| 12 | **兼容**：旧的画布、登记和任务文件在加载时迁移一次，写回新格式，兼容代码按 [compatibility](compatibility.md) 标注移除时间。插件的 `canvasPresets` 和已移除的 `templates` 一样：应用忽略这个字段，插件照常加载 | 维护者不要长期兼容成本；仓库规则要求加载时迁移、读不懂的不覆盖 |

## 4. 不做的事

| 不做 | 什么情况下重新考虑 |
| --- | --- |
| 右侧参数面板 | 不考虑（决策 10） |
| 复制进游戏的文件跟着版本自动更新 | 游戏打包计划（#1069）改成游戏直接引用 `.ohmygame/media/` 时 |
| 多人实时协作、CRDT | 有了远程协作的需求时；现在只有本机一个 daemon |
| 画布里单独的「让 Agent 来做」（封闭的行动回合，agent-models 计划第 3 节留给本计划的一项） | 画布旁边就是对话，PR 6 之后对话里的 Agent 用画布工具就能做到；有人需要在没有对话的地方用时再做，工具集直接用 PR 6 的 |
| 画布预设、预设选择器 | 不考虑（决策 6）；工作流用 Skill |
| 新的节点类型或媒体能力 | 另开计划 |
| 文档改成富文本 | 不在本计划 |

---

## 5. 实现规则

- **一次只做一个 PR**，按第 6 节的顺序。从最新的 `dev` 拉分支，分支名用本文给的；PR 目标是 `dev`，标题用 Conventional Commit，描述里写明对应本文哪个 PR。
- **范围**：只做本文列出的改动，第 4 节的内容哪怕顺手也不做。
- **测试**：先把完成标准写成测试。每个迁移步骤配一个旧数据 fixture。
- **兼容**：遵循 [compatibility](compatibility.md)；兼容代码用 `compat:` 标注。
- **界面**：文案同时写进 `src/renderer/locales/en.ts` 和 `zh-CN.ts`，发给 Agent 的文字用英文；在渲染出来的页面里实际看过，中英文和明暗主题各截图。
- **性能**：动到编辑器的 PR 用 `scripts/bench-canvas/run.cjs` 和当前 `dev` 对比，数字写进 PR，不能比 `dev` 差。
- **提示词**：系统提示词正在另外压缩（画布那一段也在改），动提示词的 PR 以合进 `dev` 的版本为准。
- **检查**：按 [CONTRIBUTING](../CONTRIBUTING.md#make-and-check-your-change) 跑完；开 PR 前在本机跑 Codex 只读审查，修掉真实的问题。
- **进度**：PR 合并后，在 #1281 勾选对应的项，并留一条进度评论。

**遇到下面的情况就停下，先和维护者确认：**

- 某条完成标准不改范围就做不到；
- 需要改本文没有列出的对外契约（插件 API、页面组件、项目归档格式）；
- 迁移会丢掉现有项目里的数据。

---

## 6. PR 列表

### PR 1 · `docs/canvas-plan`：本计划

本文、`AGENTS.md` 里指向本文的一行、`docs/README.md` 的计划列表。

### PR 2 · `refactor/asset-registry`：一个素材登记（决策 1、2）

**做什么**

- `.ohmygame/assets.json` v2：`assets: Record<id, { name, path, description?, prompt?, origin?, purpose?, preview?, source?, audio?, model3d? }>`，一个文件一条。v1 按路径记的 `prompts`、`previews`、`origins`、`purposes`、`sources`、`axes` 并进同一路径的条目（`axes` 成为 `model3d.forwardAxis`）。
- 加载时迁移：读 `canvas/assets.json` 和 v1 登记，合并写成 v2，素材 ID 沿用画布 ID；没在画布里的文件生成新 ID。写好后删掉 `canvas/assets.json` 和它的 schema，`canvas/AGENTS.md` 末尾补一段说明（不覆盖）。任何一份读不懂就两份都不动，报出问题。
- `asset-metadata.ts` 换成 `project-assets.ts`；`canvas-assets.ts`、`projects.addGeneratedAsset`、`media-routes.ts`、`canvas-routes.ts` 的 `/assets*`、文件改名和删除、Assets 面板和画布工作区的 `assets` 都改读 v2。
- 节点的 `assetId` 仍指向一个条目；版本从 PR 3 的生成记录推出，这一步不加字段。

**测试**：`test/media-assets.test.ts`、`test/media-api.test.ts`、`test/canvas-api.test.ts`、`test/canvas-media-routes.test.ts`；迁移 fixture：同时有两份登记的项目、只有一份的、读不懂的 v1（不覆盖）、来自更新版本的 v3（不覆盖）。

**文档**：`docs/canvas-agent.md`（文件布局和 `assets.json`）、`docs/runtime.md`（`.ohmygame/` 的内容）。

**完成**：一个 beta.5.12 的游戏项目和一个素材画布项目打开后，画布和 Assets 面板里的媒体、节点上的图都和之前一样；`canvas/assets.json` 之后不再被写。

### PR 3 · `refactor/media-generation`：一个生成服务（决策 2、3）

分两步合并：3a 先换任务存储，3b 再统一请求和保存。

**3a 做什么**（`refactor/media-jobs`）

- 任务一条一个文件，放在 `.ohmygame/jobs/`；加载时把 `canvas/jobs.json` 拆过去（去掉旧的重试 `input`），已有的任务文件不覆盖，旧文件随后删除。
- 成功的任务全部保留（节点的版本来自它们）；失败和取消的只留最新 80 条。任务接口仍返回进行中的加最新 80 条已结束的。
- 项目文件夹里的任务属于这个项目，复制、示例、导入不再改写 `projectId`。

**3b 做什么**

- 新增 `src/daemon/media-generation.ts`：`mediaRequest` 把配方（工具、参数、输入素材的项目路径）拼成请求，`saveGeneratedMedia` 保存产物（按 prompt 命名，登记 prompt、音频和 3D 信息、3D 预览图）。
- `CanvasStore.generateNode`、`regenerateFrom` 和 `agent-tools.ts` 的六个直接工具都改用它；拼请求的代码只留一份（参考图、视频引用、3D 源模型、动画源模型、音频设置）。
- `generate_image` 补上参考图（`imagePaths`），和图片节点一致；直接工具的 3D 参考图也接受 WebP。
- 「已过期」（`upstream`）和复用（`inputRevision`）的判断留在 `CanvasStore`，行为不变。
- 直接工具的任务记录移到 PR 4：那时它们才有画板和节点，任务才有归属。

**测试**：`test/game-design.test.ts`（任务文件、迁移、读不懂的文件）、`test/agent-tools.test.ts`（同样的参考图得到同样的请求、产物命名和登记）、`test/projects.test.ts`、`test/project-archive.test.ts`。

**文档**：`docs/canvas-agent.md`、`docs/media-tools.md`、`docs/runtime.md`、`docs/checkpoints.md`、`docs/project-archives.md`。

**完成**：画布生成和直接工具对同一组参数发出的请求相同（测试里比对），产物保存方式相同。

### PR 4 · `feat/agent-media-on-canvas`：Agent 的产物上画布（决策 4）· 关闭 #767

分两步合并：4a 让产物上画板，4b 补齐 3D 的查询、说明和评测。

**4a 做什么**

- 六个直接工具：产物放上画板（没有画布先建），参数加 `boardId`、`nodeId`、`title`（节点标注，由 Agent 给）；输入路径是已有节点的产物时引用那个节点；返回 `boardId`、`nodeId`、素材 ID、路径。新节点由自动布局放在画板上。
- 做法：工具把参数写成节点的设置（`CanvasStore.placeGeneration`），再像节点自己的按钮一样生成（`generateNode`），所以任务、版本、复用、恢复都和画布一致。给了 `nodeId` 时，给出的设置替换节点的，没给的保留。
- 节点设置到请求的转换从 `generateNode` 移到 `nodeRecipe`（`media-generation.ts`），插件工作区没有画布，用同一份设置直接生成。
- 系统提示词里「Show final media deliverables on the relevant canvas board」改成工具自己放。

**4b 做什么**

- `inspect_media_models` 覆盖 3D 模型和动画动作（按模型和骨骼版本列出动作名和 ID）。
- `canvas/AGENTS.md`（`CANVAS_INSTRUCTIONS`）补上 `model-3d`、`animate-3d` 节点。
- 外部 MCP（`external-mcp.ts`）同样生效；`integrations/skills/ohmygame-studio/SKILL.md` 补上放上画板和 `nodeId`；web-game-studio 的 Skill 已移到 ohmygame-skills 仓库，那里「独立素材用 `generate_3d_asset`」在本 PR 合并后另开 PR 改掉。

**测试**：`test/game-design.test.ts`（放上画板、`nodeId` 加版本、来源连线、没有画布时先建、插件工作区不建画布）、`test/agent-tools.test.ts`、`test/external-mcp.test.ts`。

**评测**（4b）：在本机用 OhMyGame 内置 Agent 和通过 MCP 的 Claude Code，各跑一遍 #767 的场景（3D 角色 + 重新生成 + 动画 + 音效 + 音乐）。在 PR 里写明放上画板的比例、调用错误数和步数，和 `dev` 对比。

**完成**：评测场景里所有产物都在画板上，动画节点连着模型节点；#767 关闭。

### PR 5 · `refactor/canvas-board-v2`：画板格式 v2（决策 6、7、8）

**做什么**

- 画板 schema v2：一个文件带位置和尺寸；所有生成节点和文本节点改为 `model` + `params`；去掉预设专用字段。
- 加载时迁移 v1：把 `editor/<id>.json` 的位置并进来；把预设字段按现在生成时的规则展开成 prompt 写回节点（`canvasImagePresetPrompt`、`effectLibraryPrompt`、`resolveContinuousActionPrompt`、分组的像素密度），之后生成时不再展开。
- 去掉 Asset presets、内置像素包和特效包、插件的 `canvasPresets`；旧画板上预设留下的上传位、示例图、换装、像素密度和说明节点在加载时变成普通节点。
- 旧编辑器的 `toFlowNode` / `toAssetCanvasNode` 跟着改；分组标题不再读 `pixelStyle`。

**测试**：`test/asset-canvas-schema.test.ts`、`test/asset-canvas-serialize.test.ts`、`test/canvas-pixel-prompts.test.ts`、`test/canvas-media-routes.test.ts`、`test/plugin-canvas.test.ts`；迁移 fixture：预设生成的旧节点，迁移后发出的生成请求和迁移前一字不差。

**文档**：`docs/canvas-agent.md`（节点字段、旧画板怎么打开）、`docs/plugins.md`（`canvasPresets` 已移除）。

**完成**：旧画板都能打开并生成；迁移前后同一节点的请求相同。

**拆分**：PR 5 分三个依次合并，各自能单独回退：

- 5c `refactor/canvas-board-v2`（决策 8）：画板 v2 一个文件带位置和尺寸；v1 画板第一次打开时合并 `editor/<id>.json` 并删掉它；视口存在本机 `canvas-views.json`，没打开过的画板按节点适配；canvas_check 提示残留的 `editor/` 文件。
- 5b（决策 7）：生成节点和文本节点改为 `model` + `params`。每种节点的固定设置（图片的 `resolution`/`aspectRatio`，视频、音频、3D 的现有字段）和模型自己声明的设置平铺在同一个 `params` 里；插件图片模型不能用 `resolution`、`aspectRatio` 命名自己的设置。视频、音频、3D 的模型能声明自己的设置以前，它们的 `params` 仍按固定字段校验。旧画板加载时把顶层设置移进 `params`，请求逐字节不变，canvas_check 提示保存成新格式。
- 5a（决策 6）：预设字段展开成 prompt。`presetId`、`promptExpanded`、`materialStyle`、`effect*`、`actionDescription` 不再存在节点上，生成时不再展开；旧节点加载时按原来生成时的规则写进 prompt，预设包着的关联文本一起写进去并去掉 `promptSource`，canvas_check 提示。特效节点的透明背景改为节点上的 `transparentBackground: true`。
- 5a-2（决策 6，2026-12-03 改）：去掉预设。删掉 Asset presets、内置像素包和特效包、插件的 `canvasPresets`（manifest 不再认这个字段，旧插件照常加载）。上传位和示例图字段（`sourceInput`、`sourceInputLabel`、`exampleImage`、`quickReskinMode`）、`pixelStyle`、说明节点的 `instruction` 和素材节点的 `examplePrompt` 在加载时去掉：有图的上传位变成素材节点，空的变成图片节点，像素密度分组以密度命名，说明节点变成普通文本；canvas_check 提示。像素工作流和特效的 prompt 写成 ohmygame-skills 里的 Skill。

### PR 6 · `feat/canvas-core`：共享核心和操作同步（决策 9）

**做什么**

- `src/shared/canvas-core/`：画板的操作集合（增、改、删、移动、调整尺寸、分组、连线、设当前版本），`apply` 返回新状态和反向操作，校验沿用 v2 schema。操作只有五种：加节点、改节点（JSON Merge Patch）、删节点、加连线、删连线；移动、调整尺寸、分组、设当前版本都是改节点。
- daemon：`POST /projects/:id/canvas/boards/:boardId/ops` 在画布锁内按顺序应用到磁盘上的画板、写盘、经 `/canvas/events` 推送；权威状态就是锁内读到的文件，外部改过的文件因此就是下一组操作的起点，前端照旧由 `canvas-watch.ts` 的通知整板重读。旧的整板 PUT 在旧编辑器删掉前保留。

**测试**：核心的单元测试 `test/canvas-core.test.ts`（每个操作和它的反向操作、并发的两组操作、超出 2,000 个节点）；`test/game-design.test.ts` 加操作路由、外部改文件、并发提交。

**完成**：两个客户端和一次外部改文件同时作用在一个画板上，结果一致，没有冲突选择。

### PR 7 · `feat/canvas-agent-tools`：`canvas_read` 和 `canvas_edit`（决策 5）

**做什么**

- 两个工具建在 PR 6 的核心上，内置 Agent 和外部 MCP 都有；`canvas_check`、`canvas_initialize` 并进来后删掉。
- `canvas_read` 默认给精简摘要，可按画板或节点取详情；`canvas_edit` 一次收一组操作，失败时给出可以照改的说明。
- 精简系统提示词里画布那一段和 `canvas/AGENTS.md`，细节放进工具描述。

**测试**：`test/agent-tools.test.ts`、`test/external-mcp.test.ts`、`test/agent-prompts.test.ts`。

**评测**：PR 4 的场景再跑一遍，加两个只改画布的任务（整理分组、给一组节点换模型），和 PR 4 的结果对比。

**完成**：评测任务里 Agent 没有手写画布 JSON；画布 JSON 的调用错误为零。

**拆分**：分两步合并。7a `feat/canvas-agent-tools` 加上两个工具（#1355）；7b `refactor/canvas-tools-only` 删掉 `canvas_check`、`canvas_initialize`，系统提示词、`canvas/AGENTS.md` 和 `ohmygame-studio` Skill 改为只教这两个工具，`canvas_edit` 能新建文档，并跑评测。文档正文仍是 Agent 直接读写的 Markdown 文件。

### PR 8 · `feat/canvas-editor-v2`：新编辑器（决策 9、10、11）

分几步合进 `dev`，都在项目级开关后面：

1. **8a 骨架**：每个画板一个 store（`useSyncExternalStore`，节点按 ID，组件按 ID 订阅并 memo）、节点注册表（每种类型提供组件、端口、表单）、操作同步和撤销；文本、分组、素材节点。
2. **8b 生成节点**：节点下方的输入框，修掉遮挡；状态（排队、生成中、失败、已过期）；版本条（切换当前版本）；Agent 生成的节点标注来源。
3. **8c 文档、表格、文件和插件节点**；两边同时改一份文档时按行合并。
4. **8d 其余功能**：剪贴板、导入、按住 Option 复制、组运行、从这里重新生成、多图运行、封面。

**8a 实现**（`feat/canvas-editor-v2`）：开关在开发版的画板菜单里，按项目记在本机。`CanvasBoardStore` 存 daemon 确认过的画板和本窗口还没确认的改动；React Flow 摆放节点，节点主体按 ID 拿到自己的节点对象，没变就不重画。编辑器的改动先用原来的分组、拖放规则算出新画板，再用 `canvasDiffOps` 算出操作；连线和删除的引用规则和 `canvas_edit` 共用 `src/shared/canvas-core/references.ts`。视口走 `PUT .../boards/:boardId/view`。

**8b 实现**：分两个 PR。8b-1（`feat/canvas-editor-v2-generation`）：生成节点和文本节点直接用旧编辑器的节点和表单，节点和表单数据的互转从旧编辑器移到 `src/renderer/canvas-node-flow.ts` 两边共用；表单改动算成 `update-node`，连续打字合成一次撤销。生成先把 store 里的改动发完再调生成接口；任务按节点存在 `CanvasJobs`，节点只在自己的任务变了时重画。等待开始和失败显示在节点标题行，已过期沿用原来的标记（从这里重新生成在 8d）。选中节点时画布平移到表单完整可见、不压在工具栏下。8b-2（`feat/canvas-editor-v2-versions`）：任务可选记下 `by: "agent"`（只有 Agent 的工具会替画布节点发起运行，插件不会，所以不需要别的值）；`GET .../boards/:boardId/versions` 按节点列出成功任务生成的文件，不受任务列表只留最近 80 条的限制；节点标题行在有多个版本时显示「‹ 2/3 ›」，切换只改 `assetId`，可撤销；当前版本由 Agent 生成时标「Agent」。

**8c 实现**：分两个 PR。8c-1（`feat/canvas-editor-v2-nodes`）：文档、表格、文件和插件节点用旧编辑器的组件；文档和表格仍按原来的方式各自存文件。工作区每次重绘都会新建文档和表格对象，所以新编辑器把它们放进 `CanvasContent`，节点只跟着自己显示的那份文档重画，在一个文档里打字不会让别的节点重画。添加菜单加上文档、表格和项目插件的节点。8c-2（`feat/canvas-document-line-merge`）：2026-12-04 决定文档和表格不改走操作同步，仍各自存文件。表格已经按行和单元格合并；文档原来只能整篇合并，两边都改了正文就算冲突，现在按行三方合并：改了不同的行都保留，两边改成一样的只留一份，改了同一行或相邻的行才算冲突。改动范围太大（比对超过四百万格）时仍按冲突处理。

**8d 实现**：分四个 PR。8d-1（`feat/canvas-editor-v2-clipboard`）：添加菜单和右键菜单从旧编辑器移到 `src/renderer/canvas-menus.tsx` 两边共用；复制、剪切、粘贴、创建副本、按住 Option 拖出副本，剪贴板格式和旧编辑器相同；选中的节点告诉对话。8d-2a（`feat/canvas-editor-v2-import`）：导入从旧编辑器移到 `src/renderer/canvas-file-import.ts` 两边共用；新编辑器可拖入、粘贴、上传文件和文件夹，CSV 成表格，Markdown 成文档，可从项目素材添加，一次导入是一次改动。8d-2b（`feat/canvas-editor-v2-ports`）：点端口弹出能接上的节点类型，加出的节点和连线是一次改动；从输入端口可进入选引用，点节点连上或断开；插件节点的每个输入各有自己的连线和端口（8c-1 时连不上插件输入）。8d-3a（`feat/canvas-editor-v2-media`）：查看大图（含复制图片、裁剪视频存成新视频）、下载、存进项目，和旧编辑器共用 `src/renderer/canvas-media-viewer.tsx`；项目没有封面时取画板上最后一张图或视频，封面为自动时取每次运行新生成的图或视频（`useAutoCover`）。8d-3b（`feat/canvas-editor-v2-media-tools`）：媒体工具栏和工具对话框移到 `src/renderer/canvas-media-tools.tsx` 两边共用；新编辑器可裁剪、拆宫格、抠图、取 GIF 帧、合成、转写，产出的节点在源文件旁的空位一次加上，抠图加一个读源图的节点。8d-4（`feat/canvas-editor-v2-runs`）：组运行（按依赖顺序、最多同时三个，失败的写明原因）、从这里重新生成（过期标记先确认，右键菜单直接运行）和多图运行；组运行的调度和工具栏、确认框、选图框移到 `src/renderer/canvas-chain-runs.tsx`，判断移到 `src/shared/canvas-chains.ts`，两边共用；重新生成走 daemon 的 regenerate；和 `dev` 比 `bench-canvas`。8d 之后逐项对照旧编辑器，补上漏掉的四处（`feat/canvas-editor-v2-gaps`）：图片节点右键存为 Skill、文本节点放大编辑、选引用时用键盘（Enter 或空格）点节点、多选时不打开任何节点的表单（只选一个节点时才打开）。

**测试**：按功能把现有的组件测试搬到新编辑器上（`test/canvas-*.test.tsx`、`test/editor-canvas*.test.tsx`），旧编辑器的测试在 PR 9 删掉。

**完成**：每一步在渲染出来的页面里截图；8d 后 `bench-canvas` 不比 `dev` 差；开关打开时旧编辑器的功能都在。

### PR 9 · `refactor/canvas-editor-switch`：切为默认，删掉旧的

**做什么**：新编辑器设为默认，删掉开关、`CanvasBoardEditor`、整板 PUT、本机草稿和冲突选择界面、`canvas-board-storage.ts` 的三方合并。

**完成**：`asset-canvas-workspace.tsx` 和它只给旧编辑器用的模块都已删除；全部检查通过。

**实现**：删掉 `asset-canvas-workspace.tsx`、`canvas-board-storage.ts`、daemon 的整板 PUT 和 `mergeCanvasDocument`；画板只走操作。旧编辑器存在本机、还没存上的改动，在打开画板时按一次改动放上去（`canvas-old-drafts.ts`，compat 到 beta.8）。旧测试按功能搬到新编辑器上，删掉只测合并和冲突界面的。逐项对照时又补上几处：画板藏在别的面板后面时 Esc 留给正在用的面板；回到窗口时重读 3D 模型列表；按住 Option 拖出副本时画板已满就把节点放回原处；拖动没放下时撤销等放下；拖动中删掉的节点不再算在拖动里；任务先结束、开始请求后回来时不丢结果；画板文件读不出时显示「无法读取磁盘上的最新改动」并可重试。有意不同于旧编辑器的：Option 拖出的副本之间保留连线（和粘贴一样）；发送失败的改动直接丢弃并提示。

## 7. 整体验收

由一个**新会话**（不是写代码的那个）逐条核对，并给出证据：

- 每个 PR 的「完成」一项，以及对应的测试名；
- 第 4 节的内容都没有实现；
- #767 的场景：内置 Agent 和 Claude Code（MCP）生成的图片、模型、重新生成的模型、动画和音频都在画板上，来源连线正确，重新生成的模型是同一节点的新版本；
- 一个 beta.5.12 的项目（含内置预设生成的节点、生成历史）升级后：媒体、节点和生成历史都在，再生成的请求和升级前一致；
- 两个窗口和 Agent 同时改一个画板，没有冲突提示，结果一致；
- `bench-canvas` 的数字不比计划开始时的 `dev` 差。

全部完成后：本文状态改为「已完成」，删除 `AGENTS.md` 里指向本文的那一行。

## 8. 进度

进度在 #1281 跟踪。顺序：PR 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9，前一个合并后再开始下一个。PR 4 做完就关闭 #767。
