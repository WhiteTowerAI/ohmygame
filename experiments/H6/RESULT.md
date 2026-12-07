# H6：能不能做成一个好装的程序

日期：2026-12-04 · M5 · 复现：`node experiments/H6/build.ts [--keep] [--runs 5]`（在系统临时目录里打、测，做完删掉）

## 结论

**H6 成立，选 A：带一份 Node 运行时，引擎用 Bun 打成一个 ESM 文件。** 三种方式都能打出能用的引擎：
`omg new`、`omg play`（Playwright 的浏览器和系统 Chrome 都行）、网页界面都通过，冷启动都在 0.2 秒以内，
下载 29–41 MB。差别在体积和「跑的是不是测试测的那个运行时」：

- **A（Node 运行时 + 打包）**：41 MB 下载，冷启动 195 ms。引擎跑在和测试、开发一样的 Node 24 上；
  打包不用改代码以外的任何东西；Node 自带 Node.js 基金会的 Developer ID 签名，原样保留。
- **B（Node 单文件 SEA）**：和 A 一样大、一样快，却更麻烦：Node 24 的 SEA 只能跑 CommonJS（ESM 要 Node 25），
  `require` 只认内置模块，要 postject 注入、去签名再重签（变成 ad-hoc 签名），打包还要 5 秒。没有好处，不选。
- **C（`bun build --compile`）**：最小（29 MB 下载，内存少 40 MB），能在一台机器上交叉编译所有平台。
  但引擎就跑在 Bun 上，而测试跑在 Node 上：全部 95 个测试在 Bun 里跑，94 个过；没过的那个是 Bun 的
  `os.homedir()` 不跟着运行中改掉的 `HOME` 走，测试于是把游戏建到了真的家目录里（已删）。
  这种差别测试抓不全，一个人维护承担不起。体积真成问题时（比如桌面壳要带上引擎）再看。

## 数据

M4 Mac mini，macOS 15（Darwin 24.6），Node 24.14.1，Bun 1.4.2，5 次取中位数。冷启动是 `omg stop` 之后
`omg status` 的总时间（`omg` 拉起引擎、等它就绪、拿到答复）。

|  | A  Node 运行时 + 打包 | B  Node 单文件 | C  bun --compile |
| --- | --- | --- | --- |
| 磁盘 | 145.5 MB | 131.1 MB | 76.9 MB |
| 下载（tar.gz） | 40.8 MB | 40.9 MB | 28.8 MB |
| 组成 | omg 0.9、node 113.6、main.mjs 0.6、playwright-core 13.6、网页 2.2 | omg 0.9、omg-engine 114.3、playwright-core 13.6、网页 2.2 | omg 0.9、omg-engine 59.9、playwright-core 13.6、网页 2.2 |
| 打包用时 | 0.2 s | 4.8 s | 0.2 s |
| 冷启动 `omg status` | 195 ms | 191 ms | 184 ms |
| 引擎在跑时 `omg status` | 3 ms | 2 ms | 3 ms |
| 引擎内存（RSS） | 137 MB | 133 MB | 96 MB |
| `omg new` | 通过 | 通过 | 通过 |
| `omg play`（Playwright 的 headless shell） | 通过，0.5 s | 通过，0.5 s | 通过，0.5 s |
| `omg play`（系统 Chrome，`OMG_BROWSER`） | 通过 | 通过 | 通过 |
| 网页界面 | 通过 | 通过 | 通过 |
| 程序里残留的本机路径 | 0 | 0 | 0 |

另一次跑 C 的冷启动是 151 ms、A 是 196 ms：三者的差别在噪声以内。

## 打包时踩到的

1. **playwright-core 不能打进去。** 它在加载时用 `require(path.join(__dirname, "../package.json"))`
   读自己的 `package.json` 和 `browsers.json`，Bun 打包时把 `__dirname` 写成了这台机器上的绝对路径。
   在这台机器上能跑，换一台就启动失败。三种方式都得把它留在外面，作为文件放在引擎旁边的
   `node_modules/playwright-core`（13.6 MB）。A 里 Node 照常解析；C 里编译后的程序只在 Bun 的虚拟目录
   （`/$bunfs/root`）里找包，要用 `createRequire(程序所在目录)` 去拿；B 里的 `require` 只认内置模块，
   要换成 `createRequire(process.execPath)`。
2. **`import.meta.dirname` 会被写死。** 打成 ESM（A）时保持原样，指向 `main.mjs` 所在目录；打成
   CommonJS（B）时 Bun 写成源码目录的绝对路径；编译（C）后是 `/$bunfs/root`。引擎靠它找新游戏模板和
   网页界面。B、C 在实验里是改打包结果让它们找程序旁边；A 只要把模板放在 `main.mjs` 旁边。网页界面现在
   找的是 `../../../apps/web/dist`，打包后要改成先找引擎旁边的 `web/`（任务 2）。
3. **主文件不能有顶层 await。** Node 24 的 SEA 只跑 CommonJS，Bun 打 CommonJS 时遇到顶层 await 直接报错。
   `main.ts` 已改成 `async function main()`，对 A、C 没影响。
4. **`omg` 现在跑 `$OMG_NODE <入口> serve …`。** A 正好合用：`omg` 已经会找自己旁边的
   `../lib/omg/engine/main.mjs`，只差优先用旁边的 `lib/omg/node` 而不是 PATH 里的 `node`（任务 2）。
   B、C 要么套一层启动脚本，要么改 CLI。
5. **旧版桥接用 `process.execPath` 当 Node 去跑旧版 daemon。** A 里它就是带上的 Node；B、C 里是引擎程序本身，
   桥接会坏。

## 以后要带的东西

- **sqlite**：用 Node 内置的 `node:sqlite`（Node 24 里带 SQLite 3.51.2，会打一行实验性警告），什么都不用带。
  Bun 也有 `node:sqlite`，但在 macOS 上用的是系统的 SQLite 3.43.2。
- **sharp**：原生模块（N-API）加 libvips，官方按平台发预编译包（`@img/sharp-<平台>`，每个平台大约 7–8 MB）。
  A 里和 playwright-core 一样放进引擎旁边的 `node_modules`，Node 照常加载。现在的图片处理用纯 JS 的
  pngjs、jpeg-js，真要缩放、转格式再加。没装，没实测。
- **ffmpeg**：三种方式都一样，是单独的程序（每个平台几十 MB）。不打进安装包，第一次要用时下载到
  `<home>/tools/`，校验哈希后再用。没实测。

## 没测的

- 只在 macOS arm64 上测。Linux 和 Intel Mac 要在任务 3 的安装测试里补；Windows 不在 M5 里。
- 用 curl 下载的文件不带隔离属性，Gatekeeper 不拦；桌面壳走 DMG 时才需要签名和公证（H8）。
- B、C 交叉编译到别的平台没试（要下载对应平台的运行时）。
