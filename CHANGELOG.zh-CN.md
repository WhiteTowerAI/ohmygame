# 更新日志

这里记录从 `0.0.0-beta.6` 起每个版本用户可见的变化，更早版本见
[CHANGELOG.md](CHANGELOG.md) 或 [GitHub Releases](https://github.com/WhiteTowerAI/ohmygame/releases)。

## [0.0.0-beta.6.6] - 2027-01-01

### 重点更新

- **桌面端多窗口协作**：支持以对等窗口并行打开多个项目或页面（`⇧⌘N` / `Ctrl+Shift+N`），并支持智能复用与更精简的导航菜单。
- **插件动态模型与自定义端点**：支持从 OpenRouter 等插件实时刷新模型目录、配置自托管插件端点，并在侧边栏与首页置顶插件应用。
- **HTML 预览、发布海报与项目用量**：在文件面板直接预览独立 HTML 页面，发布游戏时导出可分享海报，并按项目查看 Token 用量。
- **多支付方式订阅与更新抢先看**：在统一的方案弹窗中支持多种预付与续费支付方式，并在安装可用更新前抢先查看更新日志。
- **技能工坊、Unity 技能与插件体验升级**：支持双语技能 README 预览、按日期发布技能版本、随包内置 Unity 工作流技能，以及统一的插件分类体系。

### 新增

- 为桌面端新增对等式多窗口支持（`⇧⌘N` / `Ctrl+Shift+N`、窗口级联定位、动态系统窗口标题与已有项目窗口自动复用），并精简导航菜单。
  ([#2215](https://github.com/WhiteTowerAI/ohmygame/pull/2215) by @dogxii)
- 新增基于 Schema 的插件动态模型发现（`modelSource`、`omg plugin refresh-models`）、插件页面同步（`omg.openPage`、`omg.openSettings`、`secret.changed`）、可选插件密钥以及用户自定义插件端点（`omg plugin endpoint`）。
  ([#2227](https://github.com/WhiteTowerAI/ohmygame/pull/2227) by @dogxii)
- 在侧边栏中独立分区展示插件应用并支持拖拽排序与置顶，优化首页应用卡片，并在「我的」视图中拆分工作室与本地链接文件夹、展示实时运行状态。
  ([#2222](https://github.com/WhiteTowerAI/ohmygame/pull/2222), [#2221](https://github.com/WhiteTowerAI/ohmygame/pull/2221) by @dogxii)
- 在统一的订阅方案弹窗中支持多种预付与续费结账方式，并在发布弹窗新增可导出 PNG 的游戏发布海报页签。
  ([#2220](https://github.com/WhiteTowerAI/ohmygame/pull/2220), [#2198](https://github.com/WhiteTowerAI/ohmygame/pull/2198) by @dogxii)
- 支持在文件面板直接预览独立 HTML 文档与在对话中右键操作文件，新增按项目统计用量（`omg chat usage --project`）与项目设置页签，并在 Unity 插件中随包内置 `unity-game` 项目工作流技能。
  ([#2208](https://github.com/WhiteTowerAI/ohmygame/pull/2208), [#2206](https://github.com/WhiteTowerAI/ohmygame/pull/2206), [#2231](https://github.com/WhiteTowerAI/ohmygame/pull/2231) by @dogxii)
- 支持在安装可用更新前拉取并查看对应版本的更新日志（`omg release notes --include-available` 与「设置 › 关于」）。
  ([#2186](https://github.com/WhiteTowerAI/ohmygame/pull/2186) by @xinyang6879)
- 为技能发布新增按日期命名的 GitHub Release（`YYYY.MM.DD`）与可选 `displayVersion`，在技能工坊默认预览本地化 README 并支持切换文档，将项目顶栏插件提示升级为胶囊入口并自动标星示例插件，并在对话输入框上方新增克制的 GitHub Star 提示条。
  ([#2204](https://github.com/WhiteTowerAI/ohmygame/pull/2204), [#2203](https://github.com/WhiteTowerAI/ohmygame/pull/2203), [#2188](https://github.com/WhiteTowerAI/ohmygame/pull/2188), [#2193](https://github.com/WhiteTowerAI/ohmygame/pull/2193), [#2197](https://github.com/WhiteTowerAI/ohmygame/pull/2197) by @dogxii)

### 变更

- 在协议、发现页、编写规范、校验与发布流程中统一 15 项插件分类体系，将模型网关从发现页媒体子筛选中分离，并完善「新版本变化」重点更新文案规范。
  ([#2196](https://github.com/WhiteTowerAI/ohmygame/pull/2196), [#2207](https://github.com/WhiteTowerAI/ohmygame/pull/2207), [#2200](https://github.com/WhiteTowerAI/ohmygame/pull/2200) by @dogxii)

### 修复

- 在导入项目弹窗中明确分离源路径与目标路径并加固原生路径选择器，允许 `omg new` 同时传入 `kind=web` 与 `--template`，并通过共享终端行流统一清除构建与终端输出中的 ANSI 转义符与敏感凭据。
  ([#2243](https://github.com/WhiteTowerAI/ohmygame/pull/2243), [#2229](https://github.com/WhiteTowerAI/ohmygame/pull/2229), [#2230](https://github.com/WhiteTowerAI/ohmygame/pull/2230) by @dogxii)
- 通过按任务隔离的发送受理与空 SSE 刷新修复对话延迟发送恢复问题，支持 Unicode 及紧邻中日韩字符的 `@` 提及检索，消除发送与排队期间思考强度的闪烁，在画布任务全生命周期发送 `canvas.changed` 并防连点，为媒体下载分配独立 5 分钟超时预算并细分流式错误类型。
  ([#2235](https://github.com/WhiteTowerAI/ohmygame/pull/2235), [#2218](https://github.com/WhiteTowerAI/ohmygame/pull/2218), [#2190](https://github.com/WhiteTowerAI/ohmygame/pull/2190), [#2234](https://github.com/WhiteTowerAI/ohmygame/pull/2234), [#2233](https://github.com/WhiteTowerAI/ohmygame/pull/2233) by @dogxii)
- 准确识别 NewAPI / 中转服务的端点类型并加固自定义服务商，通过 `/v1/skill-cover` 提供本地技能封面并统一 `SkillTile` 卡片，修复方案弹窗状态文案与 WebKit 悬停箭头重绘异常，并加固 GitHub Star 提示生命周期。
  ([#2217](https://github.com/WhiteTowerAI/ohmygame/pull/2217), [#2213](https://github.com/WhiteTowerAI/ohmygame/pull/2213), [#2199](https://github.com/WhiteTowerAI/ohmygame/pull/2199), [#2228](https://github.com/WhiteTowerAI/ohmygame/pull/2228), [#2226](https://github.com/WhiteTowerAI/ohmygame/pull/2226) by @dogxii)
- Windows 后台启动引擎改用 `CREATE_NO_WINDOW` 替代 `DETACHED_PROCESS` 避免闪黑窗，并保护 NSIS 更新期间的打包引擎启动流程。
  ([#2192](https://github.com/WhiteTowerAI/ohmygame/pull/2192) by @ShiYioo, [#2194](https://github.com/WhiteTowerAI/ohmygame/pull/2194) by @dogxii)
- 加固按 origin 绑定的插件端点凭据、动态模型默认值剥离、已修改官方插件升级版本号、非破坏性导入回滚与并发分享绑定锁、桌面多窗口级联/通知/重启处理、技能工坊冲突文案以及非 ASCII 路径下的 `X-OMG-Cwd` 请求头编码。
  ([#2244](https://github.com/WhiteTowerAI/ohmygame/pull/2244) by @dogxii)

## [0.0.0-beta.6.5] - 2026-12-30

### 重点更新

- **可折叠对话侧边栏**：在项目内随时展开或收起对话侧边栏，流畅切换、搜索、重命名、导出和归档对话。
- **音频波形与媒体预览**：在画布与素材面板拖动波形试听音频，支持代码与 Markdown 看图及更顺手的 3D 检视。
- **全新 TapTap 开发者插件**：在工作区内完成上架检查、预检与提交审核，同步升级 TapTap 制造插件。
- **画布、对话与桌面端更流畅**：减少素材加载和切换对话时的卡顿，整体响应更轻快流畅。
- **插件内联设置与 GitHub 登录恢复**：在插件详情页直接打开设置，市场遇到 GitHub 限流时可就地完成授权。

### 新增

- 新增独立的 **TapTap** 开发者插件（集成 `@taptap/cli` 就绪度检查、提审预检与提交审核），并将 **TapTap 制造**升级至 `@taptap/maker-mcp` 以打通商店提审交接。
  ([#2180](https://github.com/WhiteTowerAI/ohmygame/pull/2180) by @dogxii)
- 新增可折叠的项目对话侧边栏，支持在工作区内直接切换、搜索、重命名、导出与归档对话。
  ([#2178](https://github.com/WhiteTowerAI/ohmygame/pull/2178) by @dogxii)
- 在插件详情页中直接展示插件设置页、新增受保护的外链打开能力（`omg.openUrl`），并将插件星标数直链至对应 GitHub 仓库。
  ([#2177](https://github.com/WhiteTowerAI/ohmygame/pull/2177), [#2172](https://github.com/WhiteTowerAI/ohmygame/pull/2172) by @dogxii)
- 全新设计画布与工作区音频波形播放器，支持空格播放快捷键并优化音频弹窗与画布视频控制条。
  ([#2160](https://github.com/WhiteTowerAI/ohmygame/pull/2160), [#2163](https://github.com/WhiteTowerAI/ohmygame/pull/2163) by @dogxii)
- 新增代码面板图片预览器与共享图片右键菜单、画布模型图标与参考媒体预览，以及 3D 预览平移、快捷键、真暂停与检视控制。
  ([#2158](https://github.com/WhiteTowerAI/ohmygame/pull/2158), [#2135](https://github.com/WhiteTowerAI/ohmygame/pull/2135), [#2133](https://github.com/WhiteTowerAI/ohmygame/pull/2133) by @dogxii)
- 统一技能视觉标识、技能工坊图标归属以及内置技能编写指南。
  ([#2162](https://github.com/WhiteTowerAI/ohmygame/pull/2162) by @dogxii)
- 在插件与技能模块检测 GitHub API 速率限制，并提供内联 GitHub 授权登录恢复。
  ([#2057](https://github.com/WhiteTowerAI/ohmygame/pull/2057) by @ShiYioo)

### 变更

- 全面优化引擎、桌面壳、前端界面与画布性能：消除热路径冗余磁盘 I/O 与序列化、桌面截屏后台化与系统主题原生读取、隔离高频 UI 与画布节点状态、合并 SSE 重载并按需拆分工坊与视频模块包体。
  ([#2168](https://github.com/WhiteTowerAI/ohmygame/pull/2168), [#2167](https://github.com/WhiteTowerAI/ohmygame/pull/2167), [#2169](https://github.com/WhiteTowerAI/ohmygame/pull/2169) by @dogxii, [#2142](https://github.com/WhiteTowerAI/ohmygame/pull/2142) by @felinae-john)
- 精细化订阅方案卡片、额度进度条与服务商模型界面，并补充 CLI 实时交互提示流文档。
  ([#2143](https://github.com/WhiteTowerAI/ohmygame/pull/2143) by @dogxii, [#2099](https://github.com/WhiteTowerAI/ohmygame/pull/2099) by @jsdhwfmax)

### 修复

- 消除画布素材与画板加载卡顿及 3D 位图内存泄漏，校验画布必填参数，准确分类音频对话模型，重命名画布文档节点时同步重命名底层文件，并加固音频播放器焦点框、拖拽与解码稳定性。
  ([#2179](https://github.com/WhiteTowerAI/ohmygame/pull/2179), [#2174](https://github.com/WhiteTowerAI/ohmygame/pull/2174), [#2164](https://github.com/WhiteTowerAI/ohmygame/pull/2164) by @dogxii, [#2097](https://github.com/WhiteTowerAI/ohmygame/pull/2097) by @JayChauhan2)
- 通过共享 SWR 缓存消除切换对话时的加载闪烁，对分支对话用量去重并加固轮次计费与活跃耗时统计，修复已发送消息编辑中的输入法（IME）损坏及同类输入守卫，并支持从代码和设计面板在灯箱中查看 Markdown 图片。
  ([#2159](https://github.com/WhiteTowerAI/ohmygame/pull/2159), [#2170](https://github.com/WhiteTowerAI/ohmygame/pull/2170), [#2161](https://github.com/WhiteTowerAI/ohmygame/pull/2161), [#2165](https://github.com/WhiteTowerAI/ohmygame/pull/2165) by @dogxii)
- 改为根据引擎响应头而非 `location.hostname` 判定本机管理权限，在模型选择器中隐藏已禁用 Agent，解包 OpenCode ACP CodeMode 工具调用，在插件进度中完整保留长 OAuth 链接与提示标记，并修复 Antigravity 恢复已下线模型会话的问题。
  ([#2157](https://github.com/WhiteTowerAI/ohmygame/pull/2157), [#2156](https://github.com/WhiteTowerAI/ohmygame/pull/2156), [#2155](https://github.com/WhiteTowerAI/ohmygame/pull/2155), [#2153](https://github.com/WhiteTowerAI/ohmygame/pull/2153) by @ShiYioo, [#2146](https://github.com/WhiteTowerAI/ohmygame/pull/2146) by @felinae-john)
- 加固 Antigravity 生图隔离、推理强度回退与错误处理，限制已取消插件进程存活并自动对账孤儿画布任务，防止预览构建与重载自触发死循环，校验技能发现页合法分类，尊重社区页面聚焦缓存并节流额度刷新，并修复 Godot 沙盒导出、TapTap 鉴权/计划及多项发版前边界问题。
  ([#2136](https://github.com/WhiteTowerAI/ohmygame/pull/2136), [#2144](https://github.com/WhiteTowerAI/ohmygame/pull/2144), [#2141](https://github.com/WhiteTowerAI/ohmygame/pull/2141), [#2176](https://github.com/WhiteTowerAI/ohmygame/pull/2176), [#2175](https://github.com/WhiteTowerAI/ohmygame/pull/2175), [#2181](https://github.com/WhiteTowerAI/ohmygame/pull/2181) by @dogxii)
- 在 Godot 无头导出报空配置错误时自动下载 Web 模板，并修复 Unity WebGL 跳过缺失场景、解析 NUnit 失败块消息与格式化非零测试退出汇总。
  ([#2166](https://github.com/WhiteTowerAI/ohmygame/pull/2166) by @xinyang6879, [#2139](https://github.com/WhiteTowerAI/ohmygame/pull/2139), [#2138](https://github.com/WhiteTowerAI/ohmygame/pull/2138), [#2137](https://github.com/WhiteTowerAI/ohmygame/pull/2137) by @sangcodex)

## [0.0.0-beta.6.4] - 2026-12-27

### 重点更新

- **首页、技能与插件页焕新**：从首页快捷入口直接开始创作，在技能页浏览双语 README，在全新插件工作区管理插件。
- **跨项目 Agent 委派**：经你确认后，Agent 可向其他项目派发子对话协同开发，并实时显示进度。
- **导出对话记录**：从对话菜单将任意对话导出为脱敏的 Markdown 或 JSON，方便分享。
- **Galgame、Voxa3D 与 8 款焕新示例**：新增官方 Galgame 插件与 Voxa3D 3D 生成服务，并上线 8 款焕新可玩示例游戏。
- **默认开启后台自动更新**：新版本会在后台静默下载，退出应用时自动完成安装。

### 新增

- 全面改版**首页**（新增直达快捷创建栏、精选货架与更新抽屉）、**技能**页（按学科分组、支持读取双语市场 README 与可调分栏阅读器）及**插件**工作区、详情弹窗与安装流程。
  ([#2069](https://github.com/WhiteTowerAI/ohmygame/pull/2069), [#2065](https://github.com/WhiteTowerAI/ohmygame/pull/2065), [#2072](https://github.com/WhiteTowerAI/ohmygame/pull/2072), [#2042](https://github.com/WhiteTowerAI/ohmygame/pull/2042) by @dogxii)
- 新增跨项目 Agent 任务委派（`omg chat delegate` / `omg chat delegates`），支持人工确认、子对话可见性与实时进度展示。
  ([#2104](https://github.com/WhiteTowerAI/ohmygame/pull/2104) by @dogxii)
- 支持从对话界面或 `omg chat export` 将对话记录导出为脱敏的 Markdown 或 JSON。
  ([#2032](https://github.com/WhiteTowerAI/ohmygame/pull/2032) by @dogxii)
- 支持在预览面板直接打开项目内的 HTML 页面，并在对话回复中识别与跳转本地开发链接。
  ([#2106](https://github.com/WhiteTowerAI/ohmygame/pull/2106) by @dogxii)
- 新增 `omg open --app`，支持以独立 Chromium 应用窗口打开 OhMyGame。
  ([#2073](https://github.com/WhiteTowerAI/ohmygame/pull/2073) by @dogxii)
- 新增官方 **Galgame** 插件、内置 **Voxa3D** 3D 服务商插件、插件 `web.match` 路由能力（并将 Cocos Creator 限定至 3.x），并同步上线 8 款全新可玩 Web 示例游戏。
  ([#1998](https://github.com/WhiteTowerAI/ohmygame/pull/1998), [#1970](https://github.com/WhiteTowerAI/ohmygame/pull/1970), [#2041](https://github.com/WhiteTowerAI/ohmygame/pull/2041), [#1794](https://github.com/WhiteTowerAI/ohmygame/pull/1794) by @xinyang6879)
- 在「我的游戏」中展示异常部署提醒，并支持对异常已发布游戏一键确认下架。
  ([#2026](https://github.com/WhiteTowerAI/ohmygame/pull/2026) by @xinyang6879, [#2053](https://github.com/WhiteTowerAI/ohmygame/pull/2053), [#2063](https://github.com/WhiteTowerAI/ohmygame/pull/2063) by @dogxii)

### 变更

- 默认开启后台自动更新（`update.auto`）并加固退出时自动安装流程，统一双语更新日志与「新版本变化」弹窗体验。
  ([#2050](https://github.com/WhiteTowerAI/ohmygame/pull/2050), [#2025](https://github.com/WhiteTowerAI/ohmygame/pull/2025) by @dogxii)
- 统一订阅中转模型目录、结构化账单报错与前台刷新超时上限，修复 304 缓存与清理路径恢复逻辑。
  ([#1958](https://github.com/WhiteTowerAI/ohmygame/pull/1958), [#2092](https://github.com/WhiteTowerAI/ohmygame/pull/2092) by @dogxii)
- 重构插件清单、离线种子包校验打包、安全性与客户端安装管理流程。
  ([#2095](https://github.com/WhiteTowerAI/ohmygame/pull/2095) by @dogxii)
- 移除内置浏览器面板与 `browser_*` 入口，统一由预览面板与外部浏览器承接。
  ([#2054](https://github.com/WhiteTowerAI/ohmygame/pull/2054) by @dogxii)
- 审计并精简内置游戏制作提示词、随包技能与双语文案翻译。
  ([#2126](https://github.com/WhiteTowerAI/ohmygame/pull/2126) by @dogxii)

### 修复

- 加固跨项目委派占用锁、子 Agent 完成状态校验、按项目隔离的后台对话提醒、并发 Plan 检查点隔离与 SSE 提问监听异常隔离。
  ([#2123](https://github.com/WhiteTowerAI/ohmygame/pull/2123), [#2110](https://github.com/WhiteTowerAI/ohmygame/pull/2110), [#2107](https://github.com/WhiteTowerAI/ohmygame/pull/2107), [#2108](https://github.com/WhiteTowerAI/ohmygame/pull/2108) by @dogxii)
- 隔离各面板对话草稿并防止异步发送竞态，保持流式输出时浮层、输入与滚动稳定，约束计划卡片与问答卡片宽度，并保留 ACP 首轮对话开头的斜杠命令。
  ([#2105](https://github.com/WhiteTowerAI/ohmygame/pull/2105), [#2089](https://github.com/WhiteTowerAI/ohmygame/pull/2089), [#2045](https://github.com/WhiteTowerAI/ohmygame/pull/2045), [#2030](https://github.com/WhiteTowerAI/ohmygame/pull/2030) by @dogxii, [#2078](https://github.com/WhiteTowerAI/ohmygame/pull/2078) by @ShiYioo)
- 修复桌面端与网页端游戏视图在隐藏切回、进程崩溃或 WebGL 上下文丢失后的自动恢复，消除桌面主题外观同步竞态，屏蔽空白框架区的浏览器右键菜单，忽略非游戏文档变更触发的预览重载，并在 `pointerdown` 时稳定传递 iframe 焦点。
  ([#2124](https://github.com/WhiteTowerAI/ohmygame/pull/2124), [#2074](https://github.com/WhiteTowerAI/ohmygame/pull/2074), [#2035](https://github.com/WhiteTowerAI/ohmygame/pull/2035), [#2031](https://github.com/WhiteTowerAI/ohmygame/pull/2031) by @dogxii, [#2083](https://github.com/WhiteTowerAI/ohmygame/pull/2083) by @ShiYioo)
- 优化深色模式文字对比度、中日韩排版、滚动条、单标签栏间距、输入框模型/思考强度布局、侧栏常驻与图标缓存、素材/代码面板空态与隐藏文件切换，以及 StrictMode 下的请求合并。
  ([#2103](https://github.com/WhiteTowerAI/ohmygame/pull/2103), [#2101](https://github.com/WhiteTowerAI/ohmygame/pull/2101), [#2094](https://github.com/WhiteTowerAI/ohmygame/pull/2094), [#2076](https://github.com/WhiteTowerAI/ohmygame/pull/2076), [#2064](https://github.com/WhiteTowerAI/ohmygame/pull/2064), [#2056](https://github.com/WhiteTowerAI/ohmygame/pull/2056), [#2038](https://github.com/WhiteTowerAI/ohmygame/pull/2038), [#2034](https://github.com/WhiteTowerAI/ohmygame/pull/2034), [#2029](https://github.com/WhiteTowerAI/ohmygame/pull/2029) by @dogxii)
- 优化技能与插件分栏布局及 3:2 市场封面切换，为 3D 模型预览启用 `MeshoptDecoder` 支持压缩 GLB，修复插件发现页空态网格塌陷，并在画布新建文档选择器中保留输入的文档名。
  ([#2084](https://github.com/WhiteTowerAI/ohmygame/pull/2084), [#2071](https://github.com/WhiteTowerAI/ohmygame/pull/2071), [#2068](https://github.com/WhiteTowerAI/ohmygame/pull/2068) by @dogxii, [#2066](https://github.com/WhiteTowerAI/ohmygame/pull/2066) by @xinyang6879, [#2061](https://github.com/WhiteTowerAI/ohmygame/pull/2061), [#2051](https://github.com/WhiteTowerAI/ohmygame/pull/2051) by @ShiYioo, [#2060](https://github.com/WhiteTowerAI/ohmygame/pull/2060) by @FrancescoPazz)
- 加固游戏 SDK 认证、云存档、联机同步、游戏服务端与 Postgres 存储，避免云端 DELETE/GET 并发丢失本地存档，外部导入项目时保留 `share.json`，并规范校验服务地址与密钥。
  ([#2122](https://github.com/WhiteTowerAI/ohmygame/pull/2122), [#2059](https://github.com/WhiteTowerAI/ohmygame/pull/2059), [#2048](https://github.com/WhiteTowerAI/ohmygame/pull/2048) by @dogxii, [#2022](https://github.com/WhiteTowerAI/ohmygame/pull/2022) by @lvhaojie456, [#2043](https://github.com/WhiteTowerAI/ohmygame/pull/2043) by @xinyang6879)
- CLI 等待登录时实时显示提示文案，延长网页一次性登录码有效期至 15 分钟，切换自定义搜索服务域名时自动清理旧密钥，优化 Windows 安装包进程清理、ZIP 导入单层工作区解包、本地与官方插件并存展示，并修复录屏与上传测试竞态。
  ([#2086](https://github.com/WhiteTowerAI/ohmygame/pull/2086), [#2023](https://github.com/WhiteTowerAI/ohmygame/pull/2023), [#2021](https://github.com/WhiteTowerAI/ohmygame/pull/2021), [#2024](https://github.com/WhiteTowerAI/ohmygame/pull/2024), [#2039](https://github.com/WhiteTowerAI/ohmygame/pull/2039), [#2020](https://github.com/WhiteTowerAI/ohmygame/pull/2020) by @jsdhwfmax, [#2075](https://github.com/WhiteTowerAI/ohmygame/pull/2075), [#2062](https://github.com/WhiteTowerAI/ohmygame/pull/2062) by @dogxii, [#2019](https://github.com/WhiteTowerAI/ohmygame/pull/2019), [#2017](https://github.com/WhiteTowerAI/ohmygame/pull/2017), [#2016](https://github.com/WhiteTowerAI/ohmygame/pull/2016) by @Aden-Q)

## [0.0.0-beta.6.3] - 2026-12-22

### 重点更新

- **画布视频支持裁剪**：双击画布里的视频节点，可以直接预览和裁剪片段。
- **录屏和试玩现在带声音**：在预览面板录屏或让 Agent 试玩录制时，游戏声音会一起录下来。
- **实时查看子 Agent 进展**：Agent 派出子任务时，对话里会实时显示每一步正在做什么。
- **项目内搜索**：按 `⌘K`（Windows 为 `Ctrl+K`）可直接搜索项目里的文件、对话和面板。
- **新增多款图片、视频与音频模型**：支持 Doubao Seedream 5.5、Seedance 2.5 Flash、Seed Audio 1.5、GPT Image 2.5 Sunburst 与 Gemini Nano Banana 3。

### 新增

- 双击画布里的视频节点可直接预览和裁剪片段，画板命名、保存和生成也更稳定。
  ([#1948](https://github.com/WhiteTowerAI/ohmygame/pull/1948), [#1938](https://github.com/WhiteTowerAI/ohmygame/pull/1938) by @dogxii)
- 预览面板录屏与 Agent 试玩录制现在会同步录下游戏声音。
  ([#1926](https://github.com/WhiteTowerAI/ohmygame/pull/1926) by @dogxii)
- Agent 派出并行子任务时，对话里会实时展示每一步进展。
  ([#1988](https://github.com/WhiteTowerAI/ohmygame/pull/1988), [#1969](https://github.com/WhiteTowerAI/ohmygame/pull/1969) by @dogxii)
- Codex 支持发送 `/goal` 围绕目标持续推进，并支持响应 MCP 询问与浏览器完成指令。
  ([#1963](https://github.com/WhiteTowerAI/ohmygame/pull/1963) by @ShiYioo, [#1977](https://github.com/WhiteTowerAI/ohmygame/pull/1977) by @dogxii)
- 全局搜索（`⌘K` / `Ctrl+K`）按匹配度与最近使用排序，可直接搜索项目里的文件、对话和面板。
  ([#1964](https://github.com/WhiteTowerAI/ohmygame/pull/1964) by @ShiYioo)
- 在「在手机上玩」弹窗里可以直接扫码配对并管理局域网手机。
  ([#1972](https://github.com/WhiteTowerAI/ohmygame/pull/1972) by @dogxii)
- 浏览器面板支持上传本地文件和文件夹，试玩断言支持附带画面截图。
  ([#1976](https://github.com/WhiteTowerAI/ohmygame/pull/1976), [#1936](https://github.com/WhiteTowerAI/ohmygame/pull/1936) by @dogxii)
- 桌面端支持在系统终端中打开项目目录；侧栏右键菜单常驻「复制文件夹路径」；代码面板可按需显示隐藏或忽略的文件；媒体预览弹窗支持在文件管理器中定位文件。
  ([#1962](https://github.com/WhiteTowerAI/ohmygame/pull/1962), [#1932](https://github.com/WhiteTowerAI/ohmygame/pull/1932), [#1949](https://github.com/WhiteTowerAI/ohmygame/pull/1949), [#1945](https://github.com/WhiteTowerAI/ohmygame/pull/1945) by @dogxii)
- 新增 Doubao Seedream 5.5、Seedance 2.5 Flash、Seed Audio 1.5、GPT Image 2.5 Sunburst 与 Gemini Nano Banana 3；新增 **Bilibili Toy** 插件及 SDK Skill；服务商插件支持独立更新。
  ([#1943](https://github.com/WhiteTowerAI/ohmygame/pull/1943), [#1980](https://github.com/WhiteTowerAI/ohmygame/pull/1980), [#1942](https://github.com/WhiteTowerAI/ohmygame/pull/1942) by @dogxii)
- 首次启动引导支持分步配置本机 Agent 与可选的游戏素材模型，顶部引导条支持关闭，并新增应用内更新提示与 `omg release notes`。
  ([#1983](https://github.com/WhiteTowerAI/ohmygame/pull/1983), [#1979](https://github.com/WhiteTowerAI/ohmygame/pull/1979), [#1982](https://github.com/WhiteTowerAI/ohmygame/pull/1982) by @dogxii)
- 新增韩语文档（`README.ko.md`）。
  ([#1992](https://github.com/WhiteTowerAI/ohmygame/pull/1992) by @bonjin-app)
- 在 2026 年 12 月 22–25 日为首页和欢迎页加入圣诞帽与像素柴犬装饰。
  ([#2008](https://github.com/WhiteTowerAI/ohmygame/pull/2008) by @dogxii)

### 变更

- 降低引擎和前端基础内存占用，4K 视频播放更流畅，降低 3D 模型预览 GPU 占用，加快多人联机同步，并精简预览权限开关改为引导「在浏览器中打开」。
  ([#1954](https://github.com/WhiteTowerAI/ohmygame/pull/1954), [#1981](https://github.com/WhiteTowerAI/ohmygame/pull/1981), [#1946](https://github.com/WhiteTowerAI/ohmygame/pull/1946), [#1968](https://github.com/WhiteTowerAI/ohmygame/pull/1968) by @dogxii, [#1944](https://github.com/WhiteTowerAI/ohmygame/pull/1944) by @ShiYioo)
- 对话输入框的停止与立即发送收口到同一按钮位，错误提示改为更克制的中性样式，用量分享卡片默认展示账号信息。
  ([#1933](https://github.com/WhiteTowerAI/ohmygame/pull/1933), [#2007](https://github.com/WhiteTowerAI/ohmygame/pull/2007), [#1987](https://github.com/WhiteTowerAI/ohmygame/pull/1987) by @dogxii)
- Linux 版 `omg` CLI 改为静态构建以减少系统库兼容问题，Windows 标题栏去掉多余的前进/后退箭头与 macOS 保持一致。
  ([#1996](https://github.com/WhiteTowerAI/ohmygame/pull/1996), [#2000](https://github.com/WhiteTowerAI/ohmygame/pull/2000) by @ShiYioo)

### 修复

- 修复各 Agent 通用工具步骤名称显示不全、本地 ACP 启动诊断与会话恢复问题，以及 Codex 沙盒确认、异步提问和读取图片内联预览问题。
  ([#2001](https://github.com/WhiteTowerAI/ohmygame/pull/2001) by @ShiYioo, [#1990](https://github.com/WhiteTowerAI/ohmygame/pull/1990), [#1927](https://github.com/WhiteTowerAI/ohmygame/pull/1927), [#1935](https://github.com/WhiteTowerAI/ohmygame/pull/1935), [#1937](https://github.com/WhiteTowerAI/ohmygame/pull/1937) by @dogxii)
- 自动识别粘贴图片的实际格式，编辑历史消息时正常切换 Agent，跳过工具输出中的无效媒体路径，保持消息悬停操作可点击，并修复 Markdown 尖括号和裸链接解析。
  ([#1940](https://github.com/WhiteTowerAI/ohmygame/pull/1940), [#1961](https://github.com/WhiteTowerAI/ohmygame/pull/1961), [#1951](https://github.com/WhiteTowerAI/ohmygame/pull/1951) by @dogxii, [#1984](https://github.com/WhiteTowerAI/ohmygame/pull/1984) by @jsdhwfmax)
- 自动从过期前端资源或浏览器翻译插件改写的 DOM 中恢复，在无 `crypto.randomUUID` 环境下安全生成 ID，消除切换项目闪烁与卡片悬停抖动，Agent 运行期间延后刷新预览，并修复桌面端已读消息后红点不消失的问题。
  ([#1986](https://github.com/WhiteTowerAI/ohmygame/pull/1986) by @ShiYioo, [#1985](https://github.com/WhiteTowerAI/ohmygame/pull/1985) by @jsdhwfmax, [#1978](https://github.com/WhiteTowerAI/ohmygame/pull/1978), [#1939](https://github.com/WhiteTowerAI/ohmygame/pull/1939), [#1975](https://github.com/WhiteTowerAI/ohmygame/pull/1975) by @dogxii, [#1967](https://github.com/WhiteTowerAI/ohmygame/pull/1967) by @xinyang6879)
- 保持画布悬浮工具栏在节点上方，撤销/重做时不覆盖并发修改的参数，代码面板直接打开隐藏文件时同步刷新，并修复视频封面抽取与社区头像加载失败回退。
  ([#1965](https://github.com/WhiteTowerAI/ohmygame/pull/1965), [#2005](https://github.com/WhiteTowerAI/ohmygame/pull/2005), [#1925](https://github.com/WhiteTowerAI/ohmygame/pull/1925), [#1955](https://github.com/WhiteTowerAI/ohmygame/pull/1955) by @dogxii, [#1953](https://github.com/WhiteTowerAI/ohmygame/pull/1953) by @jsdhwfmax)
- 修复登录弹窗溢出与 OAuth 取消竞态、刷新 OhMyGame 模型时未提示报错或清理下线模型、Stripe 订阅状态对账与未完成结账提示、以及发布弹窗切屏丢草稿的问题。
  ([#2004](https://github.com/WhiteTowerAI/ohmygame/pull/2004), [#1934](https://github.com/WhiteTowerAI/ohmygame/pull/1934), [#1971](https://github.com/WhiteTowerAI/ohmygame/pull/1971) by @dogxii, [#2003](https://github.com/WhiteTowerAI/ohmygame/pull/2003) by @ShiYioo, [#1957](https://github.com/WhiteTowerAI/ohmygame/pull/1957) by @xinyang6879)
- 修复 Windows 文件锁、断连处理、临时目录清理、IPv4/IPv6 预览地址绑定、录音音频唤醒、插件包跨平台兼容、生成审批与运行中引擎遵循 `OMG_NO_BROWSER` 等问题。
  ([#1974](https://github.com/WhiteTowerAI/ohmygame/pull/1974), [#1996](https://github.com/WhiteTowerAI/ohmygame/pull/1996) by @ShiYioo, [#1952](https://github.com/WhiteTowerAI/ohmygame/pull/1952) by @jsdhwfmax, [#1947](https://github.com/WhiteTowerAI/ohmygame/pull/1947), [#1941](https://github.com/WhiteTowerAI/ohmygame/pull/1941), [#1993](https://github.com/WhiteTowerAI/ohmygame/pull/1993), [#1950](https://github.com/WhiteTowerAI/ohmygame/pull/1950), [#1989](https://github.com/WhiteTowerAI/ohmygame/pull/1989) by @dogxii)
- 修复 Godot 单次运行环境变量覆盖、Web 导出预设识别、资源导入失败未中止以及运行失败摘要丢失的问题。
  ([#1931](https://github.com/WhiteTowerAI/ohmygame/pull/1931) by @felinae-john, [#1930](https://github.com/WhiteTowerAI/ohmygame/pull/1930), [#1929](https://github.com/WhiteTowerAI/ohmygame/pull/1929), [#1928](https://github.com/WhiteTowerAI/ohmygame/pull/1928) by @sangcodex)

## [0.0.0-beta.6.2] - 2026-12-19

### 重点更新

- **技能工作室与沙盒实验室**：在独立工作室里编写和调试 Skill，实时查看 Token 占用并在沙盒中对照测试。
- **Antigravity 生图与完整 Pi 目录**：支持通过 Antigravity CLI 生图，并在服务商设置中接入完整 Pi 目录与自定义中转。
- **3D 模型后处理**：Hyper3D 支持贴图重绘，Meshy 与 Tripo 支持重绘、重拓扑、绑骨与动画。
- **画布对齐与快捷操作**：新增对齐参考线、Option/Alt 拖拽复制与端口拖放新建节点。
- **引擎断线自动恢复**：系统休眠唤醒或窗口异常后自动重连引擎，无法恢复时给出清晰提示。

### 新增

- 新增独立的技能工作室（`omg new --kind skill`、「技能 › 我的 › 用 AI 做一个」），支持在线编辑 `SKILL.md`、实时查看 Token 占用、按需全局加载、导入 `.claude/skills` 与隔离沙盒实验室；插件工作室默认仅在当前工作室生效（`omg plugin dev --studio`）。
  ([#1906](https://github.com/WhiteTowerAI/ohmygame/pull/1906), [#1903](https://github.com/WhiteTowerAI/ohmygame/pull/1903) by @dogxii)
- 支持通过 Antigravity CLI 生图（`antigravity/antigravity-image`），并降低生图等待延迟、提升 Codex Image 与 Antigravity Image 稳定性。
  ([#1907](https://github.com/WhiteTowerAI/ohmygame/pull/1907), [#1915](https://github.com/WhiteTowerAI/ohmygame/pull/1915) by @dogxii)
- 接入完整的 Pi 语言模型服务商目录（含 OAuth 与云端登录），并通过向导支持多用途自定义中转配置。
  ([#1901](https://github.com/WhiteTowerAI/ohmygame/pull/1901), [#1899](https://github.com/WhiteTowerAI/ohmygame/pull/1899) by @dogxii)
- Hyper3D 支持 3D 贴图重绘，Meshy 与 Tripo 新增贴图重绘、重拓扑、绑骨与动画等 3D 后处理能力。
  ([#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905) by @dogxii)
- 画布新增对齐参考线、端口拖放菜单、SVG 支持、Agent 来源标记、Option/Alt 拖拽复制、文本节点大窗编辑、分类型参数记忆、自动保存防抖与大文件夹拖入确认；素材页新增按来源与时间筛选。
  ([#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905), [#1914](https://github.com/WhiteTowerAI/ohmygame/pull/1914) by @dogxii)
- 支持在设置中开关匿名使用统计与脱敏崩溃上报（`telemetry.enabled`）。
  ([#1900](https://github.com/WhiteTowerAI/ohmygame/pull/1900) by @dogxii)

### 变更

- 新建对话默认采用 `auto` 权限模式，编辑文件、执行项目命令和付费生成可直接运行，公开发布等操作仍会询问确认。
  ([#1895](https://github.com/WhiteTowerAI/ohmygame/pull/1895) by @dogxii)
- 社区卡片在点赞数旁展示紧凑浏览量，并突出当前排序维度（最多浏览 / 最多点赞）。
  ([#1920](https://github.com/WhiteTowerAI/ohmygame/pull/1920) by @dogxii)
- 通过流式 ZIP 打包解压、前端按需分包、虚拟滚动文件树与画布表格、更轻量的画布渲染以及异步媒体任务防重复扣费机制，加快启动并降低大项目内存占用。
  ([#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905), [#1917](https://github.com/WhiteTowerAI/ohmygame/pull/1917) by @dogxii)

### 修复

- 系统休眠唤醒或 macOS/Windows 窗口进程异常退出后，桌面端与浏览器可自动重连恢复，无法恢复时弹出可操作的提示条。
  ([#1898](https://github.com/WhiteTowerAI/ohmygame/pull/1898), [#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905) by @dogxii)
- 从访达或资源管理器复制的文件与文件夹，在对话、画布和新建游戏弹窗中粘贴时会直接带上本机路径；复制 PNG 图片统一走同一剪贴板路径。
  ([#1911](https://github.com/WhiteTowerAI/ohmygame/pull/1911) by @ShiYioo, [#1919](https://github.com/WhiteTowerAI/ohmygame/pull/1919) by @dogxii)
- 发消息不再因模型校验卡顿，项目运行中标记与活跃对话保持同步，回到底部按钮滚动不抖动，对话内预览调用保持只读、命令扫描改为异步，旧版 ACP 模型和单轮费用正常显示。
  ([#1909](https://github.com/WhiteTowerAI/ohmygame/pull/1909), [#1910](https://github.com/WhiteTowerAI/ohmygame/pull/1910) by @ShiYioo, [#1902](https://github.com/WhiteTowerAI/ohmygame/pull/1902), [#1916](https://github.com/WhiteTowerAI/ohmygame/pull/1916), [#1918](https://github.com/WhiteTowerAI/ohmygame/pull/1918), [#1892](https://github.com/WhiteTowerAI/ohmygame/pull/1892) by @dogxii)
- 改进 Windows 程序探测、目录 JSON Schema 兼容、CLI 枚举参数解析、`tar` 输出上限、`omg play` 网络错误过滤，以及引擎下载、文件锁、文件监听与插件生命周期稳定性。
  ([#1897](https://github.com/WhiteTowerAI/ohmygame/pull/1897) by @ShiYioo, [#1890](https://github.com/WhiteTowerAI/ohmygame/pull/1890) by @senq1337, [#1891](https://github.com/WhiteTowerAI/ohmygame/pull/1891), [#1893](https://github.com/WhiteTowerAI/ohmygame/pull/1893), [#1894](https://github.com/WhiteTowerAI/ohmygame/pull/1894), [#1896](https://github.com/WhiteTowerAI/ohmygame/pull/1896), [#1908](https://github.com/WhiteTowerAI/ohmygame/pull/1908), [#1913](https://github.com/WhiteTowerAI/ohmygame/pull/1913), [#1914](https://github.com/WhiteTowerAI/ohmygame/pull/1914), [#1919](https://github.com/WhiteTowerAI/ohmygame/pull/1919), [#1921](https://github.com/WhiteTowerAI/ohmygame/pull/1921) by @dogxii)

## [0.0.0-beta.6.1] - 2026-12-17

### 重点更新

- **画布分组与音视频参考**：画布支持节点分组和重命名，支持为兼容视频模型传入音视频参考并预览 `.mov` 视频。
- **原生系统通知**：任务完成和待确认提问现已支持 macOS 与 Windows 原生系统通知。
- **macOS 自动配置 `omg` 命令**：启动应用时自动链接 `omg` 命令，并支持在菜单一键安装到系统路径。
- **GitHub 插件定时检查更新**：从 GitHub 安装的插件支持按周期自动检查新版本。

### 新增

- 画布视频生成支持向 MiniMax、OpenRouter、Seedance 等模型传入音频和视频参考，并支持正常播放预览 `.mov` 视频。
  ([#1865](https://github.com/WhiteTowerAI/ohmygame/pull/1865) by @xinyang6879, [#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)
- 画布新增分组、解组和重命名操作，拖动节点进出分组边缘时会自动扩展分组范围。
  ([#1869](https://github.com/WhiteTowerAI/ohmygame/pull/1869) by @xinyang6879)
- 从 GitHub 安装的插件支持按设定周期自动检查新版本（`plugins.refresh`），「插件 › 添加」拆分为 GitHub、本地文件夹与 ZIP 三个入口。
  ([#1872](https://github.com/WhiteTowerAI/ohmygame/pull/1872), [#1886](https://github.com/WhiteTowerAI/ohmygame/pull/1886) by @dogxii)
- 技能支持多语言显示标题与简介、发布分类及单技能封面图。
  ([#1870](https://github.com/WhiteTowerAI/ohmygame/pull/1870), [#1886](https://github.com/WhiteTowerAI/ohmygame/pull/1886) by @dogxii)
- TapTap Maker 插件暴露 MCP 资源查询（`omg taptap-maker resources` / `resource`）与构建后 Git 同步（`omg taptap-maker sync`）。
  ([#1879](https://github.com/WhiteTowerAI/ohmygame/pull/1879), [#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)

### 变更

- macOS 启动 `OhMyGame.app` 时自动在 `~/.local/bin` 链接 `omg` 和 `ohmygame`（菜单与「设置 › 外部调用」支持一键安装到 `/usr/local/bin`），并提供可复制的外部 Agent 配置提示词。
  ([#1874](https://github.com/WhiteTowerAI/ohmygame/pull/1874) by @dogxii)
- 切换项目时侧栏项目列表保持原有位置顺序不乱跳。
  ([#1868](https://github.com/WhiteTowerAI/ohmygame/pull/1868) by @dogxii)
- 对话与媒体模型选择器去掉模型名称中多余的厂商前缀。
  ([#1864](https://github.com/WhiteTowerAI/ohmygame/pull/1864) by @dogxii)
- Meshy 升级至 API v2，使用 Meshy 7 在单次任务中同时完成建模与贴图。
  ([#1664](https://github.com/WhiteTowerAI/ohmygame/pull/1664) by @ChenZiHong-Gavin, [#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)

### 修复

- 运行完成与待确认提问现已接入 macOS 与 Windows 原生系统通知，并优化 Windows 任务栏未读角标外观。
  ([#1881](https://github.com/WhiteTowerAI/ohmygame/pull/1881), [#1878](https://github.com/WhiteTowerAI/ohmygame/pull/1878), [#1877](https://github.com/WhiteTowerAI/ohmygame/pull/1877) by @dogxii)
- 细化 Windows 无边框窗口布局、滚动条与系统字体，统一滚动条占位消除页面抖动，并仅在键盘导航时显示焦点外框。
  ([#1873](https://github.com/WhiteTowerAI/ohmygame/pull/1873), [#1884](https://github.com/WhiteTowerAI/ohmygame/pull/1884), [#1871](https://github.com/WhiteTowerAI/ohmygame/pull/1871) by @dogxii)
- 事件流卡顿或页面关闭时自动断开连接，避免连接泄漏。
  ([#1866](https://github.com/WhiteTowerAI/ohmygame/pull/1866) by @ShiYioo)
- 按 `OMG_HOME` 隔离网页与局域网设备会话 Cookie，避免开发或测试实例与正式会话冲突。
  ([#1883](https://github.com/WhiteTowerAI/ohmygame/pull/1883) by @dogxii)
- 回收失败或只读对话回合产生的无引用检查点快照对象。
  ([#1876](https://github.com/WhiteTowerAI/ohmygame/pull/1876) by @dogxii)
- 在所有项目文件和文件夹创建路径统一校验 Windows 非法文件名。
  ([#1875](https://github.com/WhiteTowerAI/ohmygame/pull/1875), [#1886](https://github.com/WhiteTowerAI/ohmygame/pull/1886) by @dogxii)
- OpenRouter 生图下载外部 CDN 图片时不再附带 OpenRouter API 密钥请求头。
  ([#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)
- Windows 安装程序在安装时清理旧版 `electron-updater` 残留缓存目录。
  ([#1882](https://github.com/WhiteTowerAI/ohmygame/pull/1882) by @dogxii)

## [0.0.0-beta.6] - 2026-12-17

### 重点更新

- **一个本地引擎，处处可用**：桌面应用、浏览器、`omg` 命令行、局域网手机与外部 Agent 现已共用同一本地引擎和项目。
- **项目就是普通文件夹**：画布、设计文档与对话记录都直接保存在项目文件夹里，任何工具都能打开和备份。
- **更轻的插件与技能市场**：按项目给插件加星标启用，并一站式安装、分享或开关 Skill。
- **多 Agent 对话与内置浏览器**：对话中途可在内置 Agent、Claude Code、Codex、Antigravity 与 OpenCode 间切换，并在内置浏览器面板实时查看试玩。

### 变更

- OhMyGame 围绕单一本地引擎重构：macOS（Apple 芯片与 Intel）和 Windows 桌面应用、浏览器、`omg` 命令行、同一 Wi-Fi 下的手机及外部 Agent 均可访问同一批项目；Linux 可用 `omg open` 在浏览器打开，新版本在应用内一键重启更新。
  ([#1427](https://github.com/WhiteTowerAI/ohmygame/pull/1427), [#1710](https://github.com/WhiteTowerAI/ohmygame/pull/1710) by @dogxii)
- 项目就是普通文件夹：画布存于 `.ohmygame/canvas`，设计文档为 `docs/` 下的 Markdown 文件，对话保存在 `.ohmygame/chats`。
  ([#1427](https://github.com/WhiteTowerAI/ohmygame/pull/1427), [#1711](https://github.com/WhiteTowerAI/ohmygame/pull/1711) by @dogxii)
- 从 beta.5 迁移：beta.5.15 会自动安装此版本并带入已有项目、画布、对话、分享的游戏、密钥、服务商、MCP 服务器、技能和设置。
  ([#1472](https://github.com/WhiteTowerAI/ohmygame/pull/1472) by @dogxii)
- 新项目默认保存在用户目录下的 `Games` 文件夹（可在「设置 › 通用」修改；beta.5 设置过的目录会自动继承）。
  ([#1837](https://github.com/WhiteTowerAI/ohmygame/pull/1837), [#1844](https://github.com/WhiteTowerAI/ohmygame/pull/1844) by @dogxii)
- 从 beta.5 迁移过来的用户会收到一封来自团队的说明信。
  ([#1847](https://github.com/WhiteTowerAI/ohmygame/pull/1847) by @dogxii)

### 新增

- 对话支持内置 Agent 以及 Claude Code、Codex、Antigravity、OpenCode 等命令行 Agent，支持权限模式、Fast 速度档位及对话中途切换 Agent。
  ([#1619](https://github.com/WhiteTowerAI/ohmygame/pull/1619), [#1680](https://github.com/WhiteTowerAI/ohmygame/pull/1680), [#1722](https://github.com/WhiteTowerAI/ohmygame/pull/1722) by @dogxii)
- 在「插件 › 发现」中提供 Godot、Unity、Unreal Engine、Blender、Aseprite、Tiled 与 TapTap Maker 插件，按项目加星标启用，并支持在插件项目中编写自己的插件。
  ([#1574](https://github.com/WhiteTowerAI/ohmygame/pull/1574), [#1611](https://github.com/WhiteTowerAI/ohmygame/pull/1611), [#1661](https://github.com/WhiteTowerAI/ohmygame/pull/1661) by @dogxii)
- 支持从发现页、GitHub、本地文件夹或 ZIP 安装技能，支持检查更新、按项目开关以及全局与单项目间移动。
  ([#1577](https://github.com/WhiteTowerAI/ohmygame/pull/1577) by @dogxii)
- 新增内置浏览器面板，供 Agent 操作并实时观看。
  ([#1550](https://github.com/WhiteTowerAI/ohmygame/pull/1550) by @dogxii)
- 项目支持置顶排序、批量从文件夹和 ZIP 导入，移除时移入废纸篓。
  ([#1604](https://github.com/WhiteTowerAI/ohmygame/pull/1604), [#1683](https://github.com/WhiteTowerAI/ohmygame/pull/1683), [#1735](https://github.com/WhiteTowerAI/ohmygame/pull/1735) by @dogxii)
- 发布游戏时支持更新或重命名已发布到社区的作品。
  ([#1733](https://github.com/WhiteTowerAI/ohmygame/pull/1733) by @dogxii)
- 新增按月订阅、用量筛选与应用图标切换。
  ([#1609](https://github.com/WhiteTowerAI/ohmygame/pull/1609), [#1728](https://github.com/WhiteTowerAI/ohmygame/pull/1728), [#1636](https://github.com/WhiteTowerAI/ohmygame/pull/1636) by @dogxii)
- 内置 MiniMax（中国区）、智谱 GLM Coding Plan 与 Z.ai GLM Coding Plan 服务商。
  ([#1807](https://github.com/WhiteTowerAI/ohmygame/pull/1807) by @dogxii)

### 修复

- 修复 beta.6 审查中发现的多项对话、更新、文件保存、预览、试玩与录制问题。
  ([#1708](https://github.com/WhiteTowerAI/ohmygame/pull/1708), [#1713](https://github.com/WhiteTowerAI/ohmygame/pull/1713), [#1715](https://github.com/WhiteTowerAI/ohmygame/pull/1715) by @dogxii)
- 生成失败时在发起该任务的对话步骤中直接显示错误。
  ([#1801](https://github.com/WhiteTowerAI/ohmygame/pull/1801) by @ShiYioo)
- 从访达或资源管理器拖入的文件和文件夹在 macOS 与 Windows 上均正确带上路径，桌面应用可自动接管其他副本留下的空闲引擎。
  ([#1802](https://github.com/WhiteTowerAI/ohmygame/pull/1802), [#1797](https://github.com/WhiteTowerAI/ohmygame/pull/1797) by @dogxii)
- 修复长名称、失效图片和连续快点导致页面、菜单或弹窗错乱的问题。
  ([#1796](https://github.com/WhiteTowerAI/ohmygame/pull/1796), [#1798](https://github.com/WhiteTowerAI/ohmygame/pull/1798), [#1799](https://github.com/WhiteTowerAI/ohmygame/pull/1799) by @dogxii)
- 桌面端多次打开浏览器面板后不再卡住对话加载，关闭面板会及时释放连接。
  ([#1783](https://github.com/WhiteTowerAI/ohmygame/pull/1783) by @ShiYioo)
- Claude Code 等待重试请求时直接提示等待重试，不再一直显示「思考中」。
  ([#1790](https://github.com/WhiteTowerAI/ohmygame/pull/1790) by @ShiYioo)
- 刷新或替换自定义服务商时正确保留模型列表与隐藏模型配置。
  ([#1777](https://github.com/WhiteTowerAI/ohmygame/pull/1777), [#1778](https://github.com/WhiteTowerAI/ohmygame/pull/1778) by @sangcodex)
- 修复 Windows 上从 Codex 终端启动后的对话与生图、非 ASCII 目录与技能名、带 BOM 文件、在资源管理器中显示、取消构建、菜单快捷键及手机配对地址等问题。
  ([#1811](https://github.com/WhiteTowerAI/ohmygame/pull/1811), [#1819](https://github.com/WhiteTowerAI/ohmygame/pull/1819), [#1826](https://github.com/WhiteTowerAI/ohmygame/pull/1826), [#1830](https://github.com/WhiteTowerAI/ohmygame/pull/1830), [#1831](https://github.com/WhiteTowerAI/ohmygame/pull/1831) by @dogxii)
- 切回项目立即显示上次对话，列表不再被耗时的程序探测阻塞。
  ([#1813](https://github.com/WhiteTowerAI/ohmygame/pull/1813), [#1814](https://github.com/WhiteTowerAI/ohmygame/pull/1814) by @dogxii)
- 连续快速发送的多条消息按发送顺序依次回复。
  ([#1829](https://github.com/WhiteTowerAI/ohmygame/pull/1829) by @dogxii)
- 试玩测试明确提示总等待时长，中途停止时说明最初停止的位置。
  ([#1812](https://github.com/WhiteTowerAI/ohmygame/pull/1812) by @dogxii)
- macOS 上 Agent 启动的工具不再在程序坞里多出一个 node 图标。
  ([#1834](https://github.com/WhiteTowerAI/ohmygame/pull/1834) by @dogxii)
- 从 beta.5 迁移过来的对话以对应图标区分命令、读取与编辑步骤。
  ([#1849](https://github.com/WhiteTowerAI/ohmygame/pull/1849) by @dogxii)
- 修复 Windows 资源管理器压缩的 ZIP 中文/日文/韩文文件名、PowerShell 压缩包导入，以及文件被其他程序占用时的保存/重命名/删除提示。
  ([#1848](https://github.com/WhiteTowerAI/ohmygame/pull/1848), [#1850](https://github.com/WhiteTowerAI/ohmygame/pull/1850) by @dogxii)
- 模型选择器在 OpenCode 模型旁标出所属服务商。
  ([#1828](https://github.com/WhiteTowerAI/ohmygame/pull/1828) by @dogxii)
- 首页恢复提供 TapTap Maker 入口，Godot 模板明确提示需要 Godot 4.3 或更高版本。
  ([#1821](https://github.com/WhiteTowerAI/ohmygame/pull/1821) by @dogxii)
