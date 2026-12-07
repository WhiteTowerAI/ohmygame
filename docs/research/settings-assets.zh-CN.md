# 设置和素材：旧版怎么做的，Next 怎么做

M31 任务 1（2026-12-06）。旧版按主仓库 `origin/dev`、`ohmygame-plugins` 的 `origin/main` 只读整理。每一节先写旧版，再写 Next 定的做法。

## 1. 设置 › 通用

旧版（`general-preferences.ts`、`settings-page.tsx`）：

- **打开时去哪**：首页或上次的项目（`openTo`，记上次的项目 id）。
- **发送键**：Enter 发、Shift+Enter 换行，或 ⌘/Ctrl+Enter 发、Enter 换行（`sendsMessage`）。
- **通知**：Agent 跑完、窗口在后台时发系统通知（默认开），桌面壳另有要人确认、回答问题时的通知；**提示音**：同一时刻放一声（默认关）。
- **不休眠**：Agent 干活时不让电脑睡（默认开，桌面壳做）；**自动更新**（默认关）；后台运行、硬件加速（桌面壳）。
- **项目位置**：没选文件夹时新项目放哪，能改、能恢复默认。
- **文件历史自动清理**：见第 4 节。

这些都记在浏览器的 `localStorage`，只有项目位置、文件历史在守护进程。

Next：

- 打开时去哪、发送键、通知、提示音照旧版记在浏览器里（每台设备自己的：手机上 Enter 发更顺手，电脑上可能不）。「上次的项目」也是这台浏览器上次开的。
- 通知用浏览器的 Notification（桌面壳里是系统通知），页面不在前台、一轮结束或 Agent 要人回答时发；点通知回到那个对话。提示音用 Web Audio 自己合一声，不带音频文件。
- 项目位置是引擎的设置 `projects.folder`（`omg config`），首页新建、示例、`import` 都用它；现在首页用「最近一个项目的上一层，没有就 `~/Games`」，没设时照旧这样。
- 不休眠放进引擎：有 Agent 在干活时 macOS 起 `caffeinate -i -w <引擎 pid>`，别处不做（说清楚）；设置 `power.keepAwake`。自动更新已有每天的检查（M9），不做「后台下载、退出时装」。后台运行、硬件加速是 Electron 的，不做。

## 2. 外观 › 对话字体

旧版：默认（无衬线）或衬线，只改对话里 Agent 的回复和人的消息，记在浏览器。Next 照做，衬线用系统的字体栈（`ui-serif, Georgia, "Songti SC", serif`），不带字体文件。

## 3. 对话记录和本对话的指令

旧版（`conversation-menu.tsx`、`conversations.ts`、`conversation-instructions-dialog.tsx`、`agent-instructions-settings.tsx`）：

- 对话列表 8 个以上才有搜索（按标题）；每个对话能改名、归档；「已归档的对话」里能恢复、永久删除（先问）。归档是把会话文件挪进 `archive/`。
- 「本对话的指令」：Pi 对话看记下的系统提示词（基础、工具、规则、项目说明、Skill……分段，能复制）和工具列表；Claude Code、Codex 的对话只看 OhMyGame 附加的那部分（它们自己的系统提示词看不到）。
- 设置 › Agent › 指令：按项目类型看自带的说明，加一段人自己写的、所有 Agent 都收到的自定义指令（有字数上限）。

Next：

- 条目 `chat_rename`、`chat_archive`（`--restore`）、`chat_delete`（只删归档了的，先问；`omg chat …`）。归档在对话文件里记 `archived`，不挪文件；删除连同 `.ohmygame/chats/` 里它的文件，Agent 的会话关掉；Agent 自己的会话文件（`~/.claude/projects`、Codex、Pi 的）不动，说清楚。`omg chats --archived`。
- 网页照旧版：历史菜单 8 个以上有搜索，每行改名、归档；底部「已归档的对话」。
- 「本对话的指令」：Next 给每个 Agent 附加一段自己的说明（Claude Code、Pi 用 `--append-system-prompt`，Codex 用 `developerInstructions`；三段大同小异，按各自怎么用 `omg` 写），加上这次带的 Skill、MCP 服务器名字；条目 `chat_instructions` 返回这些，弹窗分段、能复制。Agent 自己的系统提示词看不到，照旧版写明。
- 自定义指令：设置 `chat.instructions`（4,000 字以内），附在 Next 的说明后面交给三个 Agent；设置 › Agent 里一个文本框。项目自己的说明照旧在 `AGENTS.md`，不另做。

## 4. 文件历史

旧版的「文件历史」就是每轮的快照（让一轮能撤销），不是单个文件的版本：项目设置里显示它占多大、能清掉某个日期之前的（7、30、90、365 天或选日期，那些轮次就不能撤销了）；设置 › 通用里「自动清理」（不清、7、30、90、365 天，开或缩短时先问），每天最多清一次。默认一直留着。

Next 现在每个项目只留最近 30 轮的快照（`checkpoints.ts` 的 `KEEP`），更早的轮次不能撤销，人看不到也改不了。照旧版改：

- 不按轮数删，默认一直留；设置 `files.historyDays`（0、7、30、90、365），每天最多清一次，在项目闲着时。
- 条目 `file_history`（`omg file history`：占多大、最早一轮的时间）和 `file_history_clear --before <日期|天数>`（先问）。
- 项目菜单「文件历史」弹窗：大小、清掉某天之前的；设置 › 通用「自动清理文件历史」。
- 已有的项目照[兼容](../compatibility.md)：快照格式不变，只是不再自动删。

## 5. 联网搜索

旧版（`web-search.ts`、`web-search-settings.ts`）给自带的 Pi Agent 一个 `web_search` 工具：走 Exa（`mcp.exa.ai/mcp` 的 `web_search_exa`）和 Parallel（`search.parallel.ai/mcp` 的 `web_search`）的公开 MCP 端点，不填 key 也能用（填了额度更多）；「自动」按会话在两家之间分、一家失败换另一家；也能填一个自定义的 MCP 搜索服务（地址、工具名、key）。设置：开关、选哪家、失败时换、两家的 key、自定义。key 在守护进程的设置文件里。

Next：

- 条目 `web_search`（`omg search <问题>`，只读），照旧版走 Exa、Parallel 的 MCP 端点（HTTP 的 `tools/call`），自动、换家、自定义一样；key 存在机密里。超时 25 秒。
- Pi 用它：Pi 已经能跑 `omg`，Skill 里写「要查网上的东西用 `omg search`」；Claude Code、Codex 有自己的联网搜索，照旧用它们自己的，设置页写明。
- 设置 › 联网搜索一节，照旧版。
- 测试用假的 MCP 搜索服务；真的 Exa、Parallel 只在临时目录里各查一次（公开端点，不带 key、不带个人信息）。

## 6. 素材来源

旧版没有自带的来源：来源由插件在清单里声明（`assetSources`：`id`、`title`、`media`、`search`、`fetch` 两个工具名、`timeoutSeconds`、`cacheSeconds`、`collections`），现在有 pixel-sprites（像素精灵）、Sketchfab（3D，要 key）、pixelfx。素材面板的「来源」浏览：选来源和分类、搜、缩略图和声音试听、作者和许可；「添加」先问，下载进项目，许可要署名的写进项目的 `CREDITS.md`。Agent 用 `asset_search`、`asset_use`，每个对话每个来源每分钟最多 10 次搜索，结果说明来自第三方、当数据看。

Next 现在的 `omg assets search` 走桥接。Next 做法：

- 插件清单加 `sources`（形状照旧版的 `assetSources`，`search`、`fetch` 指向插件自己的条目）；引擎条目 `asset_search`（列来源、搜）、`asset_add`（下载进 `.ohmygame/media/sources/<来源>/`，写 `CREDITS.md`，先问）。缓存和每分钟次数照旧版。
- 自带的 pixel-sprites 插件加回它的来源；Sketchfab 重写成自带插件（要 key，用假服务测）。
- 素材面板加「来源」视图，照旧版。
- 桥接的 `asset_search` 去掉。

## 7. 视频裁剪

旧版在页面里用 mediabunny 1.61.3（WebCodecs）剪：选起止（至少 0.1 秒），WebM 剪成 WebM、别的转成 MP4，码率按原片估、限在 1–20 Mbps；素材面板、画布的媒体查看器、代码面板的视频都有「裁剪」，存成新文件。

Next 照做：同样用 mediabunny，懒加载（只有点了裁剪才载入）；存成新文件经 `PUT /v1/uploads` 交给引擎放进项目（素材在 `.ohmygame/media/`，画布节点加一个新版本）。不需要 ffmpeg。浏览器没有 WebCodecs 时按钮说明不能用。

## 8. 媒体选择器

旧版的 `media-picker.tsx`：画布节点、封面（项目外观、发布对话框）选媒体时，先列这个项目的素材（按种类筛、搜），也能换别的项目，最后才是「上传」。

Next：一个 `MediaPicker` 组件，读 `project_files`（按种类筛、搜、缩略图），能切到别的项目（复制进来），「从电脑上传」在最后；用在发布对话框的封面、项目图标、画布的加图片和参考图、对话的附件「+」。

## 9. 用量图

旧版设置 › 账户的用量：从 Pi 的会话文件读每次请求的 token（按日期、服务商、模型），画近一年的热力图（每天一格，颜色按 token 数），旁边总数、最常用的模型；Claude Code、Codex 的对话也算它们报的用量。

Next 每轮的用量已经在对话文件里（M12 任务 4）。条目 `usage_stats`（`omg usage`）读所有已知项目的对话文件，按天、Agent、模型加起来；设置 › 账户（不登录也显示）加热力图和总数，照旧版的样子。账号的额度（M29）照旧在旁边。

## 10. M31 的任务据此调整

| 任务 | 做 | 不做 |
| --- | --- | --- |
| 2 通用 | 打开时去哪、发送键、项目位置（`projects.folder`）、不休眠（macOS） | 后台运行、硬件加速、后台自动更新 |
| 3 通知、提示音、字体 | 浏览器通知、合成的提示音、衬线字体 | 自带字体文件 |
| 4 对话记录、指令 | 搜索、改名、归档、恢复、删除；本对话的指令；自定义指令 | 删 Agent 自己的会话文件 |
| 5 联网搜索 | Exa、Parallel、自定义的 MCP 搜索，`omg search`，Pi 经 Skill 用 | 替 Claude Code、Codex 换搜索 |
| 6 文件历史 | 不按轮数删；大小、清掉某天之前的、自动清理 | 单个文件的历史版本（旧版也没有） |
| 7 素材来源 | 插件的 `sources`，pixel-sprites、Sketchfab，面板的来源视图，去掉桥接 | 别的来源网站 |
| 8 视频裁剪 | mediabunny，素材、画布、代码面板 | 别的剪辑（拼接、加字） |
| 9 媒体选择器 | 封面、图标、画布、对话附件 | — |
| 10 用量图 | 本机每轮用量的热力图 | — |
