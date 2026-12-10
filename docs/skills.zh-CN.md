# Skill

Skill 是标准的 [Agent Skills](https://agentskills.io) 文件夹：一个 `SKILL.md`（开头写 `name` 和 `description`），加上它要用的文件。OhMyGame 把 Skill 交给对话里的每个 Agent（Claude Code、Codex、Pi）。来历和取舍见[旧版的技能](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/skills.zh-CN.md)。

## 装在哪

| 范围 | 文件夹 | 说明 |
| --- | --- | --- |
| 自带 | 安装包里的 `skills/ohmygame` | OhMyGame 自己的（怎么用 `omg`），每个对话都带着 |
| 插件 | 插件清单 `skills` 指的文件夹 | 插件装着就带着，卸了就走；见[插件的 Skill](plugins.zh-CN.md#skill) |
| 所有项目 | 引擎目录的 `skills/<名>/` | 每个项目的对话都带着 |
| 一个项目 | `<项目>/.agents/skills/<名>/` | 随项目进 Git 和导出 |

- 同名时项目自己的盖住给所有项目的，给所有项目的盖住插件的。
- 项目在 `ohmygame.json` 里关掉一个不是自己的 Skill：`{ "skills": { "hit-feel": false } }`。
- 项目 `.claude/skills` 里的只有 Claude Code 自己读，OhMyGame 列出来，不转给别的 Agent。

## 写多长

Agent 每一步都带着所有 Skill 的名字和说明，正文用到才读（量过的数见[决定](decisions.md)「Skill 的 token」）：说明写一两句、300 字符内，细节放正文和旁边的文件；只对一个游戏有用的装到项目，不给所有项目。

## 怎么交给 Agent

对话起 Agent 时整理一次，Agent 关了就删掉复制的那份：

- **Claude Code**：做成这个对话自己的插件 `ohmygame`，`/` 菜单里是 `/ohmygame:<名>`。
- **Codex**：复制到一个文件夹，用 `skills/extraRoots/set` 告诉它；项目的 `.agents/skills` 它自己读。
- **Pi**：每个 `--skill <文件夹>`。
- **ACP Agent**（Antigravity、OpenCode 等）：复制到一个文件夹，Agent 接受多个目录时用会话的 `additionalDirectories` 告诉它；第一条消息里也列出这些 Skill。

## 命令

- `omg skill list`：这里的 Agent 拿到哪些 Skill，哪些被项目关掉或盖住。
- `omg skill add <来源> [--project] [--names a,b] [--replace]`：先列出要装什么、装到哪，`--yes` 才装。来源可以是：
  - 一个文件夹或 `.zip`，里面每个带 `SKILL.md` 的文件夹算一个 Skill；
  - 市场的 `发布者/名字`，连同它链接的 Skill 一起装；
  - GitHub：`owner/repo[@tag]`（市场里没有这个 id 时）、`github:owner/repo`，取最新的 Release，没有就取仓库现在的样子；或者 `https://github.com/owner/repo/tree/<分支>/<文件夹>`。
- `omg skill remove <名> [--project]`。
- `omg skill update [名] [--project]`：检查并更新从市场安装的 Skill，若本地文件相对安装时有修改会在预览中提示。
- `omg skill enable <名> --enabled/--no-enabled`：在当前项目的 `ohmygame.json` 里开启或关闭一个共享 Skill（全局、插件或自带）。
- `omg skill open <名> [--scope …] [--plugin …]`：在系统文件管理器里打开 Skill 目录（仅本机）。
- `omg skill market [--refresh]`：市场里的 Skill 和合集，哪些装过；读不到时用存的并说明。
- `omg skill show <名> [--scope …] [--plugin …] [--file <文件>]`：这里起作用的那个的 `SKILL.md`（或它的另一个文本/图片文件）和文件列表。
- `omg skill move <名> --to global|project [--replace]`：在项目里把它的 Skill 改成给所有项目用，或反过来；装过的来源跟着走。
- `omg skill publish <名>… [--project] [--repository <仓库> --title <标题> [--description …] [--cover <图片>]]`：发布到市场，见下面「发布」。
- `omg github login [--background]`、`omg github status`、`omg github logout`：发布用的 GitHub 账号。

## 从对话存成

对话的 `/` 菜单第一项是「存成技能」（OhMyGame 自己的，不管 Agent 有没有命令）。选了输入框上出现「存成技能」标记，可以写要留下什么，空着发就是 “Save this as a Skill.”。发出去时附一段英文说明：写到 `.agents/skills/<名>/SKILL.md`，带 `name`、`description`，不写密钥和绝对路径，已有的同类 Skill 就改它。

这一轮结束后，引擎比较前后的 `.agents/skills/*/SKILL.md`，新的或改过的在对话里多一行「存成技能 X」（或「更新了技能 X」）：「查看」去技能页看它和它的文件，「给所有项目用」就是 `omg skill move X --to global`。技能页里项目的 Skill 菜单里也有「给所有项目用」。

## 技能页

侧边栏「技能」（在「插件」前面），两个页签。市场有 Skill 时先显示「发现」：

- **发现**：按分类筛的封面卡片，合集一张卡（「N 个技能」），悬停播放动图。点开在浮层里：介绍、「安装」或「安装合集」（菜单里选所有项目或一个项目）、信息（发布者、大小、有没有脚本、属于哪个合集）、会一起装上的 Skill。同名的已经在那里时先问要不要替换。连不上市场时说明，并提示可以从 GitHub 或这台电脑添加；市场关掉时说已关闭。封面只从市场自己的主机读。
- **添加**（这台电脑上）：填 GitHub 地址或文件夹、ZIP 的路径，选给所有项目还是一个项目，先列出要装的 Skill 再装。
- **已安装**：左边按「所有项目」、每个项目分组列出装上的 Skill，最下面折叠着插件带的和 OhMyGame 自带的；右边是选中那个的介绍（`SKILL.md`）和文件，在这台电脑上可以删除。插件带的跟着插件走，页面上只能看，「打开插件」去插件页。

不收带符号链接的 Skill；一个来源最多 50 MB、5,000 个文件。装过的来源记在引擎目录的 `skills.json` 里，读不懂时不覆盖。

## 市场

读 OhMyGame 的 Skills 市场（`skills.ohmygame.ai`，设置 `skills.url`，设成 `off` 关掉）：

- 地址指向按摘要命名的索引，核对 sha256；
- 每个 Skill 的 Release 要用市场的公钥验过签名，压缩包只能来自索引自己的主机，不跟重定向，下载后核对大小和 sha256；
- 索引存在引擎目录的 `skills-market.json` 里，半小时内不再读，读不到时用存的。

## 发布

照旧版的「发布到发现」：自己的 Skill（自己写的、从这台电脑的文件夹或 ZIP 装的；不是从市场、GitHub 装的）发到自己 GitHub 账号的公开仓库，市场半小时内列出来。

- **登录**：`omg github login` 用 GitHub 的设备码登录（和旧版的插件发布同一个 OAuth App，只要公开仓库权限）：给一个码，在 GitHub 页面输入。令牌和账号名存在引擎目录的机密里（钥匙串或只有自己能读的文件），不出现在输出里。GitHub 不认这个令牌时自动退出登录。
- **一个**：仓库 `<账号>/<名>`，文件放在根目录，市场 id 是 `<账号小写>/<名>`。
- **几个**：一个合集，仓库名由人起（`--repository`），每个放在 `skills/<名>/`，根目录生成 README（标题、简介、每个 Skill 一行），可以带封面（PNG、JPEG、WebP，5 MB 内）。
- 仓库加 `ohmygame-skill` 标签，发一个 Release，标签是内容的哈希：内容没变时再发什么也不做；删掉的文件从仓库里删掉，仓库里别人加的（许可证、工作流）留着。
- 发之前按市场的规则查：`SKILL.md` 的 `name` 要和文件夹同名、要有 `description`（1024 字内）、一个 Skill 最多 20 MB、5,000 个文件；链接到旁边别的 Skill 的文件时要一起发。同名仓库不是这个 Skill 的不动它。
- 是公开操作：不带 `--yes` 只说要发什么、发到哪；对话里的 Agent 调用时对话里先问人。
- **页面**：技能页「已安装」里自己的 Skill 的菜单里有「发布到发现」：没登录时先登录（显示码，「复制代码并打开 GitHub」），登录后可以勾上同一处的别的 Skill 一起发成合集。

只用假 GitHub 测（`OMG_GITHUB_API`、`OMG_GITHUB_LOGIN` 指过去），没有对真 GitHub 发过。
