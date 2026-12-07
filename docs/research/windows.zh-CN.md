# Windows 要做什么

M33 任务 3（2026-12-06）。不做 Windows 版，只查清楚：Next 现在哪些在 Windows 上现成能用、哪些要改、要多久，给维护者定要不要做。这台电脑是 Mac，下面都是读代码和各家文档得出的，**没有在 Windows 上跑过一次**。

## 旧版是怎么做的

旧版（`origin/dev`）有 Windows 版：electron-builder 打 NSIS 安装包（中英文两种安装界面，卸载不删数据），CI 在 `windows-latest` 上跑测试（分三片，最慢的一项），代码里 30 个文件、67 处 `win32` 判断（托盘、关窗行为、路径）。安装包**没有签名**（`electron-builder.yml` 里没有 Windows 的签名配置），用户第一次打开会看到 SmartScreen 的提示。

## Next 各部分

| 部分 | 现在 | 在 Windows 上 | 要做的 |
| --- | --- | --- | --- |
| 引擎（Node） | 纯 Node，HTTP 加端口 | 大体能跑：路径用 `path.join`、`path.delimiter`；`process.kill` 的 SIGTERM 在 Windows 上直接结束进程（没有「先礼后兵」，影响不大） | 查一遍按 `/` 拆路径的地方（`packages/engine/src` 里约 50 处 `"/"` 的比较或拆分，多数是项目内的相对路径，要逐个看）；`mode: 0o700` 在 Windows 上被忽略，引擎目录在用户目录下，可以接受 |
| `omg`（Rust） | `#[cfg(unix)]` 两处：后台起引擎时的进程组、`omg serve` 的 `exec` | 已经有 `cfg(not(unix))` 的退路；后台起引擎要加 `CREATE_NEW_PROCESS_GROUP` 和 `DETACHED_PROCESS`，否则关掉终端会带走引擎 | 小改；在 Windows 上编一次、跑一遍 `cli.test.ts` |
| 找 Agent 的程序 | `findProgram` 按名字在 PATH 里找 | **找不到**：Windows 上是 `claude.exe`（原生安装）或 `claude.cmd`、`codex.cmd`（npm 装的）；`.cmd` 要经 shell 才能起（Node 18.20、20.12 之后不让直接 spawn `.bat`、`.cmd`）。`project/edit.ts` 已经照这个处理了编辑器 | `findProgram` 按 `PATHEXT` 找；`.cmd` 的用 `shell: true` 起并且自己转义参数，或者找到 npm 包里的 `.js` 直接用 Node 跑；分享时跑的 `npm` 同样 |
| Claude Code | stream-json 驱动 | Claude Code 原生支持 Windows（`install.ps1`，引擎里已经写好了 Windows 的安装命令）；它的 Bash 工具要 Git for Windows | doctor 检查 Git Bash 在不在；真机验一轮 |
| Codex | app-server 驱动 | Codex CLI 有 Windows 版，沙箱在 Windows 上是另一套（实验中），也可以在 WSL 里用 | 真机验 app-server 和 Codex Image；沙箱不可用时它会怎么问，要看 |
| Pi | 随包带，Next 的 Node 起 | Node 程序，应当能跑；Pi 的 bash 工具在 Windows 上要 Git Bash | 同上 |
| 钥匙串 | macOS `security`、Linux `secret-tool`，别的放文件 | Windows 落到文件（`<home>/` 下），能用但不如系统的安全 | 加一个 Windows 凭据管理器的实现（PowerShell 的 `CredentialManager` 或一个小的原生模块）；先用文件也行 |
| 试玩的浏览器 | Playwright 的 `chrome-headless-shell` | `preview/browser.ts` 已经认 Windows 的路径和 `.exe`；GPU 参数只给 macOS | 真机验 `omg play` 和录屏 |
| 打开文件夹、浏览器、编辑器 | `open`、`xdg-open` | 已经写了 `explorer`、`cmd /c start`、`.cmd` 编辑器 | 真机验 |
| 保持唤醒 | 只有 Mac（`caffeinate`） | 设置里不显示 | 可以用 `SetThreadExecutionState`，不急 |
| 插件 | 子进程加 Node 的权限模型；`programs` 找程序 | 权限模型在 Windows 上可用；`programs.find` 只按名字找，同样要 `PATHEXT`；Godot、Blender、Unity、Unreal 插件的默认位置都写的是 macOS 和 Linux 的 | 每个引擎类插件补 Windows 的安装位置（`Program Files`、Epic 和 Unity Hub 的目录），各自真机验 |
| 导入旧版 | `import-settings.ts` 已经认 `%APPDATA%` | 能用 | — |
| 安装 | `install.sh`（POSIX sh） | 不能用 | 写 `install.ps1`：下载 zip、核对 SHA-256、解到 `%LOCALAPPDATA%\omg`、把 `bin` 加进用户的 PATH；`omg update` 换文件时 Windows 不让覆盖正在跑的 `.exe`，要先改名再换 |
| 打包和发布 | `scripts/package.ts`（`.exe` 后缀已经有），release 四个平台 | 缺 `windows-x64`（和 `windows-arm64`） | release 加 `windows-latest`；包是 zip 不是 tar.gz（`install.ps1` 好解） |
| 桌面壳 | Tauri 266 行，一处 `cfg(target_os = "macos")` | Tauri 用 WebView2，Windows 11 自带 | 编一次；壳里的引擎启动和关窗照 macOS 的走一遍 |
| 签名 | macOS 的 Developer ID 和公证接好了 | 没签名的 `.exe` 和安装脚本会被 SmartScreen 拦一下（能点「仍要运行」），一些公司电脑直接不让跑 | 买代码签名证书，或用 Azure Trusted Signing（按月付费，要公司验证）；旧版也没签，可以先不签 |
| 测试和 CI | CI 只有 macOS、Linux | 测试里 10 个文件、30 处用 `#!/bin/sh` 写假程序（假 Claude Code、假 Codex、假浏览器等），Windows 上不能直接跑 | 假程序改成 `.cmd` 或 Node 脚本加一个起法；CI 加 `windows-latest`（旧版的经验：最慢，要分片） |

## 要多久

按上表，我估：

1. **能装、能开、能用 Claude Code 做游戏**（引擎和 `omg` 的小改、`findProgram`、`install.ps1`、release 加 Windows、在 Windows 上跑通测试）：一个里程碑，大头在测试的假程序和 CI。
2. **和 Mac 差不多**（Codex、钥匙串、引擎类插件的 Windows 路径、桌面壳、保持唤醒）：再一个里程碑，每个插件都要真机验。
3. **签名**：看维护者要不要花钱、要不要公司验证；旧版没签也发了。

两个里程碑里能验的只有 CI 上的自动测试；Agent、插件、桌面壳要一台真的 Windows 电脑，维护者或者别人来走真机清单。

## 我的建议

**先不做**，等这两件事有一件成立再排：

- 维护者自用、发布以后，旧版的 Windows 用户真的要换过来（看旧版的使用数据，或者有人问）；
- 有一台能长期用的 Windows 电脑（实体机或云上的），能让我在上面跑测试和真机验。

做的话按上面第 1 步先排一个里程碑，第 2 步看第 1 步用下来再定；Windows 用户在那之前留在旧版（评估里已经这样写了）。
