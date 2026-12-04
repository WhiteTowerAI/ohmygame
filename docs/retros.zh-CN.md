# 里程碑回顾

每个里程碑做完时按 [evolution](evolution.zh-CN.md) 第 2 节回顾一次，最新的在上面。

## M2（2026-12-04）

- **被纠正的**：没有。
- **重复做了两次的**：把一批截图拼成一张对照图（H5、H1 第二轮各手拼一次）。已写成 `experiments/sheet.ts`，用 `omg play` 自己渲染，临时目录用完即删。
- **出的问题和处理**：
  - 假的旧 daemon 又一次和真的不一样：真的旧版建项目时会写 `ohmygame.json`，假的不写，`--save-as` 的测试因此先失败。M1 也是这个教训（`/health` 要 token）。犯了两次，就要改成强制手段：M3 加一个对真旧版跑同一套场景的冒烟脚本，桥接有改动时跑。
  - 无头 shell 在 Mac 上默认用软件渲染 WebGL，3D 游戏只有 2.6 fps，点击还会超时；单元测试里的小页面看不出来，用真游戏测（H5）才发现。改为 macOS 上用 Metal。教训：试玩这类功能要拿真内容量，不能只靠测试页。
  - 一步点不到就整次失败、没有截图：Agent 最需要截图的时候反而拿不到。改成跳过剩下的步骤、照常返回报告。
  - 示例仓库 550 MB，sparse clone 在慢网上失败；改用 GitHub API 逐个文件下载，跳过 101 MB 素材的那个游戏。
  - H1 的 `run.ts` 没删自己的临时目录，9 个留在系统临时目录里；已删，脚本也改成跑完就删。
- **决定**：已记进 [decisions](decisions.md)（试玩用 GPU、引擎自己管项目、`--save-as`）。
- **Skill**：两处改动都有失败在先。H5 里盲点坐标点不到按钮，于是 Skill 教按文字点击、调 `--settle`。H1 第一轮所有人手动复制文件，于是教 `--save-as`。
  H1 第二轮显示，试玩钩子只能靠 Skill 教：有 Skill 6/6 加了，没有 0/3。
- **H5**：修了三处后成立，见 [experiments/H5](../experiments/H5/RESULT.md)。**H1 第二轮**：9 次都自己试玩，有一次靠试玩找到并修了真 bug，见 [experiments/H1](../experiments/H1/RESULT.md)。

## M1（2026-12-04）

- **被纠正的**：没有。
- **重复做了两次的**：在临时目录里起引擎、手动跑命令、最后清理。H1 的 `run.ts` 已经把这件事脚本化；以后真机验证也用它的做法（系统临时目录，不在仓库里）。
- **出的问题和处理**：
  - 假的旧 daemon 和真的不一样：真的连 `/health` 都要 token。假的已经改成一样。教训：替身要照着真东西的契约写，写完先对真东西跑一次。
  - `cargo test` 不会重新编译 debug 二进制，用旧二进制测 `setup` 时，HOME 指向临时目录，旧程序在那里起了一个引擎，目录删掉后成了孤儿进程。已写进 `AGENTS.md` 的 Checks。
  - 第一次 Codex 跑在本仓库里面，跑去读计划、跑仓库检查，那次作废；`run.ts` 改为在系统临时目录工作。
- **决定**：已记进 [decisions](decisions.md)。
- **Skill**：H1 看到了失败（一张张等生成），所以 Skill 加了并行生成的说明。开发用的 Skill（`catalog-entry` 等）还没看到 Agent 失败，继续不写。
- **H1**：成立，见 [experiments/H1](../experiments/H1/RESULT.md)。最强的信号是试玩，排进 M2。

## M0（2026-12-04）

- **被纠正的**：没有。
- **重复做了两次的**：没有。在端到端测试里手动跑 CLI 只做了一次，先不写脚本。
- **出的问题和处理**：
  - 全局 `--json`（输出）和条目的 `--json <对象>`（输入）撞名：改成 `--json` 只管输出，`--input` 接 JSON；引擎注册条目时拒绝占用全局参数名的属性。属于设计漏洞，已经由引擎的检查强制，不用再记规则。
  - `status`、`stop` 把自己也算进运行中的任务：给条目传 `jobId`。
  - Bun 隔离安装下测试直接 import `typebox` 失败；macOS 临时目录的软链接让路径比较失败。两条都会再绊到人，写进了 `AGENTS.md` 的 Checks。
- **决定**：已记进 [decisions](decisions.md)。
- **Skill**：`agent-cli-output` 和 `catalog-entry` 按规则要先看到失败。M1 加第一批真条目（`gen`、`models`）时，先让一个没有 Skill 的 Agent 去加一个条目，记下它错在哪里，再决定写不写。
- **H3**：命令行部分成立（热 2 ms，冷 184 ms），见 [experiments/H3](../experiments/H3/RESULT.md)。
