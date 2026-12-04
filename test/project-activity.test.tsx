// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentNoticesResponse } from "../src/shared/agent-notices.js";
import type { ProjectActivitySnapshot, ProjectAgentActivity, ProjectState } from "../src/shared/contracts.js";

let activity: ProjectAgentActivity[] = [];
let names: ProjectActivitySnapshot["names"] = [];
// Each stream starts with the current snapshot, as the daemon's does; push() sends a change to every open stream.
const streams = new Set<{ signal: AbortSignal; onSnapshot: (snapshot: ProjectActivitySnapshot) => void }>();
const streamActivity = vi.fn(async (signal: AbortSignal, onSnapshot: (snapshot: ProjectActivitySnapshot) => void) => {
  const stream = { signal, onSnapshot };
  streams.add(stream);
  onSnapshot({ activity, names });
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  streams.delete(stream);
});
let notices: AgentNoticesResponse;
const requestNotices = vi.fn(async () => notices);
const listProjects = vi.fn<() => Promise<ProjectState[]>>();
vi.doMock(path.resolve("src/renderer/api.ts"), async original => ({
  ...(await original<typeof import("../src/renderer/api.js")>()),
  listProjects,
  request: requestNotices,
  streamProjectActivity: streamActivity,
  waitForRuntime: async () => undefined,
  getProjectCover: async () => undefined,
}));
const publishSidebarProjects = vi.fn();
vi.doMock(path.resolve("src/renderer/sidebar-projects.ts"), async original => ({
  ...(await original<typeof import("../src/renderer/sidebar-projects.js")>()),
  publishSidebarProjects,
}));
vi.doMock(path.resolve("src/renderer/page-frame.tsx"), () => ({ PageFrame: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.doMock(path.resolve("src/renderer/project-prompt-creator.tsx"), () => ({ ProjectPromptCreator: () => null }));
// Home's Community shelf has its own test (home-explore); here it would need a signed-in state.
vi.doMock(path.resolve("src/renderer/home-community.tsx"), () => ({ HomeCommunity: () => null }));
vi.doMock(path.resolve("src/renderer/examples.tsx"), () => ({
  useExamples: () => ({ examples: [], covers: {} }),
  ExampleShelf: () => null,
}));
const { Home } = await import("../src/renderer/home.js");
const { ProjectsPage } = await import("../src/renderer/projects.js");
const { ProjectAttentionProvider, useViewedProjectResult } = await import("../src/renderer/project-attention.js");
const { useProjectActivity } = await import("../src/renderer/use-project-activity.js");
const { runtimeConnection, updateRuntimeConnection } = await import("../src/renderer/runtime-connection.js");

let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
let snapshot: ReturnType<typeof useProjectActivity>;
function Activity({ enabled = true }: { enabled?: boolean }) {
  snapshot = useProjectActivity(enabled);
  return null;
}
const noop = () => undefined;
const pages = [
  { name: "Home", type: "web-game", view: <Home onNavigate={noop} onOpen={noop} onOpenGame={noop} /> },
  { name: "Projects", type: "web-game", view: <ProjectsPage onNavigate={noop} onOpenProject={noop} onFiltersChange={noop} /> },
  { name: "Home with an Asset Canvas", type: "asset-canvas", view: <Home onNavigate={noop} onOpen={noop} onOpenGame={noop} /> },
] as const;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  activity = [];
  names = [];
  notices = { epoch: "one", latestSeq: 0, waiting: [], notices: [] };
  requestNotices.mockClear();
  streamActivity.mockClear();
  streams.clear();
  listProjects.mockReset().mockResolvedValue([]);
  updateRuntimeConnection({ status: "ready", generation: runtimeConnection().generation + 1, recovered: false });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const push = () => act(async () => {
  for (const stream of streams) stream.onSnapshot({ activity, names });
  await vi.advanceTimersByTimeAsync(2_000);
});

describe("project activity on project lists", () => {
  it("keeps both home pages free of creation shortcuts", async () => {
    for (const view of [pages[0].view, pages[2].view]) {
      await act(async () => root.render(view));
      expect(container.querySelector(".asset-template-launcher")).toBeNull();
      expect(container.querySelector(".asset-canvas-quick-start")).toBeNull();
    }
  });

  it.each(pages)("refreshes a generated name on $name without changing the cover", async ({ type, view }) => {
    const initial = { ...project("active", type), nameSource: "default" as const };
    listProjects.mockResolvedValue([initial]);
    await act(async () => root.render(view));
    const cover = container.querySelector(".project-card-preview")!.innerHTML;
    names = [{ ...initial, name: "Moon Garden", nameSource: "ai" }];
    await push();
    expect(container.querySelector(".project-card-name")?.textContent).toBe("Moon Garden");
    expect(container.querySelector(".project-card-preview")!.innerHTML).toBe(cover);
    // The sidebar's recent projects get the new name too.
    expect(publishSidebarProjects.mock.lastCall?.[0].map((item: ProjectState) => item.name)).toEqual(["Moon Garden"]);
    const calls = listProjects.mock.calls.length;
    await push();
    expect(listProjects).toHaveBeenCalledTimes(calls);
  });
  it("receives a name after a short turn without extra project requests", async () => {
    const initial = { ...project("active", "web-game"), nameSource: "default" as const };
    listProjects.mockResolvedValue([initial]);
    await act(async () => root.render(pages[1].view));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    const calls = listProjects.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(listProjects).toHaveBeenCalledTimes(calls);
    names = [{ ...initial, name: "Moon Garden", nameSource: "ai" }];
    await push();
    expect(container.querySelector(".project-card-name")?.textContent).toBe("Moon Garden");
    expect(listProjects).toHaveBeenCalledTimes(calls);
  });
  it.each(pages)("updates Working, Stopping and idle cards on $name", async ({ type, view }) => {
    listProjects.mockResolvedValue([project("active", type), project("idle", type)]);
    activity = [{ projectId: "active", status: "running" }];
    await act(async () => root.render(view));
    const active = container.querySelector('[aria-label="Open active"]')!;
    const idle = container.querySelector('[aria-label="Open idle"]')!;
    expect(active.querySelector('[role="status"]')?.textContent).toBe("Working");
    expect(idle.querySelector('[role="status"]')).toBeNull();
    expect(idle.querySelector(".project-card-time")).not.toBeNull();

    activity = [{ projectId: "active", status: "cancelling" }];
    await push();
    expect(active.querySelector('[role="status"]')?.textContent).toBe("Stopping");
    activity = [];
    await push();
    expect(active.querySelector('[role="status"]')).toBeNull();
    expect(active.querySelector(".project-card-time")).not.toBeNull();
  });

  it.each(pages)("opens no activity stream when $name has no projects", async ({ view }) => {
    await act(async () => root.render(view));
    await push();
    expect(container.querySelector(".project-card-open")).toBeNull();
    expect(streamActivity).not.toHaveBeenCalled();
  });
});

describe("project attention across routes", () => {
  const following = { current: true };
  function Conversation({ projectId, cursor, shown }: { projectId: string; cursor: number; shown: boolean }) {
    useViewedProjectResult(projectId, "chat", "one", cursor, shown, following);
    return null;
  }
  const attention = (name: string) => container.querySelector(`[aria-label="Open ${name}"]`)?.getAttribute("aria-description");

  it("keeps completion unread on both pages until the focused conversation has the result", async () => {
    listProjects.mockResolvedValue([project("alpha", "web-game"), project("beta", "web-game")]);
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const markResultRead = vi.fn(async () => undefined);
    vi.stubGlobal("ohMyGameDesktop", { notifications: { markResultRead } });
    let view = pages[0].view;
    const render = async (selected = "beta", cursor = 100, shown = true) => {
      await act(async () => root.render(<ProjectAttentionProvider>{view}
        <Conversation projectId={selected} cursor={cursor} shown={shown} />
      </ProjectAttentionProvider>));
    };
    await render();
    expect(markResultRead).toHaveBeenCalledExactlyOnceWith({ projectId: "beta", conversationId: "chat", epoch: "one", eventId: 100 });
    markResultRead.mockClear();
    notices = {
      ...notices,
      latestSeq: 2,
      notices: [
        { seq: 1, kind: "completed", projectId: "alpha", conversationId: "chat", resultEventId: 10, projectName: null, at: 0 },
        { seq: 2, kind: "failed", projectId: "beta", conversationId: "chat", resultEventId: 11, projectName: null, at: 0 },
      ],
    };
    await push();
    expect(attention("alpha")).toBe("New result");
    expect(attention("beta")).toBeNull();
    view = pages[1].view;
    await render();
    expect(attention("alpha")).toBe("New result");
    await act(async () => container.querySelector<HTMLButtonElement>('[role="radio"]:has([aria-label="List"])')!.click());
    expect(container.querySelector(".project-row .project-attention-mark.is-unread")).not.toBeNull();
    focus.mockReturnValue(false);
    await render("alpha", 50);
    expect(attention("alpha")).toBe("New result");
    focus.mockReturnValue(true);
    await render("alpha", 50, false);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(attention("alpha")).toBe("New result");
    expect(markResultRead).not.toHaveBeenCalled();
    await render("alpha", 9);
    expect(attention("alpha")).toBe("New result");
    await render("alpha", 10);
    expect(markResultRead.mock.calls).toEqual([9, 10].map((eventId) => [{ projectId: "alpha", conversationId: "chat", epoch: "one", eventId }]));
    expect(attention("alpha")).toBeNull();
    await push();
    expect(attention("alpha")).toBeNull();
    localStorage.removeItem("ohmygame:projects-layout");
  });

  it("keeps pending input separate and rejects read cursors from before a daemon restart", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    listProjects.mockResolvedValue([project("alpha", "web-game")]);
    notices = {
      ...notices,
      waiting: [{ id: "question", kind: "question", projectId: "alpha", conversationId: "chat" }],
    };
    await act(async () => root.render(<ProjectAttentionProvider>{pages[0].view}<Conversation projectId="alpha" cursor={100} shown /></ProjectAttentionProvider>));
    expect(attention("alpha")).toBe("Needs your input");
    notices = { ...notices, latestSeq: 1, notices: [
      { seq: 1, kind: "completed", projectId: "alpha", conversationId: "other", resultEventId: 10, projectName: null, at: 0 },
    ] };
    await push();
    expect(attention("alpha")).toBe("Needs your input");
    notices = { ...notices, waiting: [] };
    await push();
    expect(attention("alpha")).toBe("New result");
    requestNotices.mockRejectedValueOnce(new Error("Reconnecting"));
    await push();
    expect(attention("alpha")).toBe("New result");
    notices = { epoch: "two", latestSeq: 0, notices: [], waiting: [] };
    await push();
    expect(attention("alpha")).toBeNull();
    notices = { ...notices, latestSeq: 1, notices: [
      { seq: 1, kind: "completed", projectId: "alpha", conversationId: "chat", resultEventId: 1, projectName: null, at: 0 },
    ] };
    await push();
    expect(attention("alpha")).toBe("New result");
  });
});

describe("project activity stream", () => {
  it("opens one stream and ignores what arrives after unmount", async () => {
    await act(async () => root.render(<Activity />));
    await push();
    expect(streamActivity).toHaveBeenCalledTimes(1);
    const { signal, onSnapshot } = [...streams][0]!;
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
    const previous = snapshot;
    await act(async () => onSnapshot({ activity: [{ projectId: "late", status: "running" }], names: [] }));
    expect(snapshot).toBe(previous);
  });

  it("keeps the last status between snapshots and clears it when activity ends", async () => {
    activity = [{ projectId: "active", status: "running" }];
    await act(async () => root.render(<Activity />));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(snapshot.get("active")).toBe("running");
    activity = [];
    await push();
    expect(snapshot.size).toBe(0);
  });

  it("waits for project loading before opening the stream", async () => {
    await act(async () => root.render(<Activity enabled={false} />));
    await push();
    expect(streamActivity).not.toHaveBeenCalled();
    activity = [{ projectId: "active", status: "running" }];
    await act(async () => root.render(<Activity />));
    expect(streamActivity).toHaveBeenCalledTimes(1);
    expect(snapshot.get("active")).toBe("running");
  });

  it("retains the same snapshot when status responses only change order", async () => {
    activity = [{ projectId: "one", status: "running" }, { projectId: "two", status: "cancelling" }];
    await act(async () => root.render(<Activity />));
    const previous = snapshot;
    activity = [...activity].reverse();
    await push();
    expect(snapshot).toBe(previous);
  });
});

function project(id: string, type: ProjectState["type"]): ProjectState {
  return { id, name: id, type, updatedAt: "2026-10-12T00:00:00Z", workspacePath: `/projects/${id}`, preview: { status: "waiting" } };
}
