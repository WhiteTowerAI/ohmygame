# 插件

一个插件是一个文件夹，根上有 `omg-plugin.json`。装上以后，它的条目和引擎自己的一样：命令行、MCP、网页、Agent 都看得见，风险和确认照引擎的规矩来。来历见 [H10](../experiments/H10/RESULT.md)。例子：[`plugins/elevenlabs/`](../plugins/elevenlabs/)。

## omg-plugin.json

```json
{
  "name": "elevenlabs",
  "version": "0.1.0",
  "description": "ElevenLabs speech, sound effects, music and transcription",
  "secrets": { "apiKey": "ElevenLabs API key, from elevenlabs.io/app/settings/api-keys" },
  "network": ["api.elevenlabs.io"],
  "entries": "./entries.mjs"
}
```

- `name`：小写字母和数字，词之间用 `-`。它是命令的第一个词（`omg elevenlabs speak`），不能和引擎的命令重名。
- `secrets`：要用的密钥，名字和一句说明。人用 `omg plugin config elevenlabs apiKey <值>` 填。
- `network`：`host.fetch` 能去的主机，`*.example.com` 表示所有子域名。只走 https（本机地址可以 http）。
- `entries`：条目模块。没有它的插件只装文件，不跑代码。
- 别的字段不认识就忽略，新插件在旧引擎上也能装。

## 条目模块

默认导出一个数组，每项一个条目：

```js
export default [
  {
    name: "speak",                 // snake_case；完整名字是 elevenlabs_speak
    command: ["speak"],            // 可省，默认按 _ 拆开
    summary: "Read text aloud …",  // 一句话
    risk: "paid",                  // read、write、paid
    scope: "project",              // 要在项目里跑时写；默认 global
    provides: "audio",             // 可选：image、video、audio、3d、assets
    positional: ["text"],
    input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async run(input, host) { return { text: "…", files: [] }; }, // 或者直接返回字符串
  },
];
```

`input` 是 JSON Schema，引擎在调用前校验、补默认值。模型能做什么（比例、时长、上限）写进这里的 `enum`、`minimum`、`maximum`，不用另外的字段。

### host

- `host.fetch(url, init)`：和 `fetch` 一样，返回 `Response`。只能去 `network` 里的主机，重定向也查。请求头或地址里写 `{{secret:apiKey}}`，引擎在发出去时换成真密钥；插件自己拿不到。body 可以是文字、字节或 `FormData`。
- `host.save(file, bytes)`：存进项目的 `.ohmygame/media/plugins/<插件>/<file>`，返回完整路径，并自动列进结果的 `files`。
- `host.read(file)`：读项目里的文件（相对路径，出不了项目）。
- `host.progress(message, fraction?)`：任务进度，各个界面实时看到。
- `host.signal`：任务取消时中止。
- `host.project`：项目的路径，不在项目里时没有。

## 运行

每个插件的代码在单独的 Node 进程里跑，启动时列条目，闲 60 秒就停，下次调用再起。Node 的权限模型只让它读自己的文件夹：不能读别的文件、不能起子进程；拿不到引擎的环境变量。它挡不住网络，所以保证的是密钥：插件手里没有密钥，引擎只在发往它声明的主机的请求里放进去。崩了不影响引擎，正在跑的调用失败。

## 装、卸、配置

- `omg plugin add <文件夹 | owner/repo[@tag]>`：不带 `--yes` 只显示会去哪些主机、要哪些密钥；带上才装（在对话里由人在卡片上点）。GitHub 来源取 release 里第一个 `.tar.gz`，没有就取源码包。装进 `~/.ohmygame-next/plugins/<name>/`，`plugins.json` 记来源、版本和文件的 sha256。同名再装就是替换。
- `omg plugin list`：版本、条目数、哪些密钥没填、加载时的问题。
- `omg plugin config <插件> [密钥] [值]`：列出、查看、设置（空值清掉）。密钥和登录存在一处（系统钥匙串，用不了就是只有本人可读的文件），任何输出里都没有。
- `omg plugin remove <插件>`：删文件夹和它的密钥。

## 还没做

- `provides` 还只是标记：`gen` 和画布的模型菜单还不会列插件的模型。
- `skills`、`ui`、`templates` 和 MCP 形式的 `entries`（H10 草案里的）还没实现。
- 网页里还没有插件页；密钥现在只能用命令行填（会进 shell 历史）。
