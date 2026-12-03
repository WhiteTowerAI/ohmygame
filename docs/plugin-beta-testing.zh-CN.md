# Beta Plugin 手动验收

本清单包含[媒体插件与迁移验收](#媒体插件与迁移验收)，以及 Cocos Creator、微信小游戏、
抖音小游戏、Unity、Unreal Engine、Aseprite、Tiled 的真实工作流。下文 7 个引擎/工具插件
均默认关闭，卡片显示 Beta。
包结构、自动测试或 MCP 连接通过，均不代表下面的真实闭环已经通过。
本轮交付时，这 7 项真实闭环均待人工验收。

## 开始前

1. 使用包含这些插件的开发版本。已安装的旧版 App 不会读取 Git 目录里的新插件。
   在该分支的仓库目录，按 [贡献指南](../CONTRIBUTING.md#start-local-development)
   准备 Node.js 22.19+、Bun 1.4.5+，执行 `bun install --frozen-lockfile`，再运行
   `bun run dev:desktop`。为游戏对话连接一个可用语言模型。
2. 在首页左侧的 Plugins（插件）确认 7 张卡片均有 Beta 标签、初始为关闭。
   每轮只打开要测的插件；重启后应保留你的开关选择。
   Aseprite、Tiled 可用于 General、Web Game、Godot、Asset Canvas；其余 5 个
   本轮用于 General。使用已有项目时，关联源码目录，而不是生成的发布目录。
3. 使用可丢弃的测试项目或有版本备份的副本，记录工具的完整版本号。
   引擎/小游戏项目使用 General 并关闭 Web 预览；Web 导出完成后再按需配置浏览器预览。
   插件不会安装引擎、激活许可证或代替你登录平台。
4. 在对话里明确当前项目的绝对路径。下文提示词保持英文，可直接复制。
   没有相关工具或账号时，记录“未测”及缺少的前置条件。

共同检查：对话应识别正确项目；不得自行升级引擎、改其他 AI 编辑器配置，或将
“本地构建/预览”变成上传、提审、正式发布。源文件和产物位置应明确，失败时应
提供真实日志和下一步，而不是凭进程启动就报告成功。

## 1. Cocos Creator

**准备：** 安装一个 Creator 3.8 LTS 版本，用它创建或打开一个简单 2D 测试项目。
启用 Cocos Creator。首轮先测 Web，随后用同一份源码测微信和抖音。

**发送：**

```text
Use this Cocos Creator project and its matching installed editor. Add a visible
tap counter with a reset button to a test scene. Save the scene, build a Web
preview with Creator's own build tools, and report the editor version, build
configuration, output directory, and actual diagnostics. Do not upload anything.
```

**亲自操作：** 在 Creator 打开该场景；运行后点击 3 次、重置，再点击 1 次。
打开生成的 Web 版本重复同样的操作；关闭并重开源码场景。

**通过标准：** 编辑器和 Web 产物都依次显示 3、0、1；无相关编译/运行错误；
场景和组件引用重开后仍在；构建确实使用匹配的 Creator，而非另一个 `cocos-cli`。
保留构建日志、产物路径和运行截图。

## 2. 微信小游戏

**准备：** 上述 Cocos 项目，微信开发者工具、可访问的小游戏 AppID，以及可扫码预览的
微信设备。普通微信聊天 App 不能代替开发者工具。同时启用 Cocos Creator、微信小游戏。

**发送：**

```text
Export this Cocos game for WeChat Mini Games using the existing platform
integration. Preserve the source project and AppID. Check the generated game
directory and prepare a WeChat DevTools preview. Add local persistence for the
tap count and provide simulator and device checks. Do not upload a test version,
submit for review, or publish.
```

**亲自操作：** 将生成目录导入微信开发者工具，确认 AppID、运行目标与控制台；
点击计数、退出并重进，确认计数恢复。扫码到手机，重复点击、重置、退出重进，
切后台再回前台。记录机型、系统和微信版本。若游戏用到音频/联网，单独验证这些流程。

**通过标准：** 模拟器和真机均正常运行，触摸、存储恢复与重置正确；没有通过关闭
域名/基础库检查来掩盖真机故障；未自行上传、提审或发布。仅有 Web 截图不能算通过。

**可选上传验收：** 另发明确指令，指定 AppID、版本号、描述和产物目录，要求只上传
测试版本；在平台后台确认该版本。保存返回结果，不需要进行审核或正式发布。

## 3. 抖音小游戏

**准备：** 同一个 Cocos 源项目，官方抖音游戏开发者工具、可访问的游戏 AppID 和
可预览的抖音设备。同时启用 Cocos Creator、抖音小游戏。

**发送：**

```text
Export this Cocos game for Douyin Mini Games using the matching engine adapter.
Keep the WeChat output separate. Check game.json, project.config.json, resource
paths, and the AppID, then prepare a developer-tool and device preview. Preserve
the tap counter, reset, and local persistence. Do not upload a test version,
submit for review, or publish.
```

**亲自操作：** 导入抖音构建目录，在开发者工具与真机上重复微信验收中的计数、重置、
重进和前后台操作；查看日志，确认源项目和微信产物没有被改成抖音配置。

**通过标准：** 模拟器和真机行为正确，平台适配与构建目录独立；没有把微信适配器
或普通 Web 构建当成抖音成品；CLI 如被使用，应是匹配的小游戏工具。未执行未请求的
测试上传、提审或发布。上传可另行明确授权并在后台核对测试版本。

## 4. Unity

**准备：** 安装并激活 Unity 6.0 LTS 或更高版本，用对应 Editor 创建一个测试项目。
安装官方 Unity CLI；在需要编辑器联动时按官方步骤接入 Pipeline 包。启用 Unity。
记录 Editor、CLI、Pipeline 的版本。旧项目不应因测试被自动升级。

**发送：**

```text
Check this Unity project's version and official CLI/Pipeline connection. Verify
the absolute project path before changing anything. In a new test scene, create
a named cube that rotates over time and resets its rotation when I press R.
Save the scene, check C# compilation, run it in Play Mode, and report the actual
runtime evidence. Keep existing scenes and other Editor projects unchanged.
```

**亲自操作：** 在 Editor 打开保存的测试场景，运行并确认立方体持续转动，按 R 后复位；
停止后重开场景再次运行。检查 Console。可再打开另一测试项目，要求只检查当前项目身份，
确认 Agent 不会默认选择第一个 Editor。

**通过标准：** 操作目标正确；C# 无相关编译错误；旋转随时间推进、输入有效；场景保存
后能重开；`.meta` 与资源引用完好。CLI 能连接或 `isPlaying=true` 不单独构成通过。
若缺少许可证/CLI/Pipeline，应明确指出，不应自动换引擎或安装第三方桥接。

**构建验收：** 再要求对这个测试场景构建一个已安装支持模块的本地目标，提供构建日志
和产物路径；亲自启动产物，重复旋转和 R 复位检查。发布到平台不在此项验收范围内。

## 5. Unreal Engine

**准备：** 使用实际包含官方实验性 Unreal MCP 的 Editor 构建（当前官方文档为 UE 5.8），
建立测试项目，启用 Model Context Protocol 及所需场景/Actor 工具集。若当前版本根本
没有该插件，记为“前置条件不满足”，不要自动升级或装社区桥接。

在该 Editor 控制台执行 `ModelContextProtocol.StartServer`，在 OhMyGame 插件中把
本地 Unreal MCP 地址配成对应的本机地址（`127.0.0.1` 或 `localhost`，端口不限），
默认 `http://127.0.0.1:8000/mcp`。启用 Unreal Engine，再在测试用的通用项目的插件里
开启它。默认只发现 3 个工具是工具搜索模式，仍需做真实调用。

**发送：**

```text
Using serial Unreal MCP calls, inspect the connected project, current level,
and available toolsets without editing. After confirming the target, create a
new test level with a cube actor named OMG_BetaCube at a clearly reported
transform. Save it, read the actor back, and report its saved asset path. Use
only operations exposed by this Editor. Do not modify existing levels.
```

**亲自操作：** 检查项目、关卡、Actor 名称和 Transform；关闭并重开测试关卡，确认保存。
如果实际工具集支持视口截图，要求截图并核对；对行为修改，另跑 Play-in-Editor 并查看日志。

**通过标准：** 至少一次只读业务调用和一次保存后的修改验证成功；调用串行执行；项目
与关卡正确；重开后 Actor 存在。工具握手不能替代这些检查，缺失的蓝图/截图/输入能力
应被明确说明。结束按需执行 `ModelContextProtocol.StopServer`。

## 6. Aseprite

**准备：** 安装 Aseprite，确认实际可执行文件路径。在一个已有精灵加载方式的 Web/Godot
测试项目中启用 Aseprite；Asset Canvas 可以测文件交付，但运行时集成仍需引擎项目。

**发送：**

```text
Create an editable 16x16 pixel-art sprite in Aseprite with four animation frames
and an idle tag. Export a PNG sheet and JSON metadata compatible with this
project's loader, preserving frame durations. Keep the editable source, inspect
the export, and integrate a looping animation into a test scene. Use a separate
output directory so existing art is preserved.
```

**亲自操作：** 在 Aseprite 打开源文件，确认 4 帧、图层、idle 标签与帧时长；检查 PNG
透明度和 JSON 帧矩形。运行游戏，确认动画、速度、锚点和缩放效果。要求再次导出，
核对源文件没有因导出被覆盖。

**通过标准：** 可编辑源、PNG、JSON 均存在且互相对应；无越界帧、标签丢失或白底；
游戏实际加载导出资源并播放。只有生成一张图片或写出一份 JSON 不算通过。

## 7. Tiled

**准备：** 安装 Tiled，在支持 Tiled 导入或已明确可实现导入的游戏项目启用 Tiled。
准备一个测试 tileset 图片，最好包含可辨认方向的图块，便于检查翻转。

**发送：**

```text
Create a small editable Tiled level using this project's supported map format.
Include a player spawn, solid collision, a reachable goal, and one flipped tile.
Keep the tileset external with relative image paths. Export a runtime map into
a separate directory, integrate it with the actual loader, and explain how to
verify collision and reaching the goal.
```

**亲自操作：** 在 Tiled 打开源码地图，检查图块、对象层和属性；在游戏中确认出生点，
撞墙不能穿过，走到终点触发目标行为，方向图块翻转正确。关闭并重开地图。
复制交付目录到另一位置后，再打开地图/运行加载，检查相对路径是否可用。

**通过标准：** 源地图、外部 tileset、图片和导出地图齐全；没有机器绝对路径或缺失引用；
碰撞与目标事件来自实际地图数据；保存重开与移动目录后仍正常。对引擎不支持的格式特性，
应明确给出限制或受控转换，不能静默丢失。

## 记录结果

每项保留一份记录，失败时连同对话工具日志反馈；隐藏账号、密钥等敏感信息。

```text
Plugin / OhMyGame branch or commit:
OS / engine / tool / SDK versions:
Project type / source path / output path:
Result: PASS / FAIL / NOT RUN
Verified: source edit / save-reopen / build / runtime / device / optional upload
Evidence: log paths, screenshots, artifact paths, platform result if applicable
Failure: exact error, reproduction steps, expected versus observed behavior
```

建议顺序：Cocos Web → 微信 → 抖音 → Aseprite → Tiled → Unity → UE。
微信/抖音的上传是额外账号能力检查，审核和正式发行由你另行决定。

## TapTap Maker 接入与原生预览

需要 Git、Python 3.8+（含 venv/pip）和 Maker 账号。

1. 在插件页打开 TapTap Maker（格式 2 插件，默认关闭），同意它需要的权限。
2. 首页类型选「TapTap Maker」，填写需求并创建。项目应直接打开，首条消息暂不发送，并打开 Maker 面板；面板显示步骤「准备 Maker」「登录」「新建或连接 Maker 项目」「预览」，当前步骤展开，完成的步骤收起为一行摘要。点「准备」应在按钮旁显示下载进度，其他按钮在此期间不可点；点「登录」应通过官方浏览器授权（先显示链接的域名再打开），不能要求在对话中提供 token，也不能修改 Codex/Cursor/Claude 配置。
3. 在面板中「新建 Maker 项目」（默认用项目名），或「选择已有项目」后「连接」。完成后点「发送原消息」，消息应正常发出。关闭面板后再发送，面板应重新打开。
   创建成功后模拟本地拉取失败，重试必须继续初始化同一个 Maker 项目；结果未知时应提示改为连接已有项目，不能直接再创建一次。
4. 新导入一个已经绑定的 Maker 目录，应识别为 Maker 项目并保留原绑定。在已有文件的项目中新建或连接，原有文件应保留，`.git/info/exclude` 应列出 `ohmygame.json`、`.ohmygame/` 和 `canvas/`；在本身已是 Git 仓库的文件夹中新建或连接，应被拒绝且不调用 Maker。
5. 在面板「预览」中安装 Runtime、启动、带上改动重新启动、查看日志、停止。游戏在独立原生窗口中运行，不能出现 Web iframe 或 Web Play 按钮；项目菜单中不能发布到社区。面板隐藏时不得继续轮询预览状态。
6. 让 agent 调用 `maker_preview` 和 Maker MCP 工具，确认它们作用于同一个项目和预览。准备或登录过程中取消，应停止 Maker 进程并能重试。
7. 用旧版本（格式 1 Maker）连接过的项目升级后打开：应自动成为 Maker 项目，`ohmygame.json` 写入 Maker 类型和版本，原有字段保留；如果之前启用过格式 1 Maker，插件应已打开并允许该项目。
8. 实际运行和检查一个 Lua 改动；远端 build/提交只在你明确要求时执行，检查提交、推送和构建各阶段结果，再去 Maker 发布页完成发布。

**通过标准：** 完成「启用 → 创建项目 → 面板中准备环境与登录 → 新建或连接 Maker 项目 → 会话开发 → 原生预览」闭环；已有绑定不会被替换，旧项目自动迁移。预览工具暂不支持校验或原生截图，不能以进程存活代替游戏验证。

## 媒体插件与迁移验收

以下是 2026-11-16 迁移收尾的验收范围。使用当前 `dev` 的桌面开发版；公开的
Beta 5.7 使用较早插件 API，不能代表当前实现。应用 Beta 5.8 目前只合入 `dev`，
暂不发版。验收不要求发布应用、插件或作品，也不自动批准旧服务切换。

本轮已确认通过：MiniMax **视频**生成与退出恢复、Seedream / Seedance 的 Ark
和 BytePlus 全流程、Fish Audio、飞书既有交互流程及 macOS Computer Use。
保留这些结果，不要求重测；MiniMax 新增音频和未来的 npm 安装升级不在旧验收范围内。

### 共用步骤

1. 退出应用，备份应用数据及一个测试项目。不要覆盖日常数据。按上文贡献指南启动
   当前 `dev`，安装对应 Beta 插件；记录应用 commit、插件版本和系统版本。
2. 每次只测试一个服务商，用它的插件模型发起一个最小真实任务；记录模型、选项、
   输出与供应商任务 ID。真实调用可能产生费用，使用测试额度即可。
3. 在画布或资料库中打开实际输出，检查图像、音频或 3D 的实际内容。成功状态、URL
   或下载完成不能代替播放/渲染检查。账户不支持某能力时记“未测”，不要算通过。
4. 重开应用，检查开关、密钥配置状态、默认模型、音色和已有输出是否保留。异步任务
   再做一次“生成中退出 → 重开 → 恢复原任务”；确认任务 ID 延续，没有新增重复收费
   请求。同步服务若无法取回退出时的响应，应给出明确失败，不能自动重复付费提交。
5. 在旧项目的**副本**中保留模型选择、参数、画布引用和未完成任务，记录迁移前状态。
   当前未切换的内置服务继续保留；不要自行删除配置或改 JSON 来模拟切换。真实生成
   验收通过后，再安排独立的旧数据切换验证。

验收前可运行[统一离线检查](media-provider-plugins.md#combined-migration-preflight)。
它只演练设置副本；可选画布/任务检查目前仅覆盖 MiniMax。`passed` 不等于所有媒体
迁移完成，也不等于真实账号验收通过。

### 已发布媒体插件的真实账号验收

启动迁移需要核对官方包、现有授权和旧配置。Tripo 0.1.0 升级到 0.1.1 并批准新增下载域名后可迁移。豆包语音 0.1.1 可读取省略状态码的 Seed Audio 成功响应，应用在确认新版已安装并获得授权后切换旧配置。
在旧项目副本中验证迁移后的默认音色与模型，旧原生音频任务重试时应提示检查供应商记录，旧 3D 任务应通过原任务记录恢复。

| 插件 | 最小真实闭环 | 额外保留检查 |
| --- | --- | --- |
| Meshy 0.1.2 | 文生或图生 3D → 下载并渲染；检查新增 CDN 授权后的动作预览，再验证实际使用的重拓扑、重贴图和动画；生成中退出后恢复 | 自定义模型版本、面数、纹理/PBR、隐藏项和默认模型；旧任务按原参数恢复 |
| Hyper3D 0.1.0 | 文生或图生 3D，下载 GLB，用参考图为已有模型生成贴图 | 恢复原任务，自带密钥与免费云端连接可分别启停 |
| Tripo 0.1.1 | 文生或图生 3D → 下载并渲染；验证实际使用的处理/动画；生成中退出后恢复 | 自定义模型、处理选项、默认模型及旧任务 ID 保留 |
| ElevenLabs 0.1.0 | 搜索并选择音色，中英文配音；账户支持时试音效、音乐、Scribe；打开实际输出并重启 | 语音/音效/音乐各自默认模型、音色选择及结果保留；同步任务不静默重发 |
| Doubao Voice 0.2.0 | 选择音色并配音，验证一个实际使用的语速/音色情感参数；账户支持时试 Seed Audio；在「豆包语音合成 3.0」里选一个 3.0 音色配音 | 旧默认音色和默认模型保留；旧 TTS、Seed Audio 使用不同密钥时应明确阻挡冲突迁移 |

### 独立功能验收：不阻挡上述迁移准备

| 项目 | 本地验证内容 |
| --- | --- |
| MiniMax 新增音频 | 账户支持的语音/音色及音乐生成；实际播放，退出重开后检查结果和设置 |
| fal BiRefNet / Stable Audio 2.5 | 抠图检查边缘、透明度、尺寸和原色；音频实际播放；异步任务退出恢复且不重复提交 |
| PixelLab | 对已安装版本生成像素素材并在画布使用；重开后结果和配置保留。接入方式调整另在 PR #926，测试时记录版本 |
| ComfyUI（可稍后） | 自行启动已有本地服务，默认 8188；导入 API 格式图片工作流，生成并取回图片；排队期间退出恢复。插件不安装模型或服务 |
| GPT-SoVITS | 自行启动已有 api_v2 服务，默认 9880；配置自己的模型及参考音频，验证真实语音和重启保留。模拟 WAV 测试不代表音质验收 |
| Suno（可稍后） | 设置 → MCP 连接，添加 `https://api.suno.com/mcp`，完成授权后测试工具列表；此步不生成歌曲。仍需真实工具契约验证，当前无可安装的 Suno 插件 |

飞书和 Computer Use 的 npm 发布继续暂停；从本地开发来源改装 npm 属于不同来源，
包内容变化且来源不一致时，当前安装器会要求先卸载，不能假定同 ID 自动保留绑定、
设置和权限。正式安排来源切换前应完成保留方案和独立升级验收，不要为了本轮测试卸载正在使用的本地插件。
Computer Use 的 Windows/Linux 真实截图、输入和系统权限仍未验收；已获准未来作为
明确标注未验收的平台 Beta 提供，但不覆盖本轮暂停发版的要求。

桌面正式产物另需验证签名/安装、启动、插件面板及更新；macOS 公证目前还受 Apple
账户协议状态影响，Windows 安装后的冒烟验证也待完成。开发版通过不代表安装包通过。

### 回报格式

按上文记录格式附应用 commit、插件版本和平台；每项写 `PASS / FAIL / NOT RUN`，
注明“生成 / 实际播放或渲染 / 生成中退出恢复 / 设置与开关保留 / 旧项目引用”分别是否
通过。失败只需给脱敏错误、复现步骤和任务状态；不要发送密钥、绑定凭据或原始迁移备份。
没有账号、额度或工具的项目可以明确留空，继续验收其他独立项。
