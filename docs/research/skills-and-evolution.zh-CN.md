# 调研：Skill 怎么写，Agent 怎么越用越好（2026-12-04）

> 来源都是在线阅读的，没有下载、安装任何第三方 Skill。这里记的是提炼出的做法；本仓库的 Skill 都是我们自己写、自己测的。

## 来源

- Anthropic 文档，[Skill authoring best practices](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices)
- Anthropic，[Equipping agents for the real world with Agent Skills](https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills)（2025-10；2025-12 成为开放标准 [agentskills.io](https://agentskills.io)）
- [anthropics/skills](https://github.com/anthropics/skills)，其中的 `skill-creator`
- [obra/superpowers](https://github.com/obra/superpowers)，其中的 `writing-skills`
- [EveryInc/compound-engineering-plugin](https://github.com/EveryInc/compound-engineering-plugin)（「compound engineering」）
- [agentic.proxify.io · self-improving loop](https://agentic.proxify.io/patterns/self-improving-loop/)
- [anthropics/claude-code#57830](https://github.com/anthropics/claude-code/issues/57830)：请求像 Hermes Agent 那样边用边改进 Skill，2026-06 以「not planned」关闭。所以 Claude Code 没有内置这种循环，要自己搭

## 一、怎么写 Skill

| 规则 | 出处 |
| --- | --- |
| `name` 最多 64 个字符，只能用小写字母、数字和连字符；`description` 最多 1,024 个字符，用第三人称写，说清楚「做什么、什么时候用」，并带上会触发它的关键词 | 官方文档 |
| **`description` 只写什么时候用，不要概括步骤**。写了步骤，Agent 会照着描述做，不去读正文 | superpowers |
| 正文少于 500 行；只写 Claude 不知道的东西（「Claude is already very smart」） | 官方文档 |
| 渐进披露：SKILL.md 是目录，引用文件只往下一层；超过 100 行的引用文件开头放目录 | 官方文档 |
| 规定的严格程度跟着操作有多容易出错走：经验判断类的给方向；容易出错的操作（迁移、发布）给出原样照抄的命令 | 官方文档 |
| 能确定执行的事交给 `scripts/`，并写明是「运行它」还是「读它」 | 官方文档、Anthropic 文章 |
| 讲清楚原因，少用全大写的 MUST、ALWAYS、NEVER。写「不要做 X」在利益冲突时反而更容易诱发 X，给一个正面的做法更有效 | skill-creator、superpowers |
| 不写叙事（「我上次是这么解决的」），不写会过时的内容；同一个东西始终用同一个词；给一个默认做法，而不是一串选项 | superpowers、官方文档 |
| 描述可以写得「强势」一点，防止该用的时候没被用上。这一条和「简洁」矛盾，靠触发测试来平衡 | skill-creator |

## 二、怎么测 Skill

- **不先看到失败，就不写 Skill。** 先在没有这个 Skill 的情况下跑一遍，看 Agent 在哪里出错，再写 Skill，然后带着它重跑，并补上 Agent 钻的空子。修改 Skill 也一样，先有失败的测试（superpowers：「NO SKILL WITHOUT A FAILING TEST FIRST」）。
- **对照着评测**（skill-creator）：
  1. 测试用的提示词放在 `evals/evals.json`；
  2. 同一轮里同时跑「带 Skill」和「基线」：新写的 Skill，基线是不带它；修改的 Skill，基线是改之前的版本；
  3. 按断言打分，每条记 `text`、`passed`、`evidence`；
  4. 汇总，再由人看。
- **触发测试**（skill-creator）：写 20 条提示词，一半应该触发、一半看起来相关但不该触发，按 60/40 分成训练集和测试集，最多改 5 轮描述，按测试集的成绩选版本。
- 官方建议至少有 3 个评测再写长文档，并且用不同大小的模型都试一遍。
- **Claude A / Claude B**：一个实例写 Skill，一个全新的实例拿真实任务去用，把观察到的问题带回给第一个实例改。

## 三、越用越好的循环：各来源都出现的 5 种机制

1. **学到的东西写进仓库里有版本的文件**（AGENTS.md、Skill、`docs/solutions/` 之类），不靠看不见的记忆；在 git 里可以审阅。
2. **捕获由「重复」或「完成」触发**，不是每件事都记：一天做两次以上就做成 Skill 或命令（proxify）；每轮工作最后一步专门沉淀（compound engineering 的 `/ce-compound`）；复杂任务做完后提炼（#57830 的提议）。
3. **改 Skill 或提示词之前，先和不改的版本对比**（superpowers 的压力测试；compound engineering 要求只改文字时附上前后对比的评测）。
4. **定期回顾**：找出被违反的规则、该有却没有的规则、过时的规则（proxify 的 `review-claudemd`，compound engineering 的 `/ce-compound-refresh`）。
5. **反复被违反的规则，从文字升级成强制手段**：hook、lint、测试（proxify、superpowers 都这么说）。

**注意**：这些来源都没有量化证明「这个循环确实让结果变好」。所以我们自己要量：用 H1 的任务集作为固定的回归评测，每次改 Skill、改 CLI 都跑一遍比较。

## 四、在 Next 里怎么用

- **开发 Next 本身**：按 [docs/evolution.zh-CN.md](../evolution.zh-CN.md) 的循环来。
- **产品层面**：`ohmygame` Skill 和 CLI 的错误提示本身就是产品的一部分，按同样的方法维护：
  - H1 的任务集是固定的评测；
  - `ohmygame feedback` 收集 Agent 卡住的命令；
  - 每个版本发布前跑一遍「带 Skill / 不带 Skill」和「新版 / 旧版」的对比。
