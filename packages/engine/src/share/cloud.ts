// OhMyGame's cloud, the parts sharing uses: the publish v1 API that OhMyGame
// already calls (POST /v1/games, POST /v1/games/:id/deployments, …). Signed in
// with the engine's account; nothing here changes the cloud.
import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import type { AccountAccess } from "../account.ts";
import type { Config } from "../config.ts";
import { EngineError } from "../errors.ts";
import { netFetch } from "../network.ts";

export interface CloudGame {
  id: string;
  publisherId: string;
  title: string;
  /** The bare game. */
  playUrl: string;
  /** The page to send people to; older clouds leave it out. */
  pageUrl?: string;
  currentDeploymentId: string | null;
}

export interface CloudDeployment {
  id: string;
  gameId: string;
  publishedAt: string;
}

/** One of the account's shared games, as `GET /v1/me/games` lists it (the cloud's ManagedCommunityGame). */
export interface MyGame {
  id: string;
  title: string;
  playUrl: string;
  pageUrl?: string;
  coverUrl?: string;
  listingStatus: "listed" | "unlisted";
  publishedAt?: string;
  updatedAt: string;
}

const UPLOAD_TIMEOUT_MS = 10 * 60_000;

export class Cloud {
  readonly #config: Config;
  readonly #account: AccountAccess;
  readonly #fetch: typeof fetch;

  constructor(config: Config, account: AccountAccess, fetcher: typeof fetch = netFetch) {
    this.#config = config;
    this.#account = account;
    this.#fetch = fetcher;
  }

  /** Throws unless both the cloud and a sign-in are there, before anything is built. */
  ready(): { url: string; user: NonNullable<ReturnType<AccountAccess["user"]>> } {
    const url = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    if (!url) throw new EngineError("unavailable", "Sharing isn't set up on this engine: it needs OhMyGame's cloud address.", { next: "omg config set cloud.url <url>", retryable: false });
    const user = this.#account.user();
    if (!user) throw new EngineError("auth_required", "Sharing needs you signed in to OhMyGame.", { next: "omg login" });
    return { url, user };
  }

  /** The game, or undefined when it's gone or isn't this account's. */
  async game(id: string, signal?: AbortSignal): Promise<CloudGame | undefined> {
    try {
      return await this.#request<CloudGame>(`/v1/games/${encodeURIComponent(id)}`, { signal });
    } catch (cause) {
      if (cause instanceof CloudError && (cause.status === 404 || cause.status === 403)) return undefined;
      throw cause;
    }
  }

  /** Every game this account has shared, listed or not. */
  async myGames(signal?: AbortSignal): Promise<MyGame[]> {
    const profile = await this.#request<{ games?: MyGame[] } | undefined>("/v1/me/games", { signal });
    return profile?.games ?? [];
  }

  createGame(title: string, signal?: AbortSignal): Promise<CloudGame> {
    return this.#request("/v1/games", { method: "POST", json: { title }, idempotencyKey: `game-${randomUUID()}`, signal });
  }

  /** Uploads a zip as the game's new version; the same zip again is answered with the same deployment. */
  deploy(gameId: string, zip: { file: string; bytes: number; sha256: string }, signal?: AbortSignal): Promise<{ game: CloudGame; deployment: CloudDeployment }> {
    return (async () => {
      const form = new FormData();
      form.set("metadata", JSON.stringify({ artifactSha256: zip.sha256, artifactBytes: zip.bytes }));
      form.set("artifact", await openAsBlob(zip.file, { type: "application/zip" }), "game.zip");
      return this.#request<{ game: CloudGame; deployment: CloudDeployment }>(`/v1/games/${encodeURIComponent(gameId)}/deployments`, {
        method: "POST",
        body: form,
        idempotencyKey: `deploy-${gameId}-${zip.sha256}`,
        signal,
        timeoutMs: UPLOAD_TIMEOUT_MS,
      });
    })();
  }

  async setListing(id: string, status: "listed" | "unlisted", signal?: AbortSignal): Promise<void> {
    await this.#request(`/v1/games/${encodeURIComponent(id)}/listing`, { method: "PUT", json: { status }, signal });
  }

  async deleteGame(id: string, signal?: AbortSignal): Promise<void> {
    await this.#request(`/v1/games/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  }

  async #request<T>(pathname: string, options: { method?: string; json?: unknown; body?: FormData; idempotencyKey?: string; signal?: AbortSignal | undefined; timeoutMs?: number } = {}): Promise<T> {
    const { url } = this.ready();
    const token = await this.#account.accessToken(options.signal);
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (options.json !== undefined) headers["content-type"] = "application/json";
    if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
    let response: Response;
    try {
      response = await this.#fetch(`${url}${pathname}`, {
        method: options.method ?? "GET",
        headers,
        ...(options.json !== undefined ? { body: JSON.stringify(options.json) } : options.body ? { body: options.body } : {}),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch (cause) {
      if (options.signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
    }
    if (response.status === 204) return undefined as T;
    const body = (await response.json().catch(() => undefined)) as { error?: { code?: string; message?: string } | string } | undefined;
    if (!response.ok) {
      const error = typeof body?.error === "string" ? { code: body.error } : body?.error;
      throw new CloudError(response.status, error?.message ?? `The cloud answered ${response.status}${error?.code ? ` (${error.code})` : ""}.`);
    }
    return body as T;
  }
}

export class CloudError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }

  toEngineError(): EngineError {
    if (this.status === 401) return new EngineError("auth_required", `OhMyGame's cloud didn't take the sign-in: ${this.message}`, { next: "omg login" });
    if (this.status === 413) return new EngineError("invalid_input", `The game is too large to share: ${this.message}`);
    if (this.status === 429 || this.status >= 500) return new EngineError("unavailable", this.message, { retryable: true });
    if (this.status === 400) return new EngineError("invalid_input", this.message);
    return new EngineError("failed", this.message);
  }
}
