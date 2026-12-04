// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectState } from "../src/shared/contracts.js";
import type { StorePlugin } from "../src/shared/plugins.js";
import type { InspectSkillsResult, InstalledSkill, MarketSkill, SkillMarketListing, SkillsView, SkillUpdate } from "../src/shared/skills.js";

let view: SkillsView = { global: [] };
let files: Record<string, string> = {};
let market: SkillMarketListing = { status: "unavailable", categories: [], collections: [], skills: [] };
let updates: SkillUpdate[] = [];
const api = {
  waitForRuntime: vi.fn(async () => {}),
  listSkills: vi.fn(async () => view),
  listProjects: vi.fn(async (): Promise<ProjectState[]> => [project("p1", "Star Miner"), project("p2", "Forest Keeper")]),
  listStorePlugins: vi.fn(async (): Promise<StorePlugin[]> => [plugin("acme/godot", "Godot", true), plugin("acme/off", "Off", false)]),
  listSkillFiles: vi.fn(async () => ({
    entries: Object.keys(files).map((file) => ({ path: file, kind: "file" as const, size: files[file]!.length })),
    truncated: false,
  })),
  readSkillFile: vi.fn(async (_skill: unknown, _project: unknown, file: string) => new Blob([files[file] ?? ""])),
  inspectSkills: vi.fn<(source: unknown, target: unknown) => Promise<InspectSkillsResult>>(),
  installSkills: vi.fn(async (_source: unknown, _target: unknown, _options: unknown) => ({ installed: [skill("hit-feel")], notes: [] })),
  moveSkill: vi.fn(async (moved: { name: string }) => skill(moved.name)),
  removeSkill: vi.fn(async () => {}),
  listMarketSkills: vi.fn(async () => market),
  listSkillUpdates: vi.fn(async () => updates),
  readMarketAsset: vi.fn(async () => new Blob(["png"])),
  readSkillMarketAvatar: vi.fn(async () => new Blob(["png"])),
  installMarketSkill: vi.fn(async () => ({ installed: [skill("lead"), skill("helper")], notes: [] })),
  updateMarketSkill: vi.fn(async () => ({ installed: [skill("hit-feel")], notes: [] })),
  readGitHubAccount: vi.fn(async () => ({ login: "Octo" })),
  publishSkillsToGitHub: vi.fn(async () => ({ id: "octo/level-kit", repository: "https://github.com/Octo/level-kit", release: "https://github.com/Octo/level-kit/releases/tag/abc" })),
};
vi.doMock(path.resolve("src/renderer/api.ts"), async () => ({
  ...(await vi.importActual(path.resolve("src/renderer/api.ts"))),
  ...api,
}));

const { SkillsPage } = await import("../src/renderer/skills.js");

function skill(name: string, extra: Partial<InstalledSkill> = {}): InstalledSkill {
  return { name, description: `${name} description`, scope: "global", size: 2048, scripts: false, readme: false, ...extra };
}

function project(id: string, name: string): ProjectState {
  return { id, name, type: "web-game", updatedAt: "2026-12-01T00:00:00.000Z" } as ProjectState;
}

function plugin(id: string, displayName: string, enabled: boolean): StorePlugin {
  return {
    id, version: "1.0.0", revision: "a", displayName, description: "", capabilities: [], grants: { enabled, allowed: [] },
    bundled: false, everyProject: false, settings: [], skills: [{ id: "flow", name: `${displayName.toLowerCase()}-flow`, description: `${displayName} flow` }],
    adds: { projectTypes: [], panels: [], commands: [], mcpServers: [], modelProviders: [], agents: [], tools: 0, skills: 1 },
  } as unknown as StorePlugin;
}

describe("SkillsPage", () => {
  let host: HTMLDivElement;
  let root: Root;
  const onOpenSkill = vi.fn();
  const onOpenPlugin = vi.fn();
  const onTryPlugin = vi.fn(async () => undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    URL.createObjectURL = vi.fn(() => "blob:skill");
    URL.revokeObjectURL = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    view = {
      global: [skill("hit-feel", { source: { type: "github", repository: "acme/skills", commit: "c".repeat(40) } }), skill("difficulty-curve")],
      projects: [{ project: "p1", skills: [skill("pixel-16", { scope: "project" })] }],
    };
    files = {};
    market = { status: "unavailable", categories: [], collections: [], skills: [] };
    updates = [];
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const render = (route?: Parameters<typeof SkillsPage>[0]["skill"]) => act(async () => {
    root.render(<SkillsPage skill={route} onOpenSkill={onOpenSkill} onOpenPlugin={onOpenPlugin} onTryPlugin={onTryPlugin} />);
  });
  const marketSkill = (name: string, extra: Partial<MarketSkill> = {}): MarketSkill => ({
    id: `ohmygame/${name}`, name, publisher: "ohmygame", description: `${name} description`, categories: ["assets"], scripts: false, size: 2048, version: "a".repeat(16), ...extra,
  });
  const groups = () => [...host.querySelectorAll(".installed-plugin-group")].filter((group) => group.querySelector("h2")).map((group) => [
    group.querySelector("h2")!.textContent,
    ...[...group.querySelectorAll(".installed-plugin-name")].map((title) => title.textContent),
  ]);
  const rows = () => [...host.querySelectorAll(".installed-plugin-inventory .installed-plugin-row")];
  const row = (name: string) => rows().find((each) => each.querySelector(".installed-plugin-name")?.textContent === name)!;
  const facts = () => Object.fromEntries([...host.querySelectorAll(".plugin-side .plugin-props dt")].map((term) => [term.textContent, term.nextElementSibling!.textContent]));
  const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);
  const type = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("lists Skills for every project and each project's own, with plugins' Skills folded away", async () => {
    await render();
    expect(groups()).toEqual([
      ["All projects", "Hit Feel", "Difficulty Curve"],
      ["Star Miner", "Pixel 16"],
    ]);
    // The first is open beside the list, where it says where it came from.
    expect(row("Hit Feel").querySelector("[aria-current]")).not.toBeNull();
    expect(host.querySelector(".installed-plugin-editor h1")?.textContent).toBe("Hit Feel");
    expect(facts()).toMatchObject({ Source: "GitHub · acme/skills" });
    const toggle = host.querySelector<HTMLButtonElement>(".skills-from-plugins-toggle")!;
    expect(toggle.textContent).toBe("From plugins1");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(row("Godot")).toBeUndefined();

    // A search opens it to what matches.
    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "pixel");
    expect(groups()).toEqual([["Star Miner", "Pixel 16"]]);
    expect(host.querySelector(".skills-from-plugins-toggle")).toBeNull();
    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "godot");
    expect(groups()).toEqual([]);
    expect(row("Godot")?.textContent).toBe("GodotGodot Flow");
    expect(host.querySelector(".ui-empty")).toBeNull();
    // Folding it by hand wins over the search.
    await act(async () => host.querySelector<HTMLButtonElement>(".skills-from-plugins-toggle")!.click());
    expect(row("Godot")).toBeUndefined();

    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "");
    expect(row("Godot")).toBeUndefined();
    await act(async () => host.querySelector<HTMLButtonElement>(".skills-from-plugins-toggle")!.click());
    expect(host.querySelector(".skills-from-plugins-toggle")!.getAttribute("aria-expanded")).toBe("true");
    await act(async () => row("Godot").querySelector("button")!.click());
    expect(onOpenPlugin).toHaveBeenCalledWith("acme/godot");
    await act(async () => row("Pixel 16").querySelector("button")!.click());
    expect(onOpenSkill).toHaveBeenCalledWith({ scope: "project", name: "pixel-16", project: "p1" });
  });

  it("lists a collection's Skills as one row under its logo, folded until clicked, its main Skill first", async () => {
    const fromMarket = (name: string) => ({ source: { type: "market" as const, id: `ohmygame/${name}`, version: "a".repeat(16) }, collection: "ohmygame/kit" });
    view = { global: [skill("helper", fromMarket("helper")), skill("hit-feel"), skill("kit", fromMarket("kit")), skill("solo", { collection: "other" })] };
    market = { status: "ok", categories: [], collections: [{ id: "ohmygame/kit", publisher: "ohmygame", title: "Kit", description: "", cover: "assets/kit.png", skills: ["ohmygame/kit", "ohmygame/helper"] }], skills: [] };
    await act(async () => root.render(<SkillsPage tab="installed" onOpenSkill={onOpenSkill} onOpenPlugin={onOpenPlugin} onTryPlugin={onTryPlugin} />));
    // One from a collection alone is a Skill like any other.
    expect(groups()).toEqual([["All projects", "Hit Feel", "Solo"]]);
    const toggle = host.querySelector<HTMLButtonElement>(".skills-collection-toggle")!;
    expect(toggle.getAttribute("aria-label")).toBe("Kit, 2 Skills");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await vi.waitFor(() => expect(toggle.querySelector(".skill-icon img")).not.toBeNull());
    // Its main Skill is the one shown, so the folded collection is marked, and the Skill has its logo.
    expect(host.querySelector(".installed-plugin-editor h1")?.textContent).toBe("Kit");
    expect(toggle.dataset.within).toBe("true");
    await vi.waitFor(() => expect(host.querySelector(".plugin-head .skill-icon img")).not.toBeNull());
    // A search opens it to what it finds; cleared, it folds again.
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await type(search, "description");
    expect(groups()).toEqual([["All projects", "Kit", "Helper", "Hit Feel", "Solo"]]);
    await type(search, "");
    expect(groups()).toEqual([["All projects", "Hit Feel", "Solo"]]);
    await act(async () => host.querySelector<HTMLButtonElement>(".skills-collection-toggle")!.click());
    const opened = host.querySelector<HTMLButtonElement>(".skills-collection-toggle")!;
    expect(opened.getAttribute("aria-expanded")).toBe("true");
    expect(opened.dataset.within).toBeUndefined();
    expect(groups()).toEqual([["All projects", "Kit", "Helper", "Hit Feel", "Solo"]]);
    expect(row("Kit").textContent).toBe("KitMain");
  });

  it("moves a project's Skill to every project from its menu", async () => {
    await render({ scope: "project", name: "pixel-16", project: "p1" });
    await act(async () => host.querySelector<HTMLButtonElement>('.plugin-head button[aria-label="More for Pixel 16"]')!.click());
    const items = [...document.querySelectorAll<HTMLButtonElement>(".ui-popover-menu [role^='menuitem']")];
    expect(items.map((item) => item.textContent)).toEqual(["Use in all projects", "Publish to Discover", "Remove"]);
    await act(async () => items[0]!.click());
    expect(api.moveSkill).toHaveBeenCalledWith(expect.objectContaining({ name: "pixel-16", scope: "project" }), "p1");
  });

  it("publishes the person's own Skills to Discover, several as a collection, and not one from someone's repository", async () => {
    view = { ...view, global: [view.global[0]!, skill("difficulty-curve"), skill("level-kit")] };
    const menu = async (name: string) => {
      await render({ scope: "global", name });
      await act(async () => host.querySelector<HTMLButtonElement>(".plugin-head button[aria-label^='More for']")!.click());
      return [...document.querySelectorAll<HTMLButtonElement>(".ui-popover-menu [role^='menuitem']")];
    };
    const items = await menu("level-kit");
    await act(async () => items.find((item) => item.textContent === "Publish to Discover")!.click());
    const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
    // Its own Skills there go with it, one chosen at first: hit-feel came from someone's repository.
    const boxes = [...dialog.querySelectorAll<HTMLInputElement>("input[type='checkbox']")];
    expect(boxes.map((box) => [box.closest("label")!.textContent, box.checked])).toEqual([["Difficulty Curve$difficulty-curve", false], ["Level Kit$level-kit", true]]);
    expect(dialog.querySelector(".plugin-publish-facts")!.textContent).toBe("Repositorygithub.com/Octo/level-kit");
    await act(async () => boxes[0]!.click());
    // Several are a collection, which needs a title.
    expect(button("Publish", dialog)!.disabled).toBe(true);
    const [repository, title] = [...dialog.querySelectorAll<HTMLInputElement>("input:not([type])")];
    expect(repository!.value).toBe("skills");
    await type(title!, "Level Kit");
    await act(async () => button("Publish", dialog)!.click());
    expect(api.publishSkillsToGitHub).toHaveBeenCalledWith({ scope: "global" }, { names: ["level-kit", "difficulty-curve"], repository: "skills", title: "Level Kit", description: "" });
    expect(dialog.textContent).toContain("It shows on Discover as octo/level-kit in about half an hour.");
    await act(async () => button("Done", dialog)!.click());
    expect((await menu("hit-feel")).map((item) => item.textContent)).not.toContain("Publish to Discover");
  });

  it("shows a Skill's README with its own pictures, never the web's", async () => {
    view.projects = [{ project: "p1", skills: [skill("pixel-16", { scope: "project", readme: true, cover: "cover.png", scripts: true })] }];
    files = {
      // Found in whatever case it is written.
      "readme.md": "# Pixel\n\n![palette](preview/palette.png)\n![tracker](https://example.com/t.png)\n",
      "SKILL.md": "---\nname: pixel-16\n---\nDraw.",
      "cover.png": "png",
      "preview/palette.png": "png",
      "preview/walk.mp4": "mp4",
    };
    await render({ scope: "project", name: "pixel-16", project: "p1" });
    await act(async () => {});

    expect(host.querySelector(".plugin-head h1")?.textContent).toBe("Pixel 16");
    expect([...host.querySelectorAll(".skill-gallery-thumb")].map((thumb) => thumb.getAttribute("title"))).toEqual(["cover.png", "preview/palette.png", "preview/walk.mp4"]);
    expect(host.querySelector(".skill-markdown h1")?.textContent).toBe("Pixel");
    expect(host.querySelector(".skill-markdown img")?.getAttribute("src")).toBe("blob:skill");
    expect(host.querySelector(".skill-markdown .skill-media-missing")?.textContent).toBe("tracker");
    expect(api.readSkillFile).not.toHaveBeenCalledWith(expect.anything(), "p1", expect.stringContaining("example.com"), expect.anything());
    expect(facts()).toMatchObject({ "Used in": "Star Miner", "Call it with": "$pixel-16", Size: "2 KB", Scripts: "The agent may run them" });

    await act(async () => button("Files5", host)!.click());
    await act(async () => button("SKILL.md", host)!.click());
    expect(host.querySelector(".skill-files-view")?.textContent).toContain("Draw.");
    expect(host.querySelector(".skill-files-view")?.textContent).not.toContain("name: pixel-16");
  });

  it("reads a source first, then installs only the Skills chosen, replacing one already there", async () => {
    api.inspectSkills.mockResolvedValueOnce({ skills: [skill("hit-feel"), skill("juice")], taken: ["hit-feel"], notes: [] });
    await render();
    await act(async () => button("Add", host)!.click());
    await act(async () => button("From GitHub")!.click());
    const dialog = () => document.querySelector('[role="dialog"]')!;
    await type(dialog().querySelector<HTMLInputElement>('input[type="url"]')!, "https://github.com/acme/skills");
    await act(async () => button("Continue", dialog())!.click());
    expect(api.inspectSkills).toHaveBeenCalledWith({ type: "github", url: "https://github.com/acme/skills" }, { scope: "global" });
    expect(dialog().textContent).toContain("2 Skills found");
    expect(dialog().textContent).toContain("Replaces the installed one");

    const juice = [...dialog().querySelectorAll("label")].find((label) => label.textContent?.includes("Juice"))!;
    await act(async () => juice.click());
    await act(async () => button("Replace and install", dialog())!.click());
    expect(api.installSkills).toHaveBeenCalledWith({ type: "github", url: "https://github.com/acme/skills" }, { scope: "global" }, { names: ["hit-feel"], replace: true });
    expect(onOpenSkill).toHaveBeenCalledWith({ scope: "global", name: "hit-feel" });
  });

  it("makes a Skill with AI in a project the person picks", async () => {
    await render();
    await act(async () => button("Add", host)!.click());
    await act(async () => button("Make with AI")!.click());
    const picker = host.querySelector('.skills-toolbar [role="dialog"]')!;
    expect(picker.getAttribute("aria-label")).toBe("Make with AI");
    expect(picker.textContent).toContain("The agent makes it in this project.");
    const forest = [...picker.querySelectorAll<HTMLButtonElement>(".project-switcher-item")].find((item) => item.textContent?.includes("Forest Keeper"))!;
    await act(async () => forest.click());
    expect(onTryPlugin).toHaveBeenCalledWith({ skillRequest: "conversation" }, "", "p2");
  });

  it("opens on Discover once the market has Skills: one card for each collection and each other Skill, by category, each opening in a dialog that installs it where it's chosen", async () => {
    market = {
      status: "ok",
      categories: [{ id: "assets", name: "Assets" }, { id: "testing", name: "Testing" }, { id: "story", name: "Story" }],
      collections: [{ id: "ohmygame/kit", publisher: "ohmygame", title: "Kit", description: "Two Skills.", cover: "assets/kit.png", skills: ["ohmygame/helper", "ohmygame/kit"] }],
      skills: [
        marketSkill("palette-pick", { cover: "assets/palette.png" }),
        marketSkill("hit-feel", { categories: ["testing"] }),
        marketSkill("helper", { collection: "ohmygame/kit", categories: ["assets"] }),
        marketSkill("kit", { collection: "ohmygame/kit", links: ["ohmygame/helper"], categories: ["testing"] }),
      ],
    };
    // Installed from the market, so Discover knows it by its id.
    view.global[0] = skill("hit-feel", { source: { type: "market", id: "ohmygame/hit-feel", version: "a".repeat(16) } });
    await render();
    const cards = () => [...host.querySelectorAll(".skills-card-title")].map((title) => title.textContent);
    const card = (name: string) => [...host.querySelectorAll(".skills-card")].find((each) => each.querySelector(".skills-card-title")?.textContent === name)!;
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Discover");
    // A collection is one card for its Skills; Hit Feel is installed already.
    expect(cards()).toEqual(["Kit", "Palette Pick", "Hit Feel"]);
    expect(card("Kit").querySelector(".skills-card-meta")?.textContent).toBe("2 Skills");
    expect(card("Palette Pick").querySelector(".skills-card-meta")?.textContent).toBe("Assets");
    expect(card("Hit Feel").querySelector(".skills-card-meta")?.textContent).toBe("Testing · Installed");
    // A cover shows where there is one, and the Skill mark where there isn't.
    expect(card("Kit").querySelector(".skills-cover-icon")).toBeNull();
    expect(card("Hit Feel").querySelector(".skills-cover-icon")).not.toBeNull();
    // Only categories with Skills are offered; a collection shows while one of its Skills is in the category.
    expect([...host.querySelectorAll(".skills-chip")].map((chip) => chip.textContent)).toEqual(["All", "Assets", "Testing"]);
    await act(async () => button("Testing", host)!.click());
    expect(cards()).toEqual(["Kit", "Hit Feel"]);
    await act(async () => button("All", host)!.click());

    // A card opens in a dialog over the cards, which stay as they were.
    await act(async () => card("Kit").querySelector<HTMLButtonElement>(".skills-card-open")!.click());
    const open = () => document.querySelector<HTMLElement>(".discover-dialog");
    const title = () => open()?.querySelector(".skills-open-title h1")?.textContent;
    const control = (label: string) => open()!.querySelector<HTMLButtonElement>(`.discover-dialog-controls [aria-label="${label}"]`)!;
    expect(host.querySelector(".skills-page")?.classList.contains("is-split")).toBe(false);
    expect(cards()).toEqual(["Kit", "Palette Pick", "Hit Feel"]);
    expect(open()?.getAttribute("aria-label")).toBe("Kit");
    expect(title()).toBe("Kit");
    expect(open()!.querySelector(".skills-open-title p")?.textContent).toBe("2 Skills");
    // The Skill of the collection's id comes first.
    expect([...open()!.querySelectorAll(".skills-open-row strong")].map((name) => name.textContent)).toEqual(["KitMain", "Helper"]);

    // ← and → step through the cards, as do the buttons; the first has nothing before it.
    expect(control("Previous").disabled).toBe(true);
    const press = (key: string) => act(async () => {
      open()!.querySelector(".discover-dialog-body")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await press("ArrowRight");
    expect(title()).toBe("Palette Pick");
    await act(async () => control("Next").click());
    expect(title()).toBe("Hit Feel");
    expect(control("Next").disabled).toBe(true);
    await press("ArrowLeft");
    await press("ArrowLeft");
    expect(title()).toBe("Kit");

    // A Skill in it opens in place, with the way back.
    const inList = (name: string) => [...open()!.querySelectorAll<HTMLButtonElement>(".skills-open-row")].find((each) => each.querySelector("strong")?.textContent?.startsWith(name))!;
    await act(async () => inList("Helper").click());
    expect(title()).toBe("Helper");
    await act(async () => open()!.querySelector<HTMLButtonElement>(".skills-open-back")!.click());
    await act(async () => inList("Kit").click());
    expect(title()).toBe("Kit");
    expect(open()!.querySelector('.skills-open-section[aria-label="Installs with"]')?.textContent).toBe("Installs withHelperhelper description");
    expect(open()!.querySelector(".skills-open-props")?.textContent).toBe("Publisher@ohmygameCall it with$kitSize2 KB");
    await act(async () => open()!.querySelector<HTMLButtonElement>(".skills-open-back")!.click());

    await act(async () => button("Install collection", open()!)!.click());
    const targets = [...document.querySelectorAll<HTMLButtonElement>(".ui-popover-menu [role^='menuitem']")];
    expect(targets.map((item) => item.textContent)).toEqual(["All projects", "Star Miner", "Forest Keeper"]);
    const { ApiError } = await vi.importActual<typeof import("../src/renderer/api.js")>(path.resolve("src/renderer/api.ts"));
    api.installMarketSkill.mockRejectedValueOnce(new ApiError("Kit is in Star Miner already.", 409, "skill-taken"));
    await act(async () => targets[1]!.click());
    expect(api.installMarketSkill).toHaveBeenCalledWith({ id: "ohmygame/kit", collection: true }, { scope: "project", project: "p1" }, undefined);
    const ask = [...document.querySelectorAll('[role="dialog"]')].find((each) => each !== open())!;
    expect(ask.textContent).toContain("Replace Kit?");
    await act(async () => button("Replace and install", ask)!.click());
    expect(api.installMarketSkill).toHaveBeenLastCalledWith({ id: "ohmygame/kit", collection: true }, { scope: "project", project: "p1" }, "replace");
    expect(api.installMarketSkill).toHaveBeenCalledTimes(2);
    expect(onOpenSkill).toHaveBeenCalledWith({ scope: "project", name: "kit", project: "p1" });
    expect(open()).toBeNull();
  });

  it("shows who published a community Skill, finds it by them, and installs it beside a Skill of its name", async () => {
    market = {
      status: "ok",
      categories: [{ id: "assets", name: "Assets" }],
      collections: [],
      skills: [marketSkill("pixel-16"), marketSkill("pixel-16", { id: "alice/pixel-16", publisher: "alice", repository: "alice/skills", avatar: "1" })],
    };
    await render();
    const cards = () => [...host.querySelectorAll(".skills-card")];
    expect(cards().length).toBe(2);
    // OhMyGame's needs no byline; another publisher's has one, with their avatar.
    expect(cards().map((card) => card.querySelector(".skills-card-publisher")?.textContent ?? "")).toEqual(["", "@alice"]);
    expect(api.readSkillMarketAvatar).toHaveBeenCalledWith("1");
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await type(search, "alice");
    expect(cards().length).toBe(1);
    await type(search, "");

    await act(async () => cards()[1]!.querySelector<HTMLButtonElement>(".skills-card-open")!.click());
    const open = document.querySelector<HTMLElement>(".discover-dialog")!;
    expect(open.querySelector(".skills-open-props")?.textContent).toBe("Publisher@aliceRepositoryalice/skillsCall it with$pixel-16Size2 KB");
    expect(open.querySelector<HTMLAnchorElement>(".skills-open-props a")?.href).toBe("https://github.com/alice/skills");

    // Our pixel-16 is there: Alice's goes beside it under her name, or replaces it.
    const { ApiError } = await vi.importActual<typeof import("../src/renderer/api.js")>(path.resolve("src/renderer/api.ts"));
    api.installMarketSkill.mockRejectedValueOnce(new ApiError("There is already a Skill named pixel-16.", 409, "skill-taken", ["pixel-16"]));
    await act(async () => button("Install", open)!.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".ui-popover-menu [role^='menuitem']")!.click());
    const ask = [...document.querySelectorAll('[role="dialog"]')].find((each) => each !== open)!;
    expect(ask.textContent).toContain("You already have a Skill named pixel-16");
    expect(ask.textContent).toContain("Keep both installs this one as pixel-16-alice.");
    expect(button("Replace and install", ask)).toBeDefined();
    api.installMarketSkill.mockResolvedValueOnce({ installed: [skill("pixel-16-alice", { source: { type: "market", id: "alice/pixel-16", version: "a".repeat(16) } })], notes: [] });
    await act(async () => button("Keep both", ask)!.click());
    expect(api.installMarketSkill).toHaveBeenLastCalledWith({ id: "alice/pixel-16" }, { scope: "global" }, "rename");
    // It opens under the name it was installed as, not ours.
    expect(onOpenSkill).toHaveBeenLastCalledWith({ scope: "global", name: "pixel-16-alice" });
  });

  it("updates a market Skill from Installed, asking first when its files were changed", async () => {
    view.global = [skill("hit-feel", { source: { type: "market", id: "ohmygame/hit-feel", version: "a".repeat(16) } }), skill("difficulty-curve")];
    updates = [{ id: "ohmygame/hit-feel", name: "hit-feel", scope: "global", version: "a".repeat(16), latest: "b".repeat(16), modified: true }];
    await render();
    // The tab marks that an update is waiting.
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("InstalledUpdates available");
    expect(facts()).toMatchObject({ Source: "Skills market · ohmygame/hit-feel" });
    expect(rows().map((each) => Boolean(button("Update", each)))).toEqual([true, false, false]);
    // The open Skill's page offers it too.
    expect(button("Update", host.querySelector(".plugin-head")!)).toBeDefined();
    await act(async () => button("Update", rows()[0]!)!.click());
    expect(api.updateMarketSkill).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Updating replaces those changes.");
    await act(async () => button("Update", document.querySelector('[role="dialog"]')!)!.click());
    expect(api.updateMarketSkill).toHaveBeenCalledWith("ohmygame/hit-feel", { scope: "global" }, true);
  });

  it("asks before updating a Skill whose files were changed since the page looked", async () => {
    const { ApiError } = await vi.importActual<typeof import("../src/renderer/api.js")>(path.resolve("src/renderer/api.ts"));
    view.global = [skill("hit-feel", { source: { type: "market", id: "ohmygame/hit-feel", version: "a".repeat(16) } })];
    updates = [{ id: "ohmygame/hit-feel", name: "hit-feel", scope: "global", version: "a".repeat(16), latest: "b".repeat(16), modified: false }];
    api.updateMarketSkill.mockRejectedValueOnce(new ApiError("Changed.", 409, "skill-changed"));
    await render();
    await act(async () => button("Update", rows()[0]!)!.click());
    expect(api.updateMarketSkill).toHaveBeenCalledWith("ohmygame/hit-feel", { scope: "global" }, false);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Updating replaces those changes.");
  });
});
