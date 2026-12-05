# 旧版的技能

M27 任务 1。读的是旧版（`~/Git/ohmygame`，只读，2026-12-05 的 dev）的 `docs/skills-plan.zh-CN.md`、`docs/skills-community-plan.zh-CN.md`、`docs/skills.md`、`src/daemon/skill-market.ts`、`src/daemon/agent-runtimes/skills.ts`、`project-skills.ts`、`claude-code.ts`、`codex-server-pool.ts` 和 `src/shared/skills.ts`。

## Skill 是什么

- 就是标准的 [Agent Skills](https://agentskills.io) 文件夹：`SKILL.md` 带 `name`、`description`，`name` 和文件夹名一样，最多 64 个小写字母、数字、`-`。
- 旧版只多读三样，都可以没有：`README.md`（给人看的页面）、`cover.*`（封面）、`preview/`（README 用的媒体）。交给 Agent 时不复制封面和 `preview/`。
- `SKILL.md` 的 `metadata` 里能写 `ohmygame-project-types`（只在这些种类的项目里加载）和 `ohmygame-categories`（市场的分类）。

## 装在哪

| 范围 | 文件夹 | 谁读 |
| --- | --- | --- |
| 所有项目 | `<数据目录>/skill-library/skills/<名>/` | 旧版在每次对话开始时交给 Agent |
| 一个项目 | `<项目>/.agents/skills/<名>/` | Pi、Codex 自己读；Claude Code 由旧版交给它 |

- 项目在 `ohmygame.json` 里关掉一个全局 Skill：`{ "skills": { "hit-feel": false } }`。项目自己有同名的，全局的不加载。
- 来源记在 `sources.json`（`version: 2`）：GitHub、文件夹、ZIP、市场（`{ type: "market", id, version }`），还有文件的哈希，用来判断「本地改过」，改过的不自动更新。
- 插件带的 Skill 跟着插件开关，在技能页只读，折叠在最下面。

## 怎么交给 Agent

对话开始时，把要用的 Skill 复制到这个对话自己的文件夹（不跟符号链接，同名的留第一个）：

- **Claude Code**：做成一个临时插件，`--plugin-dir <文件夹> --add-dir <文件夹>`；Claude Code 自己只读项目的 `.claude/skills`。
- **Codex**：app-server 的 `skills/extraRoots/set`；项目的 `.agents/skills` 它自己读。
- **Pi**：`--skill <文件夹>`（Next 现在就这样给它 `ohmygame` 和项目的 Skill）。

## 装

- 来源：GitHub 地址（仓库、文件夹或 `/blob/…/SKILL.md`）、本机文件夹、ZIP、市场。一个来源可以有好几个 Skill，列出来让人选。
- 最多 50 MB、5,000 个文件，不收符号链接。
- 同名时问「替换」，或装成 `<名>-<发布者>`，`SKILL.md` 和互相的链接一起改。

## 市场

- 索引：`https://skills.ohmygame.ai/skills/v2/index.json`（`schemaVersion: 2`），有分类、发布者（GitHub 头像）、合集和 Skill。
- 每个 Skill 是一个 ZIP，带 `release: { id, version, url, size, sha256, key, signature }`：
  - `version` 是内容哈希的前 16 位；
  - 签名签的是 `ohmygame-skill-release:2\n<id>\n<version>\n<sha256>`，key 是 `ohmygame-skills-1`（Ed25519，公钥在 `skill-market.ts` 里）；
  - 索引本身不签名，所以下载不跟重定向，ZIP 只能在索引自己的主机上。
- id 是 `发布者/名字`：官方仓库 `WhiteTowerAI/ohmygame-skills` 的发布者是 `ohmygame`；社区的是任何带 `ohmygame-skill` 标签的公开仓库的最新 Release，发布者是仓库拥有者。同名的都收录。
- 索引存一份，先显示存的，半小时读一次；读不到时说明显示的是存的。

## 页面

- 侧边栏「技能」（英文 Skills），在「插件」前面。
- 「发现」：合集的宽卡片在上（标「N 个 Skill」），下面是封面网格，按分类筛，悬停播放动图。点开是浮层，可以用 ← → 翻。
- 详情：左边大预览加缩略图条，下面「介绍 / 文件」两个页签；右边名称、描述、「安装到…」（这个项目 / 所有项目 / 选别的项目）、信息行（来源、更新时间、大小、有没有脚本）、标签。
- 「已安装」：按「所有项目 / 每个项目」分组，每行一个小图标，「⋯」菜单里有改范围、在文件夹中显示、删除；插件带的折叠在最下面。
- 「添加」菜单：从 GitHub、从这台电脑（文件夹或 ZIP）、用 AI 做一个。

## 存成 Skill

- 不加新接口：在项目的对话里发一条带「存成技能」标签的消息，标签里是给 Agent 的英文写法说明（文件夹和名字规则、`SKILL.md`、`assets/`、`README.md`、封面、不写密钥和绝对路径、写完说名字）。
- Agent 写进这个项目的 `.agents/skills/<名>/`；要给所有项目，在技能页改范围。
- 入口：`/` 菜单「存成技能」、画布选中图片右键「存成风格技能」、技能页「用 AI 做一个」。
- 这一轮跑完，旧版比较前后的 Skill，提示「已存成技能 X」。

## 发布

「发布到发现」复用插件的 GitHub 登录（设备码，OAuth App，`public_repo`）：

- 建 `<login>/<名字>` 仓库，加 `ohmygame-skill` 标签，提交文件，发 Release。
- Release 的标签是内容哈希，内容没变时再发一次什么也不做。
- 选了几个时，由人给仓库起名，Skill 放在 `skills/<名>/` 下，生成根目录的 README，这个仓库就是一个合集。

## Next 怎么做

- **范围和位置照旧版**：
  - 全局的装在引擎目录的 `skills/<名>/`，来源记在 `skills.json`；
  - 项目的装在 `.agents/skills/<名>/`；
  - `ohmygame.json` 的 `skills` 关掉全局的。
- **交给 Agent 照旧版**：每次起 Agent 时整理一次，Claude Code 用临时插件，Codex 用 `skills/extraRoots/set`，Pi 用 `--skill`。自带的 `ohmygame` Skill 也走这条路：现在只有 Pi 每次都带着它，Claude Code、Codex 的对话里只有 MCP 和一段说明，要 `omg setup` 写进项目才有这个 Skill。`omg setup` 仍然给不经 Next 起的 Agent 用。
- **引擎条目**：`omg skill list|show|add|remove|move|publish` 和 `omg skill market`。界面只用这些。
- **市场**：直接读旧版的 v2 索引，用同一个公钥验签、核 sha256。地址是设置 `skills.url`，空着就关掉；测试用假市场。读索引是公开的只读请求，不碰云端的写接口。
- **GitHub**：和插件一样走 `OMG_GITHUB_API` 下载；发布要 GitHub 登录。Next 还没有 GitHub 登录，任务 8 先只做到「建仓库、发 Release」的条目，用假 GitHub 测，真发布交给维护者。
- **存成 Skill**：照旧版的标签加英文说明，Next 的对话已经能带上下文（点选元素就是这样），加一种。
- **页面**：照旧版的技能页和类名，用复制脚本搬样式。
- **先不做**：
  - 预装的 Studio 合集（旧版 PR 5）：Next 自带 `ohmygame` 一个，够用了再说；
  - 画布右键「存成风格技能」：等画布的右键菜单；
  - `ohmygame-project-types`：Next 的项目不记种类（2026-12-05 的决定），这个字段先忽略。
