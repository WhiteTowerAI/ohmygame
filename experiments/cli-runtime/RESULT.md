# 实验：CLI 客户端用什么写（2026-12-04）

## 问题

引擎肯定用 TS（插件、模型 SDK、游戏工具链都在 JS 生态里）。这个实验只回答一个问题：**命令行客户端**用 TS（跑在 Node 或 Bun 上）、Go 还是 Rust？

## 方法

- `engine.ts` 是一个假引擎：生成一份 80 个条目的命令目录（`catalog.json`，结构和真实目录一样），并在本机提供 HTTP 接口。
- 每种做法都实现了同样的三个操作：
  - `version`：只打印版本，量纯启动时间；
  - `help`：读 `catalog.json`，列出全部命令；
  - `status`：读 `endpoint.json`，带 token 发一次 HTTP 请求，打印结果。
- `bench.ts`：每个格子先热身 5 次，再跑 40 次，量的是墙钟时间，包括创建进程。原始表格在 `results.md`。

## 结果

Apple M4，macOS，Node v24.14.1，Bun 1.4.2。p50 / p95，单位毫秒：

| 做法 | version | help（80 个条目） | status（一次 HTTP） | 体积 |
| --- | --- | --- | --- | --- |
| Node + TS 源码（fetch） | 45.7 / 54.2 | 47.4 / 58.6 | 63.2 / 72.2 | 需要 Node |
| Node + 打包后的 JS（fetch） | 20.5 / 26.4 | 19.9 / 23.9 | 36.8 / 43.0 | 需要 Node |
| Node + 打包后的 JS（node:http） | 28.4 / 30.8 | 28.2 / 32.6 | 30.8 / 32.9 | 需要 Node |
| Node + 打包 + 编译缓存 | 28.6 / 33.7 | 28.5 / 32.2 | 30.8 / 32.3 | 需要 Node |
| Bun + TS 源码 | 11.9 / 14.4 | 12.1 / 13.0 | 17.0 / 22.8 | 需要 Bun |
| Bun 编译成单个程序 | 11.3 / 14.2 | 11.6 / 14.4 | 15.9 / 16.6 | 62.2 MB |
| Go | 2.6 / 4.6 | 2.9 / 4.5 | 3.1 / 4.1 | 5.7 MB |
| **Rust** | **1.6 / 2.6** | **1.4 / 1.5** | **1.6 / 1.8** | **0.8 MB** |

另外，之前在主仓库测过：用 Electron 当 Node 运行 launcher，热启动约 40 ms。

## 看到了什么

1. **全部都达到了 H3 的标准**（只读命令 p50 < 100 ms）。对 Agent 来说差别没有意义：Agent 想一步要几秒。
2. **差别在三个地方**：
   - **人能感觉到**：按 Tab 补全的每一次，以及脚本里循环调用几百次命令。20–30 ms 和 1.6 ms 的差别，在这里会被放大。
   - **安装**：Rust 0.8 MB、Go 5.7 MB，都不需要任何运行时；Bun 62 MB；Node 版本要求机器上先有 Node。
   - **不在本机跑引擎的地方**：云端沙箱、CI、远程连接引擎时，客户端越小越好。
3. **Node 的细节**：直接跑 TS 源码，每次要多花约 25 ms 去掉类型和加载多个文件，所以发布时必须打包。`node:http` 在启动时就加载，让 `version` 慢了 8 ms；`fetch` 用到时才加载，但第一次请求要多花约 6 ms。在这个规模下，编译缓存没有效果。
4. **Rust 比 Go 快约 2 倍，体积小约 7 倍。**

## 选项

| 方案 | 好处 | 代价 |
| --- | --- | --- |
| A. 全部用 TS，CLI 用 Bun 编译 | 只有一种语言；可以和引擎共用代码 | 约 11 ms；62 MB；CLI 和引擎共用代码，协议里容易混进只有 TS 能理解的东西 |
| B. **CLI 用 Rust，引擎用 TS** | 约 1.6 ms；0.8 MB；不需要运行时；可以照 uv 的做法，由这个很小的程序负责下载和管理 Node 运行时以及引擎；**CLI 本身就证明了协议和语言无关**，别人用任何语言做前端都行 | 多一种语言；协议里少量固定的结构要在 Rust 里再写一份，用「Rust 客户端对着 TS 引擎跑端到端测试」来保证两边一致 |
| C. CLI 用 Go，引擎用 TS | 约 3 ms；写起来比 Rust 快 | 体积是 Rust 的 7 倍；性能和生态都不如 Rust |

## 结论（待维护者确认）

**推荐 B。**

- CLI 是由目录驱动的：参数、帮助、补全都在运行时从 `catalog.json` 生成，所以引擎加新能力，CLI 不用改代码，客户端的代码量会一直很小。
- 用 Rust 写，能拿到原生程序的手感、最小的安装体积，以及「协议和语言无关」的证明。
- 引擎、SDK、网页界面都还是 TS。

## 复现

```sh
cd experiments/cli-runtime
esbuild ts/cli.ts --bundle --platform=node --format=esm --outfile=out/cli.mjs
esbuild ts/cli-http.ts --bundle --platform=node --format=esm --outfile=out/cli-http.mjs
bun build --compile ts/cli-http.ts --outfile out/omg-bun
(cd go && go build -ldflags="-s -w" -o ../out/omg-go .)
(cd rust && cargo build --release && cp target/release/omgbench ../out/omg-rust)
node bench.ts
```
