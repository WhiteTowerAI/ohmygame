// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectState } from "../src/shared/contracts.js";
import type { StorePlugin } from "../src/shared/plugins.js";
import type { InspectSkillsResult, InstalledSkill, SkillsView } from "../src/shared/skills.js";

let view: SkillsView = { global: [] };
let files: Record<string, string> = {};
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
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const render = (route?: Parameters<typeof SkillsPage>[0]["skill"]) => act(async () => {
    root.render(<SkillsPage skill={route} onOpenSkill={onOpenSkill} onOpenPlugin={onOpenPlugin} onTryPlugin={async () => undefined} />);
  });
  const groups = () => [...host.querySelectorAll(".skills-group")].map((group) => [
    group.querySelector("h2")!.firstChild!.textContent,
    ...[...group.querySelectorAll(".skills-row-title strong")].map((title) => title.textContent),
  ]);
  const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);
  const type = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("lists Skills for every project, each project's own and those plugins that are on bring", async () => {
    await render();
    expect(groups()).toEqual([
      ["All projects", "Hit Feel", "Difficulty Curve"],
      ["Star Miner", "Pixel 16"],
      ["From plugins", "Godot"],
    ]);
    expect(host.querySelector(".skills-row-source")?.textContent).toBe("GitHub · acme/skills");

    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "pixel");
    expect(groups()).toEqual([["Star Miner", "Pixel 16"]]);

    await type(host.querySelector<HTMLInputElement>('input[type="search"]')!, "");
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".skills-row-open")].at(-1)!.click());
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
});
