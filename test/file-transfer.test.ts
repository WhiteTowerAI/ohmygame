import { afterEach, describe, expect, it, vi } from "vitest";
import type { KeyboardEvent } from "react";
import { clipboardFiles, pasteNativeFiles, transferredFiles } from "../src/renderer/file-transfer.js";
import { canvasImportKind, droppedFolders, importCanvasFiles, isIgnoredImportPath, type CanvasImportTarget } from "../src/renderer/canvas-file-import.js";
import { appendAttachments, attachmentFiles, uploadAttachments } from "../src/renderer/composer-attachments.js";
import * as api from "../src/renderer/api.js";
import { MAX_ATTACHMENT_BYTES } from "../src/shared/file-transfer.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("renderer file transfers", () => {
  it("accepts clipboard files and falls back to file items for pasted screenshots", () => {
    const file = new File(["image"], "screenshot.png", { type: "image/png" });
    expect(clipboardFiles({ files: [file], items: [] } as unknown as DataTransfer)).toEqual([file]);
    expect(clipboardFiles({ files: [], items: [{ kind: "file", getAsFile: () => file }, { kind: "string" }] } as unknown as DataTransfer)).toEqual([file]);
  });

  it("captures a dropped folder and reads every directory batch", async () => {
    const file = new File(["rules"], "rules.md");
    const entry = { isFile: true, name: file.name, file: (callback: (file: File) => void) => callback(file) };
    let batch = 0;
    const folder = { isDirectory: true, name: "game", createReader: () => ({ readEntries: (callback: (entries: unknown[]) => void) => callback(++batch === 1 ? [entry] : []) }) };
    const transfer = { files: [], items: [{ kind: "file", webkitGetAsEntry: () => folder, getAsFile: () => null }] } as unknown as DataTransfer;
    expect(await transferredFiles(transfer)).toEqual([{ file, relativePath: "game/rules.md" }]);
    expect(batch).toBe(2);
  });

  it("sorts canvas imports into documents, tables, Library media and project files, and leaves system files behind", () => {
    expect(canvasImportKind("Notes.MD")).toEqual({ kind: "document" });
    expect(canvasImportKind("items.csv")).toEqual({ kind: "table", delimiter: "," });
    expect(canvasImportKind("items.tsv")).toEqual({ kind: "table", delimiter: "\t" });
    expect(canvasImportKind("hero.glb")).toEqual({ kind: "media", mediaType: "model/gltf-binary" });
    expect(canvasImportKind("theme.ogg")).toEqual({ kind: "media", mediaType: "audio/ogg" });
    expect(canvasImportKind("walk.GIF")).toEqual({ kind: "media", mediaType: "image/gif" });
    expect(canvasImportKind("scene.psd")).toEqual({ kind: "file" });
    expect(canvasImportKind(".png")).toEqual({ kind: "file" });
    for (const path of [".DS_Store", "pack/Thumbs.db", "pack/._hero.png", "__MACOSX/pack/hero.png", "pack/.cache/hero.png"]) expect(isIgnoredImportPath(path), path).toBe(true);
    for (const path of [".env", ".pack/hero.png", "pack/hero.png"]) expect(isIgnoredImportPath(path), path).toBe(false);
    const loose = new File(["x"], "loose.txt"), hero = new File(["hero"], "hero.gltf"), texture = new File(["png"], "skin.png");
    expect(droppedFolders([{ file: loose }, { file: hero, relativePath: "pack/hero.gltf" }, { file: texture, relativePath: "pack/textures/skin.png" }, { file: loose, relativePath: "loose.txt" }])).toEqual({
      folders: [{ name: "pack", bytes: 7, files: [{ file: hero, directory: "" }, { file: texture, directory: "textures" }] }],
      files: [{ file: loose }, { file: loose, relativePath: "loose.txt" }],
    });
  });

  it("imports each file into the project as its own node, in open space, naming the ones that fail", async () => {
    const folder = vi.spyOn(api, "createCanvasImportFolder").mockResolvedValue({ path: "imports/pack" });
    const copy = vi.spyOn(api, "importCanvasFile").mockImplementation(async (_project, file, directory) => {
      if (file.name === "broken.psd") throw new Error("disk full");
      return { path: `${directory ?? "imports"}/${file.name}` };
    });
    vi.spyOn(api, "addCanvasMedia").mockResolvedValue({ id: "hero-png", mediaType: "image" } as Awaited<ReturnType<typeof api.addCanvasMedia>>);
    const update = vi.fn(), added = vi.fn(), askFolders = vi.fn(async () => "folder" as const);
    const target: CanvasImportTarget = {
      projectId: "p1", askFolders, onAssetsAdded: added,
      documents: { add: async () => "doc-1", update },
      tables: { add: async () => "table-1", storage: { sessions: new Map([["table-1", {}]]), update } as unknown as CanvasImportTarget["tables"]["storage"] },
      // A node already sits where the first import would go.
      nodes: () => [{ type: "image", position: { x: 0, y: 0 }, measured: { width: 400, height: 400 } }],
    };
    const { nodes, failures } = await importCanvasFiles([
      { file: new File(["x"], "skin.png"), relativePath: "pack/skin.png" },
      { file: new File(["# Lore"], "Lore.md") },
      { file: new File(["Name,HP\nKnight,10"], "stats.csv") },
      { file: new File(["png"], "hero.png") },
      { file: new File(["psd"], "broken.psd") },
    ], { x: 0, y: 0 }, target);
    expect(askFolders).toHaveBeenCalledWith([expect.objectContaining({ name: "pack" })]);
    expect(folder).toHaveBeenCalledWith("p1", "pack");
    expect(copy).toHaveBeenCalledWith("p1", expect.objectContaining({ name: "skin.png" }), "imports/pack");
    expect(nodes.map(({ type, data }) => [type, data])).toEqual([
      ["file", { path: "imports/pack", directory: true }],
      ["document", { documentId: "doc-1" }],
      ["table", { tableId: "table-1" }],
      ["asset", { assetId: "hero-png", mediaType: "image" }],
    ]);
    expect(update).toHaveBeenCalledWith("doc-1", { title: "Lore", markdown: "# Lore" });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ id: "table-1", title: "stats" }), false);
    expect(added).toHaveBeenCalledWith([expect.objectContaining({ id: "hero-png" })]);
    expect(nodes[0]!.position.y).toBeGreaterThan(400);
    expect(failures).toEqual(["broken.psd: disk full"]);
    // Choosing nothing for a dropped folder imports nothing.
    askFolders.mockResolvedValueOnce(undefined as never);
    expect(await importCanvasFiles([{ file: new File(["x"], "skin.png"), relativePath: "pack/skin.png" }], { x: 0, y: 0 }, target)).toEqual({ nodes: [], failures: [] });
  });

  it("preserves nested attachment paths and numbers repeated names", () => {
    const file = new File(["rules"], "rules.md");
    const first = appendAttachments([], attachmentFiles([{ file, relativePath: "game/rules.md" }]));
    expect(first[0]!.relativePath).toBe("game/rules.md");
    expect(appendAttachments(first, attachmentFiles([{ file, relativePath: "game/rules.md" }])).map((attachment) => attachment.relativePath)).toEqual(["game/rules.md", "game/rules (2).md"]);
    expect(appendAttachments(first, attachmentFiles([{ file, relativePath: "other/rules.md" }])).map((attachment) => attachment.relativePath)).toEqual(["game/rules.md", "other/rules.md"]);
  });

  it("keeps every pasted screenshot even though they share a name", () => {
    const screenshot = () => new File(["image"], "image.png", { type: "image/png" });
    const pasted = appendAttachments([], attachmentFiles([screenshot(), screenshot()]));
    const next = appendAttachments(pasted, attachmentFiles([screenshot(), new File(["x"], "IMAGE.png"), new File(["x"], "README")]));
    expect(next.map((attachment) => attachment.relativePath)).toEqual(["image.png", "image (2).png", "image (3).png", "IMAGE (4).png", "README"]);
    expect(appendAttachments(next, attachmentFiles([new File(["x"], "README")])).at(-1)!.relativePath).toBe("README (2)");
  });

  it("rejects large attachment batches before upload", () => {
    const attachment = (size: number, relativePath: string) => ({ id: relativePath, relativePath, file: { size } as File });
    expect(() => appendAttachments([], [attachment(MAX_ATTACHMENT_BYTES + 1, "huge")])).toThrow("500 MB");
    expect(() => appendAttachments([], Array.from({ length: 1_001 }, (_, i) => attachment(1, String(i))))).toThrow("1,000 files");
    expect(() => appendAttachments([], [attachment(MAX_ATTACHMENT_BYTES, "1"), attachment(MAX_ATTACHMENT_BYTES, "2"), attachment(MAX_ATTACHMENT_BYTES, "3")])).toThrow("1 GB");
  });

  it("routes native copied files to attachments and preserves image types", async () => {
    const target = { isConnected: true };
    const paste = vi.fn();
    vi.stubGlobal("document", { activeElement: target });
    vi.stubGlobal("window", { ohMyGameDesktop: { clipboard: { files: async () => [{ name: "hero.png", relativePath: "art/hero.png", bytes: new Uint8Array([1, 2]), lastModified: 123 }], paste } } });
    const onFiles = vi.fn(), preventDefault = vi.fn();
    pasteNativeFiles({ target, metaKey: true, key: "v", nativeEvent: {}, preventDefault } as unknown as KeyboardEvent<HTMLElement>, onFiles);
    await vi.waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    const [{ file, relativePath }] = onFiles.mock.calls[0]![0];
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(relativePath).toBe("art/hero.png");
    expect(file.type).toBe("image/png");
    expect(file.lastModified).toBe(123);
    expect(paste).not.toHaveBeenCalled();
  });

  it("returns ordinary text paste to Electron and ignores composition shortcuts", async () => {
    const target = { isConnected: true }, files = vi.fn(async () => []), paste = vi.fn();
    vi.stubGlobal("document", { activeElement: target });
    vi.stubGlobal("window", { ohMyGameDesktop: { clipboard: { files, paste } } });
    const event = { target, ctrlKey: true, key: "v", nativeEvent: { isComposing: true }, preventDefault: vi.fn() };
    pasteNativeFiles(event as unknown as KeyboardEvent<HTMLElement>, vi.fn());
    expect(files).not.toHaveBeenCalled();
    event.nativeEvent.isComposing = false;
    pasteNativeFiles(event as unknown as KeyboardEvent<HTMLElement>, vi.fn());
    await vi.waitFor(() => expect(paste).toHaveBeenCalledOnce());
  });

  it("does not paste native files into a field that lost focus while reading", async () => {
    const target = { isConnected: true };
    const documentState = { activeElement: target };
    let finish!: (files: unknown[]) => void;
    vi.stubGlobal("document", documentState);
    vi.stubGlobal("window", { ohMyGameDesktop: { clipboard: { files: () => new Promise(resolve => { finish = resolve; }), paste: vi.fn() } } });
    const onFiles = vi.fn();
    pasteNativeFiles({ target, metaKey: true, key: "v", nativeEvent: {}, preventDefault: vi.fn() } as unknown as KeyboardEvent<HTMLElement>, onFiles);
    documentState.activeElement = { isConnected: true };
    finish([{ name: "rules.md", relativePath: "rules.md", bytes: new Uint8Array([1]) }]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onFiles).not.toHaveBeenCalled();
  });

  it("waits for in-flight uploads to settle before allowing an upload retry", async () => {
    let finish!: () => void;
    const deferred = new Promise<never>((_resolve, reject) => { finish = () => reject(new Error("still uploading")); });
    const upload = vi.spyOn(api, "uploadProjectAttachment").mockImplementationOnce(async () => { throw new Error("first failed"); }).mockImplementation(() => deferred);
    const attachments = attachmentFiles([new File(["a"], "a.txt"), new File(["b"], "b.txt")]);
    let settled = false;
    const result = uploadAttachments("project", "batch", attachments).catch((cause) => { settled = true; return cause; });
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    finish();
    expect(await result).toEqual(new Error("first failed"));
  });
});
