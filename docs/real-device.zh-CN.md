# 真机验证清单（交给维护者）

五份：[M4 手机和账号](#m4手机和账号)、[M5 干净电脑上安装](#m5干净电脑上安装)、[M6 对话和画布](#m6对话和画布)、[M7 自己用 Next 做一个游戏](#m7自己用-next-做一个游戏)、[M40 Windows 电脑](#m40windows-电脑)。界面里的名字照中文界面写。

2026-12-05 和维护者走过一轮（M24 任务 18 标上）：每份下面写了哪些通过、哪些留到下次。

## M4：手机和账号

M4 任务 8：H4（手机）和 H7（账号）里只有真手机、真账号才能验证的部分。Claude 用手机视口、假登录服务和假云端都走过一遍（`experiments/web-flows.ts --lan`），这里是剩下的。大约 15 分钟。

全部在一个临时数据目录里做，不碰 `~/.ohmygame-next`；做完删掉。

### 准备

```sh
cd ~/Git/ohmygame-next && bun install && bun run build:web && bun run build:cli
alias omg="$PWD/crates/omg/target/release/omg"
export OMG_HOME="$(mktemp -d)/home"
# 公开值：旧仓库的 GitHub 变量 VITE_SUPABASE_URL、VITE_SUPABASE_PUBLISHABLE_KEY、CLOUD_API_URL
omg config set auth.url <VITE_SUPABASE_URL>
omg config set auth.key <VITE_SUPABASE_PUBLISHABLE_KEY>
omg config set cloud.url https://cloud.ohmygame.ai
cd "$(mktemp -d)" && omg new real-test && cd real-test
```

### 手机（H4）

电脑和手机连同一个 Wi-Fi。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 1 | `omg pair`，手机相机扫终端里的二维码 | 手机浏览器打开项目列表，有 real-test |
| 2 | 点 real-test | 游戏在最上面；按住屏幕，方块朝手指走 |
| 3 | 另一台手机（或无痕窗口）打开 `omg pair` 打印的地址，手动输入配对码 | 同样进入项目列表 |
| 4 | `omg devices` | 两台设备，名字像「iPhone」「iPhone 2」 |

### 账号（H7）

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 5 | `omg login github`（或 google） | 浏览器打开授权页；授权后页面写「Signed in to OhMyGame as …」；终端写同样的名字 |
| 6 | `omg whoami --json`；`ls "$OMG_HOME"` | 名字和邮箱，`keptIn` 是 `macOS Keychain`；目录里没有 `account.json`。「钥匙串访问」里能搜到「OhMyGame Next」，账户是 `$OMG_HOME` 的路径 |
| 7 | `omg logout`，再 `omg login 你的邮箱`，收到邮件后 `omg login 你的邮箱 --code <码>` | 两步都成功 |
| 8 | 手机上点右上角头像 | 同一个账号（手机用电脑的登录） |

2026-12-05：5、6、7 通过；1–4、8 手机和电脑不在同一个 Wi-Fi，留到下次。

### 分享（即上架）

分享和旧版的「发布」一样，会把游戏放进社区（M24 任务 13）。测试游戏在社区里只留到收尾的 `omg unshare`，做完这一节马上收尾。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 9 | `omg share` | 预览：以你的名字放进社区、两个文件（`game.js`、`index.html`），不上传 |
| 10 | `omg share --yes` | 链接只打一遍；手机打开能玩，按住屏幕能动 |
| 11 | 网页项目页点「发布」 | 发布对话框里是游戏链接和二维码，链接和上一步一样；手机扫码打开 |
| 12 | 改一下 `game.js`（比如颜色），手机上点「发布」→「发布更新」，在表单里再点「发布更新」 | 刷新链接看到改动 |
| 13 | 社区页（Next 侧边栏「社区」或网站） | real-test 在里面 |

2026-12-05：9–13 通过（那时「发布」还是一张小卡片，M24 任务 22 换成了旧版的发布对话框）。

### 收尾

```sh
omg shares               # 列出分享过的，带链接和项目
omg unshare --yes        # 链接失效
omg logout              # 也删掉钥匙串里那一项
omg unpair iPhone; omg unpair "iPhone 2"
omg stop
game="$(dirname "$PWD")"; cd ~ && rm -rf "$(dirname "$OMG_HOME")" "$game"
```

### 记下来

哪一步和「应该看到」不一样，写下步骤号、看到了什么、手机型号和系统版本，交给 Claude。全部通过就在 [计划](plan.zh-CN.md) 里勾上任务 8。

## M5：干净电脑上安装

M5 任务 7：一台没装过 Node、Bun、OhMyGame 的 Mac（或新建一个 macOS 用户），用安装命令装，新建游戏、试玩，打开桌面壳，再卸载。Claude 在临时假 HOME 里走过同样的路（`bun run package --desktop` 的自检、`test/install.test.ts`），这里看真机和真界面。大约 15 分钟。

### 在开发机上准备

```sh
cd ~/Git/ohmygame-next && bun install
# 公开值，同上面 M4 的「准备」；不设也行，之后用 omg config set
export OMG_DEFAULT_AUTH_URL=<VITE_SUPABASE_URL> OMG_DEFAULT_AUTH_KEY=<VITE_SUPABASE_PUBLISHABLE_KEY> OMG_DEFAULT_CLOUD_URL=https://cloud.ohmygame.ai
bun run package --desktop          # 最后几行应是 desktop shell: ok
cp install.sh dist/ && cd dist && python3 -m http.server 8000
```

用 `curl` 下载和真实用户一样，文件不带隔离属性；用隔空投送或浏览器下载会带上，测的就不是同一条路了。

### 在干净的 Mac 上

`<开发机>` 是开发机的局域网地址（系统设置 › Wi-Fi › 详细信息）。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 1 | `which node bun omg` | 三个都找不到 |
| 2 | `curl -fsSL http://<开发机>:8000/install.sh \| OMG_DOWNLOAD_URL=http://<开发机>:8000 sh` | `Installed omg 0.1.0-next …`、`The desktop app is in ~/Applications.`，以及把 `~/.local/bin` 加进 PATH 的那一行 |
| 3 | 照着加 PATH，开一个新终端，`omg status` | 一秒左右出来引擎信息 |
| 4 | `omg config list` | 设了默认值的三项后面写着 `(default)` |
| 5 | `cd ~/Desktop && omg new test-game && cd test-game && omg play` | `Played "test-game" …`。没有 Chrome 时会说找不到浏览器：记下来 |
| 6 | 在「应用程序」或 `~/Applications` 里双击「OhMyGame Next」 | 不弹安全警告；窗口打开，是项目列表，有 test-game；程序坞有图标；菜单栏有一个小圆角方块 |
| 7 | 聚焦搜索（⌘ 空格）输入 OhMyGame | 能不能搜到这个 app：记下来（它是个链接） |
| 8 | 点 test-game；再点游戏上方的「Open in browser」 | 窗口里游戏能玩，方向键能动；默认浏览器打开同一个游戏 |
| 9 | 关掉窗口，再点程序坞的图标 | 关掉后菜单栏图标还在；点程序坞图标窗口回来 |
| 10 | 菜单栏图标 › Open in Browser | 默认浏览器打开项目列表，已登录 |
| 11 | 系统设置里切换浅色和深色 | 窗口跟着变；菜单栏图标在两种模式下都看得清 |
| 12 | 菜单栏图标 › Quit OhMyGame，再 `omg status` | app 退出；引擎还在跑 |
| 13 | 开发机上 `bun run package --desktop --version 0.1.1 --out dist`；这台上 `omg config set update.url http://<开发机>:8000`，`omg update` | `Updated omg 0.1.0-next → 0.1.1 …`；再 `omg status` 引擎是新的，`omg update --check` 说已是最新 |

### 收尾

```sh
curl -fsSL http://<开发机>:8000/install.sh | OMG_DOWNLOAD_URL=http://<开发机>:8000 sh -s -- --uninstall
ls ~/Applications ~/.local/bin      # 没有 OhMyGame Next.app 和 omg
rm -rf ~/Desktop/test-game ~/.ohmygame-next
```

开发机上 Ctrl-C 停掉 `http.server`，删掉 `dist/install.sh`。

### 记下来

同上：哪一步和「应该看到」不一样，写下步骤号、看到了什么、macOS 版本和机型。第 7 步搜不到不算失败，但要写下来。全部通过就在 [计划](plan.zh-CN.md) 里勾上 M5 任务 7。

## M6：对话和画布

M6 任务 10：真手机上和 Agent 对话，真电脑上用画布。Claude 用假 Agent、假旧版守护进程在真浏览器里点过一遍（`experiments/web-flows.ts`），也在临时目录里跑过真 Claude Code、真 Codex（`experiments/H9/compare.ts`）和真旧版画布（`experiments/canvas-smoke.ts`）；这里看真手机上的输入、滚动、确认，和真鼠标拖画布的手感。大约 20 分钟。

需要：本机装好并登录了 Claude Code 或 Codex（用你自己的；对话花的是它们的额度）。画布生图要一家图片服务商：装了 Codex 就能用 Codex Image（走 Codex 的订阅），或者在「插件」里装 fal、OpenAI 填上 key。不再需要旧版的仓库（M8 起生成不经旧版）。

### 准备

```sh
cd ~/Git/ohmygame-next && bun install && bun run build:web && bun run build:cli
alias omg="$PWD/crates/omg/target/release/omg"
export OMG_HOME="$(mktemp -d)/home"
cd "$(mktemp -d)" && omg new chat-test && cd chat-test
```

### 手机上对话

电脑和手机连同一个 Wi-Fi；`omg pair`，手机扫码，打开 chat-test。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 1 | 点「对话」标签，点输入框 | 页面不放大；键盘弹出时输入框还看得见 |
| 2 | 发「把方块改成红色，跑起来看看」 | 文字一段段出来；工具调用折成一行「N 步 · …」，点开能看每一步；做完游戏上方的预览是红色 |
| 3 | 发「给游戏生成一张星空背景图」 | 出一张确认卡片（花钱的），有「拒绝」「始终允许」「允许」；点「允许」后卡片缩成一行灰字，过一会图出现在「素材」里 |
| 4 | 发一条长任务，做到一半点发送键（这时是方块） | 停下来，写「Stopped.」 |
| 5 | 电脑上 `omg chat send "现在几点"`（同一个对话） | 手机上这条消息和回复实时出现 |
| 6 | 锁屏一分钟再打开 | 对话还在，没有重复或缺字 |
| 7 | 点对话上方的标题，切到别的对话再切回 | 两个对话都在，内容对 |

想试另一个 Agent：新对话时选 Codex（或 Claude Code），把第 2、3 步再做一遍。

2026-12-05（Codex）：2–5、7 通过；1、6 手机那一轮再做。

### 电脑上编辑画布

电脑浏览器 `omg open`，进 chat-test，点右边面板的「画布」标签。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 8 | 点画布底部工具栏的「+」选 Image，在节点下面的框里写提示词，点右边的箭头（Run） | 节点上写「Generating」和计时，大约半分钟后出图；`canvas/boards/` 里那块板的文件有这个提示词 |
| 9 | 拖动节点、滚轮缩放、点「Fit」 | 跟手，不跳；松手后位置留着（刷新页面还在原处） |
| 10 | 「+ Text」写一句话，从文字节点右边的点拖到图片节点左边的点 | 出现一条连线；刷新还在 |
| 11 | 选中文字节点按 Delete | 节点和它的连线一起没了 |
| 12 | 在左边的对话里说「在画布上加一个敌人的图片节点并生成」 | 先问花钱的确认；节点自己出现在画布上，然后出图，不用刷新 |
| 13 | 系统设置里切换浅色和深色 | 节点、连线、点状背景在两种模式下都看得清 |
| 14 | 手机上打开同一个项目的「画布」标签 | 能看、能缩放、能点「Run」；拖不动、连不了线 |

2026-12-05：8–13 通过（Agent 生成的星空图也作为节点出现在画布上）；14 手机那一轮再做。之后画布照旧版重做了（M24 任务 7、21），8–11 的按钮名以现在的画布为准。

### 收尾

```sh
omg unpair iPhone
omg stop
game="$PWD"; cd ~ && rm -rf "$(dirname "$OMG_HOME")" "$game"
```

Claude Code 在 `~/.claude/projects/` 下为这个临时文件夹留了一个记录目录（名字里有 `chat-test`），Codex 在 `~/.codex/sessions/` 里留了会话；不想留就删掉这几个。

### 记下来

同上：哪一步和「应该看到」不一样，写下步骤号、看到了什么、手机型号和系统版本、用的是哪个 Agent。全部通过就在 [计划](plan.zh-CN.md) 里勾上 M6 任务 10。

## M7：自己用 Next 做一个游戏

M7 任务 11：用 Next 做一个你真想做的游戏，记下卡住、绕路、找不到的地方。这一次用你自己的数据：`omg import` 只读旧应用的文件夹，把项目复制出来或原地登记。Claude 在临时目录里用你数据的副本试过（见计划 M7 任务 9）。时间不限，几天里断断续续用都行。

需要：Claude Code 或 Codex（你自己的）；OhMyGame 仓库装好依赖，给生成用。

### 准备

```sh
cd ~/Git/ohmygame-next && bun install && bun run build:web && bun run build:cli
alias omg="$PWD/crates/omg/target/release/omg"    # 数据在默认的 ~/.ohmygame-next
omg import                                         # 先看会搬什么：复制到 ~/Games，自己文件夹里的原地登记
omg import --yes
omg plugin add ~/Git/ohmygame-next/plugins/pixel-sprites --yes
omg open
```

### 要试的

| # | 做 | 应该看到 |
| --- | --- | --- |
| 1 | 「Projects」里找到搬过来的项目，打开一个 | 名字和旧应用里一样；游戏能跑；旧应用里它还在，照常能开 |
| 2 | 新建一个项目，在对话里让 Agent 做你想做的游戏 | 花钱的生成先问你；做完它自己试玩过 |
| 3 | 「+」→「Pixel sprites」，搜几个词，点一个 | 第一次要等下载；精灵加进 `assets/sprites/`，Agent 能直接用 |
| 4 | 画布上加图片节点、选模型和比例、运行、切版本、⌘Z | 和旧应用的画布用起来差不多 |
| 5 | 「发布」 | 得到能玩的链接；游戏在社区里，不想留就 `omg unshare --yes` |
| 6 | 有 ElevenLabs 的 key 的话：`omg plugin add ~/Git/ohmygame-next/plugins/elevenlabs --yes`，`omg plugin config elevenlabs apiKey <key>`，`omg elevenlabs voices`，在项目里 `omg elevenlabs sound "coin pickup"` | 列出声音；音效存进项目（会花 ElevenLabs 的额度） |
| 7 | 装了 Tiled 的话：`omg plugin add ~/Git/ohmygame-next/plugins/tiled --yes`，`omg new level --template tiled/phaser`，`omg tiled open maps/level.tmj`，改几格存上，`omg play`；再在 Tiled 里另存一份 `maps/cave.tmx`，`omg tiled export maps/cave.tmx` | `omg tiled status` 说出版本；游戏里是改过的地图；导出写出 `maps/cave.json` 并说「ready for Phaser」（Claude 没能跑真 Tiled：下载的程序不让起） |
| 8 | 手机上打开设置页，找到「这台电脑」 | 每项一行，缺的带修法；手机上看得全（M12） |
| 9 | 新建一个 Blender 模板的项目（或把 `.glb` 放进项目），在手机上「+」→「Assets」，点那个模型 | 能用手指转、放 Idle 和 Walk；画布上的 3D 节点选中后也能转（M12） |
| 10 | 项目里 `omg export`，再在新建对话框「ZIP 或文件夹」里拖进这个 ZIP | 新项目和原来的一样，没有 `node_modules`；对话和画布也在（M12） |
| 11 | 在要代理才能上外网的网络里：设置页「网络代理」填代理地址；「Plugins」→「Add plugin」点 fal（或 OpenAI），填 key，在对话里生成一张图 | 列表里是没装的自带插件；装好不用开终端；生成经代理出去（M13） |
| 12 | 桌面壳里设置页「外观」切到深色、浅色、跟随系统 | 页面和窗口标题栏一起变，不闪；关掉再开还是选的那个（M13） |
| 13 | 「Add plugin」装 Gemini，填 Google AI Studio 的 key，`omg gemini image "一艘像素风飞船" --aspect-ratio 16:9`，再带一张参考图来一次 | 两次都存进生成的素材，比例对；key 错时说「Gemini turned the API key down」（M14） |
| 14 | 有哪家的 key 就装哪家（Meshy、Tripo、Hyper3D、MiniMax、火山引擎、OpenRouter），`omg plugin config <插件> <key 名> <key>`，用最便宜的模型生成一次（`omg models 3d` 等看全名） | 文件存进项目；没有「isn't in the plugin's "network" list」——有的话把那个主机名记下来，是下载地址的域名写错了（M20、M21） |
| 15 | 装了 Unity 的话：用 Unity Hub 建一个 2D 项目，在它的文件夹里 `omg init`、`omg plugin add unity --yes`、`omg unity status`、`omg unity check`，故意写错一行 C# 再 `check`；关掉编辑器后 `omg preview` | 找到项目那个版本；错误带文件和行；预览里能玩 WebGL 版（第一次要几分钟）；没装 WebGL 模块时说去 Hub 加（M22） |
| 16 | 装了 Unreal 的话：用 Epic Games Launcher 建一个 C++ 项目，`omg init`、`omg plugin add unreal --yes`、`omg unreal status`、`omg unreal build`、`omg unreal check`、`omg unreal open`；5.8 起开了 MCP 插件的话 `omg unreal mcp` | 找到项目那个版本；`build` 编译过、写错时带文件和行；`check` 报蓝图；`mcp` 说服务在不在、怎么接（M22） |
| 17 | 新建一个项目，在对话里说「做成两人联网的井字棋，两台电脑各一个人玩」 | Agent 用 `omg multiplayer setup`（不自己写服务器），用 `omg play --players 2` 自己试玩过（M23） |
| 18 | 项目页的游戏里开一个房间；另一个浏览器（无痕窗口，或这台电脑上另一个浏览器）打开同一个预览地址，用邀请码加入，下完一局 | 两边都看到对方的棋，轮到谁一样，结果一样；手机经局域网打开时房间连不上是已知的（SDK 只认本机地址） |
| 19 | 「发布」：卡片里有「多人房间（最多 2 人）随游戏一起上线」；发布后在两台手机上用链接各开一次，一台开房间、一台用邀请码加入，下完一局，然后 `omg unshare --yes` | 发布成功（没有「game service」相关的错）；两台手机在同一个房间里玩完（M23）；游戏从社区里没了 |
| 20 | 有 TapTap Maker 账号的话：打开搬过来的一个 Maker 项目，「游戏」标签点「打开 TapTap Maker」（没装插件时先在插件页加上），按面板三步：准备、登录、连接（或在一个新的通用项目里新建）；连上后「启动」「带上改动重启」「日志」「停止」；在对话里让 Agent 用 Maker 的工具生成一张图（`omg taptap-maker tools` 能列出），再说「提交一个 Maker 构建」 | 准备要几分钟（下载 Maker 的命令行，装 Lua 检查；没有 Python 3.8+ 时说去哪装）；登录在浏览器里完成；游戏在 Maker Runtime 自己的窗口里跑；生图存进项目；构建先问你，答出构建页地址；搬过来的项目 `.git/info/exclude` 里多了 `ohmygame.json` 那三行（M28） |
| 21 | 用你的 OhMyGame 账号登录（账号里要有额度），「设置 › 服务商」看「OhMyGame」那一行；`omg gateway` 列出模型；新开一个对话选 Pi 和一个 `ohmygame/` 的模型，发一句话；再在终端里跑 `omg claude -p "say hi"` 和 `omg codex exec "say hi"`；最后到 account.ohmygame.ai 的用量里看这几次，再看「设置 › 账户」的「额度」和 `omg account usage` | 那一行说「已连接」和模型数；「额度」的余额和网页上的一样，几次请求都在；Pi、Claude Code、Codex 都答了话（中转得有 Claude 模型给 Claude Code、走 `/v1/messages`，有别的模型走 `/v1/responses` 给 Codex）；用量里有这次调用，扣的是这个账号的额度；Pi 的 `models.json`、日志、`omg` 的输出里都没有 `sk-` 开头的 key（M29） |
| 22 | 桌面壳里开一个项目，让 Agent 做一件要一会儿的事，切到别的应用等它做完；再在素材面板里打开一段手机拍的 MP4，剪掉开头存下；有 Sketchfab 令牌的话（`omg plugin config sketchfab apiToken <令牌>`，或插件页里填），素材「来源」里搜一个模型点「添加」 | 做完时系统通知弹出，写着项目名，点了回到那个对话（M31 任务 3）；剪好的 MP4 在原视频旁边，能放、长度对（H.264 编码只能真机看，M31 任务 8）；模型下到 `.ohmygame/media/sources/sketchfab/`，要署名的许可写进 `CREDITS.md`（M31 任务 7） |
| 23 | 桌面壳里打开一个有声音的游戏，「游戏」的「更多」点「录制游戏」，玩 10 秒点计时停下；配对的 iPhone 上（Safari）在「游戏」标签里同样录一段 | 两次都提示「录像已保存到项目素材」，素材面板里能放，画面是游戏、有游戏的声音，长度对（桌面壳的 WKWebView 和 iPhone 的 Safari 只能真机看，M34 任务 3；画布外面的 HTML 不在录像里是有意的） |

2026-12-05：1–3 通过（`omg import` 复制了 19 个项目，1 个原地登记，3 个插件草稿没搬；3 个 TapTap Maker 项目 Next 还不能预览，见计划 M24 任务 16）。之后维护者定只留要人来做的：19（真云端、两台设备的多人发布）和手上有 key、有程序的 6、7、13–16；其余交给长期使用。20 是 M28 加的（TapTap Maker 插件，要 Maker 账号）；21 是 M29 加的（订阅，要有额度的 OhMyGame 账号，花真钱）。22 是 M31 加的（桌面壳的系统通知、真 MP4、Sketchfab 令牌）。23 是 M34 加的（桌面壳和 iPhone 上录人玩的游戏）。

### 记下来

每次卡住就记一行：在做什么、想要什么、Next 做了什么（或者找不到在哪）。出错时在设置页「这台电脑」点「诊断」（或跑 `omg doctor --bundle 某个名字.zip`），把这个包和记录一起给 Claude：里面是检查结果、引擎日志的最后一段和设置，令牌和 key 已经去掉（文件路径还在）。比「哪一步不对」更要紧的是「哪里比旧应用慢、绕、少了东西」。记完在 [计划](plan.zh-CN.md) 里勾上 M7 任务 11，把记录交给 Claude 排下一个里程碑。

不想用了：`rm -rf ~/.ohmygame-next`，`~/Games` 里复制出来的项目照你的意思留或删；旧应用的数据从头到尾没动过。

## M40：Windows 电脑

CI 的 Windows Server 上检查、安装、桌面壳都过了（`.github/workflows/ci.yml`），这里是只有真的 Windows 电脑、真 Agent 才能看的。大约 20 分钟。

### 准备

从 GitHub Actions 里 main 最近一次 CI 的附件下载 `omg-windows-x64`（带账号和云端的地址，CI 装过、试过），解压后双击 `install.cmd`；Windows 说「已保护你的电脑」时点「更多信息 → 仍要运行」（还没签名）。有 Release 后也可以在 PowerShell 里 `irm <Release 的地址>/install.ps1 | iex`。装完开一个新终端。旧版 OhMyGame 不用卸载：两边的数据、程序各在各的地方；首页「搬过来」只读旧版，旧版文件夹里的游戏复制一份，你自己文件夹里的游戏在原地用（会加 `ohmygame.json` 和 `.ohmygame\`）。

### 要试的

1. `omg --version`、`omg doctor`：说的对不对，缺的东西给的装法能不能照着装上。
2. 装了 Claude Code 或 Codex（npm 装的）：`omg open` 在默认浏览器里登录，新建网页游戏，让 Agent 改一处，看对话、文件、游戏面板跟着变；中途按停止能停下。
3. 桌面壳 `%LOCALAPPDATA%\omg\bin\omg-desktop.exe`：开得起来；任务栏右下角的托盘图标在深色、浅色任务栏上都看得见；关窗后托盘「Open OhMyGame」能回来，「Quit」退出；导出 ZIP 落在「下载」并在资源管理器里选中；网页里的外部链接在默认浏览器打开；系统是中文时菜单是中文。
4. 在桌面壳里玩一会儿游戏：键盘、声音、帧率（这里游戏还在页面的 iframe 里，独立视图只做了 macOS）。
5. 装了 Unity 或 Unreal 的话：在项目里 `omg unity status`、`omg unreal status` 找得到对的版本。
6. `& ([scriptblock]::Create((irm <地址>/install.ps1))) -Uninstall`（或本地 `.\install.ps1 -Uninstall`）：`%LOCALAPPDATA%\omg` 没了、用户 PATH 里那一项去掉了，`~\.ohmygame-next` 和游戏还在。

### 记下来

哪一步不对、截图；SmartScreen 或杀毒软件拦了什么（exe 还没签名）。

