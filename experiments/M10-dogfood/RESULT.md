# M10 代用一轮：只用网页，真 Agent 做两个游戏

2026-12-05。`run.ts` 当用户：开网页、（Godot 先在插件页装插件）、新建项目选模板、在对话里选 Agent、发一句话、出现问题卡就点（有「Always allow」点它，没有点「Allow」）、做完看「Game」、点「Playtest」、看「Assets」。每一步计时、截图。全在系统临时目录，Codex 用临时 `CODEX_HOME`（只复制 `auth.json`），Godot 用自己的 HOME；跑完删掉，Claude Code 的会话记录也删了。截图和对话在 `raw/`（不提交）。

| | Claude Code + Phaser | Codex + Godot |
| --- | --- | --- |
| 任务 | 中文：横版跳跃，金币、敌人、分数、重开；图用 OhMyGame 生成；做完试玩 | 英文：躲陨石，分数、Game over、R 重开；生成飞船和陨石；检查能跑 |
| 做完 | 226 秒，能玩（生成 4 张图，试玩无错） | 273 秒，能玩（生成 2 张图，Agent 自己在浏览器里验了操作、碰撞、重开） |
| 问人 | 9 次 | 1 次 |
| 网页上最后看到的 | 「Game」还是模板的蓝方块 | 「Game」空白，顶上一行红字说没有网页导出模板，要跑 `omg …` |

## 卡住的地方，按影响排

1. **「Game」不跟着文件变。** 两次都是：Agent 做完，游戏面板还是一开始的样子（Phaser 是模板，Godot 是第一次构建失败后的空白），要自己点刷新才看到新游戏；Godot 的那次刷新也没用，因为出错的是项目一打开时那次 `preview`，页面不会再要。人会以为 Agent 什么都没做。
2. **Godot 的网页导出模板要在终端里装。** 出错文字让人跑 `omg godot templates`，只用网页的人做不到；Codex 绕了约 2 分钟：试玩失败、下模板、再失败（见第 8 条）、自己跑 `godot --export-release`、最后把模板从插件文件夹复制到 Godot 的文件夹里（出了项目）。模板只有约 18 MB、来自官方发布，没理由让人或 Agent 去管。
3. **Claude Code 每条 shell 命令都问。** 9 次里 8 次是 Claude Code 自己的权限：`omg` 本来不用问，但它把 `omg` 放进了 `cd … &&`、`S=…;`、`for` 循环里，规则就不认了；其余是用 python、`sips` 裁图缩图，用 `sed`、python 改代码。人得一直守着。
4. **一轮的「改了哪些文件」里全是 Godot 的缓存。** 「18 files changed」大半是 `.godot/` 下的文件；撤销会连缓存一起放回去。
5. **试玩把正常的 Godot 游戏报成「1 error」**：`GET /index.wasm: net::ERR_ABORTED`。截图里游戏在跑；这是加载时被取消的请求，不是加载失败。Agent 和人都会去追一个不存在的问题。
6. **不花钱的生成也问一次。** Codex Image「No extra cost」，两次对话都各问了一次（有「Always allow」，之后不再问）。一次对话一次，可以接受：先不改。
7. **Codex Image 不收 16:9**，Claude Code 第一次背景图失败，改 3:2 重来。报错说清楚了，Agent 自己绕过去了：先不改。

不是产品的问题：脚本里给 Godot 的包装把 HOME 写死了，盖掉了插件为模板设的 HOME，第 2 条里「下了模板还失败」是它造成的；已改成只在 HOME 是本人的时候才换。

## 先修的

第 1–5 条，在任务 2 里一条一个提交，修完重走对应的一步。

## 修完重走（同一天）

两组按同样的话重跑：

| | Claude Code + Phaser | Codex + Godot |
| --- | --- | --- |
| 做完 | 247 秒，试玩三轮、自己修了两个问题 | 211 秒（原 273） |
| 问人 | 1 次（原 9），是生成图片那次 | 1 次，同上 |
| 网页上最后看到的 | 「Game」是新游戏（狐狸、金币、甲虫） | 「Game」是新游戏，「Playtest」无错（原「1 error」） |
| 改了的文件 | 10 | 9（原 18，没有 `.godot/` 了） |

Godot 的网页导出模板由导出自己下（Codex 没再碰模板）。Claude Code 改用 `omg image cutout --trim` 裁图，不再用 python、`sips`、`sed`。第 6、7 条还在，影响小，先不改。
