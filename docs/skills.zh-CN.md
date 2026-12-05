# Skill

Skill 是标准的 [Agent Skills](https://agentskills.io) 文件夹：一个 `SKILL.md`（开头写 `name` 和 `description`），加上它要用的文件。Next 把 Skill 交给对话里的每个 Agent（Claude Code、Codex、Pi）。来历和取舍见[旧版的技能](research/skills.zh-CN.md)。

## 装在哪

| 范围 | 文件夹 | 说明 |
| --- | --- | --- |
| 自带 | 安装包里的 `skills/ohmygame` | OhMyGame 自己的（怎么用 `omg`），每个对话都带着 |
| 插件 | 插件清单 `skills` 指的文件夹 | 插件装着就带着，卸了就走；见[插件的 Skill](plugins.zh-CN.md#skill) |
| 所有项目 | 引擎目录的 `skills/<名>/` | 每个项目的对话都带着 |
| 一个项目 | `<项目>/.agents/skills/<名>/` | 随项目进 Git 和导出 |

- 同名时项目自己的盖住给所有项目的，给所有项目的盖住插件的。
- 项目在 `ohmygame.json` 里关掉一个不是自己的 Skill：`{ "skills": { "hit-feel": false } }`。
- 项目 `.claude/skills` 里的只有 Claude Code 自己读，Next 列出来，不转给别的 Agent。

## 怎么交给 Agent

对话起 Agent 时整理一次，Agent 关了就删掉复制的那份：

- **Claude Code**：做成这个对话自己的插件 `ohmygame`，`/` 菜单里是 `/ohmygame:<名>`。
- **Codex**：复制到一个文件夹，用 `skills/extraRoots/set` 告诉它；项目的 `.agents/skills` 它自己读。
- **Pi**：每个 `--skill <文件夹>`。

## 命令

- `omg skill list`：这里的 Agent 拿到哪些 Skill，哪些被项目关掉或盖住。
- `omg skill add <来源> [--project] [--names a,b] [--replace]`：先列出要装什么、装到哪，`--yes` 才装。来源可以是：
  - 一个文件夹或 `.zip`，里面每个带 `SKILL.md` 的文件夹算一个 Skill；
  - 市场的 `发布者/名字`，连同它链接的 Skill 一起装；
  - GitHub：`owner/repo[@tag]`（市场里没有这个 id 时）、`github:owner/repo`，取最新的 Release，没有就取仓库现在的样子；或者 `https://github.com/owner/repo/tree/<分支>/<文件夹>`。
- `omg skill remove <名> [--project]`。
- `omg skill show <名> [--scope …] [--file <文件>]`：这里起作用的那个的 `SKILL.md`（或它的另一个文本文件）和文件列表。

## 技能页

侧边栏「技能」（在「插件」前面）：左边按「所有项目」、每个项目分组列出装上的 Skill，最下面折叠着插件带的和 OhMyGame 自带的；右边是选中那个的介绍（`SKILL.md`）和文件，在这台电脑上可以删除。插件带的跟着插件走，页面上只能看，「打开插件」去插件页。

不收带符号链接的 Skill；一个来源最多 50 MB、5,000 个文件。装过的来源记在引擎目录的 `skills.json` 里，读不懂时不覆盖。

## 市场

读 OhMyGame 的 Skills 市场（`skills.ohmygame.ai`，设置 `skills.url`，设成 `off` 关掉）：

- 地址指向按摘要命名的索引，核对 sha256；
- 每个 Skill 的 Release 要用市场的公钥验过签名，压缩包只能来自索引自己的主机，不跟重定向，下载后核对大小和 sha256；
- 索引存在引擎目录的 `skills-market.json` 里，半小时内不再读，读不到时用存的。
