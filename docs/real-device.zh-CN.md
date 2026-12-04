# 真机验证清单（交给维护者）

两份：[M4 手机和账号](#m4手机和账号)、[M5 干净电脑上安装](#m5干净电脑上安装)。

## M4：手机和账号

M4 任务 8：H4（手机）和 H7（账号）里只有真手机、真账号才能验证的部分。Claude 用手机视口、假登录服务和假云端都走过一遍（`experiments/web-flows.ts --lan`），这里是剩下的。大约 15 分钟。

全部在一个临时数据目录里做，不碰 `~/.ohmygame-next`；做完删掉。

### 准备

```sh
cd ~/Git/ohmygame-next && bun install && bun run build:web && bun run build:cli
alias omg="$PWD/crates/omg/target/release/omg"
export OMG_HOME="$(mktemp -d)/home"
# 公开值：旧仓库的 GitHub 变量 VITE_SUPABASE_URL、VITE_SUPABASE_PUBLISHABLE_KEY、CLOUD_API_URL
omg config set auth.url <VITE_SUPABASE_URL>
omg config set auth.key <VITE_SUPABASE_PUBLISHABLE_KEY>
omg config set cloud.url https://cloud.ohmygame.ai
cd "$(mktemp -d)" && omg new real-test && cd real-test
```

### 手机（H4）

电脑和手机连同一个 Wi-Fi。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 1 | `omg pair`，手机相机扫终端里的二维码 | 手机浏览器打开项目列表，有 real-test |
| 2 | 点 real-test | 游戏在最上面；按住屏幕，方块朝手指走 |
| 3 | 另一台手机（或无痕窗口）打开 `omg pair` 打印的地址，手动输入配对码 | 同样进入项目列表 |
| 4 | `omg devices` | 两台设备，名字像「iPhone」「iPhone 2」 |

### 账号（H7）

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 5 | `omg login github`（或 google） | 浏览器打开授权页；授权后页面写「Signed in to OhMyGame as …」；终端写同样的名字 |
| 6 | `omg whoami --json`；`ls "$OMG_HOME"` | 名字和邮箱，`keptIn` 是 `macOS Keychain`；目录里没有 `account.json`。「钥匙串访问」里能搜到「OhMyGame Next」，账户是 `$OMG_HOME` 的路径 |
| 7 | `omg logout`，再 `omg login 你的邮箱`，收到邮件后 `omg login 你的邮箱 --code <码>` | 两步都成功 |
| 8 | 手机上点右上角头像 | 同一个账号（手机用电脑的登录） |

### 分享（不上架）

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 9 | `omg share` | 预览：以你的名字分享、两个文件（`game.js`、`index.html`），不上传 |
| 10 | `omg share --yes` | 一个链接；手机打开能玩，按住屏幕能动 |
| 11 | 网页项目页点「Share」 | 二维码和同一个链接；手机扫码打开 |
| 12 | 改一下 `game.js`（比如颜色），手机上点「Share this version」 | 刷新链接看到改动 |
| 13 | 账号的游戏列表（account.ohmygame.ai） | real-test 在列表里，没有上架 |

**不要跑 `omg publish`**：测试游戏一律不上架。

### 收尾

```sh
omg unshare --yes        # 链接失效
omg logout              # 也删掉钥匙串里那一项
omg unpair iPhone; omg unpair "iPhone 2"
omg stop
game="$(dirname "$PWD")"; cd ~ && rm -rf "$(dirname "$OMG_HOME")" "$game"
```

### 记下来

哪一步和「应该看到」不一样，写下步骤号、看到了什么、手机型号和系统版本，交给 Claude。全部通过就在 [计划](plan.zh-CN.md) 里勾上任务 8。

## M5：干净电脑上安装

M5 任务 7：一台没装过 Node、Bun、OhMyGame 的 Mac（或新建一个 macOS 用户），用安装命令装，新建游戏、试玩，打开桌面壳，再卸载。Claude 在临时假 HOME 里走过同样的路（`bun run package --desktop` 的自检、`test/install.test.ts`），这里看真机和真界面。大约 15 分钟。

### 在开发机上准备

```sh
cd ~/Git/ohmygame-next && bun install
# 公开值，同上面 M4 的「准备」；不设也行，之后用 omg config set
export OMG_DEFAULT_AUTH_URL=<VITE_SUPABASE_URL> OMG_DEFAULT_AUTH_KEY=<VITE_SUPABASE_PUBLISHABLE_KEY> OMG_DEFAULT_CLOUD_URL=https://cloud.ohmygame.ai
bun run package --desktop          # 最后几行应是 desktop shell: ok
cp install.sh dist/ && cd dist && python3 -m http.server 8000
```

用 `curl` 下载和真实用户一样，文件不带隔离属性；用隔空投送或浏览器下载会带上，测的就不是同一条路了。

### 在干净的 Mac 上

`<开发机>` 是开发机的局域网地址（系统设置 › Wi-Fi › 详细信息）。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 1 | `which node bun omg` | 三个都找不到 |
| 2 | `curl -fsSL http://<开发机>:8000/install.sh \| OMG_DOWNLOAD_URL=http://<开发机>:8000 sh` | `Installed omg 0.1.0-next …`、`The desktop app is in ~/Applications.`，以及把 `~/.local/bin` 加进 PATH 的那一行 |
| 3 | 照着加 PATH，开一个新终端，`omg status` | 一秒左右出来引擎信息 |
| 4 | `omg config list` | 设了默认值的三项后面写着 `(default)` |
| 5 | `cd ~/Desktop && omg new test-game && cd test-game && omg play` | `Played "test-game" …`。没有 Chrome 时会说找不到浏览器：记下来 |
| 6 | 在「应用程序」或 `~/Applications` 里双击「OhMyGame Next」 | 不弹安全警告；窗口打开，是项目列表，有 test-game；程序坞有图标；菜单栏有一个小圆角方块 |
| 7 | 聚焦搜索（⌘ 空格）输入 OhMyGame | 能不能搜到这个 app：记下来（它是个链接） |
| 8 | 点 test-game；再点游戏上方的「Open in browser」 | 窗口里游戏能玩，方向键能动；默认浏览器打开同一个游戏 |
| 9 | 关掉窗口，再点程序坞的图标 | 关掉后菜单栏图标还在；点程序坞图标窗口回来 |
| 10 | 菜单栏图标 › Open in Browser | 默认浏览器打开项目列表，已登录 |
| 11 | 系统设置里切换浅色和深色 | 窗口跟着变；菜单栏图标在两种模式下都看得清 |
| 12 | 菜单栏图标 › Quit OhMyGame，再 `omg status` | app 退出；引擎还在跑 |

### 收尾

```sh
curl -fsSL http://<开发机>:8000/install.sh | OMG_DOWNLOAD_URL=http://<开发机>:8000 sh -s -- --uninstall
ls ~/Applications ~/.local/bin      # 没有 OhMyGame Next.app 和 omg
rm -rf ~/Desktop/test-game ~/.ohmygame-next
```

开发机上 Ctrl-C 停掉 `http.server`，删掉 `dist/install.sh`。

### 记下来

同上：哪一步和「应该看到」不一样，写下步骤号、看到了什么、macOS 版本和机型。第 7 步搜不到不算失败，但要写下来。全部通过就在 [计划](plan.zh-CN.md) 里勾上 M5 任务 7。
