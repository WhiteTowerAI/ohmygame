import type { GameArchive } from "./archive.js";
import { openAsBlob } from "node:fs";
import { getGlobalDispatcher, type Dispatcher } from "undici/index.js";
import type { CommunityGame, ProjectState, PublishResult } from "../../shared/contracts.js";
import type {
  CommunityCommentPage,
  CommunityAuthor,
  CommunityGameStats,
  CommunityGamesQuery,
  CreateCommunityCommentResult,
  CommunityProfile,
  CreatePublishDeploymentResult,
  GameNameAvailability,
  PublishApiError,
  PublishDeployment,
  PublishGame,
} from "../../shared/publish-v1.js";

/** How the Cloud's account routes (/api/…) answer an error. */
interface AccountApiError {
  error: string;
  message?: string;
}

const UPLOAD_TIMEOUT_MS = 10 * 60_000;
// Preserve the current proxy dispatcher while allowing slow large uploads.
const uploadDispatcher: Pick<Dispatcher, "dispatch"> = {
  dispatch(options, handler) {
    return getGlobalDispatcher().dispatch({
      ...options,
      headersTimeout: UPLOAD_TIMEOUT_MS,
      bodyTimeout: UPLOAD_TIMEOUT_MS,
    }, handler);
  },
};

export interface RemotePublisherOptions {
  apiUrl: string;
  fetch?: typeof fetch;
}

export class RemotePublishError extends Error {
  constructor(message: string, readonly statusCode = 502, readonly code?: string) {
    super(message);
  }
}

export class RemotePublisher {
  readonly #apiUrl: string;
  readonly #fetch: typeof fetch;

  constructor(options: RemotePublisherOptions) {
    this.#apiUrl = options.apiUrl.replace(/\/$/, "");
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  /**
   * Publishes a deployment of the project's game. A function builds the artifact once the
   * game exists, so the build can name the game, as manifest.json's "cloud" does. The game
   * record is created first; a build that fails leaves it unpublished, and the next
   * attempt reuses it.
   */
  async publish(
    project: ProjectState,
    artifact: GameArchive | ((gameId: string) => Promise<GameArchive>),
    accessToken: string,
    metadata: { title: string; description?: string },
  ): Promise<PublishResult> {
    const game = await this.#game(project, metadata, accessToken);
    if (typeof artifact === "function") artifact = await artifact(game.id);
    const created = await this.#createDeployment(project, game.id, artifact, accessToken);
    if (!project.publication || project.publication.gameId !== game.id) await this.#listGame(game.id, accessToken);
    return publishResult(created.game, created.deployment);
  }

  async community(metrics = false, accessToken?: string, options: CommunityGamesQuery = {}): Promise<CommunityGame[]> {
    const query = new URLSearchParams();
    if (metrics) query.set("metrics", "true");
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.excludeGameId) query.set("excludeGameId", options.excludeGameId);
    return metrics ? this.#request(`/v1/community/games?${query}`, {}, accessToken)
      : this.#request(`/v1/community/games${query.size ? `?${query}` : ""}`, {}, accessToken);
  }

  async communityGame(gameId: string, metrics = false, accessToken?: string): Promise<CommunityGame> {
    return metrics ? this.#request(`/v1/community/games/${encodeURIComponent(gameId)}?metrics=true`, {}, accessToken)
      : this.#request(`/v1/community/games/${encodeURIComponent(gameId)}`, {}, accessToken);
  }

  async communityGameCover(gameId: string, deploymentId: string, accessToken?: string): Promise<Buffer> {
    const response = await this.#response(
      `/v1/${accessToken ? "me" : "community"}/games/${encodeURIComponent(gameId)}/deployments/${encodeURIComponent(deploymentId)}/cover`,
      {}, accessToken,
    );
    return Buffer.from(await response.arrayBuffer());
  }

  profile(authorId: string, accessToken?: string): Promise<CommunityProfile> {
    return this.#request(`/v1/community/authors/${encodeURIComponent(authorId)}`, {}, accessToken);
  }

  myGames(accessToken: string): Promise<CommunityProfile> {
    return this.#request("/v1/me/games", {}, accessToken);
  }

  async updateCommunityGame(gameId: string, accessToken: string, metadata: { title: string; description?: string }): Promise<void> {
    await this.#request(`/v1/games/${encodeURIComponent(gameId)}`, { method: "PUT", body: JSON.stringify(metadata) }, accessToken);
  }

  /** Gives a published game a new page name; the one it had keeps leading to it. */
  setGameName(gameId: string, accessToken: string, name: string): Promise<PublishGame> {
    return this.#request(`/v1/games/${encodeURIComponent(gameId)}/name`, { method: "PUT", body: JSON.stringify({ name }) }, accessToken);
  }

  gameNameAvailability(name: string, gameId: string, accessToken: string): Promise<GameNameAvailability> {
    return this.#request(`/v1/game-names/${encodeURIComponent(name)}?${new URLSearchParams({ gameId })}`, {}, accessToken);
  }

  /** Comments are public; reading them sends no account. */
  comments(gameId: string, cursor?: string): Promise<CommunityCommentPage> {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    return this.#request(`/v1/community/games/${encodeURIComponent(gameId)}/comments${query}`);
  }

  addComment(gameId: string, accessToken: string, body: string): Promise<CreateCommunityCommentResult> {
    return this.#request(`/v1/community/games/${encodeURIComponent(gameId)}/comments`, {
      method: "POST", body: JSON.stringify({ body }),
    }, accessToken);
  }

  async deleteComment(commentId: string, accessToken: string): Promise<void> {
    await this.#request(`/v1/community/comments/${encodeURIComponent(commentId)}`, { method: "DELETE" }, accessToken);
  }

  /** The account's name and picture, which the Cloud keeps; see docs/runtime.md. */
  async accountProfile(accessToken: string): Promise<CommunityAuthor> {
    return (await this.#request<{ data: CommunityAuthor }>("/api/profile", {}, accessToken)).data;
  }

  async renameAccount(accessToken: string, displayName: string): Promise<CommunityAuthor> {
    return (await this.#request<{ data: CommunityAuthor }>("/api/profile", { method: "PATCH", body: JSON.stringify({ displayName }) }, accessToken)).data;
  }

  setLike(gameId: string, accessToken: string | undefined, liked: boolean): Promise<CommunityGameStats> {
    if (!accessToken) return Promise.reject(new RemotePublishError("Sign in to like games.", 401, "authentication_required"));
    return this.#request(`/v1/community/games/${encodeURIComponent(gameId)}/like`, {
      method: "PUT", body: JSON.stringify({ liked }),
    }, accessToken);
  }

  async #game(project: ProjectState, metadata: { title: string; description?: string }, accessToken: string): Promise<PublishGame> {
    let game: PublishGame;
    const gameId = project.publication?.gameId ?? (await this.#createGame(project, metadata, accessToken)).id;
    try {
      game = await this.#request<PublishGame>(`/v1/games/${gameId}`, {}, accessToken);
    } catch (error) {
      if (!(error instanceof RemotePublishError) || error.statusCode !== 404) throw error;
      game = await this.#createGame(project, metadata, accessToken);
    }
    return this.#request(`/v1/games/${game.id}`, {
      method: "PUT",
      body: JSON.stringify(metadata),
    }, accessToken);
  }

  #createGame(project: Pick<ProjectState, "id">, metadata: { title: string; description?: string }, accessToken: string): Promise<PublishGame> {
    return this.#request("/v1/games", {
      method: "POST",
      headers: { "idempotency-key": `project-${project.id}` },
      body: JSON.stringify(metadata),
    }, accessToken);
  }

  async #createDeployment(
    project: Pick<ProjectState, "id" | "publication">,
    gameId: string,
    artifact: GameArchive,
    accessToken: string,
  ): Promise<CreatePublishDeploymentResult> {
    const metadata = {
      artifactSha256: artifact.sha256,
      artifactBytes: artifact.byteLength,
    };
    const form = new FormData();
    form.set("metadata", JSON.stringify(metadata));
    form.set("artifact", await openAsBlob(artifact.file, { type: "application/zip" }), "game.zip");
    const init: RequestInit & { dispatcher: Pick<Dispatcher, "dispatch"> } = {
      method: "POST",
      headers: {
        "idempotency-key": `publish-${project.id}-${project.publication?.deploymentId ?? "initial"}-${artifact.sha256}`,
      },
      body: form,
      dispatcher: uploadDispatcher,
    };
    return this.#request(`/v1/games/${gameId}/deployments`, init, accessToken, UPLOAD_TIMEOUT_MS);
  }

  async unpublish(gameId: string, accessToken: string): Promise<void> {
    await this.#request(`/v1/games/${encodeURIComponent(gameId)}`, { method: "DELETE" }, accessToken);
  }

  async #listGame(gameId: string, accessToken: string): Promise<void> {
    await this.#request(`/v1/games/${gameId}/listing`, {
      method: "PUT",
      body: JSON.stringify({ status: "listed" }),
    }, accessToken);
  }

  async #request<T>(pathname: string, init: RequestInit = {}, accessToken?: string, timeoutMs = 60_000): Promise<T> {
    const response = await this.#response(pathname, init, accessToken, timeoutMs);
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  async #response(pathname: string, init: RequestInit = {}, accessToken?: string, timeoutMs = 60_000): Promise<Response> {
    const headers = new Headers(init.headers);
    if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    if (typeof init.body === "string") headers.set("content-type", "application/json");
    let response: Response | undefined;
    let networkError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await this.#fetch(`${this.#apiUrl}${pathname}`, {
          ...init,
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (![502, 503, 504].includes(response.status) || attempt === 1) break;
        await response.arrayBuffer();
      } catch (error) {
        networkError = error;
        response = undefined;
        if (attempt === 1) break;
      }
    }
    if (!response) {
      const message = networkError instanceof Error ? networkError.message : "Could not reach the publish service";
      throw new RemotePublishError(message);
    }
    if (!response.ok) {
      const body = await response.json().catch(() => undefined) as PublishApiError | AccountApiError | undefined;
      // Publish routes nest their error; the account routes under /api answer it flat.
      const error = typeof body?.error === "string" ? { code: body.error, message: (body as AccountApiError).message } : body?.error;
      throw new RemotePublishError(error?.message ?? `Publish service returned ${response.status}`, response.status, error?.code);
    }
    return response;
  }
}

function publishResult(game: PublishGame, deployment: PublishDeployment): PublishResult {
  return {
    deployment,
    game: {
      id: game.id,
      title: game.title,
      description: game.description,
      deploymentId: deployment.id,
      ...(game.name ? { name: game.name } : {}),
      playUrl: game.playUrl,
      ...(game.pageUrl ? { pageUrl: game.pageUrl } : {}),
      ...(deployment.coverUrl ? { coverUrl: deployment.coverUrl } : {}),
      publishedAt: deployment.publishedAt,
    },
  };
}
