# 真机验证清单（交给维护者）

M4 任务 8：H4（手机）和 H7（账号）里只有真手机、真账号才能验证的部分。Claude 用手机视口、假登录服务和假云端都走过一遍（`experiments/web-flows.ts --lan`），这里是剩下的。大约 15 分钟。

全部在一个临时数据目录里做，不碰 `~/.ohmygame-next`；做完删掉。

## 准备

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

## 手机（H4）

电脑和手机连同一个 Wi-Fi。

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 1 | `omg pair`，手机相机扫终端里的二维码 | 手机浏览器打开项目列表，有 real-test |
| 2 | 点 real-test | 游戏在最上面；按住屏幕，方块朝手指走 |
| 3 | 另一台手机（或无痕窗口）打开 `omg pair` 打印的地址，手动输入配对码 | 同样进入项目列表 |
| 4 | `omg devices` | 两台设备，名字像「iPhone」「iPhone 2」 |

## 账号（H7）

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 5 | `omg login github`（或 google） | 浏览器打开授权页；授权后页面写「Signed in to OhMyGame as …」；终端写同样的名字 |
| 6 | `omg whoami --json`；`ls "$OMG_HOME"` | 名字和邮箱，`keptIn` 是 `macOS Keychain`；目录里没有 `account.json`。「钥匙串访问」里能搜到「OhMyGame Next」，账户是 `$OMG_HOME` 的路径 |
| 7 | `omg logout`，再 `omg login 你的邮箱`，收到邮件后 `omg login 你的邮箱 --code <码>` | 两步都成功 |
| 8 | 手机上点右上角头像 | 同一个账号（手机用电脑的登录） |

## 分享（不上架）

| # | 做什么 | 应该看到 |
| --- | --- | --- |
| 9 | `omg share` | 预览：以你的名字分享、两个文件（`game.js`、`index.html`），不上传 |
| 10 | `omg share --yes` | 一个链接；手机打开能玩，按住屏幕能动 |
| 11 | 网页项目页点「Share」 | 二维码和同一个链接；手机扫码打开 |
| 12 | 改一下 `game.js`（比如颜色），手机上点「Share this version」 | 刷新链接看到改动 |
| 13 | 账号的游戏列表（account.ohmygame.ai） | real-test 在列表里，没有上架 |

**不要跑 `omg publish`**：测试游戏一律不上架。

## 收尾

```sh
omg unshare --yes        # 链接失效
omg logout              # 也删掉钥匙串里那一项
omg unpair iPhone; omg unpair "iPhone 2"
omg stop
game="$(dirname "$PWD")"; cd ~ && rm -rf "$(dirname "$OMG_HOME")" "$game"
```

## 记下来

哪一步和「应该看到」不一样，写下步骤号、看到了什么、手机型号和系统版本，交给 Claude。全部通过就在 [计划](plan.zh-CN.md) 里勾上任务 8。
