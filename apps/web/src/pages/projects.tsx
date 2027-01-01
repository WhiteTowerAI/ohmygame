// The project list, as OhMyGame's Projects page (projects.tsx, project-card.tsx): a search, the sort, grid or list,
// batch selection (export / remove from list), live agent working indicators, and "New project" above cards (or rows)
// with the latest playtest's picture. Projects have no type here, so there is no type filter or column.
import { type DragEvent, type FormEvent, type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { inShell, pickDesktopFolder, pickDesktopFolders } from "../appearance.ts";
import { type DroppedEntry, useFileDrop } from "../file-drop.ts";
import { ago, engine, isGameProject, isLocal, onNewEvents, prepareProjectExport, type Project, projectClient, projectDisplayName, projectKind, upload } from "../engine.ts";
import { formatBytes } from "../format.ts";
import { language, t, wordsIn } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Archive, Check, Download, FolderOpen, Import, LayoutGrid, List, MoreHorizontal, Plus, Search, Spinner, Trash2, X } from "../icons.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { cachedProjectCount, follow, PageHeader, ProjectCover, projectPath, refreshProjects, useProjectsState } from "../shell.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import { Alert, Button, Checkbox, ContextMenu, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SearchInput, SegmentedControl, Select, Skeleton, Tooltip, useToast } from "../ui/index.ts";
import { KINDS, kindName, startFromTemplate, startProject, usePluginTemplates } from "./new-game.tsx";
import { failure } from "./settings-shared.tsx";
import { filesInEntry, filesInPicked } from "../pick.ts";
import { cleanTypedPath, isInvalidFolderName, joinPath, pathName, samePath, slugOf, windowsPath } from "../paths.ts";
import { forgetProject } from "../preferences.ts";
import { type PickedFile, zipFiles } from "../zip.ts";
import { Generating } from "./parts.tsx";

import type { Check as DoctorCheck } from "./settings-agents.tsx";
import { GameIcon } from "../game-icon.tsx";
import { keepChoice, useChoice } from "../choices.ts";
import { useListPage } from "../list-window.tsx";
import { useProjectAlerts } from "../run-alerts.ts";

export interface ProjectSelection {
  selecting: boolean;
  selected: boolean;
  onToggle: (range: boolean) => void;
}

/** Minimum interval between silent project-list refreshes on window focus or visibility return. */
const FOCUS_REFRESH_MS = 20_000;

export function Projects({ paid }: { paid: Set<string> }) {
  const { projects, error: projectsError, retry: retryProjects } = useProjectsState();
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const lastRefresh = useRef(0);
  const refreshing = useRef(false);
  useEffect(() => {
    if (projects !== undefined) lastRefresh.current = Date.now();
  }, [projects]);
  // Silently refresh when the window regains focus or returns to the foreground (e.g. after CLI or Finder changes).
  useEffect(() => {
    const refreshOnReturn = () => {
      if (document.hidden || !projectsRef.current || refreshing.current) return;
      if (Date.now() - lastRefresh.current < FOCUS_REFRESH_MS) return;
      refreshing.current = true;
      lastRefresh.current = Date.now();
      void refreshProjects().finally(() => {
        refreshing.current = false;
      });
    };
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, []);
  const projectsFolder = useProjectsFolder();
  const alerts = useProjectAlerts();
  const [query, setQuery] = useState("");
  // The from-file dialog, open with what was dropped on the page when that is how it opened.
  const [importing, setImporting] = useState<{ sources?: Source[] } | false>(false);
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const regionRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const pluginTemplates = usePluginTemplates();
  const launchCreate = async (run: () => Promise<void>) => {
    if (creating) return;
    setCreating(true);
    setError(undefined);
    try {
      await run();
    } catch (cause) {
      setError(failure(cause));
      setCreating(false);
    }
  };
  useFileDrop(regionRef, {
    disabled: Boolean(importing),
    onHover: setDropping,
    onDrop: (entries) => {
      const dropped = droppedNativeSources(entries);
      if (typeof dropped === "string") setError(dropped);
      else {
        setError(undefined);
        setImporting({ sources: dropped });
      }
    },
  });

  const sort: Sort = useChoice(SORT_KEY) === "name" ? "name" : "updated";
  const layout: Layout = useChoice(LAYOUT_KEY) === "list" ? "list" : "grid";
  // Plugin and Skill Studios live in Plugins › Mine and Skills › Mine.
  const needle = query.trim().toLowerCase();
  const shown = projects
    ?.filter((project) => isGameProject(project) && (!needle || projectDisplayName(project).toLowerCase().includes(needle) || project.name.toLowerCase().includes(needle)))
    .sort((left, right) => (sort === "name" ? projectDisplayName(left).localeCompare(projectDisplayName(right), language()) : right.lastUsedAt.localeCompare(left.lastUsedAt)));
  const page = useListPage(shown?.length ?? 0, { keepAs: "projects-list" });
  const selection = useProjectsSelection(shown ?? []);
  return (
    <>
      {/* As OhMyGame's: a folder or ZIP dropped anywhere on the page opens the from-file dialog with it. */}
      <div
        ref={regionRef}
        className="projects-import-region page-wide"
        onDragEnter={(event) => {
          if (importing || !hasFiles(event.dataTransfer)) return;
          event.preventDefault();
          dragDepth.current++;
          setDropping(true);
        }}
        onDragOver={(event) => {
          if (importing || !hasFiles(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDropping(false);
        }}
        onDrop={(event) => {
          if (importing || !hasFiles(event.dataTransfer)) return;
          event.preventDefault();
          dragDepth.current = 0;
          setDropping(false);
          void droppedSources(event.dataTransfer).then((dropped) => (typeof dropped === "string" ? setError(dropped) : (setError(undefined), setImporting({ sources: dropped }))));
        }}
      >
        <PageHeader
          title={t("sidebar.projects")}
          lead={
            <div className="projects-search">
              <SearchInput value={query} onChange={setQuery} label={t("projects.search")} placeholder={t("projects.search")} />
            </div>
          }
          actions={
            <div className="projects-controls">
              <Generating paid={paid} />
              <Select<Sort>
                label={t("projects.sort")}
                value={sort}
                onChange={(next) => keepChoice(SORT_KEY, next)}
                options={[
                  { value: "updated", label: t("projects.recentlyUpdated") },
                  { value: "name", label: t("projects.byName") },
                ]}
              />
              <SegmentedControl<Layout>
                label={t("projects.layout")}
                value={layout}
                onChange={(next) => keepChoice(LAYOUT_KEY, next)}
                options={[
                  { value: "grid", label: <LayoutIcon label={t("projects.grid")}><LayoutGrid size="sm" /></LayoutIcon> },
                  { value: "list", label: <LayoutIcon label={t("projects.list")}><List size="sm" /></LayoutIcon> },
                ]}
              />
              <DropdownMenu
                placement="bottom-end"
                items={[
                  ...KINDS.map((each) => ({
                    label: kindName(each.kind),
                    icon: <each.icon size="sm" />,
                    disabled: creating || !projects,
                    onSelect: () => projects && void launchCreate(() => startProject(each.kind, projects)),
                  })),
                  ...pluginTemplates.map((each) => ({
                    label: wordsIn(each.title),
                    icon: <PluginTile size="xs" slug={each.plugin} name={wordsIn(each.title)} icon={each.icon} />,
                    disabled: creating || !projects,
                    onSelect: () => projects && void launchCreate(() => startFromTemplate(each.name, projects)),
                  })),
                  "separator" as const,
                  { label: t("home.fromFile"), icon: <FolderOpen size="sm" />, disabled: creating, onSelect: () => setImporting({}) },
                ]}
                trigger={(props) => (
                  <Button {...props} variant="primary" disabled={creating} icon={creating ? <Spinner size="sm" /> : <Plus size="sm" />}>
                    {t("sidebar.newProject")}
                  </Button>
                )}
              />
            </div>
          }
        />
        <Missing />
        {error ? (
          <div className="projects-missing">
            <Alert tone="danger" title={error} />
          </div>
        ) : null}
        {!projects ? (
          projectsError ? (
            <Empty
              fill
              tone="error"
              title={projectsError}
              action={
                <Button variant="primary" onClick={retryProjects}>
                  {t("common.retry")}
                </Button>
              }
            />
          ) : cachedProjectCount() === 0 ? (
            <Loading />
          ) : layout === "grid" ? (
            <div className="projects-grid" aria-busy="true" aria-label={t("common.loading")}>
              {Array.from({ length: Math.min(cachedProjectCount() ?? 4, 8) }, (_, index) => (
                <ProjectCardSkeleton key={index} />
              ))}
            </div>
          ) : (
            <Loading />
          )
        ) : projects.filter((project) => isGameProject(project)).length === 0 ? (
          <Empty fill art={<GameIcon name="controller" tone="neutral" size={40} />} title={t("projects.empty")} />
        ) : shown!.length === 0 ? (
          <Empty fill icon={<Search size="md" />} title={t("projects.noMatch", { query: query.trim() })} />
        ) : layout === "grid" ? (
          <>
            <div className={`projects-grid${selection.selecting ? " is-selecting" : ""}`}>
              {shown!.slice(0, page.limit).map((project, index) => (
                <ProjectCard key={project.root} project={project} working={alerts.working.has(project.root)} waiting={alerts.waiting.has(project.root)} selection={selection.selectionFor(project)} lazy={index >= 8} />
              ))}
            </div>
            {page.more}
          </>
        ) : (
          <>
            <div className={`projects-list${selection.selecting ? " is-selecting" : ""}`} role="list" aria-label={t("sidebar.projects")}>
              <div className="projects-list-head" aria-hidden="true">
                <span />
                <span>{t("projects.name")}</span>
                <span>{t("projects.updated")}</span>
              </div>
              {shown!.slice(0, page.limit).map((project, index) => (
                <div key={project.root} role="listitem">
                  <ProjectRow project={project} working={alerts.working.has(project.root)} waiting={alerts.waiting.has(project.root)} selection={selection.selectionFor(project)} lazy={index >= 8} />
                </div>
              ))}
            </div>
            {page.more}
          </>
        )}
        {dropping ? (
          <div className="projects-drop-overlay" role="status">
            <div className="projects-drop-message">
              <Import size={28} />
              <span>{t("projects.importDropHint")}</span>
            </div>
          </div>
        ) : null}
      </div>
      {selection.bar}
      {selection.dialogs}
      {importing ? <NewProject projects={projects} projectsFolder={projectsFolder} dropped={importing.sources} onClose={() => setImporting(false)} /> : null}
    </>
  );
}

/** Batch selection on the Projects page: Shift-range, select all, sequential export and remove-from-list. */
function useProjectsSelection(visible: Project[]) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [trashChosen, setTrashChosen] = useState(false);
  const [work, setWork] = useState<{ kind: "export" | "remove"; done: number; total: number }>();
  const lastToggled = useRef<string | undefined>(undefined);
  const toast = useToast();

  // Keep only projects still in the visible list.
  const visibleRoots = new Set(visible.map((project) => project.root));
  const chosen = visible.filter((project) => selected.has(project.root));
  const selecting = chosen.length > 0;

  useEffect(() => {
    setSelected((current) => {
      if (!current.size) return current;
      const pruned = new Set([...current].filter((root) => visibleRoots.has(root)));
      return pruned.size === current.size ? current : pruned;
    });
  }, [visible.map((project) => project.root).join("\0")]);

  useEffect(() => {
    if (!selecting || work) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event) || confirmRemove) return;
      event.preventDefault();
      exit();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [selecting, work, confirmRemove]);

  const exit = () => {
    setSelected(new Set());
    lastToggled.current = undefined;
  };

  const toggle = (root: string, range: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (range && lastToggled.current) {
        const from = visible.findIndex((project) => project.root === lastToggled.current);
        const to = visible.findIndex((project) => project.root === root);
        if (from >= 0 && to >= 0) {
          const [start, end] = from < to ? [from, to] : [to, from];
          const add = !current.has(root);
          for (let index = start; index <= end; index++) {
            const target = visible[index]!.root;
            if (add) next.add(target);
            else next.delete(target);
          }
          lastToggled.current = root;
          return next;
        }
      }
      if (next.has(root)) next.delete(root);
      else next.add(root);
      lastToggled.current = root;
      return next;
    });
  };

  const selectAll = () => setSelected(new Set(visible.map((project) => project.root)));

  const exportChosen = async () => {
    const targets = chosen.filter((project) => !project.missing);
    if (!targets.length) return;
    const byRoot = new Map(targets.map((project) => [project.root, project]));
    setWork({ kind: "export", done: 0, total: targets.length });
    try {
      const prepared = await prepareProjectExport(targets.map((project) => project.root));
      setWork({ kind: "export", done: targets.length, total: targets.length });
      const link = document.createElement("a");
      link.href = `/v1/project-export?${new URLSearchParams({ ticket: prepared.ticket })}`;
      link.click();
      if (prepared.exported.length) toast({ title: t("projects.exportedMany", { count: prepared.exported.length }) });
      if (prepared.failed.length) {
        const names = prepared.failed.map((root) => {
          const project = byRoot.get(root);
          return project ? projectDisplayName(project) : pathName(root);
        });
        toast({ title: t("projects.exportFailed", { names: names.join(", ") }), tone: "danger" });
      }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : undefined;
      toast({
        title: t("projects.exportFailed", { names: targets.map(projectDisplayName).join(", ") }),
        ...(reason ? { description: reason } : {}),
        tone: "danger",
      });
    } finally {
      setWork(undefined);
    }
  };

  const removeChosen = async () => {
    const targets = chosen;
    const withTrash = trashChosen;
    const failed: Project[] = [];
    setConfirmRemove(false);
    setTrashChosen(false);
    setWork({ kind: "remove", done: 0, total: targets.length });
    for (const [index, project] of targets.entries()) {
      try {
        await engine.run("project_forget", { folder: project.root, ...(withTrash && !project.missing ? { trash: true } : {}) }, { yes: true });
        forgetProject(project.name);
      } catch {
        failed.push(project);
      }
      setWork({ kind: "remove", done: index + 1, total: targets.length });
    }
    await refreshProjects();
    setWork(undefined);
    const removed = targets.length - failed.length;
    if (removed) toast({ title: t("projects.removedMany", { count: removed }) });
    if (failed.length) {
      setSelected(new Set(failed.map((project) => project.root)));
      toast({ title: t("projects.removeFailed", { names: failed.map((project) => projectDisplayName(project)).join(", ") }), tone: "danger" });
    } else exit();
  };

  const selectionFor = (project: Project): ProjectSelection => ({
    selecting,
    selected: selected.has(project.root),
    onToggle: (range) => {
      if (!work) toggle(project.root, range);
    },
  });

  const allShown = chosen.length === visible.length && visible.length > 0;
  const presentChosen = chosen.filter((project) => !project.missing);
  const bar = selecting ? (
    <div className="projects-selection-bar" role="toolbar" aria-label={t("projects.selectionActions")}>
      <span className="projects-selection-count" aria-live="polite">
        {work
          ? t(work.kind === "export" ? "projects.exportingProgress" : "projects.removingProgress", { done: work.done, total: work.total })
          : t("projects.selectedCount", { count: chosen.length })}
      </span>
      {allShown ? null : (
        <Button size="sm" variant="ghost" disabled={!!work} onClick={selectAll}>
          {t("projects.selectAll", { count: visible.length })}
        </Button>
      )}
      <span className="projects-selection-divider" aria-hidden="true" />
      <Button size="sm" icon={work?.kind === "export" ? <Spinner size="sm" /> : <Download size="sm" />} disabled={!!work || !presentChosen.length} onClick={() => void exportChosen()}>
        {t("projects.exportSelected")}
      </Button>
      <Button
        size="sm"
        className="projects-selection-remove"
        icon={work?.kind === "remove" ? <Spinner size="sm" /> : <Trash2 size="sm" />}
        disabled={!!work}
        onClick={() => {
          setTrashChosen(false);
          setConfirmRemove(true);
        }}
      >
        {t("projects.removeSelected")}
      </Button>
      <IconButton size="sm" label={t("projects.clearSelection")} disabled={!!work} onClick={exit}>
        <X size="md" />
      </IconButton>
    </div>
  ) : null;

  const recycleBin = presentChosen.some((project) => windowsPath(project.root));
  const closeConfirmRemove = () => {
    setConfirmRemove(false);
    setTrashChosen(false);
  };
  const dialogs = confirmRemove ? (
    <Dialog
      open
      onClose={closeConfirmRemove}
      size="sm"
      title={t("projects.removeManyTitle", { count: chosen.length })}
      footer={
        <>
          <Button onClick={closeConfirmRemove}>{t("common.cancel")}</Button>
          <Button variant={trashChosen && presentChosen.length ? "danger" : "primary"} onClick={() => void removeChosen()}>
            {trashChosen && presentChosen.length ? t(recycleBin ? "projectMenu.moveToRecycleBin" : "projectMenu.moveToTrash") : t("projectMenu.forgetConfirm")}
          </Button>
        </>
      }
    >
      <p className="projects-remove-note">
        {trashChosen && presentChosen.length
          ? t(recycleBin ? "projects.removeManyRecycleBin" : "projects.removeManyTrash", { count: presentChosen.length })
          : t("projects.removeManyKeepsFolders", { count: chosen.length })}
      </p>
      {presentChosen.length ? (
        <div className="project-forget-option">
          <Checkbox
            checked={trashChosen}
            onChange={setTrashChosen}
            label={t(recycleBin ? "projects.alsoRecycleBin" : "projects.alsoTrash", { count: presentChosen.length })}
          />
        </div>
      ) : null}
    </Dialog>
  ) : null;

  return { selecting, selectionFor, bar, dialogs };
}

/** Shared checkbox mark on a project card or row during multi-select. */
function SelectMark({ name, selection }: { name: string; selection: ProjectSelection }) {
  return (
    <button
      type="button"
      className={`project-select-mark${selection.selected ? " is-selected" : ""}`}
      aria-label={t("projects.selectProject", { name })}
      aria-pressed={selection.selected}
      onClick={(event) => {
        event.stopPropagation();
        selection.onToggle(event.shiftKey);
      }}
    >
      {selection.selected ? <Check size="xs" /> : null}
    </button>
  );
}

export function ProjectCardSkeleton() {
  return (
    <div className="project-card project-card-skeleton">
      <Skeleton height="auto" radius={12} />
      <span className="project-card-skeleton-copy">
        <Skeleton width="60%" height={17} />
        <Skeleton width="38%" height={14} />
      </span>
    </div>
  );
}

export function ProjectCard({ project, working = false, waiting = false, selection, lazy = false, priority = false }: { project: Project; working?: boolean; waiting?: boolean; selection?: ProjectSelection; lazy?: boolean; priority?: boolean }) {
  const display = projectDisplayName(project);
  const body = (
    <>
      <span className="project-card-preview" aria-hidden="true">
        <ProjectCover project={project} className="project-card-cover" iconSize={38} lazy={lazy} priority={priority} />
      </span>
      <span className="project-card-meta">
        <span className="project-card-copy">
          <span className="project-card-title">
            <span className="project-card-name" title={display}>
              {display}
            </span>
          </span>
          <span className="project-card-details">
            {waiting ? (
              <span className="project-card-activity is-waiting">
                <span className="project-status-dot is-waiting" aria-hidden="true" />
                {t("projectCard.waiting")}
              </span>
            ) : working ? (
              <span className="project-card-activity">
                <Spinner size="xs" />
                {t("projectCard.working")}
              </span>
            ) : (
              <span className="project-card-time">{project.missing ? t("projects.missing") : ago(project.lastUsedAt)}</span>
            )}
          </span>
        </span>
      </span>
    </>
  );
  const { menu, dialogs } = useProjectMenu(project, "card");
  const onOpenClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (selection?.selecting) {
      event.preventDefault();
      selection.onToggle(event.shiftKey);
      return;
    }
    follow(event, projectPath(project));
  };
  // One menu, from the "…" that shows on hover and from a right-click, as OhMyGame's cards.
  return (
    <>
      <ContextMenu items={menu}>
        <article className={`project-card${project.missing ? " is-missing" : ""}${selection?.selected ? " is-selected" : ""}${selection?.selecting ? " is-selecting" : ""}`}>
          <div className="project-card-body">
            {project.missing ? (
              <div className="project-card-open" onClick={(event) => selection?.selecting && selection.onToggle(event.shiftKey)}>
                {body}
              </div>
            ) : (
              <a className="project-card-open" href={projectPath(project)} aria-label={t("projects.open", { name: display })} onClick={onOpenClick}>
                {body}
              </a>
            )}
            {selection ? <SelectMark name={display} selection={selection} /> : null}
            {selection?.selecting ? null : (
              <span className="project-card-actions">
                <DropdownMenu
                  placement="bottom-end"
                  items={menu}
                  trigger={(props) => (
                    <IconButton {...props} size="sm" label={t("projectMenu.actions", { name: display })}>
                      <MoreHorizontal size="md" />
                    </IconButton>
                  )}
                />
              </span>
            )}
          </div>
        </article>
      </ContextMenu>
      {dialogs}
    </>
  );
}

type Sort = "updated" | "name";
type Layout = "grid" | "list";
const SORT_KEY = "omg.projects-sort";
const LAYOUT_KEY = "omg.projects-layout";

/** An icon-only segment, named for screen readers and in a tooltip. */
function LayoutIcon({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip content={label}>
      <span className="projects-layout-icon" role="img" aria-label={label}>
        {children}
      </span>
    </Tooltip>
  );
}

/** A project as a row of the list layout (OhMyGame's ProjectRow), without the type column. */
function ProjectRow({ project, working = false, waiting = false, selection, lazy = false }: { project: Project; working?: boolean; waiting?: boolean; selection?: ProjectSelection; lazy?: boolean }) {
  const display = projectDisplayName(project);
  const { menu, dialogs } = useProjectMenu(project, "card");
  const inside = (
    <>
      <span className="project-card-preview" aria-hidden="true">
        <ProjectCover project={project} className="project-card-cover" iconSize={18} lazy={lazy} />
      </span>
      <span className="project-card-title">
        <span className="project-card-name" title={display}>
          {display}
        </span>
      </span>
      <span className="project-row-time">
        {waiting ? (
          <span className="project-card-activity is-waiting">
            <span className="project-status-dot is-waiting" aria-hidden="true" />
            {t("projectCard.waiting")}
          </span>
        ) : working ? (
          <span className="project-card-activity">
            <Spinner size="xs" />
            {t("projectCard.working")}
          </span>
        ) : project.missing ? (
          t("projects.missing")
        ) : (
          ago(project.lastUsedAt)
        )}
      </span>
    </>
  );
  const onOpenClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (selection?.selecting) {
      event.preventDefault();
      selection.onToggle(event.shiftKey);
      return;
    }
    follow(event, projectPath(project));
  };
  return (
    <>
      <ContextMenu items={menu}>
        <div className={`project-row${project.missing ? " is-missing" : ""}${selection?.selected ? " is-selected" : ""}${selection?.selecting ? " is-selecting" : ""}`}>
          {project.missing ? (
            <div className="project-row-open" onClick={(event) => selection?.selecting && selection.onToggle(event.shiftKey)}>
              {inside}
            </div>
          ) : (
            <a className="project-row-open" href={projectPath(project)} aria-label={t("projects.open", { name: display })} onClick={onOpenClick}>
              {inside}
            </a>
          )}
          {selection ? <SelectMark name={display} selection={selection} /> : null}
          {selection?.selecting ? null : (
            <span className="project-row-actions">
              <DropdownMenu
                placement="bottom-end"
                items={menu}
                trigger={(props) => (
                  <IconButton {...props} size="sm" label={t("projectMenu.actions", { name: display })}>
                    <MoreHorizontal size="md" />
                  </IconButton>
                )}
              />
            </span>
          )}
        </div>
      </ContextMenu>
      {dialogs}
    </>
  );
}

/** Where new projects go (`projects.folder`): Settings › General's folder, else the engine's default, Games in the home folder. */
export const readProjectsFolder = async () => {
  const { value, fallback } = (await engine.run("config_get", { key: "projects.folder" })).data as { value?: string; fallback: string };
  return value ?? fallback;
};

export function useProjectsFolder(): string | undefined {
  const [folder, setFolder] = useState<string>();
  useEffect(() => {
    let live = true;
    void readProjectsFolder().then((found) => live && setFolder(found), () => {});
    return () => {
      live = false;
    };
  }, []);
  return folder;
}

/** In `folder` (where new projects go), named `base`, numbered while taken. */
export function suggestFolder(projects: Project[], folder: string, base = "my-game"): string {
  const taken = new Set(projects.map((project) => project.name));
  let name = base;
  for (let number = 2; taken.has(name); number++) name = `${base}-${number}`;
  return joinPath(folder, name);
}

/** A game to start from, dropped or picked: a ZIP, a browser-picked folder's files, or a desktop local folder/ZIP path. */
type Source = { name: string; zip: File } | { name: string; zipPath: string; size?: number } | { name: string; files: PickedFile[] } | { name: string; path: string };

const hasFiles = (transfer: DataTransfer) => [...transfer.types].includes("Files");

function localizeImportError(cause: unknown): string {
  if (cause instanceof Error) {
    if (cause.message === "tooMany") return t("newProject.tooMany");
    if (cause.message === "tooLarge") return t("newProject.tooLarge");
  }
  return failure(cause);
}

function droppedNativeSources(entries: DroppedEntry[]): Source[] | string {
  if (!entries.length) return t("newProject.dropWhat");
  const found: Source[] = [];
  for (const entry of entries) {
    if (entry.dir) found.push({ name: entry.name, path: entry.path });
    else if (/\.zip$/i.test(entry.name)) found.push({ name: entry.name, zipPath: entry.path, size: entry.size });
    else return t("newProject.dropWhat");
  }
  return found;
}

/** The folders or ZIPs in a drop, or the message saying why they aren't valid. */
async function droppedSources(transfer: DataTransfer): Promise<Source[] | string> {
  // Read all entries synchronously before awaiting: browsers clear DataTransferItemList after the event turn.
  try {
    const raw = [...transfer.items]
      .filter((each) => each.kind === "file")
      .map((each) => ({ entry: each.webkitGetAsEntry?.(), file: each.getAsFile() }));
    if (!raw.length) return t("newProject.dropWhat");
    const found: Source[] = [];
    for (const { entry, file } of raw) {
      if (entry?.isDirectory) {
        const files = await filesInEntry(entry as FileSystemDirectoryEntry);
        if (!files.length) return t("newProject.emptyFolder");
        found.push({ name: entry.name, files });
      } else if (file && /\.zip$/i.test(file.name)) {
        found.push({ name: file.name, zip: file });
      } else {
        return t("newProject.dropWhat");
      }
    }
    return found;
  } catch (cause) {
    return localizeImportError(cause);
  }
}

function uniqueSlug(name: string, takenLower: Set<string>): string {
  const base = slugOf(name);
  let candidate = base;
  for (let number = 2; takenLower.has(candidate.toLowerCase()); number++) candidate = `${base}-${number}`;
  takenLower.add(candidate.toLowerCase());
  return candidate;
}

function sameSource(left: Source, right: Source): boolean {
  if ("path" in left && "path" in right) return samePath(left.path, right.path);
  if ("zipPath" in left && "zipPath" in right) return samePath(left.zipPath, right.zipPath);
  return false;
}

function sourceKey(item: Source): string {
  if ("path" in item) return `path:${item.path}`;
  if ("zipPath" in item) return `zipPath:${item.zipPath}`;
  if ("zip" in item) return `zip:${item.zip.name}:${item.zip.size}:${item.zip.lastModified}`;
  return `dir:${item.name}:${item.files.length}`;
}

function mergeSources(current: Source[], incoming: Source[]): Source[] {
  const next = [...current];
  for (const item of incoming) {
    if (!next.some((existing) => sameSource(existing, item))) next.push(item);
  }
  return next;
}

function sourceDetail(item: Source): string {
  if ("zip" in item) return formatBytes(item.zip.size);
  if ("zipPath" in item) return item.size !== undefined ? formatBytes(item.size) : item.zipPath;
  if ("path" in item) return item.path;
  return item.files.length === 1 ? t("newProject.oneFile") : t("newProject.files", { count: item.files.length });
}

/**
 * One or more projects from game ZIPs or folders (`omg new --from`, or `omg init` in place for local folders),
 * as OhMyGame's 选择项目; new games start from Home's kinds.
 */
export function NewProject({
  projects = [],
  projectsFolder,
  dropped,
  onClose,
}: {
  projects?: Project[];
  projectsFolder?: string;
  dropped?: Source[];
  onClose: () => void;
}) {
  const local = isLocal();
  const desktop = inShell();
  const initial = dropped ? mergeSources([], dropped) : [];
  const [sources, setSources] = useState<Source[]>(initial);
  const [manualPath, setManualPath] = useState("");
  const [parentOverride, setParentOverride] = useState<{ value: string; picked: boolean }>();
  const [editedName, setEditedName] = useState<{ owner: Source | "manual"; value: string }>();
  // Local folders open in place by default (`project_init`); toggling copies them into a new folder instead.
  const [copyLocal, setCopyLocal] = useState(false);
  const [over, setOver] = useState(false);
  const [picking, setPicking] = useState(false);
  const [readingDrop, setReadingDrop] = useState(false);
  const pendingDrops = useRef(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [error, setError] = useState<string>();
  const [itemErrors, setItemErrors] = useState<Map<Source, string>>(() => new Map());
  const toast = useToast();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const cleanedManual = cleanTypedPath(manualPath);
  const typedSource: Source | undefined =
    sources.length === 0 && local && cleanedManual
      ? /\.zip$/i.test(cleanedManual)
        ? { name: pathName(cleanedManual) || cleanedManual, zipPath: cleanedManual }
        : { name: pathName(cleanedManual) || cleanedManual, path: cleanedManual }
      : undefined;
  const effectiveSources = sources.length > 0 ? sources : typedSource ? [typedSource] : [];

  // Match exact registered project roots only; subpaths fall through to the engine's `project_init` so nested projects resolve accurately.
  const existingFor = (item: Source) =>
    "path" in item ? projects.find((project) => !project.missing && samePath(project.root, item.path)) : undefined;

  const suggestNameFor = (name: string) => uniqueSlug(name, new Set(projects.map((project) => project.name.toLowerCase())));

  const batch = effectiveSources.length > 1;
  const single = effectiveSources.length === 1 ? effectiveSources[0] : undefined;
  const existing = single ? existingFor(single) : undefined;
  const openExisting = Boolean(single && existing && !copyLocal);
  const openInPlace = Boolean(single && "path" in single && !copyLocal && !existing);
  const hasLocal = effectiveSources.some((item) => "path" in item);
  const hasCopy = effectiveSources.some((item) => !("path" in item) || copyLocal);
  const batchPending = batch ? effectiveSources.filter((item) => !("path" in item && !copyLocal && existingFor(item))) : [];
  const allExisting = batch && !copyLocal && batchPending.length === 0;
  // Destination controls appear only when at least one selected source copies or unpacks.
  const needsDestination = hasCopy;
  const currentOwner: Source | "manual" | undefined = sources.length === 1 ? sources[0] : typedSource ? "manual" : undefined;
  const effectiveFolderName = editedName && editedName.owner === currentOwner ? editedName.value : single ? suggestNameFor(single.name) : "";
  const trimmedFolderName = effectiveFolderName.trim();
  const folderNameInvalid = needsDestination && !batch && Boolean(trimmedFolderName) && isInvalidFolderName(trimmedFolderName);
  const parentFolder = parentOverride?.value ?? projectsFolder ?? "";
  const cleanedParent = parentOverride?.picked ? parentOverride.value : cleanTypedPath(parentFolder);
  const submitDisabled =
    busy ||
    picking ||
    readingDrop ||
    !effectiveSources.length ||
    allExisting ||
    (needsDestination && (!cleanedParent || (!batch && (!trimmedFolderName || folderNameInvalid))));

  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  useEffect(() => {
    if (!hasLocal && copyLocal) setCopyLocal(false);
  }, [hasLocal, copyLocal]);

  const addSources = (incoming: Source[]) => {
    if (!incoming.length) return;
    if (!sourcesRef.current.length) {
      setCopyLocal(false);
      setEditedName(undefined);
    }
    setManualPath("");
    setSources((current) => mergeSources(current, incoming));
    setError(undefined);
    setItemErrors(new Map());
  };

  const clearSources = () => {
    setSources([]);
    setManualPath("");
    setParentOverride(undefined);
    setEditedName(undefined);
    setCopyLocal(false);
    setError(undefined);
    setItemErrors(new Map());
  };

  const removeSource = (target: Source) => {
    const remaining = sourcesRef.current.filter((item) => item !== target);
    setSources((current) => current.filter((item) => item !== target));
    if (!remaining.some((item) => "path" in item)) setCopyLocal(false);
    if (!remaining.length || editedName?.owner === target) setEditedName(undefined);
    const nextErrors = new Map(itemErrors);
    nextErrors.delete(target);
    setItemErrors(nextErrors);
    if (remaining.length === 0) setError(undefined);
    else if (remaining.length === 1) setError(nextErrors.get(remaining[0]!));
    else if (nextErrors.size === 0) setError(undefined);
    else setError(nextErrors.size === 1 ? [...nextErrors.values()][0] : t("newProject.importSomeFailed", { count: nextErrors.size }));
  };

  const pickLocalFolders = async () => {
    if (!desktop) {
      folderInput.current?.click();
      return;
    }
    if (picking) return;
    setPicking(true);
    setError(undefined);
    try {
      const picked = await pickDesktopFolders(cleanedManual || cleanedParent || undefined);
      if (mounted.current && picked.length) addSources(picked.map((dir) => ({ name: pathName(dir) || dir, path: dir })));
    } catch (cause) {
      if (mounted.current) setError(failure(cause));
    } finally {
      if (mounted.current) setPicking(false);
    }
  };

  const pickDestinationParent = async () => {
    if (picking) return;
    setPicking(true);
    setError(undefined);
    try {
      const picked = await pickDesktopFolder(cleanedParent || undefined);
      if (mounted.current && picked) {
        setParentOverride({ value: picked, picked: true });
        setError(undefined);
        setItemErrors(new Map());
      }
    } catch (cause) {
      if (mounted.current) setError(failure(cause));
    } finally {
      if (mounted.current) setPicking(false);
    }
  };

  // ZIPs or folders dropped anywhere on the dialog (header, body, or footer).
  useFileDrop(dialogRef, {
    disabled: busy,
    onHover: setOver,
    onDrop: (entries) => {
      const next = droppedNativeSources(entries);
      if (typeof next === "string") setError(next);
      else addSources(next);
    },
  });
  const drop = async (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    if (busyRef.current) return;
    pendingDrops.current += 1;
    setReadingDrop(true);
    try {
      const next = await droppedSources(event.dataTransfer);
      if (!mounted.current || busyRef.current) return;
      if (typeof next === "string") setError(next);
      else addSources(next);
    } finally {
      pendingDrops.current = Math.max(0, pendingDrops.current - 1);
      if (mounted.current) setReadingDrop(pendingDrops.current > 0);
    }
  };

  const importOne = async (item: Source, targetFolder: string): Promise<string> => {
    if ("path" in item && !copyLocal) {
      return ((await projectClient(item.path).run("project_init", {})).data as { root: string }).root;
    }
    const from =
      "path" in item
        ? item.path
        : "zipPath" in item
          ? item.zipPath
          : "zip" in item
            ? await upload(item.zip, item.name)
            : await upload(
                await zipFiles(item.files.map((each) => ({ ...each, path: `${slugOf(item.name)}/${each.path}` }))),
                `${slugOf(item.name)}.zip`,
              );
    return ((await engine.run("project_new", { folder: targetFolder, from })).data as { root: string }).root;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitDisabled) return;
    if (single) {
      if (openExisting && existing) {
        onClose();
        navigate(projectPath(existing));
        return;
      }
      setBusy(true);
      setError(undefined);
      try {
        const target = needsDestination ? joinPath(cleanedParent, trimmedFolderName) : "";
        const root = await importOne(single, target);
        await refreshProjects();
        onClose();
        navigate(projectPath({ name: pathName(root) }));
      } catch (cause) {
        setError(localizeImportError(cause));
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    setError(undefined);
    setItemErrors(new Map());
    const taken = new Set(projects.map((project) => project.name.toLowerCase()));
    // Reserve names of local folders opened in place so copied items in the same batch don't collide on `/p/<name>`.
    for (const item of effectiveSources) {
      if ("path" in item && !copyLocal) {
        const localName = pathName(item.path).toLowerCase();
        if (localName) taken.add(localName);
      }
    }
    const total = batchPending.length;
    let done = 0;
    const importedRoots: string[] = [];
    let skipped = 0;
    const failed: { item: Source; plannedSlug?: string; message: string }[] = [];
    setProgress({ done: 0, total });
    for (const item of effectiveSources) {
      if ("path" in item && !copyLocal && existingFor(item)) {
        skipped++;
        continue;
      }
      const copies = !("path" in item && !copyLocal);
      const plannedSlug = copies ? uniqueSlug(item.name, taken) : undefined;
      try {
        const root = await importOne(item, plannedSlug ? joinPath(cleanedParent, plannedSlug) : "");
        if (!importedRoots.some((each) => samePath(each, root))) importedRoots.push(root);
        const resolvedName = pathName(root).toLowerCase();
        if (resolvedName) taken.add(resolvedName);
      } catch (cause) {
        failed.push({ item, plannedSlug, message: localizeImportError(cause) });
      }
      done++;
      setProgress({ done, total });
    }
    const updated = await refreshProjects();
    setProgress(undefined);
    const imported = importedRoots.length;
    if (!failed.length) {
      onClose();
      toast({
        title: skipped ? t("newProject.importedManySkipped", { count: imported, skipped }) : t("newProject.importedMany", { count: imported }),
      });
      const importedProjects = updated?.filter((project) => importedRoots.some((root) => samePath(project.root, root))) ?? [];
      const targetRoute =
        importedProjects.length > 0 && importedProjects.every((project) => projectKind(project) === "plugin")
          ? "/plugins?tab=mine"
          : importedProjects.length > 0 && importedProjects.every((project) => projectKind(project) === "skill")
            ? "/skills?tab=mine"
            : "/projects";
      if (location.pathname + location.search !== targetRoute) navigate(targetRoute);
      return;
    }
    setSources(failed.map((entry) => entry.item));
    setEditedName(failed.length === 1 && failed[0]!.plannedSlug ? { owner: failed[0]!.item, value: failed[0]!.plannedSlug } : undefined);
    setItemErrors(new Map(failed.map((entry) => [entry.item, entry.message])));
    setBusy(false);
    if (imported > 0) toast({ title: t("newProject.importedSome", { count: imported, failed: failed.length }) });
    setError(failed.length === 1 ? failed[0]!.message : t("newProject.importSomeFailed", { count: failed.length }));
  };

  const submitLabel =
    busy && progress
      ? t("newProject.importingProgress", progress)
      : batch
        ? allExisting
          ? t("newProject.alreadyOpen")
          : !hasCopy
            ? batchPending.length === 1
              ? t("newProject.openFolder")
              : t("newProject.openFolders", { count: batchPending.length })
            : batchPending.length === 1
              ? t("newProject.importOne")
              : t("newProject.importCount", { count: batchPending.length })
        : single
          ? openExisting
            ? t("newProject.openExisting")
            : openInPlace
              ? t("newProject.openFolder")
              : copyLocal
                ? t("newProject.copyAndImport")
                : t("newProject.import")
          : t("newProject.import");

  return (
    <Dialog
      open
      panelRef={dialogRef}
      onClose={busy ? () => {} : onClose}
      size={batch ? "md" : "sm"}
      title={t("newProject.fromFileTitle")}
      description={local ? t("newProject.fromFileDescription") : t("newProject.fromFileRemoteDescription")}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="new-project"
            disabled={submitDisabled}
            icon={busy || readingDrop ? <Spinner size="md" aria-hidden="true" /> : undefined}
          >
            {submitLabel}
          </Button>
        </>
      }
    >
      <form
        id="new-project"
        className="new-project-form"
        onSubmit={submit}
        onDragOver={(event) => {
          if (!hasFiles(event.dataTransfer)) return;
          event.preventDefault();
          if (!busy) setOver(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(event) => {
          if (!hasFiles(event.dataTransfer)) return;
          void drop(event);
        }}
      >
        <div className={`new-project-drop${batch ? " is-batch" : ""}${over ? " is-over" : ""}`}>
          {sources.length === 1 && single ? (
            <>
              {"zip" in single || "zipPath" in single ? <Archive size="lg" aria-hidden="true" /> : <FolderOpen size="lg" aria-hidden="true" />}
              <div className="new-project-drop-text">
                <strong>{single.name}</strong>
                <span title={sourceDetail(single)}>{sourceDetail(single)}</span>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={clearSources}>
                {t("newProject.change")}
              </Button>
            </>
          ) : batch ? (
            <>
              <div className="new-project-batch-head">
                <strong>{t("newProject.selectedCount", { count: sources.length })}</strong>
                <div className="new-project-drop-actions">
                  <Button size="sm" variant="ghost" disabled={busy || picking} onClick={() => zipInput.current?.click()}>
                    {t("newProject.chooseZip")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy || picking} onClick={() => void pickLocalFolders()}>
                    {t("newProject.chooseFolder")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={clearSources}>
                    {t("newProject.clear")}
                  </Button>
                </div>
              </div>
              <div className="new-project-batch-list" role="list">
                {sources.map((item, index) => {
                  const already = !copyLocal ? existingFor(item) : undefined;
                  const itemError = itemErrors.get(item);
                  const detail = itemError ?? (already ? `${t("newProject.alreadyOpen")} · ${sourceDetail(item)}` : sourceDetail(item));
                  return (
                    <div key={`${sourceKey(item)}:${index}`} className="new-project-batch-item" role="listitem">
                      {"zip" in item || "zipPath" in item ? <Archive size="md" aria-hidden="true" /> : <FolderOpen size="md" aria-hidden="true" />}
                      <div className="new-project-drop-text">
                        <strong>{item.name}</strong>
                        <span className={itemError ? "new-project-batch-error" : undefined} title={detail}>
                          {detail}
                        </span>
                      </div>
                      <IconButton size="sm" disabled={busy} label={t("newProject.removeItem", { name: item.name })} onClick={() => removeSource(item)}>
                        <X size="sm" />
                      </IconButton>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <span>{t("newProject.drop")}</span>
              <div className="new-project-drop-actions">
                <Button size="sm" disabled={busy || picking} onClick={() => zipInput.current?.click()}>
                  {t("newProject.chooseZip")}
                </Button>
                <Button size="sm" disabled={busy || picking} onClick={() => void pickLocalFolders()}>
                  {t("newProject.chooseFolder")}
                </Button>
              </div>
            </>
          )}
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            multiple
            hidden
            onChange={(event) => {
              const files = [...(event.target.files ?? [])].filter((file) => /\.zip$/i.test(file.name));
              if (files.length) addSources(files.map((zip) => ({ name: zip.name, zip })));
              event.target.value = "";
            }}
          />
          <input
            ref={folderInput}
            type="file"
            hidden
            {...{ webkitdirectory: "" }}
            onChange={(event) => {
              const files = event.target.files;
              if (files?.length) {
                const picked = filesInPicked(files);
                if (!picked.length) setError(t("newProject.emptyFolder"));
                else addSources([{ name: files[0]!.webkitRelativePath.split("/")[0] ?? "game", files: picked }]);
              }
              event.target.value = "";
            }}
          />
        </div>
        {sources.length === 0 && local ? (
          <Field label={t("newProject.localPath")}>
            {(field) => (
              <Input
                {...field}
                disabled={busy}
                value={manualPath}
                placeholder={t("newProject.localPathPlaceholder")}
                onChange={(event) => {
                  const next = event.target.value;
                  setManualPath(next);
                  if (!cleanTypedPath(next) && editedName?.owner === "manual") setEditedName(undefined);
                  setError(undefined);
                }}
                spellCheck={false}
              />
            )}
          </Field>
        ) : null}
        {single && existing && !copyLocal ? <Alert tone="info" title={t("newProject.folderInUse", { name: projectDisplayName(existing) })} /> : null}
        {allExisting ? <Alert tone="info" title={t("newProject.allFoldersInUse")} /> : null}
        {hasLocal ? (
          <Checkbox
            checked={copyLocal}
            disabled={busy}
            onChange={(checked) => {
              setCopyLocal(checked);
              setError(undefined);
              setItemErrors(new Map());
            }}
            label={batch ? t("newProject.copyInsteadMany") : t("newProject.copyInstead")}
            description={batch ? t("newProject.copyInsteadManyHint") : t("newProject.copyInsteadHint")}
          />
        ) : null}
        {needsDestination ? (
          <>
            <Field label={batch ? t("newProject.destinationFolder") : t("newProject.saveTo")}>
              {(field) => (
                <div className="plugin-add-source-row">
                  <Input
                    {...field}
                    disabled={busy}
                    value={parentFolder}
                    onChange={(event) => {
                      setParentOverride({ value: event.target.value, picked: false });
                      setError(undefined);
                      setItemErrors(new Map());
                    }}
                    spellCheck={false}
                  />
                  {desktop ? (
                    <Button variant="secondary" icon={<FolderOpen size="sm" />} disabled={busy || picking} onClick={() => void pickDestinationParent()}>
                      {t("newProject.browse")}
                    </Button>
                  ) : null}
                </div>
              )}
            </Field>
            {!batch ? (
              <Field label={t("newProject.folderName")} error={folderNameInvalid ? t("newProject.invalidFolderName") : undefined}>
                {(field) => (
                  <Input
                    {...field}
                    disabled={busy}
                    value={effectiveFolderName}
                    onChange={(event) => {
                      if (currentOwner) setEditedName({ owner: currentOwner, value: event.target.value });
                      setError(undefined);
                      setItemErrors(new Map());
                    }}
                    spellCheck={false}
                  />
                )}
              </Field>
            ) : null}
          </>
        ) : null}
        {error ? <Alert tone="danger" title={error} /> : null}
      </form>
    </Dialog>
  );
}

const SETUP_BANNER_DISMISSED_KEY = "omg.setupBannerDismissed";

/** A dismissible notice when no agent is ready to chat (`omg doctor`'s Agents ✗); broken plugins belong on Plugins, not Home. */
export function Missing() {
  const dismissed = useChoice(SETUP_BANNER_DISMISSED_KEY) === "1";
  const [checks, setChecks] = useState<DoctorCheck[]>();
  useEffect(() => {
    if (dismissed) return;
    const check = () =>
      void engine
        .run("doctor", {})
        .then((result) => setChecks((result.data as { checks: DoctorCheck[] }).checks))
        .catch(() => {});
    check();
    addEventListener("focus", check);
    // Providers, plugins (ACP agents), or account subscriptions may make an agent ready.
    const stop = onNewEvents((event) => (event.type === "providers.changed" || event.type === "plugin.changed" || event.type === "account.changed") && check());
    return () => {
      removeEventListener("focus", check);
      stop();
    };
  }, [dismissed]);
  const agent = checks?.find((check) => check.name === "Agents" && check.status === "fail");
  if (!agent || dismissed) return null;
  const none = agent.code === "agents.none";
  const signedOut = agent.code === "agents.signedOut" ? agent : undefined;
  return (
    <div className="projects-missing">
      <Alert
        tone="info"
        title={none ? t("projects.agentMissing") : t("projects.keyMissing")}
        onDismiss={() => keepChoice(SETUP_BANNER_DISMISSED_KEY, "1")}
        action={
          none ? (
            <Button size="sm" onClick={() => navigate("/settings/about")}>
              {t("projects.agentMissingAction")}
            </Button>
          ) : signedOut ? (
            <>
              <Button size="sm" variant="primary" onClick={() => navigate("/settings/agents")}>
                {t("projects.keyMissingAgents")}
              </Button>
              <Button size="sm" onClick={() => navigate("/settings/providers")}>
                {t("projects.keyMissingAdd")}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="primary" onClick={() => navigate("/settings/providers")}>
                {t("projects.keyMissingAdd")}
              </Button>
              <Button size="sm" onClick={() => navigate("/settings/agents")}>
                {t("projects.keyMissingAgents")}
              </Button>
            </>
          )
        }
      >
        {none ? t("projects.agentMissingHint") : signedOut ? t("projects.signedOutHint", { agents: signedOut.values?.signedOut ?? "", command: signedOut.commands?.[0]?.command ?? "" }) : t("projects.keyMissingHint")}
      </Alert>
    </div>
  );
}
