import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/daemon/app.js";
import type { ImageGenerator } from "../src/daemon/openai-image.js";
import { PUBLISH_GAME_COVER_PATH } from "../src/shared/publish-v1.js";

const token = "test-publisher-token";
const apps: FastifyInstance[] = [];
const configuredCloudRepository = process.env.OHMYGAME_CLOUD_ROOT ?? process.env.OHMYGAME_WEB_ROOT;
const cloudRepository = configuredCloudRepository
  ? path.resolve(configuredCloudRepository)
  : path.resolve(import.meta.dirname, "../../ohmygame-cloud");
const publishServerModule = path.join(cloudRepository, "apps", "api", "src", "app.ts");
const publishServerDependencies = path.join(cloudRepository, "node_modules", "fastify", "package.json");
const createPublishApp = existsSync(publishServerModule) && existsSync(publishServerDependencies)
  ? (await import(pathToFileURL(publishServerModule).href) as {
      createPublishApp: (options: {
        dataDirectory: string;
        playOrigin?: string;
        pageOrigin?: string;
        communityVisitors?: { visitorSecret: string };
        playMetrics?: { secret: string };
        verifyPublisherToken: (token: string) => Promise<string | undefined>;
      }) => FastifyInstance;
    }).createPublishApp
  : undefined;
const describePublishContract = createPublishApp ? describe : describe.skip;
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

it("encodes project ZIP filenames even when a name ends with half a surrogate pair", async () => {
  const daemon = createApp({ dataDirectory: await temporary("ohmygame-build-name-") });
  apps.push(daemon);
  const project = await createProject(daemon, "Game 🎮\uD83D");
  await writeFile(path.join(project.workspacePath, "index.html"), "game");
  for (const route of ["build", "export"]) {
    const response = await daemon.inject({ method: "POST", url: `/projects/${project.id}/${route}` });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toBe(`attachment; filename="${encodeURIComponent("Game 🎮�")}.zip"`);
    expect(response.rawPayload.subarray(0, 2).toString()).toBe("PK");
  }
});

it("releases a build ZIP when a response hook replaces its stream", async () => {
  const dataDirectory = await temporary("ohmygame-build-replace-");
  const daemon = createApp({ dataDirectory });
  apps.push(daemon);
  daemon.addHook("onSend", async (request, reply, payload) => {
    if (request.routeOptions.url !== "/projects/:projectId/build") return payload;
    reply.removeHeader("content-length");
    return "Download unavailable";
  });
  const project = await createProject(daemon, "Download");
  await writeFile(path.join(project.workspacePath, "index.html"), "game");
  const response = await daemon.inject({ method: "POST", url: `/projects/${project.id}/build` });
  expect(response.body).toBe("Download unavailable");
  await vi.waitFor(async () => expect(await readdir(path.join(dataDirectory, "cache", "game-archives"))).toEqual([]));
});

it("releases the profile's build ZIP when a download disconnects", async () => {
  const dataDirectory = await temporary("ohmygame-build-disconnect-");
  const daemon = createApp({ dataDirectory });
  apps.push(daemon);
  const url = await daemon.listen({ host: "127.0.0.1", port: 0 });
  const project = await createProject(daemon, "Download");
  await writeFile(path.join(project.workspacePath, "index.html"), "game");
  const media = await open(path.join(project.workspacePath, "clip.mp4"), "wx");
  try {
    await media.truncate(16 * 1024 * 1024);
  } finally {
    await media.close();
  }
  const cache = path.join(dataDirectory, "cache", "game-archives");
  const download = await fetch(`${url}/projects/${project.id}/build`, { method: "POST" });
  try {
    expect(download.status).toBe(200);
    expect(Number(download.headers.get("content-length"))).toBeGreaterThan(16 * 1024 * 1024);
    expect(await readdir(cache)).toHaveLength(1);
  } finally {
    await download.body?.cancel();
  }
  await vi.waitFor(async () => expect(await readdir(cache)).toEqual([]));
});

describePublishContract("remote publish", () => {
  it("does not expose the removed Plugin marketplace", async () => {
    const runtime = await testRuntime();

    expect((await runtime.daemon.inject({ method: "POST", url: "/plugins/personal%3Atools/publish" })).statusCode).toBe(404);
    expect((await runtime.daemon.inject({ method: "POST", url: "/plugins/ohmygame%3Atools/install" })).statusCode).toBe(404);
    expect((await runtime.daemon.inject({ method: "POST", url: "/plugins/personal%3Atools/publication" })).statusCode).toBe(404);
    expect((await runtime.daemon.inject({
      method: "POST", url: "/community/plugin/plugin/use", payload: { accessToken: token },
    })).statusCode).toBe(404);
    expect((await runtime.daemon.inject({ method: "GET", url: "/plugins" })).json()).not.toHaveProperty("explore");
  });


  it("requires a user access token for each publish", async () => {
    const publishFetch = vi.fn(fetch);
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Signed out");
    await writeFile(path.join(project.workspacePath, "index.html"), "game");

    const response = await runtime.daemon.inject({ method: "POST", url: `/projects/${project.id}/publish` });

    expect(response.statusCode).toBe(400);
    expect(publishFetch).not.toHaveBeenCalled();
  });

  it("publishes a static workspace and exposes it through remote Community", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Static game");
    await writeFile(path.join(project.workspacePath, "index.html"), "<h1>Game</h1>");
    await writeFile(path.join(project.workspacePath, "game.js"), "window.ready = true");
    await writeFile(path.join(project.workspacePath, ".env"), "SECRET=hidden");
    const cover = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
    expect((await runtime.daemon.inject({
      method: "PUT",
      url: `/projects/${project.id}/cover`,
      headers: { "content-type": "image/webp" },
      payload: cover,
    })).statusCode).toBe(204);

    const response = await publishProject(runtime.daemon, project.id, { title: "Published title", description: "A fast static game" });

    expect(response.statusCode).toBe(201);
    const published = response.json();
    expect(published.game).toMatchObject({ title: "Published title", description: "A fast static game", deploymentId: published.deployment.id });
    expect(published.game.coverUrl).toBe(published.deployment.coverUrl);
    expect(await readFile(path.join(runtime.publishData, "artifacts", published.deployment.id, "index.html"), "utf8")).toContain("Game");
    expect(await readFile(path.join(runtime.publishData, "artifacts", published.deployment.id, PUBLISH_GAME_COVER_PATH))).toEqual(cover);
    expect(await readdir(path.join(runtime.publishData, "artifacts", published.deployment.id))).not.toContain(".env");
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/games" })).json()).toEqual([
      { ...published.game, author: { id: "publisher", displayName: "OhMyGame Creator" } },
    ]);
    expect((await runtime.daemon.inject({ method: "POST", url: `/community/game/${published.game.id}/viewer`, payload: { accessToken: token } })).statusCode).toBe(404);
    expect((await runtime.daemon.inject({ method: "PUT", url: `/community/game/${published.game.id}/like`, payload: { accessToken: token, liked: true } })).statusCode).toBe(404);
    expect((await runtime.daemon.inject({ method: "POST", url: `/community/game/${published.game.id}/use`, payload: { accessToken: token } })).statusCode).toBe(404);
  });

  it("publishes General static output with Web preview disabled and no dev script", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "General static", "general");
    expect((await runtime.daemon.inject({ method: "PUT", url: `/projects/${project.id}/settings/run`, payload: { startupDirectory: ".", startupScript: "dev", previewPath: "/", previewViewport: "fit", webPreviewEnabled: false } })).statusCode).toBe(200);
    await writeFile(path.join(project.workspacePath, "index.html"), "<h1>Static General</h1>");
    expect((await runtime.daemon.inject({ method: "GET", url: `/projects/${project.id}` })).json()).toMatchObject({ webPreviewEnabled: false, preview: { status: "waiting" } });
    const response = await publishProject(runtime.daemon, project.id);
    expect(response.statusCode, response.body).toBe(201);
    expect(await readFile(path.join(runtime.publishData, "artifacts", response.json().deployment.id, "index.html"), "utf8")).toContain("Static General");
    expect((await runtime.daemon.inject({ method: "GET", url: `/projects/${project.id}` })).json()).toMatchObject({ webPreviewEnabled: false, preview: { status: "waiting" } });
  });

  it("builds and publishes a static web game, such as a story, with its runtime and media", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Story", "web-game");
    const videoContents = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    await writeStaticStory(project.workspacePath, "assets/clip.mp4", videoContents);

    const built = await runtime.daemon.inject({ method: "POST", url: `/projects/${project.id}/build` });
    expect(built.statusCode).toBe(200);
    expect(built.headers["content-type"]).toBe("application/zip");

    const published = await publishProject(runtime.daemon, project.id);
    expect(published.statusCode, published.body).toBe(201);
    const output = path.join(runtime.publishData, "artifacts", published.json().deployment.id);
    expect(await readFile(path.join(output, "index.html"), "utf8")).toContain("story/story-web/runtime.js");
    expect(existsSync(path.join(output, "story", "story-web", "runtime.js"))).toBe(true);
    expect(existsSync(path.join(output, "graph.json"))).toBe(true);
    expect(await readFile(path.join(output, "assets", "clip.mp4"))).toEqual(videoContents);
  }, 20_000);

  it("builds a local static web game larger than the former 25 MiB publish limit", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Large Story", "web-game");
    await writeStaticStory(project.workspacePath, "assets/clip.webm", randomBytes(26 * 1024 * 1024));

    const built = await runtime.daemon.inject({ method: "POST", url: `/projects/${project.id}/build` });

    expect(built.statusCode, built.body).toBe(200);
    expect(built.rawPayload.length).toBeGreaterThan(25 * 1024 * 1024);
  }, 15_000);

  it("reuses the remote Game and persists its latest publication across restarts", async () => {
    const dataDirectory = await temporary("ohmygame-daemon-");
    const runtime = await testRuntime(dataDirectory);
    const project = await createProject(runtime.daemon, "Persistent");
    await writeFile(path.join(project.workspacePath, "index.html"), "one");
    const first = (await publishProject(runtime.daemon, project.id)).json();
    await writeFile(path.join(project.workspacePath, "index.html"), "two");
    const second = (await publishProject(runtime.daemon, project.id, { title: "Persistent update", description: "Second release" })).json();

    expect(second.game.id).toBe(first.game.id);
    expect(second.game).toMatchObject({ title: "Persistent update", description: "Second release" });
    expect(second.deployment.id).not.toBe(first.deployment.id);
    expect(existsSync(path.join(runtime.publishData, "artifacts", first.deployment.id))).toBe(false);
    expect(await readFile(path.join(runtime.publishData, "artifacts", second.deployment.id, "index.html"), "utf8")).toBe("two");

    await runtime.daemon.close();
    apps.splice(apps.indexOf(runtime.daemon), 1);
    const restarted = createApp({ dataDirectory, publishApiUrl: runtime.apiUrl });
    apps.push(restarted);
    await restarted.ready();
    expect((await restarted.inject({ method: "GET", url: `/projects/${project.id}` })).json().publication).toEqual({
      gameId: second.game.id,
      deploymentId: second.deployment.id,
      playUrl: second.game.playUrl,
      publishedAt: second.game.publishedAt,
      title: second.game.title,
      description: second.game.description,
      name: second.game.name,
      pageUrl: second.game.pageUrl,
    });
  });

  it("renames a published game's page and keeps the project's address current", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Named");
    await writeFile(path.join(project.workspacePath, "index.html"), "game");
    const published = (await publishProject(runtime.daemon, project.id)).json();
    expect(published.game.pageUrl).toBe(`https://site.test/g/${published.game.name}`);
    const headers = { "x-publish-access-token": token };

    const free = await runtime.daemon.inject({ method: "GET", url: `/community/game-names/Zombie-Run?gameId=${published.game.id}`, headers });
    expect(free.json()).toEqual({ name: "zombie-run", available: true });
    const renamed = await runtime.daemon.inject({ method: "PUT", url: `/community/games/${published.game.id}/name`, payload: { accessToken: token, name: "zombie-run" } });
    expect(renamed.json()).toEqual({ name: "zombie-run", pageUrl: "https://site.test/g/zombie-run" });
    expect((await runtime.daemon.inject({ method: "GET", url: `/projects/${project.id}` })).json().publication)
      .toMatchObject({ gameId: published.game.id, name: "zombie-run", pageUrl: "https://site.test/g/zombie-run" });

    // A list read before that rename doesn't take the project's page back.
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/me/games", headers })).statusCode).toBe(200);
    expect((await runtime.daemon.inject({ method: "GET", url: `/projects/${project.id}` })).json().publication.name).toBe("zombie-run");

    // The Cloud's reason reaches the app, which words it in the person's language.
    const reserved = await runtime.daemon.inject({ method: "PUT", url: `/community/games/${published.game.id}/name`, payload: { accessToken: token, name: "admin" } });
    expect(reserved.statusCode).toBe(400);
    expect(reserved.json()).toMatchObject({ code: "name_reserved" });
    expect((await runtime.daemon.inject({ method: "GET", url: `/community/game-names/admin?gameId=${published.game.id}` })).statusCode).toBe(401);
  });

  it("runs the project build and uploads only its static output", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Built");
    await writeFile(path.join(project.workspacePath, "package.json"), JSON.stringify({ scripts: { build: "node build.mjs" } }));
    await writeFile(path.join(project.workspacePath, "build.mjs"), `
      import { mkdir, writeFile } from "node:fs/promises";
      await mkdir("dist/assets", { recursive: true });
      await writeFile("dist/index.html", "built");
      await writeFile("dist/assets/game.js", "window.built = true");
    `);

    const response = await publishProject(runtime.daemon, project.id);

    expect(response.statusCode).toBe(201);
    const deployment = response.json().deployment;
    expect(await readFile(path.join(runtime.publishData, "artifacts", deployment.id, "assets", "game.js"), "utf8")).toContain("built");
    expect(await readdir(path.join(runtime.publishData, "artifacts", deployment.id))).not.toContain("build.mjs");
  });

  it("rejects a package project without a build command", async () => {
    const publishFetch = vi.fn(fetch);
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Source project");
    await writeFile(path.join(project.workspacePath, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    await writeFile(path.join(project.workspacePath, "index.html"), '<script type="module" src="/src/main.jsx"></script>');

    const response = await publishProject(runtime.daemon, project.id);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "Projects with package.json need a non-empty scripts.build command before publishing",
    });
    expect(publishFetch).not.toHaveBeenCalled();
  });

  it("rejects an empty workspace before contacting the publish service", async () => {
    const publishFetch = vi.fn(fetch);
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Empty");

    const response = await publishProject(runtime.daemon, project.id);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "Project has no build script or static index.html yet" });
    expect(publishFetch).not.toHaveBeenCalled();
  });

  it("retries an interrupted upload with the same idempotency key", async () => {
    let deploymentRequests = 0;
    const keys: string[] = [];
    const publishFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/deployments")) {
        deploymentRequests += 1;
        keys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
        if (deploymentRequests === 1) {
          await fetch(input, init);
          throw new Error("connection closed after upload");
        }
      }
      return fetch(input, init);
    };
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Retry");
    await writeFile(path.join(project.workspacePath, "index.html"), "retry");

    const response = await publishProject(runtime.daemon, project.id);

    expect(response.statusCode).toBe(201);
    expect(deploymentRequests).toBe(2);
    expect(new Set(keys).size).toBe(1);
    expect(await readdir(path.join(runtime.publishData, "artifacts"))).toHaveLength(1);
  });

  it("recovers a remote deployment when local publication was not committed", async () => {
    let lostListingResponses = 0;
    const publishFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).endsWith("/listing") && lostListingResponses < 2) {
        lostListingResponses += 1;
        throw new Error("connection closed after listing");
      }
      return response;
    };
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Recover");
    await writeFile(path.join(project.workspacePath, "index.html"), "recover");

    const failed = await publishProject(runtime.daemon, project.id);
    await writeFile(path.join(project.workspacePath, "index.html"), "recover");
    const recovered = await publishProject(runtime.daemon, project.id);

    expect(failed.statusCode).toBe(502);
    expect(recovered.statusCode).toBe(201);
    expect(await readdir(path.join(runtime.publishData, "artifacts"))).toHaveLength(1);
  });

  it("recovers a remote update when local publication is stale", async () => {
    let loseDeploymentResponses = false;
    let lost = 0;
    const publishFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (loseDeploymentResponses && String(input).endsWith("/deployments") && lost < 2) {
        lost += 1;
        throw new Error("connection closed after deployment activation");
      }
      return response;
    };
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Recover update");
    await writeFile(path.join(project.workspacePath, "index.html"), "one");
    const first = await publishProject(runtime.daemon, project.id);
    loseDeploymentResponses = true;
    await writeFile(path.join(project.workspacePath, "index.html"), "two");

    const failed = await publishProject(runtime.daemon, project.id);
    const recovered = await publishProject(runtime.daemon, project.id);

    expect(first.statusCode).toBe(201);
    expect(failed.statusCode).toBe(502);
    expect(recovered.statusCode).toBe(201);
    expect(recovered.json().deployment.id).not.toBe(first.json().deployment.id);
    expect(await readdir(path.join(runtime.publishData, "artifacts"))).toEqual([recovered.json().deployment.id]);
  });

  it("uploads current workspace changes instead of recovering a different remote artifact", async () => {
    let loseDeploymentResponses = false;
    let lost = 0;
    const publishFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (loseDeploymentResponses && String(input).endsWith("/deployments") && lost < 2) {
        lost += 1;
        throw new Error("connection closed after deployment activation");
      }
      return response;
    };
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Latest workspace");
    await writeFile(path.join(project.workspacePath, "index.html"), "one");
    await publishProject(runtime.daemon, project.id);
    loseDeploymentResponses = true;
    await writeFile(path.join(project.workspacePath, "index.html"), "two");
    const failed = await publishProject(runtime.daemon, project.id);
    await writeFile(path.join(project.workspacePath, "index.html"), "three");

    const published = await publishProject(runtime.daemon, project.id);

    expect(failed.statusCode).toBe(502);
    expect(published.statusCode).toBe(201);
    expect(await readFile(
      path.join(runtime.publishData, "artifacts", published.json().deployment.id, "index.html"),
      "utf8",
    )).toBe("three");
    expect(await readdir(path.join(runtime.publishData, "artifacts"))).toEqual([published.json().deployment.id]);
  });

  it("rejects a concurrent publish for the same project", async () => {
    let uploadStarted!: () => void;
    let releaseUpload!: () => void;
    const started = new Promise<void>((resolve) => { uploadStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseUpload = resolve; });
    const publishFetch: typeof fetch = async (input, init) => {
      if (String(input).includes("/deployments")) {
        uploadStarted();
        await release;
      }
      return fetch(input, init);
    };
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Concurrent");
    await writeFile(path.join(project.workspacePath, "index.html"), "game");
    const first = publishProject(runtime.daemon, project.id);
    await started;

    const second = await publishProject(runtime.daemon, project.id);
    releaseUpload();

    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "Project is already being published" });
    expect((await first).statusCode).toBe(201);
  });

  it("loads remote Community games", async () => {
    const games = [communityGame("game-1"), communityGame("game-2")];
    const publishFetch = vi.fn(async () => Response.json(games));
    const daemon = createApp({
      dataDirectory: await temporary("ohmygame-daemon-"),
      publishApiUrl: "https://publish.example",
      publishFetch,
    });
    apps.push(daemon);

    const response = await daemon.inject({ method: "GET", url: "/community/games" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(games);
    expect(publishFetch).toHaveBeenCalledOnce();
    const related = await daemon.inject({ method: "GET", url: "/community/games?metrics=true&limit=10&excludeGameId=game%201", headers: { "x-publish-access-token": token } });
    expect(related.statusCode).toBe(200);
    expect(publishFetch).toHaveBeenLastCalledWith(
      "https://publish.example/v1/community/games?metrics=true&limit=10&excludeGameId=game+1",
      expect.objectContaining({ headers: expect.any(Headers) }),
    );
  });

  it("likes anonymously through the daemon, restores its credential after restart, and merges at sign-in", async () => {
    const dataDirectory = await temporary("ohmygame-anonymous-daemon-");
    const runtime = await testRuntime(dataDirectory);
    const project = await createProject(runtime.daemon, "Anonymous likes");
    await writeFile(path.join(project.workspacePath, "index.html"), "Game");
    const published = (await publishProject(runtime.daemon, project.id)).json();
    const gameId = published.game.id;
    const like = (app: FastifyInstance, liked: boolean, accessToken?: string) => app.inject({ method: "PUT", url: `/community/games/${gameId}/like`, payload: { liked, ...(accessToken ? { accessToken } : {}) } });
    expect((await like(runtime.daemon, true)).json()).toMatchObject({ likeCount: 1, liked: true });
    expect((await like(runtime.daemon, true)).json()).toMatchObject({ likeCount: 1 });
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/games?metrics=true" })).json()[0].stats.liked).toBe(true);
    await runtime.daemon.close();
    const restarted = createApp({ dataDirectory, publishApiUrl: runtime.apiUrl });
    apps.push(restarted);
    expect((await restarted.inject({ method: "GET", url: "/community/games?metrics=true" })).json()[0].stats.liked).toBe(true);
    expect((await like(restarted, false)).json()).toMatchObject({ likeCount: 0, liked: false });
    await like(restarted, true);
    const headers = { "x-publish-access-token": token };
    expect((await restarted.inject({ method: "GET", url: "/community/games?metrics=true", headers })).json()[0].stats).toMatchObject({ likeCount: 1, liked: true });
    expect((await restarted.inject({ method: "GET", url: "/community/games?metrics=true" })).json()[0].stats).toMatchObject({ likeCount: 1 });
    expect((await restarted.inject({ method: "GET", url: "/community/games?metrics=true" })).json()[0].stats.liked).not.toBe(true);
    expect((await like(restarted, false)).json()).toMatchObject({ likeCount: 1, liked: false });
    expect((await like(restarted, false, token)).json()).toMatchObject({ likeCount: 0, liked: false });
  });

  it("unpublishes remote works without deleting local files and can publish the same artifact again", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Managed game");
    await writeFile(path.join(project.workspacePath, "index.html"), "first release");
    const cover = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
    await runtime.daemon.inject({ method: "PUT", url: `/projects/${project.id}/cover`, headers: { "content-type": "image/webp" }, payload: cover });
    const first = (await publishProject(runtime.daemon, project.id)).json();
    const headers = { "x-publish-access-token": token };
    const playUrl = new URL(first.game.playUrl);
    const open = () => runtime.publishServer.inject({ method: "GET", url: playUrl.pathname, headers: { host: playUrl.host } });
    expect((await open()).statusCode).toBe(200);
    expect((await open()).statusCode).toBe(200);
    expect((await runtime.daemon.inject({ method: "POST", url: `/community/games/${first.game.id}/view`, payload: {} })).statusCode).toBe(404);
    const like = await runtime.daemon.inject({ method: "PUT", url: `/community/games/${first.game.id}/like`, payload: { accessToken: token, liked: true } });
    expect(like.json()).toMatchObject({ viewCount: 1, likeCount: 1, liked: true });
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/games?metrics=true", headers })).json()[0].stats).toMatchObject({ viewCount: 1, likeCount: 1, liked: true });

    expect((await runtime.daemon.inject({ method: "PUT", url: `/community/games/${first.game.id}`, payload: { accessToken: token, title: "Edited title", description: "Edited description" } })).statusCode).toBe(200);
    expect((await runtime.daemon.inject({ method: "GET", url: `/projects/${project.id}` })).json().publication).toMatchObject({ title: "Edited title", description: "Edited description" });
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/me/games", headers })).json().games[0].id).toBe(first.game.id);

    await writeFile(path.join(project.workspacePath, "index.html"), "second release");
    const savedMetadata = (await runtime.daemon.inject({ method: "GET", url: `/projects/${project.id}` })).json().publication;
    const updated = await runtime.daemon.inject({ method: "POST", url: `/projects/${project.id}/publish`, payload: { accessToken: token, title: savedMetadata.title, description: savedMetadata.description } });
    expect(updated.statusCode, updated.body).toBe(201);
    expect(updated.json().game).toMatchObject({ id: first.game.id, title: "Edited title", description: "Edited description", playUrl: first.game.playUrl });

    const stablePlay = new URL(first.game.playUrl);
    const play = await runtime.publishServer.inject({ method: "GET", url: stablePlay.pathname, headers: { host: stablePlay.host } });
    expect(play.statusCode, play.body).toBe(200);
    expect(play.body).toBe("second release");
    const unpublish = () => runtime.daemon.inject({ method: "DELETE", url: `/community/games/${first.game.id}`, payload: { accessToken: token } });
    expect((await unpublish()).statusCode).toBe(204);
    expect((await unpublish()).statusCode).toBe(204);
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/games" })).json()).toEqual([]);
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/me/games", headers })).json().games).toEqual([]);
    const kept = (await runtime.daemon.inject({ method: "GET", url: `/projects/${project.id}` })).json();
    expect(kept.publication).toBeUndefined();
    expect(await readFile(path.join(kept.workspacePath, "index.html"), "utf8")).toBe("second release");
    const stopped = await runtime.publishServer.inject({ method: "GET", url: stablePlay.pathname, headers: { host: stablePlay.host } });
    expect(stopped.statusCode).toBe(404);
    expect(existsSync(path.join(runtime.publishData, "artifacts", updated.json().deployment.id))).toBe(false);
    const republished = await publishProject(runtime.daemon, project.id, { title: "Edited title", description: "Edited description" });
    expect(republished.statusCode, republished.body).toBe(201);
    expect(republished.json().game.id).not.toBe(first.game.id);
    expect((await runtime.daemon.inject({ method: "GET", url: "/community/games" })).json()).toHaveLength(1);
  });

  it("opens legacy hidden works from the owner's profile without exposing them publicly", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Hidden legacy game");
    await writeFile(path.join(project.workspacePath, "index.html"), "Legacy game");
    const published = (await publishProject(runtime.daemon, project.id)).json();
    await runtime.publishServer.inject({ method: "PUT", url: `/v1/games/${published.game.id}/listing`, headers: { authorization: `Bearer ${token}` }, payload: { status: "unlisted" } });
    const headers = { "x-publish-access-token": token };
    const profile = (await runtime.daemon.inject({ method: "GET", url: "/community/me/games", headers })).json();
    const detailUrl = `/community/games/${profile.games[0].id}?metrics=true`;
    const detail = await runtime.daemon.inject({ method: "GET", url: detailUrl, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({ id: published.game.id, listingStatus: "unlisted", deploymentId: published.deployment.id });
    expect((await runtime.daemon.inject({ method: "GET", url: detailUrl })).statusCode).toBe(404);
    const edit = await runtime.daemon.inject({ method: "PUT", url: `/community/games/${published.game.id}`, payload: { accessToken: token, title: "Edited hidden work" } });
    expect(edit.statusCode).toBe(200);
    expect((await runtime.daemon.inject({ method: "GET", url: detailUrl, headers })).json().title).toBe("Edited hidden work");
  });

  it("loads a remote Community game by id", async () => {
    const game = communityGame("game 1");
    const publishFetch = vi.fn(async () => Response.json(game));
    const daemon = createApp({
      dataDirectory: await temporary("ohmygame-daemon-"),
      publishApiUrl: "https://publish.example",
      publishFetch,
    });
    apps.push(daemon);

    const response = await daemon.inject({ method: "GET", url: "/community/games/game%201" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(game);
    expect(publishFetch).toHaveBeenCalledWith(
      "https://publish.example/v1/community/games/game%201",
      expect.anything(),
    );
  });

  it("proxies a remote Community game cover", async () => {
    const cover = Buffer.from("cover");
    const publishFetch = vi.fn(async () => new Response(cover, { headers: { "content-type": "image/webp" } }));
    const daemon = createApp({
      dataDirectory: await temporary("ohmygame-daemon-"),
      publishApiUrl: "https://publish.example",
      publishFetch,
    });
    apps.push(daemon);

    const response = await daemon.inject({
      method: "GET",
      url: "/community/games/game%201/deployments/deployment%201/cover",
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("image/webp");
    expect(response.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.rawPayload).toEqual(cover);
    expect(publishFetch).toHaveBeenCalledWith(
      "https://publish.example/v1/community/games/game%201/deployments/deployment%201/cover",
      expect.anything(),
    );
  });

  it("publishes media larger than the former 25 MiB limit", async () => {
    const publishFetch = vi.fn(fetch);
    const runtime = await testRuntime(undefined, publishFetch);
    const project = await createProject(runtime.daemon, "Large");
    await writeFile(path.join(project.workspacePath, "index.html"), "game");
    await writeFile(path.join(project.workspacePath, "large.bin"), randomBytes(26 * 1024 * 1024));

    const response = await publishProject(runtime.daemon, project.id);

    expect(response.statusCode, response.body).toBe(201);
    expect(publishFetch).toHaveBeenCalled();
    expect((await readFile(path.join(runtime.publishData, "artifacts", response.json().deployment.id, "large.bin"))).length).toBe(26 * 1024 * 1024);
  });

  it("keeps the user token out of the project and published artifact", async () => {
    const runtime = await testRuntime();
    const project = await createProject(runtime.daemon, "Private token");
    await writeFile(path.join(project.workspacePath, "index.html"), "safe");
    const workspaceFiles = async () => (await readdir(project.workspacePath, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort();
    const expected = new Set(await workspaceFiles());
    // The first publish saves the deployment in the project settings.
    expected.add(path.join(project.workspacePath, ".ohmygame", "settings.json"));
    const response = await publishProject(runtime.daemon, project.id);
    const metadata = await readFile(path.join(path.dirname(project.workspacePath), "project.json"), "utf8");
    const artifact = await readFile(path.join(runtime.publishData, "artifacts", response.json().deployment.id, "index.html"), "utf8");

    expect(metadata).not.toContain(token);
    expect(artifact).not.toContain(token);
    const after = await workspaceFiles();
    expect(after).toEqual([...expected].sort());
    for (const file of after) expect(await readFile(file, "utf8")).not.toContain(token);
    const shipped = path.join(runtime.publishData, "artifacts", response.json().deployment.id);
    expect(await readdir(shipped)).toEqual(["index.html"]);
  });
});

/** A web game played as its own page, as an interactive story is: a page, its runtime, a graph and a video. */
async function writeStaticStory(workspacePath: string, clipPath: string, clip: Buffer): Promise<void> {
  await mkdir(path.join(workspacePath, "story", "story-web"), { recursive: true });
  await mkdir(path.join(workspacePath, path.dirname(clipPath)), { recursive: true });
  await writeFile(path.join(workspacePath, "index.html"), '<!doctype html><script type="module" src="story/story-web/runtime.js"></script>');
  await writeFile(path.join(workspacePath, "story", "story-web", "runtime.js"), "export {};\n");
  await writeFile(path.join(workspacePath, "graph.json"), JSON.stringify({ version: 1, nodes: [], edges: [] }));
  await writeFile(path.join(workspacePath, clipPath), clip);
}

async function testRuntime(dataDirectory = undefined as string | undefined, publishFetch?: typeof fetch, imageGenerator?: ImageGenerator) {
  const publishData = await temporary("ohmygame-publish-server-");
  const publishServer = createPublishApp!({
    playMetrics: { secret: "test-only-play-metrics-secret-at-least-32" },
    communityVisitors: { visitorSecret: "test-only-community-secret-at-least-32-characters" },
    dataDirectory: publishData,
    playOrigin: "http://localhost:43130",
    pageOrigin: "https://site.test",
    verifyPublisherToken: async (value) => value === token ? "publisher" : undefined,
  });
  apps.push(publishServer);
  const apiUrl = await publishServer.listen({ host: "127.0.0.1", port: 0 });
  const daemon = createApp({
    dataDirectory: dataDirectory ?? await temporary("ohmygame-daemon-"),
    publishApiUrl: apiUrl,
    publishFetch,
    imageGenerator,
  });
  apps.push(daemon);
  await daemon.ready();
  return { apiUrl, daemon, publishData, publishServer };
}

async function createProject(app: FastifyInstance, name: string, type?: "general" | "web-game") {
  return (await app.inject({ method: "POST", url: "/projects", payload: { name, ...(type ? { type } : {}) } })).json();
}

async function publishProject(app: FastifyInstance, projectId: string, metadata?: { title: string; description?: string }) {
  const project = (await app.inject({ method: "GET", url: `/projects/${projectId}` })).json();
  return app.inject({
    method: "POST",
    url: `/projects/${projectId}/publish`,
    payload: { accessToken: token, title: metadata?.title ?? project.name, description: metadata?.description ?? "" },
  });
}

function temporary(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

function communityGame(id: string) {
  return {
    id,
    title: id,
    description: "",
    deploymentId: `deployment-${id}`,
    playUrl: `https://play.example/${id}`,
    publishedAt: new Date(0).toISOString(),
  };
}
