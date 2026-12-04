import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getGlobalDispatcher, type Dispatcher } from "undici/index.js";
import { RemotePublisher, RemotePublishError } from "../src/daemon/publish/client.js";
import { ProjectManager } from "../src/daemon/projects.js";
import type { ProjectState } from "../src/shared/contracts.js";

describe("Publish v1 client contract", () => {
  it("creates, deploys, and lists a game using the hosted HTTP contract", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const artifact = Buffer.from("zip contents");
    const requests: Request[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === "POST" && request.url.endsWith("/v1/games")) return Response.json(game(), { status: 201 });
      if (request.method === "GET" && request.url.endsWith("/v1/games/game-1")) return Response.json(game());
      if (request.method === "PUT" && request.url.endsWith("/v1/games/game-1")) return Response.json(game());
      if (request.method === "POST" && request.url.endsWith("/v1/games/game-1/deployments")) {
        return Response.json({ game: { ...game(), currentDeploymentId: "deployment-1" }, deployment: deployment() }, { status: 201 });
      }
      if (request.method === "PUT" && request.url.endsWith("/v1/games/game-1/listing")) {
        return Response.json({ gameId: "game-1", status: "listed", listedAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
      }
      return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    });
    const publisher = new RemotePublisher({ apiUrl: "https://publish.ohmygame.test/", fetch: fetcher });

    await expect(publisher.publish(project(), await uploadFixture(artifact), "access-token", { title: "Game", description: "Description" }))
      .resolves.toMatchObject({ game: { id: "game-1", deploymentId: "deployment-1" }, deployment: { id: "deployment-1" } });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      "POST /v1/games",
      "GET /v1/games/game-1",
      "PUT /v1/games/game-1",
      "POST /v1/games/game-1/deployments",
      "PUT /v1/games/game-1/listing",
    ]);
    expect(requests.every((request) => request.headers.get("authorization") === "Bearer access-token")).toBe(true);
    expect(requests[0]!.headers.get("idempotency-key")).toBe("project-project-1");
    const deploymentForm = await requests[3]!.formData();
    expect(JSON.parse(String(deploymentForm.get("metadata")))).toEqual({
      artifactSha256: createHash("sha256").update(artifact).digest("hex"),
      artifactBytes: artifact.length,
    });
    expect((deploymentForm.get("artifact") as File).name).toBe("game.zip");
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([60_000, 60_000, 60_000, 600_000, 60_000]);
    timeout.mockRestore();
    const dispatch = vi.spyOn(getGlobalDispatcher(), "dispatch").mockReturnValue(true);
    try {
      const init = fetcher.mock.calls[3]![1] as RequestInit & { dispatcher: Pick<Dispatcher, "dispatch"> };
      init.dispatcher.dispatch({ origin: "https://publish.ohmygame.test", path: "/", method: "POST" }, {});
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ headersTimeout: 600_000, bodyTimeout: 600_000 }), {});
    } finally { dispatch.mockRestore(); }
  });

  it("replays the same file and idempotency key when a deployment upload is retried", async () => {
    const original = Buffer.from("replay this ZIP");
    const archive = await uploadFixture(original);
    const keys: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      if (!String(url).endsWith("/deployments")) return Response.json(game());
      const request = new Request(url, init);
      keys.push(request.headers.get("idempotency-key")!);
      const form = await request.formData();
      const file = form.get("artifact") as File;
      expect(Buffer.from(await file.arrayBuffer())).toEqual(original);
      expect(JSON.parse(String(form.get("metadata")))).toEqual({ artifactBytes: original.length, artifactSha256: archive.sha256 });
      return keys.length === 1 ? new Response("", { status: 503 }) : Response.json({ game: game(), deployment: deployment() });
    };
    const publisher = new RemotePublisher({ apiUrl: "https://publish.ohmygame.test", fetch: fetcher });
    await publisher.publish(project(), archive, "token", { title: "Game" });
    expect(keys).toEqual(Array(2).fill(`publish-project-1-initial-${archive.sha256}`));
  });

  it("creates the game before building, so the build can name it", async () => {
    const requests: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      if (request.method === "POST" && request.url.endsWith("/v1/games")) return Response.json(game(), { status: 201 });
      if (request.method === "POST") return Response.json({ game: { ...game(), currentDeploymentId: "deployment-1" }, deployment: deployment() }, { status: 201 });
      return Response.json(game());
    };
    const publisher = new RemotePublisher({ apiUrl: "https://publish.ohmygame.test", fetch: fetcher });
    const built: string[] = [];
    await publisher.publish(project(), async (gameId) => {
      built.push(gameId);
      requests.push("build");
      return uploadFixture(Buffer.from("zip"));
    }, "token", { title: "Game" });
    expect(built).toEqual(["game-1"]);
    expect(requests.indexOf("build")).toBe(requests.indexOf("PUT /v1/games/game-1") + 1);
    expect(requests.at(-2)).toBe("POST /v1/games/game-1/deployments");

    // A build that fails publishes nothing.
    requests.length = 0;
    await expect(publisher.publish(project(), async () => {
      throw new Error("The build failed.");
    }, "token", { title: "Game" })).rejects.toThrow("The build failed.");
    expect(requests.some((request) => request.endsWith("/deployments"))).toBe(false);
  });

  it("preserves listing state when publishing an existing work", async () => {
    const requests: Request[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === "POST") return Response.json({ game: { ...game(), currentDeploymentId: "deployment-2" }, deployment: deployment() });
      return Response.json({ ...game(), currentDeploymentId: "deployment-old" });
    };
    const publisher = new RemotePublisher({ apiUrl: "https://publish.ohmygame.test", fetch: fetcher });
    await publisher.publish({ ...project(), publication: { gameId: "game-1", deploymentId: "deployment-old", playUrl: "https://play.example", publishedAt: new Date(0).toISOString() } }, await uploadFixture(Buffer.from("zip")), "token", { title: "Updated" });
    expect(requests.some(request => request.url.endsWith("/listing"))).toBe(false);
    expect(requests.map(request => request.method)).toEqual(["GET", "PUT", "POST"]);
  });

  it("likes only with an account and never asks for an anonymous visitor", async () => {
    const requests: Request[] = [];
    const publisher = new RemotePublisher({ apiUrl: "https://cloud.example", fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json(request.method === "PUT" ? { viewCount: 3, likeCount: 1, liked: true } : []);
    } });
    await expect(publisher.setLike("game-1", undefined, true)).rejects.toMatchObject({ statusCode: 401, code: "authentication_required", message: "Sign in to like games." });
    await expect(publisher.community(true)).resolves.toEqual([]);
    await expect(publisher.setLike("game-1", "account-token", true)).resolves.toMatchObject({ likeCount: 1, liked: true });
    expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      "GET /v1/community/games",
      "PUT /v1/community/games/game-1/like",
    ]);
    expect(requests[0].headers.get("authorization")).toBeNull();
    expect(requests[1].headers.get("authorization")).toBe("Bearer account-token");
    expect(requests.some(request => request.headers.has("x-community-visitor"))).toBe(false);
  });

  it("reads and renames the account's profile through the Cloud's account routes", async () => {
    const requests: Request[] = [];
    const publisher = new RemotePublisher({ apiUrl: "https://cloud.example", fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === "GET") return Response.json({ data: { id: "user-1", displayName: "玩家 1234" } });
      const { displayName } = await request.json() as { displayName: string };
      return displayName === "Bo"
        ? Response.json({ error: "rate_limited", message: "You can change your name 5 times a day. Try again tomorrow." }, { status: 429 })
        : Response.json({ data: { id: "user-1", displayName } });
    } });
    await expect(publisher.accountProfile("account-token")).resolves.toEqual({ id: "user-1", displayName: "玩家 1234" });
    await expect(publisher.renameAccount("account-token", "Ada")).resolves.toEqual({ id: "user-1", displayName: "Ada" });
    // The account routes answer errors flat, not nested as the publish routes do.
    await expect(publisher.renameAccount("account-token", "Bo")).rejects.toMatchObject({ statusCode: 429, code: "rate_limited", message: "You can change your name 5 times a day. Try again tomorrow." });
    expect(requests.map(request => `${request.method} ${new URL(request.url).pathname} ${request.headers.get("authorization")}`)).toEqual([
      "GET /api/profile Bearer account-token",
      "PATCH /api/profile Bearer account-token",
      "PATCH /api/profile Bearer account-token",
    ]);
  });

  it("names a game's page through the Cloud and carries the page address", async () => {
    const requests: Request[] = [];
    const named = { ...game(), name: "zombie-run", pageUrl: "https://www.ohmygame.test/g/zombie-run" };
    const publisher = new RemotePublisher({
      apiUrl: "https://publish.ohmygame.test",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        if (request.url.includes("/v1/game-names/")) return Response.json({ name: "zombie-run", available: true });
        if (request.url.endsWith("/deployments")) return Response.json({ game: { ...named, currentDeploymentId: "deployment-1" }, deployment: deployment() }, { status: 201 });
        return Response.json(named);
      },
    });

    await expect(publisher.gameNameAvailability("zombie-run", "game-1", "access-token")).resolves.toEqual({ name: "zombie-run", available: true });
    await expect(publisher.setGameName("game-1", "access-token", "zombie-run")).resolves.toMatchObject({ name: "zombie-run" });
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`)).toEqual([
      "GET /v1/game-names/zombie-run?gameId=game-1",
      "PUT /v1/games/game-1/name",
    ]);
    expect(await requests[1]!.json()).toEqual({ name: "zombie-run" });
    const published = await publisher.publish({ ...project(), publication: { gameId: "game-1", deploymentId: "old", playUrl: named.playUrl, publishedAt: "" } }, await uploadFixture(Buffer.from("zip")), "access-token", { title: "Game" });
    expect(published.game).toMatchObject({ name: "zombie-run", pageUrl: named.pageUrl, playUrl: named.playUrl });
  });

  it("reads comments publicly and writes and deletes them with the account", async () => {
    const requests: Request[] = [];
    const comment = { id: "comment-1", body: "Nice", createdAt: "2026-11-19T00:00:00Z", author: { id: "user", displayName: "Ada" } };
    const publisher = new RemotePublisher({
      apiUrl: "https://publish.ohmygame.test",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        if (request.method === "POST") return Response.json({ comment, commentCount: 3 }, { status: 201 });
        return Response.json({ comments: [comment], nextCursor: "next" });
      },
    });

    await expect(publisher.comments("game-1")).resolves.toEqual({ comments: [comment], nextCursor: "next" });
    await publisher.comments("game-1", "a/b+c");
    await expect(publisher.addComment("game-1", "access-token", "Nice")).resolves.toEqual({ comment, commentCount: 3 });
    await expect(publisher.deleteComment("comment-1", "access-token")).resolves.toBeUndefined();
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`)).toEqual([
      "GET /v1/community/games/game-1/comments",
      "GET /v1/community/games/game-1/comments?cursor=a%2Fb%2Bc",
      "POST /v1/community/games/game-1/comments",
      "DELETE /v1/community/comments/comment-1",
    ]);
    // Reading never sends an account or a visitor.
    expect(requests.slice(0, 2).every((request) => !request.headers.has("authorization") && !request.headers.has("x-community-visitor"))).toBe(true);
    expect(requests.slice(2).every((request) => request.headers.get("authorization") === "Bearer access-token")).toBe(true);
    expect(await requests[2]!.json()).toEqual({ body: "Nice" });
  });

  it("keeps a publish that saves while a rename answers", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-rename-"));
    try {
      const projects = new ProjectManager(directory);
      await projects.load();
      const saved = await projects.create("Named");
      const first = { gameId: "game-1", deploymentId: "d1", playUrl: "https://g.test/", publishedAt: "2026-11-01T00:00:00Z", name: "old-name" };
      await projects.setPublication(saved.id, first);
      // A publication saved without a page gets one.
      await projects.fillPublicationPage(saved.id, { gameId: "game-1", name: "old-name", pageUrl: "https://site.test/g/old-name" });
      expect(projects.get(saved.id)!.publication!.pageUrl).toBe("https://site.test/g/old-name");
      await Promise.all([
        projects.setPublication(saved.id, { ...first, deploymentId: "d2", publishedAt: "2026-11-02T00:00:00Z" }),
        projects.renamePublication(saved.id, { gameId: "game-1", name: "new-name", pageUrl: "https://site.test/g/new-name" }),
      ]);
      expect(projects.get(saved.id)!.publication).toMatchObject({ deploymentId: "d2", name: "new-name", pageUrl: "https://site.test/g/new-name" });
      // A page filled in from an older list doesn't replace the name a rename saved meanwhile.
      await Promise.all([
        projects.renamePublication(saved.id, { gameId: "game-1", name: "newest", pageUrl: "https://site.test/g/newest" }),
        projects.fillPublicationPage(saved.id, { gameId: "game-1", name: "stale", pageUrl: "https://site.test/g/stale" }),
      ]);
      expect(projects.get(saved.id)!.publication!.name).toBe("newest");
      // A rename of a game the project no longer has leaves it alone.
      await projects.renamePublication(saved.id, { gameId: "game-2", name: "other" });
      expect(projects.get(saved.id)!.publication!.name).toBe("newest");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps API errors typed at the desktop boundary", async () => {
    const publisher = new RemotePublisher({
      apiUrl: "https://publish.ohmygame.test",
      fetch: async () => Response.json({ error: { code: "validation_failed", message: "Bad request" } }, { status: 400 }),
    });

    await expect(publisher.community()).rejects.toEqual(expect.objectContaining<Partial<RemotePublishError>>({
      message: "Bad request",
      statusCode: 400,
    }));
  });
});

async function uploadFixture(bytes: Buffer) {
  const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-publish-fixture-"));
  const dispose = () => rm(directory, { recursive: true, force: true });
  onTestFinished(dispose);
  const file = path.join(directory, "game.zip");
  await writeFile(file, bytes);
  return { file, byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"), dispose };
}

function project(): ProjectState {
  return {
    id: "project-1",
    name: "Game",
    type: "web-game",
    updatedAt: new Date(0).toISOString(),
    workspacePath: "/tmp/project-1",
    conversations: [],
    activeConversationId: null,
    preview: { status: "waiting" },
    agent: { status: "idle" },
  } as unknown as ProjectState;
}

function game() {
  return {
    id: "game-1",
    publisherId: "publisher-1",
    title: "Game",
    description: "Description",
    playUrl: "https://g-game-1.play.ohmygame.test",
    currentDeploymentId: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function deployment() {
  return {
    id: "deployment-1",
    gameId: "game-1",
    artifactSha256: "a".repeat(64),
    versionUrl: "https://d-deployment-1.play.ohmygame.test",
    publishedAt: new Date(0).toISOString(),
  };
}
