# H5：无头 Chromium 试玩够不够用

日期：2026-12-04 · M2 · 复现：`node experiments/H5/run.ts <名字>=<文件夹> ...`

## 结论

**H5 基本成立，修了三处之后。** 11 个游戏（旧版 8 个示例 + H1 做出来的 3 个）都能用
`omg play` 打开、截图、操作。题材覆盖 2D canvas、DOM 界面、像素画、中文字体、three.js 3D、
卡牌、第一人称。没有一个游戏的截图失真，也没有误报错误。

在 Mac 上，无头 shell 默认用软件渲染 WebGL（SwiftShader）。一个 three.js 场景只有 2.6 fps，
重的 3D 游戏一次试玩要 17–28 秒，点击还会因为页面太忙而超时。加上 `--use-angle=metal`
之后同一场景 63 fps，试玩降到 8–13 秒。

试玩还测不了一类游戏：用 pointer lock 的第一人称射击（鼠标锁定视角）。无头浏览器里锁不住鼠标，
游戏一开始就暂停了。

## 设置

- 旧版示例来自 `WhiteTowerAI/ohmygame-examples` 的 `37c8d5c`，`web-game/` 下 9 个游戏去掉
  `last-bus`（101 MB 素材，网络太慢没下）。4 个 Vite 游戏用 `npm ci --ignore-scripts`
  加 `vite build` 构建，试玩的是 `dist/`。
- H1 的三个游戏直接用 `experiments/H1/raw/*/game`。
- 盲测：所有游戏用同一组步骤，模拟 Agent 还不知道操作方式时会怎么试：截图、点中间、Enter、Space、
  截图、按住左右、点下方，`--settle 3000`。
- 定向测试：盲测卡在标题画面的游戏，改用按钮文字点击（`click text=…`）再试。
- 机器是 M4 Mac mini，浏览器是 Playwright 的 chrome-headless-shell。

## 数据

| 游戏 | 类型 | 盲测结果 | 用时（软件渲染 → GPU） |
| --- | --- | --- | --- |
| cloud-step-farm | 像素农场，DOM + canvas | 进了游戏，点到了地块 | 8.8 → 9.4 s |
| toy-lanes | 2D 解谜 | 进了游戏，画面有变化 | 7.7 → 7.7 s |
| circuit-craftsman | 2D 解谜，WebGL | 进了游戏，步数从 0 变 3 | 8.1 → 9.3 s |
| ember-route | 卡牌 | 停在标题；`click text=New Journey` 进了选卡 | 7.9 → 8.0 s |
| tidal-workshop | 3D 经营 | 进了游戏，出了提示 | 8.1 → 8.6 s |
| wetland-birdwatching | 3D 第一人称散步 | 停在入口；软件渲染下点击超时，GPU 下 `click text=Enter the park` 进了游戏 | 23.9 → 8.0 s |
| voxel-vanguard | 3D 动作 | 3 秒还在加载，后面截图到了选难度 | 27.8 → 13.4 s |
| operation-ironhold | 3D 第一人称射击 | 开了局但立即暂停（pointer lock） | 17.4 → 11.1 s |
| H1 三个太空射击 | 2D canvas | 都进了游戏，敌人在动，Codex 那个从标题进了游戏 | 7.7 s 左右 |

盲测的步骤本身要等 7.3 秒，所以引擎和浏览器的额外开销约 0.4 秒。11 个游戏都没有页面报错，也没有加载失败。

截图：`screens/blind-a.png`、`screens/blind-b.png`（盲测，每行是一个游戏的三张截图），
`screens/ember-targeted.png`、`screens/wetland-targeted.png`（定向测试），
`screens/ironhold-pointer-lock.png`。

## 发现，已经改了的

1. **Mac 上用 GPU。** `omg play` 在 macOS 上加 `--use-angle=metal`。其他系统不变，CI 没有 GPU，
   照旧用软件渲染。Windows 要等真机测过再定。
2. **截图引起的 WebGL 警告不再报告。** 每次截图都会打出 "GPU stall due to ReadPixels"，
   这是试玩自己造成的。之前每个 WebGL 游戏都有 4–5 条这样的警告，会让 Agent 以为游戏有问题。
3. **一步做不了，不再整个失败。** 之前点不到按钮时，整次试玩报错，一张截图都没有。现在剩下的步骤跳过，
   照常返回截图、报错和游戏状态，加一行 "Stopped at step N of M: could not click …: <原因>"。
   原因分为：找不到、不可见、被禁用、被别的元素挡住、一直在动。最后一张截图就是卡住的地方。
   点击也不再等点完之后的导航，忙的页面不会被误判为点不了。

## 发现，留给后面的

- **pointer lock。** 可以在页面里替换 `requestPointerLock`，让游戏以为已经锁住，
  再加一个 `look <dx> <dy>` 步骤发送带 `movementX/Y` 的鼠标移动。等有 Agent 做第一人称游戏时再做。
- **加载时间。** 重的 3D 游戏 3 秒还没加载完。Agent 能自己调 `--settle`。如果之后的实验里经常因为这个误判，
  再考虑"等到画面稳定"这种步骤。
- **游戏状态。** 旧示例都没有 `__OHMYGAME_PLAYTEST__`，所以只能看截图。H1 第二轮看 Agent 会不会照 Skill 加上。
- **没测到的。** 和 Electron 预览窗口的差异（Next 不用 Electron，不比）、多人联机、手机触屏、声音。
