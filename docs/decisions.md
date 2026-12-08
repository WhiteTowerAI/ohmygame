# 决策记录

为什么 OhMyGame 是现在这样。按领域分节，每条的标题就是决定本身，括号里是定下或最后改的日期；下面写决定、为什么、不做什么。

- 只留现在成立的。改了就改原条目，换上新日期；推翻了就删掉，Git 历史里查得到。
- 一条只说一件事，细节和用法写在对应的指南里，这里链过去。
- 实验期（Next）的计划、回顾、调研和实验在合并提交 [`5aaea739`](https://github.com/WhiteTowerAI/ohmygame/tree/5aaea739) 里。「旧版」指 Electron 的那个应用。

目录：[总体](#总体) · [引擎核心](#引擎核心) · [对话和 Agent](#对话和-agent) · [生成和模型](#生成和模型) · [项目和分享](#项目和分享) · [画布](#画布) · [插件和 Skill](#插件和-skill) · [网页](#网页) · [桌面和手机](#桌面和手机) · [发布和更新](#发布和更新) · [文档和测试](#文档和测试)

## 总体

### 引擎就是产品，命令行、网页、桌面、MCP 都是同一个命令目录的前端（2026-12-04）

引擎提供一个公开的命令目录，所有前端平等，都通过它做事；前端自己开的私有接口算 bug，窗口、对话框这类壳的能力除外。新能力加在引擎上，命令行不用改代码。

### 用 Next 替换旧版：名字、id 和旧版一样，版本接着往上，数据在 `~/.ohmygame`（2026-12-07）

维护者定的。Next 的方案合进 `WhiteTowerAI/ohmygame` 的 `dev`，两边的提交都留着。应用名 `OhMyGame`、id `ai.ohmygame.desktop` 和旧版一样，系统把它当同一个应用（程序坞、开始菜单、给过的权限）。版本接着旧版的 `0.0.0-beta.5.14`，这一版是 `0.0.0-beta.6`，预发布号照 semver 比。数据不和旧版共用：旧版的在 Electron 的目录里、格式不同，只从那里读着搬（`omg import`）。Linux 不做桌面壳，用 `omg open` 在浏览器里开。

### 维护交给 Claude（2026-12-03）

维护者把决定和长期维护都交给了 Claude；大的设计先在看板或计划里给维护者看，定了的记在这里。

### 命令行用 Rust，引擎、SDK、网页用 TypeScript（2026-12-04）

量过：Rust 的 CLI 中位 1.6 ms、0.8 MB；Go 3 ms、5.7 MB；Bun 编译的 11 ms、62 MB；带 Node 的 20–37 ms。命令行按目录生成命令，所以加能力不用写 CLI 代码；两种语言也让协议保持和语言无关，第三方前端用得上。两边只在 `test/cli.test.ts` 的端到端测试里碰头，靠它抓协议走样。插件、Pi、各家 SDK、Vite、游戏 SDK 都是 JavaScript，所以引擎用 TypeScript。

### 协议是普通的 HTTP 和 JSON，不是 MCP 或 JSON-RPC（2026-12-04）

curl、浏览器、手机都能直接用；MCP 是 `omg mcp` 这个适配器（Codex 的沙箱挡 127.0.0.1 和 Unix 套接字，所以它走 MCP）。协议只加不破，见[兼容](compatibility.zh-CN.md)。

### 命令叫 `omg`，别名 `ohmygame`；命令是「名词 + 动词」（2026-12-07）

`omg` 短好打，`ohmygame` 永远可用。同一件事放在一个名词下：`account login|logout|status|usage`、`share publish|list|rename|remove`、`device pair|list|remove`、`chat list|agents|usage`、`project list`、`provider list`，照 gh、docker。目录不许一个命令是另一个命令的开头（参数会有歧义）。`omg help` 一组只占一行，从 130 行变成约 40 行，Agent 读帮助也省。条目名（`share`、`shares`、`whoami`）不变，页面照旧用。

## 引擎核心

### 每次调用都是一个任务；不等就拿任务号（2026-12-04）

任务比请求活得久（服务商可能已经在收钱），只有取消能停。`--wait 0` 开始了就退出 0；等过了还在跑是退出 5。`omg job wait|get|cancel` 一次收几个任务号、共用一个等待，等三张图是 Agent 一条允许规则就能覆盖的一条命令。条目拿得到自己的任务号，所以 `status`、`stop`、`update` 数的是别的任务。

### `OMG_WAIT` 让对话里的调用一次等完（2026-12-05）

超过等待时间就给任务号，Agent 再问一次 `job wait`，每问一次都是一整轮请求（量过：生成一张图多问一次就多 2 万多 token）。默认 45 秒（Codex 的工具超时 60 秒）；`OMG_WAIT`（秒，最多 3600）改默认，`--wait` 优先。对话起 Agent 时按它能等多久设：Codex 的工具超时设 600 秒、`OMG_WAIT=540`，Claude Code 一条命令最多两分钟、`OMG_WAIT=110`。不改 Claude Code 的命令超时：别的命令卡住也会跟着等更久。

### 参数优先；`--json` 只管输出，`--input` 给 JSON 输入（2026-12-04）

整段 JSON 的输入对小模型贵 4–11 倍、也更不稳（微软 2026 年 7 月的实验）。默认输出短文字，`--json` 要了才给。照 gh，`--json` 是输出；`--input` 收对象、文件或 `-`。条目的参数不许和全局参数同名。

### 引擎模块加条目、管进程；整组条目能在运行时换掉（2026-12-08）

`replaceGroup` 换掉一个模块的条目，引擎重写 `catalog.json` 并发 `catalog.changed`；`GET /v1/catalog?settle=ms` 等还在加载的模块，所以第一条命令就能用。模块自己起的、要等的工作也走任务（`ModuleContext.job`，例如到点的定时消息），这样能列出、能取消、引擎不会当它空闲停掉，更新也会等它。

### 设置只认已知的键；包的默认值在 `defaults.json` 里（2026-12-04）

`omg config` 只收登记过的键，可被环境变量盖过，路径按调用者的文件夹解析。包的默认值由 `bun run package` 从 `OMG_DEFAULT_*` 写进引擎旁边的 `defaults.json`（只有 `auth.url`、`auth.key`、`cloud.url` 能有），谁都看得到一个包带了什么，`config list` 标成 `(default)`。

### 机密进系统钥匙串，不行就放只有本人能读的文件；机密不出现在输出里（2026-12-07）

macOS 用 `security`，Linux 用 `secret-tool`，会话从 stdin 传，不当参数（`ps` 看得到）；不带原生模块。每个引擎目录一项，测试目录碰不到真的。Windows 上放用户目录下的文件（默认只有本人能读），等有人要再接凭据管理器。机密不进输出、日志、`--json`。

### 网络代理：一个设置，引擎的请求和它起的程序都走（2026-12-05）

`network.proxy`（http/https 代理，可带账号密码，不做 SOCKS）。引擎往外的请求都经 `netFetch`；设置一变就写进引擎的 `HTTP(S)_PROXY`、`NO_PROXY`，之后起的 Agent、插件程序、游戏构建都继承。本机地址不走代理，密码不显示。不读系统代理：要按平台分别做，先看有没有人需要。

### 引擎的错误信息用英文，页面按 `code` 自己说（2026-12-06）

将近三百条信息，Agent 读的也是这些，翻译要一套消息目录。`omg doctor` 的检查带 `code` 和 `values`，页面按人的语言说，认不得的退回英文。写不进文件、设了代理连不上这类常见的，在 `errorBody` 一处说成人话。读没设过的设置是正常回答，不是 404。

### 账号：浏览器（PKCE 到 127.0.0.1）或邮件验证码登录，一个引擎一个会话（2026-12-04）

旧版已经把 OAuth 回到本机随机端口，允许列表认它。配对的设备用电脑的会话，没有时用邮件验证码登录（手机收不到电脑本机地址的回调）。登出只结束这个引擎的会话。登录服务的地址和公钥是设置（`auth.url`、`auth.key`），不在源码里。

### GitHub 登录是引擎自己的，用设备码和旧版的 OAuth App（2026-12-05）

发布 Skill 和插件要 GitHub。用旧版插件构建器的「OhMyGame Plugin Publisher」，设备码不要密钥，只要 `public_repo`；令牌是引擎目录的一份机密，GitHub 不认时自动退出。`omg github login|status|logout` 是条目；测试用 `test/fixtures/fake-github.ts`。

## 对话和 Agent

### 对话是引擎模块，一个对话一个 Agent 进程；引擎只转话，不跑模型（2026-12-04）

网页和手机起不了本机进程，引擎本来就在跑、发事件、配手机。驱动只翻译和转发，没有自己的模型调用和工具循环，Agent 照样经 `omg` 用引擎。记录在 `.ohmygame/chats/`，Agent 自己的上下文由它自己续上。闲 10 分钟关掉进程。

### Claude Code、Codex、Pi 用原生驱动，其他 Agent 走 ACP，都由插件清单声明（2026-12-06）

Claude Code 用 `claude -p` 的 stream-json，Codex 用 `codex app-server`，Pi 用 `pi --mode rpc`：都能在一个进程里接着说、10 ms 内停下、把审批交给我们。不用 Claude Agent SDK：它绑一个 CLI 版本、自带一份 410 MB 的 Claude Code。官方的 ACP 转接底下也是这些，换过去只少东西（订阅额度、按轮分叉、每轮费用）。Gemini CLI、Antigravity、OpenCode 和更多的走一个通用 ACP 驱动。插件清单的 `agents` 声明用哪种驱动，设置、模型菜单、引导只看清单；推荐的六个清单都预装，本机装了 CLI 就能用。

### 每个 Agent 是一个 `AgentDriver`：必有的核心加可选的能力（2026-12-04）

核心：起进程（续它自己的会话）、发一轮、停、关，报文字、步骤、确认、用量和一轮结束，列模型，说装了没有、怎么装、版本，回一个不带工具的 `answer`（起名用）。只有部分 Agent 有的是可选方法，第一个真有的驱动和用它的代码一起加，不放空壳：`/` 命令、往进行中的一轮插话（`steer`）、压缩上下文。驱动没有的能力，页面上就没有那个按钮。

### Pi 随包带，用引擎自己的目录和 OhMyGame 的 Skill（2026-12-05）

包里带 Pi 的 CLI（+14 MB 解压、+3.3 MB 压缩），装好填个 key 就能聊。Pi 的设置、`models.json`、会话在 `<home>/pi`，不碰这个人的 `~/.pi`；key 只经环境变量给。每次启动 `--skill` 带上 `skills/ohmygame`。Pi 没有审批，OhMyGame 的扩展照 Codex 会问的去问：项目里的读写和单独一条 `omg` 命令直接放行，其余的问。会话只在同一个项目文件夹里续，否则重开。

### 服务商：一家一个 key，语言模型给 Pi，媒体给随包插件；自定义的也一样（2026-12-05）

`providers.ts` 列出设置里能填的公司；key 和登录一样存，Pi 经环境变量拿，不写进它的文件；插件读服务商的 key 代替自己的机密，所以 `omg plugin config openai apiKey` 和 `omg provider key openai` 改的是同一个。key 一变，Pi 的进程重开（进程留着启动时的环境）。自定义服务商存在 `<home>/providers.json`：语言模型的写进 Pi 的 `models.json`（key 用 `$OMG_PROVIDER_KEY_<ID>`），图片的是引擎自己的一个条目，调 OpenAI 兼容的 `/images/generations`。

### 订阅走引擎上的网关，接云端的中转；Agent 拿不到中转的 key（2026-12-06）

云端的中转（`api.ohmygame.ai`）用账号令牌换出 key。引擎在本机开 `/gateway/v1/*`，认引擎自己的令牌，转发时换上中转的 key；Pi、Claude Code、Codex 都指向网关，只在用额度时给，不改人自己的配置。终端里用 `omg claude`、`omg codex` 启动（引擎端口每次不同，不能写进它们的配置）。Claude Code 所有档位的默认模型都设成选的那个：中转未必有它自己挑的子任务模型。额度用完，网关把 403 改写成一句去充值，三个 Agent 都原样说出来。

### 确认只有一种：事件流上的 `confirm`，`chat_answer` 回答，先答的算（2026-12-04）

它装 Agent 自己的权限请求，也装对话里调用的花钱、对外条目的预览（`OMG_CHAT` 由 `omg` 转成请求头）：在对话里 `--yes` 不算数，由人定。这是体验规则，不是安全边界。

### 「总是」在整个对话里有效，由引擎按问题的原样内容记（2026-12-07）

记在 `ChatMeta.allowed`：花钱条目记条目名；Agent 的提问记请求原文（Bash 的完整命令，Codex 连同目录；编辑工具的文件；其余工具的完整输入），不用卡片上那行截断过的字。给不出精确键的不提供「总是」。换 Agent、进程重开、引擎重启都还在，分出去的对话也带着；不往各家 Agent 的设置里写。公开的操作（分享、发布）不能「总是」：发出去收不回。

### 「自动」：引擎在一处答应，不切各家 Agent 的模式（2026-12-07）

每个对话一个开关（`omg chat auto on|off`，新对话按 `chat.auto`）：Agent 跑命令、改文件，和它调的花钱、要确认的条目都直接答应；公开的照样问。所有 Agent 的提问都经过对话的同一处，所以在这里答应：Codex 的沙箱照样在，新加的 Agent 也适用，关掉立刻恢复询问。

### 撤销：每轮前后各记一份文件清单，不做版本库（2026-12-05）

记项目文件（排除 .git、node_modules、dist、.vite、.ohmygame，画布除外）的 SHA-256，内容按哈希存在 `.ohmygame/checkpoints/`。撤销只动还是这轮留下样子的文件，之后又改过的先列出来让人选。逐行差异由引擎算（旧版的 `line-diff.ts`），二进制和超过 1 MB 的只说大小。旧版为此写了约 4,000 行的类 git 存储，这里约 200 行。文件历史一直留，人自己清或设成自动清（`files.historyDays`）。

### 改消息、重来、分支：让 Agent 从那一轮接着；记不到的开新会话交接（2026-12-06）

每轮记下 Agent 自己的位置（Pi 的 entry、Claude Code 的消息 uuid、Codex 的 turn id）。之后的轮次收成「之前的版本」，文件用撤销从新到旧撤回。同一个对话里能换 Agent：每个 Agent 一个会话，第一次换过去带交接，换回来接着它自己的会话，补上离开后的事。

### 对话的细节照各 Agent 自己的机制，只在变了时发（2026-12-06）

提问卡、计划模式、思考强度、额度都用 Agent 自己的（Claude Code 的 `AskUserQuestion`、`set_permission_mode`；Codex 的 `requestUserInput`、`collaborationMode`；Pi 的 `set_thinking_level`）。模式和档位记在对话上，变了才发，回到默认就交还 Agent。登录状态问 Agent 自己（`claude auth status`、`codex login status`），不读凭据文件。附件放在对话自己的文件夹，告诉 Agent 路径。Claude Code 一轮的费用是会话累计多出来的那部分，不知道之前是多少就不写。

### `/` 菜单只列在对话里真能跑的命令；「立即发送」能插话时插话（2026-12-05）

从 Agent 自己的程序问，不发模型请求：Claude Code 只给项目命令、Skill 和 `/compact`、`/context`、`/usage`；Codex 把 `/<skill>` 作为 Skill 输入；Pi 用 `get_commands`，去掉要它终端对话框的。项目的 `.agents/skills` 用 `--skill` 交给 Pi（不去信任整个项目，那会跑项目的 `.pi` 扩展）。排队的消息「立即发送」时，Agent 支持 `steer` 就插进当前这一轮，否则停下再发。

### 联网搜索给 Pi 用 Exa、Parallel 的公开 MCP；MCP 连接的值只走环境变量（2026-12-06）

不带 key 也能搜，key 放机密；Claude Code、Codex 用自己的搜索。人加的 MCP 连接存在引擎目录，值在机密里，只在这次进程经环境变量交给 Agent（Claude Code 的 `--mcp-config` 写 `${变量}`，Codex 的 `env_vars`），不改人自己的配置。

### Agent 拿到的 MCP 工具只留它用得上的（2026-12-07）

原来给 129 个工具、约 2.4 万 token，Codex 每轮都带。现在不给：只有人做的（条目写 `agents: false`）、要填机密的、模型和素材来源（带 `provides`，经 `gen_*`、`assets_*` 用）。剩约 64 个。带 `provides` 的条目也不成命令、不进帮助，`omg call` 照样能调。外面的客户端要全部用 `omg mcp --all`。`omg mcp` 在 Rust 的 CLI 里，慢的调用给任务号等 `job_wait`（每次 45 秒，低于 Codex 的 60 秒）。

### 旧版的对话照当前那条枝搬，交给新会话（2026-12-06）

`omg import` 只搬旧版显示的那条枝；思考、文件改动、别的枝、模型不搬，OpenCode 的换成 Pi。不接旧版的 Claude Code 会话和 Codex 线程（旧应用的进程和系统提示建的），照上面的交接给新会话。搬过的不再搬。搬数据的代码按[兼容](compatibility.zh-CN.md)到期删。

## 生成和模型

### 生成走带 `provides` 的条目；模型能做什么就是它条目的输入 schema（2026-12-05）

`omg gen <媒体>`、`omg models <媒体>` 是引擎自己的条目：列出所有 `provides` 条目的 `model`（写成 `<插件>/<模型>`），把一次运行交给对的条目，`--save-as`、任务和花钱的确认在一处做。一种描述模型的方式给命令行、MCP、Agent 和画布，不用旧版清单里几十个能力字段。Codex Image 是引擎自己的条目，复用对话的 Codex 驱动。

### 默认模型：项目的、这台电脑的、列表第一个（2026-12-07）

`omg models` 按固定顺序排（不额外花钱的、OhMyGame 账号、自己的 key），没设默认时第一个就是默认，人看得见；以前取决于插件加载顺序，等于没定。Codex Image 和别的一样是服务商页上一行，有开关。项目可以有自己的默认（`ohmygame.json` 的 `gen`，`omg project models`），放在项目菜单：画布节点本来各自选模型。

### 花钱的条目说它跑在什么上：免费的不问，付费的卡片只写模型（2026-12-07）

`cost` 说模型和是否对这个人免费：免费的（Codex Image、OhMyGame 每天的 3D 额度）直接跑；付费的卡片只写模型。写谁付钱是噪音：别的 Agent 应用都不写，我们也不知道各家的价。

### 生成不改提示词；透明图用本机的 `omg image cutout`（2026-12-07）

引擎替人改提示词可能拉低画质；让模型自己出透明图要按家按模型查参数，不值得。生成只管调模型；要透明图时 Agent 自己决定怎么写提示词，画在纯色底上的用 `omg image cutout` 抠（从边缘泛洪，边缘的 alpha 取自附近的纯色）。纯 JS 的编解码，不带原生模块。旧版服务商的付费抠图不再做。

### `--save-as` 把结果复制进项目（2026-12-04）

用到的扩展名照实际的来，不一样就说；项目外的目标拒绝。Agent 以前都自己手动复制文件。

## 项目和分享

### 项目归引擎管；`ohmygame.json` 是 `{}`，只在插件项目里有 `plugin`（2026-12-07）

`omg new` 复制一个能玩的小模板，带试玩的钩子。项目不记种类：界面看文件夹里有什么。旧版把类型写死在应用里、存进项目，加一种改一次应用、删一种写一次迁移。

### 新建：首页三种起点，种类只在新建时起作用（2026-12-05）

首页三张卡：网页游戏、通用游戏、素材画布，点了就建好打开，光标在对话框里。种类做三件看得见的事：起点文件、写给 Agent 的 `AGENTS.md`（`CLAUDE.md` 用 `@AGENTS.md` 引它）、先开的面板。新建对话框只收 ZIP 或文件夹；模板和示例不当入口，`omg new --template`、`--example` 留给 Agent。

### 示例游戏用旧版已发布的那份，Vite 游戏由引擎构建（2026-12-05）

目录和封面跟着引擎，固定在一个提交；游戏文件第一次用时下载，校验大小和 SHA-256，解到 `<home>/examples/<提交>/`。解压拒绝绝对路径、`..`、链接和 zip64。带构建脚本的项目，预览、`omg play`、分享都玩 `dist/`、`build/` 或 `out/`，改过就先构建（没装依赖先装，按锁文件选包管理器）；示例的构建好的游戏标成最新，建好就能玩。

### 分享就是发布到社区，没有不公开的分享（2026-12-04）

维护者定的：不公开的链接会让云变成免费托管。`omg share publish` 是 `public` 条目：不带 `--yes` 只预览（文件、大小、用哪个账号）。第一次建游戏，之后是同一个链接的新版本；每次分享都把列表放回去，网站上撤掉的游戏下一版又回来。标题和描述随分享一起发，`.ohmygame/share.json` 记着下次用。页面名是 `share rename`（也是 `public`，预览说名字能不能用）。`share list` 列账号在云上的游戏，`share remove` 删，从别的电脑也能删。

### 分享按 OhMyGame 的规则打包，zip 由引擎自己写（2026-12-04）

静态游戏传文件夹；有 `package.json` 的跑构建、传构建目录。不带：所有点开头的文件和文件夹（`.ohmygame/`、`.git`、`.env`）、node_modules、链接，根上的 `ohmygame.json`、`AGENTS.md`、`CLAUDE.md`。引擎不替人装依赖，错误里说用哪条命令。zip 约 100 行，固定时间戳，同样的文件得到同样的 zip，最大 100 MB。导出默认不带对话。

### 游戏 SDK 用 npm 上的包；分享时只改上传的那份（2026-12-05）

`omg sdk setup` 把 `@ohmygame/game-sdk` 的浏览器客户端和给 Agent 的指南复制进游戏，放一个 `{}` 的 `manifest.json`。预览时写本机的游戏服务（引擎第一次需要时起，存档、排行榜、按名字登录），分享时在上传的副本里换成云端的、登记多人部署；项目里的文件不动。`omg multiplayer setup|test` 照旧版，规则用 Node 自己读 TypeScript，不带 esbuild。

### `omg play` 用系统的 Chromium，macOS 上用 GPU 画 WebGL（2026-12-07）

顺序：`OMG_BROWSER`、已下载的 Playwright 无头壳，再找装了的 Chrome、Chromium、Edge、Brave；都没有就说装 Chrome 或 Edge。每次自己起浏览器、跑完关掉，截图留最近 10 次。macOS 上用 `--use-angle=metal`：软件渲染时一个 three.js 场景 2.6 帧对 63 帧。步骤是一个有序列表，浏览器起之前就解析好。人玩时的录屏在预览注入的桥里做（最大的画布和 Web Audio），要带 HTML 的用 `omg play --record`。

### 主设计文档用旧版的字段，只在变了时告诉 Agent 路径（2026-12-06）

主设计文档是画布 `index.json` 的 `mainDocumentId`。Agent 只在它新给这个对话、换了或改了时，在下一条消息里收到路径，不带全文；要全文的人点「引用到对话」。存成风格技能是给 Agent 的说明，色值和画风由 Agent 看图定，引擎不分析图片。

## 画布

### 画布在 `.ohmygame/canvas/`，不在项目根目录（2026-12-07）

旧版放在项目自己的 `canvas/`：分享静态游戏时画板和设计文档会一起传出去，游戏自己叫 `canvas` 的文件夹也会撞。现在和媒体、对话一样在 `.ohmygame/` 里，分享和文件列表不带，导出带；撤销单独记它，Agent 一轮里改的画布跟着这一轮撤。旧项目第一次读画布时整个搬进去（`legacy/old-canvas.ts`）。文件格式照旧版的画布（画板、文档、表格、素材登记、生成记录）。

### 网页画布用 React Flow（2026-12-04）

旧版的编辑器就用它；平移、缩放、连线、选择不值得再写一遍。

## 插件和 Skill

### 插件是命令目录的又一个前端：条目、放在各处的页面、它用到的条目（2026-12-05）

一个带 `omg-plugin.json` 的文件夹：条目（ES 模块，和引擎自己的写法一样）、可选的 Skill、页面、模板、Agent。页面放在侧栏、设置、项目、首页（`pages`）；`uses` 让页面和 `host.call` 调别的条目，花钱和对外的走和 Agent 一样的确认卡。丰富靠目录变大，不靠每个功能一个插件 API。写法见[插件](plugins.zh-CN.md)。

### 插件的代码拿不到引擎的 key、文件和环境；机密绑主机，不绑插件（2026-12-05）

插件跑在自己的 Node 子进程里，`--permission` 只给它自己的文件夹和数据文件夹，在项目里跑时加上这个项目；环境是空的。Node 拦不住联网，所以 key 才是那条线：插件写 `{{secret:名}}`，引擎只在发往这个机密列出的主机时填进去，重定向逐跳检查；不带 key 的请求能去任意 https。页面在沙箱 iframe 里。装的时候列出主机、机密、最危险的条目，要 `--yes`。

### 插件起程序要在清单里列出来，由引擎起（2026-12-05）

`programs` 写名字和去哪找（`@node` 是 OhMyGame 的 Node，`@data/<路径>` 是插件下载到自己数据目录的），`host.run` 在项目里起它：参数是数组、不经 shell、去掉 `OMG_*`、有超时能取消。`host.mcp` 让插件和 stdio 的 MCP 服务器说话，引擎管起停。程序本身不受限制，和旧版一样，靠人看过预览再装。`web` 说一种项目从哪玩、哪个条目构建（Godot）。

### 随包的是服务商和 Agent，其余放市场；索引 v3 和旧版的 v2 并排（2026-12-08）

按应用离不开它来分：设置 › 服务商和设置 › Agent 列的 13 个随包（离线能用，跟应用发版）；引擎、工具、素材来源放市场（改了不等发版），官方的叫 `ohmygame/<名>`，从 2.0.0 起。官方插件源码在这个仓库的 `plugins/`，`plugins/market.json` 列出市场的那些，`ohmygame-plugins` 从这里打包发版。索引在 `v3/`，topic、镜像、钥匙和 v2 共用，两边各收自己应用读得懂的；下载先镜像后 GitHub，大小和 sha256 对上签名才装。见[插件](plugins.zh-CN.md#随包的和市场里的)。

### 插件发布到作者自己的 GitHub 仓库，不发 npm（2026-12-05）

`omg plugin publish` 建仓库、加 topic、发 `v<版本>` 的 Release 带 `<名>-<版本>.tar.gz`，同一版本不重发。作者工具是条目（`omg plugin new|check|dev|publish`）；插件项目打开是「对话 + 插件」面板，清单不做表单，Agent 改文件。页面组件用 npm 上的 `@ohmygame/plugin-ui`。

### Skill 的说明每一步都算 token，正文用到才算（2026-12-05）

量过：Agent 每一步都带着所有 Skill 的名字和说明（短说明一个约 50 token，写满 1,000 字符的约 300）；正文只在用到时读。所以说明写一两句、300 字符内；细节放旁边的文件；只对一个游戏有用的装到项目（`.agents/skills`）。自带的 `ohmygame` 一直带着（不到 150 token）。写法见 [Skill](skills.zh-CN.md)。

## 网页

### 网页照旧版的样子：同样的令牌、组件和布局（2026-12-07）

旧版的 `ui/`、图标、字体和用到的页面样式照搬（`apps/web/src/ui/`、`ohmygame.css`），网页自己的规则放 `app.css`，文字走 `t()`。照搬，但旧版绕远和多余的地方不照搬。平的表面，不用柔和的阴影，输入框描边；动效只用在解释变化的地方。

### 网页用一次性的码换 cookie 登录；页面开着时引擎重启也接得上（2026-12-04）

`omg open` 打开 `/login#<码>`，页面换成 HttpOnly、SameSite=Strict 的 cookie（30 天），引擎只存它的 SHA-256 和端口（`<home>/web.json`），下次空着就用回那个端口。事件流断了自己回来，从看到的最后一条接着；引擎重启过或丢了事件就重新读一遍。图片走只读的 `GET /v1/files`，只给登记过的项目。

### 项目页照旧版的四个区；布局按项目记在浏览器里（2026-12-05）

左、中、右、下四个区，布局是数据，读不懂就用默认，不迁移。面板换区用 `moveBefore`，游戏不重新加载。对话面板看不见时对话浮在前面。新项目沿用最近的布局（插件项目的除外）。

### 外观和小设置记在这个浏览器里；要引擎做的才进引擎设置（2026-12-06）

外观（跟随系统、浅色、深色）、配色、语言、打开时去哪、发送键、通知、对话字体存在浏览器：手机和电脑可以各用各的，首屏要在引擎回答前画出来。侧栏的入口排序和隐藏在引擎设置 `ui.sidebar`，桌面壳和浏览器共用。只有缩放，不做字号设置。切换外观的那一帧关掉过渡。

### 素材来源由插件声明；从别处选来的文件复制进项目（2026-12-06）

插件的 `sources` 声明来源，引擎统一管缓存、每分钟次数、下载进 `.ohmygame/media/sources/<插件>/` 和 `CREDITS.md`；Agent 加素材也要人点头。媒体选择器里别的项目或电脑来的复制进 `.ohmygame/media/imported/`。视频剪辑在页面里用 mediabunny（WebCodecs）做，引擎不带 ffmpeg，剪好的是新文件。用量不另存，从对话记录里算。

### 对话框里的输入框不用 `autoFocus`（2026-12-06）

由对话框聚焦第一个，关的时候焦点才回得去。

## 桌面和手机

### 桌面壳只通过 `omg` 找引擎，只放系统给的东西（2026-12-04）

壳跑 `omg open --no-browser` 拿到登录好的地址并显示它，里面没有引擎代码，只有几百行。关窗口是隐藏；退出后引擎留着给 Agent 和手机用，闲了自己停。别的东西（游戏预览、分享链接）去默认浏览器。旧版 preload 的 98 个方法里留在壳里的只有 23 个（起引擎、窗口、菜单、托盘、选文件夹、通知、自己的更新）。

### 桌面先用 Tauri 和系统 WebView，游戏在壳的独立视图里；以后换 Tauri 3 的 CEF，不走 Electron（2026-12-06）

和维护者一起定的。WebKit 把没交互过的跨源 iframe 压到 30 帧，所以桌面上的游戏是壳放在面板上的独立 WebView（`game_view.rs`），浏览器里照旧是 iframe。和 Electron 比启动、内存差不多，Electron 多下载约 125 MB。等 Tauri 3 的 CEF 出正式版、「Chrome 里正常这里不正常」反复补不了、或者要做 Linux 时，Mac 和 Linux 换成 CEF，保留壳和游戏视图的接口。上游的问题用小补丁并报上去，不 fork。

### Windows：包也是 `.tar.gz`，路径用 `/`，没有系统标题栏，开始菜单里叫 OhMyGame（2026-12-08）

Windows 10 起自带 tar，`install.ps1` 和 `omg update` 用 System32 的那个（Git 带的会把 `C:` 当远程主机）。项目里的相对路径在哪个系统都用 `/`。窗口和旧版一样没有系统标题栏：页面顶行就是标题栏，可以拖动，右上角是页面自己画的最小化、最大化、关闭；菜单栏藏起来，快捷键照常（同事试用时要求和旧版一样）。引擎在 Windows 上启动的命令行程序一律不弹控制台窗口（`windowsHide`），只有 `detached` 启动的不藏，因为它可能是人要看的窗口。`install.ps1` 在开始菜单建 `OhMyGame` 快捷方式，接管旧版的同名快捷方式（同名同 id，系统当同一个应用）。测试在 GitHub Actions 的 Windows 机器上跑。

### 手机只在同一个网络里配对；手机上的界面不再投入（2026-12-08）

`omg device pair` 在本机私有地址上开监听，给二维码和一次性的 8 位码（5 分钟）。每台设备一个长期的 HttpOnly cookie，引擎只存 SHA-256；监听拒绝引擎令牌和别的 Host（防 DNS 重绑定）。有设备配对时引擎不因空闲停。局域网上是明文 HTTP，在信任的网络里配对。手机扫码玩游戏留着；以后的手机端是玩游戏的原生应用，另做。

## 发布和更新

### 引擎带一份 Node 和打包好的代码，不做单个可执行文件（2026-12-04）

三种做法冷启动都在 0.2 秒内、下载 29–41 MB。Node 单文件只多出 CommonJS 打包、postject 和重新签名；`bun build --compile` 最小，但让引擎跑在 Bun 上而测试都跑在 Node 上。`omg` 从自己的真实路径找引擎和 Node（`bin/omg` → `lib/omg/`），所以 `~/.local/bin` 里的链接能用，不用装 Node。

### 按用户安装，不改自己没建的东西（2026-12-04）

`install.sh` 装到 `~/.local/share/omg`、链接放 `~/.local/bin`，不用管理员；打印要加的 PATH，不改 shell 文件；不是自己的 `omg` 不碰；先校验 SHA-256 再动手。卸载留着 `~/.ohmygame`：设置和登录是人的，不是程序的。纯 POSIX sh。`install.ps1` 在 Windows 上做同样的事。

### 发布：组织仓库现有的签名密钥；包放 R2 镜像，GitHub 作后备（2026-12-07）

维护者定的。签名和公证用旧版发布用的那几个密钥，工作流把 Apple ID 存成 notarytool 的配置（`OMG_NOTARY_PROFILE`）。打 tag 时包传到 R2 的 `desktop/omg/v<版本>/`，GitHub 上是草稿；维护者发布正式版后才复制到 `latest/`，先包后 `.version`。`install.sh`、`install.ps1`、`omg update` 先读镜像，连不上再读 GitHub：国内访问 GitHub 不稳。beta.6 标成正式的 latest（GitHub 的 latest 跳过预发布）。流程见 [maintaining](maintaining.md)。

### 自己更新：和安装同一个地方，整个目录换掉；网页上照旧版的更新按钮（2026-12-08）

`omg update` 比 `lib/omg/VERSION` 新才下载，校验后解到安装目录旁边，两次改名换上，失败就原样不动。只换安装目录，游戏和 `~/.ohmygame` 不动；从源码跑的只报告。装好的引擎每天看一次，有新版发 `update.changed`。网页侧栏账户旁照旧版放一个强调色圆点：点了后台下载（`--download`，显示百分比），下好变「重启」。重启等正在跑的对话、生成和定时消息停下，换的那一刻起不接新活，然后用新的 `omg serve` 照原来的家目录、端口、空闲时间起来，网页看到新版本号自己刷新。下好的包引擎重启后还认得，没网也能装。只有本机的页面有这个按钮。不做增量包和回滚：包只有几十 MB。

### 旧版最后一版（beta.5.15）带人过来，旧版留着（2026-12-08）

旧版每次打开说 OhMyGame 换新了，一个按钮用新版自己的安装脚本装好并打开新版（同 id，macOS 上用 `open -n` 再退出自己）；Linux 上去官网。新版首页提示搬旧版的东西。准备在旧版 `main` 的 `chore/beta-5-15-move-over` 分支上，新版发了之后才发。

## 文档和测试

### Rust 编译：依赖不带调试信息，发出去的桌面壳求小，检查用快的那份；不换 cargo（2026-12-08）

开发编译只给自己的代码留行号，约 400 个依赖不带调试信息：桌面壳一份从 1.4 GB 降到 0.95 GB。发出去的桌面壳按 Tauri 的建议用 `opt-level = "s"` 和 `panic = "abort"`：11.3 MB 降到 8.8 MB。`check:desktop` 用 `check-desktop` 配置，就是 release 去掉整体优化（LTO）：改一行重编从 53 秒降到 2 秒，仍然没有 debug 断言，Windows 上和发出去的一样不弹控制台。编译产物留在各自的目录里，删 worktree 时一起删；不设共享的 `CARGO_TARGET_DIR` 或 `build.build-dir`：共享的会让多个 worktree 互相等锁，放在仓库外面的删 worktree 时不会跟着删。替换整台机器 cargo 的 fork（比如 huacnlee/cargo）效果最好，但它会自己从个人站点更新、在稳定版上开夜间功能，只作个人选择，不进项目。

### 文档只留现在管事的（2026-12-07）

换过来以后，实验期的计划、回顾、调研、实验都删了，在 [`5aaea739`](https://github.com/WhiteTowerAI/ohmygame/tree/5aaea739) 里查。还在用的脚本挪进 `scripts/`。一条规则只写在一份文档里，别处链过去；一次运行的数字写进 PR，不写进指南。

### 一个行为只在最能证明它的那层测一次；能力变了要有命令行的端到端测试（2026-12-04）

Rust 的命令行和 TS 的引擎只在 `test/cli.test.ts` 碰头。启动速度由 `bun run bench` 量，CI 跑它，没达标就失败。不稳的测试查原因，不删、不加重试。

### 没有失败的基线就不写 Skill；用 `claude plugin eval` 评（2026-12-04）

Superpowers、skill-creator 和 Anthropic 的文档都主张先测后写；Claude Code 没有自带的自我改进循环。
