# 订阅：云端的模型中转，和 Next 怎么接

M29 任务 2（2026-12-06）。读的是 `ohmygame-cloud` 的 `origin/main`（`apps/api/src/account/`、`apps/api/src/cloud-models/`、`README.md`、`docs/free-cloud-models.md`）和 OhMyGame 旧版删掉账号模型之前的代码（`b2c49055a^` 的 `src/daemon/account-connection.ts`、`account-service-client.ts`、`managed-3d.ts`、`seedance-video.ts`），只读；中转本身（`ohmygame-newapi`）没有在本机，按 New API 的公开说明。没调过真接口：要账号，花的是真额度。

## 云端有什么

### 中转

- 中转是 [New API](https://github.com/QuantumNous/new-api)（仓库 `ohmygame-newapi`），对外在 `https://api.ohmygame.ai`，管钱包额度、记用量；云端（`cloud.ohmygame.ai`）管账号、Stripe 订阅、给钱包加额度，不让应用直接碰 New API 的管理接口。
- **换 key**：`POST <云端>/api/credential`，带 Supabase 的访问令牌（`Authorization: Bearer`，Next 的账号已经有）。云端第一次会给这个账号在 New API 建一个用户，再取（没有就建）一个名为 `ohmygame` 的令牌，答 `{ data: { base_url: "https://api.ohmygame.ai/v1", api_key: "sk-…" } }`。同一个账号多次换到的是同一个 key；它是长期的，不随登录过期。
- **用这个 key**：New API 照 OpenAI 的接口：`GET /v1/models`（这个 key 能用的模型 id）、`POST /v1/chat/completions`、`/v1/responses`、`/v1/images/generations`，也说 Anthropic 的 `/v1/messages`。哪个模型走哪种格式看中转里的渠道怎么配，只有真中转能答；New API 的 `/v1/responses` 在一些版本、一些渠道上有过问题（[issue 3492](https://github.com/QuantumNous/new-api/issues/3492)）。旧版的分支里还有视频（`/v1/video/generations`，参考图先传到云端 `POST /api/media`）和 3D（`/v1/3d/generations`），是 `ohmygame-newapi` 自己加的。
- **余额和用量**：`GET <云端>/api/usage?page=N`，带 Supabase 令牌，答 30 天的 `summary`（`total_spend`、`available_balance`、`total_requests`、`currency: "USD"`）和每页 20 条的 `logs`（时间、模型、令牌名、输入输出 token、花费）。账户面板（`account.ohmygame.ai`）用的就是它。
- **额度用完**：New API 拒绝请求（一般是 403，消息说额度不足），中转不另外报。
- **免费的云端模型**（和钱包无关）：`GET /v1/cloud/catalog`（不用登录）、`GET /v1/me/quotas`、`POST /v1/cloud/3d/jobs`（`Idempotency-Key`、参考图 base64）、`GET /v1/cloud/jobs/:id`、`/result`（GLB），现在只有 Hyper3D Rodin 一家，每人每天 20 点。旧版现在的 `src/daemon/cloud-models.ts` 还在用它。

### 旧版怎么用过（2026-09-28 改成先自带 key 时删了）

- 登录后换 key，再 `GET <base_url>/models` 列模型；在内嵌的 Pi 里登记一个 `ohmygame` 服务商：`api: "openai-responses"`、`baseUrl` 是中转、key 直接给 Pi（在内存里）。模型只留 Pi 自己目录里认得的 id（从那里取上下文长度、能不能推理、能不能看图），价格记 0（钱在钱包里算），名字带 `-image` 的不当对话模型。
- 图片用同一个 key 调中转的 `/v1/images/generations`；视频、3D 走上面说的分支接口。
- 只给了内嵌的 Pi；Claude Code、Codex 那时不经过它。

## Next 怎么做

1. **网关在引擎里**：引擎自己的端口（只听 `127.0.0.1`，LAN 的那个服务不开它）上加 `/gateway/v1/*`，原样转给 `<base_url>/*`：方法、路径、查询、请求体照转，流式（SSE）一块一块地转回去，客户端断了就断上游。去掉 `cookie`、`host`、进来的认证头，换成中转的 key。
2. **本机认证**：网关只认引擎发的一个本机 key（`omg-gw-…`，随机，存在引擎目录的机密里，能重新生成），`Authorization: Bearer` 或 `x-api-key` 都认（Claude Code 两种都会发）。拿到它的程序只能在这台电脑上花这个账号的额度，和引擎的令牌一个级别；账号的令牌和中转的 key 不出引擎。
3. **中转的 key**：第一次用时换，存成引擎目录的一份机密（记着是哪个账号、哪个云端换的），换了账号或退出登录就删；中转答 401 时重换一次再试。`base_url` 必须是 https（测试的本机地址除外），照旧版。
4. **模型列表**：网关的 `GET /gateway/v1/models` 就是中转的；引擎缓存几分钟，给服务商页和 Agent 菜单用。
5. **Pi**：Pi 的 `models.json` 里一个 `ohmygame` 服务商，`baseUrl` 指网关，key 用 `$变量` 从环境里读本机 key（M25 的做法，不落盘）。接口照旧版用 `openai-responses`；模型照旧版只留 Pi 认得的 id、价格记 0。登录了、又没有别家的 key 时，Pi 默认用它。
6. **Claude Code**：起它时给 `ANTHROPIC_BASE_URL=<网关>`（它自己加 `/v1/messages`）、`ANTHROPIC_AUTH_TOKEN=<本机 key>`，模型用中转里的 Claude 模型。只在对话选了「用 OhMyGame 额度」时给：不选时不碰它自己的订阅（M25 的教训：给了 key 就会换成按量付费）。
7. **Codex**：起 `codex app-server` 时用 `-c` 加一个 `model_providers.ohmygame`（`base_url` 指网关、`env_key` 是放本机 key 的环境变量、`wire_api = "responses"`）和 `model_provider = "ohmygame"`，只在这个进程里，不写人的 `~/.codex/config.toml`。
8. **终端里的 Agent**：引擎的端口每次启动都不一样，写进人的配置文件会过期。所以 `omg setup` 不改它们的配置，而是给一个启动器：先确保引擎在跑，带上上面的环境和参数，再把终端交给 Agent。任务 5 定成 `omg claude` 和 `omg codex`（Pi 不用：对话里它已经用上了）。
9. **`omg gen`**：「OhMyGame」媒体服务商：图片走中转的 `/v1/images/generations`（模型照中转的列表，`gpt-image`、名字带 `image` 的）；3D 走云端的免费额度（`/v1/cloud/3d/jobs`，照旧版的 `cloud-models.ts`）。视频要先传参考图、接口是分支自己的，先不做，写进对照表。
10. **余额和用量**：一个条目读 `/api/usage`，设置「账户」显示余额和 30 天用量，充值链接到 `account.ohmygame.ai`；中转说额度不足时，对话和生成说「OhMyGame 额度用完了」加链接。
11. **测试**：`test/fakes.ts` 加假中转（`/api/credential`、`/api/usage`、`/v1/models`、三种格式、流式、401 和额度不足）和假的免费 3D；真 Pi、真 Claude Code、真 Codex 对着假中转各跑一句（它们能改地址）。真中转、真额度交给维护者（真机清单加一行）。

## 没定的、要维护者答的

- 真中转现在开着哪些模型、`/v1/messages` 和 `/v1/responses` 各对哪些模型能用：决定 Claude Code、Codex 能不能用额度，没 key 时没法查。
- 新账号有没有赠送额度：只登录、不充值的人能不能直接用，决定首页要不要先提示充值。
