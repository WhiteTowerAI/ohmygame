# H7 调研：引擎持有账号会话

日期：2026-12-04 · M4 任务 2 · 只读：读旧版和云端的代码，查生产 Supabase 公开的 `/auth/v1/settings`；没有登录任何账号。

## 结论

**H7 的前提成立，不需要改云端。** 引擎自己调用 Supabase Auth 的 HTTP 接口就能拿到和旧版一样的会话：

- **电脑上用浏览器回调（GitHub、Google）**：PKCE，回调地址 `http://127.0.0.1:<任意端口>/auth/callback/<随机>`。旧版桌面端一直在用这个形式（`src/desktop/oauth.ts`：随机端口加随机路径），所以生产的回调白名单已经允许它。引擎直接用自己的地址收回调。
- **邮箱验证码**：哪里都能用，包括手机、SSH、没有浏览器的机器。旧版也在用。
- **设备码**：不做。Supabase 没有，要云端新加接口；邮箱验证码已经覆盖了「没有浏览器」的情况。

**手机不需要自己登录。** 手机是配对设备，通过电脑上的引擎做事；电脑上登录过，手机上的分享和发布就用这个会话。电脑上没登录时，手机界面用邮箱验证码登录，请求也是引擎发的。手机做不了浏览器回调：回调只能回到 `127.0.0.1`，手机上的 `127.0.0.1` 是手机自己。

## 查到的事实

| 问题 | 答案 | 出处 |
| --- | --- | --- |
| 生产开了哪些登录方式 | 邮箱、GitHub、Google；手机号没开；允许注册 | 生产 `/auth/v1/settings`（公开，只读） |
| 旧版怎么登录 | 桌面端：GitHub/Google 走 PKCE 回调到 `127.0.0.1` 的随机端口；邮箱验证码（`signInWithOtp` + `verifyOtp`，第一次会建账号） | `src/renderer/auth.tsx`、`src/desktop/oauth.ts` |
| 云端认什么 | 直接验 Supabase 的 access token（JWKS），`Authorization: Bearer` | 云端 `apps/api/src/auth.ts` |
| 发布用的接口 | `POST /v1/games`、`POST /v1/games/:id/deployments`、`PUT /v1/games/:id/listing` 等 | 旧版 `src/daemon/publish/client.ts` |
| Supabase 地址和 key 从哪来 | 公开值（打进旧版应用里），在仓库的 GitHub 变量 `VITE_SUPABASE_URL`、`VITE_SUPABASE_PUBLISHABLE_KEY` | 旧版 `.github/workflows/release-desktop.yml` |

## 引擎要用的 Supabase 接口（都带 `apikey: <publishable key>`）

| 做什么 | 请求 |
| --- | --- |
| 发验证码 | `POST /auth/v1/otp` `{ email, create_user: true }` |
| 用验证码换会话 | `POST /auth/v1/verify` `{ type: "email", email, token }` |
| 浏览器登录 | 打开 `/auth/v1/authorize?provider=github&redirect_to=…&code_challenge=…&code_challenge_method=s256` |
| 回调换会话 | `POST /auth/v1/token?grant_type=pkce` `{ auth_code, code_verifier }` |
| 续期 | `POST /auth/v1/token?grant_type=refresh_token` `{ refresh_token }`（refresh token 用一次就换新的，要原子地存） |
| 退出 | `POST /auth/v1/logout`（带 access token） |

## 风险和以后

- 会话存在 `<home>/account.json`（只有本人可读）。比旧版的浏览器存储好不到哪里去；系统钥匙串放到 M5（安装和壳）。
- 所有配对设备共用电脑上的会话：配对等于信任，和 [手机配对的决定](../../docs/decisions.md) 一致。`omg unpair` 收回。
- 真登录要一个真账号。按规则不碰维护者的账号：任务 3 用假的 Supabase 测，真账号登录（以及只分享、不上架的真发布）在任务 8 交给维护者，或者等维护者给一个测试账号。
