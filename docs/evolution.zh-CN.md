# 开发 Next 时怎么越做越好

> 依据：[skills-and-evolution 调研](research/skills-and-evolution.zh-CN.md)，以及 Claude Code 官方文档（[memory](https://code.claude.com/docs/en/memory.md)、[hooks](https://code.claude.com/docs/en/hooks.md)、[skills](https://code.claude.com/docs/en/skills.md)、[plugin evals](https://code.claude.com/docs/en/plugin-evals.md)、[headless](https://code.claude.com/docs/en/headless.md)，2026-12-04 核对）。
>
> Claude Code 不会自己根据失败去改说明和 Skill（#57830 以「not planned」关闭），这个循环要我们用文件、hook 和评测自己搭起来。

## 1. 学到的东西放哪

| 学到了什么 | 放哪 | 例子 |
| --- | --- | --- |
| 被纠正了一次 | `AGENTS.md` 里加一条短规则，当场就加 | 「测试用的游戏不要上架」 |
| 同一件事做了两次以上 | 写成 Skill：`.claude/skills/<name>/`，`.agents/skills` 链接到同一个目录 | 「怎么加一个目录条目」 |
| 一条规则被违反了两次 | 改成强制手段：测试、lint、检查脚本或 hook | 「`secret` 等级的值不能出现在输出里」写成测试 |
| 做了一个决定 | `docs/decisions.md`：决定、原因、推翻了什么 | 「不默认切 JSON 输出」 |
| 实验的结果 | `experiments/<id>/RESULT.md` 和原始数据 | H1 的完成率 |
| 只和这台机器、这个人有关 | Claude Code 的自动记忆（`~/.claude/projects/…/memory/`，只在本机） | 本机路径、个人习惯 |

- **一份说明给两个工具用。** `AGENTS.md` 是正本，Codex 直接读它。Claude Code 在有 `CLAUDE.md` 时不读 `AGENTS.md`，所以 `CLAUDE.md` 里只放一行 `@AGENTS.md`。
- **Skill 只有一份。** Claude Code 读 `.claude/skills`，文档里没有说会读 `.agents/skills`；Codex 读 `.agents/skills`。所以 Skill 放在 `.claude/skills`，再把 `.agents/skills` 链接过去。
- **不写叙事。** 规则写成「什么情况下做什么、为什么」，不写「我上次是这么解决的」。

## 2. 什么时候沉淀

- **每个 PR 或每个里程碑做完时，做一次回顾**，这是「做完」的一部分：
  1. 这次被纠正了什么？加进 `AGENTS.md`。
  2. 有什么重复做了两次以上？写成 Skill，或者写个脚本。
  3. 哪条规则被违反了？违反第二次就改成强制手段。
  4. 有什么决定？记进 `decisions.md`。
- **被纠正时当场就加**，不等回顾。

## 3. 怎么证明改好了

- **写 Skill 之前先看到失败**：先在没有这个 Skill 的情况下让 Agent 做一遍，记下它错在哪里。不先看到失败，就不写这个 Skill，也不改它。
- **用 Claude Code 自带的 `claude plugin eval` 评测**：
  - 开发用的 Skill 放进仓库里的一个本地插件（`devkit/`，带 `plugin.json`，Skill 用链接）；
  - 评测写在 `devkit/evals/<case>/prompt.md`，评分方式用 `regex`、`tool_used`、`file_exists`、`llm`、`baseline`；
  - 默认同时跑「带 Skill」和「基线」，报告两者的差值；修改 Skill 时，基线是改之前的版本；
  - 结果在 `evals/results/<时间>/aggregate-result.json`，CI 里运行 `claude plugin eval devkit --trust-plugin --json results.json`，并固定模型版本。
- **Codex 交叉检查**：同样的任务用 `codex exec` 跑一遍，确认 Skill 和规则不只是对 Claude 有用。
- **产品也用同一套方法**：H1 的任务集是 `ohmygame` Skill 和 CLI 的固定回归评测；用 `claude -p … --output-format stream-json --verbose` 跑，记下花费和步数。每个里程碑结束时都和上一次比较。

## 4. 定期清理

每个里程碑结束时做一次：

- 用 `/doctor prompt-audit` 检查 `AGENTS.md`、Skill 是否有问题；用 `/insights` 看最近的会话。
- 回顾时找三类问题：
  - 被违反的规则：改成强制手段；
  - 缺的规则：之前被纠正过、但还没记下来的；
  - 过时的规则：删掉。
- Skill 超过 500 行，或者描述里开始写步骤了，就拆分或者改写。
- 会话记录在 `~/.claude/projects/<路径>/<session>.jsonl`，30 天后会被清理，格式也可能变。需要长期保存的数据，用 `stream-json` 另外存进 `experiments/`。

## 5. Hook（先少用）

- 先不加 hook，等第 1 节表格里「违反了两次」的规则出现了再加。
- 候选：
  - `PreToolUse`：拦住往旧应用数据目录写东西的命令；
  - `Stop`：PR 做完时，如果还没做回顾，就提醒一下；
  - `SessionStart`：把当前里程碑和待定事项告诉 Agent。
- hook 写在 `.claude/settings.json` 里，随仓库提交。

## 6. 第一批 Skill（等看到需要时再写）

按上面的规则，不提前写。下面是预计会需要的，每个都要先看到 Agent 失败，并且带上评测：

| Skill | 什么时候写 |
| --- | --- |
| `catalog-entry`：加一个目录条目（风险等级、schema、处理函数、测试） | M0 里加了第二个条目之后 |
| `agent-cli-output`：输出、退出码、错误怎么写 | M0 的 CLI 写完之后，依据 [agent-cli 调研](research/agent-cli.zh-CN.md) |
| `next-ui`：界面规则 | M3 第一次做界面时，依据 [前端调研](research/frontend.zh-CN.md) |
| `run-experiment`：跑一个假设、记结果 | 跑完 H1 之后 |
