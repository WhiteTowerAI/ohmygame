# 插件

一个插件是一个文件夹，根上有 `omg-plugin.json`。装上以后，它的条目和引擎自己的一样：命令行、MCP、网页、Agent 都看得见，风险和确认照引擎的规矩来。来历见 [H10](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/experiments/H10/RESULT.md)。例子：[`plugins/elevenlabs/`](../plugins/elevenlabs/)（模型商，要密钥）、[`plugins/fal/`](../plugins/fal/)（图片、视频、3D、音效，走 fal.ai 的队列）、[`plugins/openai/`](../plugins/openai/)（GPT Image）、[`plugins/gemini/`](../plugins/gemini/)（Nano Banana，走 generateContent）、[`plugins/pixel-sprites/`](../plugins/pixel-sprites/)（素材来源，下载数据到 `host.data`，带一个项目面板）、[`plugins/godot/`](../plugins/godot/)（引擎类：起 Godot、模板、网页导出）、[`plugins/aseprite/`](../plugins/aseprite/)（工具类：起 Aseprite 导出精灵表、跑 Lua 脚本）、[`plugins/tiled/`](../plugins/tiled/)（工具类加模板：Tiled 地图和读它的 Phaser 游戏）、[`plugins/blender/`](../plugins/blender/)（工具类加模板：`.blend` 导出 glTF，three.js 游戏）。

## omg-plugin.json

```json
{
  "name": "elevenlabs",
  "version": "0.1.1",
  "description": "ElevenLabs speech, sound effects, music and transcription",
  "secrets": {
    "apiKey": { "about": "ElevenLabs API key, from elevenlabs.io/app/settings/api-keys", "hosts": ["api.elevenlabs.io"] }
  },
  "entries": "./entries.mjs"
}
```

- `name`：小写字母和数字，词之间用 `-`。它是命令的第一个词（`omg elevenlabs speak`），不能和引擎的命令重名。
- `minAppVersion`：它要的最低 OhMyGame 版本，比如 `"0.1.0"`。用了某个版本才有的能力（`host` 的新参数、页面的新请求、清单的新字段）就写上那个版本。更旧的 OhMyGame 不装它，说先更新（`omg update`），插件页「发现」也不列这个版本（列它能装的最新一个）；装好以后 OhMyGame 退回了旧版本，它的条目停用，插件页说明原因。从源码跑的引擎比哪个发行版都新，都能装。不写就是哪个版本都能装。
- `displayName`：给人看的名字，比如 `ElevenLabs`，插件页用它；没有就用 `name`。
- 给人看的字（`displayName`、`description`、`secrets` 和 `programs` 的 `about`、页面的 `title`、`try`、素材来源和模板的 `title`、`description`）是一句英文，或语言 → 文字：`{"en": "Pixel Sprites", "zh-CN": "像素精灵"}`，必须有 `en`。界面按当前语言显示，没有的语言显示英文；命令行和 Agent 看到英文，`--json` 带全部语言。
- `icon`：插件的图标，插件文件夹里的一个 `.svg`、`.png` 或 `.webp`（不超过 64 KB），插件页、面板的标签和「+」菜单都用；没有就用名字的第一个字。单色的标志放在白底上，深色浅色都看得见。
- `secrets`：要用的密钥，名字 → `{ "about": "是什么、去哪拿", "hosts": [...] }`。`hosts` 是这个密钥能发往的主机（`*.example.com` 表示所有子域名），引擎只在发往它们的请求里填进去；下载结果这类不带密钥的请求不用列。人用 `omg plugin config elevenlabs apiKey <值>` 填。服务商列表里的公司（`omg provider list`）的 key 只存一份：内置插件里对应那家的密钥（OpenAI 插件的 `apiKey`）就是服务商的 key，`omg provider key openai` 和 `omg plugin config openai apiKey` 改的是同一个，Pi 也用它。
- `entries`：条目模块。没有它的插件只装文件，不跑代码。
- `uses`：插件代码（`host.call`）和页面要调的别的条目，写完整名字：`["canvas_gen", "project_files"]`，引擎的、别的插件的都行，最多 50 个。装的时候预览和插件页列出它们的命令。本插件自己的条目不用写。规则见下面 `host.call`。
- `pages`：插件的页面，每个是一个自带样式和脚本的 HTML 文件，最多 8 个：`[{ "id": "board", "place": "sidebar", "file": "ui/board.html", "title": "Board" }]`。`place` 说放在哪：`sidebar`（侧边栏多一项，点开是一整页）、`settings`（设置里「插件」下一个分区）、`project`（项目页「+」菜单里的一个面板，`area` 定它开在哪个区：`left`、`center`、`right`、`bottom`，默认中间）、`home`（首页一张卡片）。`title` 不写就用插件的名字。装上就出现，卸了就没。见下面「页面」。只要密钥的插件不用写设置页：密钥在插件页的「设置」里填；有条目 `provides` 图片、视频、音频或 3D 的插件装上后还是设置 › 服务商里的一行。旧的 `ui` 不再认，装的时候会报错并给出改成 `pages` 的写法。
- `templates`：一个文件夹，里面每个子文件夹是一个 `omg new` 的模板，见下面「模板」。
- `skills`：一个文件夹，里面每个带 `SKILL.md` 的子文件夹是一个 [Skill](skills.zh-CN.md)。插件装着时每个对话的 Agent 都拿到，卸了就没了；「添加插件」的预览和 `omg plugin list` 列出来。
- `programs`：`host.run` 能起的这台电脑上的程序，名字 → `{ "about": "是什么、去哪装", "find": [...] }`。`find` 里不带 `/` 的在 PATH 里找，带的是路径（`~/` 是家目录，Windows 上写 `C:/Program Files/...`、在 Windows 上找时补上 PATHEXT 的扩展名；路径的某一段可以有 `*`，比如 `/Applications/Unity/Hub/Editor/*/Unity.app/Contents/MacOS/Unity`，同一段里新的版本排前面），默认用第一个找到的。见下面「起程序」。
- `web`：这个插件替哪种游戏做网页版：`{ "when": "project.godot", "build": "export", "folder": ".ohmygame/build/web" }`。项目里有 `when` 这个文件时（相对项目根，可以在子文件夹里，比如 Unity 的 `ProjectSettings/ProjectVersion.txt`），预览、`omg play`、`omg share publish` 用 `folder` 里的东西，项目在上次构建后改过就先跑条目 `build`。
- `on`：插件要听的事，事件 → 本插件的一个条目：`{ "job.finished": "tidy" }`。见下面「听事件」。
- `mcp`：插件带给 Agent 的 MCP 服务器（stdio），最多 4 个，名字不能是 OhMyGame 自己的 `ohmygame`：`[{ "name": "blender-tools", "program": "node", "args": ["./mcp.mjs"] }]`。`program` 是 `programs` 里的一个（用 JavaScript 写的写 `"find": ["@node"]`），`args` 里以 `./` 开头的是插件文件夹里的文件。插件装着时每个对话的 Agent 都拿到它，和设置里加的 MCP 服务器一样（同名的以设置里的为准）；程序找不到就不给。见下面「用这个人的 AI」。
- `sources`：素材来源（照旧版 `assetSources`），插件替人去搜别人做的素材的网站，最多 4 个。见下面「素材来源」。
- `categories`：插件是做什么的，插件页按它分组：`engine`（引擎与平台）、`gateway`（一个密钥用多家模型）、`art`、`3d`、`audio`、`video`、`design`、`story`、`templates`（创作工具）、`testing`、`publishing`、`online`（测试与发布）、`workflow`、`integration`（工作流与集成）、`theme`、`learning`、`agent`（带 Agent 的），和旧版插件用的词一样；不认识的词忽略。没写的插件，有密钥的算 AI 模型，别的算「其他」。
- `try`：试一试（照旧版插件的示例，M34 任务 5），最多 3 句人会对 Agent 说的话，每句最长 200 字。插件页详情里列出来，点了选一个项目，打开它的新对话，输入框里放好这句（不直接发）。没写就没有「试一试」。
- `agents`：插件带来的 Agent（M38），最多 5 个，每个 `{ "id", "title", "driver", "command", "args", "install": { "command", "url", "signIn" } }`。`driver` 现在插件只用 `acp`：`command` 是说 ACP 的程序的名字（在 PATH 里找，不带路径，`OMG_<ID>` 能指到别处），`args` 是让它走 ACP 的参数（比如 `["--acp"]`）；`install` 是官方的安装命令、说明安装的 https 页面、装好后怎么登录。对话、`omg chat agents`、设置 › Agent 里和自带的 Agent 一样列出来，没装时给 `install`。`claude`、`codex`、`pi` 是引擎自己的，插件写同样的 id 不算。随包的 `antigravity-cli`、`opencode` 就是这样的插件，不用装插件，装了程序就能用。分类写 `agent`。
- 别的字段不认识就忽略，新插件在旧引擎上也能装。

## 条目模块

默认导出一个数组，每项一个条目：

```js
export default [
  {
    name: "speak",                 // snake_case；完整名字是 elevenlabs_speak
    command: ["speak"],            // 可省，默认按 _ 拆开
    summary: "Read text aloud …",  // 一句话
    risk: "paid",                  // read、write、paid、public（拿给别人看的：发布、构建上架，先问人）
    scope: "project",              // 要在项目里跑时写；默认 global
    provides: "audio",             // 可选：image、video、audio、3d、assets
    positional: ["text"],
    input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    examples: [{ input: { text: "Hello" }, about: "A short line" }], // 可选：omg plugin check 用
    async run(input, host) { return { text: "…", files: [] }; }, // 或者直接返回字符串
  },
];
```

`input` 是 JSON Schema，引擎在调用前校验、补默认值。`agents: false` 的条目只给页面用（比如存页面自己的文件），不进 Agent 的 MCP 工具，也不在面板对话里列给 Agent。`examples`（最多 10 个）是给 `omg plugin check` 的：每个的 `input` 先对 schema 校验，`risk: "read"` 的再真跑一遍。模型能做什么（比例、时长、上限）写进这里的 `enum`、`minimum`、`maximum`，不用另外的字段。

`tool: { media: ["image"], title: { en: "Upscale", "zh-CN": "放大" } }` 让条目成为一种文件的工具（`media` 可以是 `image`、`video`、`audio`、`3d`）：画布上这种节点的右键菜单和图片查看器的底栏列出它，点了就用这个文件跑，`files` 里的结果放在节点旁边。它收字符串 `file`（项目里的路径），别的输入都要能不填；引擎自带的「去除背景」（`image_cutout`）也是这样。用到它的插件写 `minAppVersion`。

### host

- `host.fetch(url, init)`：和 `fetch` 一样，返回 `Response`。能去任何 https 地址（本机地址可以 http），走引擎的代理设置。请求头或地址里写 `{{secret:apiKey}}`，引擎在发出去时换成真密钥，只有地址的主机在这个密钥的 `hosts` 里才发；重定向到别的主机时照样跟过去，但不带密钥。插件自己拿不到密钥。body 可以是文字、字节或 `FormData`。
- `host.save(file, bytes)`：存进项目的 `.ohmygame/media/plugins/<插件>/<file>`，返回完整路径，并自动列进结果的 `files`。生成的媒体放这里。
- `host.write(file, bytes)`：写到项目里的 `file`（相对路径，出不了项目），同样列进 `files`。给游戏直接用的文件（`assets/sword.png`）用它。
- `host.data`：插件自己的文件夹（`~/.ohmygame/plugin-data/<插件>/`），用 `node:fs` 直接读写，放下载的数据和缓存；卸载时一起删。
- `host.read(file)`：读项目里的文件（相对路径，出不了项目）。
- `host.list(folder)`：项目里一个文件夹有什么（`"."` 是项目本身），文件夹名后面带 `/`；同样出不了项目。
- `host.progress(message, fraction?)`：任务进度，各个界面实时看到。
- `host.signal`：任务取消时中止。
- `host.project`：项目的路径，不在项目里时没有。它下面能直接用 `node:fs`（和要文件路径的库）读写，见下面「运行」；这样写的文件不自动列进结果的 `files`，要列就在返回值里写上，或用 `host.write`。
- `host.run(program, args, { timeoutMs?, background?, env?, progress? })`：起 `programs` 里的一个程序，返回 `{ exitCode, output, stdout, stderr }`（各取最后 4 万字；`output` 是两路按到达顺序合在一起）；输出的最后一行自动当进度，`progress: false` 不当（程序会打出令牌时用）。在项目文件夹里跑（`cwd` 给项目里的一个文件夹就在那里跑，给只认当前文件夹的工具用；不在项目里时在临时文件夹），环境是这个人的，去掉引擎自己的 `OMG_*`。默认 2 分钟超时，最多 30 分钟；任务取消时停掉。`background: true` 只起不等（编辑器），返回 `{ started, pid }`。`at` 见下一条。
- `host.which(program, { all? })`：程序在哪，没有是 `null`；`all: true` 给出找到的每一个（按 `find` 的顺序，`*` 那段新的在前），插件按项目要的版本挑。
- `host.call(entry, input)`：调 `uses` 里的条目或本插件自己的，返回 `{ text, data?, files? }`，它的 `files` 也算进这次结果。只读的直接跑；写的只能是 `scope: "project"` 的，在这次调用的项目里跑，改项目以外东西的（装插件、改设置）拒绝。比插件自己的条目说的更多的（`read` 或 `write` 的条目去调花钱的，任何公开发布的，要先确认的比如装东西）要人点头：调用来自对话时，在那个对话里弹确认卡（和 Agent 自己调时一样）；不在对话里就拒绝，说让人自己跑。`risk: "paid"` 的条目调花钱的不再问，人已经同意过它花钱。让这个人的 Agent 回答或干活的条目（`ai_answer`、`chat_send`、`chat_edit`、`chat_later`）要人先允许插件用 AI，见下面「用这个人的 AI」。没在 `uses` 里的拒绝。
- `host.run` 的 `at`：用 `host.which(…, { all: true })` 找到的某一个起，比如项目要的那个编辑器版本；不是找到的地方会报错。
- `host.mcp({ program, args?, env?, timeoutMs? }, method, params?)`：和 `programs` 里一个说 MCP（stdio）的程序对话，`method` 是 `tools/list` 或 `tools/call`，返回 MCP 的原样结果。引擎在项目文件夹里起它、初始化（问根目录时答项目文件夹），同一个项目、同一条命令行的接着用，闲 10 分钟、插件卸载或引擎停时关掉。一次调用默认最多 10 分钟，`timeoutMs` 最多一小时；任务取消时发 `notifications/cancelled`。它的 stderr 不出引擎。

## 听事件

清单的 `on` 让插件在项目里发生某件事之后跑自己的一个条目，比如生成完图片就整理一下。插件只是听：OhMyGame 不等它，也不能拦下或改掉发生的事。现在有两件：

- `job.finished`：一个会改东西的条目跑完了（只读的不算，它们太多，也没留下什么）。`data` 是 `{ entry, status, subject?, files }`：条目的完整名字，`succeeded`、`failed` 或 `cancelled`，它的第一个参数，它做出的文件（相对项目）。插件自己听事件的条目跑完不再触发谁，免得两个插件互相叫醒。
- `chat.finished`：一个对话里 Agent 这一轮做完了，`data` 是 `{ chat }`。

条目的输入是 `{ event, data }`，必须 `scope: "project"`，在事情发生的项目里跑，作为一个任务列出来；只能是 `read` 或 `write`（没人在旁边说好，花钱和发布的不行）。同一个插件、同一个项目、同一件事一次只跑一个，跑的时候又来的，跑完再跑一次；只有 `chat.finished` 例外，它跑的时候结束的对话轮（可能是它自己用 `chat_send` 发的）不再叫醒它，免得一直叫醒自己。以后要加的事件写进 `PLUGIN_EVENTS`，旧引擎不认识的忽略。

## 用这个人的 AI

插件用的是这个人自己的 Agent（新对话用的那个），花他的订阅或额度，不另配 key：

- `ai_answer`：一问一答，`host.call("ai_answer", { prompt })` 回 `{ text }`。在引擎的一个空文件夹里问，不进项目、什么都不改也不留（Claude Code 不带工具，Codex 只读），适合起名字、写一段文字、出几个点子、返回一小段 JSON。最长等 3 分钟。命令行是 `omg ai answer "<问题>"`。
- 面板自己的对话：页面调 `chat_start`、`chats` 时，OhMyGame 替它加上 `panel: "<插件>/<页面>"`。这样的对话不进项目的对话列表，也不给项目起名；页面用 `chats` 列自己的，用 `chat_send`（`{ chat, text }`，等这一轮做完，回 Agent 的回复）和 `chat_show` 收发。Agent 在这里和普通对话一样能改项目、用工具、问人；每条消息都告诉它是在哪个页面旁边、`omg panels` 能读到页面显示什么，以及这个插件的命令（`agents: false` 的不算）。

这几个条目（描述里带 `ai: true`）插件第一次用时问一次人：「允许 Pixel FX 使用你的 AI？」。在页面上弹确认框，点「允许」就记住；条目里 `host.call` 的，在对话里弹确认卡，不在对话里就拒绝，说去插件页打开。插件页的「设置」里有「使用你的 AI」开关，`omg plugin ai <插件> [--allow | --no-allow]` 一样。卸载插件就忘掉。

插件的 `mcp` 让 Agent 直接用插件带的工具（Blender、Unreal 的 MCP），不用插件自己转一道。

## 页面

每个页面的 HTML 放在一个没有源的沙箱 iframe 里（`sandbox="allow-scripts allow-forms"`，表单能用）：不能直接请求引擎，也拿不到页面和 cookie。它只能用 `postMessage` 调**本插件自己的条目和 `uses` 里的**，规则和 `host.call` 一样，只是花钱、公开发布、要先确认的，在页面上弹确认框问人。项目面板里的调用在当前项目里跑；侧边栏、设置和首页上没有项目，只能用 `scope: "global"` 的条目：

```js
let asked = 0;
const waiting = new Map();
addEventListener("message", (event) => {
  // { omg: "result", id, result } 或 { omg: "error", id, message }；别的消息（以后会加）不是回答，跳过
  const reply = event.data;
  const done = waiting.get(reply?.id);
  if (!done) return;
  waiting.delete(reply.id);
  reply.omg === "result" ? done.resolve(reply.result) : done.reject(new Error(reply.message));
});
/** 调本插件的条目，用完整名字（插件名的 - 换成 _，再加 _条目名），结果是 { text, data?, files? }。 */
const call = (entry, input = {}) =>
  new Promise((resolve, reject) => {
    const id = ++asked;
    waiting.set(id, { resolve, reject });
    parent.postMessage({ omg: "call", id, entry, input }, "*");
  });
// call("palette_make", { color: "#336699" })
```

要看进度的调用加上 `progress: true`（`{ omg: "call", id, entry, input, progress: true }`），跑的时候还会收到 `{ omg: "progress", id, progress: { message, fraction } }`（条目的 `host.progress`），最后照样是 `result` 或 `error`；不加的只收到结果。

项目里的页面（`place: "project"`）读项目的文件：`parent.postMessage({ omg: "file", id, path: "assets/hero.png" }, "*")`，回 `{ omg: "result", id, result: { type, bytes } }`（`bytes` 是 `ArrayBuffer`，`type` 是 MIME 类型），给 `<img>` 用就 `URL.createObjectURL(new Blob([bytes], { type }))`。只读，路径相对项目、出不了项目，读不到对话，最大 20 MB；能读的和它的条目在 `host.project` 下能读的一样，所以不另外声明。别处的页面没有项目，回错误。

页面自己的文件（脚本、样式、图片、wasm）按相对地址加载：`<head>` 开头放了一个指向页面所在文件夹的 `<base>`，`ui/board.html` 里的 `<script type="module" src="lib.js">` 拿到的是插件的 `ui/lib.js`。以 `.` 开头的文件和文件夹不给。这个地址每次引擎启动都换，别存下来。

下面三个请求不调条目：

- 存几个值：`{ omg: "store", id, key, value }` 存一个（任意 JSON），`{ omg: "store", id, key }` 读，回 `{ value }`（没有是 `null`），加 `remove: true` 删，不写 `key` 回全部 `{ values }`。存在插件自己的文件夹（`host.data`）的 `store.json` 里，条目也能读，最多 1 MB；大文件用 `host.save`。命令行是 `omg plugin store <插件> [键] [--value]`。
- 说它现在显示什么：`{ omg: "state", summary, state }`，`summary` 一句话（最长 500 字），`state` 是任意 JSON（最多 64 KB），不回答，变了再发一次。Agent 用 `omg panels` 读这个项目里开着的页面说的（还有项目外的页面），所以人说「面板里选中的那一帧」时 Agent 不用截图就知道是哪一帧。页面关了就撤掉；只在引擎运行期间记着。
- 听事件：`{ omg: "subscribe", events: ["job.finished"] }`，之后每件收到 `{ omg: "event", type, data }`，内容和下面「听事件」里条目拿到的一样。项目面板只收这个项目里的，别处的页面收所有项目的，`data` 多一个 `project`。再发一次换成新的一组，发空数组就不听了。

带 `id` 的别的请求（以后的 OhMyGame 才认的）回 `{ omg: "error", id, message }`，页面不会一直等；要用新请求的插件写 `minAppVersion`。

界面的语言写在 `<html lang>` 上（`en` 或 `zh-CN`），页面自己的文字按它选；换语言时页面重新加载。页面的颜色、字体、圆角作为 CSS 变量放进 `<head>` 开头，亮暗切换时页面重新加载，所以用变量就跟着页面变：`--color-surface`（底）、`--color-surface-raised`、`--color-fill`、`--color-hover`、`--color-selected`、`--color-border`、`--color-border-strong`、`--color-text`、`--color-text-secondary`、`--color-text-tertiary`、`--color-ink` 和 `--color-on-ink`（主按钮）、`--color-accent`、`--color-focus`、`--color-success`、`--color-danger`、`--font-sans`、`--font-mono`、`--text-xs`、`--text-sm`、`--text-md`、`--radius-sm`、`--radius-md`、`--radius-lg`。

### OhMyGame 的组件

不想自己写样式，就用 OhMyGame 的页面组件（源码在 [`sdk/plugin-ui`](../sdk/plugin-ui/)，应用打包的就是这份；npm 上的 [`@ohmygame/plugin-ui`](https://www.npmjs.com/package/@ohmygame/plugin-ui) 从 0.1.0 起给编辑器用：组件的类型和上面消息的类型，2.x 是旧版应用的）：在 `<head>` 里写上和 OhMyGame 一样的两行，网页把这两个地址换成内联的样式和组件（只有写了的页面才加载，组件约 100 KB）。样式跟着上面的颜色变量和深浅色；它放在一个 CSS layer 里，页面自己写的样式盖过它。

```html
<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
    <script type="module" src="/_ohmygame/ui/1/index.js"></script>
  </head>
  <body>
    <omg-page>
      <omg-section heading="Palette" description="Colours for new sprites.">
        <omg-input label="Name" value="Dusk"></omg-input>
        <omg-switch label="Use in every project" checked></omg-switch>
        <omg-command-button variant="primary" command="palette_make">Make it</omg-command-button>
      </omg-section>
      <omg-section heading="Saved"><omg-empty heading="No palettes yet" description="Palettes you make show here."></omg-empty></omg-section>
    </omg-page>
  </body>
</html>
```

- 组件的名字、属性和例子见包里的 `ui/1/custom-elements.json`（编辑器能用它补全）和 `ui/1/index.d.ts`：布局（`omg-page`、`omg-section`、`omg-stack`、`omg-grid`、`omg-card`、`omg-list`）、表单（`omg-input`、`omg-textarea`、`omg-select`、`omg-switch`、`omg-checkbox`、`omg-slider`……）、按钮、状态、空状态、表格、标签页、弹出层。
- `<omg-command-button command="<条目>">` 点了就跑那个条目（本插件的或 `uses` 里的，规则同上），旁边显示它的进度，结果在 `omg-command-result` 事件的 `detail.result` 里。
- `<omg-image file="<路径>">` 显示项目里的图片（读法同上，只在项目里的页面）。
- 旧版的桥（`connect()`、`host.request`）现在没有：组件只用上面这几种请求。

试页面：`omg plugin ui <插件> --page <id>` 打印它的 HTML（不写 `--page` 是第一个）；`omg plugin shot <插件>` 在无头浏览器里用 OhMyGame 的组件和颜色把它画出来，存深浅两张 PNG（在项目里跑存进项目的 `.ohmygame/shots/`，页面的调用也在这个项目里跑；否则在引擎目录的 `shots/`），并列出页面上的脚本错误和失败的调用，`--width`（默认 480）、`--height`、`--appearance`、`--language`、`--out`，Agent 写完页面能自己看；`omg open` 打开网页去看它放的地方。条目先用命令行试。

## 做插件

- `omg plugin new <文件夹> [--name] [--page] [--skill]`：搭一个最小的插件。文件夹要不存在或是空的，名字默认是文件夹名。有 `omg-plugin.json`、`entries.mjs`（一个只读的条目，带一个例子）、`README.md`、`.gitignore`；`--page` 加一个用 OhMyGame 组件的项目面板，`--skill` 加一个 Skill。
- `omg plugin check <文件夹>`：照安装时的规矩查：清单、它写到的文件（条目模块、页面、图标、模板、Skill）、模块导出的条目（名字、命令不重）、`uses` 里的条目这个引擎有没有、`web.build` 是不是它的条目、大小（隐藏文件和 `node_modules` 不算，最多 50 MB）。再跑例子：对不上 schema 的、跑出错的算问题；写的、花钱的不跑；`scope: "project"` 的在当前项目里跑，不在项目里就不跑。有问题时列出全部、退出码非 0。什么都不装。
- `omg plugin dev <文件夹>`：把文件夹链接进已装的插件（不复制），存一下文件（隐藏文件和 `node_modules` 除外）过一会儿就重新加载：条目、页面、Skill 都跟着文件夹，版本号也跟着清单。开着的页面收到 `plugin.changed` 事件后重新读。和 `add` 一样先显示密钥和主机，带 `--yes` 才链接；同名的已装插件被替换。引擎重启后照样盯着。`omg plugin remove <名字>` 只拆链接，文件夹留着；`omg plugin update` 对它只说「改文件就行」。
- `omg plugin publish <文件夹> [--repository]`：先照 `check` 查（有问题就停），再用 `omg github login` 登的账号发到公开仓库 `<login>/<名字>`（`--repository` 换个仓库名）：文件（隐藏文件和 `node_modules` 不算）提交到默认分支，上次发过、这次没有的文件删掉（隐藏文件和 LICENSE 留着），加 topic `ohmygame-plugin`，发 Release `v<版本>`，附上打好的 `<名字>-<版本>.tar.gz`（顶上一个 `<名字>/` 文件夹）。同一个版本只发一次，要再发就改 `version`；上次停在 Release 建好、包没传上的，再跑一次补上。同名仓库不是这个插件（顶上没有名字相同的 `omg-plugin.json`）就不动。发完 `omg plugin add <login>/<仓库>` 就能装；插件索引（v3）跑起来后以 `<login>/<名字>` 列出。

### 插件项目

`omg new <文件夹> --kind plugin`（或首页的「插件」）建一个专门做插件的项目：`ohmygame.json` 写 `"type": "plugin"`、`"plugin": "plugin"`，插件照 `omg plugin new --page` 搭在 `plugin/` 里，名字是项目文件夹名。项目的 AGENTS.md 和 CLAUDE.md 说插件在哪、怎么查和试；`.agents/skills/ohmygame-plugin/SKILL.md` 是写插件的 Skill（清单、条目、`host`、页面，附上 `new` 写的文件做例子）。`omg project plugin` 说这个项目的插件在哪、装上没有。

在网页里打开是左边对话、右边「插件」面板：头上是名字、版本、说明和「检查」「使用」（`plugin dev`）「发布」（没登 GitHub 先登）；检查的结果在下面。用上以后列出命令，每个能填表试跑（表从 `input` 的 schema 来：文字、数字、开关、选项，别的写 JSON），还有它的页面；旁边是它要的权限、密钥和来源。清单不做表单，让 Agent 改。插件项目没有「游戏」「分享」，也不跟别的项目的面板布局。

## 模板

`templates` 指向的文件夹里，每个名字是小写字母、数字和 `-` 的子文件夹，带一个 `template.json`，就是一个模板，和引擎自带的（`canvas`、`phaser`、`three`）一样：

```json
{ "title": "Godot 2D", "description": "A Godot 4 project with a player scene" }
```

- 名字是 `<插件>/<文件夹>`：`omg new my-game --template godot/2d`。`omg templates` 和网页的新建对话框列出所有模板，插件的在引擎的后面；插件页和「添加插件」的预览也列出来。
- 复制时去掉 `template.json` 和所有链接（链接可能指向这台电脑上的任何地方）。有 `index.html` 时，里面的 `<title>New game</title>` 换成项目名。
- 模板不跑代码。要库就放在模板里（引擎自带的模板用 `vendor` 从引擎的依赖复制；插件的模板直接带文件，或者也写 `vendor`：装好的引擎没有依赖文件夹，就用自带模板里同一个文件）。

## Skill

插件的条目说清每条命令做什么；怎么做好一件事（先改源文件再导出、导出后在游戏里看什么）写成 Skill 跟插件一起来。Aseprite、Tiled、Blender 各带一个（`aseprite-assets`、`tiled-maps`、`blender-assets`），从旧版插件的 Skill 改成用这些命令。同名时项目自己的和给所有项目的盖住插件的；项目可以在 `ohmygame.json` 里关掉插件的 Skill。旧版只有 Skill 的插件，搬进了 Skills 市场的那些现在从市场装（`omg skill add <发布者>/<名字>`），不做成插件；Godot、Unity、Unreal 插件的 Skill 先不搬（Godot 的模板带 `AGENTS.md` 教这些命令），用的时候缺什么再补。

## 运行

每个插件的代码在单独的 Node 进程里跑，启动时列条目，闲 60 秒就停，下次调用再起。Node 的权限模型只让它读自己的文件夹、读写 `host.data`，在项目里跑的条目还能读写这个项目的文件夹（`host.project`，用 `node:fs` 或要文件路径的库直接读写）：不能碰别的文件、不能起子进程；拿不到引擎的环境变量。权限在进程起来时定，所以一个插件在项目外有一个进程，在每个用到它的项目里各有一个，闲 60 秒各自停。Node 的限制：项目里本来就有的、指向项目外的链接，它会跟过去；插件自己建不了链接。它挡不住网络（插件本来就能联网，安装预览只说「会联网」），所以保证的是密钥：插件手里没有密钥，引擎只在发往这个密钥的 `hosts` 的请求里放进去。崩了不影响引擎，正在跑的调用失败。

## 装、卸、配置

- `omg plugin add <名字 | 文件夹 | owner/repo[@tag]>`：名字指随 OhMyGame 带的插件（仓库的 `plugins/`，安装包里的 `lib/omg/engine/plugins/`），不是随包的就当索引里的 `ohmygame/<名字>`；同名文件夹要写成 `./名字`。不带 `--yes` 只显示要哪些密钥、各自发往哪些主机；带上才装（在对话里由人在卡片上点）。GitHub 来源取 release 里第一个 `.tar.gz`，没有就取源码包。装进 `~/.ohmygame/plugins/<name>/`，`plugins.json` 记来源、版本和文件的 sha256。同名再装就是替换。
- `omg plugin list`：版本、条目数、哪些密钥没填、加载时的问题。`--all` 再列出没装的自带插件，各自要哪些密钥和程序（程序这台电脑有没有）；网页「添加插件」把它们列在填来源的框上面，点一个先看预览再装。
- `omg plugin program <插件> [程序] [路径]`：不带程序列出它的每个程序在哪（找不到的说没找到）；带路径说这个程序就在这里（绝对路径，`~` 是家目录），先于插件自己写的地方去找；不带路径就忘掉，回到按插件写的找。和设置 › Agent 里指定 Agent 程序是同一份记录（引擎目录的 `programs.json`）。插件页的「设置」里每个程序一行。卸载插件就忘掉。
- `omg plugin ai <插件> [--allow | --no-allow]`：插件能不能用这个人的 AI，见「用这个人的 AI」。
- `omg plugin config <插件> [密钥] [值]`：列出、查看、设置（空值清掉）。密钥和登录存在一处（系统钥匙串，用不了就是只有本人可读的文件），任何输出里都没有。
- 网页侧栏的「插件」（`/plugins`）做同样的事：列出装了的（版本、来源、命令、面板、密钥和它发往的主机、问题），「添加插件」先显示预览再装，卸载，填密钥（不进 shell 历史，填完页面不再显示）。从配对的手机打开时只能看：密钥不该在局域网里传。
- `omg plugin update [插件]`：不带名字时，把随 OhMyGame 带、这一版里有更新版本的插件都更新（`omg update` 之后）；带名字时，GitHub 来的也取它最新的 release。文件夹来的不认，重新 `add` 那个文件夹。不带 `--yes` 只列出要变的（版本、新的密钥、密钥新发往的主机、新起的程序）；没有可更新的就直接说，不用 `--yes`。密钥和设置都留着。`omg plugin list` 和插件页在有自带的新版本时提示。
- `omg plugin remove <插件>`：删文件夹和它的密钥。

### 插件索引

一份签过名的索引（index v3，`WhiteTowerAI/ohmygame-plugins` 每半小时生成），列出 GitHub 上带 `ohmygame-plugin` topic 的公开仓库里通过检查的 Release，包镜像在索引旁边。

- 设置 `plugins.url`（环境变量 `OMG_PLUGINS_URL`）是索引的指针文件，默认是 `https://plugins.ohmygame.ai/plugins/v3/index.json`，写 `off` 关掉（测试里关着，用 `test/fakes.ts` 的假索引）。
- 指针 `{latest, sha256}` 指向按摘要命名的索引（`schemaVersion: 3`），`versions` 里每个版本带签名记录 `{id, version, url, size, sha256, key, signature}`，签的是 `ohmygame-plugin-release:1\n<id>\n<version>\n<sha256>`，钥匙是插件市场的 `ohmygame-market-1`。验不过的版本不列；每个 id 只列这个 OhMyGame 能装的（看 `minAppVersion`）最新的签过名的版本。id 是 `<仓库主人小写>/<名字>`，`ohmygame/…` 只能来自 WhiteTowerAI 的仓库。
- 索引任务不跑插件的代码，只做 `check.ts` 里的检查（清单、清单里写的文件、大小）；装的时候和 `omg plugin check` 再查一遍要这个引擎才知道的（名字、`uses`、条目）。
- `omg plugin market [--refresh]`：列出索引里的插件（版本、说明、要的密钥和主机、调用的条目、装没装）。读过的索引存在 `~/.ohmygame/plugins-index.json`，半小时内不重读（换了 OhMyGame 版本就重读）；读不到就用存的，并说明。图标在读索引时一起取来存进去（只取索引同一主机上的，不超过 64 KB），页面不用再连别的主机。
- `omg plugin add <owner/name>`：索引里有这个 id 就从索引装（没有才当 GitHub 仓库，`owner/repo@tag` 总是 GitHub）。下载顺序看 `plugins.download`：`auto`（默认，中国大陆的时区先镜像，别处先 GitHub）、`mirror`、`github`；一处失败换另一处，核对大小和 sha256 都对才装，清单的 `name` 要和 id 的名字一样。`plugins.json` 记来源 `market:<id>`；`omg plugin update` 从索引取新版本。
- 索引来的和别处来的同名插件不互相替换（设置和密钥属于一个来源）：先 `omg plugin remove <name>`。
- 插件页「发现」把索引里没装的插件和自带的一起按组列出；点开看它的仓库、要的密钥和主机、调用的条目，再装。

### 随包的和市场里的

每个插件只放一处（2026-12-07 定的）：

- **随包**（这个仓库的 `plugins/`）：设置 › 服务商列的模型商（openai、gemini、openrouter、fal、volcengine、minimax、elevenlabs、fish-audio、meshy、tripo、hyper3d）和设置 › Agent 推荐的 Agent（antigravity-cli、opencode、codebuddy-code、command-code）。它们算装好的（`omg plugin list --all` 列成 `builtIn`），插件页「已安装」里有、不能移除；填了密钥、装了程序就能用，离线也行，跟着应用发版。
- **市场**（id `ohmygame/<名字>`）：引擎和工具（godot、unity、unreal、cocos-creator、blender、aseprite、tiled、taptap-maker）、小游戏平台（wechat-minigame、douyin-minigame、bilibili-minigame、xiaohongshu）、素材来源（pixel-sprites、sketchfab），和以后写的。改了不用等应用发版。版本从 0.1.0 起；它们在 `ohmygame-plugins` 的标签是 `<名字>@<版本>`，旧版插件的是 `<名字>-v<版本>`，两个索引各读各的，版本号不相干。源码也在这个仓库的 `plugins/`（测试、截图、点一遍都用它），由 `plugins/market.json` 列出：引擎不把它们当随包的，安装包不带；`ohmygame-plugins` 的发布任务从这里打包，版本号变了就发 Release `<名字>@<版本>`。

### 换掉旧版的插件仓库

维护者 2026-12-06 定的：换过来时现在的插件直接换掉 `WhiteTowerAI/ohmygame-plugins` 里旧的。对照过 `origin/main`（只读，2026-12-06）：

| | 插件 |
| --- | --- |
| 两边都有 | antigravity-cli、aseprite、blender、codebuddy-code、command-code、elevenlabs、fal、fish-audio、godot、hyper3d、meshy、minimax、pixel-sprites、sketchfab、taptap-maker、tiled、tripo、unity、cocos-creator、wechat-minigame、douyin-minigame、bilibili-minigame；改了名的：`unreal-engine` → `unreal`，`seedance` → `volcengine` |
| 只有新版 | gemini、openai、openrouter（旧版里是应用自带的）、opencode、xiaohongshu |
| 要写 | 维护者 2026-12-08 挑的（[#1483](https://github.com/WhiteTowerAI/ohmygame/issues/1483)）：面板 pixelfx、level-editor 由维护者用自己的账号发，不算官方 |
| 不写 | doubao-voice（豆包语音的凭据和方舟不是一套）、gpt-sovits、comfyui（本机服务）、pixellab、taptap（TapTap 商店由 taptap-maker 的 `taptap-release` Skill 管） |
| 不要了 | modelscope、siliconflow-cn（自定义服务商就是这个）、computer-use（Agent 自己有）、game-tests（`omg play` 和试玩记录；存下来的测试还没有，有人要再说）、feishu（手机配对代替，有人要再说） |

分两步，旧版的用户一直不受影响：

1. **现在**：`ohmygame-plugins` 加新版插件的发布任务和 v3 的索引任务，和 v2 并排跑。旧版读的 `v2/index.json` 照旧从 `plugins/` 和旧的检查生成；两个任务都读 `ohmygame-plugin` topic，各自只收自己的应用读得懂的（旧版不认没有旧清单的版本）。v3 在跑以后（2026-12-08），市场里那 9 个不再随包，`plugins.url` 默认指向 v3。
2. **上线那天**：`v2/index.json` 停在最后一版，像当年的 npm 索引 v1，还没更新的旧版照样读得到；删掉 `plugins/` 和旧的索引任务。

## 起程序

插件自己的进程起不了子进程，要用这台电脑上的程序（Godot、Aseprite、Blender）就在 `programs` 里写出来，由引擎替它起。装的时候预览里有一行「Runs: godot (…), in the project's folder」。程序是这个人自己装的，能做的事不受插件的限制：所以只列真要用的。`find` 里还能写两种：`@node` 是跑引擎的那个 Node（用 JavaScript 写的工具不用这个人装 Node），`@data/<路径>` 是插件下载到自己文件夹（`host.data`）里的程序（出不了这个文件夹）。这样起的程序同样不受限制：插件下载什么就跑什么，所以装的时候也列出来。`omg doctor` 不把只在 `@data/` 里的程序算作缺：那要插件自己先下载。

[`plugins/godot/`](../plugins/godot/)：`omg godot run`（无窗口跑若干帧，报脚本错误和位置）、`export`（网页导出，`web` 用它）、`open`（打开编辑器）、`status`、`templates`（Godot 没有网页导出模板时，从官方发布的 1 GB 包里按范围只读网页用的两个文件，约 18 MB，放在插件自己的文件夹；导出时把 Godot 的 HOME 指过去。导出发现没有模板时自己调它，不用人去终端）；模板 `godot/2d` 带一份 `AGENTS.md` 教 Agent 用这些命令。和旧版比：旧版 951 行（代码、manifest、工具 schema、两种语言），外加一个 npx 起的 Godot MCP；新版 272 行（`entries.mjs` 257 + manifest 15），引擎加了 150 行（`programs.ts`、`project/web.ts`）。没搬：Godot MCP 的建场景工具（Agent 直接改 `.tscn` 和 `.gd`，`run` 报错）、Windows 上找 Godot。找不到的 Godot 在插件页的「设置」里指定位置（`omg plugin program godot godot <路径>`）。

[`plugins/aseprite/`](../plugins/aseprite/)：`omg aseprite export <文件>` 把 `.aseprite` 导出成 `assets/` 里的 PNG 精灵表和 JSON（帧按序号命名的 hash 格式，Phaser 的 `load.aseprite` 加 `anims.createFromAseprite` 直接能用；默认紧排，`--grid` 等大格子，`--scale` 整数放大，`--trim`），导出后查每帧在图里、每个标签指向存在的帧；`script <lua>` 不开窗口跑 Lua 脚本（Aseprite 改图的正路，`--param` 给 `app.params`）；`open`、`status`。和旧版比：旧版是一份 Skill，教 Agent 自己找 Aseprite（含 Steam、Windows）、拼导出命令、自己检查；新版把这些做进条目，Agent 只给文件名。没搬：Windows 上找 Aseprite。注意：macOS 上 Aseprite 不认 HOME，每次运行都会改写这个人的 `~/Library/Application Support/Aseprite/aseprite.ini`（批量模式不加最近文件），和他自己打开一样。

[`plugins/tiled/`](../plugins/tiled/)：模板 `tiled/phaser`（`omg new <文件夹> --template tiled/phaser`）是一张 Tiled 的 JSON 地图 `maps/level.tmj` 加读它的 Phaser 平台跳跃：`ground` 层里属性 `solid` 的图块挡人，`objects` 层放玩家和金币，改地图不用改代码。`omg tiled export <地图>`：`.tmx` 用 Tiled 的 `--export-map json --embed-tilesets` 导出成 JSON（Phaser 只认嵌进去的图块集）；`.tmj` 本来就是游戏能读的，只检查。都查 Phaser 读得了：不是无限地图、图块集在文件里、图块集的图片在项目里。没装 Tiled 时 `.tmj` 照样查，`.tmx` 说去哪下。`open`、`status`。和旧版比：旧版是一份 Skill 加说明，教 Agent 自己找 Tiled、拼命令；新版 118 行条目加一个模板。没搬：Windows 上找 Tiled。真 Tiled 还没在本机跑过。

[`plugins/blender/`](../plugins/blender/)：`omg blender export <文件>.blend` 不开窗口跑 Blender，把整个场景导出成 `.glb`（默认放在 `.blend` 旁边、同名；应用修改器，每个动作一个动画片段，NLA 里的动作各自导出），再读回 `.glb` 说网格、三角形、材质和动画，三角形太多（20 万以上）提醒一句；`script <py>` 不开窗口跑 Python（`--file` 先打开一个 `.blend`，`--arg` 放在 `--` 后面），Python 出错就算失败；`open`、`status`。模板 `blender/three`：一个 Blender 做的小机器人（`models/hero.blend` 和导出的 `hero.glb`，有 Idle、Walk 两个动画），three.js 用 `GLTFLoader` 读，走路时放 Walk；GLTFLoader 也放进了引擎自带的 Three.js 模板（`vendor/addons/`，导入写 `three/addons/…`）。批量运行用出厂设置（`--factory-startup`），Blender 的用户文件夹指到插件自己的 `host.data`：在本机查过，Blender 5.0.1 这样跑不往这个人的 `~/Library/Application Support/Blender` 和程序包里写东西。`open` 用这个人自己的设置。旧版的 Blender 插件只有一份 Skill，改写后跟着这个插件来。没搬：Windows 上找 Blender。

[`plugins/unity/`](../plugins/unity/)：用项目自己的 Unity 版本（读 `ProjectSettings/ProjectVersion.txt`，在 Unity Hub 的 `Hub/Editor/*/` 里找；版本不对的不用，那会升级项目，只给出 Unity Hub 的安装链接 `unityhub://版本/修订`）。`omg unity check` 不开窗口编译，报 C# 错误（`文件:行:列`）；`test` 跑 Test Framework 的测试（`--platform EditMode|PlayMode`、`--filter`），报每个失败和消息；`export` 构建不压缩的 WebGL 到 `.ohmygame/build/web/`，`web` 用它给预览、`omg play`、`omg share publish`；`open`、`status`。构建脚本放在项目里一个嵌入包 `Packages/ai.ohmygame.webbuild/`（只在编辑器里编译，不和项目自己的程序集定义混），缺了 `export` 就写。编辑器开着项目时批量模式用不了，没许可证、没装 WebGL 模块都直说怎么办。引擎扫描项目文件（预览要不要重建、对话的撤销）时跳过 Unity 的 `Library/`、`Temp/` 等。和旧版比：旧版是一份 Skill（教 Agent 用 Unity 的实验命令行）加「在编辑器里开始」的按钮；新版把找版本、编译、测试、构建做进条目。Windows 上找 `C:/Program Files/Unity/Hub/Editor/*/Editor/Unity.exe`（2026-12-07 加）。没搬：Unity Hub 装在别处时的路径、新建 Unity 项目（用 Unity Hub）。真 Unity 还没跑过。

[`plugins/unreal/`](../plugins/unreal/)：用 `.uproject` 的 `EngineAssociation` 那个版本的引擎（Epic Games Launcher 装在 `UE_<版本>/`；别的版本不用，会转换项目；从源码编译的引擎找不到，直说）。`omg unreal build` 用引擎自带的 `Build.sh`（Windows 上 `Build.bat`）编译 `<项目>Editor`，C++ 错误按 `文件:行:列`；`check` 不开窗口跑 `CompileAllBlueprints`（Windows 上用往终端打字的 `UnrealEditor-Cmd.exe`，插件里是另一个程序 `commandlet`），报每个编译不过或加载不了的蓝图（C++ 没编译时说先 `build`）；`open`、`status`；`mcp` 看 Unreal 编辑器（5.8 起）的 MCP 服务在不在 `127.0.0.1`，给出加到 Claude Code、Codex 的命令，Agent 之后直接用它的工具（插件还没有 MCP 形式的条目，所以不经插件转）。没有网页版（Unreal 不出网页），预览和分享用不了。和旧版比：旧版是一份 Skill 加经插件转的编辑器 MCP；新版把找版本、编译做进条目，MCP 交给 Agent CLI 自己接。Windows 上找 `C:/Program Files/Epic Games/UE_*`（2026-12-07 加，测试按这个布置）。没搬：源码编译的引擎、打包（`BuildCookRun`）。真 Unreal 还没跑过。

[`plugins/cocos-creator/`](../plugins/cocos-creator/)：Cocos Creator 3.x。用项目自己的 Creator 版本（读 `package.json` 的 `creator.version`，在 Cocos Dashboard 的 `Creator/*/` 里找，macOS 上 `/Applications/Cocos/Creator/<版本>/`，Windows 上 `C:/ProgramData/cocos/editors/Creator/<版本>/`；版本不对的不用，那会迁移项目）。`omg cocos-creator build` 用 Creator 的命令行构建（`--platform` 是 Creator 的平台名，默认 `web-mobile`，小游戏是 `wechatgame`、`bytedance-mini-game`；`--config` 是从构建面板导出的配置，AppID 和选项跟着它走），日志写到 `.ohmygame/build/cocos-build.log`，失败时只报日志里出错的行；Creator 的退出码 36 是成功，32 是参数不对。`export` 构建 `web-mobile` 的调试版到 `.ohmygame/build/web/`，`web` 用它给预览、`omg play`、`omg share publish`；`open`、`status`。引擎扫描项目文件时跳过 Creator 的 `library/`、`temp/`、`local/`、`build/`。Creator 的命令行不开窗口，但要有桌面会话。和旧版比：旧版是一份 Skill（教 Agent 敲 Creator 的命令行），新版把找版本、构建、读日志做进条目，Skill 里的规矩（`.meta` 跟着素材走、不改 `library/` 和构建产物）写进 `build` 的说明。测试用假的 Creator（`test/fixtures/fake-cocos.ts`）；真 Creator 还要维护者真机验。

[`plugins/wechat-minigame/`](../plugins/wechat-minigame/)：微信小游戏，用微信开发者工具自己的命令行（macOS 上 `wechatwebdevtools.app/Contents/MacOS/cli`，Windows 上 `微信web开发者工具/cli.bat`），在开发者工具里用这个人自己的微信登录，所以不存上传密钥（没用 `miniprogram-ci`：它要密钥和 IP 白名单）。要先在开发者工具的「设置 › 安全设置」里打开服务端口，没开时直说。小游戏是一个有 `project.config.json`（`compileType` 是 `game`）和 `game.json` 的文件夹：项目本身，或引擎为微信构建出来的（Cocos Creator 的 `build/wechatgame/`），别的用 `--folder`；网页版不是小游戏。`omg wechat-minigame preview` 默认推到登录的那个微信（`--on phone|pc`），`--on qr` 把二维码写到 `.ohmygame/build/wechat-preview.png`；`upload <版本号>`（`public`，先问）传成开发版，测试 AppID 传不了，提审和发布在微信公众平台上做；`open`、`status`。和旧版比：旧版是一份 Skill，教 Agent 找开发者工具、拼命令；新版做进条目。测试用假的命令行（`test/fixtures/fake-wechat.ts`）；真开发者工具还要维护者真机验。

[`plugins/douyin-minigame/`](../plugins/douyin-minigame/)：抖音小游戏，用抖音自己的小游戏命令行 `tmg`（`npm install -g tt-minigame-ide-cli`，这个人自己装）。它的登录要输手机号和验证码，只能在终端里 `tmg login` 做一次，登录留在 `tmg` 自己那里，插件不存密钥。`tmg` 的启动脚本要 PATH 里有 Node，从程序坞打开的应用没有，所以插件在 npm 全局装的地方找 `bin/tmg.js`，用 OhMyGame 自己的 Node 跑（`@node`）。小游戏是有 `project.config.json` 和 `game.json` 的文件夹：项目本身，或 Cocos Creator 的 `build/bytedance-mini-game/`，别的用 `--folder`。`omg douyin-minigame preview` 把二维码写到 `.ohmygame/build/douyin-preview-<编号>.png`（每次一张，同时预览不会拿错）；`upload <版本号>`（`public`，先问）传到抖音开放平台，测试 AppID 传不了；`status`。`tmg` 预览或上传失败也退出 0，所以看有没有图、有没有它自己的「Upload success」。`tmg` 默认收集使用数据，`tmg set-config -r no` 关掉。和旧版比：旧版是一份 Skill；新版做进条目。测试用假的 `tmg`（`test/fixtures/fake-tmg.mjs`）；真 `tmg` 还要维护者真机验。

[`plugins/bilibili-minigame/`](../plugins/bilibili-minigame/)：B 站小游戏，用 B 站自己的小游戏命令行 `bili-sgame-cli`（`npm install -g bili-sgame-cli`，这个人自己装）。登录在终端里 `bili-sgame-cli login` 做一次（uid、小游戏的 appId 和开放平台的 secret-token），留在它自己那里，插件不存密钥。它只认启动时所在的文件夹，小游戏的 `game.json` 里要有 `appId` 和 `version`：项目本身，或 `--folder` 给的项目里的文件夹（引擎用 `host.run` 的 `cwd` 在那里起它）。`omg bilibili-minigame upload <uid>`（`public`，先问）编译、上传成开发版，返回手机上测试的链接；`--playable` 传成试玩小游戏；`status`。它不管成败都退出 0，插件只认它自己的整行 `[cli console]|2|链接|`、`|1|原因|`（它会把备注原样打出来，备注不能冒充）。它的编译在 shell 里跑 `npm install` 和 `node`，从程序坞打开的应用 PATH 里没有，所以插件给它的 PATH 是 npm 全局目录的 `bin`、OhMyGame 自己的 Node 和系统目录（Windows 上应用本来就有完整的 PATH）。它在自己的安装目录里编译、完了清空，所以一台电脑同时只传一个（插件数据里的锁，30 分钟算过期）。测试用假的命令行（`test/fixtures/fake-bili.mjs`）；真 `bili-sgame-cli` 还要维护者真机验。

[`plugins/xiaohongshu/`](../plugins/xiaohongshu/)：小红书小工具（创作者中心 › Builder Hub › 小工具）。小红书没有命令行，要在网页上传，所以插件只打包：`omg xiaohongshu pack` 用 `project_export` 新做一份网页版（和分享传的同一份），只留小红书收的文件类型（不收 `.map`，说明文字也去掉），对着它的规则查一遍，过了才写 `.ohmygame/build/xiaohongshu.zip`。查的是：要有 `index.html`；没有内联脚本和 `onclick=` 这类属性，没有 `javascript:`、iframe/object/embed；脚本、图片、样式、音视频都不从网上或 `data:`/`blob:` 来；JS 里没有指向网上的 `fetch`、`open`、`import`、`.src =`。过不了就列出每一条，不留 zip。`eval`、`Function`、WebAssembly 和浏览器存储只提醒：写在注释或字符串里的也会被扫到。测试打包一个故意违规的游戏。

[`plugins/taptap-maker/`](../plugins/taptap-maker/)：TapTap Maker 游戏（UrhoX 和 Lua），用 Maker 自己的命令行 `@taptap/maker`（钉在旧版验过的 0.0.39）。`omg taptap-maker prepare` 从 npm 下载它（核对 registry 的 sha512），放进插件自己的文件夹，再用这个人的 Python 3.8+ 在那里建一个虚拟环境装 Maker 的 Lua 检查（`maker-lua-lsp`），都只做一次、所有项目共用；它用 `@node` 跑，下载的 Python 用 `@data/python/bin/python`。`sign-in`（Maker 自己在浏览器里登，登录留在 `~/.taptap-maker`）、`projects`、`create <名字>`（`public`，先问）、`connect <id>`：Maker 的 `init` 把项目文件夹变成那个 Maker 项目的 Git 仓库，写 `.maker-mcp/config.json`；已经是 Git 仓库的文件夹不动；`init` 中途停了，记着的 id 让再跑一次接着做，不会多建一个。连上后把 `ohmygame.json`、`.ohmygame/`、`canvas/` 写进仓库的 `info/exclude`，Maker 构建时不带上。`preview start|refresh|stop|status|logs|install`：游戏在 Maker Runtime 自己的窗口里跑，「游戏」标签说在那里跑，按钮打开插件面板。`tools` 列出 Maker MCP 服务器的工具（生图、音效、配音、3D、视频……）和它们的输入，`tool <名字> --arguments '{…}'` 在这个项目里跑一个（`target_dir` 自动填项目），把游戏拿给别人看的三个（构建、测试二维码、测试白名单）只能走 `publish`（`public`，先问）。Maker 的输出可能带令牌（带令牌的 Git 地址），所以失败时只说哪条命令失败、退出码，不转它的输出。面板（项目里的「TapTap Maker」）：没准备好时是三步（准备、登录、新建或连接），连上后是预览（状态、启动、带上改动重启、停止、日志）和连接。两个 Skill：`taptap-maker`（怎么在 Maker 项目里干活）、`taptap-release`（用 `taptap-cli` 上 TapTap 商店）。和旧版比：旧版 1650 行，靠宿主的项目类型、MCP 服务器、原生命令；新版是一个条目模块加页面，引擎多了 `@node`、`@data/`、`host.mcp`、分开的 stdout 和 stderr、`public` 的插件条目。没搬：新建项目时选「Maker 游戏」（先建通用项目再在面板里连）、发消息前检查连没连上（Skill 让 Agent 先 `status`）、Windows。测试用假的 Maker 命令行（`test/fixtures/fake-maker.mjs`）；真 Maker（账号、下载、Runtime 窗口、构建）还要维护者真机验。

## 生成（M8）

模型商不另起一套接口：**一个生成就是一个带 `provides` 的条目**，模型能做什么就写在它的输入 Schema 里。带 `provides` 的条目不单独成命令，也不给 Agent 当 MCP 工具：人和 Agent 都通过 `omg gen`、`omg assets` 用到它，`omg call <条目名>` 也能直接调。

- `provides: "image" | "video" | "3d" | "audio"` 的条目按这几个输入约定：`prompt`（必填）；`model`（`enum` 列出模型，`default` 是这个插件推荐的；每个值可以在 `description` 里写一句）；可选的 `aspectRatio`（`enum`）、`seconds`（`minimum`、`maximum`）、`images`（参考图，项目里的路径）。结果的 `files[0]` 是生成的文件（用 `host.save`）。一个插件可以有几个生成条目（ElevenLabs 的 `speak`、`sound`、`music`）。
- 模型的全名是 `<插件>/<模型>`，例如 `elevenlabs/eleven_flash_v2_5`；引擎自带的生成（Codex Image）是 `codex/codex-image`。
- 没有 `model` 输入的条目算一个模型，名字是 `<插件>/<条目的命令>`（`pics/beep`）。
- `omg models [image|video|3d|audio]` 列出所有提供这种媒体的条目的模型，标出默认的；`--json` 里每个模型的 `settings` 是除 `prompt`、`model`、`images` 以外的输入。画布按它给节点画设置：`enum`（或 `anyOf` 的 `const` 加 `title`）是选项，`number`、`integer` 是数字框，`boolean` 是开关，别的不画。只对某个模型成立的限制用标准的 `allOf: [{ if: { properties: { model: { const: "<模型>" } } }, then: { properties: { seconds: { maximum: 10 } } } }]`，引擎校验时照它，列模型时也按它给每个模型各自的设置。
- `omg gen image <prompt> [--model <全名>] [--aspect-ratio …] [--resolution …] [--images …] [--save-as …] [--options <JSON>]` 是引擎的条目：按 `--model` 找到条目去跑；没给就用默认：项目自己的（`omg project models image pics/paint`，写在 ohmygame.json 的 `gen` 里，界面在项目菜单 →「模型」），再是这台电脑的（`omg config set gen.image pics/paint`，界面在设置 → 服务商），都没设就用 `omg models` 列出的第一个。列表的顺序固定：不额外花钱的（Codex Image）、OhMyGame 账号的、你自己 key 的（按插件装的顺序）。Codex Image 只在装了 Codex 时有，`gen.codex-image off`（服务商页的开关）关掉它。模型不收的设置直接报错，不悄悄丢掉；模型自己的别的输入放 `--options`。`--save-as`、任务、取消、花钱的确认都由 `gen` 统一做，插件不用管。`omg gen video`、`3d`、`audio` 一样（视频和音频有 `--seconds`，音频有 `--kind`）。
- 确认：不额外花钱的（条目的 `cost` 说 `free`，如 Codex Image）不问；别的在对话里问一句，卡片写用哪个模型。
- **Codex Image**（`omg gen image --model codex/codex-image`）是引擎自带的：起一个只为这张图的 `codex app-server`，在空的临时文件夹里、用封住的线程（不能跑命令、不读项目、没有 MCP，只剩 Codex 自带的画图），用这个人自己的 Codex 登录，不另外花钱。`--images` 的参考图由它看。存进 `.ohmygame/media/codex/`。要支持命名权限配置的 Codex，旧的会提示更新。
- **OhMyGame**（`ohmygame/<模型>`，M29）也是引擎自带的，登录了才有，跟着账号变：图片是中转里画图的模型（`ohmygame image`，花账号的额度；有参考图走 Images API 的 edits），3D 是云端每天的免费额度（`ohmygame 3d`，Hyper3D Rodin 的几档，只收图片不收提示词，`--options '{"polycount":10000}'`）。图片在对话里先问，3D 免费不问；额度用完说去 account.ohmygame.ai 充值。存进 `.ohmygame/media/ohmygame/`。视频要先传参考图、接口是中转分支自己的，还没接。

为什么不用单独的 `models` 条目：模型的选项本来就要写成输入参数，命令行、MCP、Agent 都靠它；再写一份清单会对不上。旧版把这些写在 manifest 里，宿主要懂几十个字段（H10）。

## 素材来源（M31）

```json
"sources": [{
  "id": "models", "title": "Sketchfab", "description": { "en": "…", "zh-CN": "…" },
  "media": ["3d"], "search": "search", "fetch": "fetch",
  "timeoutSeconds": 600, "cacheSeconds": 3600,
  "collections": [{ "id": "all", "title": { "en": "All", "zh-CN": "全部" } }]
}]
```

- `title`、`description`、分类的 `title` 可以是一句话，也可以是语言 → 话（要有 `en`），网页按界面语言挑。`media` 是 `image`、`video`、`audio`、`3d`（旧版的 `model` 当 `3d`）。`timeoutSeconds` 默认 120，`cacheSeconds` 默认 600（0 是不留）。
- `search` 是插件的一个条目，收 `{ query, collection?, cursor?, thumbnails? }` 里它认的那些，答 `data: { items: [{ id, name, media?, thumbnail?, preview?, width?, height?, duration?, author?, license?, url? }], next?, license? }`。`thumbnail` 只认 https 或 `data:image/`，`url` 只认 https，文字去掉换行；顶上的 `license` 给没写许可的结果。
- `fetch` 也是条目，收 `{ id, media? }`，把文件下到 `host.data` 里，答 `data: { file, name?, author?, license?, url? }`（`file` 相对 `host.data` 或绝对路径，出了插件的文件夹不认）。
- `omg assets sources` 列出来源（`<插件>:<id>`）；`omg assets search <词> [--source …] [--collection …] [--cursor …]` 问一个（只有一个来源时不用写 `--source`，插件名也行），答案按 `cacheSeconds` 留着，对话里的 Agent 每个来源每分钟最多 10 次（人不限）；`omg assets add <来源> <id>` 先问，把 `fetch` 下的文件挪进项目的 `.ohmygame/media/sources/<插件>/`（同名不同内容加 `-2`），记进 `.ohmygame/assets.json` 的 `sourcedFrom`，许可要署名的（不是 CC0、公有领域）在 `CREDITS.md` 加一行；加过的再加给原来那个文件，不再下载。
- 素材面板上多出「本项目」和每个来源的标签：分类、搜索、结果、「显示更多」，点开看作者、许可、来源页，「添加到项目」就是那一次同意。
- 自带的：Pixel Sprites（`pixel-sprites:sprites`，CC0 不用署名）和 Sketchfab（`sketchfab:models`，只搜 CC0、CC BY、CC BY-SA 的可下载模型，GLB 不超过 100 MB；搜不用账号，下载要 `omg plugin config sketchfab apiToken <令牌>`）。和旧版比：旧版 Sketchfab 还有「用 Sketchfab 登录」，它的 OAuth 应用一直没注册，没搬；音频预览、可交互的 3D 预览（`embed`）没搬。

## 还没做

- MCP 形式的 `entries`（H10 草案里的：服务器的每个工具直接成为一个条目）还没做：条目的 schema 要在装的时候就有，而服务器的工具要跑起来才知道。现在用 `host.mcp` 在条目里转（TapTap Maker 的 `tools`、`tool`、`publish`）。
- 程序的路径不能手动指定：找不到就装到常见位置或放进 PATH。
