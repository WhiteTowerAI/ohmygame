// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectPluginChange, ProjectPluginsView } from "../src/shared/plugins.js";
import type { InstalledSkill, SkillsView } from "../src/shared/skills.js";

let view: ProjectPluginsView;
let changes: ProjectPluginChange[];
let skills: SkillsView;
const skill = (name: string, extra: Partial<InstalledSkill> = {}): InstalledSkill => ({ name, description: `${name} description`, scope: "global", size: 1, scripts: false, readme: false, ...extra });
const api = {
  listProjectSkills: vi.fn(async () => skills),
  setProjectSkillOn: vi.fn(async (_project: string, name: string, on: boolean) => {
    skills = { ...skills, global: skills.global.map((item) => item.name === name ? { ...item, on } : item) };
    return skills;
  }),
  readSkillFile: vi.fn(async () => new Blob([])),
  getProjectPlugins: vi.fn(async () => view),
  setProjectPlugin: vi.fn(async (_project: string, id: string, on: boolean) => {
    view = { ...view, plugins: view.plugins.map((plugin) => plugin.id === id ? { ...plugin, used: on ? plugin.version : undefined, consented: true } : plugin) };
  }),
  listProjectPluginChanges: vi.fn(async () => changes),
  forkProjectPlugin: vi.fn(async (_project: string, id: string) => {
    view = { ...view, plugins: view.plugins.map((plugin) => plugin.id === id ? { ...plugin, copy: true, canCopy: true } : plugin) };
  }),
  deleteProjectPluginCopy: vi.fn(async (_project: string, id: string) => {
    view = { ...view, plugins: view.plugins.map((plugin) => plugin.id === id ? { ...plugin, copy: undefined } : plugin) };
  }),
  undoProjectPluginChange: vi.fn(async (_project: string, id: string) => {
    changes = changes.map((change) => change.id === id ? { ...change, undone: true } : change);
  }),
};
// The Skills tab is hidden in the app for now; these tests cover it as it is when shown.
vi.doMock(path.resolve("src/renderer/skills-entry.ts"), () => ({ SKILLS_ENTRY_VISIBLE: true }));
vi.doMock(path.resolve("src/renderer/api.ts"), async () => ({
  ...(await vi.importActual(path.resolve("src/renderer/api.ts"))),
  ...api,
}));
const { ProjectPluginsSheet } = await import("../src/renderer/project-plugins-sheet.js");
const { PluginChanges } = await import("../src/renderer/project-plugin-contributions.js");

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  skills = {
    global: [skill("hit-feel", { on: true }), skill("pixel-16", { on: true }), skill("level-pacing", { on: false })],
    project: [skill("pixel-16", { scope: "project" })],
  };
  view = {
    plugins: [
      { id: "ohmygame/godot", displayName: "Godot", description: "Godot games.", version: "1.0.0", used: "1.0.0", providesType: true, status: "active", capabilities: [], consented: true, everyProject: false, skills: ["godot-game"] },
      { id: "ohmygame/game-studio", displayName: "Game Studio", description: "Plan games.", version: "1.2.0", used: "1.2.0", providesType: false, status: "active", capabilities: [], consented: true, everyProject: true, skills: ["game-studio", "game-qa"] },
      { id: "acme/tiles", displayName: "Tiles", description: "Tile maps.", version: "2.1.0", providesType: false, capabilities: ["native", "network:tiles.example.com"], consented: false, everyProject: false },
    ],
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const toggle = (name: string) => document.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${name}"]`)!;

it("switches each plugin here, locks the type's plugin, and turns one on without asking", async () => {
  const onChanged = vi.fn();
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} onChanged={onChanged} />));
  expect(toggle("Godot").disabled).toBe(true);
  // One on in every project is on here, says so, and can be turned off here.
  expect(toggle("Game Studio").getAttribute("aria-checked")).toBe("true");
  expect(toggle("Game Studio").disabled).toBe(false);
  expect(document.querySelector(".project-plugin:nth-child(3)")?.textContent).toContain("Every project");
  await act(async () => toggle("Game Studio").click());
  expect(api.setProjectPlugin).toHaveBeenLastCalledWith("p1", "ohmygame/game-studio", false);
  expect(toggle("Game Studio").getAttribute("aria-checked")).toBe("false");

  // Turning it on is allowing it; its review said what it asks for when it was added.
  await act(async () => toggle("Tiles").click());
  expect(document.querySelector(".ui-dialog")).toBeNull();
  expect(api.setProjectPlugin).toHaveBeenLastCalledWith("p1", "acme/tiles", true);
  expect(toggle("Tiles").getAttribute("aria-checked")).toBe("true");

  await act(async () => toggle("Tiles").click());
  expect(api.setProjectPlugin).toHaveBeenLastCalledWith("p1", "acme/tiles", false);
  // Each change tells the chat to read its skills and commands again.
  expect(onChanged).toHaveBeenCalledTimes(3);
});

it("allows the current plugin for the project", async () => {
  view.plugins[2] = { ...view.plugins[2]!, used: "2.1.0", status: "needs-consent", consented: false };
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} />));
  const allow = [...document.querySelectorAll("button")].find((button) => button.textContent === "Allow")!;
  await act(async () => allow.click());
  expect(api.setProjectPlugin).toHaveBeenCalledWith("p1", "acme/tiles", true);
});

it("opens global management for an unavailable plugin or removes it from the project", async () => {
  view.plugins[2] = { ...view.plugins[2]!, version: "", used: "", status: "not-installed" };
  const onOpenPlugins = vi.fn();
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} onOpenPlugins={onOpenPlugins} />));
  const find = (text: string) => [...document.querySelectorAll("button")].find((button) => button.textContent === text)!;
  expect(toggle("Tiles")).toBeNull();
  await act(async () => find("Find in Plugins").click());
  expect(onOpenPlugins).toHaveBeenCalled();
  await act(async () => find("Remove from project").click());
  expect(api.setProjectPlugin).toHaveBeenLastCalledWith("p1", "acme/tiles", false);
});

it("keeps an incompatible type's plugin required and offers global management", async () => {
  view.plugins[0] = { ...view.plugins[0]!, version: "2.0.0", used: "2.0.0", status: "not-applicable" };
  const onOpenPlugins = vi.fn();
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} onOpenPlugins={onOpenPlugins} />));
  expect(document.querySelector('[role="combobox"]')).toBeNull();
  expect(toggle("Godot").disabled).toBe(true);
  const manage = [...document.querySelectorAll("button")].find((button) => button.textContent === "Find in Plugins")!;
  await act(async () => manage.click());
  expect(onOpenPlugins).toHaveBeenCalledOnce();
});

it("allows the type's plugin in a copied project without turning it off", async () => {
  view.plugins[0] = { ...view.plugins[0]!, status: "needs-consent", capabilities: ["processes:godot"] };
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} />));
  expect(document.body.textContent).toContain("Waiting for you to allow what it asks for");
  const allow = [...document.querySelectorAll("button")].find((button) => button.textContent === "Allow")!;
  await act(async () => allow.click());
  expect(api.setProjectPlugin).toHaveBeenCalledWith("p1", "ohmygame/godot", true);
});

it("marks the project's own copy of a plugin, and says why a broken one can't be used", async () => {
  view.plugins[1] = { ...view.plugins[1]!, copy: true, version: "1.2.0-mine", used: "1.2.0-mine", everyProject: false };
  view.plugins[2] = { ...view.plugins[2]!, copy: true, status: "invalid", issues: ["/id: the manifest says acme/other"] };
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} />));
  expect(document.querySelector(".project-plugin:nth-child(3)")?.textContent).toContain("Project copy");
  expect(document.querySelector('button[aria-label="Version of Game Studio in this project"]')).toBeNull();
  expect(document.body.textContent).toContain("The project's copy can't be used: /id: the manifest says acme/other");
  expect(toggle("Tiles").disabled).toBe(true);
});

it("copies a plugin on here into the project, then replaces or deletes the copy", async () => {
  const onChanged = vi.fn();
  view.plugins = view.plugins.map((plugin) => ({ ...plugin, canCopy: true as const }));
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} onChanged={onChanged} />));
  const menu = async (name: string) => {
    await act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="Actions for ${name}"]`)!.click());
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };
  // Only a plugin on here can be copied; Tiles is off.
  expect(document.querySelector('button[aria-label="Actions for Tiles"]')).toBeNull();
  const copy = await menu("Game Studio");
  expect(copy.map((item) => item.querySelector(".ui-menu-label")?.firstChild?.textContent)).toEqual(["Copy to project"]);
  await act(async () => copy[0]!.click());
  expect(api.forkProjectPlugin).toHaveBeenCalledWith("p1", "ohmygame/game-studio");
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(document.querySelector(".project-plugin:nth-child(3)")?.textContent).toContain("Project copy");

  const own = await menu("Game Studio");
  expect(own.map((item) => item.querySelector(".ui-menu-label")?.firstChild?.textContent)).toEqual(["Replace with installed version", "Delete project copy"]);
  await act(async () => own[1]!.click());
  expect(api.deleteProjectPluginCopy).toHaveBeenCalledWith("p1", "ohmygame/game-studio");
  expect(document.querySelector(".project-plugin:nth-child(3)")?.textContent).not.toContain("Project copy");
});

it("only offers to delete a copy whose plugin isn't installed", async () => {
  view.plugins[2] = { ...view.plugins[2]!, copy: true, used: "2.1.0", status: "active", consented: true };
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} />));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Actions for Tiles"]')!.click());
  expect([...document.querySelectorAll('[role="menuitem"]')].map((item) => item.querySelector(".ui-menu-label")?.firstChild?.textContent)).toEqual(["Delete project copy"]);
  expect(document.querySelector('button[aria-label="Actions for Godot"]')).toBeNull();
});

it("offers nothing to replace or delete for the project's own plugin", async () => {
  view.plugins[2] = { ...view.plugins[2]!, id: "project/tiles", copy: true, used: "0.1.0", status: "active", consented: true };
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} />));
  expect(document.querySelector('button[aria-label="Actions for Tiles"]')).toBeNull();
});

it("waits for the agent before changing plugins", async () => {
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy onClose={() => {}} />));
  expect(document.body.textContent).toContain("Plugins change after the agent finishes.");
  expect(toggle("Tiles").disabled).toBe(true);
});

it("lists what plugins changed outside a turn, behind the Plugins sheet's Change history, and undoes one change", async () => {
  changes = [
    { id: "c2", plugin: "acme/maker", action: "command:upload", title: "Upload build", changed: ["build/index.html", "build/game.js"], at: "2026-10-31T10:00:00.000Z" },
    { id: "c1", plugin: "acme/maker", action: "command:setup", title: "Set up", changed: ["maker.json"], at: "2026-10-30T10:00:00.000Z", undone: true },
  ];
  const onUndone = vi.fn();
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open busy={false} onClose={() => {}} onUndone={onUndone} />));
  expect(api.listProjectPluginChanges).not.toHaveBeenCalled();
  const history = [...document.querySelectorAll("button")].find((button) => button.textContent === "Change history")!;
  await act(async () => history.click());
  expect(document.body.textContent).toContain("Upload build");
  expect(document.body.textContent).toContain("2 files");
  const undo = () => [...document.querySelectorAll("button")].filter((button) => button.textContent === "Undo");
  // The change already taken back has no Undo.
  expect(undo()).toHaveLength(1);
  await act(async () => undo()[0]!.click());
  expect(api.undoProjectPluginChange).toHaveBeenCalledWith("p1", "c2");
  expect(onUndone).toHaveBeenCalledTimes(1);
  expect(undo()).toHaveLength(0);
});

it("says when a plugin change isn't recorded yet, and when it was recorded late", async () => {
  changes = [
    { id: "c3", plugin: "acme/maker", action: "command:upload", title: "Upload build", changed: [], at: "2026-10-31T10:00:00.000Z", unrecorded: true },
    { id: "c2", plugin: "acme/maker", action: "command:setup", title: "Set up", changed: ["maker.json"], at: "2026-10-30T10:00:00.000Z", late: true },
  ];
  await act(async () => root.render(<PluginChanges projectId="p1" busy={false} />));
  expect(document.body.textContent).toContain("not recorded yet");
  expect(document.body.textContent).toContain("Recorded late");
  // Each says what to do about it, so it wraps rather than being cut off.
  expect(document.querySelectorAll("small.project-plugin-note")).toHaveLength(2);
  // The unrecorded one has no file count and no Undo; the late one has both.
  expect(document.body.textContent).not.toContain("0 files");
  expect([...document.querySelectorAll("button")].filter((button) => button.textContent === "Undo")).toHaveLength(1);
});

it("switches Skills for every project here, beside the project's own and those its plugins bring", async () => {
  const onChanged = vi.fn();
  await act(async () => root.render(<ProjectPluginsSheet projectId="p1" open initialTab="skills" busy={false} onClose={() => {}} onChanged={onChanged} />));
  const groups = [...document.querySelectorAll(".project-plugins-section")].map((section) => [
    section.querySelector("h3")!.firstChild!.textContent,
    ...[...section.querySelectorAll(".project-plugin-text strong")].map((name) => name.textContent),
  ]);
  // Only plugins running here bring Skills: Tiles is off.
  expect(groups).toEqual([
    ["This project", "Pixel 16"],
    ["All projects", "Hit Feel", "Pixel 16", "Level Pacing"],
    ["From plugins", "Godot", "Game Studio"],
  ]);
  // The project's own Pixel 16 wins over the one for every project.
  expect(toggle("Pixel 16").disabled).toBe(true);
  expect(toggle("Level Pacing").getAttribute("aria-checked")).toBe("false");
  expect(document.querySelector(".project-skills-count")?.textContent).toBe("5 Skills on here");
  expect([...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(["Plugins2", "Skills5"]);

  await act(async () => toggle("Hit Feel").click());
  expect(api.setProjectSkillOn).toHaveBeenCalledWith("p1", "hit-feel", false);
  expect(onChanged).toHaveBeenCalledOnce();
  expect(document.querySelector(".project-skills-count")?.textContent).toBe("4 Skills on here");
});
