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
  installMarketSkill: vi.fn(async () => ({ installed: [skill("lead"), skill("helper")], notes: [] })),
  updateMarketSkill: vi.fn(async () => ({ installed: [skill("hit-feel")], notes: [] })),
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
  const marketSkill = (name: string, extra: Partial<MarketSkill> = {}): MarketSkill => ({ name, description: `${name} description`, categories: ["assets"], scripts: false, size: 2048, version: "a".repeat(16), ...extra });
  const groups = () => [...host.querySelectorAll(".skills-group")].map((group) => [
    group.querySelector("h2")!.firstChild!.textContent,
    ...[...group.querySelectorAll(".skills-row-title strong")].map((title) => title.textContent),
  ]);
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
    expect(host.querySelector(".skills-row-source")?.textContent).toBe("GitHub · acme/skills");
    const toggle = host.querySelector<HTMLButtonElement>(".skills-from-plugins-toggle")!;
    expect(toggle.textContent).toBe("From plugins1");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".skills-plugin-row")).toBeNull();

    // A search opens it to what matches.
    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "pixel");
    expect(groups()).toEqual([["Star Miner", "Pixel 16"]]);
    expect(host.querySelector(".skills-from-plugins")).toBeNull();
    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "godot");
    expect(groups()).toEqual([]);
    expect(host.querySelector(".skills-plugin-row")?.textContent).toBe("GodotGodot Flow");
    expect(host.querySelector(".ui-empty")).toBeNull();
    // Folding it by hand wins over the search.
    await act(async () => host.querySelector<HTMLButtonElement>(".skills-from-plugins-toggle")!.click());
    expect(host.querySelector(".skills-plugin-row")).toBeNull();

    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "");
    expect(host.querySelector(".skills-plugin-row")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".skills-from-plugins-toggle")!.click());
    expect(host.querySelector(".skills-from-plugins-toggle")!.getAttribute("aria-expanded")).toBe("true");
    await act(async () => host.querySelector<HTMLButtonElement>(".skills-plugin-row")!.click());
    expect(onOpenPlugin).toHaveBeenCalledWith("acme/godot");
    await act(async () => host.querySelector<HTMLButtonElement>(".skills-row-open")!.click());
    expect(onOpenSkill).toHaveBeenCalledWith({ scope: "global", name: "hit-feel" });
  });

  it("moves a project's Skill to every project from its menu", async () => {
    await render();
    const row = [...host.querySelectorAll(".skills-row")].find((item) => item.textContent?.includes("Pixel 16"))!;
    await act(async () => row.querySelector<HTMLButtonElement>('button[aria-label="More for Pixel 16"]')!.click());
    const items = [...document.querySelectorAll<HTMLButtonElement>(".ui-popover-menu [role^='menuitem']")];
    expect(items.map((item) => item.textContent)).toEqual(["Use in all projects", "Remove"]);
    await act(async () => items[0]!.click());
    expect(api.moveSkill).toHaveBeenCalledWith(expect.objectContaining({ name: "pixel-16", scope: "project" }), "p1");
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

    expect(host.querySelector(".skill-detail-side h1")?.textContent).toBe("Pixel 16");
    expect([...host.querySelectorAll(".skill-gallery-thumb")].map((thumb) => thumb.getAttribute("title"))).toEqual(["cover.png", "preview/palette.png", "preview/walk.mp4"]);
    expect(host.querySelector(".skill-markdown h1")?.textContent).toBe("Pixel");
    expect(host.querySelector(".skill-markdown img")?.getAttribute("src")).toBe("blob:skill");
    expect(host.querySelector(".skill-markdown .skill-media-missing")?.textContent).toBe("tracker");
    expect(api.readSkillFile).not.toHaveBeenCalledWith(expect.anything(), "p1", expect.stringContaining("example.com"), expect.anything());
    const facts = Object.fromEntries([...host.querySelectorAll(".skill-detail-facts > div")].map((row) => [row.querySelector("dt")!.textContent, row.querySelector("dd")!.textContent]));
    expect(facts).toMatchObject({ "Used in": "Star Miner", "Call it with": "$pixel-16", Size: "2 KB", Scripts: "The agent may run them" });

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

  it("opens on Discover once the market has Skills: collections, then every Skill by category, and installs one where it's chosen", async () => {
    market = {
      status: "ok",
      categories: [{ id: "assets", name: "Assets" }, { id: "testing", name: "Testing" }, { id: "story", name: "Story" }],
      collections: [{ id: "kit", title: "Kit", description: "Two Skills.", cover: "assets/kit.png", skills: ["helper", "lead"] }],
      skills: [
        marketSkill("palette-pick", { cover: "assets/palette.png" }),
        marketSkill("hit-feel", { categories: ["testing"] }),
        marketSkill("lead", { collection: "kit", links: ["helper"], categories: ["testing"], cover: "assets/kit.png" }),
        marketSkill("helper", { collection: "kit" }),
      ],
    };
    await render();
    const tiles = () => [...host.querySelectorAll(".skills-tile strong")].map((title) => title.textContent);
    const collections = () => [...host.querySelectorAll(".skills-collection strong")].map((title) => title.textContent);
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Discover");
    expect(collections()).toEqual(["Kit"]);
    // Every Skill, a collection's too, under its collection's name; Hit Feel is installed already.
    expect(tiles()).toEqual(["Palette Pick", "Hit Feel", "Lead", "Helper"]);
    const tile = (name: string) => [...host.querySelectorAll(".skills-tile")].find((each) => each.querySelector("strong")?.textContent === name)!;
    expect(tile("Palette Pick").textContent).not.toContain("Installed");
    expect(tile("Hit Feel").textContent).toContain("Installed");
    expect(tile("Lead").querySelector(".skills-tile-collection")?.textContent).toBe("Kit");
    // A Skill's own cover shows; one borrowed from its collection doesn't.
    expect(tile("Palette Pick").querySelector(".skills-market-cover")).not.toBeNull();
    expect(tile("Lead").querySelector(".skills-market-cover")).toBeNull();
    // Only categories with Skills are offered, and one filters the Skills, not the collections.
    expect([...host.querySelectorAll(".skills-chip")].map((chip) => chip.textContent)).toEqual(["All", "Assets", "Testing"]);
    await act(async () => button("Testing", host)!.click());
    expect(tiles()).toEqual(["Hit Feel", "Lead"]);
    expect(collections()).toEqual(["Kit"]);
    await act(async () => button("All", host)!.click());

    await act(async () => host.querySelector<HTMLButtonElement>(".skills-collection")!.click());
    expect(host.querySelector(".skills-collection-chosen h2")?.textContent).toBe("Kit");
    expect(tiles()).toEqual(["Lead", "Helper"]);
    expect(host.querySelector(".skills-tile-collection")).toBeNull();
    await act(async () => tile("Lead").querySelector<HTMLButtonElement>(".skills-tile-open")!.click());
    const dialog = () => document.querySelector('[role="dialog"]')!;
    expect(dialog().textContent).toContain("Installs withHelper");
    const where = dialog().querySelector<HTMLButtonElement>('button[aria-label="Use in"]')!;
    await act(async () => where.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === "Star Miner")!.click());
    await act(async () => button("Install", dialog())!.click());
    expect(api.installMarketSkill).toHaveBeenCalledWith("lead", { scope: "project", project: "p1" }, false);
    expect(onOpenSkill).toHaveBeenCalledWith({ scope: "project", name: "lead", project: "p1" });
  });

  it("updates a market Skill from Installed, asking first when its files were changed", async () => {
    view.global = [skill("hit-feel", { source: { type: "market", version: "a".repeat(16) } }), skill("difficulty-curve")];
    updates = [{ name: "hit-feel", scope: "global", version: "a".repeat(16), latest: "b".repeat(16), modified: true }];
    await render();
    // The tab marks that an update is waiting.
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("InstalledUpdates available");
    expect(host.querySelector(".skills-row-source")?.textContent).toBe("Skills market");
    const rows = [...host.querySelectorAll(".skills-row")];
    expect(rows.map((row) => Boolean(button("Update", row)))).toEqual([true, false, false]);
    await act(async () => button("Update", rows[0]!)!.click());
    expect(api.updateMarketSkill).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Updating replaces those changes.");
    await act(async () => button("Update", document.querySelector('[role="dialog"]')!)!.click());
    expect(api.updateMarketSkill).toHaveBeenCalledWith("hit-feel", { scope: "global" }, true);
  });

  it("asks before updating a Skill whose files were changed since the page looked", async () => {
    const { ApiError } = await vi.importActual<typeof import("../src/renderer/api.js")>(path.resolve("src/renderer/api.ts"));
    view.global = [skill("hit-feel", { source: { type: "market", version: "a".repeat(16) } })];
    updates = [{ name: "hit-feel", scope: "global", version: "a".repeat(16), latest: "b".repeat(16), modified: false }];
    api.updateMarketSkill.mockRejectedValueOnce(new ApiError("Changed.", 409, "skill-changed"));
    await render();
    await act(async () => button("Update", host.querySelector(".skills-row")!)!.click());
    expect(api.updateMarketSkill).toHaveBeenCalledWith("hit-feel", { scope: "global" }, false);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Updating replaces those changes.");
  });
});
