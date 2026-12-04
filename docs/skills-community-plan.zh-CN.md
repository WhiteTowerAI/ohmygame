# 社区 Skill 和市场文档计划（2026-12）

> **状态**：所有 PR 已合并（2026-12-05）。还差第 7 节的整体验收：需要一个读 index v2 的应用版本，再由维护者用真实 GitHub 账号发布一次。进度记录在 #1397。
> **负责**：Claude 受维护者委托实现和维护（2026-12-04）。范围有变化时，先和维护者确认，再改本文。
> **依据**：2026-12-04 和维护者的讨论；`dev@ae560be2` 的代码；`ohmygame-plugins@1a52dfe` 的索引代码；`ohmygame-skills@main` 的索引代码。
> **本文分工**：第 1–4 节说明做什么、为什么；第 5–7 节说明怎么做、怎么算做完。契约细节以 [skills.md](skills.md) 和 [plugins.md](plugins.md) 为准。

---

## 1. 目标

1. **任何人都能把自己的 Skill 放进发现页**：在公开的 GitHub 仓库上加 `ohmygame-skill` 标签，然后发一个 Release；也可以在应用里一键发布。
2. **名字不用全市场唯一**：Skill 的 id 是 `发布者/名字`，和插件一样。同名的都收录，装的时候在本地解决。
3. **一个仓库可以放一个 Skill，也可以放多个**：插件和 Skill 都把这两种做法写清楚。
4. **把文档补齐**：Skills 和插件的使用文档、作者文档都要跟上现在的应用。

现状（2026-12-04）：

- Skills 市场只收录 `WhiteTowerAI/ohmygame-skills` 里的 Skill。别人要上架只能提 PR 等合并，应用里没有发布的入口。
- 市场里的 Skill 只用名字识别：索引、签名、`sources.json`、更新和预装都按名字来，所以两个人写的同名 Skill 没法同时上架。
- 官网文档（ohmygame-web）在 2026-11-24 以后没更新过：
  - 没有 Skills 页；
  - 插件页还写着从 npm 添加；
  - 标签页顺序是旧的；
  - 还把 Game Studio 和 Web Game Studio 当插件；
  - 没有写分组、项目里的「插件和技能」面板，也没有写生成器的「发布到 GitHub」；
  - 发布页让作者去 OhMyGame 仓库里运行检查命令。
- ohmygame-skills 的 README 还写着「市场上线后才列出」。ohmygame-plugins 的 `docs/preinstalled-plugins.md` 还是 npm 时代的内容。

## 2. 调研

| 看了什么 | 结论 |
| --- | --- |
| 插件市场（`ohmygame-plugins` 的 `src/github.ts`、`catalog.ts`） | 每 30 分钟搜一次带 `ohmygame-plugin` 标签的公开仓库（不含 fork），读它们的 Release。插件 id 是 `publisher/name`，publisher 必须是仓库拥有者，所以**不同的人用同一个名字互不影响**。只有同一个拥有者的两个仓库发了同一个 id 时，才保留先发布的那个。屏蔽靠 `blocked.json`，没有事先审核。 |
| 插件：一个仓库放多个 | 只有一个插件时，标签写 `v<版本>`，用源码或附一个 zip。有多个时，每个插件单独发 Release，标签写 `<名字>-v<版本>`，而且必须附上这个插件的 zip。生成器的「发布到 GitHub」只支持一个仓库放一个插件。 |
| 插件：发布到 GitHub（`src/daemon/plugin-github.ts`） | 用 GitHub 设备码登录（OAuth App，只要 `public_repo` 权限）。建 `<login>/<name>` 仓库，加上标签，提交文件，再发 `v<版本>` Release 并附上 zip。不需要用户会用 git。 |
| [Agent Skills 规范](https://agentskills.io/specification) | `name` 必须和文件夹名一致，最多 64 个小写字母、数字和连字符。规范里没有命名空间，所以一个范围里两个同名 Skill 只能留一个。 |
| `skills` 命令行（skills.sh 用的工具） | 按 `owner/repo` 加 Skill 名来识别。安装时遇到同名会跳过后面的，只装第一个找到的。我们不学这一点：跳过不会提示，用户发现不了。 |
| 应用安装 Skill（`copySkills`、`skill-library.ts`） | 已经会把名字改成合规的，改写 frontmatter，把 Skill 之间的相对链接指到新文件夹。按我们指定的名字安装，可以直接复用这一套。 |

## 3. 已定的决策

| # | 决策 | 原因 |
| --- | --- | --- |
| 1 | 社区 Skill 以 **GitHub Release** 为准：带 `ohmygame-skill` 标签的公开仓库（不含 fork），取最新一个正式 Release（不算草稿和预发布），内容就是 Release 指向的那次提交。标签名随便写。2026-12-04 维护者确认 | 作者发布是一个明确的动作，内容锁定在某次提交上，和插件一样；只推送代码不会马上上线 |
| 2 | 市场里的 id 是 **`发布者/名字`**，发布者是仓库拥有者的小写名。官方仓库 `WhiteTowerAI/ohmygame-skills` 的发布者是 `ohmygame`。**同名的都收录，绝不因为重名把别人屏蔽掉**。2026-12-04 维护者确认 | 和插件 id 一样；名字冲突是安装时在本地的问题，不是市场的问题 |
| 3 | 同一个拥有者的两个仓库里有同一个 id 时，保留先发布的那个（按第一个 Release 的时间），和插件的 `applyClaims` 一样 | 这只是作者自己两个仓库之间的冲突，不影响别人 |
| 4 | **本地名字和市场 id 分开**：默认按 Skill 自己的名字安装。如果目标范围里已经有一个来自别处的同名 Skill，就让用户选「替换」，或者「装成 `<名字>-<发布者>`」（超过 64 个字符就截短）。改名时，frontmatter 和一起安装的 Skill 之间的链接也一起改写。Agent 按本地名字调用，Skill 页面显示市场 id | Agent Skills 没有命名空间，一个范围里名字必须唯一；改名比屏蔽好，用户也能看见改成了什么 |
| 5 | 更新跟着 **id** 走，不跟本地名字走：`sources.json` 的市场来源记录 `{ type: "market", id, version }` | 换了名字安装的 Skill 也能正常更新 |
| 6 | **一个仓库放一个或多个 Skill**：根目录有 `SKILL.md` 就是一个 Skill；否则，按「从 GitHub 添加」的规则找到的每个 `SKILL.md` 都算一个，整个仓库就是一个合集。合集的 id 是 `<发布者>/<仓库名小写>`，标题取根目录 README 的 `# 标题`，简介取它后面第一段，封面取根目录的 `cover.*`。一个 Release 发布仓库里的所有 Skill，没改动的 Skill 版本不变 | Skill 的版本号就是内容哈希，不需要像插件那样给每个 Skill 单独打标签、发 Release |
| 7 | 「安装合集」装合集里的**全部** Skill。官方合集现在的做法是装主 Skill，再由链接带上其他 Skill，结果一样，所以不再区分 | 社区仓库没有「主 Skill」这个约定；只留一种规则 |
| 8 | 分类：社区 Skill 可以在 SKILL.md 里写 `metadata: { ohmygame-categories: "art pixel" }`，用空格分隔，取 `categories.json` 里的 id。不认识的忽略；没写就只出现在「全部」里 | 不用来官方仓库改 `categories.json`，写法和决策 11（项目类型）一样 |
| 9 | 新索引放在 **`skills/v2/`**，带上 id、发布者、仓库地址和头像。签名改成签 `ohmygame-skill-release:2\n<id>\n<version>\n<sha256>`，key 还是 `ohmygame-skills-1`。v1 只放官方 Skill，内容不变，留给旧版应用读：标 `compat:`，到 beta.7 和 2027-03-01 再停 | 旧版应用按名字识别，看到同名的会出错；把新旧两种格式分开放最干净 |
| 10 | 上架之前不审核，用和官方仓库一样的检查（`rules.ts`）。有脚本的 Skill 照常标出来。压缩包由镜像保存。下架用 `blocked.json`，可以写仓库、id 或 `id@版本` | 和插件一样；Skill 不在应用里运行代码 |
| 11 | 官方仓库照旧接受 PR 投稿，那里的 Skill 算官方，不显示「社区」标记。2026-12-04 维护者确认 | 作为官方精选 |
| 12 | 应用内「**发布到发现**」：复用插件的 GitHub 登录和发布流程。只选一个 Skill 时，发到 `<login>/<名字>` 仓库的根目录；选多个时，由用户给仓库起名，Skill 放在 `skills/<名字>/` 下，再生成根目录的 README（封面可选），这个仓库就是一个合集。Release 标签用内容哈希，所以内容没变时再发布一次什么也不做 | 不需要用户会用 git，和插件的体验一样 |
| 13 | 插件「一个仓库放多个」的规则不改，只把文档写清楚。生成器的发布仍然是一个仓库放一个插件 | 插件各有各的版本号，各发各的 Release 是合理的 |

## 4. 不做的事

| 不做 | 什么情况下重新考虑 |
| --- | --- |
| 上架前的人工审核队列 | 出现滥用，`blocked.json` 不够用的时候 |
| 用带命名空间的名字调用，比如 `$alice/pixel` | Agent Skills 规范支持命名空间以后 |
| 给 Skill 加手写的版本号 | 不考虑：版本就是内容哈希 |
| 私有仓库，或 GitHub 以外的平台 | 有人提出需要的时候 |
| 评分、评论、下载量、精选 | 社区投稿多起来以后 |
| 改插件「一个仓库放多个」的规则 | 作者反馈给每个插件单独发 Release 太麻烦的时候 |

---

## 5. 实现规则

- **一次只做一个 PR**，按第 6 节的顺序（B 部分可以和 A 部分并行）。应用的 PR 从最新的 `dev` 拉分支，目标是 `dev`；ohmygame-skills、ohmygame-plugins 和 ohmygame-web 的 PR 目标是它们的 `main`。标题用 Conventional Commit，描述写「做了什么、为什么、怎么检查的」，并写明是本文哪个 PR。
- **范围**：只做本文列出的改动。
- **界面先出草图**：A3、A4 动手前，先在本地把界面渲染出来给维护者看，确认后再写代码。
- **文案**：短、自然，不写实现细节。同时写进 `en.ts` 和 `zh-CN.ts`；发给 Agent 的文字用英文。官网文档中英文一起改。
- **兼容**：遵循 [compatibility](compatibility.md)。`sources.json` 和 `preinstalled.json` 在读取时迁移，读不了的不覆盖；兼容代码用 `compat:` 标注什么时候删。
- **检查**：按 [CONTRIBUTING](../CONTRIBUTING.md#make-and-check-your-change) 跑完全部检查；界面改动在渲染出来的页面里看一遍，中英文、明暗主题都要看。Codex 目前用不了，由 Claude 自己审查，并在 PR 里写明。
- **进度**：PR 合并后，在跟踪 issue 里勾选对应的项，并更新第 8 节。

**遇到下面的情况就停下，先和维护者确认：**

- 需要新建签名 key、R2 桶或 CI 密钥（v2 用的是同一个桶、同一个 key，不需要新建）；
- 需要改 GitHub OAuth App 的设置，比如把名字从「OhMyGame Plugin Publisher」改成通用的名字；
- 某条完成标准不改范围就做不到。

---

## 6. PR 列表

### B · 文档（和 A 并行）

**B1 · ohmygame-skills `docs/readme-now`**：删掉「市场上线后才列出」这类过时的说法，写清现在的两种上架方式（提 PR 到官方仓库；A1 合并后再加上自己的仓库加标签）。
**完成**：README 里写的和发现页现在的实际行为一致。

**B2 · 应用 `docs/skills-docs`**：
- `docs/skills.md` 去掉过时的开头（「接下来要做的」），在市场一节加上投稿方式；
- `README.md`、`README.zh-CN.md`、`README.ja.md` 讲 Skills 的那一段，链接到官网文档；
- 本计划在 `docs/README.md` 里登记。

**B3 · ohmygame-web `docs/skills`**：官网新增中英文「技能」文档，分两页：
- 「技能」：是什么、怎么从发现页或 GitHub 添加、装到所有项目还是一个项目、开关、更新、存成技能；
- 「发布技能」：Skill 文件夹怎么写（README、封面、预览、分类、项目类型），一个和多个的区别，以及怎么上架。先写官方仓库 PR 这条路，A1 和 A4 合并后补上另外两条。

同时加进文档导航。

**B4 · ohmygame-web `docs/plugins-refresh`**：中英文四页插件文档按现在的应用重写：
- 「插件」：标签页、分组、从 GitHub 或这台电脑添加（不再支持 npm）、项目里的「插件和技能」面板、权限；
- 「制作」：生成器、手写、调试、检查；
- 「清单」：对照现在的 manifest 和 API 版本；
- 「发布」：生成器的「发布到 GitHub」；手动发布时一个仓库放一个和放多个的做法（`v<版本>` 和 `<名字>-v<版本>` 加 zip）；检查用插件命令行工具。

**B5 · ohmygame-plugins `docs/cleanup`**：`docs/preinstalled-plugins.md` 改成只记录现在的做法（GitHub Release、应用锁定版本），npm 迁移的过程交给 git 历史；README 里的发布说明和 B4 保持一致。

### A · 社区 Skill

**A1 · ohmygame-skills `feat/community-index`**：
- 构建 v2 索引：
  - 读官方仓库，再搜带 `ohmygame-skill` 标签的仓库，读它们最新的正式 Release；
  - 下载 Release 指向那次提交的源码，用决策 6 的规则找出 Skill 和合集，用 `rules.ts` 检查；
  - 按 id 打包、签名，存到镜像；
  - 加上决策 3 的同一拥有者规则、决策 8 的分类和决策 10 的 `blocked.json`；
- 缓存已经判定过的 Release，和插件的索引一样；
- 工作流在推送到 main 时运行，另外每 30 分钟定时运行一次（错开整点和半点）；
- v1 照旧只从官方 Skill 构建；
- README 加上「自己的仓库加标签再发 Release」这条路。

**完成**：
- 测试覆盖：一个仓库放一个 Skill、放多个 Skill、两个人的同名 Skill 都收录、同一拥有者有两个仓库、屏蔽、检查不通过、没有正式 Release；
- 本地用 `--only <仓库>` 对一个真实的测试仓库构建，结果符合预期；
- v1 的输出和改之前逐字节一致。

**A2 · 应用 `feat/skills-market-ids`**：
- 读 v2 索引；
- `MarketSkill` 和合集加上 `id`、`publisher`、`repository`、`avatar`；
- 安装和更新接口按 id 来；
- `sources.json` 的市场来源加上 `id`，读取时把旧记录迁移成 `ohmygame/<名字>`；
- `config/preinstalled-skills.json` 和 `preinstalled.json` 改成按 id；
- 合集安装改成全部安装（决策 7）；
- 这个 PR 不改界面，只把 id 传通。

**完成**：
- 用旧的 `sources.json` 和 `preinstalled.json` 做测试数据，迁移测试通过；
- 两个发布者有同名 Skill 时，按 id 安装和更新都正确；
- 预装 Skill 照常安装和更新。

**A3 · 应用 `feat/skills-community-discover`**（先出草图）：
- 发现页：社区 Skill 和合集显示发布者（头像和 @用户名），搜索也能搜发布者。按草图确认的样子，不加「社区」标记，官方的也不加标记，和插件发现页（#1405）一致；
- 弹窗的信息栏显示发布者和来源仓库；
- 安装遇到重名时，在弹窗里选「替换」或「装成 `<名字>-<发布者>`」（决策 4），由 `POST /skills/market/install` 新增的本地名字参数实现；
- 已安装页显示市场 id。

**完成**：
- 页面测试覆盖：发布者署名、按发布者搜索、重名时两种选择各自的结果，以及改名后链接还能用；
- 中英文、明暗主题的截图。

**A4 · 应用 `feat/skills-publish`**（先出草图）：
- 在自己的 Skill 页面的 ⋯ 菜单里加「发布到发现」，可以选一个或多个 Skill（决策 12）；
- GitHub 登录和插件共用；
- 守护进程新增 `POST /skills/publish-github`：建仓库或更新仓库，加 `ohmygame-skill` 标签，提交，发 Release；
- 内容没变就不发；发布成功后提示大约半小时内出现在发现页。

**完成**：
- 用模拟的 GitHub 测试：发一个、发多个、内容没变再发一次、仓库名被别的内容占用、登录失效；
- 维护者用真实账号发一次，在发现页看到它。

**A5 · 文档收尾**：B3 的「发布技能」页补上 A1 和 A4 的两条路，`docs/skills.md` 写进 v2、id 和发布接口，ohmygame-skills 的 README 同步。

**顺序**：B1、B2 → A1 → B3、B4、B5（可以和 A2 并行）→ A2 → A3 → A4 → A5。

## 7. 整体验收

- 用一个测试账号的两个仓库，一个放一个 Skill，一个放多个 Skill，各发一个 Release。半小时内两个都出现在发现页，一个是 Skill 卡片，一个是合集卡片。
- 另一个发布者有一个同名 Skill，两个都显示在发现页，可以装进同一个范围：第二个装成 `<名字>-<发布者>`，用 `$<名字>-<发布者>` 能调用，各自都能更新。
- 从旧版本升级后，已经装好的官方 Skill 和预装 Skill 都能照常更新，开关状态不变。
- 在应用里用「发布到发现」发一个 Skill，再发一次（内容没变）什么也不做。
- 官网的技能和插件文档，按文档一步步做都能做成。

## 8. 进度

跟踪 issue：#1397。

| PR | 状态 |
| --- | --- |
| B1 | 已合并 ohmygame-skills#7 |
| B2 | 已合并 #1400 |
| B3 | 已合并 ohmygame-web#50（和 B4 合在一起，因为插件文档链接到技能文档） |
| B4 | 已合并 ohmygame-web#50 |
| B5 | 已合并 ohmygame-plugins#100 |
| A1 | 已合并 ohmygame-skills#8 |
| A2 | 已合并 #1402 |
| A3 | 已合并 #1415 |
| A4 | 已合并 #1417 |
| A5 | 已合并 ohmygame-web#51、ohmygame-skills#9（`docs/skills.md` 已在 A2–A4 里写好） |
