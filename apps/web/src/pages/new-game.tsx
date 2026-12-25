// Project-start helpers and the lightweight host for the minimal New Project picker / Import dialog.
// The dialog UI itself lives in new-game-dialog.tsx and loads on demand so Home stays lean.
import { lazy, Suspense, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, onNewEvents, type Project } from "../engine.ts";
import { t, type Words } from "../i18n.ts";
import { GalleryWide, Globe2, Plus } from "../icons.ts";
import { keepLocal, keptLocal } from "../kept.ts";
import { pathName } from "../paths.ts";
import { projectPath, refreshProjects } from "../shell.tsx";
import { readProjectsFolder, suggestFolder } from "./projects.tsx";

const LazyNewGameHostActive = lazy(() => import("./new-game-dialog.tsx").then((mod) => ({ default: mod.NewGameHostActive })));

/** What a project starts as. The kind does its work when the project is made (`omg new --kind`): the project doesn't remember it. */
export type Kind = "web" | "general" | "assets" | "plugin" | "skill";
/** A template contributed by an installed plugin (`omg templates`). */
export interface PluginTemplate {
  name: string;
  plugin: string;
  title: Words;
  description: Words;
  icon?: string;
}
/** Built-in kind or an installed plugin's template name (`<plugin>/<template>`). */
export type StartChoice = { kind: Kind } | { template: string };

/** OhMyGame's names for them, which their words are kept under. */
const WORDS: Record<Kind, string> = { web: "web-game", general: "general", assets: "asset-canvas", plugin: "plugin", skill: "skill" };
/** The kinds a project starts as; blank comes first, followed by Web Game and Asset Canvas. */
export const KINDS: { kind: Kind; icon: typeof Globe2 }[] = [
  { kind: "general", icon: Plus },
  { kind: "web", icon: Globe2 },
  { kind: "assets", icon: GalleryWide },
];
export const kindName = (kind: Kind) => t(`projectType.${WORDS[kind]}`);
export const kindHint = (kind: Kind) => t(`projectTypeDescription.${WORDS[kind]}`);
export const isKind = (value: string | null): value is Kind => value === "web" || value === "general" || value === "assets" || value === "plugin" || value === "skill";

const parseTemplates = (raw: unknown): PluginTemplate[] | undefined =>
  Array.isArray(raw) ? raw.filter((each): each is PluginTemplate => Boolean(each && typeof each === "object" && typeof (each as PluginTemplate).name === "string" && typeof (each as PluginTemplate).plugin === "string")) : undefined;

let loadingTemplates: Promise<PluginTemplate[]> | undefined;
let templatesSeq = 0;
let reloadTemplates = false;
let watchingTemplates = false;
const templateListeners = new Set<(list: PluginTemplate[]) => void>();

function loadPluginTemplates(force = false): Promise<PluginTemplate[]> {
  if (loadingTemplates && !force) return loadingTemplates;
  if (loadingTemplates && force) {
    reloadTemplates = true;
    return loadingTemplates;
  }
  const seq = ++templatesSeq;
  const run = engine
    .run("project_templates", {})
    .then((result) => {
      const list = ((result.data as { templates: (PluginTemplate & { plugin?: string })[] }).templates ?? []).filter((each): each is PluginTemplate => Boolean(each.plugin));
      if (seq === templatesSeq) {
        keepLocal("plugin-templates", list);
        for (const listener of templateListeners) listener(list);
      }
      return list;
    })
    .finally(() => {
      if (loadingTemplates === run) loadingTemplates = undefined;
      if (reloadTemplates) {
        reloadTemplates = false;
        void loadPluginTemplates(true).catch(() => {});
      }
    });
  loadingTemplates = run;
  return run;
}

/** Installed plugins' templates (`omg templates`), cached across reloads and refreshed when plugins change. */
export function usePluginTemplates(): PluginTemplate[] {
  const [templates, setTemplates] = useState<PluginTemplate[]>(() => keptLocal("plugin-templates", parseTemplates) ?? []);
  useEffect(() => {
    templateListeners.add(setTemplates);
    void loadPluginTemplates().catch(() => {});
    if (!watchingTemplates) {
      watchingTemplates = true;
      onNewEvents((event) => {
        if (event.type === "catalog.changed" || event.type === "plugin.changed") void loadPluginTemplates(true).catch(() => {});
      });
    }
    return () => {
      templateListeners.delete(setTemplates);
    };
  }, []);
  return templates;
}

const OPEN_EVENT = "ohmygame:new-game";

export interface NewGameRequest {
  start?: "import";
}

/** Opens the minimal New Project type picker (⌘N / ⌘K / project rail `+`), or Import when `start: "import"`. */
export function openNewGame(request: NewGameRequest = {}): void {
  dispatchEvent(new CustomEvent<NewGameRequest>(OPEN_EVENT, { detail: { start: request.start } }));
}

/** Makes a project of `choice` (built-in kind or plugin template): plugin and skill studios live under `<home>`, games beside the others. */
export async function makeProject(choice: StartChoice, projects: Project[]): Promise<{ root: string; path: string }> {
  const studio = "kind" in choice && (choice.kind === "plugin" || choice.kind === "skill");
  const input = {
    ...choice,
    autoName: true,
    ...(studio ? {} : { folder: suggestFolder(projects, await readProjectsFolder()) }),
  };
  const made = (await engine.run("project_new", input)).data as { root: string };
  await refreshProjects();
  const base = projectPath({ name: pathName(made.root) });
  return { root: made.root, path: `${base}?${new URLSearchParams(choice)}` };
}

/** Makes a new game project from a named template (e.g. a plugin's template) and opens it. */
export async function startFromTemplate(template: string, projects: Project[]): Promise<void> {
  const made = await makeProject({ template }, projects);
  navigate(made.path);
}

/**
 * Makes a project of `kind` with no message and opens it. `query`: what its new chat starts with
 * (`try`: words in the box; `skill`: making a Skill).
 */
export async function startProject(kind: Kind, projects: Project[], query?: Record<string, string>): Promise<void> {
  const made = await makeProject({ kind }, projects);
  navigate(query ? `${made.path}&${new URLSearchParams(query)}` : made.path);
}

export function NewGameHost() {
  const [picking, setPicking] = useState(false);
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<NewGameRequest>).detail;
      if (detail?.start === "import") {
        setPicking(false);
        setImporting(true);
      } else {
        setImporting(false);
        setPicking(true);
      }
    };
    const close = () => setPicking(false);
    addEventListener(OPEN_EVENT, show);
    addEventListener("popstate", close);
    return () => {
      removeEventListener(OPEN_EVENT, show);
      removeEventListener("popstate", close);
    };
  }, []);
  if (!picking && !importing) return null;
  return (
    <Suspense fallback={null}>
      <LazyNewGameHostActive
        picking={picking}
        importing={importing}
        onClosePicker={() => setPicking(false)}
        onImport={() => {
          setPicking(false);
          setImporting(true);
        }}
        onCloseImport={() => setImporting(false)}
      />
    </Suspense>
  );
}
