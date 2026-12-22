# ひとつ屋根の下、鈴の音（同一屋檐下，铃铛声响）

山脚神社旁的木屋里，狐狸巫女、小狸、狛犬与人类女孩共同生活的暖心日常多结局视觉小说。小春、豆太与ハク为了给平日总是默默照顾大家的狐狸巫女准备纪念日惊喜，在清晨厨房、神社后院与黄昏铃屋之间悄悄奔走，你的两次抉择将引向 **3 个不同结局**。

## 本示例亮点

- **5 位单文件 HTML Live2D 动态角色**：内置狐狸巫女（`fox_v3_live2d.html`）、小春（`koharu_live2d.html`）、豆太（`mameta_live2d.html`）、ハク（`haku_live2d.html`）、お鈴（`osuzu_live2d.html`），支持平滑呼吸、眨眼、表情切换、打字实时口型同步与时段着色；引擎同时完整兼容 `.livliv` 动态模型与多表情静态立绘。
- **12 张和风场景与实时「昼 / 夕 / 夜」切换**：包含客厅、神社、街道的昼/夕/夜三时段全套背景，以及厨房、神社后院与铃屋店内 3 张专属场景（`.webp`）。游玩时与「角色」面板预览中均可随时点击右上角 **昼 / 夕 / 夜** 切换光照与场景时段。
- **和风原声配乐与结尾铃音**：内置 4 首循环 BGM（`BGM-title.ogg`、`BGM-1_hidamari.ogg`、`BGM-2_keidai.ogg`、`BGM-3_yuyake.ogg`）与结局清铃音效（`ending_bell.wav`）。
- **21 场完整剧本与三重结局**：375 句中文对白、2 处核心分歧（礼物准备方式 & 黄昏圆场选择），通向《同一屋檐下，满天星空与铃声》《没赶上的礼物，与今后的约定》《提前撞破的秘密，与温暖的夜风》3 个完整结局。

## 目录结构

- `game.json`：标题、初始变量（`gift`）、标题配乐与剧本列表
- `characters.json`：5 位角色名、代表色、Live2D 模型路径与构图/着色参数
- `theme.css`：和风神社朱红与暖木墨褐 UI 主题
- `characters/*_live2d.html`：5 位单文件 Live2D 角色播放器
- `assets/bg/*.webp`：12 张场景背景（客厅/神社/街道各含昼夕夜 + 厨房/神社后院/铃屋）
- `assets/bgm/*.ogg` & `assets/se/ending_bell.wav`：和风 BGM 与铃铛音效
- `story/prologue.gal`：序幕（第 1 场厨房与客厅清晨）
- `story/shrine.gal`：神社篇（第 2 场神社与礼物分支 1-A / 1-B）
- `story/street.gal`：黄昏篇（第 3 场街道与铃屋、第 4 场神社黄昏圆场分支 2-C / 2-D）
- `story/endings.gal`：夜晚终章（第 5～6 场三条路线与 3 个结局）

## 校验与自动试玩

```bash
omg galgame check
omg play
```

（独立运行时也可执行 `node engine/check.mjs`。）
