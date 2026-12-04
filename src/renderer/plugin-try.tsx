import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { PluginMention, ProjectState } from "../shared/contracts.js";
import type { SkillRequestKind } from "../shared/skill-request.js";
import { listProjects, type AvailableProjectType } from "./api.js";
import { t } from "./i18n.js";
import { ChevronRight, FolderPlus, Spinner, Search } from "./icons.js";
import { ProjectTypeIcon, projectTypeLabel } from "./project-types.js";
import { projectTypeChoiceLabel, usePluginProjectTypes } from "./project-type-choices.js";

/** What trying a plugin starts: a conversation with its prompt, in a project it works in. */
export interface PluginTryTarget {
  /** The plugin, mentioned in the prompt. */
  mention?: PluginMention;
  /** The plugin, by id, turned on in the project first if it is off there. */
  turnOn?: string;
  /** The built-in type or namespaced plugin type for a new project. */
  newProjectType?: string;
  /** The message asks the agent to save a Skill. */
  skillRequest?: SkillRequestKind;
}

export type TryPlugin = (target: PluginTryTarget, prompt: string, projectId?: string) => Promise<void>;

export interface PluginTryMenu {
  /** The prompt being tried, while the project picker is open. */
  prompt?: string;
  open: (prompt: string) => void;
  close: () => void;
  /** Goes on the element holding the button and `popover`; a click outside it closes the picker. */
  anchor: RefObject<HTMLDivElement | null>;
  popover: ReactNode;
}

/** The project picker a plugin's Try buttons open. */
export function usePluginTry({ displayName, label, hint, suits, emptyLabel, findProjectType, target, onTry }: {
  displayName: string;
  /** The picker's name, when it isn't for trying `displayName`. */
  label?: string;
  /** What starting in a project does, when it isn't adding the prompt to a conversation. */
  hint?: string;
  /** Which of the person's projects it works in. */
  suits: (project: ProjectState) => boolean;
  /** What the list says when no project suits it. */
  emptyLabel: string;
  findProjectType?: (types: AvailableProjectType[]) => AvailableProjectType | undefined;
  target: PluginTryTarget;
  onTry: TryPlugin;
}): PluginTryMenu {
  const [prompt, setPrompt] = useState<string>();
  const [projects, setProjects] = useState<ProjectState[]>([]);
  const available = usePluginProjectTypes(prompt !== undefined && !!findProjectType);
  const pluginType = available.types && findProjectType?.(available.types);
  const [phase, setPhase] = useState<"loading" | "ready" | "error" | "starting">("loading");
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const anchor = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (prompt === undefined) return;
    const close = (event: MouseEvent) => {
      if (!anchor.current?.contains(event.target as Node)) setPrompt(undefined);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPrompt(undefined);
    };
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [prompt]);

  async function open(next: string): Promise<void> {
    setPrompt(next);
    setQuery("");
    setError(undefined);
    setPhase("loading");
    try {
      const items = await listProjects();
      setProjects(items.filter(suits).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)));
      setPhase("ready");
    } catch (cause) {
      setError(errorMessage(cause));
      setPhase("error");
    }
  }

  const newProjectType = findProjectType ? pluginType?.id : target.newProjectType;
  async function start(projectId?: string): Promise<void> {
    if (prompt === undefined || phase === "starting") return;
    setPhase("starting");
    setError(undefined);
    try {
      await onTry(projectId ? target : { ...target, newProjectType }, prompt, projectId);
    } catch (cause) {
      setError(errorMessage(cause));
      setPhase("error");
    }
  }

  const normalized = query.trim().toLowerCase();
  const visible = projects.filter((project) => !normalized || project.name.toLowerCase().includes(normalized));
  const popover = prompt !== undefined ? <div className="plugin-try-popover project-switcher-popover" role="dialog" aria-label={label ?? t("plugins.tryName", { name: displayName })}>
    <div className="plugin-try-heading"><strong>{t("plugins.chooseProject")}</strong><span>{hint ?? t("plugins.promptAdded")}</span></div>
    <label className="project-switcher-search">
      <Search size="sm" />
      <input value={query} placeholder={t("projects.search")} aria-label={t("projects.search")} onChange={(event) => setQuery(event.target.value)} />
    </label>
    <div className="project-switcher-list">
      {phase === "loading" ? <div className="project-switcher-state"><Spinner size="sm" />{t("projects.loading")}</div> : null}
      {phase === "error" ? <div className="project-switcher-state is-error"><span>{error}</span><button type="button" onClick={() => void open(prompt)}>{t("common.retry")}</button></div> : null}
      {phase === "starting" ? <div className="project-switcher-state"><Spinner size="sm" />{t("plugins.startingConversation")}</div> : null}
      {phase === "ready" ? visible.map((project) => <button className="project-switcher-item" type="button" key={project.id} onClick={() => void start(project.id)}>
        <ProjectTypeIcon type={project.type} />
        <span><strong>{project.name}</strong><small>{projectTypeLabel(project.type)}</small></span>
        <ChevronRight size="sm" />
      </button>) : null}
      {phase === "ready" && !visible.length ? <div className="project-switcher-state">{normalized ? t("plugins.noMatchingProjects") : emptyLabel}</div> : null}
    </div>
    {available.failed ? <div className="project-switcher-state is-error" role="alert">{t("createDialog.pluginsFailed")} <button type="button" onClick={available.retry}>{t("common.retry")}</button></div> : null}
    {newProjectType ? <div className="project-switcher-footer"><button type="button" disabled={phase !== "ready"} onClick={() => void start()}><FolderPlus size="sm" />{t("plugins.newProject", { type: projectTypeChoiceLabel(newProjectType, pluginType ? [pluginType] : []) })}</button></div> : null}
  </div> : null;

  return { prompt, open: (next) => void open(next), close: () => setPrompt(undefined), anchor, popover };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : t("common.somethingWrong");
}
