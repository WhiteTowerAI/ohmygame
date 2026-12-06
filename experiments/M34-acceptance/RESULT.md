# M34 验收：不挡日常的差距（2026-12-06）

计划 M34 任务 6。全部在系统临时目录里：`OMG_HOME` 是临时文件夹，`OMG_KEYCHAIN=file`，环境里的 `ANTHROPIC_*`、`OPENAI_*`、`CLAUDE*` 都拿掉；Claude Code 用这台电脑上的（人自己的登录）。

| 步骤 | 怎么做 | 结果 |
| --- | --- | --- |
| 网页流程 | `node experiments/web-flows.ts` | 92 步全过，深色、浅色、手机；新加的每样各一步：图片查看器、裁剪、宫格切分（任务 2）；人玩时录屏，带声音轨（任务 3）；「设计」面板读、大纲、设主、引文、引用发送、分栏编辑、画布星标、右键风格技能（任务 4）；「我的」、立即试用进已有项目和新建项目，新项目的「设计」是空的样子（任务 5） |
| 主设计文档，真 Claude Code | `omg new`；`canvas import` 一份 `design.md` 成文档（飞船叫 Cinder Wasp，正好 4 条命），设成主的，删掉根目录那份；`omg chat send --agent claude --model haiku` 问飞船叫什么、几条命 | Agent 收到「主设计文档是……」的一句，自己跑 `omg canvas documents --main`，答「Cinder Wasp，正好 4 条命」；79.8k token 进，按 API 价 0.12 美元 |
| 存成风格技能，真 Claude Code | 画布上一张 64×64 的条纹图（#2b1d3a、#f2a65a）；`omg chat send --skill --style --board … --nodes …` | Agent 要跑一段 `python3 -I` 读像素，先问；同意后存成 `.agents/skills/two-tone-stripe-style/`：`SKILL.md` 写着两个颜色、8px 网格、平涂硬边，带可直接用的提示词，说每次生成带上 `--images reference-art.png`；图片复制进了 Skill 文件夹。165.5k token 进（159.7k 缓存），0.12 美元 |

## 遇到的

- **新游戏项目只剩对话**：新项目照旧版沿用最近用过的布局，拿掉插件面板。最近用过的是插件项目时，中间区只有插件面板，拿掉就空了：在插件项目里待过再新建游戏，打开没有「游戏」和「画布」。改成最近的布局带插件面板时用默认布局（`loadLayout`）；网页流程的「试一试 › 新建项目」一步看着新项目是「游戏」「画布」。
- 风格技能那一步 Claude Code 要跑 Python 读像素，照对话的确认走，`omg chat answer` 同意后接着做；这是 Agent 自己的做法，不是 Next 要的。

## 清理

引擎停了；Claude Code 在 `~/.claude/projects` 留下的这次临时目录的记录删了；临时目录删了。
