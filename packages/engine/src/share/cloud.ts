// OhMyGame's cloud, the parts sharing uses: the publish v1 API that OhMyGame
// already calls (POST /v1/games, POST /v1/games/:id/deployments, …). Signed in
// with the engine's account; nothing here changes the cloud.
import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { fetchWithTokenRetry, withAbort, type AccountAccess } from "../account/module.ts";
import { serviceUrlProblem, type Config } from "../core/config.ts";
import { EngineError } from "../core/errors.ts";
import { fetchErrorReason, netFetch } from "../core/network.ts";

export type DeploymentStatus = "ready" | "degraded" | "suspended";

export interface CloudGame {
  id: string;
  publisherId: string;
  title: string;
  /** What the community shows under the title; older clouds leave it out. */
  description?: string;
  /** The end of its page's address, `<site>/g/<name>`; older clouds leave it out. */
  name?: string;
  /** The bare game. */
  playUrl: string;
  /** The page to send people to; older clouds leave it out. */
  pageUrl?: string;
  coverUrl?: string;
  currentDeploymentId: string | null;
  deploymentStatus?: DeploymentStatus;
  currentArtifactSha256?: string;
}

export interface CloudDeployment {
  id: string;
  gameId: string;
  artifactSha256?: string;
  status?: DeploymentStatus;
  publishedAt: string;
}

/** One of the account's shared games, as `GET /v1/me/games` lists it (the cloud's ManagedCommunityGame). */
export interface MyGame extends Omit<CommunityGame, "publishedAt" | "author"> {
  listingStatus: "listed" | "unlisted";
  artifactSha256?: string;
  publishedAt?: string;
  updatedAt: string;
}

/** A maker's games and the likes they have in all, as `GET /v1/community/authors/:id` and `GET /v1/me/games` give them. */
export interface CloudProfile {
  author: { id: string; displayName: string; avatarUrl?: string };
  games: MyGame[];
  totalLikes: number;
}

/** A comment on a listed game: plain text, as its writer was named when they wrote it. */
export interface CloudComment {
  id: string;
  body: string;
  createdAt: string;
  author: { id: string; displayName: string; avatarUrl?: string };
}

/** A game listed in OhMyGame's community, as `GET /v1/community/games` gives it (the cloud's PublishCommunityGame). */
export interface CommunityGame {
  id: string;
  title: string;
  description?: string;
  deploymentStatus?: DeploymentStatus;
  /** The end of its page's address, `<site>/g/<name>`; older clouds leave it out. */
  name?: string;
  playUrl: string;
  pageUrl?: string;
  coverUrl?: string;
  publishedAt: string;
  /** When it first went on the community; a new version keeps it. */
  firstListedAt?: string;
  author: { id: string; displayName: string; avatarUrl?: string };
  /** `liked`: whether the account signed in likes it, when one is. */
  stats?: { viewCount: number; likeCount: number; liked?: boolean; commentCount?: number };
}

const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** How long `GET /v1/community/games` results stay cached in memory per cloud + account. */
const COMMUNITY_CACHE_TTL_MS = 5 * 60_000;

export class Cloud {
  readonly #config: Config;
  readonly #account: AccountAccess;
  readonly #fetch: typeof fetch;
  #communityCache?: { at: number; for: string; limit: number | undefined; games: CommunityGame[] };
  #communityCacheVersion = 0;
  readonly #communityInFlight = new Map<string, Promise<CommunityGame[]>>();

  constructor(config: Config, account: AccountAccess, fetcher: typeof fetch = netFetch) {
    this.#config = config;
    this.#account = account;
    this.#fetch = fetcher;
  }

  /** Drops cached community game lists (called after mutating publish/like/comment requests). */
  clearCommunityCache(): void {
    this.#communityCache = undefined;
    this.#communityCacheVersion += 1;
  }

  /** The cloud's address; throws when there is none or when malformed. */
  url(): string {
    const url = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    if (!url) throw new EngineError("unavailable", "OhMyGame's cloud isn't set up on this engine.", { next: "omg config set cloud.url <url>", retryable: false });
    const problem = serviceUrlProblem("cloud.url", url);
    if (problem) throw new EngineError("invalid_input", `Invalid cloud.url (${problem}).`, { next: "omg config set cloud.url <url>", retryable: false });
    return url;
  }

  /** The community's games, newest listed first (all of them without a limit), with their counts; anyone may look. */
  async community(limit: number | undefined, signal?: AbortSignal, options: { fresh?: boolean } = {}): Promise<CommunityGame[]> {
    const scope = `${this.url()}\0${this.#account.user()?.id ?? ""}`;
    const cached = this.#communityCache;
    if (!options.fresh && cached && cached.for === scope && Date.now() - cached.at < COMMUNITY_CACHE_TTL_MS) {
      const hasAll = cached.limit === undefined || cached.games.length < cached.limit;
      if (hasAll || (limit !== undefined && cached.limit !== undefined && cached.limit >= limit)) {
        return limit === undefined ? [...cached.games] : cached.games.slice(0, limit);
      }
    }
    const flightKey = `${scope}\0${limit ?? "all"}`;
    let pending = options.fresh ? undefined : this.#communityInFlight.get(flightKey);
    if (!pending) {
      const version = this.#communityCacheVersion;
      const started = this.#request<CommunityGame[]>(`/v1/community/games?metrics=true${limit ? `&limit=${limit}` : ""}`, { anonymous: true }).then((result) => {
        const list = Array.isArray(result) ? result : [];
        if (this.#communityCacheVersion === version) {
          const current = this.#communityCache;
          const currentFresh = Boolean(current && current.for === scope && Date.now() - current.at < COMMUNITY_CACHE_TTL_MS);
          const currentCoversMore =
            currentFresh &&
            !options.fresh &&
            current &&
            limit !== undefined &&
            (current.limit === undefined || (current.limit !== undefined && current.limit > limit));
          if (!currentCoversMore) {
            this.#communityCache = { at: Date.now(), for: scope, limit, games: list };
          }
        }
        return list;
      }).finally(() => {
        if (this.#communityInFlight.get(flightKey) === started) this.#communityInFlight.delete(flightKey);
      });
      this.#communityInFlight.set(flightKey, started);
      pending = started;
    }
    const games = await withAbort(pending, signal);
    return [...games];
  }

  /** A maker's listed games. */
  author(id: string, signal?: AbortSignal): Promise<CloudProfile> {
    return this.#request(`/v1/community/authors/${encodeURIComponent(id)}`, { signal, anonymous: true });
  }

  /** A listed game's comments, newest first, a page at a time: `nextCursor` reads the older ones. */
  comments(gameId: string, cursor: string | undefined, signal?: AbortSignal): Promise<{ comments: CloudComment[]; nextCursor?: string }> {
    return this.#request(`/v1/community/games/${encodeURIComponent(gameId)}/comments${cursor ? `?${new URLSearchParams({ cursor })}` : ""}`, { signal, anonymous: true });
  }

  addComment(gameId: string, body: string, signal?: AbortSignal): Promise<{ comment: CloudComment; commentCount: number }> {
    return this.#request(`/v1/community/games/${encodeURIComponent(gameId)}/comments`, { method: "POST", json: { body }, signal });
  }

  /** The account's own comment; anyone else's answers 404, as a missing one does. */
  async deleteComment(id: string, signal?: AbortSignal): Promise<void> {
    await this.#request(`/v1/community/comments/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  }

  /** One listed game, as the community has it. */
  communityGame(id: string, signal?: AbortSignal): Promise<CommunityGame> {
    return this.#request(`/v1/community/games/${encodeURIComponent(id)}?metrics=true`, { signal, anonymous: true });
  }

  /** Likes a listed game, or takes the like back, as the account signed in; its counts after. */
  like(id: string, liked: boolean, signal?: AbortSignal): Promise<{ viewCount: number; likeCount: number; liked?: boolean }> {
    return this.#request(`/v1/community/games/${encodeURIComponent(id)}/like`, { method: "PUT", json: { liked }, signal });
  }

  /** Throws unless both the cloud and a sign-in are there, before anything is built. */
  ready(): { url: string; user: NonNullable<ReturnType<AccountAccess["user"]>> } {
    const url = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    if (!url) throw new EngineError("unavailable", "Sharing isn't set up on this engine: it needs OhMyGame's cloud address.", { next: "omg config set cloud.url <url>", retryable: false });
    const problem = serviceUrlProblem("cloud.url", url);
    if (problem) throw new EngineError("invalid_input", `Invalid cloud.url (${problem}).`, { next: "omg config set cloud.url <url>", retryable: false });
    const user = this.#account.user();
    if (!user) throw new EngineError("auth_required", "Sharing needs you signed in to OhMyGame.", { next: "omg account login" });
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

  /** The account as a maker: every game it has shared, listed or not. */
  async myProfile(signal?: AbortSignal): Promise<CloudProfile> {
    const profile = await this.#request<Partial<CloudProfile> | undefined>("/v1/me/games", { signal });
    return { author: profile?.author ?? { id: this.ready().user.id, displayName: "" }, games: profile?.games ?? [], totalLikes: profile?.totalLikes ?? 0 };
  }

  createGame(title: string, description: string, signal?: AbortSignal): Promise<CloudGame> {
    return this.#request("/v1/games", { method: "POST", json: { title, description }, idempotencyKey: `game-${randomUUID()}`, signal });
  }

  /** Both together: the cloud takes a description left out as none. */
  updateGame(id: string, about: { title: string; description: string }, signal?: AbortSignal): Promise<CloudGame> {
    return this.#request(`/v1/games/${encodeURIComponent(id)}`, { method: "PUT", json: about, signal });
  }

  /** A new name for the game's page; the one it had keeps leading to it until the next. */
  setName(id: string, name: string, signal?: AbortSignal): Promise<CloudGame> {
    return this.#request(`/v1/games/${encodeURIComponent(id)}/name`, { method: "PUT", json: { name }, signal });
  }

  /** Whether `name` could be the game's: free, or held by this game already. */
  nameAvailability(name: string, gameId: string, signal?: AbortSignal): Promise<{ name: string; available: boolean; reason?: "invalid" | "reserved" | "taken" }> {
    return this.#request(`/v1/game-names/${encodeURIComponent(name)}?${new URLSearchParams({ gameId })}`, { signal });
  }

  /** Uploads a zip as the game's new version; the same zip again is answered with the same deployment. */
  deploy(gameId: string, zip: { file: string; bytes: number; sha256: string }, signal?: AbortSignal): Promise<{ game: CloudGame; deployment: CloudDeployment }> {
    const metadata = JSON.stringify({ artifactSha256: zip.sha256, artifactBytes: zip.bytes });
    return this.#request<{ game: CloudGame; deployment: CloudDeployment }>(`/v1/games/${encodeURIComponent(gameId)}/deployments`, {
      method: "POST",
      body: async () => {
        const form = new FormData();
        form.set("metadata", metadata);
        form.set("artifact", await openAsBlob(zip.file, { type: "application/zip" }), "game.zip");
        return form;
      },
      idempotencyKey: `deploy-${gameId}-${zip.sha256}`,
      signal,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
  }

  async setListing(id: string, status: "listed" | "unlisted", signal?: AbortSignal): Promise<void> {
    await this.#request(`/v1/games/${encodeURIComponent(id)}/listing`, { method: "PUT", json: { status }, signal });
  }

  async deleteGame(id: string, signal?: AbortSignal): Promise<void> {
    await this.#request(`/v1/games/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  }

  /** `anonymous`: the cloud answers without a sign-in, so one is sent only when there is one. */
  async #request<T>(pathname: string, options: { method?: string; json?: unknown; body?: FormData | (() => Promise<FormData>); idempotencyKey?: string; signal?: AbortSignal | undefined; timeoutMs?: number; anonymous?: boolean } = {}): Promise<T> {
    const url = options.anonymous ? this.url() : this.ready().url;
    const authenticated = !options.anonymous || Boolean(this.#account.user());
    const retry = !options.body || typeof options.body === "function";
    const send = async (token?: string) => {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      if (options.json !== undefined) headers["content-type"] = "application/json";
      if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
      const body = options.json !== undefined ? JSON.stringify(options.json) : typeof options.body === "function" ? await options.body() : options.body;
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
      return this.#fetch(`${url}${pathname}`, {
        method: options.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    };
    let response: Response;
    try {
      if (authenticated && options.anonymous) {
        let inFetch = false;
        try {
          response = await fetchWithTokenRetry(
            this.#account,
            async (token) => {
              inFetch = true;
              const res = await send(token);
              inFetch = false;
              return res;
            },
            { signal: options.signal, retry },
          );
        } catch (cause) {
          if (options.signal?.aborted || (cause instanceof EngineError && cause.code === "cancelled") || inFetch) throw cause;
          response = await send();
        }
        if (response.status === 401) {
          await response.body?.cancel().catch(() => {});
          response = await send();
        }
      } else {
        response = authenticated ? await fetchWithTokenRetry(this.#account, send, { signal: options.signal, retry }) : await send();
      }
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      if (options.signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${fetchErrorReason(cause)}).`, { retryable: true });
    }
    if (response.ok && options.method && options.method !== "GET") this.clearCommunityCache();
    if (response.status === 204) return undefined as T;
    const body = (await response.json().catch(() => undefined)) as { error?: { code?: string; message?: string } | string } | undefined;
    if (!response.ok) {
      const error = typeof body?.error === "string" ? { code: body.error } : body?.error;
      throw new CloudError(response.status, error?.message ?? `The cloud answered ${response.status}${error?.code ? ` (${error.code})` : ""}.`, error?.code);
    }
    return body as T;
  }
}

export class CloudError extends Error {
  readonly status: number;
  readonly cloudCode?: string;
  constructor(status: number, message: string, cloudCode?: string) {
    super(message);
    this.status = status;
    this.cloudCode = cloudCode;
  }

  toEngineError(): EngineError {
    if (this.status === 401) return new EngineError("auth_required", `OhMyGame's cloud didn't take the sign-in: ${this.message}`, { next: "omg account login" });
    if (this.status === 413) return new EngineError("invalid_input", `The game is too large to share: ${this.message}`);
    if (this.status === 429 || this.status >= 500) return new EngineError("unavailable", this.message, { retryable: true });
    if (this.status === 400) return new EngineError("invalid_input", this.message);
    if (this.status === 409) return new EngineError("conflict", this.message);
    return new EngineError("failed", this.message);
  }
}
