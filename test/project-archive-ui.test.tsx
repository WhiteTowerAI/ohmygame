// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectState } from "../src/shared/contracts.js";

const saveProjectDownload = vi.fn<(kind: "project" | "web", projectId: string, fileName: string) => Promise<boolean>>();
const importProject = vi.fn<(file: File) => Promise<ProjectState>>();
const listProjects = vi.fn<() => Promise<ProjectState[]>>();
vi.doMock(path.resolve("src/renderer/api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/api.js")>()),
  saveProjectDownload,
  importProject,
  listProjects,
  streamProjectActivity: async () => undefined,
  waitForRuntime: async () => undefined,
  getProjectCover: async () => undefined,
}));
vi.doMock(path.resolve("src/renderer/page-frame.tsx"), () => ({
  PageFrame: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
const { ProjectCard } = await import("../src/renderer/project-card.js");
const { archiveProjectName } = await import("../src/renderer/api.js");
const { ProjectsPage } = await import("../src/renderer/projects.js");
const { runtimeConnection, updateRuntimeConnection } =
  await import("../src/renderer/runtime-connection.js");

const project: ProjectState = {
  id: "project-1",
  name: "Moon Garden",
  type: "web-game",
  updatedAt: "2026-10-20T12:00:00.000Z",
  workspacePath: "/projects/project-1/workspace",
  preview: { status: "waiting" },
};
const actions = {
  onRename: () => {},
  onDuplicate: () => {},
  onDelete: () => {},
};

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saveProjectDownload.mockReset();
  importProject.mockReset();
  listProjects.mockReset().mockResolvedValue([]);
  updateRuntimeConnection({
    status: "ready",
    generation: runtimeConnection().generation + 1,
    recovered: false,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openMenu(): Promise<void> {
  await act(async () => {
    root.render(
      <ProjectCard project={project} onOpen={() => {}} actions={actions} />,
    );
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>(".project-card-menu")!.click();
  });
}

function menuItem(label: string): HTMLButtonElement {
  return [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === label)!;
}

describe("project card export", () => {
  it("saves the project archive under the project's name", async () => {
    saveProjectDownload.mockResolvedValue(true);
    await openMenu();
    await act(async () => menuItem("Export project").click());
    expect(saveProjectDownload).toHaveBeenCalledWith("project", "project-1", "Moon Garden.zip");
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("shows why an export failed", async () => {
    saveProjectDownload.mockRejectedValue(
      new Error("Wait for the agent to finish before exporting"),
    );
    await openMenu();
    await act(async () => menuItem("Export project").click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Wait for the agent to finish before exporting",
    );
  });
});

describe("project import", () => {
  async function renderPage(): Promise<HTMLInputElement> {
    await act(async () => {
      root.render(
        <ProjectsPage
          onNavigate={() => {}}
          onOpenProject={() => {}}
          onFiltersChange={() => {}}
        />,
      );
    });
    return container.querySelector<HTMLInputElement>('input[type="file"]')!;
  }

  /** The archive import in the New project menu, opening the menu first. */
  async function importItem(): Promise<HTMLButtonElement | undefined> {
    if (!document.querySelector('[role="menu"]')) {
      const trigger = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "New project",
      )!;
      await act(async () => trigger.click());
    }
    return [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((item) =>
      ["Import ZIP", "Importing…"].includes(
        item.querySelector(".ui-menu-label")?.firstChild?.textContent ?? "",
      ),
    );
  }

  async function choose(input: HTMLInputElement, file: File): Promise<void> {
    Object.defineProperty(input, "files", {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  async function drag(
    type: string,
    files: File[],
    target = container.querySelector(".projects-import-region")!,
    directory = false,
  ): Promise<Event> {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        types: ["Files"],
        files,
        items: files.map(() => ({
          kind: "file",
          webkitGetAsEntry: () => ({ isDirectory: directory }),
        })),
        dropEffect: "none",
      },
    });
    await act(async () => {
      target.dispatchEvent(event);
    });
    return event;
  }

  it("imports a chosen archive and shows the new project", async () => {
    const input = await renderPage();
    expect((await importItem())?.textContent).toContain(
      "Import ZIP",
    );
    importProject.mockImplementation(async () => {
      listProjects.mockResolvedValue([project]);
      return project;
    });
    const file = new File(["zip"], "Moon Garden.zip");

    await choose(input, file);

    expect(importProject).toHaveBeenCalledWith(file);
    expect(container.querySelector(".project-card-name")?.textContent).toBe(
      "Moon Garden",
    );
  });

  it("keeps the drop hint while moving over children and imports a dropped ZIP", async () => {
    await renderPage();
    const file = new File(["zip"], "Moon Garden.ZIP");
    importProject.mockImplementation(async () => {
      listProjects.mockResolvedValue([project]);
      return project;
    });
    expect((await drag("dragenter", [file])).defaultPrevented).toBe(true);
    const child = container.querySelector(".projects-controls")!;
    await drag("dragenter", [file], child);
    await drag("dragleave", [file], child);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Drop a folder or ZIP to import it",
    );
    const over = await drag("dragover", [file]);
    expect(over.defaultPrevented).toBe(true);
    expect((over as DragEvent).dataTransfer?.dropEffect).toBe("copy");

    expect((await drag("drop", [file], child)).defaultPrevented).toBe(true);

    expect(importProject).toHaveBeenCalledExactlyOnceWith(file);
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector(".project-card-name")?.textContent).toBe(
      "Moon Garden",
    );
  });

  it("clears the hint on leaving and ignores dragged text", async () => {
    await renderPage();
    const file = new File(["zip"], "project.zip");
    await drag("dragenter", [file]);
    await drag("dragleave", [file]);
    expect(container.querySelector('[role="status"]')).toBeNull();
    const event = new Event("dragenter", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: { types: ["text/plain"], items: [] },
    });
    await act(async () => {
      container.querySelector(".projects-import-region")!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(importProject).not.toHaveBeenCalled();
  });

  it.each([
    ["a file that is no ZIP", [new File(["image"], "cover.png")]],
    ["several ZIPs", [new File(["zip"], "one.zip"), new File(["zip"], "two.zip")]],
  ])("rejects a drop of %s", async (_label, files) => {
    await renderPage();
    await drag("drop", files);
    expect(importProject).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Drop one folder or ZIP file",
    );
  });

  it("opens a dropped folder as Import folder does: its project, or a new one there", async () => {
    const opened: string[] = [];
    const pathForFile = vi.fn((file: File) => `/work/${file.name}`);
    listProjects.mockResolvedValue([{ ...project, workspacePath: "/work/moon.zip" }]);
    await act(async () => root.render(<ProjectsPage onNavigate={() => {}} onOpenProject={(id) => opened.push(id)} onFiltersChange={() => {}} />));
    // Without the desktop app there is no path to a dropped folder.
    await drag("drop", [new File([], "moon.zip")], undefined, true);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Drop folders in the OhMyGame desktop app");
    vi.stubGlobal("ohMyGameDesktop", { pathForFile });
    // What the new-project dialog reads about the folder.
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(
      url.includes("/project-types") ? [] : url.includes("/composer/capabilities") ? { plugins: [] } : {},
    )));
    // A folder named like a ZIP is still a folder, here one a project uses.
    await drag("drop", [new File([], "moon.zip")], undefined, true);
    expect(opened).toEqual([project.id]);
    expect(importProject).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await drag("drop", [new File([], "Platformer")], undefined, true);
    expect(pathForFile).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("/work/Platformer");
  });

  it("blocks further drops and file choices until an import finishes", async () => {
    const input = await renderPage();
    const file = new File(["zip"], "project.zip");
    let finish!: (project: ProjectState) => void;
    importProject.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await drag("drop", [file]);
    const busy = await importItem();
    expect(busy?.disabled).toBe(true);
    expect(busy?.textContent).toContain("Importing…");
    await drag("dragenter", [file]);
    expect(container.querySelector('[role="status"]')).toBeNull();
    const over = await drag("dragover", [file]);
    expect((over as DragEvent).dataTransfer?.dropEffect).toBe("none");
    await drag("drop", [file]);
    await choose(input, file);
    expect(importProject).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish(project);
    });
    expect((await importItem())?.disabled).toBe(false);
    importProject.mockResolvedValue(project);
    await drag("drop", [file]);
    expect(importProject).toHaveBeenCalledTimes(2);
  });

  it.each(["chosen", "dropped"])(
    "explains why a %s archive could not be imported",
    async (source) => {
      const input = await renderPage();
      importProject.mockRejectedValue(
        new Error("The file is not an OhMyGame project archive."),
      );

      const file = new File(["zip"], "notes.zip");
      if (source === "chosen") await choose(input, file);
      else await drag("drop", [file]);

      expect(container.querySelector(".projects-notice")?.textContent).toBe(
        "The file is not an OhMyGame project archive.",
      );
    },
  );

  it.each(["chosen", "dropped"])(
    "refuses a %s archive over the size limit before uploading it",
    async (source) => {
      const input = await renderPage();
      const file = new File(["zip"], "huge.zip");
      Object.defineProperty(file, "size", { value: 11 * 1024 * 1024 * 1024 });

      if (source === "chosen") await choose(input, file);
      else await drag("drop", [file]);

      expect(importProject).not.toHaveBeenCalled();
      expect(container.querySelector(".projects-notice")?.textContent).toBe(
        "ZIP files can be up to 10 GB",
      );
    },
  );
});

describe("archive project names", () => {
  it("names a story project file after the story, in either language", () => {
    expect(archiveProjectName("Night Train (project).zip")).toBe("Night Train");
    expect(archiveProjectName("夜行列车 (项目).zip")).toBe("夜行列车");
    expect(archiveProjectName("Night Train.ZIP")).toBe("Night Train");
    expect(archiveProjectName("Notes (draft).zip")).toBe("Notes (draft)");
  });
});
