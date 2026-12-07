# M32 验收：干净目录里从零走一遍（2026-12-06）

计划 M32 任务 8。全部在系统临时目录里：`HOME` 是一个空文件夹，`PATH` 只有系统目录和装好的 `omg`，环境里的 `ANTHROPIC_*`、`OPENAI_*`、`CLAUDE*`、`OMG_*` 都拿掉；登录和云端是 `test/fakes.ts` 的假服务。Claude Code、Codex 用这台电脑上的（经 `OMG_CLAUDE`、`OMG_CODEX` 指过去，用人自己的登录）。

| 步骤 | 命令 | 结果 |
| --- | --- | --- |
| 打包 | `bun run package --out <临时>` | 11 秒；自检（`omg play`、status、config、new、网页、Pi）都过；`omg-darwin-arm64.tar.gz` 49.5 MB，解开 180 MB |
| 装 | `OMG_DOWNLOAD_URL=<临时> OMG_INSTALL_DIR=… OMG_BIN_DIR=… sh install.sh` | 「Installed omg 0.1.0-next」，`omg --version` 对 |
| 检查 | `omg doctor` | 7 项全 ✓（引擎、Agents：Claude Code、Codex、Pi，试玩的浏览器、插件、局域网、账号没登录、更新），0.9 秒 |
| 新项目 | `omg new dodge --kind web` | Canvas 2D 起点 |
| 真 Claude Code 做游戏 | `omg chat send "Make a tiny dodge game …" --agent claude --model haiku` | 45 秒后转成后台任务，`omg job wait` 等完：Claude Code 2.1.337 写了 `index.html`，自己用 `omg play` 试玩两次，发现结束字被方块盖住，自己改了再试；192.9k token 进（165k 缓存）、3.4k 出，按 API 价 0.24 美元 |
| 自己试玩 | `omg play --step "hold ArrowLeft 800" --step "wait 1500" --step shot` | 没有错误，状态 `{"state":"play","score":3,…}`，截图里方块在落、玩家在左下 |
| 生成一张图 | `omg gen image "a small round green slime …"` | Codex Image（Codex 0.172.0，用 Codex 的登录），1536 × 1024 透明 PNG，进 `.ohmygame/media/codex/` |
| 登录、发布 | `omg login pat@example.com`、`--code`、`omg share --yes` | 假云端里 `game-1` 上架、一个版本；`omg community` 列出「dodge by Pat Example」 |
| 网页 | 装好的引擎打开项目页 | 对话（回复、改动、token）和游戏都在，深色、浅色、窄屏截图看过 |
| 网页流程 | `node experiments/web-flows.ts`（任务 5 时，97a5c46；之后只改了文档） | 87 步全过，深色、浅色、手机 |

## 遇到的

- 第一次生成图失败：「sandbox-exec: execvp() of '~/.local/bin/codex' failed」。是验收脚本自己的包装把 Codex 经 `~/.local/bin` 的链接启动；引擎本来就会把链接换成真文件（`codex-image.ts`，同样的原因），包装改成真文件就好了。另外，在受沙箱限制的终端里起的引擎，它起的 Codex 也开不了自己的沙箱；人平常的终端没有这个问题。
- 窄窗口里左栏还在、标签被截：左栏只在页面以窄屏打开时默认收起（手机就是），把电脑上的窗口拉窄不会收；和旧版一样，不改。

## 清理

引擎停了，假服务停了；Claude Code 在 `~/.claude/projects` 留下的这次临时目录的记录、试 Codex 时在 `~/.codex/sessions` 留下的一份都删了；临时目录删了。
