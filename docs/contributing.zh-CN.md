# 贡献快速指引

欢迎提交问题复现、文档改进、小修复、插件、Skill，以及实际做游戏时的反馈。
[CONTRIBUTING.md](../CONTRIBUTING.md) 是完整的贡献规范；这篇是中文入口。

## 选择任务

先搜索已有 Issue。新功能和大改动先在 Issue 里讨论清楚范围；简单修复和文档纠错可以直接发 PR。可以关注 `good first issue` 和 `help wanted` 标签，没有合适的，也可以提出你想做的改进。报 Bug 时附上 `omg doctor --bundle report.zip` 生成的报告（密钥和令牌已去掉）。

## 开始开发

日常贡献从上游 `dev` 建分支，PR 也提到 `dev`；`main` 用于维护者发版。Fork 仓库后，把下面的 `YOUR_USERNAME` 换成你的 GitHub 用户名：

```bash
git clone https://github.com/YOUR_USERNAME/ohmygame.git
cd ohmygame
git remote add upstream https://github.com/WhiteTowerAI/ohmygame.git
git fetch upstream
git switch --no-track -c fix/short-description upstream/dev
bun install --frozen-lockfile
bun run dev            # 引擎加热更新的网页，登录好打开；--desktop 在桌面壳里打开
```

需要 Git、Bun 1.4.5+、Node.js 22.18+ 和 Rust。`bun run dev` 编译命令行、用源码起引擎和网页的开发服务器，改网页自动刷新，Ctrl-C 一起停掉；改了引擎要重新跑。数据在系统临时目录的 `omg-dev` 里，跨次保留，不碰自己的 `~/.ohmygame`；要换目录就设 `OMG_HOME`。在另一个终端里调同一个引擎：设同样的 `OMG_HOME`，跑 `bun run omg <命令>`。社区直接读 OhMyGame 的云端；要登录和分享，把 [`.env.example`](../.env.example) 复制成 `.env` 填上那两个公开值，分享出去的游戏会进真的社区。Rust 的编译产物留在各自的目录里（桌面壳约 1 GB），用 `git worktree remove` 删 worktree 会一起删掉，详见 [CONTRIBUTING](../CONTRIBUTING.md#start-local-development)。

做界面和跑检查不需要账号、云端权限或模型密钥：测试用假的 Agent 和假的云端（`test/fakes.ts`）。要试真的 Agent 对话，装好并登录 Claude Code、Codex 等，或者在「设置 → 服务商」里给内置的 Pi 填一个密钥。不要把测试游戏分享到真的社区。

## 检查与 PR

改了什么就跑对应的检查，详见[验证说明](../CONTRIBUTING.md#make-and-check-your-change)：

```bash
bun run check                                     # 类型检查、lint、Rust 和 TS 测试
bun run build:web && node scripts/web-shots.ts <输出目录>   # 改了网页：看浅色、深色和手机宽度
cd sdk && bun install && bun run check            # 改了 sdk/
```

前端做的每件事都经过引擎的命令目录：新能力是 `packages/engine` 里的一个条目，命令行、网页、MCP 和 Agent 都从那里拿到；引擎的能力变了要在 `test/cli.test.ts` 里加端到端的用例。从根因直修并排查同类路径，优先用运行时与系统自带能力；优先扩展已有的测试和文档，删除测试前说明由哪个测试继续覆盖（代码与测试规则见 [AGENTS.md](../AGENTS.md)）。

每个 PR 只做一件事。分支前缀用 `feat/`、`fix/`、`docs/`、`chore/` 或 `refactor/`；PR 标题用 Conventional Commits，比如 `docs(contributing): clarify local setup`。代码、注释和提交信息用英文。

填写 PR 模板：改了什么、为什么改、怎么验证的，关联相关 Issue，记下还没做的检查；界面改动附截图。目标分支选上游的 `dev`。

[更新日志](../CHANGELOG.md)由维护者发版时统一整理，普通 PR 不用改；在 PR 描述里写清用户能感觉到的变化。

可以先发 Draft 听意见，评审中的修改继续推到同一个分支；卡住了就在 PR 里说明。

安全问题请照 [SECURITY.md](../SECURITY.md) 私下报告。贡献遵循仓库的 [Apache 2.0 许可](../LICENSE)。
