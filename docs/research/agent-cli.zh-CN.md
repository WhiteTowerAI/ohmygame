# 调研：给 Agent 用的命令行（2026-12-04）

> 来源都是在线阅读的，没有下载到本地。结论按「我们怎么做」整理；各来源说法不一致的地方，单独列出了我们的取舍。

## 来源

- Anthropic，[Writing effective tools for AI agents](https://www.anthropic.com/engineering/writing-tools-for-agents)（2025-09）
- Microsoft，[Don't rewrite your CLI for agents](https://developer.microsoft.com/blog/dont-rewrite-your-cli-for-agents/)（2026-07，一组实验）
- [CLI Agent Spec · Implementing](https://cli-agent-spec.github.io/IMPLEMENTING/)（社区规范，最具体）
- [Command Line Interface Guidelines](https://clig.dev/)（面向人的通用准则）
- 本机已装的 `taptap-cli` Skill；本机 `gh` 2.73.0 的 `help environment`、`help exit-codes`

## 有证据支撑的结论

1. **参数优先，JSON 输入只作补充。** Microsoft 的实验对比了同一个 30 多个参数的命令：用普通参数时，所有模型 5 次全对；用整块 `--json` 输入时，弱一些的模型降到 2–3 次，花费是普通参数的 4–11 倍，在 PowerShell 上更差（引号问题）。
   - **我们**：参数从 schema 生成，是主要的输入方式；`--json` / `--input` 只给对象和对象数组用。
2. **输出要少而有用。** Anthropic 的建议：只返回 Agent 用得上的信息，别给底层 ID、MIME 类型；提供 `concise` / `detailed` 两档；可以分页、过滤、截断；Claude Code 默认把工具返回限制在 25,000 token。
   - **我们**：默认输出精简；`--detail` 输出完整内容；列表默认 20 条，用 `--limit`、`--cursor` 翻页；超出上限就截断，并在输出里标明。
3. **错误要能直接照着改，而不是一个错误码或一段堆栈。** Anthropic 和 CLI Agent Spec 都这么说；CLI Agent Spec 要求每个错误都带上能直接运行的 `fix_command`。
   - **我们**：错误输出 `{code, message, next}`，`next` 是一条可以直接运行的命令。
4. **按服务和资源给名字加前缀，参数名不能有歧义。** Anthropic 用 `user_id` 而不是 `user`，并提到前缀放前还是放后，效果「因模型而异，需要测」。

## 规范性的做法（来源一致）

- stdout 只放数据；进度、提示、日志都写到 stderr。
- 没有终端时不提问、不显示动画、不用分页器、不上色（同时遵守 `NO_COLOR`、`TERM=dumb`）。
- 每个命令都支持 `--json`。
- 不可逆或影响大的操作先预演，确认后再执行。
- 能自己说明自己：`--help`、命令的 schema、完整的命令树；再加一个 `doctor` 做环境自查。
- 退出码少而固定，含义不随版本变化。

## 各来源不一致的地方，以及我们的取舍

| 问题 | 各方说法 | 我们 |
| --- | --- | --- |
| 没有终端时默认输出什么 | clig：人读的文本；Spec：自动切成 JSON | **默认输出短文本**，加 `--json` 才输出 JSON。Agent 读短文本也不费力，又不会凭空多出一个隐式模式；H1 实验里会比较两种方式 |
| 预演是默认的还是要加参数 | clig：加 `--dry-run` 才预演；Spec：影响大的操作默认预演 | **`public` 等级默认预演**，加 `--yes` 才执行；其他等级照常执行，也可以加 `--dry-run` |
| 确认用什么参数 | clig：`-f/--force`；Spec、taptap：`--yes` | `--yes` |
| 要不要输出堆栈 | Anthropic：不要；clig：意外错误时附上 | 默认不输出；`OHMYGAME_DEBUG=1` 时写到 stderr |
| 版本信息放哪 | clig：`--version`；Spec：每个响应都带 | `--version`，外加 `--json` 输出里带 `protocolVersion` |
| `--help` 写到哪个流 | Spec：没有终端时写 stderr | 写 stdout，这样 Agent 用管道接得住 |

## 退出码（定稿前的草案）

| 码 | 含义 | 能不能重试 |
| --- | --- | --- |
| 0 | 成功 | — |
| 1 | 失败（看 `next`） | 看情况 |
| 2 | 参数写错 | 改了参数再试 |
| 3 | 引擎用不了：没装、没启动、被沙箱挡住 | 等人处理 |
| 4 | 需要登录（和 gh 一样） | 登录后可以 |
| 5 | 还在跑，返回了 job ID | 用 `job wait` 继续等 |
| 6 | 不知道执行了没有（只出现在 `paid`、`public`） | **不能**，先检查 |
| 7 | 需要确认，已经预演 | 问过人后加 `--yes` |

- CLI Agent Spec 建议每个错误都带 `retryable` 标记，我们在 `--json` 的错误里也加上。

## 还要用实验回答的

- 前缀式命名（`gen image`）和动词式命名（`image generate`）对 Agent 的成功率有没有影响（Anthropic 说因模型而异）。放进 H1。
- 默认输出短文本还是 JSON，对步数和 token 的影响。放进 H1。
