// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceFile } from "../src/shared/contracts.js";

const api = vi.hoisted(() => ({ listProjects: vi.fn(), listWorkspaceFiles: vi.fn(), getWorkspaceAsset: vi.fn() }));
vi.mock("../src/renderer/api.js", () => api);
const { MediaPicker } = await import("../src/renderer/media-picker.js");

const projects = [
  { id: "forest", name: "Forest", type: "web-game", updatedAt: "2026-10-02T00:00:00Z" },
  { id: "desert", name: "Desert", type: "web-game", updatedAt: "2026-10-01T00:00:00Z" },
];
const files: Record<string, WorkspaceFile[]> = {
  forest: [
    { path: "old.png", size: 1, mediaType: "image", modifiedAt: "2026-10-01T00:00:00Z" },
    { path: "hero.png", size: 1, mediaType: "image", modifiedAt: "2026-10-03T00:00:00Z" },
    { path: ".ohmygame/media/references/sketch.png", size: 1, mediaType: "image", purpose: "reference" },
    { path: "theme.mp3", size: 1, mediaType: "audio" },
    { path: "index.html", size: 1 },
  ],
  desert: [{ path: "villain.png", size: 1, mediaType: "image" }],
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", undefined);
  api.listProjects.mockResolvedValue(projects);
  api.listWorkspaceFiles.mockImplementation(async (projectId: string) => files[projectId] ?? []);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const items = () => [...document.querySelectorAll<HTMLButtonElement>(".canvas-video-picker-list > button")].map((button) => button.title);

it("opens on the project's media, newest first, without the references sent in conversations", async () => {
  await act(async () => root.render(<MediaPicker title="From assets" projectId="forest" onClose={vi.fn()} onSelect={vi.fn()} />));
  expect(items()).toEqual(["hero.png", "old.png", "theme.mp3"]);
  await act(async () => root.render(<MediaPicker title="From assets" projectId="forest" includeReferences accept={(file) => file.mediaType === "image"} onClose={vi.fn()} onSelect={vi.fn()} />));
  expect(items()).toEqual(["hero.png", "old.png", "sketch.png"]);
});

it("picks from another project", async () => {
  const onSelect = vi.fn();
  await act(async () => root.render(<MediaPicker title="From assets" projectId="forest" onClose={vi.fn()} onSelect={onSelect} />));
  const select = document.querySelector<HTMLButtonElement>("[role=combobox]")!;
  expect(select.textContent).toContain("Forest (this project)");
  await act(async () => select.click());
  const desert = [...document.querySelectorAll<HTMLElement>("[role=option]")].find((option) => option.textContent === "Desert")!;
  await act(async () => desert.click());
  expect(api.listWorkspaceFiles).toHaveBeenLastCalledWith("desert");
  expect(items()).toEqual(["villain.png"]);
  await act(async () => document.querySelector<HTMLButtonElement>(".canvas-video-picker-list > button")!.click());
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ projectId: "desert", path: "villain.png", contentType: "image/png" }));
});

it("says when there is nothing to pick", async () => {
  api.listProjects.mockResolvedValue([projects[0]]);
  await act(async () => root.render(<MediaPicker title="From assets" projectId="forest" accept={() => false} onClose={vi.fn()} onSelect={vi.fn()} />));
  expect(document.querySelector("[role=combobox]")).toBeNull();
  expect(document.querySelector(".canvas-video-picker-list > p")?.textContent).toBe("No assets yet");
});

it("bounds recent gallery bytes and entries, reuses recent keys, and skips large originals", async () => {
  const { AssetThumbnailCache } = await import("../src/renderer/asset-thumbnail-cache.js");
  const cache = new AssetThumbnailCache();
  const signal = new AbortController().signal;
  const bytes = new Blob([new Uint8Array(256 * 1024)]);
  const load = vi.fn(async () => bytes);
  for (let i = 0; i < 16; i++) await cache.read(String(i), signal, load);
  await cache.read("0", signal, load);
  await cache.read("16", signal, load);
  await cache.read("0", signal, load);
  expect(load).toHaveBeenCalledTimes(17);
  await cache.read("1", signal, load);
  expect(load).toHaveBeenCalledTimes(18);
  const big = vi.fn(async () => new Blob([new Uint8Array(256 * 1024 + 1)]));
  await cache.read("animated", signal, big);
  await cache.read("animated", signal, big);
  expect(big).toHaveBeenCalledTimes(2);

  const tiny = vi.fn(async () => new Blob(["pixel"]));
  for (let i = 0; i < 97; i++) await cache.read("tiny-" + i, signal, tiny);
  await cache.read("tiny-96", signal, tiny);
  await cache.read("tiny-0", signal, tiny);
  expect(tiny).toHaveBeenCalledTimes(98);
});

it("cancels offscreen queued thumbnails without interrupting remaining reads", async () => {
  const { AssetThumbnailCache } = await import("../src/renderer/asset-thumbnail-cache.js");
  const cache = new AssetThumbnailCache();
  const controller = new AbortController();
  let complete!: (blob: Blob) => void;
  const pending = new Promise<Blob>((resolve) => { complete = resolve; });
  const active = [0, 1, 2, 3].map((id) => cache.read(String(id), new AbortController().signal, () => pending));
  const load = vi.fn(async () => new Blob(["next"]));
  const queued = cache.read("cancel", controller.signal, load);
  const next = cache.read("wanted", new AbortController().signal, load);
  controller.abort();
  await expect(queued).rejects.toMatchObject({ name: "AbortError" });
  expect(load).not.toHaveBeenCalled();
  complete(new Blob(["done"]));
  await Promise.all(active);
  expect((await next).size).toBe(4);
  expect(load).toHaveBeenCalledTimes(1);
});

it("shares a tile fetch, cancels its last reader, and reloads on revision or project change", async () => {
  const { AssetThumbnail } = await import("../src/renderer/asset-browser.js");
  const { AssetThumbnailProvider } = await import("../src/renderer/asset-thumbnail-cache.js");
  const urls = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
  const revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const signals: AbortSignal[] = [];
  api.getWorkspaceAsset.mockImplementation((_project: string, _file: string, signal: AbortSignal, variant?: string) => {
    expect(variant).toBe("tile");
    signals.push(signal);
    if (signals.length === 1) return new Promise<Blob>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return Promise.resolve(new Blob([String(signals.length)]));
  });
  const show = async (projectId: string, revision: number, first: boolean, second: boolean) => {
    const asset = { path: "shared.png", projectId, size: 100, revision, mediaType: "image" as const };
    await act(async () => root.render(<AssetThumbnailProvider key={projectId}>
      <AssetThumbnail asset={asset} visible={first} /><AssetThumbnail asset={asset} visible={second} />
    </AssetThumbnailProvider>));
  };
  try {
    await show("forest", 1, true, true);
    await show("forest", 1, false, true);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    await show("forest", 1, false, false);
    expect(signals[0]!.aborted).toBe(true);
    await show("forest", 1, true, true);
    expect(host.querySelectorAll("img")).toHaveLength(2);
    expect(urls).toHaveBeenCalledTimes(1);
    await show("forest", 1, false, false);
    expect(revoked).toHaveBeenCalledWith("blob:fixture");
    await show("forest", 1, true, false);
    expect(signals).toHaveLength(2);
    await show("forest", 2, true, false);
    await show("desert", 2, true, false);
    expect(signals).toHaveLength(4);
    expect(api.getWorkspaceAsset.mock.lastCall?.[0]).toBe("desert");
    await show("desert", 2, false, false);
  } finally {
    urls.mockRestore();
    revoked.mockRestore();
  }
});
