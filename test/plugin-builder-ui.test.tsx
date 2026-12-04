// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginBuilder } from "../src/renderer/plugin-builder.js";
import type { PluginIcon } from "../src/shared/plugins.js";
import type { PluginSetupSummary } from "../src/shared/plugin-setup.js";
import type { ProjectWorkspace } from "../src/renderer/project-shell.js";
import i18next from "i18next";

vi.mock("../src/renderer/auth.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/renderer/auth.js")>(),
  useAuth: () => ({ state: { status: "signed-out" }, openSignIn: () => {} }),
}));

// The project's chat is the project shell's; here it only places the workspace's parts, as the shell does.
const shell = vi.hoisted(() => ({ busy: false, asked: [] as string[], opened: [] as string[], props: undefined as undefined | { projectId: string; workspace: ProjectWorkspace } }));
vi.mock("../src/renderer/project-shell.js", async () => {
  const { useState } = await import("react");
  const { createPanelNodes } = await import("../src/renderer/panel-layout.js");
  return {
    ProjectShell: (props: { projectId: string; workspace: ProjectWorkspace }) => {
      shell.props = props;
      const [top, setTop] = useState<HTMLElement | null>(null);
      const [panel] = useState(createPanelNodes);
      return <div className="project-frame">
        {props.workspace.rail({ items: [], current: undefined, onOpen: () => {}, onNew: () => {} })}
        <header className="project-top"><span ref={setTop} /></header>
        <div className="workspace-panel" ref={node => { if (node && !node.contains(panel.body)) node.append(panel.toolbar, panel.body); }} />
        {top ? props.workspace.render({ busy: shell.busy, revision: 0, ask: text => shell.asked.push(text), openFile: path => shell.opened.push(path), top, panel }) : null}
      </div>;
    },
  };
});

const sessionId = "a1234567-1234-1234-1234-123456789abc";
const storeId = "personal/review";
const state: PluginSetupSummary = {
  id: sessionId, projectId: "project", pluginId: storeId, title: "Review", status: "installed",
  createdAt: 0, updatedAt: 0,
};
const stored = {
  id: storeId, version: "0.1.0", displayName: "Review", description: "Review game design", bundled: false, everyProject: true,
  capabilities: [], examples: [], settings: [], skills: [], adds: { projectTypes: [], panels: [], commands: [], mcpServers: [], modelProviders: [], agents: [], tools: 0, skills: 0 },
};
const draftPlugin = { id: storeId, version: "0.1.0", displayName: "Review", description: "Review game design", appWide: true, asks: [], skills: [], mcpServers: [], settings: false, adds: stored.adds };
const revision = "a".repeat(64);
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let installed: boolean;
let installationFailed: boolean;
let requests: string[];
let everyProject: boolean;
let draftIcon: PluginIcon | undefined;
/** The package's files: two images an icon can be, and others it can't. */
const draftFiles = [{ path: "SKILL.md" }, { path: "assets/logo.svg" }, { path: "media/cover.png" }, { path: "media/clip.gif" }];
let iconChanged: boolean;
let savedIcon: unknown;
let hasSettings: boolean;
let draftAsks: string[];
let updated: boolean;
let hasDraft: boolean;
let working: boolean;
let sessions: Array<{ id: string; projectId?: string; title: string; status: string; pluginId?: string; createdAt: number; updatedAt: number }>;
let spoken: Record<string, number>;
let draftNative: unknown;
let runAllowed: boolean;
let runs: unknown[];
let logEntries: Array<{ at: string; level: string; source: string; text: string }>;
let draftUpdate: unknown;
let github: Record<string, unknown>;
let publishAnswers: Response[];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  window.location.hash = `#/plugins/builder/${sessionId}`;
  installed = true;
  installationFailed = false;
  requests = [];
  everyProject = true; shell.busy = false; shell.asked = []; shell.opened = []; shell.props = undefined;
  draftIcon = undefined; iconChanged = false; savedIcon = undefined;
  hasSettings = false; draftAsks = []; updated = false; hasDraft = true; working = false; sessions = []; spoken = {};
  draftNative = undefined; runAllowed = false; runs = []; logEntries = []; draftUpdate = undefined;
  github = {}; publishAnswers = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const route = new URL(url, "http://localhost").pathname.replace(/^\/api/, "");
    const method = init.method ?? "GET";
    requests.push(`${method} ${route}`);
    if (route === `/plugins/setup-sessions/${sessionId}/icon` && method === "PUT") {
      const input = JSON.parse(String(init.body)); savedIcon = input;
      draftIcon = input.icon ?? undefined; iconChanged = true;
      return Response.json({ path: "review", installedRevision: installed ? revision : undefined, plugin: { ...draftPlugin, icon: draftIcon }, revision: "b".repeat(64), files: [], errors: [], checks: {} });
    }
    if (route === "/health") return Response.json({ status: "ok" });
    if (route === "/github/account" && method === "GET") return Response.json(github);
    if (route === "/github/account/sign-in" && method === "POST") {
      github = { signIn: { userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", expiresAt: "2026-01-01T00:15:00Z" } };
      return Response.json(github);
    }
    if (route === "/github/account" && method === "DELETE") { github = {}; return new Response(null, { status: 204 }); }
    if (route === `/plugin-store/${storeId}/publish-github` && method === "POST") return publishAnswers.shift()!;
    if (route === `/plugin-store/${storeId}/log`) return Response.json({ entries: logEntries, quarantined: false });
    if (route === "/projects" && method === "GET") return Response.json([{ id: "game", name: "Space game", type: "web-game", updatedAt: "2026-01-01" }]);
    if (route === `/plugins/setup-sessions/${sessionId}/allow-run` && method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({ key: "k".repeat(32) });
      runAllowed = true;
      return Response.json({});
    }
    if (route === `/plugins/setup-sessions/${sessionId}/run` && method === "POST") {
      runs.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: { said: "hello" }, log: [{ at: "", level: "info", source: "console", text: "greeting" }] });
    }
    if (route === "/plugins/setup-sessions" && method === "GET") return Response.json(sessions);
    if (/^\/projects\/[^/]+\/conversations\/archived$/.test(route)) return Response.json([]);
    const listed = /^\/projects\/([^/]+)\/conversations$/.exec(route);
    if (listed) return Response.json(spoken[listed[1]!] === undefined ? [] : [{ id: "c", projectId: listed[1], title: "Chat", createdAt: "", updatedAt: "", messageCount: spoken[listed[1]!] }]);
    if (route === "/plugins/setup-sessions" && method === "POST") return Response.json({ ...state, id: "created" });
    if (route === `/plugins/setup-sessions/${sessionId}/draft` && !hasDraft) return Response.json({ files: [], errors: [] });
    if (route === `/plugins/setup-sessions/${sessionId}` && !hasDraft) return Response.json({ ...state, pluginId: undefined, title: "New plugin", status: working ? "working" : "idle", busy: working });
    if (route === "/models") return Response.json({ models: [], providers: [] });
    if (route === `/plugins/setup-sessions/${sessionId}/install` && method === "POST") {
      if (hasSettings) {
        updated = true;
        return Response.json(state);
      }
      installed = true;
      installationFailed = true;
      return Response.json({ error: "Configuration could not be saved" }, { status: 409 });
    }
    const currentState = { ...state, pluginId: storeId, mode: "create" };
    if (route === "/plugin-store/plugins") return Response.json(installed ? [{ ...stored, revision: updated ? "new" : "old", ...(hasSettings ? { settings: [{ name: "token", type: "text", title: "Token", required: false }] } : {}), everyProject, grants: { enabled: true, allowed: [] } }] : []);
    if (route === `/plugin-store/${storeId}/configuration`) return Response.json({ token: { type: "text", value: null } });
    if (route === `/plugin-store/${storeId}/every-project` && method === "PUT") {
      everyProject = JSON.parse(init.body as string).on;
      return new Response(null, { status: 204 });
    }
    if (route === `/plugin-store/${storeId}/0.1.0` && method === "DELETE") {
      installed = false;
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      if (route !== `/plugins/setup-sessions/${sessionId}`) throw new Error(`Unexpected request: ${route}`);
      return new Response(null, { status: 204 });
    }
    if (route === `/plugins/setup-sessions/${sessionId}`) return Response.json(installationFailed ? { ...state, pluginId: storeId, status: "error", error: "Configuration could not be saved" } : installed ? currentState : { ...currentState, pluginId: undefined, status: "ready" });
    if (route === `/plugins/setup-sessions/${sessionId}/draft`) return Response.json({ path: "review", revision: iconChanged ? "b".repeat(64) : revision, installedRevision: updated ? "b".repeat(64) : installed && !installationFailed ? revision : undefined, plugin: { ...draftPlugin, icon: draftIcon, asks: draftAsks, ...(draftNative ? { native: draftNative } : {}) }, files: draftFiles, errors: [], ...(draftNative ? { runAllowed } : {}), ...(draftUpdate ? { update: draftUpdate } : {}) });
    throw new Error(`Unexpected request: ${route}`);
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  await i18next.changeLanguage("en");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const routing = { onNavigate: () => {}, onOpenConversation: () => {} };
const button = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
/** An entry in the menu under the plugin's name, which stays open for a look. */
const menuEntry = async (label: string) => {
  if (!document.querySelector('[role="menu"]')) await act(async () => container.querySelector<HTMLButtonElement>(".project-name")!.click());
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === label);
};
const choose = async (label: string) => {
  const entry = await menuEntry(label);
  await act(async () => entry!.click());
};
/** Answers the delete confirmation, which is a dialog rather than the browser's confirm. */
const answer = async (choice: "Delete" | "Uninstall" | "Cancel") => {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).toBeTruthy();
  await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === choice)!.click());
};

describe("Plugin Builder removal controls", () => {
  it("deletes an installed workspace independently of uninstalling its plugin", async () => {
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await choose("Delete plugin draft");
    await answer("Cancel");
    expect(requests.filter(request => request.startsWith("DELETE"))).toEqual([]);
    await choose("Delete plugin draft");
    await answer("Delete");
    expect(requests.filter(request => request.startsWith("DELETE"))).toEqual([`DELETE /plugins/setup-sessions/${sessionId}`]);
    expect(installed).toBe(true);
    expect(window.location.hash).toBe("#/plugins?tab=installed");
  });

  it("toggles the installed plugin from Builder without uninstalling it", async () => {
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await act(async () => button("Turn Review on in every project").click());
    expect(requests).toContain(`PUT /plugin-store/${storeId}/every-project`);
    expect(button("Turn Review on in every project").getAttribute("aria-checked")).toBe("false");
    expect(requests.filter(request => request.startsWith("DELETE"))).toEqual([]);
    expect(installed).toBe(true);
  });

  it("honors cancellation and changes the installed view back to an installable draft after uninstalling", async () => {
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await choose("Export as a package");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Export Review as a package");
    await answer("Cancel");
    await choose("Uninstall plugin");
    await answer("Cancel");
    expect(requests.filter(request => request.startsWith("DELETE"))).toEqual([]);
    await choose("Uninstall plugin");
    await answer("Uninstall");
    expect(requests).toContain(`DELETE /plugin-store/${storeId}/0.1.0`);
    expect(await menuEntry("Uninstall plugin")).toBeUndefined();
    expect(await menuEntry("Export as a package")).toBeUndefined();
    expect(await menuEntry("Delete plugin draft")).toBeDefined();
    const install = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Install plugin");
    expect(install?.disabled).toBe(false);
  });

  it("publishes to GitHub once signed in with a code, and says when the version is already released", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await choose("Publish to GitHub");
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
    const press = async (label: string) => act(async () => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === label)!.click());
    expect(dialog().textContent).toContain("Sign in with GitHub to publish");
    await press("Sign in with GitHub");
    expect(dialog().textContent).toContain("ABCD-1234");
    expect(opened).toHaveBeenCalledWith("https://github.com/login/device", "_blank", "noopener,noreferrer");
    // Opening GitHub again is the main action while the code waits.
    expect([...dialog().querySelectorAll("button")].map(item => item.textContent)).toContain("Copy code and open GitHub");
    await press("Cancel");

    github = { login: "Octo" };
    await choose("Publish to GitHub");
    expect(dialog().querySelector(".plugin-publish-login")?.textContent).toBe("Octo");
    expect(dialog().querySelector(".plugin-publish-facts")?.textContent).toContain("Repositorygithub.com/Octo/review");
    publishAnswers.push(Response.json({ error: "Version 0.1.0 of octo/review is already released on GitHub. Raise the plugin's version, then publish again." }, { status: 409 }));
    await press("Publish");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("already released on GitHub");
    publishAnswers.push(Response.json({ id: "octo/review", version: "0.1.0", repository: "https://github.com/Octo/review", release: "https://github.com/Octo/review/releases/tag/v0.1.0" }));
    await press("Publish");
    expect(dialog().querySelector(".plugin-publish-done")?.textContent).toContain("0.1.0 published");
    expect(dialog().textContent).toContain("Then install octo/review");
    await press("Done");

    await choose("Publish to GitHub");
    await press("Sign out");
    expect(requests).toContain("DELETE /github/account");
    expect(dialog().textContent).toContain("Sign in with GitHub to publish");
  });

  it("deletes an uninstalled workspace before returning to Plugins", async () => {
    installed = false;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await choose("Delete plugin draft");
    await answer("Delete");
    expect(requests).toContain(`DELETE /plugins/setup-sessions/${sessionId}`);
    expect(window.location.hash).toBe("#/plugins?tab=installed");
  });

  it("reloads the settings form once an update is installed", async () => {
    hasSettings = true; iconChanged = true;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    const reads = () => requests.filter(request => request === `GET /plugin-store/${storeId}/configuration`).length;
    expect(reads()).toBe(1);
    const update = [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Update plugin")!;
    await act(async () => update.click());
    expect(reads()).toBe(2);
  });

  it("reloads the settings form on Refresh only when the installed package changed", async () => {
    hasSettings = true;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    const reads = () => requests.filter(request => request === `GET /plugin-store/${storeId}/configuration`).length;
    const refresh = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh plugin preview"]')!;
    await act(async () => refresh.click());
    expect(reads()).toBe(1);
    updated = true;
    await act(async () => refresh.click());
    expect(reads()).toBe(2);
  });

  it("refreshes after a partial installation failure so uninstall and retry stay available", async () => {
    installed = false;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    const install = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Install plugin")!;
    await act(async () => install.click());
    expect(await menuEntry("Uninstall plugin")).toBeDefined();
    expect(await menuEntry("Delete plugin draft")).toBeDefined();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Configuration could not be saved");
    const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Update plugin");
    expect(retry?.disabled).toBe(false);
  });
});


describe("Plugin Builder layout", () => {
  it("opens the workspace's project with its chat, and offers ways to begin until there is a draft", async () => {
    hasDraft = false;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    expect(shell.props?.projectId).toBe("project");
    expect(shell.props?.workspace.placeholder).toBe("Describe what your plugin should do…");
    expect(container.querySelector(".project-name")?.textContent).toBe("New plugin");
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>(".plugin-builder-starters button")].find(item => item.textContent === "Panel")!.click());
    expect(shell.asked).toEqual(["Make a panel in the project workspace that shows "]);
    expect([...container.querySelectorAll(".plugin-builder-starters button")].map((item) => item.textContent)).not.toContain("Skill");
  });

  it("says the draft is being written while the agent works", async () => {
    hasDraft = false; shell.busy = true;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    expect(container.querySelector(".workspace-panel")?.textContent).toContain("The assistant is writing the draft…");
    expect(container.querySelector(".project-status")?.textContent).toBe("Working…");
  });

  it("shows one Settings heading once installed", async () => {
    hasSettings = true;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    expect([...container.querySelectorAll(".plugin-builder-overview h2")].filter(heading => heading.textContent === "Settings")).toHaveLength(1);
  });

  it("lists what a draft asks for as its plugin page does, and warns when it runs its own code", async () => {
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    expect(container.querySelector(".plugin-builder-overview")?.textContent).not.toContain("It runs its own code on this computer");
    draftAsks = ["native"];
    await act(async () => button("Refresh plugin preview").click());
    expect(container.querySelector(".plugin-builder-overview .plugin-capability-list")?.textContent).toContain("Run its own code on this computer");
    expect(container.querySelector(".plugin-builder-overview")?.textContent).toContain("It runs its own code on this computer");
  });

  it("runs the draft's code only once the person allows it, with input they write, and shows what came back", async () => {
    draftAsks = ["native"];
    draftNative = { key: "k".repeat(32), tools: [{ name: "greet", input: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }], commands: [{ id: "count", title: "Count" }], hooks: ["turn.completed"] };
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    const section = () => container.querySelector<HTMLElement>('[aria-label="Try its code"]')!;
    expect(section().textContent).toContain("Allow its code to run here");
    expect(button("Run greet")).toBeNull();
    await act(async () => [...section().querySelectorAll("button")].find(item => item.textContent === "Allow its code to run here")!.click());
    expect(requests).toContain(`POST /plugins/setup-sessions/${sessionId}/allow-run`);
    expect(section().textContent).toContain("Count");
    expect(section().textContent).toContain("turn.completed");

    await act(async () => button("Run greet").click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    // The input starts from the tool's schema.
    expect(JSON.parse(dialog.querySelector("textarea")!.value)).toEqual({ name: "" });
    await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Run")!.click());
    expect(runs).toEqual([{ tool: "greet", input: { name: "" } }]);
    expect(dialog.textContent).toContain('"said": "hello"');
    expect(dialog.textContent).toContain("info: greeting");
  });

  it("offers to try the installed plugin in a project once the draft is what is installed", async () => {
    const tried: Array<{ prompt: string; projectId?: string; turnOn?: string }> = [];
    const onTryPlugin = async (target: { turnOn?: string }, prompt: string, projectId?: string) => { tried.push({ prompt, projectId, turnOn: target.turnOn }); };
    iconChanged = true;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} onTryPlugin={onTryPlugin} />));
    // Changes that aren't installed aren't what would be tried.
    const tryButton = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Try in a project");
    expect(tryButton()).toBeUndefined();
    iconChanged = false;
    await act(async () => button("Refresh plugin preview").click());
    await act(async () => tryButton()!.click());
    const picker = container.querySelector<HTMLElement>(".plugin-try-popover")!;
    expect(picker.textContent).toContain("Space game");
    await act(async () => picker.querySelector<HTMLButtonElement>(".project-switcher-item")!.click());
    // With no examples of its own, it starts with a prompt that names it.
    expect(tried).toEqual([{ prompt: "Show me what Review can do here.", projectId: "game", turnOn: storeId }]);
  });

  it("says when the installed version logged errors, and asks its agent to fix them", async () => {
    logEntries = [{ at: "2026-11-18T00:00:00Z", level: "error", source: "call", text: "Tool greet failed: x is undefined" }, { at: "2026-11-18T00:00:01Z", level: "info", source: "console", text: "ok" }];
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    const alert = [...container.querySelectorAll<HTMLElement>(".plugin-builder-panel [role=alert], .plugin-builder-panel .ui-alert")].find(item => item.textContent?.includes("logged 1 error"));
    expect(alert).toBeTruthy();
    await act(async () => [...alert!.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "View log")!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Fix with AI")!.click());
    // The request goes to this workspace's composer, in English, with what was logged.
    expect(shell.asked).toHaveLength(1);
    expect(shell.asked[0]).toContain("The installed version of this plugin logged these errors.");
    expect(shell.asked[0]).toContain("ERROR [call] Tool greet failed: x is undefined");
    // Only what went wrong: what it printed besides isn't an error to chase.
    expect(shell.asked[0]).not.toContain("[console] ok");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("puts a request left by Fix with AI elsewhere in the composer when the workspace opens", async () => {
    sessions = [{ id: sessionId, projectId: "project", title: "Review", status: "installed", pluginId: storeId, createdAt: 0, updatedAt: 0 }];
    const { openPluginBuilder } = await import("../src/renderer/plugin-builder-navigation.js");
    await act(async () => openPluginBuilder(storeId, { prompt: "Fix it" }));
    expect(window.location.hash).toBe(`#/plugins/builder/${sessionId}`);
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    expect(shell.asked).toEqual(["Fix it"]);
  });

  it("says what an update changes, and asks before allowing what it asks for more", async () => {
    iconChanged = true; hasSettings = true;
    draftUpdate = { version: { from: "0.1.0", to: "0.1.0" }, asks: { added: ["network:api.example.com"], removed: [] }, files: { added: ["notes.md"], removed: ["old.md"], changed: ["SKILL.md"] } };
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    const section = container.querySelector<HTMLElement>('[aria-label="This update"]')!;
    expect(section.textContent).toContain("v0.1.0");
    expect(section.textContent).toContain("The version is the same as the installed one");
    expect(section.textContent).toContain("It asks for 1 more thing than the installed version");
    expect(section.textContent).toContain("3 files changed");
    const update = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Update plugin")!;
    await act(async () => update().click());
    // Nothing installs until the person allows what it asks for more.
    expect(requests).not.toContain(`POST /plugins/setup-sessions/${sessionId}/install`);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Allow what the update asks for?");
    await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Update plugin")!.click());
    expect(requests).toContain(`POST /plugins/setup-sessions/${sessionId}/install`);
  });

  it("says in the top bar when the draft has changes that are not installed", async () => {
    iconChanged = true;
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    expect(container.querySelector(".project-status")?.textContent).toBe("Checks passed · Changes not installed");
  });

  it("lists the workspaces in the rail, the open one marked, and offers a new plugin", async () => {
    sessions = [
      { id: sessionId, title: "Review", status: "installed", pluginId: storeId, createdAt: 0, updatedAt: 2 },
      { id: "other", title: "Older", status: "ready", createdAt: 0, updatedAt: 1 },
    ];
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    const items = [...container.querySelectorAll<HTMLButtonElement>(".plugin-builder-rail-item")];
    expect(items.map(item => item.getAttribute("aria-label"))).toEqual(["Review", "Older"]);
    expect(items[0]?.getAttribute("aria-current")).toBe("page");
    // Each lists its conversations on hover, as a project does.
    expect(items[1]?.getAttribute("aria-haspopup")).toBe("dialog");
    await act(async () => items[1]!.click());
    expect(window.location.hash).toBe("#/plugins/builder/other");
  });

  it("opens a workspace nothing was said in for a new plugin, and only then makes one", async () => {
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await act(async () => button("New plugin").click());
    expect(requests).toContain("POST /plugins/setup-sessions");
    expect(window.location.hash).toBe("#/plugins/builder/created");
    requests = [];
    sessions = [{ id: "blank", projectId: "blank-project", title: "New plugin", status: "idle", createdAt: 0, updatedAt: 0 }];
    spoken = { "blank-project": 0 };
    await act(async () => button("New plugin").click());
    expect(requests).not.toContain("POST /plugins/setup-sessions");
    expect(window.location.hash).toBe("#/plugins/builder/blank");
    // One something was said in is left as it is, though it couldn't be named.
    spoken = { "blank-project": 2 };
    window.location.hash = "";
    await act(async () => button("New plugin").click());
    expect(requests).toContain("POST /plugins/setup-sessions");
    expect(window.location.hash).toBe("#/plugins/builder/created");
  });
});

describe("Plugin Builder icons", () => {
  const input = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  const modalButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(element => element.textContent === text)!;
  const tiles = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] .plugin-icon-tile[aria-pressed]')];
  const tile = (name: string) => tiles().find(element => element.textContent === name)!;
  async function upload(file: File, label = "Plugin icon image") {
    await act(async () => {
      Object.defineProperty(input(label), "files", { value: [file], configurable: true });
      input(label).dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  it("translates picker labels and validation notices into Chinese", async () => {
    await i18next.changeLanguage("zh-CN");
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await act(async () => button("更改插件图标").click());
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("插件图标");
    await upload(new File(["image"], "icon.gif"), "插件图标图片");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("请选择不超过 1 MB 的 PNG、WebP 或 SVG 图片");
  });
  it("offers the package's images as tiles and saves the one picked", async () => {
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await act(async () => button("Change plugin icon").click());
    // Only images an icon can be, with no path to type.
    expect(tiles().map(element => element.textContent)).toEqual(["logo.svg", "cover.png"]);
    expect(document.querySelector('[aria-label="Plugin icon path"]')).toBeNull();
    expect(modalButton("Save icon").disabled).toBe(true);
    await act(async () => tile("logo.svg").click());
    expect(tile("logo.svg").getAttribute("aria-pressed")).toBe("true");
    await act(async () => modalButton("Save icon").click());
    expect(savedIcon).toEqual({ revision, icon: { type: "asset", path: "./assets/logo.svg" } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect([...container.querySelectorAll<HTMLButtonElement>("button")].find(element => element.textContent === "Update plugin")?.disabled).toBe(false);
    expect(requests.filter(request => request === `GET /plugins/setup-sessions/${sessionId}/draft`)).toHaveLength(1);
  });
  it("starts on the current icon and restores the default", async () => {
    draftIcon = { type: "asset", path: "./media/cover.png" };
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await act(async () => button("Change plugin icon").click());
    expect(tile("cover.png").getAttribute("aria-pressed")).toBe("true");
    await act(async () => modalButton("Use default").click());
    expect(savedIcon).toEqual({ revision, icon: null });
  });
  it("uploads a chosen image", async () => {
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:icon-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    await act(async () => button("Change plugin icon").click());
    const file = new File(["test-image"], "logo-upload.svg", { type: "image/svg+xml" });
    await upload(file);
    expect(createUrl).toHaveBeenCalledWith(file);
    // The upload is a tile of its own, picked.
    expect(tile("logo-upload.svg").getAttribute("aria-pressed")).toBe("true");
    expect(tile("logo-upload.svg").querySelector("img")?.getAttribute("src")).toBe("blob:icon-preview");
    await act(async () => { modalButton("Save icon").click(); await vi.waitFor(() => expect(savedIcon).toBeDefined()); });
    expect(savedIcon).toEqual({ revision, image: { mediaType: "image/svg+xml", data: btoa("test-image") } });
  });

  it("closes on Escape and returns focus to the edit button", async () => {
    await act(async () => root.render(<PluginBuilder sessionId={sessionId} {...routing} />));
    button("Change plugin icon").focus();
    await act(async () => button("Change plugin icon").click());
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button("Change plugin icon"));
  });
});
