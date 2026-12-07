# 旧版的面板

M26 任务 1。读的是旧版（`~/Git/ohmygame`，只读）的 `src/renderer/panel-layout.tsx`、`workspace-layout.ts`、`floating-chat.tsx`、`project-shell.tsx`、`coding-workspace.tsx`、`src/daemon/preview-proxy.ts`、`src/shared/preview-element-context.ts` 和 `src/shared/plugin-manifest.ts`（2026-12-05 的 dev）。

## 四个区

- 布局就是数据：`Layout = Record<"left" | "center" | "right" | "bottom", { panels: string[]; active?: string; size: number }>`。`size` 是左右区的宽度、下区的高度；区空了也保留，面板拖回来时还是原来的大小。
- 用一个 CSS grid 摆。左右区宽度 `minmax(160px, var(--drag-left, <size>px))`，中间区至少 320px，下区高度 `minmax(120px, …)`；下区只在中间区和左右区的下面，横跨整行。区与区之间隔 8px。
- 没有面板的左、右、下区不占地方。中间区一直在，空了显示 `empty`。
- 太窄放不下「中间区加两边」时，各区竖着排成一列（`is-stacked`），整体滚动。
- 区的大小靠分隔条拖动：拖动时只改 CSS 变量，松手时才写进布局。分隔条也能用方向键调，每次 16px。
- 面板 id：内置的有 `chat`、`game`、`design`、`code`、`assets`、`canvas`、`plugin`、`browser`；插件面板的 id 是 `plugin:<publisher/name>:<panel>`。
- 每种项目类型给出面板的打开顺序（`TYPE_PANELS`）；有些面板要等人打开才出现（`TYPE_ON_REQUEST`，比如游戏的设计、代码、素材）。默认的位置是：对话在左，其余在中间；插件面板按清单里的 `area`。
- 还有三种预设：默认、美术（画布在前）、代码（代码在前）。在命令菜单里切换，插件也可以加自己的布局命令（`project.layout` 槽）。

## 拖面板

- 用 HTML5 拖放，拖的是标签：
  - 放到另一个区的标签上，就插在那个标签前面；
  - 放到标签栏或区的空白处，就放在最后。
- 拖动时，三个空着的边（左、右、下）会各出现一块「移到左边」之类的放置区（`dock-zone-*`）。放进去，那个区就出现了。
- `movePanel(layout, id, to, before)` 先关掉再插入，插入的面板成为当前标签。`closePanel` 关掉后，旁边的标签顶上来。
- 关掉的面板从标签栏的「+」菜单加回来，回到它原来的区（`homeOf`）。
- 右键标签能最大化、关闭、恢复默认布局（`onReset`）。`locked` 时面板只能调大小，不能挪也不能关。
- 面板内容挪区时不重新渲染：每个面板渲染进一对游离的 DOM 节点（body、toolbar），`PanelMount` 用 `moveBefore`（没有时退回 `append`）把节点搬到所在区。关掉的面板停在一个隐藏的 `dock-parking` 里，仍在文档中，所以游戏的 iframe 不会因为挪动或关闭而重新加载。
- 每个面板的工具按钮通过 portal 放进它所在区的标签栏（`PanelToolbar`），所以一个面板只有一行顶栏。

## 布局存在哪

- 存在 `localStorage`：每个项目一份，键是 `ohmygame-workspace-layout:<projectId>`；另有一份「最近的」，键是 `ohmygame-workspace-layout`。格式是 `{ version: 3, layout, known }`。
- `known` 是这个布局见过的所有面板，包括关掉的。所以关掉的面板保持关着；没见过的新面板（别的类型的面板，或预览打开后的游戏面板）按默认位置加进来。
- 打开项目时按这个顺序取布局：
  1. 项目自己的；
  2. 没有的话用最近的那份，但各区的当前标签交给这个项目的默认值；
  3. 再没有就用默认的。
- 新建的游戏总是从默认布局开始，不沿用最近的。
- 插件暂时不在时，它的面板位置保留（`keepLayout`）；插件回来后，面板回到原位。
- 最大化不存。

## 最大化和浮着的对话

- 最大化是组件里的状态（`maximized`），不存。被最大化的区成为 grid 里唯一的格子，其他区不渲染（内容停在 parking 里）。
- 浮着的对话（`FloatingChat`）作为 `overlay` 盖在中间区上。它出现的条件是「对话面板现在看不见」（`!visible.includes("chat")`）：可能是中间区被最大化了，也可能是对话面板关了。
- 它是一个命令条：
  - 下面是输入框和等待回答的卡片（审批、问卷）。这些节点和对话面板共用，会被搬过来，所以写到一半的字不会丢。
  - 上面最多显示条出现之后的 3 轮，新内容会自动滚到底。
  - 拖顶边可以移动它；能折叠成一颗药丸，有事要回答时自动展开；「展开」按钮打开对话面板。
- 对话面板重新看得见时，输入框又搬回面板里。

## 点选游戏元素

- 预览的代理在游戏页面里注入一段桥接脚本（旧版的游戏预览可能是原生视图，所以走 daemon，不走 `postMessage`）：
  1. 编辑器打开点选（`setPreviewPicking(project, client, true)`）。daemon 记下这个页面在点选，并通过 SSE 告诉页面 `pick: true`。
  2. 页面进入点选状态：
     - 鼠标变成十字；
     - 鼠标移过的元素画一圈 2px 的框（`#7c8cff`，半透明底）；
     - 吞掉 `pointerdown/up`、`mousedown/up`、`touchstart/end`、`contextmenu`，所以点击不会进游戏；
     - 按 Esc 取消，送回 `pick: null`。
  3. 点下去后，页面送回 `{ type: "pick", pick: { tag, text, selector, box } }`：
     - `text` 依次取 aria-label、alt、title、textContent 中第一个有的，最多 120 字；
     - `selector` 往上最多 5 层，碰到 id 就停，每层是标签名、最多两个类名，必要时加 `:nth-of-type`；
     - `box` 是 `getBoundingClientRect` 的结果。
  4. daemon 只收编辑器要过的那一次（`picking.delete(client)` 成功才收），页面不能自己往对话里塞字。收到后检查格式、截断长度，再加上页面路径。
- 编辑器把收到的元素变成一条上下文，最多留 6 条，作为小卡片显示在输入框上方，随下一条消息一起发出。发给 Agent 的文字是：

  ```
  The user picked this element in the game preview, on page <path>:
  Element: <tag> "<text>"
  CSS path: <selector>
  Box in page pixels: x …, y …, w×h
  Find it in the project source from its text, classes and structure. Elements created by script have no markup of their own.
  ```

- 按钮在游戏面板的工具栏里（`MousePointer2`）。点选时，预览上方显示提示「点游戏里的一个元素加进对话 · Esc 取消」。页面关了或换了，点选自动结束。

## 插件面板

- 清单的 `contributes.panels[]` 有这些字段：`id`、`title`、`icon`、`area`（必填，四个区之一）、`entry`（html）、`when`、`opens: "onRequest"`。
- 有面板的插件必须有 `icon`，用在标签上。

## Next 怎么做

- Next 现在：两个固定的区（左边对话、中间其他），只有中间能最大化，打开的面板记在一个全局的 `ohmygame:project-panels` 里，手机上只有一个区。
- **登记表**：内置面板和插件面板都是 `{ id, title, icon, home, content, toolbar? }`。插件面板的 id 是 `plugin:<name>`，`home` 来自清单（M26 任务 7 定写法前，先默认放中间）。
- **布局数据**照抄旧版的 `Layout` 和 `known`：存在 `localStorage`，按项目分键，也有一份「最近的」；格式带 `version`，读不懂就退回默认，不迁移（实验规则）。拖放、放置区、`movePanel`/`closePanel`/`fitLayout` 照旧版的语义。
- **面板挪区不重新加载**：Next 现在每个区只把面板渲染一次。要做到挪区不重载 iframe，照旧版用游离节点加 `moveBefore`。Chromium 133 起支持 `moveBefore`；Next 的桌面壳是 WebView（macOS 上是 WKWebView），没有它时退回 `append`，iframe 会重新加载，可以接受。
- **浮着的对话**：只要对话面板看不见就出现。输入框和对话面板共用一个节点（同样搬节点），轮次只显示最近的 3 轮。
- **点选**：Next 的游戏总在同一个页面的 iframe 里，预览服务已经注入了调参的桥接脚本（`preview/tuning.ts` 的 `BRIDGE`），点选加在这段脚本里，用 `postMessage` 和父页面说话，不需要引擎记状态：
  - 父页面只在自己开了点选、并且 `event.source` 是这个 iframe 时才收；
  - 发给 Agent 的文字照旧版。
- **手机**：保持一个区、一次一个面板，不能拖。
