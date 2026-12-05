# Pi 怎么接进 Next

M25 任务 3（2026-12-05）。读的是旧版（只读，`375a53f61` 前后的 `dev`）的 `src/daemon/` 和它 `node_modules` 里 Pi 1.3.0 自带的文档（`docs/rpc.md`、`rpc-commands.md`、`rpc-extension-ui.md`、`extensions.md`、`models.md`、`environment-variables.md`、`cli.md`）。npm 上最新是 1.8.0（2026-12-03）。

## 旧版怎么用

- Pi 是库：`@earendil-works/pi-coding-agent` 和 `pi-ai` 1.3.0，打了补丁，在守护进程里起会话；守护进程里三十来个文件碰它（工具、模型目录、认证、检查点、MCP 适配、对话历史）。
- 自己的配置目录：`<数据目录>/pi-agent`（`PI_CODING_AGENT_DIR`），里面 `auth.json` 存 key、`models.json` 存自定义服务商和模型，设置页的服务商就是在改这两个文件。
- 确认走 Pi 的 `tool_call` 钩子（`tool-hooks.ts`），插件的 MCP 工具另有一层（`plugin-mcp-host.ts`）；还往配置目录里写一个造插件的 Skill。

Next 不这么做：按 H9 和[决定](../decisions.md)，引擎只转发，Agent 是子进程。Pi 有现成的 RPC 模式，正好和另两个一样。

## RPC 模式能给的

`pi --mode rpc`：stdin 一行一个 JSON 命令，stdout 一行一个回应或事件（只按 `\n` 分行，Node 的 `readline` 会把 `U+2028` 当行尾，不能用）。

| 驱动接口 | Pi |
| --- | --- |
| `start`、恢复 | `--session-dir <引擎目录>`；恢复用 `--session <文件或 id>`；关 stdin 就有序退出 |
| `send` | `prompt`（`message`、`images` 是 base64）；回应只说收下了（`started`、`queued`、`handled`），做完看 `agent_settled` 事件，不是 `agent_end` |
| `stop` | `abort` |
| 文字、步骤 | `message_update`、`tool_execution_start/update/end` 事件（`docs/json.md`） |
| 确认 | Pi 自己不问。扩展里 `pi.on("tool_call")` 调 `ctx.ui.confirm`，RPC 下变成 `extension_ui_request`（`method: "confirm"`），Next 回 `extension_ui_response`（`confirmed`）；不同意就 `{ block: true, reason }`。文档里有照 Codex 规则的写法：按工具的 `annotations`（只读的不问，可能有破坏或连外网的问） |
| `models`、选模型 | `get_available_models`、`set_model`；模型对象带上下文长度和每百万 token 的价格 |
| 用量 | `get_session_stats` |
| 可选：中途插话 `steer` | `steer` 命令，或 `prompt` 带 `streamingBehavior: "steer"`：这一步的工具跑完、下一次调模型前送到 |
| 可选：`/` 命令 `commands` | `get_commands`：扩展命令、提示模板、Skill（`skill:名字`）；`/settings` 这类终端界面的内置命令不在里面，发了也不跑 |
| 可选：压缩 `compact` | `compact`、`set_auto_compaction` |
| `answer`（起名） | `pi --print --no-session --no-tools` 一次（任务 4 实测参数） |

还有分叉、克隆、导出 HTML、改会话名，Next 现在用不上。

## 文件和环境

- `PI_CODING_AGENT_DIR=<引擎目录>/pi`：Pi 的设置、`models.json` 都在 Next 自己的目录里，不碰这台电脑上 `~/.pi/agent`（人自己用的 Pi）。
- `PI_TELEMETRY=0`、`PI_SKIP_VERSION_CHECK=1`：不上报、不去问新版本（版本由 Next 带着走）。
- **key 不落到 Pi 的文件里**：`models.json` 的 `apiKey` 可以写 `$变量名`，Pi 发请求时才读环境变量；内置服务商也认各自的环境变量（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`……）。引擎起 Pi 时把这台电脑存的 key 放进子进程的环境，文件里只有变量名。优先级是 `--api-key`、`auth.json`、`models.json`、环境变量，所以 Next 不写 `auth.json`。
- 扩展用 `-e <文件>` 带上；`-ne` 关掉别的扩展发现，只用 Next 给的（要不要关，任务 4 定：关了人自己装的 Pi 扩展就不起作用）。

## 带进安装包

- 命令行是打好的包：`dist/bundle/cli.js` 加 `chunks/`，8.9 MB；外面只要 `@silvia-odwyer/photon-node`（缩图片，wasm，2.2 MB），`kerberos`、`@aws-sdk/signature-v4-crt`、`supports-color` 是可选的。Next 的包现在 41 MB，带上 Pi 大约 52 MB。任务 7 实测打包后能不能单独跑。
- 要的 Node 是 22.19 起，Next 自带的 Node 24 够。
- 版本跟着 Next 的发布走，锁在 `package.json`；开发时用依赖里的那份。
- 任务 7 实测：打好的命令行还要 `jiti`（加载扩展，`-e` 用）和 photon-node，外加它读的 `package.json`、`README.md`、主题；包从 161.2 MB 到 175.3 MB（`.tar.gz` 45.0 → 48.3 MB）。包里的 Pi 对着假模型接口改文件、列 Skill 都过了。

## 任务 4 实测（1.8.0）

用依赖里的真 Pi 对着一个假的 OpenAI 接口（`test/fakes.ts` 的 `fakeModel`）跑，测试在 `test/chat-agents.test.ts` 的「Pi」。上面每一行都对得上，补几处细节：

- 事件：文字是 `message_update` 里 `assistantMessageEvent.type === "text_delta"`；用量和出错在助手消息的 `message_end`（`usage.input` 不含缓存读的部分，`stopReason: "error"` 带 `errorMessage`）；一轮结束看 `agent_settled.aborted`。
- 会话：`--session-dir <home>/pi/sessions`，文件名是 `<时间>_<id>.jsonl`，第一行记着 `cwd`；`get_state` 给 `sessionId`。恢复传文件路径，不传 id（id 对不上这个文件夹时 Pi 要问，RPC 下没法问）。
- 选模型用 `set_model`（`provider`、`modelId`），不用 `--model`（那个会模糊匹配）；对话里的模型 id 写成 `provider/id`。
- 图片：模型的 `input` 要有 `image`，Pi 才把图发给模型。
- 起名：`pi --print --no-session --no-tools <提示>`，标准输出就是回答。
- 项目里不留东西（没有 `.pi/`）；人自己的 `~/.pi` 没被碰过（测前后比过修改时间）。
- 项目信任：RPC 下没法问，默认跳过项目里受信任管的资源；`AGENTS.md` 照读。
- 中途插话：`steer` 在工具跑完、下次调模型前送到，模型看到的最后三条是 assistant、tool、user。

## 定下来的

1. Pi 是第三个驱动，子进程 `pi --mode rpc`，不当库嵌进引擎。
2. 配置目录、会话都在引擎目录里；key 只经环境变量给。
3. 确认用 OhMyGame 带的一个 Pi 扩展（任务 5），规则照 Codex：只读的不问。任务 5 做了：读、项目里的改动、单独一条 `omg` 不问，别的命令、项目外的改动、注解没说只读的工具都问；扩展是 `chat/pi.ts` 里 `confirmExtension` 的源码，启动时写进 `<home>/pi/ohmygame-confirm.mjs`，用 `-e` 带上。
4. `/` 菜单只列 `get_commands` 给的。
5. 用 1.8.0 起步，任务 4 用真 Pi 在临时目录里把上面每一行实测一遍，对不上的回来改这里。
