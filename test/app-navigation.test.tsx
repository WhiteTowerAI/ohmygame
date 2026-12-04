// @vitest-environment happy-dom
import i18next from "i18next";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyState, useAppNavigation } from "../src/renderer/app-navigation.js";
import {
  conversationHash,
  projectHash,
  projectsHash,
  settingsHash,
} from "../src/renderer/routes.js";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let navigation: ReturnType<typeof useAppNavigation>;

function Harness() {
  navigation = useAppNavigation();
  return (
    <button onClick={() => navigation.navigate(navigation.projectReturnTo)}>
      {navigation.projectBackLabel}
    </button>
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(hash: string, state: unknown = null) {
  window.history.replaceState(state, "", hash);
  await act(async () => root.render(<Harness />));
}

async function navigate(hash: string, replace = false) {
  await act(async () => navigation.navigate(hash, { replace }));
}

async function followHash(hash: string) {
  await act(async () => {
    const changed = new Promise<void>((resolve) =>
      window.addEventListener("hashchange", () => resolve(), { once: true }),
    );
    window.location.hash = hash;
    await changed;
  });
}

async function traverseHistory(delta: number) {
  await act(async () => {
    const changed = new Promise<void>((resolve) =>
      window.addEventListener("popstate", () => resolve(), { once: true }),
    );
    window.history.go(delta);
    await changed;
  });
}

describe("project return navigation", () => {
  it("labels the return destination in Simplified Chinese", async () => {
    const previousLanguage = i18next.language;
    try {
      await i18next.changeLanguage("zh-CN");
      await mount("#/community/games");
      await navigate(projectHash("project"));
      expect(container.textContent).toBe("返回社区");
    } finally {
      await i18next.changeLanguage(previousLanguage);
    }
  });

  it.each([
    ["#/", "Home"],
    ["#/community/games", "Community"],
    ["#/skills", "Skills"],
    ["#/skills/global/hit-feel", "Skills"],
    ["#/plugins", "Plugins"],
    ["#/plugins/plugin", "Plugins"],
  ])(
    "returns a project opened from %s to its entry page",
    async (hash, label) => {
      await mount(hash);
      await navigate(projectHash("project"));
      expect(container.textContent).toBe(`Back to ${label}`);
      await act(async () => container.querySelector("button")!.click());
      expect(window.location.hash).toBe(hash);
    },
  );

  it("keeps all list filters after conversation changes, design changes, and a reload", async () => {
    const hash = projectsHash({
      projectType: "web-game",
      query: "Garden & Forest",
      sort: "name",
    });
    await mount(hash);
    await navigate(projectHash("project"));
    await navigate(conversationHash("project", "first"), true);
    await navigate(conversationHash("project", "second"));
    await navigate(conversationHash("project", "second", "design"));
    const historyLength = window.history.length;
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
    expect(window.history.length).toBe(historyLength);
    expect(navigation.projectReturnTo).toBe(hash);
    await navigate(navigation.projectReturnTo);
    expect(navigation.route).toEqual({
      page: "projects",
      projectType: "web-game",
      query: "Garden & Forest",
      sort: "name",
    });
  });

  it("captures plain hash links and inherits the entry when opening another project from the canvas", async () => {
    await mount("#/community/games");
    await followHash(projectHash("canvas"));
    expect(navigation.route).toEqual({ page: "project", projectId: "canvas" });
    await navigate(conversationHash("canvas", "chat"), true);
    await followHash(projectHash("game"));
    expect(navigation.route).toEqual({ page: "project", projectId: "game" });
    expect(navigation.projectReturnTo).toBe("#/community/games");
  });

  it("restores each project's own entry through browser back and forward", async () => {
    await mount("#/community/games");
    await navigate(projectHash("first"));
    await navigate("#/plugins");
    await navigate(projectHash("second"));
    await traverseHistory(-2);
    expect(navigation.route).toEqual({ page: "project", projectId: "first" });
    expect(navigation.projectReturnTo).toBe("#/community/games");
    await traverseHistory(2);
    expect(navigation.route).toEqual({ page: "project", projectId: "second" });
    expect(navigation.projectReturnTo).toBe("#/plugins");
  });

  it("uses Projects for a direct project link instead of another site's history", async () => {
    await mount(conversationHash("project", "chat", "design"));
    expect(navigation.projectReturnTo).toBe("#/projects");
    expect(container.textContent).toBe("Back to Projects");
  });

  it.each([
    "https://example.com",
    "#/unknown",
    "#/projects/other",
    "#/playtest/project",
    "#/thumbnail/project/node",
    null,
    42,
  ])("ignores an invalid saved return target: %s", async (projectReturnTo) => {
    await mount(projectHash("project"), { projectReturnTo });
    expect(navigation.projectReturnTo).toBe("#/projects");
  });

  it("keeps the plugin's canonical address as the project entry", async () => {
    await mount("#/settings/plugins/plugin", { settingsEntry: true });
    expect(window.location.hash).toBe("#/plugins/plugin");
    expect(window.history.state.settingsEntry).toBe(true);
    await navigate(conversationHash("project", "chat", "design"));
    expect(navigation.projectReturnTo).toBe("#/plugins/plugin");
  });

  it("keeps the Plugins tab in the address and as the project entry", async () => {
    await mount("#/plugins?tab=mine");
    expect(window.location.hash).toBe("#/plugins?tab=mine");
    expect(navigation.route).toEqual({ page: "plugins", tab: "mine" });
    await navigate(conversationHash("project", "chat", "design"));
    expect(navigation.projectReturnTo).toBe("#/plugins?tab=mine");
  });

  it("opens Discover at a link's section once, though the browser reports the change twice", async () => {
    await mount("#/settings/agents");
    await act(async () => {
      const changed = new Promise<void>((resolve) => window.addEventListener("hashchange", () => resolve(), { once: true }));
      window.location.hash = "#/plugins?section=agent";
      // Chromium fires popstate before hashchange; the first read trims the section from the address.
      window.dispatchEvent(new PopStateEvent("popstate"));
      await changed;
    });
    expect(window.location.hash).toBe("#/plugins");
    expect(navigation.route).toEqual({ page: "plugins", section: "agent" });
  });

  it("opens Providers filtered to a link's kind once, trims the address, and resets on a plain Providers visit", async () => {
    await mount("#/projects/project");
    await act(async () => {
      const changed = new Promise<void>((resolve) => window.addEventListener("hashchange", () => resolve(), { once: true }));
      window.location.hash = "#/settings/providers?kind=video";
      window.dispatchEvent(new PopStateEvent("popstate"));
      await changed;
    });
    expect(window.location.hash).toBe("#/settings/providers");
    expect(navigation.route).toEqual({ page: "settings", section: "providers", kind: "video" });
    await act(async () => navigation.navigate(settingsHash("providers"), { replace: true, state: historyState() }));
    expect(navigation.route).toEqual({ page: "settings", section: "providers" });
  });

  it("keeps an installed plugin selected in its canonical address", async () => {
    const hash = "#/plugins/acme%2Fmaker?tab=installed";
    await mount(hash);
    expect(window.location.hash).toBe(hash);
    expect(navigation.route).toEqual({ page: "plugins", pluginId: "acme/maker", tab: "installed" });
    // One opened from Mine keeps that tab too.
    await navigate("#/plugins/personal%2Fnotes?tab=mine");
    expect(window.location.hash).toBe("#/plugins/personal%2Fnotes?tab=mine");
    await navigate(hash);
    await navigate(projectHash("project"));
    expect(navigation.projectReturnTo).toBe(hash);
  });

  it("restores a saved Settings plugin return link at its new address", async () => {
    await mount(projectHash("project"), { projectReturnTo: "#/settings/plugins/plugin" });
    expect(navigation.projectReturnTo).toBe("#/plugins/plugin");
    expect(container.textContent).toBe("Back to Plugins");
    await act(async () => container.querySelector("button")!.click());
    expect(navigation.route).toEqual({ page: "plugins", pluginId: "plugin" });
  });
});

describe("leaving Settings", () => {
  it("goes back to the page it was opened from, keeping that page's own way back", async () => {
    await mount("#/community/games");
    await navigate(projectHash("project"));
    await navigate(settingsHash("general"));
    // Moving between sections keeps the way out.
    await act(async () => navigation.navigate(settingsHash("appearance"), { replace: true, state: historyState() }));
    await act(async () => navigation.leaveSettings());
    expect(navigation.route).toEqual({ page: "project", projectId: "project" });
    expect(navigation.projectReturnTo).toBe("#/community/games");    // Another project opened from Settings goes back where Settings would, not to Settings.
    await navigate(settingsHash("general"));
    await navigate(projectHash("other"));
    expect(navigation.projectReturnTo).toBe("#/community/games");
  });
});
