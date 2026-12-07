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

- **能查的不写成文字**（M39，照 [poteto 的提示词](https://github.com/InDreamer/agent-text-audit-prompt)）：给 Agent 看的每条文字，重复代码和类型的删掉；能机器查的改成检查、测试，再删掉文字（例：`compat:` 过期由 `scripts/check-compat.ts` 查，测试的钥匙串和局域网地址由 `vitest.config.ts` 设）；只留检查不了的判断，写短。
- **写 Skill 之前先看到失败**：先在没有这个 Skill 的情况下让 Agent 做一遍，记下它错在哪里。不先看到失败，就不写这个 Skill，也不改它。
- **随包的文字做对照实验**：给用户 Agent 的说明、`ohmygame` Skill、条目说明，改之前和删之前用真任务比：全部、只留领域的、最少，各跑几次，盲评改动和做出来的游戏，加自动探测；先写下删的规则再跑。结果进 `experiments/`。仓库里给我自己看的文字不做（不值）。

## 4. 定期清理

每个里程碑的回顾里：被违反的规则改成强制手段；缺的规则（被纠正过还没记下的）补上；过时的删掉。Skill 超过 500 行，或者描述里开始写步骤了，就拆分或者改写。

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
