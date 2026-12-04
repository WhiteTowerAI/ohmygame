// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginAddDialog } from "../src/renderer/plugin-add-dialog.js";
import type { MarketPlugin, PluginAddPreview } from "../src/shared/plugins.js";

const preview: PluginAddPreview = {
  source: { type: "market", id: "acme/maker", version: "1.0.0" },
  digest: "d".repeat(64),
  id: "acme/maker",
  version: "1.0.0",
  displayName: "Maker",
  description: "Makes things",
  appWide: false,
  asks: ["network:api.example.com"],
  adds: { projectTypes: [], panels: ["Board"], commands: ["Open board"], mcpServers: ["API"], modelProviders: [], agents: [], tools: 0, skills: 2, instructions: "Read the project first.\nKeep café and 中文 names." },
  settings: true,
  installedVersions: [],
  origin: { type: "github", repository: "acme/maker", commit: "c".repeat(40), release: "v1.0.0" },
};

let container: HTMLDivElement;
let root: Root;
let requests: Array<{ route: string; body: unknown }>;
let answer: (route: string, body: unknown) => Response;
const onClose = vi.fn();
const onAdded = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requests = [];
  answer = (route) => route.includes("inspect") ? Response.json(preview) : Response.json({ id: preview.id, version: preview.version }, { status: 201 });
  onClose.mockReset();
  onAdded.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const route = input.replace(/^\/api/, "");
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    requests.push({ route, body });
    return answer(route, body);
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const open = () => act(async () => root.render(<PluginAddDialog onClose={onClose} onAdded={onAdded} />));
const dialog = () => document.querySelector<HTMLElement>(".ui-dialog")!;
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = () => act(async () => document.querySelector<HTMLFormElement>("#plugin-add-form")!.requestSubmit());
const tab = (label: string) => act(async () => [...dialog().querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) => item.textContent === label)!.click());
const repository = () => dialog().querySelector<HTMLInputElement>('input[type="url"]')!;
const button = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label)!;

describe("PluginAddDialog", () => {
  describe("a plugin that doesn't match this version of the app", () => {
    const refuse = async (code: string | undefined, error = "Refused in English.") => {
      answer = () => Response.json({ error, ...(code ? { code } : {}) }, { status: 400 });
      await act(async () => root.render(<PluginAddDialog key={Math.random()} onClose={onClose} onAdded={onAdded} />));
      await type(repository(), "https://github.com/acme/maker");
      await submit();
    };
    /** The desktop updater, last found in `status`. */
    const updater = (status: string) => ({ updates: { onState: () => () => {}, state: async () => ({ currentVersion: "1.0.0", status: { type: status } }) } });
    afterEach(() => {
      delete (window as { ohMyGameDesktop?: unknown }).ohMyGameDesktop;
      window.location.hash = "";
    });

    it("offers the update where the app can update itself", async () => {
      (window as { ohMyGameDesktop?: unknown }).ohMyGameDesktop = updater("available");
      await refuse("needs-app-update");
      expect(dialog().textContent).toContain("needs a newer version");
      expect(dialog().textContent).not.toContain("Refused in English.");
      await act(async () => button("Update OhMyGame").click());
      expect(window.location.hash).toContain("about");
      expect(onClose).toHaveBeenCalled();
    });

    it("says the version it needs isn't out yet when the app is already the newest", async () => {
      (window as { ohMyGameDesktop?: unknown }).ohMyGameDesktop = updater("up-to-date");
      await refuse("needs-app-update");
      expect(dialog().textContent).toContain("needs a version of OhMyGame that isn't out yet");
      expect(button("Update OhMyGame")).toBeUndefined();
    });

    it("only says so where it can't, or when updating the app wouldn't help", async () => {
      await refuse("needs-app-update");
      expect(dialog().textContent).toContain("needs a newer version");
      expect(button("Update OhMyGame")).toBeUndefined();

      (window as { ohMyGameDesktop?: unknown }).ohMyGameDesktop = updater("available");
      await refuse("needs-plugin-update");
      expect(dialog().textContent).toContain("Its author needs to update it");
      expect(button("Update OhMyGame")).toBeUndefined();

      await refuse(undefined, "Nothing there.");
      expect(dialog().textContent).toContain("Nothing there.");
      expect(button("Update OhMyGame")).toBeUndefined();
    });
  });

  it("shows what a package does before anything is added, then adds exactly what was reviewed", async () => {
    await open();
    expect(button("Continue").disabled).toBe(true);
    await type(repository(), " https://github.com/acme/maker ");
    await submit();
    expect(requests).toEqual([{ route: expect.stringMatching(/^\/plugin-sources\/inspect/), body: { source: { type: "github", url: "https://github.com/acme/maker" } } }]);
    expect(onAdded).not.toHaveBeenCalled();
    const text = dialog().textContent!;
    expect(document.querySelector(".ui-dialog-title")?.textContent).toBe("Add Maker?");
    for (const shown of ["acme/maker 1.0.0", "github.com/acme/maker · v1.0.0", "Connect to these sites", "api.example.com", "PanelBoard", "CommandOpen board", "MCP serviceAPI", "2 skills", "Adding it allows what it asks for", "settings to fill in", "doesn't review"])
      expect(text, shown).toContain(shown);
    expect(text).not.toContain("runs its own code");
    expect(dialog().querySelector(".plugin-instructions")?.textContent).toBe(preview.adds.instructions);
    await submit();
    expect(requests[1]).toEqual({ route: "/plugin-sources/install?locale=en", body: { source: preview.source, digest: preview.digest } });
    expect(onAdded).toHaveBeenCalledWith("acme/maker");
  });

  it("adds from GitHub or this computer, no longer from npm", async () => {
    await open();
    expect([...dialog().querySelectorAll('[role="tab"]')].map((item) => item.textContent)).toEqual(["GitHub", "This computer"]);
  });

  it("says what adding does to versions already installed", async () => {
    answer = () => Response.json({ ...preview, appWide: true, asks: [], adds: { projectTypes: [], panels: [], commands: [], mcpServers: [], modelProviders: [], agents: [], tools: 0, skills: 0 }, settings: false, installedVersions: ["0.9.0", "1.0.0"] });
    await open();
    await tab("GitHub");
    await type(dialog().querySelector<HTMLInputElement>('input[type="url"]')!, "https://github.com/acme/maker");
    await submit();
    expect(requests[0]!.body).toEqual({ source: { type: "github", url: "https://github.com/acme/maker" } });
    const text = dialog().textContent!;
    expect(text).toContain("on in every project it suits once you add it");
    expect(text).toContain("Version 1.0.0 is already installed, with these same contents");
    expect(text).toContain("This replaces version 0.9.0");
    // The same version again isn't an update.
    expect(document.querySelector(".ui-dialog-title")?.textContent).toBe("Add Maker?");
  });

  it("doesn't change source while one is being read", async () => {
    let finish!: (response: Response) => void;
    answer = () => undefined as unknown as Response;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    await open();
    await type(repository(), "https://github.com/acme/maker");
    await submit();
    await tab("This computer");
    expect(dialog().querySelector('input[type="file"]')).toBeNull();
    await act(async () => finish(Response.json(preview)));
    expect(document.querySelector(".ui-dialog-title")?.textContent).toBe("Add Maker?");
  });

  it("stays on the review with the reason when adding fails, and Back returns to the source", async () => {
    answer = (route) => route.includes("inspect") ? Response.json(preview) : Response.json({ error: "This package changed after you reviewed it. Review it again." }, { status: 400 });
    await open();
    await type(repository(), "https://github.com/acme/maker");
    await submit();
    await submit();
    expect(onAdded).not.toHaveBeenCalled();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("changed after you reviewed it");
    await act(async () => button("Back").click());
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(repository().value).toBe("https://github.com/acme/maker");
    await act(async () => button("Cancel").click());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("uploads a .tgz to review it and again to add it, and refuses one too large first", async () => {
    answer = (route) => route.includes("inspect") ? Response.json({ ...preview, source: undefined, origin: undefined }) : Response.json({ id: preview.id, version: preview.version }, { status: 201 });
    await open();
    await tab("This computer");
    const file = new File(["tgz"], "maker.tgz");
    const input = dialog().querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await submit();
    expect(requests[0]!.route).toMatch(/^\/plugin-sources\/file\/inspect/);
    expect(requests[0]!.body).toBe(file);
    expect(dialog().textContent).toContain("maker.tgz");
    await submit();
    expect(requests[1]).toEqual({ route: `/plugin-sources/file/install?digest=${preview.digest}`, body: file });
    expect(onAdded).toHaveBeenCalledWith("acme/maker");

    await act(async () => root.render(null));
    requests.length = 0;
    await open();
    await tab("This computer");
    const large = new File(["tgz"], "large.tgz");
    Object.defineProperty(large, "size", { value: 60 * 1024 * 1024 });
    const again = dialog().querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(again, "files", { configurable: true, value: [large] });
    await act(async () => again.dispatchEvent(new Event("change", { bubbles: true })));
    await submit();
    expect(requests).toEqual([]);
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("50 MB");
  });

  it("offers a folder on the desktop and reviews what it picks, warning about native code", async () => {
    const selectPluginDirectory = vi.fn(async () => "/plugins/maker");
    Object.assign(window, { ohMyGameDesktop: { selectPluginDirectory } });
    try {
      answer = () => Response.json({ ...preview, asks: ["native"], source: { type: "directory", path: "/plugins/maker" }, origin: undefined });
      await open();
      await tab("This computer");
      await act(async () => button("Choose a folder").click());
      expect(requests).toEqual([]);
      expect(dialog().textContent).toContain("/plugins/maker");
      await submit();
      expect(requests[0]!.body).toEqual({ source: { type: "directory", path: "/plugins/maker" } });
      expect(dialog().textContent).toContain("/plugins/maker");
      expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("It runs its own code on this computer");
    } finally {
      Object.assign(window, { ohMyGameDesktop: undefined });
    }
  });

  it("reads a chosen folder with Development as it is on Continue, and says what to do for OhMyGame's own", async () => {
    const selectPluginDirectory = vi.fn(async () => "/plugins/pixellab");
    Object.assign(window, { ohMyGameDesktop: { selectPluginDirectory } });
    try {
      answer = (_route, body) => (body as { source: { development?: true } }).source.development
        ? Response.json({ ...preview, id: "ohmygame/pixellab", source: { type: "directory", path: "/plugins/pixellab", development: true }, origin: { type: "development", folder: "/plugins/pixellab" } })
        : Response.json({ error: "Plugins added from outside the app can't use the publisher \"ohmygame\" unless they come from the plugin market: ohmygame/pixellab", code: "official-publisher" }, { status: 400 });
      await open();
      await tab("This computer");
      await act(async () => button("Choose a folder").click());
      await submit();
      expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("turn on Development and continue");
      await act(async () => dialog().querySelector<HTMLElement>('[role="checkbox"], input[type="checkbox"]')!.click());
      expect(dialog().querySelector('[role="alert"]')).toBeNull();
      await submit();
      expect(requests.at(-1)!.body).toEqual({ source: { type: "directory", path: "/plugins/pixellab", development: true } });
      expect(dialog().textContent).toContain("/plugins/pixellab · In development");
    } finally {
      Object.assign(window, { ohMyGameDesktop: undefined });
    }
  });

  it("develops a folder, typed in where there's no folder picker", async () => {
    answer = (route) => route.includes("inspect")
      ? Response.json({ ...preview, source: { type: "directory", path: "/plugins/maker", development: true }, origin: { type: "development", folder: "/plugins/maker" } })
      : Response.json({ id: preview.id, version: preview.version }, { status: 201 });
    await open();
    await tab("This computer");
    await type(dialog().querySelector<HTMLInputElement>('input[placeholder="/Users/me/my-plugin"]')!, "/plugins/maker");
    await act(async () => dialog().querySelector<HTMLElement>('[role="checkbox"], input[type="checkbox"]')!.click());
    await submit();
    expect(requests[0]!.body).toEqual({ source: { type: "directory", path: "/plugins/maker", development: true } });
    expect(dialog().textContent).toContain("/plugins/maker · In development");
    expect(dialog().textContent).toContain("reloads whenever a file in the folder changes");
    await submit();
    expect(requests.at(-1)).toMatchObject({ route: "/plugin-sources/install?locale=en", body: { source: { type: "directory", path: "/plugins/maker", development: true }, digest: preview.digest } });
  });

  it("opens on the review of an update from where a plugin came from, marking only what it newly asks for", async () => {
    answer = (route) => route.includes("inspect")
      ? Response.json({ ...preview, version: "1.1.0", asks: ["network:api.example.com", "secrets"], installedVersions: ["1.0.0"], newAsks: ["secrets"] })
      : Response.json({ id: preview.id, version: "1.1.0" }, { status: 201 });
    const source = { type: "market", id: "acme/maker", version: "1.1.0" } as const;
    await act(async () => root.render(<PluginAddDialog source={source} onClose={onClose} onAdded={onAdded} />));
    expect(requests[0]).toMatchObject({ route: "/plugin-sources/inspect?locale=en", body: { source } });
    expect(dialog().querySelector('[role="tab"]')).toBeNull();
    const items = [...dialog().querySelectorAll(".plugin-capability-list > li")].map((item) => item.textContent);
    expect(items).toContain("Connect to these sitesapi.example.com");
    expect(items).toContain("Keep keys and sign-insNew");
    expect(dialog().querySelector(".plugin-capability-items code.is-new")).toBeNull();
    expect(dialog().textContent).toContain("You'll be asked to allow only what's new.");
    expect(document.querySelector(".ui-dialog-title")?.textContent).toBe("Update Maker to 1.1.0?");
    await act(async () => button("Update").click());
    expect(onAdded).toHaveBeenCalledWith("acme/maker");
  });

  it("uses an already-inspected preview without inspecting again", async () => {
    const preRead: PluginAddPreview = { ...preview, version: "1.1.0", asks: ["network:api.example.com", "secrets"], installedVersions: ["1.0.0"], newAsks: ["secrets"] };
    await act(async () => root.render(<PluginAddDialog source={preRead.source} preview={preRead} onClose={onClose} onAdded={onAdded} />));
    expect(requests).toEqual([]);
    expect(document.querySelector(".ui-dialog-title")?.textContent).toBe("Update Maker to 1.1.0?");
    expect(dialog().textContent).toContain("You'll be asked to allow only what's new.");
    await act(async () => button("Update").click());
    expect(requests).toEqual([{ route: "/plugin-sources/install?locale=en", body: { source: preRead.source, digest: preRead.digest } }]);
    expect(onAdded).toHaveBeenCalledWith("acme/maker");
  });

  describe("for a plugin on the market", () => {
    const listed: MarketPlugin = {
      id: "acme/maker", version: "1.2.0", displayName: "Maker", description: "Makes things", asks: [],
      adds: { skills: 2, mcpServers: 1 }, featured: false, sourceVerified: true, repository: "https://github.com/acme/maker",
    };
    const openListed = (plugin = listed) => act(async () => root.render(<PluginAddDialog listed={plugin} onClose={onClose} onAdded={onAdded} />));

    it("opens on the review of that exact version, with where its source is", async () => {
      await openListed();
      expect(requests[0]).toMatchObject({ route: "/plugin-sources/inspect?locale=en", body: { source: { type: "market", id: "acme/maker", version: "1.2.0" } } });
      expect(dialog().querySelector('[role="tab"]')).toBeNull();
      const link = dialog().querySelector<HTMLAnchorElement>('a[href="https://github.com/acme/maker"]')!;
      expect(link.textContent).toContain("acme/maker");
      expect(dialog().textContent).toContain("Source verified");
      // From Discover, it passed the index's checks; not a review by people.
      expect(dialog().textContent).toContain("automated checks");
      expect(dialog().textContent).not.toContain("doesn't review");
    });

    it("leaves the review warning off an official plugin", async () => {
      await openListed({ ...listed, id: "ohmygame/maker" });
      expect(dialog().textContent).toContain("Source verified");
      expect(dialog().textContent).not.toContain("automated checks");
      expect(dialog().textContent).not.toContain("doesn't review");
    });

    it("says when the source isn't verified, and closes rather than going back to a form", async () => {
      await openListed({ ...listed, sourceVerified: false });
      expect(dialog().textContent).toContain("Source not verified");
      expect(dialog().textContent).not.toContain("Source verified");
      await act(async () => button("Cancel").click());
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("adds what was reviewed, sending back its digest", async () => {
      await openListed();
      await act(async () => button("Add plugin").click());
      expect(requests.at(-1)).toMatchObject({ route: "/plugin-sources/install?locale=en", body: { digest: preview.digest } });
      expect(onAdded).toHaveBeenCalledWith("acme/maker");
    });

    it("shows why a package couldn't be read", async () => {
      answer = () => Response.json({ error: "acme/maker 1.2.0 was blocked: steals keys" }, { status: 400 });
      await openListed();
      expect(dialog().textContent).toContain("was blocked: steals keys");
      expect(button("Continue")).toBeUndefined();
    });
  });
});
