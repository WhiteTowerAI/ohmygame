# 里程碑回顾

每个里程碑做完时按 [evolution](evolution.zh-CN.md) 第 2 节回顾一次，最新的在上面。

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
