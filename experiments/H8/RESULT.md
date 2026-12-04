# H8：桌面壳可以很薄

日期：2026-12-04 · M5 · 复现：`cargo build --manifest-path crates/omg/Cargo.toml && node experiments/H8/run.ts`
（在系统临时目录里搭壳、测量，做完删掉）

## 结论

**H8 成立，选 Tauri 2。** 旧版 preload 的 98 个方法里，只有 23 个还得留在壳里：起引擎、窗口和菜单、菜单栏图标、
选文件夹、通知、壳自己的更新。其余的要么已经在引擎里，要么浏览器本来就会，要么不要了。剩下这些用 Tauri 写，
估计 500–800 行 Rust，远低于 2,000 行。旧版桌面层是 7,974 行（不算测试）。

最小的壳打开同一个游戏预览，两者一样快（230 ms 左右）。Tauri 的壳 5 MB，内存 163 MB；Electron 289 MB，
内存 345 MB。Next 已经带了一份 Node 给引擎（H6），Electron 等于再带一份 Chromium 加 Node。Tauri 还是 Rust，
和 `omg` 一样，起引擎、找引擎的代码可以共用。

**代价是游戏在壳里跑在 WebKit 上**（macOS 的 WKWebView，Linux 的 WebKitGTK），而 `omg play` 用 Chromium。
网页界面在 WebKit 里没有问题（截图见下）；iPhone 本来就是 WebKit，这套界面早就要在 WebKit 里能用。
壳里保留「在浏览器里打开」，游戏行为以 Chromium 试玩为准。要是 WebKit 和 Chromium 的差别真成了问题，
壳很薄，可以改成用系统 Chrome 的 `--app` 窗口打开同一个地址，壳的其他部分不动。

## 数据

M4 Mac mini，macOS 15，5 次取中位数。页面是 `omg preview` 给的模板游戏。「打开到加载完」是从启动进程到页面
load 事件；内存是加载后 3 秒：Electron 用 `app.getAppMetrics()` 加总它所有进程，Tauri 是它自己的进程加上
这次新出现的 WebKit 进程。

|  | Electron 44.9.0（旧版用的） | Tauri 2.12 |
| --- | --- | --- |
| 壳的大小 | 289.2 MB（Electron.app） | 5.2 MB（release，strip、LTO） |
| 构建 | 21 s（装 npm 包，有缓存） | 578 s（第一次编译所有 crate；之后增量） |
| 打开到加载完 | 234 ms | 228 ms |
| 加载后 3 秒的内存 | 345 MB | 163 MB |

两个壳都带菜单栏图标（Electron 的 `Tray`、Tauri 的 `TrayIconBuilder`），都能正常显示。

参考：装好的旧版 OhMyGame.app 649 MB。

网页界面在 WebKit 里：Playwright 的 WebKit（2370 版，Safari 27.2 内核）打开项目列表和项目页，亮色、暗色各一张，
没有页面错误，也没有控制台错误。游戏预览在 iframe 里照常运行。

| | 亮色 | 暗色 |
| --- | --- | --- |
| 项目列表 | ![](screens/webkit-projects-light.png) | ![](screens/webkit-projects-dark.png) |
| 项目页 | ![](screens/webkit-project-light.png) | ![](screens/webkit-project-dark.png) |

## 98 个方法去哪了

旧版 `src/desktop/preload.cts` 暴露给网页的 98 个方法（79 个 IPC 通道）：

| 去处 | 数量 | 是什么 |
| --- | ---: | --- |
| **留在壳里** | 23 | 引擎的状态和重启（3）、外观（1）、缩放（2）、重启应用（1）、关窗后留在后台（2，即菜单栏图标）、把窗口拿到前面（1）、菜单文字（1）、选文件夹（2）、拖进来的文件的路径（1）、通知权限和打开系统设置（3）、壳自己的更新（6） |
| **引擎里（catalog 条目，手机和命令行也能用）** | 33 | 登录回调和打开外部链接（6，M4 已做）、用量数据开关（3）、不让电脑睡（1，`caffeinate`/`systemd-inhibit`）、用编辑器打开文件和列出编辑器（2）、在 Finder 里显示（4）、移除项目（1）、日志目录和导出诊断（2）、下载服务文件（1）、录屏（4，Playwright 录视频）、Agent 试玩的状态（3）、通知偏好、已读和点开去哪（6） |
| **浏览器本来就会** | 17 | 游戏预览和播放器（10，iframe + CSS 滤镜）、社区游戏窗口（4，打开链接）、截取页面（1）、剪贴板（2，Clipboard API） |
| **不要了** | 25 | 内置浏览器面板（15，Agent 用 `omg play`，人用自己的浏览器）、GPU 回退（2，Electron 专有）、关窗前确认（2，引擎独立运行，关窗不停任务）、Windows 窗口按钮（5，Windows 不在 M5 里）、素材库嵌入（1，素材库已删） |

旧版要这么多 IPC，是因为游戏、内置浏览器、录屏、试玩都由 Electron 主进程管（BrowserView、`webContents`）。
Next 里这些归引擎（Playwright）或者就是网页里的 iframe，壳只剩操作系统才给的东西。

## 没测的

- Linux 的 WebKitGTK：WebGL 性能和兼容性比 macOS 的 WKWebView 弱，3D 游戏在 Linux 壳里可能不如在浏览器里。
  Linux 上先用命令行加浏览器，壳的 Linux 版等真机验证。
- 打包成 `.app`/`.dmg`、签名、公证、自动更新：任务 6 之后。没打包时 WebKit 把数据存在
  `~/Library/{Caches,WebKit}/<程序名>`，实验结束会删掉。
- WKWebView 里 WebGL 的帧率：模板游戏是 2D canvas，没测 3D。
