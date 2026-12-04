import { access, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getWorkspaceMedia, listWorkspaceFiles, readWorkspaceFile } from "../src/daemon/workspace.js";
import { readProjectAssets, registerProjectAsset, removeProjectAssets, renameProjectAssets } from "../src/daemon/project-assets.js";

describe("workspace inspection", () => {
  it("lists immediate children without descending into nonempty or excluded folders", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await mkdir(path.join(workspace, "src", "deep"), { recursive: true });
    await mkdir(path.join(workspace, "src", "empty"));
    await mkdir(path.join(workspace, "node_modules"));
    await writeFile(path.join(workspace, "root.ts"), "root");
    await writeFile(path.join(workspace, "src", "deep", "hidden.ts"), "deep");
    await writeFile(path.join(workspace, "src", "hero.png"), "image");
    await expect(listWorkspaceFiles(workspace, "")).resolves.toEqual([
      { path: "root.ts", size: 4 }, { path: "src", size: 0, directory: true },
    ]);
    await expect(listWorkspaceFiles(workspace, "src")).resolves.toEqual([
      { path: "src/deep", size: 0, directory: true },
      { path: "src/empty", size: 0, directory: true },
      { path: "src/hero.png", size: 5, mediaType: "image" },
    ]);
    for (const directory of ["..", "src/../../outside", "/tmp", "C:/Windows", "C:Windows", "node_modules", ".ohmygame", "src//deep"]) {
      await expect(listWorkspaceFiles(workspace, directory)).rejects.toThrow();
    }
    await expect(listWorkspaceFiles(workspace, "root.ts")).rejects.toThrow("not a directory");
    await expect(listWorkspaceFiles(workspace, "missing")).rejects.toMatchObject({ code: "ENOENT" });
    expect((await listWorkspaceFiles(workspace)).some((file) => file.path === "src/deep/hidden.ts")).toBe(true);
  });

  it("shows the plugins the project carries, its media, the images sent in conversations and nothing else of OhMyGame's folder", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await mkdir(path.join(workspace, ".ohmygame", "local"), { recursive: true });
    await writeFile(path.join(workspace, ".ohmygame", "settings.json"), "{}");
    await writeFile(path.join(workspace, ".ohmygame", "cover.webp"), "cover");
    // Panels from before plugins a project carries stay on disk, out of sight.
    await mkdir(path.join(workspace, ".ohmygame", "panels", "board"), { recursive: true });
    await writeFile(path.join(workspace, ".ohmygame", "panels", "board", "panel.json"), "{}");
    await expect(listWorkspaceFiles(workspace, "")).resolves.toEqual([]);
    const tiles = path.join(workspace, ".ohmygame", "plugins", "acme", "tiles");
    await mkdir(path.join(tiles, ".ohmygame-plugin"), { recursive: true });
    await mkdir(path.join(tiles, "node_modules"));
    await writeFile(path.join(tiles, ".ohmygame-plugin", "plugin.json"), "{}");
    await expect(listWorkspaceFiles(workspace, "")).resolves.toEqual([{ path: ".ohmygame", size: 0, directory: true }]);
    await expect(listWorkspaceFiles(workspace, ".ohmygame")).resolves.toEqual([{ path: ".ohmygame/plugins", size: 0, directory: true }]);
    await expect(listWorkspaceFiles(workspace, ".ohmygame/plugins/acme/tiles")).resolves.toEqual([{ path: ".ohmygame/plugins/acme/tiles/.ohmygame-plugin", size: 0, directory: true }]);
    for (const directory of [".ohmygame/local/attachments", ".ohmygame/plugins/acme/tiles/node_modules", ".ohmygame/panels"]) {
      await expect(listWorkspaceFiles(workspace, directory)).rejects.toThrow("excluded");
    }
    await expect(listWorkspaceFiles(workspace)).resolves.toEqual([{ path: ".ohmygame/plugins/acme/tiles/.ohmygame-plugin/plugin.json", size: 2 }]);
    await mkdir(path.join(workspace, ".ohmygame", "local", "references"));
    await writeFile(path.join(workspace, ".ohmygame", "local", "references", "image.png"), "image");
    await writeFile(path.join(workspace, ".ohmygame", "local", "cover-auto.webp"), "cover");
    await expect(listWorkspaceFiles(workspace, ".ohmygame/local")).resolves.toEqual([{ path: ".ohmygame/local/references", size: 0, directory: true }]);
    await mkdir(path.join(workspace, ".ohmygame", "media", "generated"), { recursive: true });
    await writeFile(path.join(workspace, ".ohmygame", "media", "generated", "hero.png"), "image");
    await expect(listWorkspaceFiles(workspace, ".ohmygame")).resolves.toEqual([
      { path: ".ohmygame/local", size: 0, directory: true },
      { path: ".ohmygame/media", size: 0, directory: true },
      { path: ".ohmygame/plugins", size: 0, directory: true },
    ]);
    await expect(listWorkspaceFiles(workspace)).resolves.toEqual([
      expect.objectContaining({ path: ".ohmygame/local/references/image.png", mediaType: "image" }),
      expect.objectContaining({ path: ".ohmygame/media/generated/hero.png", mediaType: "image" }),
      { path: ".ohmygame/plugins/acme/tiles/.ohmygame-plugin/plugin.json", size: 2 },
    ]);
  });

  it("lists source files and ignores generated directories", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await mkdir(path.join(workspace, "src"));
    await mkdir(path.join(workspace, "node_modules"));
    await mkdir(path.join(workspace, "dist"));
    await writeFile(path.join(workspace, "src", "main.ts"), "export const game = true;\n");
    await writeFile(path.join(workspace, "src", "cover.PNG"), "image");
    await writeFile(path.join(workspace, "src", "logo.svg"), "<svg/>");
    await writeFile(path.join(workspace, "src", "model.glb"), "model");
    await writeFile(path.join(workspace, "node_modules", "dependency.js"), "ignored");
    await writeFile(path.join(workspace, "dist", "bundle.js"), "ignored");

    await expect(listWorkspaceFiles(workspace)).resolves.toEqual([
      { path: "src/cover.PNG", size: 5, mediaType: "image", modifiedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
      { path: "src/logo.svg", size: 6, mediaType: "image", modifiedAt: expect.any(String) },
      { path: "src/main.ts", size: 26 },
      { path: "src/model.glb", size: 5, mediaType: "model", modifiedAt: expect.any(String) },
    ]);
  });

  it("does not list or enter directory links in shallow listings", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    const outside = await mkdtemp(path.join(tmpdir(), "ohmygame-outside-"));
    await mkdir(path.join(outside, "nested"));
    await writeFile(path.join(outside, "nested", "secret.ts"), "secret");
    await symlink(outside, path.join(workspace, "linked"), process.platform === "win32" ? "junction" : "dir");
    await expect(listWorkspaceFiles(workspace, "")).resolves.toEqual([]);
    await expect(listWorkspaceFiles(workspace, "linked")).rejects.toThrow("Symbolic links cannot be opened");
    await expect(listWorkspaceFiles(workspace, "linked/nested")).rejects.toThrow("Symbolic links cannot be opened");
  });

  it("adds stored local Asset metadata", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await mkdir(path.join(workspace, "assets", "generated"), { recursive: true });
    await mkdir(path.join(workspace, ".ohmygame"));
    await writeFile(path.join(workspace, "assets", "generated", "image.webp"), "image");
    await writeFile(path.join(workspace, ".ohmygame", "assets.json"), JSON.stringify({
      version: 1,
      prompts: { "assets/generated/image.webp": "A forest shrine" },
      previews: { "assets/generated/image.webp": ".ohmygame/asset-previews/image.jpg" },
      libraryAssets: {},
    }));

    await expect(listWorkspaceFiles(workspace)).resolves.toEqual([
      {
        path: "assets/generated/image.webp", size: 5, mediaType: "image", prompt: "A forest shrine", previewPath: ".ohmygame/asset-previews/image.jpg", modifiedAt: expect.any(String),
      },
    ]);
  });

  it("leaves asset records it can't read unchanged instead of replacing them", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await mkdir(path.join(workspace, "assets"));
    await mkdir(path.join(workspace, ".ohmygame"));
    await writeFile(path.join(workspace, "assets", "image.webp"), "image");
    const file = path.join(workspace, ".ohmygame", "assets.json");
    for (const unreadable of [
      JSON.stringify({ version: 3, assets: {} }),
      JSON.stringify({ version: 2, assets: { image: { path: "assets/image.webp" } } }),
      "{ \"version\": 2, <<<<<<< HEAD",
    ]) {
      await writeFile(file, unreadable);
      // Each change still goes through, recording nothing, so nothing around it is left half done.
      await expect(registerProjectAsset(workspace, { name: "other.webp", path: "assets/other.webp", prompt: "A lake" }, true)).resolves.toBeUndefined();
      await renameProjectAssets(workspace, "assets/image.webp", "assets/moved.webp");
      await expect(removeProjectAssets(workspace, "assets/image.webp")).resolves.toEqual({ ids: [], previews: [] });
      await expect(readProjectAssets(workspace)).rejects.toThrow(".ohmygame/assets.json");
      expect(await readFile(file, "utf8")).toBe(unreadable);
      // Reading still works; it only knows nothing of the file's records.
      await expect(listWorkspaceFiles(workspace, "assets")).resolves.toEqual([{ path: "assets/image.webp", size: 5, mediaType: "image" }]);
    }
  });

  it("records a file once, keeping its id and name while newer details replace older ones", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    const first = await registerProjectAsset(workspace, { name: "Hero", path: "art/hero.png", prompt: "A knight", origin: "generated" });
    const again = await registerProjectAsset(workspace, { name: "hero.png", path: "art/hero.png", prompt: "A knight in red" });
    expect(again).toEqual({ id: first.id, asset: { name: "Hero", path: "art/hero.png", prompt: "A knight in red", origin: "generated" } });
    await renameProjectAssets(workspace, "art", "media");
    expect((await readProjectAssets(workspace)).assets[first.id]).toMatchObject({ name: "Hero", path: "media/hero.png" });
    // A long new name is cut to fit, and a record left at the destination by a file deleted outside the app goes.
    const stale = await registerProjectAsset(workspace, { name: "old.glb", path: "media/old.glb", model3d: { forwardAxis: "+X" } });
    await expect(renameProjectAssets(workspace, "media/hero.png", "media/old.glb")).resolves.toBe(true);
    await expect(renameProjectAssets(workspace, "media/unrecorded.png", "media/other.png")).resolves.toBe(false);
    const long = `${"a".repeat(240)}.png`;
    await registerProjectAsset(workspace, { name: "b.png", path: "media/b.png" });
    await renameProjectAssets(workspace, "media/b.png", `media/${long}`);
    const { assets } = await readProjectAssets(workspace);
    expect(assets[stale.id]).toBeUndefined();
    expect(Object.values(assets).map((asset) => [...asset.name].length)).toEqual([4, 200]);
    await renameProjectAssets(workspace, "media/old.glb", "media/hero.png");
    await removeProjectAssets(workspace, `media/${long}`);
    await expect(removeProjectAssets(workspace, "media")).resolves.toEqual({ ids: [first.id], previews: [] });
    expect((await readProjectAssets(workspace)).assets).toEqual({});
  });

  it("refuses an asset the registry can't hold, leaving the file readable", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    const assets = Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`a${index}`, { name: `${index}.png`, path: `media/${index}.png` }]));
    await mkdir(path.join(workspace, ".ohmygame"));
    await writeFile(path.join(workspace, ".ohmygame", "assets.json"), JSON.stringify({ version: 2, assets }));
    await expect(registerProjectAsset(workspace, { name: "one more.png", path: "media/one more.png" })).rejects.toMatchObject({ statusCode: 409 });
    expect(Object.keys((await readProjectAssets(workspace)).assets)).toHaveLength(10_000);
  });

  describe("moves version 1 asset records into one registry", () => {
    const setup = async (files: Record<string, unknown>) => {
      const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
      for (const [file, value] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
        await writeFile(path.join(workspace, file), typeof value === "string" ? value : JSON.stringify(value));
      }
      return workspace;
    };
    const exists = (file: string) => access(file).then(() => true, () => false);

    it("merges the canvas manifest and the records kept by path, keeping canvas ids", async () => {
      const workspace = await setup({
        ".ohmygame/assets.json": {
          version: 1,
          prompts: { "art/hero.png": "Old prompt", "art/rock.png": "A rock" },
          origins: { "art/hero.png": "generated", "art/rock.png": "uploaded" },
          purposes: { "art/rock.png": "reference" },
          previews: { "art/hero.png": ".ohmygame/asset-previews/hero.jpg" },
          axes: { "art/knight.glb": "+X" },
        },
        "canvas/assets.json": { version: 1, assets: { hero: { name: "Hero", path: "art/hero.png", prompt: "Canvas prompt", libraryAssetId: "old" } } },
        "canvas/schemas/assets.schema.json": "{}",
        "canvas/AGENTS.md": "# Canvas workspace\n\n- assets.json maps asset IDs to names.\n",
      });
      const { assets } = await readProjectAssets(workspace);
      expect(assets.hero).toEqual({ name: "Hero", path: "art/hero.png", prompt: "Canvas prompt", origin: "generated", preview: ".ohmygame/asset-previews/hero.jpg" });
      expect(Object.values(assets)).toEqual(expect.arrayContaining([
        { name: "rock.png", path: "art/rock.png", prompt: "A rock", origin: "uploaded", purpose: "reference" },
        { name: "knight.glb", path: "art/knight.glb", model3d: { forwardAxis: "+X" } },
      ]));
      expect(Object.keys(assets)).toHaveLength(3);
      expect(JSON.parse(await readFile(path.join(workspace, ".ohmygame/assets.json"), "utf8"))).toEqual({ version: 2, assets });
      expect(await exists(path.join(workspace, "canvas/assets.json"))).toBe(false);
      expect(await exists(path.join(workspace, "canvas/schemas/assets.schema.json"))).toBe(false);
      const guide = await readFile(path.join(workspace, "canvas/AGENTS.md"), "utf8");
      expect(guide).toMatch(/^# Canvas workspace\n\n- assets.json maps asset IDs to names.\n\n## Asset records\n/);
      expect(guide).toContain(".ohmygame/assets.json");
    });

    it("moves either file alone and writes nothing for a project with neither", async () => {
      const recordsOnly = await setup({ ".ohmygame/assets.json": { version: 1, prompts: { "a.png": "A" }, previews: {}, libraryAssets: {} } });
      expect(Object.values((await readProjectAssets(recordsOnly)).assets)).toEqual([{ name: "a.png", path: "a.png", prompt: "A" }]);
      const canvasOnly = await setup({ "canvas/assets.json": { version: 1, assets: { a: { name: "A", path: "a.png" } } } });
      expect((await readProjectAssets(canvasOnly)).assets).toEqual({ a: { name: "A", path: "a.png" } });
      expect(JSON.parse(await readFile(path.join(canvasOnly, ".ohmygame/assets.json"), "utf8")).version).toBe(2);
      const empty = await setup({});
      expect((await readProjectAssets(empty)).assets).toEqual({});
      expect(await exists(path.join(empty, ".ohmygame/assets.json"))).toBe(false);
    });

    it("leaves both files as they are when either can't be read", async () => {
      const records = JSON.stringify({ version: 1, prompts: { "a.png": "A" } });
      for (const files of [
        { ".ohmygame/assets.json": records, "canvas/assets.json": "{ <<<<<<< HEAD" },
        { ".ohmygame/assets.json": records, "canvas/assets.json": JSON.stringify({ version: 2, assets: {} }) },
        { ".ohmygame/assets.json": JSON.stringify({ version: 1, prompts: { "a.png": 7 } }), "canvas/assets.json": JSON.stringify({ version: 1, assets: {} }) },
        { ".ohmygame/assets.json": JSON.stringify({ version: 1, prompts: {}, previews: null }) },
        { "canvas/assets.json": JSON.stringify({ version: 1, assets: {}, notes: "kept by a newer version" }) },
        { "canvas/assets.json": JSON.stringify({ version: 1, assets: { a: null } }) },
      ]) {
        const workspace = await setup(files);
        await expect(readProjectAssets(workspace)).rejects.toThrow();
        for (const [file, text] of Object.entries(files)) expect(await readFile(path.join(workspace, file), "utf8")).toBe(text);
      }
    });

    it("doesn't follow a canvas folder that links to another project", async () => {
      const other = await setup({ "canvas/assets.json": { version: 1, assets: { a: { name: "A", path: "a.png" } } } });
      const workspace = await setup({});
      await symlink(path.join(other, "canvas"), path.join(workspace, "canvas"), process.platform === "win32" ? "junction" : "dir");
      await expect(readProjectAssets(workspace)).rejects.toThrow("symbolic links");
      expect(await exists(path.join(other, "canvas/assets.json"))).toBe(true);
    });
  });

  it("reads bounded text and reports binary files", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await writeFile(path.join(workspace, "large.txt"), "x".repeat(300 * 1024));
    await writeFile(path.join(workspace, "image.bin"), Buffer.from([0xff, 0xfe, 0x00]));

    const text = await readWorkspaceFile(workspace, "large.txt");
    expect(text).toMatchObject({ binary: false, truncated: true, size: 300 * 1024 });
    expect(text.content).toHaveLength(256 * 1024);
    await expect(readWorkspaceFile(workspace, "image.bin")).resolves.toMatchObject({ binary: true, size: 3 });
  });

  it("keeps bounded text readable when the limit splits a multi-byte character", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    // The 256 KB limit falls inside a character in these text files.
    await writeFile(path.join(workspace, "accent.md"), `x${"é".repeat(150_000)}`);
    await writeFile(path.join(workspace, "story.md"), "中".repeat(100_000));
    await writeFile(path.join(workspace, "emoji.md"), `xx${"😀".repeat(80_000)}`);
    await writeFile(path.join(workspace, "noise.bin"), Buffer.alloc(300 * 1024, 0xff));
    await writeFile(path.join(workspace, "cut.txt"), Buffer.from([0x78, 0xe4, 0xb8]));

    await expect(readWorkspaceFile(workspace, "accent.md")).resolves.toMatchObject({
      binary: false, truncated: true, content: `x${"é".repeat(Math.floor((256 * 1024 - 1) / 2))}`,
    });
    const text = await readWorkspaceFile(workspace, "story.md");
    expect(text).toMatchObject({ binary: false, truncated: true, size: 300_000 });
    expect(text.content).toBe("中".repeat(Math.floor((256 * 1024) / 3)));
    const emoji = await readWorkspaceFile(workspace, "emoji.md");
    expect(emoji).toMatchObject({ binary: false, truncated: true, size: 320_002 });
    expect(emoji.content).toBe(`xx${"😀".repeat(Math.floor((256 * 1024 - 2) / 4))}`);
    await expect(readWorkspaceFile(workspace, "noise.bin")).resolves.toEqual({ path: "noise.bin", binary: true, truncated: true, size: 300 * 1024 });
    await expect(readWorkspaceFile(workspace, "cut.txt")).resolves.toEqual({ path: "cut.txt", binary: true, size: 3 });
  });

  it.each([
    ["invalid lead", [0xff]],
    ["overlong two-byte lead", [0xc0]],
    ["overlong three-byte prefix", [0xe0, 0x80]],
    ["surrogate prefix", [0xed, 0xa0]],
    ["out-of-range four-byte prefix", [0xf4, 0x90]],
    ["invalid four-byte lead", [0xf5]],
  ] as const)("keeps a truncated file binary with %s at the limit", async (_name, tail) => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    const bytes = Buffer.concat([Buffer.alloc(256 * 1024 - tail.length, 0x61), Buffer.from(tail), Buffer.from("after")]);
    await writeFile(path.join(workspace, "invalid.bin"), bytes);

    const result = await readWorkspaceFile(workspace, "invalid.bin");
    expect(result.binary).toBe(true);
    expect(result).toMatchObject({ path: "invalid.bin", truncated: true, size: bytes.length });
    expect(Object.hasOwn(result, "content")).toBe(false);
  });

  it("preserves a UTF-8 BOM in complete and truncated text", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await writeFile(path.join(workspace, "small.txt"), "\uFEFFhello");
    await writeFile(path.join(workspace, "large.txt"), `\uFEFF${"x".repeat(300 * 1024)}`);

    await expect(readWorkspaceFile(workspace, "small.txt")).resolves.toMatchObject({ binary: false, content: "\uFEFFhello" });
    await expect(readWorkspaceFile(workspace, "large.txt")).resolves.toMatchObject({
      binary: false, truncated: true, content: `\uFEFF${"x".repeat(256 * 1024 - 3)}`,
    });
  });

  it("rejects traversal and symbolic links", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    const outside = path.join(await mkdtemp(path.join(tmpdir(), "ohmygame-outside-")), "secret.txt");
    await writeFile(outside, "secret");
    await symlink(outside, path.join(workspace, "link.txt"));

    await expect(readWorkspaceFile(workspace, "../secret.txt")).rejects.toThrow("Invalid workspace path");
    await expect(readWorkspaceFile(workspace, path.resolve(outside))).rejects.toThrow("Invalid workspace path");
    await expect(readWorkspaceFile(workspace, "C:\\secret.txt")).rejects.toThrow("Invalid workspace path");
    await expect(readWorkspaceFile(workspace, "C:secret.txt")).rejects.toThrow("Invalid workspace path");
    await expect(readWorkspaceFile(workspace, "link.txt")).rejects.toThrow("Symbolic links cannot be opened");
  });

  it("resolves supported media and rejects other raw files", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-workspace-"));
    await writeFile(path.join(workspace, "sound.mp3"), "audio");
    await writeFile(path.join(workspace, "logo.svg"), "<svg/>");
    await writeFile(path.join(workspace, "model.glb"), "model");
    await writeFile(path.join(workspace, "notes.txt"), "text");

    await expect(getWorkspaceMedia(workspace, "sound.mp3")).resolves.toMatchObject({
      absolutePath: expect.stringMatching(/sound\.mp3$/),
      contentType: "audio/mpeg",
      size: 5,
    });
    await expect(getWorkspaceMedia(workspace, "notes.txt")).rejects.toThrow("not a supported media asset");
    await expect(getWorkspaceMedia(workspace, "logo.svg")).resolves.toMatchObject({ contentType: "image/svg+xml", mediaType: "image" });
    await expect(getWorkspaceMedia(workspace, "model.glb")).resolves.toMatchObject({ contentType: "model/gltf-binary" });
  });
});
