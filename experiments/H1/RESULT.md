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
