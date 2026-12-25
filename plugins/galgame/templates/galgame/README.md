# Galgame 起始项目（ひとつ屋根の下、鈴の音 · 序章）

轻量、开箱即玩的视觉小说起始模板：山脚神社旁的木屋里，小春与狐狸巫女在满月之日准备一份小小的心意。你可以通过一次分支选择体验 **2 个结局**（`ending_bell` / `ending_tea`），并在此基础上直接改写剧本、替换背景或从角色库添加新角色。

> 完整的 21 场剧本、5 位角色、12 张昼/夕/夜背景与 4 首配乐版本已收录于示例仓库 `ohmygame-examples/web-game/suzu-no-ne`。

## 模板包含内容

- **2 位单文件 HTML Live2D 动态角色**：内置狐狸巫女（`fox_v3_live2d.html`）与小春（`koharu_live2d.html`），支持平滑呼吸、眨眼、表情切换与打字实时口型同步；其余 13 位内置预设角色（豆太、ハク、お鈴及 10 位 `.livliv` 角色）可在「角色」面板或通过 `omg galgame characters add` 一键加入。
- **昼 / 夕 / 夜三时段背景**：包含 `shrine_day.webp`、`shrine_dusk.webp`、`living_night.webp` 3 张 16:9 场景背景，展示 `@bg <name> light=<day|dusk|night>` 与樱瓣天气（`@weather petals`）。
- **轻量循环配乐与音效**：内置循环配乐 `shrine_breeze.mp3` 与铃铛音效 `ending_bell.wav`。
- **单文件清晰剧本（`story/main.gal`）**：4 个场景、2 个结局，完整示范对白表情、动作（`@act`）、走位（`@move`）、选项赋值（`? ... -> ... { var = ... }`）、条件跳转（`@if`）与中日双语对照（`story/i18n.json`）。

## 目录结构

- `game.json`：标题、初始变量（`gift`）、标题配乐与剧本列表
- `characters.json`：角色名、代表色、Live2D / `.livliv` / 立绘路径与语音参数
- `theme.css`：UI 主题变量与竖排匾额标题样式
- `characters/*_live2d.html`：项目当前使用的角色模型
- `assets/bg/*.webp`、`assets/bgm/*.mp3`、`assets/se/*.wav`：背景、配乐与音效
- `story/main.gal` & `story/i18n.json`：主剧本与可选双语字典

## 校验与自动试玩

```bash
omg galgame check
omg play
```

（独立运行时也可执行 `node engine/check.mjs`。）
