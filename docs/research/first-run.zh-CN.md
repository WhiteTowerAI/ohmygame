# 第一次用和出错的时候（M35 任务 1）

2026-12-06 在系统临时目录里走的：`bun run package` 打包，`install.sh` 装进一个空的 `HOME`，环境只有系统的 `PATH`、`OMG_KEYCHAIN=file`，`ANTHROPIC_*`、`OPENAI_*`、`CLAUDE*` 都拿掉。网页用装好的引擎、`omg open --no-browser` 的地址，一个小脚本点、截图、存页面文字。Claude Code 用这台电脑上的程序（`OMG_CLAUDE`），空 `HOME` 里它没登录；能聊的 Agent 用 Pi 加测试里的假模型（`test/fakes.ts`，`omg provider add`）。旧版对照读 `origin/dev`。

## 新人的路

| # | 走到哪 | 看到的 | 问题 |
| --- | --- | --- | --- |
| N1 | `install.sh` 装完 | 「Next: omg new my-game」 | 新人多半要的是网页；这时还没有模型，照着做下一步就卡。该指 `omg open` |
| N2 | 首页 | 红色的「Pi needs a model to chat」，「Sign in」「Add a key」 | 新人不知道 Pi 是什么；这是第一次的设置，不是出了错，不该是红的 |
| N3 | 没有模型时新建网页游戏、发第一条消息 | 消息发出去，「Worked for 0s」，下面一行截断的说明「Pi has no model to use yet: sign in to…」 | 首页的提示在项目页没有；说明被截成一行、没有按钮，人要去别处设好再回来重打一遍 |
| N4 | 点「Add a key」 | 设置 › 服务商：先是「默认模型」，「Image: Now Codex Image」；下面才是「Connect a provider first」 | 什么都没连时，要连的那一块该在最上面；Codex 没装，图片的默认却写着 Codex Image |
| N5 | 装了 Claude Code、没登录 | `omg doctor` ✓「Agents: Claude Code, Pi」；设置 › Agents「Installed · Default」；发消息：「Not logged in · Please run /login」，回复和说明里各一遍 | 没登录看不出来，默认还选它；`/login` 是 Claude Code 终端里的命令，网页里的人不知道怎么办。旧版问过 CLI 自己（`claude auth status` 的 `loggedIn`、`codex login status`），不读凭据文件 |
| N6 | `omg gen image`（没装 Codex、没连图片服务商） | 「Could not run Codex (codex): spawn codex ENOENT. Install it, or set OMG_CODEX…」 | 露出 `spawn … ENOENT`；只说装 Codex，没说登录或连一个图片服务商也行 |

`omg doctor` 本身清楚（0.9 秒，缺模型时说登录或 `omg provider key`）。新建项目时游戏面板里已有模板能玩，这一点好。旧版第一次打开有两步引导（语言和外观、连 AI），Next 不做引导（M32 定的：首页的提示和「这台电脑」说清缺什么），上面这些是把这条路走顺。

## 出错的时候

| # | 故障 | 看到的 | 问题 |
| --- | --- | --- | --- |
| F1 | 断网（设成连不上的代理） | `omg update`：「Couldn't reach https://github.com: fetch failed」；技能 › 发现：「The Skills market can't be reached」+「Try again」；插件 › 发现：只列自带的 | 设了代理时不说是经代理连不上，人想不到去看设置 › 网络。插件页只列自带的不算问题（索引只多出新插件） |
| F2 | 回复到一半引擎停了 | 命令行：「Job … was cancelled」；重开后回复停在一半，没有任何说明；排着的消息没了 | 看不出这条回复没说完；排队的消息悄悄丢了 |
| F3 | 打开着的项目文件夹被删 | 顶栏、对话、游戏三处都是「No such folder: <很长的路径>」；能接着打字发送，又报一遍 | 没有出路：不说是文件夹没了，也没有「从列表移除」「回到项目」。首页已经不列它 |
| F4 | 项目写不进（只读） | `omg chat send`、`omg canvas edit`：「EACCES: permission denied, open '<…/xxx.json.<uuid>.tmp>'」；网页里再发，消息进了队列 | **对话卡住**：写对话文件失败后这个对话一直算在忙，后面的消息都排着不走，`omg chat stop` 也不管用，只有重启引擎，排着的消息丢了。报错露出临时文件名 |
| F5 | 端口被占 | 不会发生：引擎每次用空闲的端口，局域网的端口被占时换一个 | 不改 |
| F6 | 每个页面 | 控制台里几条 `404 /v1/call/config_get`（读没设过的设置） | 不是真错，但真错混在里面看不出来 |

另外：第一次 `omg stop` 之后紧接着 `omg doctor`，有一次没认出刚给的 Claude Code，之后 6 次都对，记下不改。

## 定下的

**任务 2（新人的路）**：

- N1：装完说 `omg open`。
- N2：首页的提示改成中性的「连一个模型就能开始」（不提 Pi），按钮不变。
- N3：项目页在选中的 Agent 用不了时，输入框上面放同样的提示（登录、填 key 或别的办法），不让发出去，打的字留着；Agent 自己报的错在对话里完整显示，不截成一行。
- N4：服务商页什么都没连时，「连一个服务商」放在默认模型前面；图片的默认在 Codex 没装时写「还没有」。
- N5：引擎照旧版问 CLI 自己登录了没有（`claude auth status`、`codex login status`，一分钟最多问一次，不读凭据文件）：`omg doctor` 和设置 › Agents 说没登录和要跑的命令（`claude auth login`、`codex login`）；默认的 Agent 跳过没登录的；对话里 Claude Code、Codex 说没登录时换成这句话，只显示一遍。
- N6：找不到程序的报错照「没有 X，装上或……」说，不露 `spawn ENOENT`；`omg gen` 没有能用的模型时说三条路：登录、连一个服务商、装 Codex。

**任务 3（出错的时候）**：

- F4 先做：对话的一轮不管哪里出错都结束，对话不会一直算在忙；写不进时说「<项目里的路径> 写不进：没有权限 / 磁盘满了」，不露临时文件名（`EACCES`、`EPERM`、`EROFS`、`ENOSPC` 统一翻译）。
- F2：引擎关的时候，正在回复的对话补一条说明「OhMyGame 在这轮回复中途关了」，排着没发的消息也写进说明（做的时候改在关的时候补：排队只在内存里，启动时已经不知道；强杀时不补）。
- F3：项目页发现文件夹没了时只显示一处：「这个项目的文件夹不见了」+ 路径 +「从列表移除」「回到项目」。
- F1：连不上时，设了代理就说经过哪个代理、在设置 › 网络改。
- F6：读没设过的设置不再是 404。

**任务 4** 照计划。不改的：F5、插件 › 发现离线只列自带的、不加首次引导。
