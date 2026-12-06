# M35 验收：第一次用和出错的时候（2026-12-06）

计划 M35 任务 4。全部在系统临时目录里：`bun run package` 打的包，`install.sh` 装进一个空的 `HOME`，环境只有系统的 `PATH`、`OMG_KEYCHAIN=file`；Claude Code 用这台电脑上的程序（`OMG_CLAUDE`），空 `HOME` 里它没登录。对话的故障用测试入口的假 Agent（`OMG_TEST_ENTRIES=1`）。

| 步骤 | 怎么做 | 结果 |
| --- | --- | --- |
| 网页流程 | `node experiments/web-flows.ts` | 95 步全过，深色、浅色、手机；新的三步：没登录的 Agent 在输入框上面说怎么办（任务 2）、项目文件夹被删（任务 3）、键盘（任务 4：16 个页面按 Tab 走一圈，每一处都有名字、看得出焦点；从菜单开的对话框关了焦点回去） |
| N1 装完 | `sh install.sh` | 最后一行「Next: omg open」 |
| N5 没登录的 Claude Code | `omg doctor` | ✗「Claude Code isn't signed in, and Pi has no language model yet」，下面是 `claude auth login` |
| N6 没有能出图的 | `omg gen image "a frog"` | 三条路：`omg login`、`omg provider key`、装 Codex；不露 `spawn ENOENT` |
| F6 没设过的设置 | `omg config get network.proxy` | 「network.proxy is not set (omg config set network.proxy <value>)」，退出码 0 |
| F1 代理连不上 | 设 `http://127.0.0.1:9`，`omg update --check` | 「Couldn't reach https://github.com: fetch failed. Requests go through the proxy http://127.0.0.1:9; check it in Settings › Network.」 |
| F4 对话文件只读 | `chmod 444` 对话文件后 `omg chat send` | 「Can't write .ohmygame/chats/<id>.jsonl: there's no permission. Check that the folder isn't read-only, then try again.」；改回来再发就回复，没重启 |
| F2 回复到一半关引擎 | `omg chat send "slow please"`，再排一条，`omg stop` | 对话里一条说明：「OhMyGame closed during this reply; send again to carry on. Not sent before OhMyGame closed: "then this".」；排着的那条在命令行说「OhMyGame stopped before this finished…」 |
| F3 文件夹被删 | 网页流程 | 只显示一处「This project's folder is gone」+ 路径 +「Back to projects」「Remove from list」 |

## 遇到的

- **从菜单开的对话框关了焦点丢了**：对话框里的输入框用 `autoFocus`，它在对话框记下「从哪里打开的」之前就拿了焦点，关的时候焦点回不去（落到页面上）。去掉 8 个对话框里的 `autoFocus`（对话框自己聚焦第一个输入框，名字照样选中）；登录对话框原来自己写的，没有 Tab 圈住、关了不回去，改用同一个 `useModal`。
- **两处没有名字**：项目页侧栏的账户按钮（收起时只有头像）、设置 › 外观里调侧栏顺序的每一行。**两处看不出焦点**：主题的方块（只有和悬停一样的细边）、游戏画面。
- **文件夹被删时多一个提示**：「设计」面板在画布变了时重读，文件夹没了读不到，弹一个「No such folder」的提示，盖在「文件夹不见了」上面。现在先重读项目列表，文件夹没了就不弹。
- **引擎关时命令行只说「Job … was cancelled」**：改成说 OhMyGame 在它做完前停了、开了再跑。回复中的那条有时连接先断，命令行说的是「Lost the engine's answer」，对话里的说明照样有。
- 代理那句前面少一个句号，补上。

## 清理

引擎停了；临时目录删了。
