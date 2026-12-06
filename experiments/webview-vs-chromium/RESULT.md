# 系统 WebView 和自带 Chromium（2026-12-06）

维护者问 Next 里玩游戏为什么比浏览器卡，再问桌面版该用系统 WebView 还是自带 Chromium。这里只记量到的，选哪个没定。

电脑：Apple M4，24 GB，macOS 15.6.1，外接 60 Hz 屏。两边都开同一个引擎（`OMG_HOME` 在临时目录）的同一个项目，游戏是 [`game.html`](game.html)：一个一直在画的 canvas，每秒把帧数和这一秒最慢的一帧（`performance.now()` 量的）报给本机的 [`log.mjs`](log.mjs)。

## 卡在哪

先用一个最小的 WKWebView 程序量（不是 Next）：

| 情况 | 游戏的帧数 |
| --- | --- |
| 跨源 iframe（另一个端口，Next 预览的样子），没点过 | 30 |
| 同上，在游戏里点一下或按一个键之后 | 60 |
| 同上，iframe 重新加载以后（Next 在 Agent 改完文件时会） | 又是 30，再点一下才 60 |
| 游戏自己是一个页面 | 60 |
| iframe 点过之后，外面的页面每 150 ms 忙 40 ms | 46–55，最慢一帧 40–50 ms |
| 游戏是同一个窗口里另一个 WKWebView，旁边的页面一样忙 | 60，最慢一帧 18 ms |

- WebKit 把没有交互过的跨源 iframe 压到 30 帧，没有能关掉的设置（量过 `WKPreferences._features` 里所有相关的）。
- iframe 和外面的页面在同一个进程、同一条主线程：页面一忙（对话流式输出），游戏就卡。
- `PreferPageRenderingUpdatesNear60FPSEnabled`（默认开）让 120 Hz 屏上的页面也是 60 帧；这台电脑是 60 Hz 屏，没量到 120。
- 游戏收到按键并 `preventDefault`（游戏都这样）时，WebKit 把指针藏到鼠标再动：在 `+[NSCursor setHiddenUntilMouseMoves:]` 上看到 `WebPageProxy::didReceiveEvent` 调它。Chrome 只在文字输入时藏。

## Tauri 和 Electron

[`measure.mjs`](measure.mjs) 登录、打开项目，量窗口出现的时间（[`window-of.swift`](window-of.swift)，`CGWindowListCopyWindowInfo`），20 秒后把外壳的整棵进程（WebKit 的进程按启动前后多出来的算）RSS 加起来，读游戏的报告；再让页面每 150 ms 忙 40 ms，读 8 秒。内存不算引擎（约 112 MB，两边一样）。

- **Tauri**：`apps/desktop` 的 release 构建，游戏是壳放在面板上的 WKWebView（`game_view.rs`）。
- **Electron**：44.9.0 的空壳（[`electron-main.js`](electron-main.js)）开同一个页面，游戏是页面在浏览器里的样子：iframe。

| | Tauri + WebKit，游戏单独一个视图 | Electron，游戏在 iframe |
| --- | --- | --- |
| 要多下载 | 0 | Electron 压缩包 125 MB |
| 装好多占 | 0 | 289 MB（其中 Chromium 框架 287 MB） |
| 窗口出现：第一次 / 之后 | 1.2–2.1 秒 / 0.21 秒 | 1.9 秒 / 0.22 秒 |
| 内存 | 约 330 MB：壳 136、WebKit 的 GPU 44、网络 25、页面 92、游戏 32 | 360–410 MB：主进程 138、GPU 90、网络 43、页面和游戏 137 |
| 游戏，页面不忙 | 60 帧，最慢 18 ms | 60 帧，最慢 18 ms |
| 游戏，页面忙 | 60 帧，最慢 18 ms（页面自己 49 帧，最慢 54 ms） | 60 帧，最慢 46 ms |

- Chromium 的 iframe 也和页面同一个进程（只有一个页面进程），页面忙游戏一样卡；但没有 30 帧的限制，也不藏指针。
- 「第一次」是改过程序后第一次开，系统还没缓存。
- 没量：120 Hz 屏，Windows、Linux，页面用 WebKit、游戏用 Chromium 的组合。

## CEF 的大小

[CEF 的发布列表](https://cef-builds.spotifycdn.com/index.json) 里 156.0.34 的 minimal 包：macOS arm64 101 MB，Windows 64 位 136 MB，Linux 64 位 250 MB（压缩包，含头文件）。Rust 有 `cef` crate（158）；Tauri 的 CEF 运行时 `tauri-runtime-cef` 是 3.0.0-alpha.7。

## 参考

- [OpenCode Rune](https://github.com/anomalyco/opencode-rune)：桌面版先后是 Tauri、Electron、自己的 Rust GPU 界面（Rune）；内置浏览器用的 CEF 是单独的进程（`apps/browser-engine`，`cef` 156），第一次打开浏览器面板才下载，安装包里没有。

## 清理

两个外壳、记录服务都关了，Electron 和临时目录删了。
