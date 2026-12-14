// The project list, as OhMyGame's Projects page (projects.tsx, project-card.tsx): a search, the sort, grid or list,
// batch selection (export / remove from list), live agent working indicators, and "New project" above cards (or rows)
// with the latest playtest's picture. Projects have no type here, so there is no type filter or column.
import { UNTITLED_PROJECT } from "@omg/protocol";
import { type DragEvent, type FormEvent, type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { inShell, shellInvoke } from "../appearance.ts";
import { ago, engine, isProjectWorking, listProjects, onNewEvents, type Project, projectClient, projectDisplayName, upload, useWorkingProjects } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Archive, Check, Download, FilePlus, FolderOpen, Import, LayoutGrid, List, MoreHorizontal, Plus, Search, Spinner, Trash2, X } from "../icons.ts";
import { follow, PageFrame, PageHeader, ProjectCover, projectPath, publishProjects, useProjects } from "../shell.tsx";
import { openSignIn } from "./account.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import { Alert, Button, Checkbox, ContextMenu, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SearchInput, SegmentedControl, Select, Tooltip, useToast } from "../ui/index.ts";
import { openNewGame } from "./new-game.tsx";
import { filesInEntry, filesInPicked } from "../pick.ts";
import { pathName, pathParent, within } from "../paths.ts";
import { type PickedFile, zipFiles } from "../zip.ts";
import { Generating } from "./parts.tsx";

import type { Check as DoctorCheck } from "./settings-agents.tsx";
import { GameIcon } from "../game-icon.tsx";
import { keepChoice, useChoice } from "../choices.ts";
import { useProjectAlerts } from "../run-alerts.ts";

export interface ProjectSelection {
  selecting: boolean;
  selected: boolean;
  onToggle: (range: boolean) => void;
}

export function Projects({ paid }: { paid: Set<string> }) {
  const projects = useProjects();
  const projectsFolder = useProjectsFolder();
  const working = useWorkingProjects();
  const alerts = useProjectAlerts();
  const [query, setQuery] = useState("");
  // The from-file dialog, open with what was dropped on the page when that is how it opened.
  const [importing, setImporting] = useState<{ source?: Source } | false>(false);
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const [error, setError] = useState<string>();
  const checks = useChecks();

  const sort: Sort = useChoice(SORT_KEY) === "name" ? "name" : "updated";
  const layout: Layout = useChoice(LAYOUT_KEY) === "list" ? "list" : "grid";
  // Plugin projects are listed in Plugins › Mine.
  const needle = query.trim().toLowerCase();
  const shown = projects
    ?.filter((project) => !project.plugin && (!needle || projectDisplayName(project).toLowerCase().includes(needle) || project.name.toLowerCase().includes(needle)))
    .sort((left, right) => (sort === "name" ? projectDisplayName(left).localeCompare(projectDisplayName(right), language()) : right.lastUsedAt.localeCompare(left.lastUsedAt)));
  const selection = useProjectsSelection(shown ?? []);
  return (
    <PageFrame active="projects">
      {/* As OhMyGame's: a folder or ZIP dropped anywhere on the page opens the from-file dialog with it. */}
      <div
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
          void droppedSource(event.dataTransfer).then((dropped) => (typeof dropped === "string" ? setError(dropped) : (setError(undefined), setImporting({ source: dropped }))));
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
                  { label: t("sidebar.newProject"), icon: <FilePlus size="sm" />, onSelect: () => openNewGame() },
                  { label: t("home.fromFile"), icon: <FolderOpen size="sm" />, onSelect: () => setImporting({}) },
                ]}
                trigger={(props) => (
                  <Button {...props} variant="primary" icon={<Plus size="sm" />}>
                    {t("sidebar.newProject")}
                  </Button>
                )}
              />
            </div>
          }
        />
        <Missing checks={checks} />
        {error ? (
          <div className="projects-missing">
            <Alert tone="danger" title={error} />
          </div>
        ) : null}
        {!projects ? (
          <Loading />
        ) : projects.filter((project) => !project.plugin).length === 0 ? (
          <Empty fill art={<GameIcon name="controller" tone="neutral" size={40} />} title={t("projects.empty")} />
        ) : shown!.length === 0 ? (
          <Empty fill icon={<Search size="md" />} title={t("projects.noMatch", { query: query.trim() })} />
        ) : layout === "grid" ? (
          <div className={`projects-grid${selection.selecting ? " is-selecting" : ""}`}>
            {shown!.map((project) => (
              <ProjectCard key={project.root} project={project} working={isProjectWorking(working, project.root)} waiting={alerts.waiting.has(project.root)} selection={selection.selectionFor(project)} />
            ))}
          </div>
        ) : (
          <div className={`projects-list${selection.selecting ? " is-selecting" : ""}`} role="list" aria-label={t("sidebar.projects")}>
            <div className="projects-list-head" aria-hidden="true">
              <span />
              <span>{t("projects.name")}</span>
              <span>{t("projects.updated")}</span>
            </div>
            {shown!.map((project) => (
              <div key={project.root} role="listitem">
                <ProjectRow project={project} working={isProjectWorking(working, project.root)} waiting={alerts.waiting.has(project.root)} selection={selection.selectionFor(project)} />
              </div>
            ))}
          </div>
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
      {importing && projects && <NewProject projects={projects} suggested={suggestFolder(projects, projectsFolder)} dropped={importing.source} onClose={() => setImporting(false)} />}
    </PageFrame>
  );
}

/** Batch selection on the Projects page: Shift-range, select all, sequential export and remove-from-list. */
function useProjectsSelection(visible: Project[]) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmRemove, setConfirmRemove] = useState(false);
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
      if (event.key !== "Escape" || confirmRemove) return;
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
    let exported = 0;
    const failed: string[] = [];
    setWork({ kind: "export", done: 0, total: targets.length });
    for (const [index, project] of targets.entries()) {
      try {
        const response = await fetch(`/v1/project-export?${new URLSearchParams({ root: project.root })}`);
        if (!response.ok) throw new Error(`${response.status}`);
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        const base = (project.title && project.title !== UNTITLED_PROJECT ? project.title : project.name).replace(/[<>:"/\\|?*]/g, "_").trim() || project.name;
        link.download = `${base}.zip`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        exported += 1;
        if (index + 1 < targets.length) await new Promise((resolve) => setTimeout(resolve, 150));
      } catch {
        failed.push(projectDisplayName(project));
      }
      setWork({ kind: "export", done: index + 1, total: targets.length });
    }
    setWork(undefined);
    if (exported) toast({ title: t("projects.exportedMany", { count: exported }) });
    if (failed.length) toast({ title: t("projects.exportFailed", { names: failed.join(", ") }), tone: "danger" });
  };

  const removeChosen = async () => {
    const targets = chosen;
    const failed: Project[] = [];
    setConfirmRemove(false);
    setWork({ kind: "remove", done: 0, total: targets.length });
    for (const [index, project] of targets.entries()) {
      try {
        await engine.run("project_forget", { folder: project.root }, { yes: true });
      } catch {
        failed.push(project);
      }
      setWork({ kind: "remove", done: index + 1, total: targets.length });
    }
    await listProjects().then(publishProjects, () => {});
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
  const exportableCount = chosen.filter((project) => !project.missing).length;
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
      <Button size="sm" icon={work?.kind === "export" ? <Spinner size="sm" /> : <Download size="sm" />} disabled={!!work || !exportableCount} onClick={() => void exportChosen()}>
        {t("projects.exportSelected")}
      </Button>
      <Button size="sm" className="projects-selection-remove" icon={work?.kind === "remove" ? <Spinner size="sm" /> : <Trash2 size="sm" />} disabled={!!work} onClick={() => setConfirmRemove(true)}>
        {t("projects.removeSelected")}
      </Button>
      <IconButton size="sm" label={t("projects.clearSelection")} disabled={!!work} onClick={exit}>
        <X size="md" />
      </IconButton>
    </div>
  ) : null;

  const dialogs = confirmRemove ? (
    <Dialog
      open
      onClose={() => setConfirmRemove(false)}
      size="sm"
      title={t("projects.removeManyTitle", { count: chosen.length })}
      footer={
        <>
          <Button onClick={() => setConfirmRemove(false)}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={() => void removeChosen()}>
            {t("projectMenu.forgetConfirm")}
          </Button>
        </>
      }
    >
      <p className="projects-remove-note">{t("projects.removeManyKeepsFolders", { count: chosen.length })}</p>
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

export function ProjectCard({ project, working = false, waiting = false, selection }: { project: Project; working?: boolean; waiting?: boolean; selection?: ProjectSelection }) {
  const display = projectDisplayName(project);
  const body = (
    <>
      <span className="project-card-preview" aria-hidden="true">
        <ProjectCover project={project} className="project-card-cover" iconSize={38} />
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
  const { menu, dialogs } = useProjectMenu(project, () => navigate(projectPath(project)));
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
function ProjectRow({ project, working = false, waiting = false, selection }: { project: Project; working?: boolean; waiting?: boolean; selection?: ProjectSelection }) {
  const display = projectDisplayName(project);
  const { menu, dialogs } = useProjectMenu(project, () => navigate(projectPath(project)));
  const inside = (
    <>
      <span className="project-card-preview" aria-hidden="true">
        <ProjectCover project={project} className="project-card-cover" iconSize={18} />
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

/** Settings › General's folder for new projects (`projects.folder`), when set. */
export const readProjectsFolder = () =>
  engine.run("config_get", { key: "projects.folder" }).then(
    (result) => (result.data as { value?: string }).value,
    () => undefined,
  );

export function useProjectsFolder(): string | undefined {
  const [folder, setFolder] = useState<string>();
  useEffect(() => {
    let live = true;
    void readProjectsFolder().then((value) => live && setFolder(value));
    return () => {
      live = false;
    };
  }, []);
  return folder;
}

/** In the folder Settings names, else beside the newest game project, else ~/Games; named `base`, numbered while taken. */
export function suggestFolder(projects: Project[], folder?: string, base = "my-game"): string {
  const latest = projects.find((project) => !project.missing && !project.plugin);
  const parent = folder ?? (latest ? pathParent(latest.root) : "~/Games");
  const taken = new Set(projects.map((project) => project.name));
  let name = base;
  for (let number = 2; taken.has(name); number++) name = `${base}-${number}`;
  return `${parent}/${name}`;
}

/** A game to start from, dropped or picked: a ZIP, a browser-picked folder's files, or a desktop local folder path. */
type Source = { name: string; zip: File } | { name: string; files: PickedFile[] } | { name: string; path: string };

const hasFiles = (transfer: DataTransfer) => [...transfer.types].includes("Files");

/** The folder or ZIP in a drop, or the message saying why it isn't one. */
async function droppedSource(transfer: DataTransfer): Promise<Source | string> {
  const items = [...transfer.items].filter((each) => each.kind === "file");
  if (items.length !== 1) return t("projects.importDropOne");
  const entry = items[0]!.webkitGetAsEntry();
  const file = items[0]!.getAsFile();
  try {
    if (entry?.isDirectory) return { name: entry.name, files: await filesInEntry(entry as FileSystemDirectoryEntry) };
    if (file && /\.zip$/i.test(file.name)) return { name: file.name, zip: file };
    return t("newProject.dropWhat");
  } catch (cause) {
    return cause instanceof Error && cause.message === "tooMany" ? t("newProject.tooMany") : String(cause);
  }
}

const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * A project from a game's ZIP or folder (`omg new --from`, or `omg init` in place for a desktop-picked local folder),
 * as OhMyGame's 选择项目; new games start from Home's kinds.
 */
export function NewProject({ projects, suggested, dropped, onClose }: { projects: Project[]; suggested: string; dropped?: Source; onClose: () => void }) {
  const named = (chosen: Source) => `${pathParent(suggested)}/${chosen.name.replace(/\.zip$/i, "").replace(/[^\w.-]+/g, "-") || "my-game"}`;
  const [folder, setFolder] = useState(dropped ? named(dropped) : suggested);
  const [source, setSource] = useState<Source | undefined>(dropped);
  // Desktop-picked local folders open in place by default (`project_init`); toggling copies them into a new folder instead.
  const [copyLocal, setCopyLocal] = useState(false);
  const [over, setOver] = useState(false);
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // The folder is named after the game, until the person names it.
  const [renamed, setRenamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const existing = source && "path" in source
    ? projects.find((project) => !project.missing && (project.root === source.path || within(project.root, source.path) !== undefined))
    : undefined;
  const openExisting = Boolean(existing && !copyLocal);
  const openInPlace = Boolean(source && "path" in source && !copyLocal && !existing);

  const choose = (chosen: Source) => {
    setSource(chosen);
    setCopyLocal(false);
    setError(undefined);
    if (!renamed) setFolder(named(chosen));
  };

  const pickLocalFolder = async () => {
    if (!inShell()) {
      folderInput.current?.click();
      return;
    }
    try {
      const picked = (await shellInvoke("pick_folder", { initial: null })) as string | null;
      if (picked) choose({ name: pathName(picked) || "game", path: picked });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  // A ZIP or a folder dropped anywhere on the dialog.
  const drop = async (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const dropped = await droppedSource(event.dataTransfer);
    if (typeof dropped === "string") setError(dropped);
    else choose(dropped);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!source) return;
    if (openExisting && existing) {
      onClose();
      navigate(projectPath(existing));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if ("path" in source && !copyLocal) {
        const opened = (await projectClient(source.path).run("project_init", {})).data as { root: string };
        await listProjects().then(publishProjects, () => {});
        onClose();
        navigate(projectPath({ name: pathName(opened.root) }));
        return;
      }
      const from = "path" in source ? source.path : await upload("zip" in source ? source.zip : await zipFiles(source.files));
      const made = (await engine.run("project_new", { folder: folder.trim(), from })).data as { root: string };
      await listProjects().then(publishProjects, () => {});
      onClose();
      navigate(projectPath({ name: pathName(made.root) }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  const needsDestination = !source || !("path" in source) || copyLocal;

  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("newProject.fromFileTitle")}
      description={t("newProject.fromFileDescription")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="new-project"
            disabled={busy || !source || (needsDestination && !folder.trim())}
            icon={busy ? <Spinner size="md" aria-hidden="true" /> : undefined}
          >
            {openExisting ? t("newProject.openExisting") : openInPlace ? t("newProject.openFolder") : t("newProject.create")}
          </Button>
        </>
      }
    >
      <form
        id="new-project"
        className="new-project-form"
        onSubmit={submit}
        onDragOver={(event) => {
          if (![...event.dataTransfer.types].includes("Files")) return;
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(event) => void drop(event)}
      >
        <div className={`new-project-drop${over ? " is-over" : ""}`}>
          {source ? (
            <>
              {"zip" in source ? <Archive size="lg" aria-hidden="true" /> : <FolderOpen size="lg" aria-hidden="true" />}
              <div className="new-project-drop-text">
                <strong>{source.name}</strong>
                <span>
                  {"zip" in source
                    ? fileSize(source.zip.size)
                    : "path" in source
                      ? source.path
                      : source.files.length === 1
                        ? t("newProject.oneFile")
                        : t("newProject.files", { count: source.files.length })}
                </span>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setSource(undefined)}>
                {t("newProject.change")}
              </Button>
            </>
          ) : (
            <>
              <span>{t("newProject.drop")}</span>
              <div className="new-project-drop-actions">
                <Button size="sm" onClick={() => zipInput.current?.click()}>
                  {t("newProject.chooseZip")}
                </Button>
                <Button size="sm" onClick={() => void pickLocalFolder()}>
                  {t("newProject.chooseFolder")}
                </Button>
              </div>
            </>
          )}
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) choose({ name: file.name, zip: file });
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
              if (files?.length) choose({ name: files[0]!.webkitRelativePath.split("/")[0] ?? "game", files: filesInPicked(files) });
              event.target.value = "";
            }}
          />
        </div>
        {existing && !copyLocal ? <Alert tone="info" title={t("newProject.folderInUse", { name: existing.name })} /> : null}
        {source && "path" in source ? (
          <Checkbox checked={copyLocal} onChange={setCopyLocal} label={t("newProject.copyInstead")} description={t("newProject.copyInsteadHint")} />
        ) : null}
        {needsDestination ? (
          <Field label={t("newProject.folder")} error={error}>
            {(field) => (
              <Input
                {...field}
                value={folder}
                onChange={(event) => {
                  setRenamed(true);
                  setFolder(event.target.value);
                }}
                spellCheck={false}
              />
            )}
          </Field>
        ) : error ? (
          <Alert tone="danger" title={error} />
        ) : null}
      </form>
    </Dialog>
  );
}

/** `omg doctor`'s checks, asked again when the person comes back to the page (from installing an agent, say). */
export function useChecks(): DoctorCheck[] | undefined {
  const [checks, setChecks] = useState<DoctorCheck[]>();
  useEffect(() => {
    const check = () =>
      void engine
        .run("doctor", {})
        .then((result) => setChecks((result.data as { checks: DoctorCheck[] }).checks))
        .catch(() => {});
    check();
    addEventListener("focus", check);
    // Signed in, OhMyGame's models arrive a moment later.
    const stop = onNewEvents((event) => event.type === "providers.changed" && check());
    return () => {
      removeEventListener("focus", check);
      stop();
    };
  }, []);
  return checks;
}

/** A notice when no agent is ready to chat (`omg doctor`'s Agents ✗); broken plugins belong on Plugins, not Home. */
export function Missing({ checks }: { checks: DoctorCheck[] | undefined }) {
  const agent = checks?.find((check) => check.name === "Agents" && check.status === "fail");
  if (!agent) return null;
  const none = agent.code === "agents.none";
  const signedOut = agent.code === "agents.signedOut" ? agent : undefined;
  return (
    <div className="projects-missing">
      <Alert
        tone="info"
        title={none ? t("projects.agentMissing") : t("projects.keyMissing")}
        action={
          none ? (
            <Button size="sm" onClick={() => navigate("/settings/about")}>
              {t("projects.agentMissingAction")}
            </Button>
          ) : (
            <>
              <Button size="sm" variant="primary" onClick={openSignIn}>
                {t("sidebar.signIn")}
              </Button>
              <Button size="sm" onClick={() => navigate("/settings/providers")}>
                {t("projects.keyMissingAdd")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => navigate("/settings/agents")}>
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
