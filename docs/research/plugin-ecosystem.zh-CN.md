# 旧版的插件生态，和 Next 怎么做

M28 任务 1（2026-12-05）。读的是 OhMyGame `origin/dev`（`src/daemon/plugin-*.ts`、`src/renderer/plugin-builder*.tsx`、`packages/plugin-ui`、`packages/plugin-cli`、`docs/plugins.md`）和 `ohmygame-plugins`（`src/build-index.ts`、`github.ts`、`signing.ts`），只读。

## 旧版有什么

### 索引

- `ohmygame-plugins` 的任务每 30 分钟跑一次：搜 GitHub 上带 `ohmygame-plugin` topic 的公开仓库（不含 fork），读每个以版本号为标签的 Release，用应用自己的检查（`--app` 指向应用代码）查包，把通过的包**镜像**到 `plugins.ohmygame.ai/plugins/`，用市场的 Ed25519 私钥签名，写出索引。
- 应用读 `https://plugins.ohmygame.ai/plugins/v2/index.json`：一个小的指针文件指向按摘要命名的索引（和 Skills 市场一样）。索引 v2 是 `versions`（每个版本：`repository`、`tag`、`commit`、`version`、`rejected` 原因、签名记录 `release`、GitHub 上同一个包的地址、插件的显示信息：名字、说明、分类、图标、截图、要的权限、需要的 API 版本）、`repositories`（星数、头像）、`featured`。
- 签名记录：`{ id, version, url, size, sha256, key, signature }`，签的是 `ohmygame-plugin-release:1\n<id>\n<version>\n<sha256>`。应用带着公钥 `ohmygame-market-1`；索引、镜像、代理撒谎都装不上。
- 下载先镜像还是先 GitHub：设置 `auto` 按时区（中国大陆的时区先走镜像），也能手动选，能配代理。
- 可以再加别的索引，主索引说了算；推荐顺序按星数、更新时间、页面完整度打分。

### 发布

- 插件构建器里「发布到 GitHub」：设备码登录（和 Skill 发布同一个 OAuth App），把 `personal/<名>` 导出成 `<login>/<名>`，提交到公开仓库 `<login>/<名>`（没有就建，加 topic），发 `v<版本>` 的 Release，带一个 `.zip`（照市场的打法）。同一个版本不发两次；同名仓库不是这个插件的不动；令牌失效就退出登录。
- 也能自己发：`npm create ohmygame-plugin` 生成的仓库带一个 GitHub Actions 工作流，推 `v<版本>` 标签时打包挂到 Release。

### 作者工具

- `@ohmygame/plugin-cli`（`ohmygame-plugin check|pack`）：用应用自己的检查查清单、文件、npm 名字和版本、页面对组件的用法。
- `create-ohmygame-plugin`：模板，可选 Skill、面板、原生代码、MCP 服务、项目类型。
- `@ohmygame/plugin-ui`（npm 上 2.39.0，Apache-2.0）：页面的样式（`plugin-ui.css`，167 行，跟着应用的颜色变量）、桥（`connect()`、`host.request`）、页面组件（`ui/1/`，Web Components，带 Custom Elements Manifest 给编辑器补全）。应用把它们发给每个插件页面（`/_ohmygame/plugin-ui.css`、`/_ohmygame/ui/1/index.js`）。

### 构建器

- 每个插件一个「AI 工作区」，是一个隐藏的 `plugin` 类型项目，对话就是项目的对话（排队、撤销、换模型照常）。Agent 带着 `plugin-creator` Skill（SKILL.md 写每个插件都要的，各部分的细节是用到才读的参考，例子和字段表从模板和清单 schema 生成，不会过时），用 `plugin_manage prepare` 把草稿交出来。
- 草稿只能是 `personal/<名>`，以 `_draft/<工作区>` 的身份在工作区里实时预览（面板）；通过检查才能装；装了就允许它要的权限（人看过才点的）。
- 界面：左边对话，右边概览（状态、要的权限、面板预览、装上、导出、发布）。

## Next 怎么做

Next 的插件和旧版不兼容（实验规则，[决定](../decisions.md)），清单是 `omg-plugin.json`，所以旧版的索引里没有 Next 的插件，旧版的检查也过不了 Next 的包。照搬的是做法，不是格式。

- **索引（任务 6）**：读和旧版**同样形状**的 v2 索引（指针文件、按摘要命名、`versions` 加签名记录、镜像地址和 GitHub 地址），签名照 `ohmygame-plugin-release:1` 的写法，公钥单独一把（`ohmygame-next-market-1`，测试用 `OMG_PLUGINS_KEYS` 换）。topic 用 `ohmygame-next-plugin`，和旧版的分开，免得旧应用列出它装不了的包。设置 `plugins.url`，默认关着，直到索引真的有了（要维护者在 `ohmygame-plugins` 里加一个用 Next 检查的任务，用 `--topic ohmygame-next-plugin`；这不是 Next 仓库能做的，记在对照表里）。插件页「发现」照旧版：索引里的和自带的一起列，装、更新先下镜像或 GitHub，核对大小、sha256 和签名。下载顺序照旧版的 `auto`（中国大陆时区先镜像）。不做多个索引、推荐打分：先一份索引，够用再说。
- **id**：Next 的插件按 `name` 装在 `<home>/plugins/<name>/`。索引里的 id 是 `<owner>/<name>`；装上时 `plugins.json` 记来源，同名的已经从别处装过就先说清楚、要人卸掉（照旧版：设置和密钥属于一个来源）。
- **发布（任务 8）**：照旧版 `plugin-github.ts`，用 M27 的 GitHub 登录：仓库 `<login>/<name>`、topic `ohmygame-next-plugin`、`v<version>` 的 Release 带一个 `.tar.gz`（Next 从 GitHub 装插件本来就取 Release 里的第一个 `.tar.gz`）；同一个版本不发两次，同名仓库不是这个插件的不动。不带 npm（旧版的 npm 名字、`files` 列表规则都不要）：发什么由 `check` 定（清单、它引用的文件、`entries` 模块和它旁边的文件，跳过隐藏文件和 `node_modules`）。
- **作者工具（任务 7）**：不做单独的 npm 包，`omg plugin new|check|dev` 就是作者工具，Agent 和人都用它。`new` 照旧版模板的组合（条目、页面、Skill，可选）；`check` 用安装时同一套检查，再试跑条目的例子；`dev` 把文件夹链接装上，文件变了就重载（旧版 `plugin-development.ts` 的做法：停掉插件进程，页面地址带上内容摘要）。
- **页面组件（任务 5）**：依赖 npm 上的 `@ohmygame/plugin-ui`，像游戏 SDK 那样，不重写：把 `plugin-ui.css` 和 `ui/1/` 的组件交给插件页面。Next 的页面是没有源的沙箱 iframe（`srcdoc`），所以由引擎把样式和组件脚本内联进页面，或者给一个只读的路由；它的桥（`connect`、`host.request`）和 Next 的 `postMessage` 约定不同，先只用样式和组件，桥用 Next 自己的。颜色变量已经在传（`plugin-ui.css` 照 `tokens.css`，记忆里旧版的约定）。
- **插件项目（任务 9）**：照旧版，一个插件一个工作区，是一种项目（`ohmygame.json` 里标成插件项目，不另起隐藏项目的机制），对话照常；Agent 带一个写 Next 插件的 Skill（从 `docs/plugins.zh-CN.md` 和 `omg plugin new` 的模板来，旧版那样让参考跟着代码走）；右边是清单概览、条目试跑（表单从条目的 schema 生成）、页面预览、装上、发布。先出草图。
- **TapTap Maker（任务 10）**：等任务 2–4 后看缺什么（Maker 的 MCP 服务器在 Next 里要包成条目或 `programs`）；Maker 账号、Maker 的程序都要维护者真机验。

不做：npm 来源、`personal/` 发布者、多个索引、推荐打分、旧版的锁文件（Next 自带的插件在安装包里，不需要锁版本）、版本并排安装和按项目钉版本（Next 一个插件一个版本）。
