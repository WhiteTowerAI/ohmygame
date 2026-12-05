# 网页界面设计（M3）

日期：2026-12-04 · 草图在 [`design/sketch/`](design/sketch/)，截图在 [`design/shots/`](design/shots/)（用 `omg play` 截的，暗色加 `?dark`）。

> **2026-12-05 起外观换了。** 网页现在复刻 OhMyGame（M7 任务 3）：token、`ui/` 组件、图标和页面样式由 `scripts/ohmygame-ui.ts` 从主仓库搬来，Next 自己的规则只写 `apps/web/src/next.css`，文字走 `t()`。对照图在 [`design/reference/`](design/reference/)，取舍见 [decisions.md](decisions.md)。下面 M3–M6 的草图和截图是 PawKit 时期的旧外观，留作记录；页面上有什么、用哪些目录条目、为什么这样排，大多还成立。

规则来自 [前端调研](research/frontend.zh-CN.md)：PawKit 的原则（不是它的样式），加维护者的偏好——扁平不用阴影、输入框描边、默认不加动效、文案短、宽屏最大 1400 px、不显示页面标题。OhMyGame 本来就按这些做。

## 两个页面

### 项目列表（`/`）

![](design/shots/projects-dark.png)

- 顶栏只有：标识、生成中的任务数（有任务时才出现）、「New game」。没有页面标题、没有搜索（项目多了再加）。
- 一行最多 5 张卡片。卡片 = 封面 + 名字 + 最近使用时间。封面是最近一次试玩的最后一张截图（`omg projects` 的 `cover`），没试玩过就是空的灰块，写「Not played yet」。
- 文件夹不见了的项目：封面变淡，写「Folder missing」；不在主界面放删除按钮，`omg projects --forget-missing` 已经够用，界面里放进卡片的右键菜单。
- 空状态是「做第一个游戏」三步（M15）：装 Claude Code 或 Codex（`omg doctor` 的 Agents 通过就打勾，没装就列出各自的安装命令，回到页面时再查一次）、打开一个示例（打开「新建项目」并选好「示例」）、在项目对话里说要做什么。不另开引导页；有了第一个项目，项目列表代替它，它就不再出现。没有项目时，顶上的「缺东西」提示不再重复 Agents 这一条。
- 手机（[截图](design/shots/projects-phone-dark.png)）：两列。

### 项目页（`/p/<项目>`）

![](design/shots/project-light.png)

- 左边是游戏本身（内嵌预览，`omg preview` 的地址），下面是最近一次试玩：截图一排、有没有报错、游戏状态一行。「Playtest」是唯一的强调色按钮，点了就跑 `omg play`，结果替换这一块。
- 右边是素材：
  - 最上面是正在生成的任务（提示词 + 计时，进度来自事件流）。
  - 「In the game」是项目文件夹里的图片。
  - 「Generated」是生成了、还在 `.ohmygame/media/` 里的。
  - 透明的图放在棋盘格上。
- 标签只有「Assets」「Files」两个。草图第一版有「Jobs」，和「生成中」重复，去掉了。
- 手机（[截图](design/shots/project-phone-light.png)）：上下排，游戏在最上面。
- 暗色（[截图](design/shots/project-dark.png)）。

## 界面要用的目录条目（H2：没有私有接口）

| 界面上的东西 | 条目 | 状态 |
| --- | --- | --- |
| 项目列表、封面、丢失 | `project_list`（`omg projects`） | 有 |
| 新游戏 | `project_new` | 有 |
| 游戏预览 | `preview` | 有 |
| 试玩 | `play` | 有 |
| 最近一次试玩 | `playtest_list`（`omg playtests --limit 1`）；`play` 把报告存成每次试玩文件夹里的 `report.json` | 有 |
| 文件树 | `project_files`（`omg project files`，跳过 `.git`、`node_modules`、`dist`、`.vite`、`.ohmygame`） | 有 |
| 改文件 | `file_new`、`file_rename`、`file_delete`、`file_restore`、`file_open`（`omg file new|rename|delete|restore|open`）：只在项目里，不进 `.ohmygame`、`.git`，不动 `ohmygame.json`；删除进项目的 `.ohmygame/trash/`，7 天内 `file restore` 能恢复；`file open` 只在本机，`--with default|reveal|code|zed|text` | 有 |
| Git 改动 | `file_changes`（`omg file changes`：项目是仓库的顶层时，和上次提交比改过、新加（含未跟踪）、删掉的文件，带行数；不含 `.ohmygame`）、`file_diff`（`omg file diff <file>`：一个文件和上次提交的逐行差异，超过 1 MB、二进制只给大小，链接、子模块不比）；只读，git 带 `--no-optional-locks -c core.fsmonitor=false`，不暂存不提交 | 有 |
| MCP 连接 | `mcp_list`、`mcp_add`、`mcp_update`、`mcp_remove`（`omg mcp-server list|add|update|remove`）：名字、命令或地址在 `<home>/mcp-servers.json`，环境变量、请求头的值是机密（钥匙串）；开着的在对话的 Agent 每次启动时交给它（`StartOptions.mcp`），值只走环境变量；改了，空闲的 Agent 重开、在忙的这一轮完了重开 | 有 |
| MCP 服务器 | `mcp_clients`（`omg mcp-clients`）：连外部 Agent 的命令（Claude Code、Codex 的 `mcp add`，别的客户端的命令、参数、环境变量）和 Skill 位置；最近连过的客户端（`omg mcp` 在每次调用上带 `x-omg-mcp-client`，名字取自 `initialize` 的 `clientInfo`，记在 `<home>/mcp-clients.json`，对话里的 Agent 不算）；`mcp.server` off 时引擎拒绝外部的调用 | 有 |
| 素材 | `project_assets`（`omg project assets`：游戏里的图片、音频、视频、模型，再加 `.ohmygame/media/` 里生成的，标出 `inGame`）；`project_reveal`（`omg project reveal <file>`：在访达里显示） | 有 |
| 生成中 | `GET /v1/jobs` 加事件流；任务带 `cwd`（项目条目）和 `subject`（第一个参数，比如提示词），界面据此只显示这个项目的 | 有 |
| 生成 | `gen image` 等（桥接） | 有 |

## 两个协议层面的决定

- **浏览器怎么登录**：`omg open` 生成一个一次性码，打开 `http://127.0.0.1:<端口>/login#<码>`。页面用这个码换一个 HttpOnly、SameSite=Strict 的 cookie，然后把地址改掉，所以码不会留在历史记录里。目录接口同时接受 bearer token 和这个 cookie。
- **图片怎么给浏览器**：`<img>` 带不了请求头，所以加一个公开写进协议的只读路由 `GET /v1/files?root=<项目>&path=<文件>`。它只服务已登记项目里的文件，规则和预览服务一样（不出项目、不跟软链出去），也要登录（cookie 或 token）。这是给所有客户端用的，不算界面的私有接口。

## 做的时候定下的

- **新游戏**：「New game」在顶栏原地变成一个描边输入框，不弹对话框（不要默认动效）。里面预填文件夹：最近项目的旁边，没有项目就是 `~/Games/my-game`；`omg new` 因此也接受 `~/`。建好直接进项目页。
- **项目地址**：`/p/<项目名>`。重名时打开最近用过的那个；真碰上再改成带区分的地址。
- **「Playtest」按钮**：不知道游戏怎么操作，所以只看两秒，截三张图（`shot`、`wait 1000`、`shot`、`wait 1000`，最后一张自动截）。要按键的试玩交给 Agent 和 `omg play`。
- **「生成中」只算付费条目的任务**：界面自己读项目也是任务，全算进来会自己刷新自己，没完没了。
- **游戏画面和截图加一圈细线**：暗色下游戏的黑底和页面背景分不开。

## 手机配对（任务 8）

- `omg pair` 在终端里打印二维码（亮的格子画成方块，在深色终端上直接能扫），下面是地址和 8 位配对码；手机扫码打开 `/pair#<码>` 自动配对，或者打开 `/pair` 手动输入（不分大小写，可以不打横线）。配对页只有一个描边输入框和一个按钮。
- 配对后手机看到的就是同一套界面：项目列表两列，项目页上下排，游戏用局域网上的预览地址。
- 没配对的手机看到「This device isn't paired」，提示在电脑上跑 `omg pair`。
- 安全规则见 [decisions.md](decisions.md)（2026-12-04 第一条）。

## 登录（M4 任务 3）

![](design/shots/sign-in-light.png)

- 顶栏最右边：没登录是「Sign in」，登录了是头像（名字首字母）。点开是一个小弹层：名字、邮箱、「Sign out」（[截图](design/shots/signed-in-dark.png)）。
- 登录弹层：电脑上是「Continue with GitHub」「Continue with Google」，下面一条线，再是邮箱输入框和「Email me a code」；手机上只有邮箱（浏览器登录回不到手机，见 [H7](../experiments/H7/RESULT.md)）。发了码以后原地换成验证码输入框。
- 点 GitHub 以后弹层写「Finish signing in in the browser tab that opened.」和「Cancel」；关掉弹层也会取消等待。
- 弹层扁平：一圈细线、没有阴影、没有弹出动画（PawKit 的 Popover 默认都有，这里关掉）。
- 账号这一块在页面加载一秒后才加载（和事件流一样），手机首屏不等它。命令行里登录或退出后，切回网页就会更新。

## 分享（M4 任务 7）

![](design/shots/share-dark.png)

- 项目页顶栏「Share」在「Playtest」左边，次要按钮。点开是和账号一样的扁平弹层。
- 没登录：弹层里直接登录（电脑上三种方式，手机上只有邮箱），登录完接着分享，不跳走。
- 没分享过：游戏名、「发布到 OhMyGame 社区，任何人都能找到并玩到。」、要上传多少文件多大，一个「发布」按钮。这就是引擎的预览（`share` 不带 `--yes`），按钮就是确认。
- 分享过：二维码（白底黑点，暗色下也一样，手机相机好认）、链接和「复制」、「已发布到社区。」，再加「发布更新」。
- 上传时按钮转圈，下面一行写引擎的进度（Building、Packing、Uploading）。
- 手机（[截图](design/shots/share-phone-light.png)）：顶栏放不下「Projects /」，换成「‹」，游戏名留下。
- 「Share」和账号一样页面加载一秒后才加载代码；在那之前点了，就立刻加载并打开。
- M24 任务 13 起，顶栏按钮照旧版叫「发布」：分享就是上架，没有只给链接的分享。
- M24 任务 22 起，弹层换成旧版的发布对话框，上面几条里的弹层、「复制」按钮不再有：封面（「自动」开关，「更换封面」从项目的图片里挑）、名称、简介；发布过的是封面和发布时间、游戏链接（改页面地址、复制、打开）、二维码、「发布更新」。旧版没有手机界面，手机上封面限到一行的 45%，免得对话框撑出屏幕。

## 对话（M6 任务 5）

![](design/shots/chat-light.png)

草图：[`sketch/chat.html`](design/sketch/chat.html)。

- **放在哪：** 项目页右栏的第一个标签「Chat」，在「Assets」「Files」前面，打开项目就是它。游戏在左边，Agent 改完，左边的预览就是新的。
- **右栏的高度：** 电脑上右栏和窗口一样高并固定住，输入框一直看得见，消息在栏里滚动。手机上右栏在游戏下面，占屏幕高度的 75%（[截图](design/shots/chat-phone-light.png)）。
- **切换标签：** 切到别的标签，对话也不卸载，还在跟事件流，写了一半的字也留着。
- **栏顶一行：**
  - Agent 名字：新对话可以选 Agent；已有的对话不能换，每个对话固定一个 Agent。
  - 对话标题：点开是所有对话，带最近时间。
  - 「New chat」。
- **消息的样子：**
  - 你说的话靠右，放在浅灰底里。
  - Agent 说的话是正文，不加底色。
  - 挨着的工具调用折成一行：「4 steps · 最后一步」。点开看每一步，有输出的显示输出，失败的标红。
- **确认卡片：**
  - 一圈细线，标题是要做的事，下面一行是原因，按钮是「No」「Always」「Yes」。只有能「以后都允许」的才有「Always」：Agent 自己给了这个选项的，或者是花钱的（这个对话里同一条命令以后不再问）。
  - 「Yes」用强调色：这时候它是整页最该点的按钮。这是强调色的第三处用法。
  - 生成的卡片第二行写用哪个模型、谁付钱，比如「Codex Image. No extra cost: it runs on your own agent sign-in.」；不额外花钱的，标题写「Generate」而不是「Spend credits」。旧版不知道价钱，所以花钱的只写哪个账号付。
  - 答完以后，卡片缩成一行灰字，比如「Write notes.txt · Always」。
- **输入框和底部状态：**
  - 输入框描边。回车发送，Shift+回车换行，最多长到六行。手机上字号 16 px，免得 iOS 把页面放大。
  - Agent 在做事时，发送键变成「停止」（实心方块），输入框上方一行写「Working · 0:12」；等你回答时写「Waiting for your answer」。
- **流式文字：**
  - `chat.delta` 带着这段文字在整段里从哪开始（`offset`），网页先读整段对话再接事件，重复的部分按 `offset` 跳过，不会重复。
  - 整个页面共用一条事件流（`onEvents`），对话和「生成中」不各开一条：浏览器对同一地址只给六条连接（H3）。
- **暗色：** [截图](design/shots/chat-dark.png)。
- **Agent 的回复：** 显示段落、列表、标题、代码块、`代码`、**粗体**和 http(s) 链接，其余的照原样显示。生成的是 React 元素，不是 HTML（H9 对比里，两个 Agent 的最后一段都是这样写的）。答过的问题只占一行，标题太长就截断，回答一直看得见。
- **以后再说：**
  - 拖图片进来。
  - Agent 提的选择题。

## 画布（M6 任务 9）

![](design/shots/canvas-light.png)

草图：[`sketch/canvas.html`](design/sketch/canvas.html)。决定见 [canvas.zh-CN.md](canvas.zh-CN.md)。

- **放在哪：** 项目页左栏上方一对「Game」「Canvas」切换，画布和游戏轮流占左栏，对话一直在右边：Agent 改画布，你一边看着。切到画布时游戏不卸载，切回来还在原处；画布第一次打开才加载（单独一块，gzip 后 89 KB）。
- **用的库：** React Flow 13（`@xyflow/react`），拖动、缩放、连线、框选都用它的。
- **节点：** 宽 240 px，一圈细线，选中时线变成正文色。图片节点：标题、类型、棋盘格底上的图，下面一行状态（「Generating · 0:12」转圈，失败标红写原因）。文字节点只有文字。
- **表单：** 只在选中的图片节点下面出现：提示词（离开输入框时保存）、「模型 · 比例」和「Run」。「Run」用强调色，这是强调色的第四处用法。
- **改动怎么走：** 拖动、连线、删除、加节点都调 `canvas edit`，跑节点调 `canvas gen`；界面不直接写文件。文件一变（不管谁改的），`canvas.changed` 来了，界面重读这块板，所以 Agent 加的节点马上出现。
- **工具：** 左上「+ Image」「+ Text」，右上「Fit」；不止一块板时左上多一个选板的下拉。
- **手机：** 只看和跑，不能拖、连线、删。
- **空的时候：** 「No canvas yet. Ask the agent to lay out the game's art here, or add a node.」
- **暗色：** [截图](design/shots/canvas-dark.png)。
- **以后再说：** 版本切换、撤销、模型和比例的选择、视频和 3D 节点的播放。

## 插件面板（M7 任务 8）

插件带 `ui` 时，项目页「+」菜单里多一项，以插件命名（pixel-sprites 是「Pixel sprites」），图标是插头。面板是插件自己的网页，放在沙箱 iframe 里，填满面板；页面的颜色、字体、圆角作为 CSS 变量传进去，亮暗切换时重新加载。加载中是居中的转圈，打不开时是 Empty 加原因。写法见 [插件](plugins.zh-CN.md#面板)。

![亮](design/shots/plugin-panel-light.png)
![暗](design/shots/plugin-panel-dark.png)

## 取舍

- **一个强调色**（蓝紫，暗色更亮）：只用在「New game」「Playtest」、选中的标签、对话的发送键、确认卡片的「Yes」和画布的「Run」上。绿色只用来表示「没有报错」。
- **不做**：页面标题、卡片阴影、进入动画、进度条（生成中只显示转圈和计时）、标签胶囊。
- **以后再说**：
  - 搜索；
  - 卡片右键菜单的其他操作。
