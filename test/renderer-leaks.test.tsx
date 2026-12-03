// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  MODELS_CHANGED_EVENT: "ohmygame:models-changed",
  readPluginAgentIcon: vi.fn(async () => new Blob(["agent"])),
  readPluginProviderIcon: vi.fn(async () => new Blob(["provider"])),
}));
vi.mock("../src/renderer/api.js", () => api);

const { isPluginMarkId, usePluginIcon } = await import("../src/renderer/plugin-mark-icon.js");
const { useTileAudio } = await import("../src/renderer/library-tile-audio.js");
const { ToolScope } = await import("../src/renderer/panel-tools.js");
const { EditorCanvas, ownsCanvasKeys } = await import("../src/renderer/editor-canvas.js");
const { PromptBox } = await import("../src/renderer/prompt-box.js");
const { RendererCrashRecovery } = await import("../src/desktop/renderer-crash.js");

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.dispatchEvent(new Event(api.MODELS_CHANGED_EVENT));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Object URLs as counted strings, and which were revoked. */
function objectUrls() {
  const revoked: string[] = [];
  let next = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:mark/${++next}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => { revoked.push(url); });
  return revoked;
}

it("reads a plugin's mark once as an object URL, and frees it once nobody shows it", async () => {
  const revoked = objectUrls();
  function Mark({ id }: { id?: string }) {
    const url = usePluginIcon(id);
    return <img data-mark={url ?? ""} />;
  }
  const shown = () => [...container.querySelectorAll("img")].map((img) => img.dataset.mark);

  // Two marks of one provider share a URL, read once.
  await act(async () => root.render(<><Mark id="plugin.acme.tools.fast" /><Mark id="plugin.acme.tools.fast" /></>));
  expect(api.readPluginProviderIcon).toHaveBeenCalledTimes(1);
  expect(shown()).toEqual(["blob:mark/1", "blob:mark/1"]);
  expect(isPluginMarkId("agent.x.y.z")).toBe(true);
  expect(isPluginMarkId("openai")).toBe(false);

  // A change to the models clears what was read; the marks still showing the old URL keep it.
  window.dispatchEvent(new Event(api.MODELS_CHANGED_EVENT));
  await act(async () => root.render(<Mark id="plugin.acme.tools.fast" />));
  expect(shown()).toEqual(["blob:mark/1"]);
  expect(revoked).toEqual([]);

  // Leaving, the last of them frees it.
  await act(async () => root.render(null));
  expect(revoked).toEqual(["blob:mark/1"]);

  // Read again, under a new URL.
  await act(async () => root.render(<Mark id="plugin.acme.tools.fast" />));
  expect(api.readPluginProviderIcon).toHaveBeenCalledTimes(2);
  expect(shown()).toEqual(["blob:mark/2"]);
  expect(revoked).toEqual(["blob:mark/1"]);
});

it("frees a mark whose read landed after the cache was cleared and nobody came to show it", async () => {
  const revoked = objectUrls();
  function Mark({ id }: { id?: string }) {
    const url = usePluginIcon(id);
    return <span data-mark={url ?? ""} />;
  }
  let land!: (blob: Blob) => void;
  api.readPluginProviderIcon.mockImplementationOnce(() => new Promise<Blob>((resolve) => { land = resolve; }));
  await act(async () => root.render(<Mark id="plugin.acme.tools.late" />));
  window.dispatchEvent(new Event(api.MODELS_CHANGED_EVENT));
  await act(async () => root.render(null));
  await act(async () => land(new Blob(["late"])));
  expect(revoked).toEqual(["blob:mark/1"]);
});

it("tells a folded tool's menus of a new entry without telling the strip", () => {
  const scope = new ToolScope();
  const strip = vi.fn(), menus = vi.fn();
  scope.subscribe(strip);
  scope.subscribeMenus(menus);
  scope.register("grid", { priority: 0, menu: () => [{ label: "Grid", onSelect: () => {} }] });
  scope.fold(120);
  expect(strip).toHaveBeenCalledTimes(2);
  expect(scope.isFolded("grid")).toBe(true);

  scope.menuChanged();
  expect(menus).toHaveBeenCalledTimes(1);
  expect(strip).toHaveBeenCalledTimes(2);
  expect(scope.version).toBe(2);
  expect(scope.menuVersion).toBe(1);

  scope.unfold();
  expect(strip).toHaveBeenCalledTimes(3);
  expect(menus).toHaveBeenCalledTimes(1);
});

it("releases a tile's audio with its listeners and decoder when it stops", async () => {
  const revoked = objectUrls();
  const made: FakeAudio[] = [];
  class FakeAudio extends EventTarget {
    src = "set";
    paused = false;
    load = vi.fn();
    pause = vi.fn();
    play = vi.fn(async () => {});
    removeAttribute(name: string) { if (name === "src") this.src = ""; }
    constructor() { super(); made.push(this); }
  }
  vi.stubGlobal("Audio", FakeAudio);
  let audio!: ReturnType<typeof useTileAudio>;
  function Tiles() {
    audio = useTileAudio();
    return <button onClick={() => audio.toggle("a", async () => ({ url: "blob:sound", revoke: true }))}>a</button>;
  }
  await act(async () => root.render(<Tiles />));
  await act(async () => container.querySelector("button")!.click());
  await act(async () => {});
  const element = made[0]!;
  expect(audio.playing).toEqual({ id: "a", state: "loading" });

  await act(async () => audio.stop());
  expect(element.load).toHaveBeenCalledTimes(1);
  expect(element.src).toBe("");
  expect(revoked).toEqual(["blob:sound"]);
  expect(audio.playing).toBeUndefined();
  // Nothing left on it calls back into the hook.
  await act(async () => element.dispatchEvent(new Event("pause")));
  expect(audio.playing).toBeUndefined();
});

it("frees unmounted cached marks on models-changed, and isolates concurrent reloads of the same key", async () => {
  const revoked = objectUrls();
  function Mark({ id }: { id?: string }) {
    const url = usePluginIcon(id);
    return <img data-mark={url ?? ""} />;
  }

  // Mount then unmount: entry stays cached with 0 holders until models change.
  await act(async () => root.render(<Mark id="plugin.acme.tools.cached" />));
  await act(async () => root.render(null));
  expect(revoked).toEqual([]);
  window.dispatchEvent(new Event(api.MODELS_CHANGED_EVENT));
  expect(revoked).toEqual(["blob:mark/1"]);

  // Mount A, evict cache, mount B of the SAME key while A is still mounted.
  await act(async () => root.render(<Mark id="plugin.acme.tools.same" />));
  window.dispatchEvent(new Event(api.MODELS_CHANGED_EVENT));
  await act(async () => root.render(<>
    <Mark key="old" id="plugin.acme.tools.same" />
    <Mark key="new" id="plugin.acme.tools.same" />
  </>));
  // Unmounting only the old mark frees the evicted URL (blob:mark/2), keeping the new one (blob:mark/3).
  await act(async () => root.render(<Mark key="new" id="plugin.acme.tools.same" />));
  expect(revoked).toEqual(["blob:mark/1", "blob:mark/2"]);
  expect(container.querySelector("img")?.dataset.mark).toBe("blob:mark/3");
});

it("forgets a canvas from lastCanvas when EditorCanvas unmounts", async () => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));

  function Pair({ showFirst }: { showFirst: boolean }) {
    return <>
      {showFirst ? (
        <div className="canvas-surface" data-host="first">
          <EditorCanvas id="first" nodes={[]} edges={[]} addControl={null} onOpenMenu={() => {}} />
        </div>
      ) : null}
      <div className="canvas-surface" data-host="second">
        <EditorCanvas id="second" nodes={[]} edges={[]} addControl={null} onOpenMenu={() => {}} />
      </div>
    </>;
  }

  await act(async () => root.render(<Pair showFirst={true} />));
  const firstFlow = container.querySelector('[data-host="first"] .react-flow')!;
  const secondHost = container.querySelector('[data-host="second"]')!;
  // Focusing the first canvas makes it own keys, so the second does not.
  firstFlow.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(ownsCanvasKeys(secondHost)).toBe(false);

  // Unmount the first canvas, then re-attach its detached node to document.body.
  // If lastCanvas still held firstFlow, inSight(lastCanvas) would turn true again and steal keys from secondHost.
  await act(async () => root.render(<Pair showFirst={false} />));
  document.body.append(firstFlow);
  try {
    expect(ownsCanvasKeys(secondHost)).toBe(true);
  } finally {
    firstFlow.remove();
  }
});

it("removes every read-only capture listener PromptEditor adds to its root element", async () => {
  const guarded = new Set(["beforeinput", "paste", "cut", "drop"]);
  const active = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const realAdd = HTMLElement.prototype.addEventListener;
  const realRemove = HTMLElement.prototype.removeEventListener;
  vi.spyOn(HTMLElement.prototype, "addEventListener").mockImplementation(function (this: HTMLElement, type, listener, options) {
    if (guarded.has(type) && listener && (options === true || (typeof options === "object" && options?.capture))) {
      let set = active.get(type);
      if (!set) { set = new Set(); active.set(type, set); }
      set.add(listener);
    }
    return realAdd.call(this, type, listener, options);
  });
  vi.spyOn(HTMLElement.prototype, "removeEventListener").mockImplementation(function (this: HTMLElement, type, listener, options) {
    if (guarded.has(type) && listener && (options === true || (typeof options === "object" && options?.capture))) {
      active.get(type)?.delete(listener);
    }
    return realRemove.call(this, type, listener, options);
  });

  await act(async () => root.render(
    <PromptBox value="hi" onChange={() => {}} onSubmit={() => {}} placeholder="" variant="project" actions={null} readOnly={true} />,
  ));
  for (const type of guarded) expect(active.get(type)?.size).toBe(1);

  await act(async () => root.render(null));
  for (const type of guarded) expect(active.get(type)?.size ?? 0).toBe(0);
});

it("rate-limits automatic main-window renderer reloads and ignores clean exits", () => {
  let now = 1_000;
  const recovery = new RendererCrashRecovery(2, 60_000, () => now);
  expect(recovery.record("clean-exit")).toBe("ignore");
  expect(recovery.record("oom")).toBe("reload");
  now += 10_000;
  expect(recovery.record("crashed")).toBe("reload");
  now += 10_000;
  expect(recovery.record("oom")).toBe("prompt");

  // Once the window has moved past the earlier crashes, reloading resumes.
  now += 61_000;
  expect(recovery.record("oom")).toBe("reload");

  // Explicit reset clears the counter immediately.
  recovery.reset();
  expect(recovery.record("crashed")).toBe("reload");
  expect(recovery.record("crashed")).toBe("reload");
  expect(recovery.record("crashed")).toBe("prompt");
});
