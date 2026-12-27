# Galgame 起始项目（ひとつ屋根の下、鈴の音 · 序章）

中日双语视觉小说起始模板：满月之夜，小春与狐狸巫女在山脚神社旁的木屋准备礼物，通过一次分支选择体验 **2 个结局**（`ending_bell` / `ending_tea`）。

## 模板结构与内容

- **`story/main.gal` & `story/i18n.json`**：4 个场景、2 个结局的主剧本及中日双语词典（修改对白或选项时请同步更新 `i18n.json`）。
- **`characters.json` & `characters/*_live2d.html`**：内置 2 位 HTML Live2D 动态角色（狐狸巫女与小春）；其余 13 位内置预设角色可在「角色」面板或通过 `omg galgame characters add mameta --source preset` 加入。
- **`game.json` & `theme.css`**：标题画面配置、初始变量（`gift`）、剧本列表与 UI 主题变量。
- **`assets/`**：3 张昼/夕/夜背景（`shrine_day.webp`、`shrine_dusk.webp`、`living_night.webp`）、循环配乐 `shrine_breeze.mp3` 与铃铛音效 `ending_bell.wav`。

## 校验与试玩

```bash
omg galgame check --strict
omg play
```

（独立校验也可执行 `node engine/check.mjs`；`omg play` 默认停在标题画面，配合 `--step` 可走通分支路线。）
