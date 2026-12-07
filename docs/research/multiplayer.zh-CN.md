# 多人游戏：旧版怎么做、Next 怎么搬（M23 任务 1）

2026-12-05。只读了旧版（`~/Git/ohmygame` 的 `origin/dev`）和云端仓库，没改它们。

## 旧版是什么样

**分三块，两块在浏览器，一块是服务。**

1. **浏览器 SDK**（`packages/game-sdk`，npm 上的 `@ohmygame/game-sdk` 0.0.1）。`client.js` 是 `init()`、存档、排行榜、登录；`multiplayer.js` 是房间客户端（Colyseus 的 WebSocket，`createMultiplayerClient`）。游戏自己的规则（`server/rules.ts`，`defineGame` 回合制、`defineRealtimeGame` 实时）也跑在玩家的浏览器里：有私有视图的由一个玩家当主机（`host`），没有的每个浏览器一起算（`lockstep`）；`owner` 房间没有规则，各页跑各自的玩家。规则的模拟测试 `simulateRoom` 也在 SDK 里（`testing`）。
2. **游戏服务**（`packages/server`，私有，约 3900 行；内置玩法 `packages/games`，约 400 行：gomoku、stones、arena、roam）。Colyseus 0.18 加 express：房间、匹配、邀请码、断线重连、消息限速；访客令牌和 OhMyGame 账号令牌（`jose`）；存档和排行榜（托管的用 Postgres，本机的在内存）；本机还有假账号服务（输个名字就登录，同一个名字在哪个浏览器都是同一个人）。房间存在 `node:sqlite`。
3. **应用里的接线**（`src/daemon/local-multiplayer.ts` 201 行、`multiplayer-workspace.ts` 397 行）。Agent 调 `multiplayer_setup`：应用起一个只听 127.0.0.1 的服务（端口 43139，被占就随便一个），按玩法登记一个本机部署（名字里带玩法、人数、方式，比如 `local-arena-4p-v1`），往游戏里写 `src/ohmygame/client.js`、`multiplayer.js`、说明、`public/manifest.json`（`multiplayer` 一段）和 `multiplayer.json`。应用重启后，预览、试玩前再起服务、重新登记，端口变了就改两个文件里的 `serverUrl`。`custom` 先用 esbuild 打包 `server/rules.ts`，在 worker 里读它的模式、人数、节拍（10 秒超时），只为了检查和定部署名，规则本身不在服务里跑。Agent 用 `game_use` 一人开一个会话测两边。

**分享以后**：游戏服务托管在 `https://games.ohmygame.ai`，就是旧版仓库的 `packages/games/src/server.ts` 部署在 Railway 上；云端仓库（`ohmygame-cloud`）不管房间，只回答「这个游戏是谁的」。发布时应用用发布者的令牌 `POST /v1/games/:gameId/deployments`，带 `{ mode, adapterId, maxClients, roomPolicy, reconnectSeconds }`；服务问云端 `GET /v1/games/:gameId` 确认是发布者的，按设置定部署名（同样的设置得到同一个部署），返回后写进上传的 `manifest.json`。每个游戏最多 50 个部署。

**版本**：SDK 0.0.1 是 2026-11-19 发的（提交 71bef9a62）。之后 `packages/game-sdk/src` 没改过，`packages/server`、`packages/games` 只有两个提交。所以 `origin/dev` 的服务和 npm 上的 0.0.1 说同一种协议。房间协议在加入时协商（`protocolVersion`、`minProtocolVersion`），服务只升 `max` 不降 `min`。

## Next 怎么做

### 照搬的：游戏服务（复制，不重写）

分享后的房间在 `games.ohmygame.ai`，本机的房间要和它一模一样，游戏才能在本机测好、分享后照样能玩。重写一个兼容的 Colyseus 服务要把 1482 行的 `turn-room.ts` 的每个细节（重连、座位接管、限速、快照序号）都做对，测试却只能拿旧版当参照，不如直接用旧版的代码。

- **放哪**：`packages/game-server/`，从旧版 `packages/server/src` 和 `packages/games/src` 复制，头上注明来源和提交，`NOTICE.md` 写 Apache-2.0。由脚本 `scripts/game-server.ts --ref <提交>` 复制（和 `scripts/ohmygame-ui.ts` 一样），不手改；要改的地方先在旧版改，再复制。
- **复制哪些**：`service.ts`、`turn-room.ts`、`auth.ts`、`client-address.ts`、`deployment-registration.ts`、`local-accounts.ts`、`game-data.ts`、`game-data-routes.ts`、`store.ts`、`adapters.ts`、`game.ts`、`define-game.ts`、`index.ts`，玩法的 `arena`、`direction`、`gomoku*`、`match-board`、`roam`、`stones`、`index`。**不要**：`postgres-store.ts`（托管用）、`cli.ts` 和 `dev.ts` 的命令行（独立跑服务用，Next 由引擎起）、`games/src/server.ts`（托管入口）。`index.ts` 要是导出了不复制的文件，脚本改写那几行。
- **依赖**：`@colyseus/core`、`@colyseus/ws-transport`、`express`、`jose`，版本照旧版锁定的；`@ohmygame/game-sdk` 已经有（0.0.1）。`node:sqlite` 在 Next 带的 Node 24 里能用（会打一条实验特性的警告，引擎起服务时把它关掉）。打包：引擎的 Bun 包里多这几个依赖，任务 2 量一下包变大多少。

### 重做的：接线（引擎管，不要守护进程那一套）

旧版的 `local-multiplayer.ts`、`multiplayer-workspace.ts` 是应用守护进程的代码，和它的工具、设置、迁移缠在一起，不复制，在引擎里照着做，顺便去掉绕的地方：

- **服务跟着引擎**：第一次要用时起（`multiplayer setup`、预览或试玩一个有多人的游戏、SDK 要本机的存档登录），引擎停了它也停。只听 127.0.0.1，固定端口 43139，被占就换一个。
- **不改游戏里的地址**：旧版端口变了要回头改两个文件的 `serverUrl`。Next 的预览服务器在发 `manifest.json` 时写上本机服务现在的地址，文件本身不动，端口怎么变都不用改文件。（原想同源转发 `/__ohmygame/game-service/`、写相对地址，让手机也连得上；任务 2 验证了不行：SDK 只认绝对地址、路径必须是 `/`、http 只认 localhost。）
- **规则检查不用 esbuild**：旧版用 esbuild 打包 `server/rules.ts` 只是为了读模式、人数、节拍。Next 带的 Node 24 能直接读 TypeScript（去类型），在 worker 里 `import()` 规则文件，`@ohmygame/game-sdk` 指到引擎自带的那份；规则 import 了别的游戏文件也能读。读不了时（比如用了要编译的 TS 写法）说清楚哪一行。这样不用给每个平台带 esbuild 的二进制。
- **存档、排行榜、登录在分享前也能用**：`omg sdk setup` 现在说「分享前存档只在浏览器里」。有了本机服务，预览发出去的 `manifest.json` 指向它，假账号能登录，排行榜能看。分享的那份照旧改成云端的地址。

### 分享

`omg share`、`publish` 时，游戏有多人部署就照旧版向游戏服务登记（`POST /v1/games/:gameId/deployments`），把返回的部署写进上传的 `manifest.json`；本机的 `manifest.json` 不动。只用假游戏服务测（`test/fakes.ts` 加一个）。导出（`omg export`）不登记，和旧版一样。

### 试玩

（任务 4 做成了：步骤前写 `2:` 是一个玩家的，不写是所有玩家同时；`type {{1:#code}}` 打出另一个玩家页面上的字，用来传邀请码；`omg play` 是一次跑完的，不像 `game_use` 能停下来看了再接着走。）旧版靠 `game_use` 一人一个会话。Next 的 `omg play` 加 `--players N`：N 个独立的浏览器上下文（各自的存储，所以各是一个访客），同一份脚本按玩家分别给输入，截图、日志、`__OHMYGAME_PLAYTEST__.snapshot()` 按玩家分开，最后比一比各页看到的房间序号和状态是否一致。上限 4，和旧版一样。

## 风险和要先验证的

- Colyseus 0.18 在引擎的 Bun 打包里能不能跑（它用 `ws`、`express` 5）；不能就把服务放成单独的文件，由引擎用自带的 Node 起子进程。
- 测试在 vitest（Node）里跑，引擎在进程内起服务，`node:sqlite` 可用；Bun 下跑的工具脚本不碰它。
- SDK 0.0.1 的 `init()` 认不认同源的相对 `serverUrl`：不认（任务 2），见上。Bun 打包能跑，引擎包从 1.5 MB 变 3.3 MB。
- 旧版本机服务默认 `authPolicy: "anonymous"`，托管的是 `guest-or-account`；本机的假账号要和 SDK 的登录流程对得上（旧版 `local-accounts.ts` 已经是这样）。

## 对任务的影响

计划第 9 节 M23 的第 2–5 项不变；第 2 项先写复制脚本和 `packages/game-server`，再接引擎，量包大小、试 Bun 打包；第 3 项的规则检查按上面不用 esbuild；第 5 项要一个假游戏服务。
