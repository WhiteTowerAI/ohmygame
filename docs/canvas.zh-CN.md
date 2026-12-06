# 画布（M6 任务 7 调研）

日期：2026-12-04。依据：主仓库 `origin/dev`（3e86c12）的 `docs/canvas-plan.zh-CN.md`、`src/shared/canvas-core/`、`src/shared/asset-canvas-schema.ts`、`src/daemon/canvas-agent-tools.ts`、`canvas-routes.ts`，都只读；还有 H9 对比里旧 daemon 写进 Next 项目的 `canvas/` 文件夹。

## 结论

- **文件和旧版一模一样，不另起格式。** 画板、文档、表格、素材登记、生成记录都用旧版现在的文件。同一个项目在两边都能打开；旧 daemon 生成时自己把产物放上画板，这在 H9 的每个游戏里已经发生了。
- **画布由 Next 写（M8 任务 5）。** `omg canvas edit`、`omg canvas gen`、`omg canvas read` 是 Next 自己的条目（`canvas/edit.ts` 是从旧版 `canvas-core` 搬来的操作和规则，`canvas/store.ts` 写文件）；`omg gen` 做出的东西也放上画布。只有设成旧版模型的节点交给旧 daemon 的 `generate_canvas_media` 跑（`omg legacy canvas-gen`），产物由它放上节点。旧版的 `canvas_edit`、`canvas_read` 在桥接里藏起来了。
- **Next 只加两样：给界面的结构化读法 `canvas_board`，和文件变了就发的 `canvas.changed` 事件。** 读文件是安全的，事件来自监听 `canvas/` 文件夹，所以谁改的都会发：旧 daemon、Agent 的 `omg canvas edit`、直接改文件的人、旧版应用。
- **Agent 和界面用同一套。** 网页拖动、连线、加节点、改提示词都调 `omg canvas edit` 背后的同一个条目，跑节点调 `canvas gen`。在对话里调用时，`canvas gen` 是 `paid`，会和别的生成一样在对话里问人。

## 旧版的画布

主仓库正在按 `docs/canvas-plan.zh-CN.md` 重做（#1281）。PR 2–8 已合并，PR 9（新编辑器设为默认、删掉旧的）还没做。Next 跟的是重做之后的样子。

**文件**（项目文件夹里）：

| 文件 | 内容 |
| --- | --- |
| `canvas/index.json` | 画板列表 `{id, name}`、文档、表格、主文档 |
| `canvas/boards/<id>.json` | 画板 v2：`{version: 2, viewport, nodes, edges}`；节点带位置和尺寸。视口留在本机 |
| `canvas/documents/<id>.md`、`canvas/tables/<id>.json` | 文档是 Markdown，表格是行列 JSON；它们不走操作，各自存文件，按行合并 |
| `canvas/AGENTS.md`、`canvas/schemas/` | 给 Agent 的说明和 JSON Schema，旧 daemon 写的 |
| `.ohmygame/assets.json` | 素材登记 v2：`assets: {id → {name, path, origin, prompt, …}}`，一个文件一条；节点的 `data.assetId` 指向这里 |
| `.ohmygame/jobs/<id>.json` | 生成记录，一个任务一个文件；带画板和节点，成功的都留着，节点的版本就从这里来 |

**节点**一共 11 种：

- 生成：`image`、`video`、`audio`、`model-3d`、`animate-3d`。都是 `data.prompt` 加 `data.model {provider, id}` 加 `data.params`，产物是 `data.assetId`。
- `text`：文字，或者让模型写的 `instruction`。
- 内容：`document`、`table`、`file`。
- `group`：分组。
- `plugin`：插件节点。

所有节点都有 `id`、`type`、`position`、可选的 `title`、`description`、`parentId`，文字类节点还有 `width`、`height`。连线 `edges` 表示一个节点读另一个节点：提示词、参考图、源模型或插件输入。

**改法**：

- 核心是五种操作：加节点、改节点（JSON Merge Patch）、删节点、加连线、删连线。移动、调整尺寸、分组、换当前版本都算改节点。
- 一次提交一组，要么全成，要么全不成，也都有反向操作。daemon 在画布锁里应用、写盘、推事件。
- 给 Agent 的是 `canvas_read`（精简摘要）和 `canvas_edit`。`canvas_edit` 有 add、update、remove、group、connect、disconnect，会补默认值和位置，检查引用。
- `canvas_edit` 不生成，生成用 `generate_canvas_media`。

**版本**：一次生成就是一个新文件、一条新登记。节点的 `assetId` 是当前版本，切版本只改它。版本列表来自生成记录，由 daemon 的 HTTP 接口给，不在 MCP 里。

## Next 的画布

### 数据

就是上面那些文件。Next 不加字段，不迁移，也不在这些文件旁边放自己的东西。

### 条目

| 命令 | 条目 | 风险 | 谁实现 | 用途 |
| --- | --- | --- | --- | --- |
| `omg canvas read` | `canvas_read` | read | Next（M8） | Agent 读摘要 |
| `omg canvas edit` | `canvas_edit` | write | Next（M8） | Agent 和界面改画布 |
| `omg canvas gen` | `canvas_gen` | paid | Next（M8） | 跑节点 |
| `omg canvas board` | `canvas_board` | read | **Next（任务 8）** | 界面读整块画板 |
| `omg canvas boards` | `canvas_boards` | write | Next（M24 任务 21） | 新建、改名、移动、删除画板 |
| `omg canvas documents` | `canvas_documents` | read | Next（M34 任务 4） | 列出文档和主设计文档（旧版的 `mainDocumentId`，没有时第一份），读一份 |
| `omg canvas document` | `canvas_document` | write | Next（M34 任务 4） | 改一份文档的标题、Markdown，设为主设计文档 |
| 事件 `canvas.changed` | | | **Next（任务 8）** | 画布文件变了 |

`canvas check`、`canvas init` 在旧版的 PR 7b 里会并进 `read`、`edit`。旧 daemon 删掉它们时，桥接会自己跟着少两个条目，Next 不用改。

**`canvas_board`**（`omg canvas board [--board <id>]`）直接读文件，不需要旧 daemon：

- 返回：`{boards: [{id, name}], board: {id, nodes, edges}, assets: {id → {path, name}}, runs: {nodeId → {status, error?}}, versions: {nodeId → [{assetId, at}]}}`。`runs` 是每个节点最新的一条生成记录；`versions` 是成功的生成记录各自做出的文件（记录里 `run.files[0].assetId`，和旧版的 `versions` 接口一样），从旧到新。
- 没有画布时，返回空列表，再给一句下一步：`omg canvas edit` 加第一个节点，或者 `omg gen image`。
- 读不懂的文件（版本更高、坏了）不报错，在 `issues` 里列出来。界面照常显示能读的部分。

**`canvas.changed`**（`{project, board?}`）：

- 引擎第一次给某个项目回答 `canvas_board` 时，开始监听它的 `canvas/` 和 `.ohmygame/jobs/`。文件改了，等 100 ms 不再变，就发一次事件；能看出是哪块画板时带上 `board`。
- 一直监听到引擎停。一次最多监听 20 个项目，超了就停掉最久没读的那个。
- 实现上监听整个项目文件夹（`recursive`），再只认画布的文件：`canvas/` 下的文件、`.ohmygame/jobs/*.json`、`.ohmygame/assets.json`。只有文件夹名的通知不算，macOS 会把文件夹的创建单独报一次。旧版写盘时先写 `<文件>.<uuid>.tmp` 再改名，`.tmp` 也不算。Linux 上 `recursive` 要给每个子文件夹各开一个监听，项目里有 `node_modules` 时会多花一些，等 Linux 上真用了再看。
- 网页收到事件，重新调一次 `canvas_board`。不推送增量：画板最多 2,000 个节点，本机读一次也就几毫秒，这样就不需要一份和旧 daemon 对得上的操作日志。

### 生成和确认

跑节点就是 `omg canvas gen <节点…>`（一次最多 24 个，同时最多跑 3 个）。读着另一个所选节点的（文字、参考图、连进来的线），等那个出了结果再跑；那个失败了，它就跳过；互相读的一组不跑。读着没选、也还没做出东西的节点的，先说跑那个：

- 每个节点照它自己的设置跑：提示词（连着的文字节点或文档在前）、模型、比例、参考图，走 `omg gen` 的选模型。产物成为节点的新版本，登记进素材，写一条生成记录，和旧版一样。
- 设成旧版模型的节点一个个交给旧 daemon；旧版没开时，那几个节点说一句换个模型。
- 从对话里调，它和 `gen image` 一样是 `paid`，会在对话里问人，H9 加的「Always」也适用；一次跑几个只问一次，说共几次、用哪些模型。
- 在网页上点「Run」，是人自己点的，所以带 `--yes`，和网页上别的生成一样。选了几个节点（或一个分组）时，上面出「Run N」，先问一次「运行 N 个节点？」再跑（M15）。

### 网页画布（任务 9 的范围）

- **画布本身用 React Flow（`@xyflow/react`，MIT）。** 旧版也用它，平移、缩放、连线、选择都有，不自己写。上线前看一下包大小，记进设计。
- **能做的：**
  - 看：图片、视频封面、文字、分组、文档（`canvas_board` 的 `documents` 带上它的 Markdown，M16）、表格（`tables` 带上整张表，M18）。别的节点先显示成标题加类型的卡片。
  - 文字节点选中后就地改，离开时存一次（`update` 的 `data.text`），能撤销。文档选中后就地写和改名（`document` 编辑，M18）。表格选中后点格子写、Enter 往下 Tab 往右，底部加行加列、删当前格的行列（`table` 编辑，整张表的列和行一起发，撤销发回原来的），网页最多画 200 行（M18）。
  - 拖动：放下时发一次 `update`，拖的过程中不发。
  - 连线和断开、删节点、加图片节点和文字节点、改提示词和模型。
  - 跑节点：生成中、失败显示在节点上，数据来自 `runs`。
- **放在哪：** 项目页右栏加一个「Canvas」标签，在「Chat」后面。也可以在左边和游戏切换，这个在草图里定。
- **Agent 改了画布：** `canvas.changed` 来了就重读，正在拖的节点不跳回去。
- **手机：** 只看、跑节点，不拖不连。

### 不做（这次）

- 文档和表格的编辑、插件节点、3D 节点预览、媒体工具（裁剪、拆宫格、抠图）、组运行。旧版都有，Next 的画布先把「看、改、跑」做通，用户要了再加。

### 后来加的（M7 任务 5）

- **版本**：节点标题右边是旧版的「‹ 2/3 ›」，切版本就是 `canvas edit` 改 `data.assetId`。
- **撤销**：旧版的 `canvas_edit` 不返回反向操作，所以网页自己在改之前从画板文件算出反向（移动 → 原位置，改提示词、模型、比例、版本 → 原值，连线 ↔ 断开，加 → 删，删 → 用原来的 id 加回去再连上线），存在这一页里，⌘Z 或工具栏的撤销按钮用。只撤这一页做的，Agent 做的不在里面；换画板就清空。
- **模型和比例**：表单里两个旧版的小按钮。模型列表来自 `omg models`（插件的、Codex Image，开着旧版时还有它的），第一次打开表单时问一次；比例是所选模型支持的。连线就是节点读别的节点（`promptSource`、`images` 这些引用），和旧版一样画出来。
- **视频、音频**：节点里能直接播放。
- 旧版应用和 Next 同时改同一个项目：两边各自原子写文件，不共用锁，后写的赢。现在只记下来，不处理。

### 画板菜单和对话（M24 任务 21）

- **画板菜单**照旧版：点画板名列出画板，最下面「新建画板」；每块画板右边的「…」有重命名、上移、下移、删除。规则也照旧版：最多 100 块，至少留一块，名字空着就是「Untitled」（界面显示「未命名画板」），删画板只删它的文件，文档、表格、素材和生成记录都留着。
- **对话带上画板**：画布在眼前时，对话框里有一个当前画板的标签，选了节点就写「（已选 N 个）」；点 × 拿掉，换画板或换选择又回来。发出去的消息下面留着这个标签。引擎（`chat_send` 的 `board`、`nodes`）在消息后面用英文告诉 Agent 是哪块画板、选了哪些节点（最多列 25 个，其余只数），以及用 `canvas_read` 读它；Agent 看到的这段不显示给人。

## 以后

- 事件改成推操作，等画板大到重读变慢再做。
- **旧版重做的 PR 9 合并以后**，对照一次文件格式，有变化就记在这里。

## 依据

- 旧版用的就是这些文件，Agent 也已经在用这些工具（主仓库 PR 7 的评测）。Next 再造一套，只会多一种格式，项目在两边打不开。
- H9 对比时，Next 项目里已经出现了 `canvas/`。现在旧 daemon 生成的时候就在写它，所以写的那一方只能是旧 daemon，除非 Next 有自己的生成。
- 界面读文件加监听，比转发旧 daemon 的 `/canvas/events` 简单，Agent 直接改文件也看得见。代价是收到事件后要整板重读，本机上可以接受。
