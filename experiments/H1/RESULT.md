# H1 第一轮：Agent 通过 Next 做游戏

日期：2026-12-04 · M1 · 复现：`OMG_LEGACY_ROOT=<OhMyGame 仓库> node experiments/H1/run.ts <arm>`

## 结论

**H1 第一轮成立。** 三组都在 3.5–4.5 分钟内做出能玩的网页太空射击游戏，用的是 OhMyGame 生成的图，
每组正好生成 3 张、没有重复生成、没有花冤枉钱。命令行（Claude Code）和 MCP（Codex）两条路都通。
有 Skill 的 Claude Code 比没有的少 31% 轮数、少 28% 花费。

所有人都想试玩自己的游戏，而 Next 现在没有试玩：这是 M2 无头试玩最强的需求信号。

## 设置

- 任务（`task.md`）：做一个上下视角的太空射击网页游戏，用 OhMyGame 生成飞船、敌人和背景，`index.html` + 原生 JS。
- 每组在系统临时目录里单独一个文件夹和引擎目录，不在任何 git 仓库里（第一次 Codex 跑在本仓库里面，跑去读了计划、跑了仓库检查，那次作废）。
- 生图模型：全新数据目录的默认值 Codex Image（本机 Codex CLI，不额外花钱），每张约 2 分钟。
- Claude Code 2.1.336，模型 claude-opus-5-5，`--strict-mcp-config`，只放行 `omg`、文件读写和几个 shell 命令。
- Codex codex-cli 0.172.0，`workspace-write` 沙箱，`omg mcp` 加 `default_tools_approval_mode = "approve"`。

## 数据

| 组 | 用时 | 花费 / 用量 | 轮数 | 生成 | 引擎调用失败 | 结果 |
| --- | ---: | --- | ---: | ---: | --- | --- |
| Claude Code，只有 `omg`（无 Skill） | 238 s | $0.68 | 29 | 3 | `project show`（还没 init）、`game use` | 能玩 |
| Claude Code，`omg` + Skill | 214 s | $0.49 | 20 | 3 | `assets search` | 能玩 |
| Codex，`omg mcp` + Skill | 270 s | 887k 输入（860k 命中缓存）、10k 输出 | 9 次 MCP 调用、21 条命令 | 3 | `assets search` | 能玩，界面最完整 |

截图在 `screens/`。三个页面都没有报错；Codex 那组我的通用按键脚本没触发开火，玩法没有逐项验证。

## 看到的

1. **没有 Skill 也能用。** 无 Skill 的 Claude Code 靠 `omg --help`、`omg <命令> --help` 和错误里的 `next:` 就走通了：先撞上「不是项目」，照 `next: omg init` 做了。命令行自己说清楚这件事是成立的。
2. **Skill 省的是摸索。** 有 Skill 少了 9 轮，主要省在读帮助和试错上。
3. **想并行生成。** 无 Skill 的 Claude Code 自己用后台 Bash 同时跑三张；有 Skill 的那组一张张等，每张先等满 45 秒才拿到任务号。Skill 已加上「`--wait 0` 起任务，再 `omg job wait`」。Codex 天然这样做了。
4. **都想试玩。** 无 Skill 的 Claude Code 调了 `game use`（要桌面应用，失败）；Codex 两次都花了大量步骤想在沙箱里起浏览器。已经把 `game use`、`panel screenshot` 从桥接里藏起来，M2 做 Next 自己的无头试玩。
5. **`assets search` 没有素材源就用不了**，三组里两组试了。报错已改成 Next 的说法，告诉要开素材源插件。
6. **生成的文件名取自提示词开头**（`Top-down-2D-game-sprite-of-a-sleek-playe.png`），三组都再复制成 `assets/player.png`。可以考虑生成时直接给输出路径。
7. **Codex 会自己处理图**（PIL、ffmpeg 抠背景、裁边），Claude Code 没有。两种都对，说明图片后处理（去背景、裁边、缩放）值得做成命令。

## 下一轮（M2 之后）

- 加无头试玩后重跑，看 Agent 能不能自己发现并修 bug。
- 用导入的付费模型跑一次，记真实花费。
- 每组至少跑 3 次，看方差。

# H1 第二轮：带上试玩、`--save-as`、`omg new`

日期：2026-12-04 · M2 · 同一个任务（`task.md`），每组 3 次，三组同时跑，共三批。生图模型同第一轮（Codex Image）。
多了一项：每组做完后用同一组按键统一试玩一次（`finalCheck`，截图 `final.png`）。

## 结论

**试玩成立：9 次全部自己试玩，没有一次需要提醒。** 没有 Skill 的那组也从 `omg --help` 里找到了 `omg play`。
有一次靠试玩找到真 bug（`particles is not iterable`，开局前没初始化），当场修了再试一次；
另外两次照截图修了画面（精灵画太小、抠色阈值）。9 个游戏都能玩，统一试玩都没有报错，用的都是生成的图。

`--save-as` 9 次全用上了，没人再手动复制文件。有 Skill 的两组都加了 `__OHMYGAME_PLAYTEST__`（6/6），
没 Skill 的 0/3：这个钩子只能靠 Skill 教。

## 数据

| 组（3 次） | 用时 | 花费 / 用量 | 轮数 | 生成 | 自己试玩 | 加了钩子 | 统一试玩 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code，无 Skill | 460 / 366 / 155 s，均 327 s | $1.20 / $0.64 / $0.63，均 $0.82 | 38 / 23 / 26 | 各 3 | 5 / 2 / 2 | 0/3 | 无错 |
| Claude Code + Skill | 142 / 179 / 135 s，均 152 s | $0.56 / $0.78 / $0.51，均 $0.62 | 27 / 35 / 21 | 各 3 | 2 / 1 / 1 | 3/3 | 无错 |
| Codex + `omg mcp` + Skill | 249 / 259 / 247 s，均 252 s | 990k / 762k / 1163k 输入 | — | 各 3 | 3 / 2 / 2 | 3/3 | 无错 |

截图：`screens/round2-final.png`（9 个游戏统一试玩的最后一张）。

## 看到的

1. **Skill 让 Claude Code 快了一倍多**（均 152 s 对 327 s），主要因为并行生成：有 Skill 的组用 `--wait 0` 起三个任务再等；
   无 Skill 的组想用后台 Bash（`&`）并行，被 Claude Code 的权限拦了，退回一张张等。这是实验的权限设置造成的，
   但说明并行生成应该是命令本身就会的事，不该靠 shell 技巧。
2. **没人用去背景。** 全新数据目录里 `omg image bg-models` 返回 `[]`（没有可用模型），输出也只是一个 `[]`。
   Claude Code 让模型画在纯品红或纯黑背景上，在游戏里抠色；Codex 用 ffmpeg 或 Python 抠。透明精灵是做游戏的基本需求，
   应该开箱就有。
3. **试玩的用法不一样。** Claude Code 直接读截图；Codex 先用 `sips` 把截图缩到 640 再看。无 Skill 的一组为了测试抠色的另一条路径，
   给游戏加了 `?chroma` 参数，用 `omg play --path "/?chroma"` 试，`--path` 被用上了。
4. **方差主要在没有 Skill 的组**（155–460 s）。有 Skill 的两组都稳定。
5. **`assets search` 仍然每次都被 Codex 试一下**（3/3 失败，没有素材源）。可以在没有素材源时不列出这个命令。

## 下一步（进 M3）

- 透明精灵开箱即用：本机去背景，或生成时直接要透明背景。
- 一个命令同时生成多张（或 `gen` 自己并行），不用靠 `--wait 0` 加 `job wait`。
- 没有可用的提供方时，不列出依赖它的命令（`assets search`），空结果说人话（`bg-models`）。
- 用导入的付费模型跑一次，记真实花费（第一轮留下的，还没做）。

# H1 回归（M7 任务 10）

日期：2026-12-05 · 同一个任务（`task.md`），命令行三组（`run.ts`）、对话两组（`experiments/H9/compare.ts`），各一次。生图照旧是全新数据目录默认的 Codex Image。

| 组 | M1 | M2（3 次平均） | M6 对话 | M7 | 自己试玩 | 结果 |
| --- | --- | --- | --- | --- | ---: | --- |
| Claude Code，无 Skill\* | 238 s，$0.68，29 轮 | 327 s，$0.82 | — | 133 s，$0.46，19 轮 | 2 | 能玩，无错 |
| Claude Code + Skill | 214 s，$0.49，20 轮 | 152 s，$0.62 | — | 136 s，$0.51，20 轮 | 2 | 能玩，无错 |
| Codex + `omg mcp` + Skill | 270 s，887k 输入 | 252 s，972k 输入 | — | 208 s，715k 输入（694k 命中缓存） | 2 | 能玩，无错 |
| 对话里的 Claude Code | — | — | 125–224 s | 103 s，14 步，回复 3 条 | 有\*\* | 能玩，无错 |
| 对话里的 Codex | — | — | 282 s | 201 s，1,079k 输入，20 步 | 2 | 能玩，无错 |

每组都生成了 3 张图、用了 `omg job wait` 一次等完、做出能玩的游戏，统一试玩没有报错。比 M1、M2 都快，也没变贵；对话里的比 M6 快。

\* 「无 Skill」这次不干净：本机全局的 `~/.claude/skills/ohmygame`（内容就是 Next 的 Skill，2026-12-05 01:11 出现，不是这几次实验装的，查了脚本和记录）让它也调了一次 Skill。所以它和「+ Skill」几乎一样，不能当无 Skill 的对照。没删那个文件：不是实验做的，留给维护者看。

\*\* 对话里的 Claude 用 `omg play` 试玩了（对话里问过「Run … omg play」），但那条命令和 `rm` 写在一行里，脚本按任务数没数到。

还在的问题：两次 Codex 都先调了 `assets search`，旧版素材搜索失败（旧 daemon 没配来源），它接着自己生成，不影响结果；以后 Next 的素材来源插件（pixel-sprites）接进 `assets search` 后再看。

# H1 不带旧版（M8 任务 9）

日期：2026-12-05 · 同一个任务，命令行三组、对话两组，各一次。**不设 `legacy.root`**：生图全是 Next 自己的 Codex Image（引擎用临时 `CODEX_HOME`，只放 `auth.json` 的副本）。

| 组 | M7（旧版生图） | M8（Next 生图） | 自己试玩 | 结果 |
| --- | --- | --- | ---: | --- |
| Claude Code，无 Skill | 133 s，$0.46，19 轮 | 118 s，$0.55，25 轮 | 1 | 能玩，无错 |
| Claude Code + Skill | 136 s，$0.51，20 轮 | 168 s，$0.54，23 轮 | 2 | 能玩，无错 |
| Codex + `omg mcp` + Skill | 208 s，715k 输入 | 181 s，886k 输入（866k 命中缓存） | 2 | 能玩，无错 |
| 对话里的 Claude Code | 103 s，14 步 | 143 s，20 步 | 有\* | 能玩，无错 |
| 对话里的 Codex | 201 s，20 步 | 183 s，14 步 | 2 | 能玩，无错 |

五组都生成了 3 张图并用在游戏里，统一试玩没有报错。**H1 在没有旧版的情况下做完，M8 的验证标准达到。**

看到的两处绕路，当场修了：

1. **命令行三组都先被拒了一轮**：都给了 `--aspect-ratio`，Codex Image 不收（旧版是悄悄丢掉）。各自看 `--help` 再去掉重来，多花一轮。现在 Codex Image 收 1:1、3:2、2:3（它能画的三种尺寸，写进请求里），别的比例被拒时说出能用哪几个；画布节点上它不收的比例照旧略过。修完重跑「无 Skill」：179 s，$0.60，被拒从 3 次降到 1 次（要 9:16，被告知后用了 2:3）。
2. **想把透明的精灵裁到边**：两次「无 Skill」都对 `--transparent` 的结果再跑 `omg image cutout --trim`，因为边已经透明而失败。现在 `--trim` 遇到边已透明的图就只裁剪；不带 `--trim` 时的提示也说可以用它。

\* 同 M7：对话里的 Claude 试玩命令和别的命令写在一行，脚本没数到；统一试玩照样通过。
