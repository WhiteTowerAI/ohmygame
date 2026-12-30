// The menu every project has wherever it shows (its card, its page's title), as OhMyGame's (project-card.tsx): open
// (on a card), rename, duplicate, open its folder (on this computer; elsewhere, copy its path), export, its icon, the
// models it generates with, its file history, and remove it from the list. Renaming updates `title` in ohmygame.json
// without moving the folder; removing asks first, keeping the folder by default with an opt-in option to move it to the OS Trash.
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { inShell, shellInvoke } from "../appearance.ts";
import { engine, isGameProject, isLocal, onNewEvents, type Project, projectClient, projectDisplayName, projectKind } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { t } from "../i18n.ts";
import { joinPath, pathName, pathParent, windowsPath } from "../paths.ts";
import { forgetProject } from "../preferences.ts";
import { Ban, ChevronDown, ChevronUp, Copy, Download, Duplicate, ExternalLink, FolderOpen, History, Image, Pin, Play, Plug, SettingsMinimal, SlidersHorizontal, Terminal, Trash2 } from "../icons.ts";
import { isProjectPinned, toggleProjectPin, usePinnedProjects } from "../project-list.tsx";
import { FileHistoryDialog } from "./file-history.tsx";
import { useProjectPluginsPanel } from "./project-plugins-dialog.tsx";
import { useProjectSkillsPanel } from "./project-skills-dialog.tsx";
import { ProjectCover, projectPath, refreshProjects, SYMBOL_ICONS } from "../shell.tsx";
import { PROJECT_SYMBOLS, PROJECT_TONES, projectSymbol, UNTITLED_PROJECT } from "@omg/protocol";
import { Alert, Button, Checkbox, Dialog, IconButton, Input, Loading, type MenuEntry, Popover, Select, Tabs, useToast } from "../ui/index.ts";
import { mediaModelName, providerLabel } from "../providers/icons.ts";
import { ProviderMark } from "../providers/mark.tsx";
import { Group, Row } from "./settings-shared.tsx";
import { setGlobalUsageTarget, type Range } from "./usage-data.ts";
import { ProjectUsagePanel, useUsageStats } from "./usage-summary.tsx";

const loadMediaPicker = () => import("./media-picker.tsx");
const MediaPicker = lazy(() => loadMediaPicker().then((mod) => ({ default: mod.MediaPicker })));

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** Opens the OS terminal in a project folder through the desktop shell, surfacing errors via toast. */
export async function openProjectTerminal(root: string, toast: ReturnType<typeof useToast>): Promise<void> {
  try {
    await shellInvoke("open_terminal", { cwd: root });
  } catch (cause) {
    toast({ title: t("projectMenu.openTerminalFailed"), description: failure(cause), tone: "danger" });
  }
}
/** The pictures `omg project icon` takes. */
const ICON_FILE = /\.(png|jpe?g|webp|gif)$/i;

const hereAt = (project: Project) => decodeURIComponent(location.pathname) === decodeURIComponent(projectPath(project));

/** Confirmation dialog for removing a project from OhMyGame, with an explicit opt-in checkbox to also move its folder to the OS Trash. */
export function ForgetProjectDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [trash, setTrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const recycleBin = windowsPath(project.root);
  const canTrash = !project.missing;
  const description = project.missing
    ? t("projectMenu.forgetMissingDescription", { path: project.root })
    : trash
      ? t(recycleBin ? "projectMenu.forgetRecycleBinDescription" : "projectMenu.forgetTrashDescription")
      : t("projectMenu.forgetDescription");
  const submit = async () => {
    setBusy(true);
    try {
      await engine.run("project_forget", { folder: project.root, ...(canTrash && trash ? { trash: true } : {}) }, { yes: true });
      forgetProject(project.name);
      const kind = projectKind(project);
      if (hereAt(project)) navigate(kind === "plugin" ? "/plugins?tab=mine" : kind === "skill" ? "/skills?tab=mine" : "/");
      await refreshProjects();
      onClose();
    } catch (cause) {
      toast({ title: t("projectMenu.forgetFailed"), description: failure(cause), tone: "danger" });
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={busy ? () => {} : onClose}
      size="sm"
      title={t("projectMenu.forgetTitle", { name: projectDisplayName(project) })}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant={canTrash && trash ? "danger" : "primary"} disabled={busy} onClick={() => void submit()}>
            {canTrash && trash ? t(recycleBin ? "projectMenu.moveToRecycleBin" : "projectMenu.moveToTrash") : t("projectMenu.forgetConfirm")}
          </Button>
        </>
      }
    >
      <p className="projects-remove-note">{description}</p>
      {canTrash ? (
        <div className="project-forget-option">
          <Checkbox
            checked={trash}
            disabled={busy}
            onChange={setTrash}
            label={t(recycleBin ? "projectMenu.alsoRecycleBin" : "projectMenu.alsoTrash")}
            description={project.root}
          />
        </div>
      ) : null}
    </Dialog>
  );
}

type ProjectSettingsTab = "general" | "models" | "usage";

/** `open` is a card's: its menu opens and pins the project too. */
export function useProjectMenu(
  project: Project,
  open?: () => void,
): {
  menu: MenuEntry[];
  dialogs: ReactNode;
  openPlugins: () => void;
  openModels: () => void;
  openSettings: () => void;
  openExport: () => void;
  openTerminal: () => Promise<void>;
} {
  const [settingsTab, setSettingsTab] = useState<ProjectSettingsTab>();
  const [extensionsTab, setExtensionsTab] = useState<"plugins" | "skills">();
  const [history, setHistory] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const pinnedRoots = usePinnedProjects();
  const pinned = isProjectPinned(project.root, pinnedRoots);
  const toast = useToast();

  const duplicate = async () => {
    // "<name> copy", then "<name> copy 2", …: the engine refuses a folder that has files.
    for (let number = 1; number < 50; number++) {
      const suffix = ` copy${number > 1 ? ` ${number}` : ""}`;
      const folder = joinPath(pathParent(project.root), `${project.name}${suffix}`);
      try {
        const made = (await engine.run("project_new", { folder, from: project.root })).data as { root: string };
        if (project.title && project.title !== UNTITLED_PROJECT) {
          const nextTitle = `${[...project.title].slice(0, 60 - suffix.length).join("")}${suffix}`;
          await projectClient(made.root).run("project_title", { title: nextTitle }).catch(() => {});
        }
        await refreshProjects();
        navigate(projectPath({ name: pathName(made.root) }));
        return;
      } catch (cause) {
        if ((cause as { body?: { code?: string } }).body?.code !== "conflict") return toast({ title: t("projectMenu.duplicateFailed"), description: failure(cause), tone: "danger" });
      }
    }
  };

  const openFolder = async () => {
    try {
      await projectClient(project.root).run("project_reveal", { file: "." });
    } catch (cause) {
      toast({ title: t("projectMenu.openFolderFailed"), description: failure(cause), tone: "danger" });
    }
  };

  const openTerminal = useCallback(() => openProjectTerminal(project.root, toast), [project.root, toast]);

  // A phone can't open the computer's folder; the path is what it can use, so a failed copy shows it.
  const copyPath = async () => {
    if (await copyText(project.root)) toast({ title: t("projectMenu.pathCopied") });
    else toast({ title: t("common.copyFailed"), description: project.root, tone: "danger" });
  };

  const forgetItem: MenuEntry = { label: t("projectMenu.forget"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => setForgetting(true) };
  // A project whose folder is gone can only leave the list.
  const menu: MenuEntry[] = project.missing ? [forgetItem] : [
    ...(open
      ? [
          { label: t("projectMenu.open"), icon: <Play size="sm" />, onSelect: open },
          { label: pinned ? t("projectMenu.unpin") : t("projectMenu.pin"), icon: <Pin size="sm" />, onSelect: () => void toggleProjectPin(project.root) },
          "separator" as const,
        ]
      : []),
    { label: t("projectMenu.settings"), icon: <SettingsMinimal size="sm" />, onSelect: () => setSettingsTab("general") },
    { label: t("projectPlugins.menu"), icon: <Plug size="sm" />, onSelect: () => setExtensionsTab("plugins") },
    { label: t("fileHistory.title"), icon: <History size="sm" />, onSelect: () => setHistory(true) },
    "separator",
    // The folder opens on the computer running the engine: from a phone, its path is what's of use.
    isLocal()
      ? { label: t("projectMenu.openFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openFolder() }
      : { label: t("projectMenu.copyPath"), icon: <Copy size="sm" />, onSelect: () => void copyPath() },
    ...(inShell() ? [{ label: t("projectMenu.openTerminal"), icon: <Terminal size="sm" />, onSelect: () => void openTerminal() }] : []),
    { label: t("projectMenu.duplicate"), icon: <Duplicate size="sm" />, onSelect: () => void duplicate() },
    ...(!isGameProject(project) ? [] : [{ label: t("projectMenu.export"), icon: <Download size="sm" />, onSelect: () => setExporting(true) }]),
    "separator",
    forgetItem,
  ];
  const dialogs = (
    <>
      {settingsTab ? <ProjectSettingsDialog project={project} initialTab={settingsTab} onClose={() => setSettingsTab(undefined)} /> : null}
      {extensionsTab ? <ProjectExtensionsDialog project={project} initialTab={extensionsTab} onClose={() => setExtensionsTab(undefined)} /> : null}
      {history ? <FileHistoryDialog project={project} onClose={() => setHistory(false)} /> : null}
      {exporting ? <ExportDialog project={project} onClose={() => setExporting(false)} /> : null}
      {forgetting ? <ForgetProjectDialog project={project} onClose={() => setForgetting(false)} /> : null}
    </>
  );
  const openPlugins = useCallback(() => setExtensionsTab("plugins"), []);
  const openModels = useCallback(() => setSettingsTab("models"), []);
  const openSettings = useCallback(() => setSettingsTab("general"), []);
  const openExport = useCallback(() => setExporting(true), []);
  return { menu, dialogs, openPlugins, openModels, openSettings, openExport, openTerminal };
}

/** Combined Project Plugins & Skills dialog. */
function ProjectExtensionsDialog({ project, initialTab, onClose }: { project: Project; initialTab: "plugins" | "skills"; onClose: () => void }) {
  const [tab, setTab] = useState<"plugins" | "skills">(initialTab);
  const plugins = useProjectPluginsPanel(project, onClose, true);
  const skills = useProjectSkillsPanel(project, onClose, true);
  const current = tab === "plugins" ? plugins : skills;

  return (
    <>
      <Dialog
        open
        size="md"
        title={t("projectPlugins.menuTitle")}
        description={current.description}
        onClose={onClose}
        footer={current.footer}
      >
        <div className="project-settings-tabs">
          <Tabs<"plugins" | "skills">
            variant="pills"
            label={t("projectPlugins.menuTitle")}
            value={tab}
            onChange={setTab}
            tabs={[
              { value: "plugins", label: t("projectPlugins.title"), ...(plugins.count ? { count: plugins.count } : {}) },
              { value: "skills", label: t("projectSkills.title"), ...(skills.count ? { count: skills.count } : {}) },
            ]}
          />
        </div>
        {current.body}
      </Dialog>
      {plugins.confirmDialog}
    </>
  );
}

/** Number of symbols shown in the single-row collapsed state (one full 12-column row). */
const COMPACT_SYMBOLS = 12;

/** Initial editable title for rename inputs: blank when still on the default placeholder so typing replaces it cleanly. */
const editableTitle = (project: Project) => (project.title === UNTITLED_PROJECT ? "" : (project.title ?? project.name));

/** Unified Project Settings dialog: General (name, icon, cover), Models (per-project media defaults), and Usage. */
function ProjectSettingsDialog({ project, initialTab, onClose }: { project: Project; initialTab: ProjectSettingsTab; onClose: () => void }) {
  const [tab, setTab] = useState<ProjectSettingsTab>(initialTab);
  const [usageActivated, setUsageActivated] = useState(initialTab === "usage");
  const [usageRange, setUsageRange] = useState<Range>("all");
  const usageState = useUsageStats(project.root, usageActivated);
  const [name, setName] = useState(() => editableTitle(project));
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string>();
  const [picking, setPicking] = useState<"icon" | "cover">();
  const [iconBusy, setIconBusy] = useState(false);
  const [coverBusy, setCoverBusy] = useState(false);
  const [coverFrom, setCoverFrom] = useState<"chosen" | "playtest" | "none">();
  const [savedRules, setSavedRules] = useState<string[]>([]);
  const [clearingRules, setClearingRules] = useState(false);
  const toast = useToast();
  const shown = projectSymbol(project.name, project.symbol);
  const ownPicture = Boolean(project.icon);
  const [symbolsExpanded, setSymbolsExpanded] = useState(() => !ownPicture && PROJECT_SYMBOLS.indexOf(shown.icon) >= COMPACT_SYMBOLS);
  const typed = name.trim();
  const currentTitle = editableTitle(project);
  const kind = projectKind(project);
  const studio = kind !== "game";
  const dirtyName = !studio && Boolean(typed) && typed !== currentTitle;
  const nameFieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!studio) nameFieldRef.current?.select();
  }, [studio]);

  useEffect(() => {
    let live = true;
    void projectClient(project.root)
      .run("chat_permissions", {})
      .then(
        (result) => live && setSavedRules((result.data as { rules?: string[] }).rules ?? []),
        () => {},
      );
    return () => {
      live = false;
    };
  }, [project.root]);

  const clearSavedRules = async () => {
    setClearingRules(true);
    try {
      await projectClient(project.root).run("chat_permissions", { clear: true });
      setSavedRules([]);
      toast({ title: t("projectMenu.approvalsCleared") });
    } catch (cause) {
      toast({ title: t("projectMenu.approvalsClearFailed"), description: failure(cause), tone: "danger" });
    } finally {
      setClearingRules(false);
    }
  };

  useEffect(() => {
    if (studio) return;
    let live = true;
    void projectClient(project.root)
      .run("project_cover", {})
      .then(
        (result) => live && setCoverFrom((result.data as { from?: "chosen" | "playtest" | "none" }).from),
        () => {},
      );
    return () => {
      live = false;
    };
  }, [studio, project.root]);

  const saveName = async () => {
    if (!dirtyName) return;
    setRenaming(true);
    setRenameError(undefined);
    try {
      await projectClient(project.root).run("project_title", { title: typed });
      await refreshProjects();
      onClose();
    } catch (cause) {
      setRenameError(failure(cause));
      setRenaming(false);
    }
  };

  const changeIcon = async (input: Record<string, unknown>) => {
    setIconBusy(true);
    try {
      await projectClient(project.root).run("project_icon", input);
      await refreshProjects();
    } catch (cause) {
      toast({ title: t("mediaPicker.iconFailed"), description: failure(cause), tone: "danger" });
    } finally {
      setIconBusy(false);
    }
  };

  const changeCover = async (input: Record<string, unknown>) => {
    setCoverBusy(true);
    try {
      const result = await projectClient(project.root).run("project_cover", input);
      setCoverFrom((result.data as { from?: "chosen" | "playtest" | "none" }).from);
      await refreshProjects();
    } catch (cause) {
      toast({ title: t("mediaPicker.coverFailed"), description: failure(cause), tone: "danger" });
    } finally {
      setCoverBusy(false);
    }
  };

  if (picking) {
    const target = picking;
    return (
      <Suspense fallback={null}>
        <MediaPicker
          title={target === "cover" ? t("mediaPicker.chooseCover") : t("mediaPicker.chooseIcon")}
          root={project.root}
          kinds={["image"]}
          accept={(file) => ICON_FILE.test(file)}
          upload="image/png,image/jpeg,image/webp,image/gif"
          onClose={() => setPicking(undefined)}
          onPick={([item]) => {
            setPicking(undefined);
            void loadMediaPicker()
              .then(({ intoProject }) => intoProject(project.root, item!))
              .then(
                (image) => (target === "cover" ? changeCover({ image }) : changeIcon({ image })),
                (cause: unknown) => toast({ title: t(target === "cover" ? "mediaPicker.coverFailed" : "mediaPicker.iconFailed"), description: failure(cause), tone: "danger" }),
              );
          }}
        />
      </Suspense>
    );
  }

  const visibleSymbols = symbolsExpanded ? PROJECT_SYMBOLS : PROJECT_SYMBOLS.slice(0, COMPACT_SYMBOLS);

  const selectTab = (next: ProjectSettingsTab) => {
    setTab(next);
    if (next === "usage") setUsageActivated(true);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="md"
      title={t("projectMenu.settingsTitle")}
      footer={
        tab === "usage" ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="project-usage-full-link"
              onClick={() => {
                setGlobalUsageTarget(project.root, usageRange);
                onClose();
                navigate("/settings/usage");
              }}
            >
              <span>{t("usage.viewFull")}</span>
              <ExternalLink size="xs" aria-hidden="true" />
            </Button>
            <span className="project-usage-footer-spacer" />
            <Button onClick={onClose}>{t("common.close")}</Button>
          </>
        ) : (
          <Button onClick={onClose}>{t("common.close")}</Button>
        )
      }
    >
      <div className="project-settings-tabs">
        <Tabs<ProjectSettingsTab>
          variant="pills"
          label={t("projectMenu.settingsTitle")}
          value={tab}
          onChange={selectTab}
          tabs={[
            { value: "general", label: t("projectMenu.general") },
            { value: "models", label: t("projectMenu.models") },
            { value: "usage", label: t("projectMenu.usage") },
          ]}
        />
      </div>
      {tab === "general" ? (
        <div className="project-settings-body">
          {studio ? (
            <div className="project-settings-media-row">
              <div className="project-settings-media-copy">
                <span className="ui-field-label">{t("projectMenu.name")}</span>
                <span className="project-settings-media-hint">
                  {projectDisplayName(project)} · {t(kind === "skill" ? "projectMenu.skillNameHint" : "projectMenu.pluginNameHint")}
                </span>
              </div>
            </div>
          ) : (
            <form
              className="ui-field"
              onSubmit={(event) => {
                event.preventDefault();
                void saveName();
              }}
            >
              <label htmlFor="project-settings-name" className="ui-field-label">
                {t("projectMenu.name")}
              </label>
              <div className="project-settings-name">
                <Input
                  ref={nameFieldRef}
                  id="project-settings-name"
                  data-modal-initial-focus={tab === "general" ? "" : undefined}
                  aria-describedby={renameError ? "project-settings-name-error" : undefined}
                  aria-invalid={renameError ? true : undefined}
                  placeholder={t("projects.untitled")}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  spellCheck={false}
                />
                <Button variant="primary" type="submit" disabled={renaming || !dirtyName}>
                  {t("common.save")}
                </Button>
              </div>
              {renameError ? (
                <p id="project-settings-name-error" className="ui-field-error">
                  {renameError}
                </p>
              ) : null}
            </form>
          )}
          {!studio ? (
            <>
              <div className="project-settings-icon">
                <div className="project-settings-media-row">
                  <ProjectCover project={project} className="project-settings-icon-preview" iconSize={20} mark />
                  <div className="project-settings-media-copy">
                    <span className="ui-field-label">{t("projectMenu.icon")}</span>
                    <span className="project-settings-media-hint">{ownPicture ? t("projectIcon.custom") : t("projectIcon.defaultHint")}</span>
                  </div>
                  <div className="project-settings-icon-actions">
                    {ownPicture || project.symbol ? (
                      <Button size="sm" variant="ghost" disabled={iconBusy} onClick={() => void changeIcon({ clear: true })}>
                        {t("projectIcon.reset")}
                      </Button>
                    ) : null}
                    <Button size="sm" icon={<Image size="sm" />} disabled={iconBusy} onClick={() => setPicking("icon")}>
                      {t("projectIcon.picture")}
                    </Button>
                  </div>
                </div>
                <div className="project-icon-picker">
                  <div className="project-icon-symbols" role="radiogroup" aria-label={t("projectIcon.library")}>
                    {visibleSymbols.map((symbolName) => {
                      const Symbol = SYMBOL_ICONS[symbolName];
                      const label = t(`projectIcon.symbols.${symbolName}`);
                      return (
                        <button key={symbolName} type="button" role="radio" aria-checked={!ownPicture && shown.icon === symbolName} aria-label={label} title={label} disabled={iconBusy} className="project-icon-symbol" onClick={() => void changeIcon({ symbol: symbolName, tone: shown.tone })}>
                          <Symbol size={18} aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>
                  <div className="project-icon-footer">
                    <div className="project-icon-tones" role="radiogroup" aria-label={t("projectIcon.tone")}>
                      {Array.from({ length: PROJECT_TONES }, (_, tone) => (
                        <button key={tone} type="button" role="radio" aria-checked={!ownPicture && shown.tone === tone} aria-label={t("projectIcon.toneOption", { number: tone + 1 })} disabled={iconBusy} className="project-icon-tone" style={{ background: `var(--project-cover-bg-${tone})` }} onClick={() => void changeIcon({ symbol: shown.icon, tone })} />
                      ))}
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="project-icon-more"
                      aria-expanded={symbolsExpanded}
                      onClick={() => setSymbolsExpanded((open) => !open)}
                    >
                      {t(symbolsExpanded ? "projectIcon.fewer" : "projectIcon.more")}
                      {symbolsExpanded ? <ChevronUp size="xs" aria-hidden="true" /> : <ChevronDown size="xs" aria-hidden="true" />}
                    </Button>
                  </div>
                </div>
              </div>
              <div className="project-settings-cover">
                <div className="project-settings-media-row">
                  <ProjectCover project={project} className="project-settings-cover-preview" iconSize={18} />
                  <div className="project-settings-media-copy">
                    <span className="ui-field-label">{t("projectMenu.cover")}</span>
                    <span className="project-settings-media-hint">
                      {coverFrom === "chosen" ? t("projectCover.custom") : coverFrom === "playtest" ? t("projectCover.autoPlaytest") : t("projectCover.none")}
                    </span>
                  </div>
                  <div className="project-settings-icon-actions">
                    {coverFrom === "chosen" ? (
                      <Button size="sm" variant="ghost" disabled={coverBusy} onClick={() => void changeCover({ auto: true })}>
                        {t("projectCover.auto")}
                      </Button>
                    ) : null}
                    <Button size="sm" icon={<Image size="sm" />} disabled={coverBusy} onClick={() => setPicking("cover")}>
                      {t("projectIcon.picture")}
                    </Button>
                  </div>
                </div>
              </div>
            </>
          ) : null}
          {savedRules.length > 0 ? (
            <div className="project-settings-cover">
              <div className="project-settings-media-row">
                <div className="project-settings-media-copy">
                  <span className="ui-field-label">{t("projectMenu.approvals")}</span>
                  <span className="project-settings-media-hint">
                    {t(savedRules.length === 1 ? "projectMenu.approvalsCountOne" : "projectMenu.approvalsCount", { count: savedRules.length })}
                  </span>
                </div>
                <div className="project-settings-icon-actions">
                  <Button size="sm" variant="ghost" disabled={clearingRules} onClick={() => void clearSavedRules()}>
                    {t("projectMenu.clearApprovals")}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : tab === "models" ? (
        <ProjectModelsPanel project={project} />
      ) : (
        <ProjectUsagePanel projectName={projectDisplayName(project)} range={usageRange} onRangeChange={setUsageRange} state={usageState} />
      )}
    </Dialog>
  );
}

interface MediaModels {
  media: "image" | "video" | "3d" | "audio";
  models: { name: string; label?: string }[];
  /** The project's own default. */
  project?: string;
  /** This computer's, which the project follows without its own. */
  computer?: string;
}

/** The models `omg gen` uses in this project (`omg project models`), each kind following this computer's until chosen. */
/** Export as a ZIP: OhMyGame's files (canvas, media records) by default, the chats only when asked, or the game alone. */
function ExportDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [ours, setOurs] = useState(true);
  const [chats, setChats] = useState(false);
  const download = () => {
    const link = document.createElement("a");
    link.href = `/v1/project-export?${new URLSearchParams({ root: project.root, ...(ours ? (chats ? { chats: "1" } : {}) : { game: "1" }) })}`;
    link.click();
    onClose();
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("projectMenu.export")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" icon={<Download size="sm" />} onClick={download}>
            {t("projectMenu.exportZip")}
          </Button>
        </>
      }
    >
      <div className="project-export">
        <Checkbox checked={ours} onChange={setOurs} label={t("projectMenu.exportOurs")} description={t("projectMenu.exportOursHint")} />
        <Checkbox checked={ours && chats} disabled={!ours} onChange={setChats} label={t("projectMenu.exportChats")} description={t("projectMenu.exportChatsHint")} />
      </div>
    </Dialog>
  );
}

function ProjectModelsPanel({ project, compact = false }: { project: Project; compact?: boolean }) {
  const [lists, setLists] = useState<MediaModels[]>();
  const [failed, setFailed] = useState<string>();
  const client = projectClient(project.root);
  // The latest request: an older answer arriving after it is dropped.
  const latest = useRef(0);
  const load = () => {
    const request = ++latest.current;
    return client.run("models", {}).then(
      (result) => request === latest.current && setLists((result.data as { media: MediaModels[] }).media),
      (cause: unknown) => request === latest.current && setFailed(failure(cause)),
    );
  };
  useEffect(() => void load(), [project.root]);
  // Changed elsewhere too (the CLI, Settings, or a dev-linked `provides` plugin reloading): shown as it is now.
  useEffect(
    () =>
      onNewEvents((event) => {
        if (
          event.type === "providers.changed" ||
          event.type === "plugin.changed" ||
          event.type === "catalog.changed" ||
          event.type === "relay.catalog.changed"
        ) {
          void load();
        }
      }),
    [project.root],
  );
  const choose = async (media: MediaModels["media"], model: string) => {
    try {
      await client.run("project_models", model ? { media, model } : { media, clear: true }, { yes: true });
      setFailed(undefined);
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const labelOf = (list: MediaModels, name: string) => {
    const found = list.models.find((model) => model.name === name);
    return mediaModelName(found ?? { name });
  };
  // A kind shows once some model makes it, or a default / off override was set.
  const shown = lists?.filter((list) => list.models.length || list.project || list.computer?.trim().toLowerCase() === "off");
  const renderSelect = (list: MediaModels) => {
    const value = list.project?.trim().toLowerCase() === "off" ? "off" : (list.project ?? "");
    const computerOff = list.computer?.trim().toLowerCase() === "off";
    const computerLabel = list.computer ? (computerOff ? t("settings.mediaOff") : labelOf(list, list.computer)) : undefined;
    return (
      <Select
        size="sm"
        label={t(`settings.media.${list.media}`)}
        value={value}
        options={[
          {
            value: "",
            label: computerLabel ? t("projectMenu.modelsComputer", { model: computerLabel }) : t("settings.automatic"),
            ...(compact && computerLabel ? { display: computerLabel } : {}),
            ...(list.computer ? { icon: computerOff ? <Ban size="sm" /> : <ProviderMark provider={list.computer.split("/")[0]} model={list.computer} /> } : {}),
          },
          { value: "off", label: t("settings.mediaOff"), icon: <Ban size="sm" /> },
          ...list.models.map((model) => {
            const providerId = model.name.split("/")[0]!;
            return {
              value: model.name,
              label: mediaModelName(model),
              description: providerLabel(providerId),
              icon: <ProviderMark provider={providerId} model={model.name} />,
            };
          }),
          ...(value && value !== "off" && !list.models.some((model) => model.name === value) ? [{ value, label: value }] : []),
        ]}
        onChange={(next) => void choose(list.media, next)}
      />
    );
  };
  return (
    <>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {!lists && !failed ? (
        <div className="project-models-loading">
          <Loading />
        </div>
      ) : null}
      {shown && !shown.length ? <p className="settings-meta">{t("projectMenu.modelsNone")}</p> : null}
      {shown?.length ? (
        compact ? (
          <div className="canvas-models-list" role="group" aria-label={t("settings.models")}>
            {shown.map((list) => (
              <div className="canvas-models-row" key={list.media}>
                <span className="canvas-models-label">{t(`settings.media.${list.media}`)}</span>
                {renderSelect(list)}
              </div>
            ))}
          </div>
        ) : (
          <div className="project-models">
            <Group label={t("projectMenu.models")}>
              {shown.map((list) => (
                <Row key={list.media} compact title={t(`settings.media.${list.media}`)}>
                  {renderSelect(list)}
                </Row>
              ))}
            </Group>
          </div>
        )
      ) : null}
    </>
  );
}

/** Canvas header shortcut for choosing this project's default media models without leaving the board. */
export function CanvasModelsButton({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <IconButton
        ref={anchor}
        size="sm"
        label={t("projectMenu.models")}
        className={open ? "is-active" : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((now) => !now)}
      >
        <SlidersHorizontal size="sm" />
      </IconButton>
      <Popover
        open={open}
        onClose={close}
        anchor={anchor}
        placement="bottom-end"
        label={t("projectMenu.models")}
        className="canvas-models-popover"
      >
        <div className="canvas-models-head">
          <span>{t("settings.models")}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setOpen(false);
              navigate("/settings/providers");
            }}
          >
            {t("settings.nav.providers")}
          </Button>
        </div>
        <ProjectModelsPanel project={project} compact />
      </Popover>
    </>
  );
}

export function RenameProjectDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const currentTitle = editableTitle(project);
  const [name, setName] = useState(currentTitle);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const fieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    fieldRef.current?.select();
  }, []);
  const typed = name.trim();
  const save = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await projectClient(project.root).run("project_title", { title: typed });
      await refreshProjects();
      onClose();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("projectMenu.renameTitle")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" type="submit" form="rename-project" disabled={busy}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        id="rename-project"
        onSubmit={(event) => {
          event.preventDefault();
          // As OhMyGame's: the same name, or none, just closes.
          if (!typed || typed === currentTitle) onClose();
          else void save();
        }}
      >
        {/* As OhMyGame's: the name alone, and why it couldn't be saved. Enter that ends an input method's word picks it. */}
        <div className="ui-field">
          <div className="ui-field-control">
            <Input
              ref={fieldRef}
              aria-label={t("projectMenu.name")}
              aria-describedby={failed ? "rename-project-error" : undefined}
              aria-invalid={failed ? true : undefined}
              placeholder={t("projects.untitled")}
              value={name}
              onChange={(event) => setName(event.target.value)}
              spellCheck={false}
            />
            {failed ? (
              <p id="rename-project-error" className="ui-field-error">
                {failed}
              </p>
            ) : null}
          </div>
        </div>
      </form>
    </Dialog>
  );
}
