import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/daemon/app.js";
import { ffmpegExecutable } from "../src/daemon/media-tools.js";
import { projectAssetAt, readProjectAssets, registerProjectAsset } from "../src/daemon/project-assets.js";
import { LIBRARY_UPLOAD_MAX_BYTES } from "../src/shared/media-files.js";
import type { CanvasBoardDetail } from "../src/shared/canvas-workspace.js";
import type { ProjectState, WorkspaceFile } from "../src/shared/contracts.js";
import type { ProjectAsset } from "../src/shared/project-assets.js";

const record = (workspace: string, file: string, fields: Partial<ProjectAsset>) => registerProjectAsset(workspace, { name: path.posix.basename(file), path: file, ...fields });
const recorded = async (workspace: string) => Object.values((await readProjectAssets(workspace)).assets);

const realpathAlias = vi.hoisted(() => ({ from: "", to: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const patched = { ...original,
    realpath: async (...args: Parameters<typeof original.realpath>) =>
      String(args[0]) === realpathAlias.from ? realpathAlias.to : original.realpath(...args),
  };
  return { ...patched, default: patched };
});

const fixtures: { app: ReturnType<typeof createApp>; directory: string }[] = [];
afterEach(async () => {
  realpathAlias.from = "";
  realpathAlias.to = "";
  for (const { app, directory } of fixtures.splice(0)) {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function setup() {
  const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-files-"));
  const app = createApp({ dataDirectory: directory });
  fixtures.push({ app, directory });
  const response = await app.inject({ method: "POST", url: "/projects", payload: { name: "Files" } });
  const project = response.json<ProjectState>();
  return { app, project, base: `/projects/${project.id}/files` };
}

describe("project file management", () => {
  it("serves resized tiles while preserving originals, animations, format fallbacks and workspace access", async () => {
    const { app, project, base } = await setup();
    const frames = Buffer.concat([Buffer.alloc(640 * 360 * 3, 255), Buffer.alloc(640 * 360 * 3, 0)]);
    const animation = await sharp(frames, { raw: { width: 640, height: 720, channels: 3, pageHeight: 360 } }).webp({ delay: [100, 100] }).toBuffer();
    expect((await sharp(animation).metadata()).pages).toBe(2);
    const picture = await sharp(frames.subarray(0, 640 * 360 * 3), { raw: { width: 640, height: 360, channels: 3 } }).png().toBuffer();
    const raw = (name: string, thumbnail = true) => app.inject(base + "/raw?path=" + encodeURIComponent(name) + (thumbnail ? "&thumbnail=tile" : ""));
    await writeFile(path.join(project.workspacePath, "landscape.png"), picture);
    const tile = await raw("landscape.png");
    expect(tile.statusCode, tile.body).toBe(200);
    expect(tile.headers["content-type"]).toBe("image/webp");
    expect(await sharp(tile.rawPayload).metadata()).toMatchObject({ width: 320, height: 180, format: "webp" });
    expect((await raw("landscape.png", false)).rawPayload).toEqual(picture);
    const portrait = await sharp(picture).rotate(90).png().toBuffer();
    await writeFile(path.join(project.workspacePath, "landscape.png"), portrait);
    expect(await sharp((await raw("landscape.png")).rawPayload).metadata()).toMatchObject({ width: 180, height: 320 });

    // Two 360 × 2 APNG frames; PNG thumbnail decoders may expose only the first.
    const apng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAWgAAAACCAYAAAB1/UZdAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAFoAAAAAgAAAAAAAAAAAAEAAgAAlbk3tgAAACFJREFUeJztzqEBAAAIA6D9//R8wK6BQCdNCsA/uQ4AsBvax5qs1TXfRAAAABpmY1RMAAAAAQAAAWgAAAACAAAAAAAAAAAAAQACAAAOyt1iAAAAJWZkQVQAAAACeJztzqEBAAAIA6D9//R8wK6BQCdJC8BH5wEANgNAHJqshPvx4wAAAABJRU5ErkJggg==", "base64");
    for (const [name, source] of Object.entries({ "animation.png": apng, "animation.webp": animation, "drawing.svg": Buffer.from("<svg/>"), "unreadable.jpg": Buffer.from("invalid original") })) {
      await writeFile(path.join(project.workspacePath, name), source);
      expect((await raw(name)).rawPayload).toEqual(source);
    }
    const video = Buffer.from("unsupported movie");
    await writeFile(path.join(project.workspacePath, "movie.mp4"), video);
    expect((await raw("movie.mp4")).statusCode).toBe(204);
    expect((await raw("movie.mp4", false)).rawPayload).toEqual(video);
    expect((await raw("../outside.png")).statusCode).toBe(400);
  });

  it("compresses byte-heavy tiles at their original dimensions and keeps smaller originals", async () => {
    const { app, project, base } = await setup();
    const raw = { width: 320, height: 240, channels: 3 as const };
    const pixels = createHash("shake256", { outputLength: raw.width * raw.height * raw.channels }).update("gallery-test").digest();
    const picture = sharp(pixels, { raw });
    const lossless = await picture.clone().webp({ lossless: true }).toBuffer();
    const file = path.join(project.workspacePath, "noise.webp");
    const original = base + "/raw?path=noise.webp";
    const tile = original + "&thumbnail=tile";
    await writeFile(file, lossless);
    const resized = await app.inject(tile);
    expect(resized.statusCode).toBe(200);
    expect(resized.rawPayload.length).toBeLessThan(lossless.length);
    expect(await sharp(resized.rawPayload).metadata()).toMatchObject({ width: 320, height: 240, format: "webp" });
    expect((await app.inject(original)).rawPayload.equals(lossless)).toBe(true);

    // A compact but large image still needs a small decoded surface on the grid.
    const solid = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "black" } }).webp({ lossless: true }).toBuffer();
    await writeFile(file, solid);
    const solidTile = await app.inject(tile);
    expect(solidTile.rawPayload.length).toBeGreaterThan(solid.length);
    expect(await sharp(solidTile.rawPayload).metadata()).toMatchObject({ width: 320, height: 320 });
    expect((await app.inject(original)).rawPayload.equals(solid)).toBe(true);

    const compact = await picture.clone().webp({ quality: 45 }).toBuffer();
    expect(compact.length).toBeGreaterThan(32 * 1024);
    expect((await sharp(compact).webp({ quality: 80 }).toBuffer()).length).toBeGreaterThan(compact.length);
    await writeFile(file, compact);
    expect((await app.inject(tile)).rawPayload.equals(compact)).toBe(true);

    const small = await picture.clone().resize(120, 90).png().toBuffer();
    expect(small.length).toBeLessThan(32 * 1024);
    await writeFile(path.join(project.workspacePath, "small.png"), small);
    expect((await app.inject(base + "/raw?path=small.png&thumbnail=tile")).rawPayload.equals(small)).toBe(true);
  });

  it("serves a bounded video poster with independent original and decoder fallbacks", async () => {
    const { app, project, base } = await setup();
    const frame = path.join(project.workspacePath, "frame.png");
    await sharp({ create: { width: 640, height: 360, channels: 3, background: "red" } }).png().toFile(frame);
    const { composeVideo } = await import("../src/daemon/media-tools.js");
    const clip = await composeVideo({ framePaths: [frame, frame], format: "mp4" });
    const file = path.join(project.workspacePath, "movie.mp4");
    await writeFile(file, clip.bytes);
    const raw = base + "/raw?path=movie.mp4";
    const poster = await app.inject(raw + "&thumbnail=tile");
    expect(poster.statusCode, poster.body).toBe(200);
    expect(poster.headers["content-type"]).toBe("image/jpeg");
    expect(poster.rawPayload.byteLength).toBeLessThanOrEqual(256 * 1024);
    expect(await sharp(poster.rawPayload).metadata()).toMatchObject({ width: 320, height: 180 });
    // 720 by 576 samples displayed as widescreen PAL (16:9).
    const widescreen = path.join(project.workspacePath, "widescreen.mp4");
    execFileSync(ffmpegExecutable(), [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-i", frame,
      "-vf", "scale=720:576,setsar=64/45", "-frames:v", "1", "-c:v", "libx264", widescreen,
    ]);
    const widescreenPoster = await app.inject(base + "/raw?path=widescreen.mp4&thumbnail=tile");
    expect(widescreenPoster.statusCode).toBe(200);
    expect(await sharp(widescreenPoster.rawPayload).metadata()).toMatchObject({ width: 320, height: 180 });
    vi.stubEnv("OHMYGAME_FFMPEG_PATH", path.join(project.workspacePath, "unavailable"));
    try {
      expect((await app.inject(raw + "&thumbnail=tile")).statusCode).toBe(204);
      expect((await app.inject(raw)).rawPayload).toEqual(clip.bytes);
    } finally {
      vi.unstubAllEnvs();
    }
    await truncate(file, LIBRARY_UPLOAD_MAX_BYTES + 1);
    expect((await app.inject(raw + "&thumbnail=tile")).statusCode).toBe(204);
  });

  it("caches model frames separately from reference images and rejects captures of replaced models", async () => {
    const { app, project } = await setup();
    const file = path.join(project.workspacePath, "knight.glb");
    await writeFile(file, "first model");
    const reference = ".ohmygame/asset-previews/knight.jpg";
    await record(project.workspacePath, "knight.glb", { preview: reference });
    const url = `/model-thumbnails?project=${project.id}&path=knight.glb&size=`;
    const miss = await app.inject(url + "small");
    expect(miss.statusCode, miss.body).toBe(200);
    const { version } = miss.json<{ version: string }>();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aexkAAAAASUVORK5CYII=", "base64");
    const put = (size: string, payload: Buffer) => app.inject({ method: "PUT", url: url + size + "&version=" + version, headers: { "content-type": "application/octet-stream" }, payload });
    expect((await put("small", Buffer.from("invalid"))).statusCode).toBe(400);
    expect((await put("small", png)).statusCode).toBe(204);
    expect((await app.inject(url + "small")).rawPayload).toEqual(png);
    expect((await app.inject(url + "large")).json()).toEqual({ version });
    expect((await put("large", png)).statusCode).toBe(204);
    expect((await app.inject(url + "large")).rawPayload).toEqual(png);
    await writeFile(file, "other model");
    expect((await app.inject(url + "small")).json().version).not.toBe(version);
    expect((await put("small", png)).statusCode).toBe(409);
    expect(projectAssetAt((await readProjectAssets(project.workspacePath)).assets, "knight.glb")?.[1].preview).toBe(reference);
    await rm(file);
    expect((await app.inject(url + "small")).statusCode).toBe(404);
  });

  it("supports bounded directory listings while preserving the complete asset index and metadata", async () => {
    const { app, project, base } = await setup();
    await mkdir(path.join(project.workspacePath, "场景", "deep"), { recursive: true });
    await writeFile(path.join(project.workspacePath, "场景", "hero.png"), "image");
    await writeFile(path.join(project.workspacePath, "场景", "deep", "game.ts"), "source");
    await record(project.workspacePath, "场景/hero.png", { origin: "generated", prompt: "Hero" });
    const root = await app.inject({ method: "GET", url: `${base}?directory=` });
    expect(root.statusCode, root.body).toBe(200);
    expect(root.json()).toContainEqual({ path: "场景", size: 0, directory: true });
    expect(root.json<WorkspaceFile[]>().some((file) => file.path.startsWith("场景/"))).toBe(false);
    const children = await app.inject({ method: "GET", url: `${base}?directory=${encodeURIComponent("场景")}` });
    expect(children.statusCode, children.body).toBe(200);
    expect(children.json()).toContainEqual({ path: "场景/deep", size: 0, directory: true });
    expect(children.json()).toContainEqual(expect.objectContaining({ path: "场景/hero.png", size: 5, origin: "generated", prompt: "Hero", mediaType: "image" }));
    expect((await app.inject({ method: "GET", url: base })).json()).toContainEqual({ path: "场景/deep/game.ts", size: 6 });
    for (const directory of ["..", ".ohmygame/local/attachments", "C:\\Windows", "场景/hero.png"]) {
      expect((await app.inject({ method: "GET", url: `${base}?directory=${encodeURIComponent(directory)}` })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: "GET", url: `${base}?directory=missing` })).statusCode).toBe(404);
  });

  it("creates, renames and deletes files and folders without overwriting other files", async () => {
    const { app, project, base } = await setup();
    expect((await app.inject({ method: "POST", url: base, payload: { name: "src", kind: "folder" } })).statusCode).toBe(201);
    const payload = { parent: "src", name: "场景.ts", kind: "file" };
    expect((await app.inject({ method: "POST", url: base, payload })).json()).toEqual({ path: "src/场景.ts" });
    await writeFile(path.join(project.workspacePath, "src", "场景.ts"), "original");
    expect((await app.inject({ method: "POST", url: base, payload })).statusCode).toBe(409);
    await writeFile(path.join(project.workspacePath, "src", "existing.ts"), "existing");
    expect((await app.inject({ method: "PATCH", url: `${base}?path=src/场景.ts`, payload: { name: "existing.ts" } })).statusCode).toBe(409);
    expect(await readFile(path.join(project.workspacePath, "src", "场景.ts"), "utf8")).toBe("original");
    expect((await app.inject({ method: "PATCH", url: `${base}?path=src/场景.ts`, payload: { name: "main.ts" } })).json()).toEqual({ path: "src/main.ts" });
    expect((await app.inject({ method: "PATCH", url: `${base}?path=src`, payload: { name: "game" } })).json()).toEqual({ path: "game" });
    expect(await readFile(path.join(project.workspacePath, "game", "main.ts"), "utf8")).toBe("original");
    expect((await app.inject({ method: "DELETE", url: `${base}?path=game/main.ts` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `${base}?path=game` })).statusCode).toBe(204);
    // What is left is the file that names the project's type.
    expect((await app.inject({ method: "GET", url: base })).json()).toEqual([{ path: "ohmygame.json", size: expect.any(Number) }]);
  });

  it("renames files and folders when only the letter case changes", async () => {
    const { app, project, base } = await setup();
    await mkdir(path.join(project.workspacePath, "media"));
    await writeFile(path.join(project.workspacePath, "media", "hero.png"), "hero");
    await record(project.workspacePath, "media/hero.png", { origin: "generated", purpose: "asset" });
    expect((await app.inject({ method: "PATCH", url: `${base}?path=media/hero.png`, payload: { name: "Hero.png" } })).json()).toEqual({ path: "media/Hero.png" });
    expect((await app.inject({ method: "PATCH", url: `${base}?path=media`, payload: { name: "Media" } })).json()).toEqual({ path: "Media" });
    expect((await app.inject({ method: "PATCH", url: `/projects/${project.id}/assets?path=Media/Hero.png`, payload: { name: "HERO" } })).json()).toEqual({ path: "Media/HERO.png" });
    expect((await readdir(project.workspacePath)).filter((name) => name.toLowerCase() === "media")).toEqual(["Media"]);
    expect(await readdir(path.join(project.workspacePath, "Media"))).toEqual(["HERO.png"]);
    expect(await readFile(path.join(project.workspacePath, "Media", "HERO.png"), "utf8")).toBe("hero");
    expect(await recorded(project.workspacePath)).toEqual([{ name: "HERO.png", path: "Media/HERO.png", origin: "generated", purpose: "asset" }]);
  });

  it("refuses a rename onto another entry that the new name resolves to", async () => {
    const { app, project, base } = await setup();
    const file = (name: string) => path.join(project.workspacePath, name);
    await writeFile(file("readme.md"), "readme");
    await writeFile(file("notes.md"), "notes");
    await link(file("readme.md"), file("copy.md"));
    await symlink("readme.md", file("alias.md"));
    for (const name of ["copy.md", "alias.md"]) expect((await app.inject({ method: "PATCH", url: `${base}?path=readme.md`, payload: { name } })).statusCode).toBe(409);
    // Only a case-insensitive file system resolves README.md to the existing readme.md.
    const caseInsensitive = await stat(file("README.md")).then(() => true, () => false);
    expect((await app.inject({ method: "PATCH", url: `${base}?path=notes.md`, payload: { name: "README.md" } })).statusCode).toBe(caseInsensitive ? 409 : 200);
    expect(await readFile(file("readme.md"), "utf8")).toBe("readme");
    expect((await readdir(project.workspacePath)).filter((name) => name.endsWith(".md")).sort()).toEqual(caseInsensitive ? ["alias.md", "copy.md", "notes.md", "readme.md"] : ["README.md", "alias.md", "copy.md", "readme.md"]);
  });

  it("refuses distinct directory entries even when realpath aliases hard links", async () => {
    const { app, project, base } = await setup();
    const root = await realpath(project.workspacePath);
    const source = path.join(root, "readme.md");
    await writeFile(source, "readme");
    const names = ["copy.md"];
    // A case-sensitive filesystem can also hold two case-only hard-link names.
    if (!await stat(path.join(root, "README.md")).then(() => true, () => false)) names.push("README.md");
    for (const name of names) {
      const target = path.join(root, name);
      await link(source, target);
      realpathAlias.from = target;
      realpathAlias.to = source;
      const result = await app.inject({ method: "PATCH", url: `${base}?path=readme.md`, payload: { name } });
      expect(result.statusCode, name).toBe(409);
      expect(await readdir(root)).toEqual(expect.arrayContaining(["readme.md", name]));
      expect(await readFile(source, "utf8")).toBe("readme");
      realpathAlias.from = "";
    }
  });

  it("keeps provenance across folder renames and clears it after deletion", async () => {
    const { app, project, base } = await setup();
    await mkdir(path.join(project.workspacePath, "media"));
    await mkdir(path.join(project.workspacePath, ".ohmygame", "asset-previews"), { recursive: true });
    await writeFile(path.join(project.workspacePath, "media", "hero.png"), "local bytes");
    await writeFile(path.join(project.workspacePath, ".ohmygame", "asset-previews", "hero.jpg"), "preview");
    await record(project.workspacePath, "media/hero.png", { origin: "generated", purpose: "asset", prompt: "hero", preview: ".ohmygame/asset-previews/hero.jpg" });
    expect((await app.inject({ method: "GET", url: base })).json<WorkspaceFile[]>()).toContainEqual(expect.objectContaining({ path: "media/hero.png", origin: "generated", purpose: "asset" }));
    expect((await app.inject({ method: "PATCH", url: `${base}?path=media`, payload: { name: "art" } })).statusCode).toBe(200);
    expect(await recorded(project.workspacePath)).toEqual([expect.objectContaining({ name: "hero.png", path: "art/hero.png", origin: "generated", prompt: "hero" })]);
    expect((await app.inject({ method: "DELETE", url: `${base}?path=art` })).statusCode).toBe(204);
    expect(await recorded(project.workspacePath)).toEqual([]);
    await expect(readFile(path.join(project.workspacePath, ".ohmygame", "asset-previews", "hero.jpg"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("follows a canvas asset's file when it is renamed, and takes it off the canvas when it is deleted", async () => {
    const { app, project, base } = await setup();
    await writeFile(path.join(project.workspacePath, "ref.png"), "image");
    await record(project.workspacePath, "ref.png", { origin: "uploaded", purpose: "reference" });
    expect((await app.inject({ method: "GET", url: base })).json<WorkspaceFile[]>().find((file) => file.path === "ref.png")).toMatchObject({ origin: "uploaded", purpose: "reference" });
    const canvas = `/projects/${project.id}/canvas`;
    const workspace = (await app.inject({ method: "GET", url: `${canvas}/workspace` })).json();
    const added = await app.inject({ method: "POST", url: `${canvas}/assets/media`, payload: { projectId: project.id, path: "ref.png" } });
    expect(added.statusCode, added.body).toBe(201);
    const asset = added.json<{ id: string }>();
    const boardUrl = `${canvas}/boards/${workspace.boards[0].id}`;
    const board = (await app.inject({ method: "GET", url: boardUrl })).json<CanvasBoardDetail>();
    board.board.nodes.push({ id: "portrait", type: "asset", position: { x: 0, y: 0 }, data: { assetId: asset.id, mediaType: "image" } });
    board.board.editorLayout.nodes.portrait = { x: 0, y: 0 };
    expect((await app.inject({ method: "PUT", url: boardUrl, payload: board })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `${base}?path=ref.png`, payload: { name: "portrait.png" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `${canvas}/workspace` })).json().assets[0].path).toBe("portrait.png");
    expect((await app.inject({ method: "DELETE", url: `${base}?path=portrait.png` })).statusCode).toBe(204);
    const after = await app.inject({ method: "GET", url: `${canvas}/workspace` });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json().assets).toEqual([]);
    expect((await app.inject({ method: "GET", url: boardUrl })).json<CanvasBoardDetail>().board.nodes).toEqual([]);
  });

  it("rejects traversal, root operations, symlinks and protected project metadata", async () => {
    const { app, project, base } = await setup();
    await writeFile(path.join(project.workspacePath, "main.ts"), "safe");
    const outside = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-outside-"));
    try {
      await writeFile(path.join(outside, "secret.txt"), "outside");
      await symlink(outside, path.join(project.workspacePath, "linked"));
      for (const entry of ["../project.json", ".", "linked/secret.txt", ".ohmygame/assets.json"]) {
        expect((await app.inject({ method: "DELETE", url: `${base}?path=${encodeURIComponent(entry)}` })).statusCode).toBe(400);
        expect((await app.inject({ method: "PATCH", url: `${base}?path=${encodeURIComponent(entry)}`, payload: { name: "new.ts" } })).statusCode).toBe(400);
      }
      expect((await app.inject({ method: "POST", url: base, payload: { parent: ".ohmygame", name: "new.txt", kind: "file" } })).statusCode).toBe(400);
      // The plugins the project carries show in the file browser, and change there like any other file.
      await mkdir(path.join(project.workspacePath, ".ohmygame", "plugins", "acme", "tiles"), { recursive: true });
      expect((await app.inject({ method: "POST", url: base, payload: { parent: ".ohmygame/plugins/acme/tiles", name: "notes.md", kind: "file" } })).statusCode).toBe(201);
      // A plugin may have a canvas folder, which only the project's own Canvas folder is kept for.
      expect((await app.inject({ method: "POST", url: base, payload: { parent: ".ohmygame/plugins/acme/tiles", name: "canvas", kind: "folder" } })).statusCode).toBe(201);
      expect((await app.inject({ method: "DELETE", url: `${base}?path=${encodeURIComponent(".ohmygame/plugins/acme/tiles/notes.md")}` })).statusCode).toBe(204);
      expect((await app.inject({ method: "PATCH", url: `${base}?path=${encodeURIComponent(".ohmygame/plugins")}`, payload: { name: "extensions" } })).statusCode).toBe(400);
      // Panels from before them no longer do.
      await mkdir(path.join(project.workspacePath, ".ohmygame", "panels", "board"), { recursive: true });
      expect((await app.inject({ method: "POST", url: base, payload: { parent: ".ohmygame/panels/board", name: "index.html", kind: "file" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: base, payload: { parent: "linked", name: "new.txt", kind: "file" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: base, payload: { name: "../escape", kind: "file" } })).statusCode).toBe(400);
      expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("outside");
      expect((await app.inject({ method: "DELETE", url: "/projects/missing/files?path=main.ts" })).statusCode).toBe(404);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it("keeps Canvas document links attached to folder renames and removes deleted images", async () => {
    const { app, project, base } = await setup();
    await mkdir(path.join(project.workspacePath, "art"));
    await writeFile(path.join(project.workspacePath, "art", "local hero.png"), "local");
    const canvas = `/projects/${project.id}/canvas`;
    const document = (await app.inject({ method: "POST", url: `${canvas}/documents`, payload: { title: "Art" } })).json();
    await writeFile(path.join(project.workspacePath, "canvas", "assets.json"), JSON.stringify({ version: 1, assets: { hero: { name: "local hero.png", path: "art/local hero.png" } } }));
    expect((await app.inject({ method: "POST", url: `${canvas}/documents/${document.document.id}/images`, payload: { assetId: "hero" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `${base}?path=art`, payload: { name: "images" } })).statusCode).toBe(200);
    const markdownPath = path.join(project.workspacePath, "canvas", "documents", `${document.document.id}.md`);
    expect(await readFile(markdownPath, "utf8")).toContain("../../images/local%20hero.png");
    expect((await app.inject({ method: "DELETE", url: `${base}?path=images` })).statusCode).toBe(204);
    expect(await readFile(markdownPath, "utf8")).not.toContain("![local hero.png]");
    expect((await app.inject({ method: "GET", url: `${canvas}/workspace` })).json().assets).toEqual([]);
  });

  it("removes a folder's Canvas assets together and preserves unrelated boards and custom labels", async () => {
    const { app, project, base } = await setup();
    await mkdir(path.join(project.workspacePath, "art"));
    for (const name of ["hero", "background"]) await writeFile(path.join(project.workspacePath, "art", `${name}.png`), name);
    const canvas = `/projects/${project.id}/canvas`;
    const workspace = (await app.inject({ method: "GET", url: `${canvas}/workspace` })).json();
    await writeFile(path.join(project.workspacePath, "canvas", "assets.json"), JSON.stringify({ version: 1, assets: {
      hero: { name: "Main character", path: "art/hero.png" },
      background: { name: "background.png", path: "art/background.png" },
    } }));
    const boardUrl = `${canvas}/boards/${workspace.boards[0].id}`;
    const detail = (await app.inject({ method: "GET", url: boardUrl })).json<CanvasBoardDetail>();
    detail.board.nodes = ["hero", "background"].map((assetId) => ({ id: assetId, type: "asset", position: { x: 0, y: 0 }, data: { assetId, mediaType: "image" } }));
    detail.board.editorLayout.nodes = Object.fromEntries(detail.board.nodes.map((node) => [node.id, node.position]));
    expect((await app.inject({ method: "PUT", url: boardUrl, payload: detail })).statusCode).toBe(200);
    const boards = (await app.inject({ method: "POST", url: `${canvas}/boards`, payload: { name: "Unrelated" } })).json();
    const unrelatedPath = path.join(project.workspacePath, "canvas", "boards", `${boards.boards[1].id}.json`);
    const before = await stat(unrelatedPath, { bigint: true });
    expect((await app.inject({ method: "PATCH", url: `${base}?path=art/hero.png`, payload: { name: "player.png" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `${canvas}/workspace` })).json().assets).toContainEqual(expect.objectContaining({ id: "hero", name: "Main character", path: "art/player.png" }));
    expect((await app.inject({ method: "DELETE", url: `${base}?path=art` })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: boardUrl })).json<CanvasBoardDetail>().board.nodes).toEqual([]);
    expect((await app.inject({ method: "GET", url: `${canvas}/workspace` })).json().assets).toEqual([]);
    expect((await stat(unrelatedPath, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
  });
});
