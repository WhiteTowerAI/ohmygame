// One project, in OhMyGame's project frame (project-frame.tsx, panel-layout.tsx): the rail of projects, the title
// bar with the project's name and Share, and two areas of tabbed panels: the chat on the left, the game, the
// canvas and whatever else is open beside it. OhMyGame's panels can be dragged between four areas; here the two
// areas are fixed and the chat's width drags. On a phone the panels share one area, the game first.
import { type CSSProperties, lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { ago, fileUrl, isLocal, listProjects, onEvents, pageSettled, type Project as ProjectInfo, projectClient, useGenerating, useNow } from "../engine.ts";
import { t } from "../i18n.ts";
import {
  ChatSquare,
  ChevronDown,
  Film,
  Folder,
  FolderOpen,
  GalleryWide,
  Gamepad2,
  Image,
  Maximize,
  Minimize,
  MoreHorizontal,
  PanelToggle,
  Plug,
  Play,
  Plus,
  CirclePlus,
  ExternalLink,
  Search,
  RefreshCw,
  Running,
  SlidersHorizontal,
  Spinner,
  X,
  type IconComponent,
} from "../icons.ts";
import { follow, PageFrame, ProjectCover, projectPath, publishProjects, useProjects, useSidebarLayout } from "../shell.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import { Button, CategoryMark, ContextMenu, DropdownMenu, Empty, IconButton, MediaTile, SearchInput, Tabs, Tooltip, useToast } from "../ui/index.ts";
import { openCommandMenu } from "../command-menu.tsx";
import { AccountMenu } from "./account.tsx";
import { ChatActions, ChatPane, chatTitle, useChat } from "./chat.tsx";
import { ModelDialog, viewable } from "./model-view.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { isKind, kindPlaceholder, kindStart } from "./home.tsx";
import { TUNING_FILES, TuningPanel } from "./tuning.tsx";

// With its popover and QR code, after the first screen, as the account is (H3), or at once when clicked before.
let shareClicked!: () => void;
const clicked = new Promise<void>((resolve) => (shareClicked = resolve));
const Share = lazy(async () => {
  await Promise.race([pageSettled, clicked]);
  return { default: (await import("./share.tsx")).Share };
});
// React Flow and the canvas load when the canvas is first opened.
const Canvas = lazy(async () => ({ default: (await import("./canvas.tsx")).Canvas }));

interface Playtest {
  at: string;
  screenshots: string[];
  title?: string;
  errors?: string[];
  console?: string[];
  failedRequests?: string[];
  state?: unknown;
  stoppedAt?: string;
  incomplete?: boolean;
  /** The playtest as a WebM, when it was recorded. */
  video?: string;
}

interface Asset {
  path: string;
  kind: "image" | "audio" | "video" | "model";
  size: number;
  inGame: boolean;
}

interface ProjectFile {
  path: string;
  size: number;
}

type BuiltIn = "chat" | "game" | "canvas" | "playtest" | "assets" | "files";
/** A built-in panel, or a plugin's (`plugin:<name>`). */
type PanelId = BuiltIn | `plugin:${string}`;
/** Opened from the + menu, and closed again; the chat, the game and the canvas always stay. */
const EXTRAS: PanelId[] = ["playtest", "assets", "files"];
const isExtra = (id: PanelId) => id.startsWith("plugin:") || EXTRAS.includes(id);
const PANELS: Record<BuiltIn, { icon: IconComponent; label: () => string }> = {
  chat: { icon: ChatSquare, label: () => t("panels.chat") },
  game: { icon: Gamepad2, label: () => t("panels.game") },
  canvas: { icon: GalleryWide, label: () => t("panels.canvas") },
  playtest: { icon: Running, label: () => t("panels.playtest") },
  assets: { icon: Image, label: () => t("panels.assets") },
  files: { icon: Folder, label: () => t("panels.files") },
};
/** A plugin's panel is named after the plugin: pixel-sprites is "Pixel sprites". */
const panelOf = (id: PanelId) =>
  id.startsWith("plugin:") ? { icon: Plug, label: () => id.slice(7).replace(/^./, (letter) => letter.toUpperCase()).replaceAll("-", " ") } : PANELS[id as BuiltIn];
const EXTRAS_KEY = "ohmygame:project-panels";
const RAIL_HIDDEN_KEY = "ohmygame:project-rail-hidden";
const CHAT_WIDTH_KEY = "ohmygame:chat-width";

export function Project({ name, paid }: { name: string; paid: Set<string> }) {
  const projects = useProjects();
  if (!projects) return null;
  const project = projects.find((candidate) => candidate.name === name && !candidate.missing);
  if (!project)
    return (
      <PageFrame active="projects">
        <Empty title={t("project.notFound", { name })} />
      </PageFrame>
    );
  return <Workspace key={project.root} project={project} projects={projects} paid={paid} />;
}

function Workspace({ project, projects, paid }: { project: ProjectInfo; projects: ProjectInfo[]; paid: Set<string> }) {
  const client = useMemo(() => projectClient(project.root), [project.root]);
  const projectMenu = useProjectMenu(project);
  const { narrow } = useSidebarLayout();
  // A phone has no room for the rail: hidden until the title bar's button shows it.
  const [railHidden, setRailHidden] = useState(() => localStorage.getItem(RAIL_HIDDEN_KEY) === "1" || matchMedia("(max-width: 720px)").matches);
  const [preview, setPreview] = useState<string>();
  // The project has no game page yet (an assets project, a game not made yet).
  const [noPage, setNoPage] = useState(false);
  const [playtest, setPlaytest] = useState<Playtest | null>();
  const [playing, setPlaying] = useState(false);
  const [playError, setPlayError] = useState<string>();
  const [assets, setAssets] = useState<Asset[]>();
  const [files, setFiles] = useState<ProjectFile[]>();
  const [failed, setFailed] = useState<string>();
  const fail = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);
  const chat = useChat(client, project.root);
  // Made just now from Home (`?kind=`): the asset kind opens on the canvas, and the chat's box asks for the kind's game.
  const [kind] = useState(() => {
    const asked = new URLSearchParams(location.search).get("kind");
    if (asked) history.replaceState(null, "", location.pathname);
    return isKind(asked) ? asked : undefined;
  });

  const loadPlaytest = useCallback(
    () =>
      client
        .run("playtest_list", { limit: 1 })
        .then((result) => setPlaytest((result.data as { playtests: Playtest[] }).playtests[0] ?? null))
        .catch(fail),
    [client, fail],
  );
  const loadContents = useCallback(() => {
    void client
      .run("project_assets", {})
      .then((result) => setAssets((result.data as { assets: Asset[] }).assets))
      .catch(fail);
    void client
      .run("project_files", {})
      .then((result) => setFiles((result.data as { files: ProjectFile[] }).files))
      .catch(fail);
  }, [client, fail]);
  const jobs = useGenerating(paid, project.root, loadContents);

  // Asking for the preview again also rebuilds a game a plugin builds (Godot), so reloading asks first; what goes
  // wrong shows in the game panel, where the game would be.
  const [previewError, setPreviewError] = useState<string>();
  const [reloads, setReloads] = useState(0);
  const [tunable, setTunable] = useState(false);
  const [tuning, setTuning] = useState(false);
  const loadPreview = useCallback(
    () =>
      client.run("preview", {}).then(
        (result) => {
          const { url, lanUrl, built, page } = result.data as { url: string; lanUrl?: string; built?: true; page?: boolean };
          setTunable(!built);
          setNoPage(page === false);
          // A paired phone can't reach this computer's 127.0.0.1.
          setPreview(isLocal() ? url : (lanUrl ?? url));
          setPreviewError(undefined);
          setReloads((count) => count + 1);
        },
        (cause: unknown) => setPreviewError(cause instanceof Error ? cause.message : String(cause)),
      ),
    [client],
  );
  useEffect(() => {
    void loadPreview();
    void loadPlaytest();
    loadContents();
  }, [loadPreview, loadPlaytest, loadContents]);

  // Which panels are open, and which one each area shows.
  const [extras, setExtras] = useState<PanelId[]>(() => {
    try {
      return (JSON.parse(localStorage.getItem(EXTRAS_KEY) ?? "[]") as PanelId[]).filter(isExtra);
    } catch {
      return [];
    }
  });
  const [center, setCenter] = useState<PanelId>(kind === "assets" ? "canvas" : "game");
  const [phoneActive, setPhoneActive] = useState<PanelId>(kind === "assets" ? "canvas" : "game");
  // One area filling the body, as OhMyGame's Maximize; the other stays mounted out of sight.
  const [maximized, setMaximized] = useState<"left" | "center">();
  const [mounted, setMounted] = useState(new Set<PanelId>(["chat", "game", ...(kind === "assets" ? (["canvas"] as const) : [])]));
  const show = (id: PanelId) => {
    setMounted((set) => (set.has(id) ? set : new Set(set).add(id)));
    if (isExtra(id) && !extras.includes(id)) {
      const next = [...extras, id];
      setExtras(next);
      localStorage.setItem(EXTRAS_KEY, JSON.stringify(next));
    }
    if (narrow) setPhoneActive(id);
    else if (id !== "chat") setCenter(id);
  };
  const close = (id: PanelId) => {
    const next = extras.filter((each) => each !== id);
    setExtras(next);
    localStorage.setItem(EXTRAS_KEY, JSON.stringify(next));
    if (center === id) setCenter("game");
    if (phoneActive === id) setPhoneActive("game");
  };
  // Something generating lands in Assets: open it, without taking the place of what is shown.
  useEffect(() => {
    if (jobs.length && !extras.includes("assets")) {
      const next = [...extras, "assets" as const];
      setExtras(next);
      setMounted((set) => new Set(set).add("assets"));
    }
  }, [jobs.length, extras]);

  const playtestNow = async (record = false) => {
    setPlaying(true);
    setPlayError(undefined);
    show("playtest");
    try {
      // Without knowing the controls: watch it for two seconds.
      await client.run("play", { step: ["shot", "wait 1000", "shot", "wait 1000"], ...(record ? { record } : {}) });
      await loadPlaytest();
    } catch (cause) {
      setPlayError(cause instanceof Error ? cause.message : String(cause));
    }
    setPlaying(false);
  };
  // The game follows its files: reloaded a moment after they change, or, while an agent is at work, once its turn
  // ends.
  useEffect(() => {
    // onEvents first replays what the page has seen; only what comes after counts.
    let live = false;
    let working = false;
    let pending = false;
    const refresh = () => {
      pending = false;
      loadContents();
      void loadPreview();
    };
    const stop = onEvents((event) => {
      const data = event.data as { project?: string; status?: string };
      if (!live || data.project !== project.root) return;
      if (event.type === "chat.status") {
        working = data.status === "working" || data.status === "waiting";
        if (!working && pending) refresh();
      } else if (event.type === "preview.changed") {
        // The tuning file reaches the running game by itself (tuning.tsx); saving it shouldn't restart the game.
        const files = (event.data as { files?: string[] }).files ?? [];
        if (files.length && files.every((file) => TUNING_FILES.includes(file))) return;
        if (working) pending = true;
        else refresh();
      }
    });
    live = true;
    return stop;
  }, [project.root, loadContents, loadPreview]);

  const [shareWanted, setShareWanted] = useState(false);
  // A project file a chat reply links to.
  const [openFile, fileDialog] = useOpenFile(project.root);
  const toggleRail = () =>
    setRailHidden((hidden) => {
      if (!narrow) {
        if (hidden) localStorage.removeItem(RAIL_HIDDEN_KEY);
        else localStorage.setItem(RAIL_HIDDEN_KEY, "1");
      }
      return !hidden;
    });

  // Plugins with a panel, for the + menu.
  const [pluginPanels, setPluginPanels] = useState<PanelId[]>([]);
  useEffect(() => {
    void client
      .run("plugin_list", {})
      .then((result) => setPluginPanels((result.data as { plugins: { name: string; ui?: boolean }[] }).plugins.filter((plugin) => plugin.ui).map((plugin) => `plugin:${plugin.name}` as const)))
      .catch(() => {});
  }, [client]);

  const views: Record<BuiltIn, () => ReactNode> = {
    chat: () => <ChatPane state={chat} placeholder={kind && kindPlaceholder(kind)} start={kind && kindStart(kind)} onOpenFile={openFile} />,
    game: () => (
      <GamePanel title={project.name} preview={noPage ? undefined : preview} empty={noPage} reloads={reloads} error={previewError} onRetry={() => void loadPreview()}>
        {tuning && tunable && (
          <TuningPanel
            client={client}
            root={project.root}
            running={!!preview && !previewError}
            onAskAgent={(text) => {
              void chat.send(text);
              if (narrow) show("chat");
            }}
            onClose={() => setTuning(false)}
          />
        )}
      </GamePanel>
    ),
    canvas: () => (
      <Suspense fallback={<Spinner size="md" />}>
        <Canvas client={client} root={project.root} phone={narrow} />
      </Suspense>
    ),
    playtest: () => <PlaytestPanel root={project.root} playtest={playtest} error={playError} playing={playing} onPlaytest={(record) => void playtestNow(record)} />,
    assets: () => <AssetsPanel root={project.root} cover={project.cover} icon={project.icon} assets={assets} jobs={jobs.map((job) => ({ id: job.id, subject: job.subject ?? job.progress?.message ?? t("assets.generating"), startedAt: job.startedAt }))} />,
    files: () => <FilesPanel root={project.root} files={files} />,
  };
  const toolbars: Partial<Record<PanelId, ReactNode>> = {
    chat: <ChatActions state={chat} />,
    game: (
      <div className="preview-controls">
        <IconButton size="sm" label={t("game.playtest")} onClick={() => void playtestNow()} disabled={playing}>
          {playing ? <Spinner size="md" /> : <Running size="md" />}
        </IconButton>
        <IconButton size="sm" label={t("game.reload")} onClick={() => void loadPreview()}>
          <RefreshCw size="md" />
        </IconButton>
        {/* As OhMyGame's: tuning and the browser in the game's More menu. */}
        <DropdownMenu
          placement="bottom-end"
          items={[
            ...(tunable ? [{ label: t("gameTuning.title"), icon: <SlidersHorizontal size="md" />, checked: tuning, onSelect: () => setTuning((open) => !open) }] : []),
            ...(preview && !noPage ? [{ label: t("game.openInBrowser"), icon: <ExternalLink size="md" />, onSelect: () => void open(preview, "_blank", "noreferrer") }] : []),
          ]}
          trigger={(props) => (
            <IconButton {...props} size="sm" label={t("game.more")} disabled={!tunable && (!preview || noPage)}>
              <MoreHorizontal size="md" />
            </IconButton>
          )}
        />
      </div>
    ),
  };
  const tab = (id: PanelId): Tab => ({
    id,
    // Beside the other panels on a phone, the chat is named by what it is, not by its first message.
    label: id === "chat" && !narrow ? chatTitle(chat) : panelOf(id).label(),
    icon: panelOf(id).icon,
    badge: id === "assets" && jobs.length ? jobs.length : undefined,
    closable: isExtra(id),
  });
  const addMenu = (
    <DropdownMenu
      placement="bottom-end"
      items={[...EXTRAS, ...pluginPanels].map((id) => {
        const Icon = panelOf(id).icon;
        return { label: panelOf(id).label(), icon: <Icon size="md" />, onSelect: () => show(id) };
      })}
      trigger={(props) => (
        <IconButton {...props} size="sm" className="dock-add" label={t("panels.add")}>
          <Plus size="md" />
        </IconButton>
      )}
    />
  );
  const area = (name: "left" | "center", ids: PanelId[], active: PanelId, select: (id: PanelId) => void, extra?: ReactNode) => (
    <DockArea
      name={name}
      tabs={ids.map(tab)}
      active={active}
      onSelect={(id) => (setMounted((set) => (set.has(id) ? set : new Set(set).add(id))), select(id))}
      onClose={close}
      add={name === "center" ? addMenu : undefined}
      toolbar={toolbars[active]}
      extra={maximized ? undefined : extra}
      maximize={narrow ? undefined : { on: maximized === name, toggle: () => setMaximized((now) => (now ? undefined : name)) }}
      hidden={!narrow && !!maximized && maximized !== name}
    >
      {ids.map((id) => (
        <div key={id} role="tabpanel" aria-label={panelOf(id).label()} className="dock-panel" hidden={id !== active}>
          {/* Hidden, not unmounted: the game keeps running, the chat keeps following, the canvas keeps its place. */}
          <div className="dock-mount">
            <div className="dock-view">{mounted.has(id) || id === active ? (id.startsWith("plugin:") ? <PluginPanel client={client} plugin={id.slice(7)} /> : views[id as BuiltIn]()) : null}</div>
          </div>
        </div>
      ))}
    </DockArea>
  );

  return (
    <div className={`project-frame is-sidebar-collapsed${railHidden ? " is-rail-hidden" : ""}`}>
      <Rail current={project} projects={projects} />
      <header className="project-top">
        <div className="project-top-start">
          <div className="project-title-start">
            <div className="project-title-toggle">
              <IconButton size="sm" label={railHidden ? t("sidebar.showRail") : t("sidebar.hideRail")} aria-expanded={!railHidden} onClick={toggleRail}>
                <PanelToggle size="md" />
              </IconButton>
            </div>
            <div className="project-title-name">
              <DropdownMenu
                items={projectMenu.menu}
                trigger={(props) => (
                  <button {...props} type="button" className="project-name" title={project.root}>
                    <span>{project.name}</span>
                    <ChevronDown size="sm" aria-hidden="true" />
                  </button>
                )}
              />
            </div>
          </div>
        </div>
        <div className="project-top-end">
          <div className="project-title-end">
            {failed && (
              <span className="project-status is-error" title={failed}>
                {failed}
              </span>
            )}
            {preview && !noPage && (
              <span className="project-top-play">
                <a className="ui-icon-button ui-icon-button-sm" href={preview} target="_blank" rel="noreferrer" aria-label={t("game.openInBrowser")} title={t("game.openInBrowser")}>
                  <Play size="md" />
                </a>
              </span>
            )}
            <Suspense
              fallback={
                <Button variant="primary" size="sm" onClick={() => (setShareWanted(true), shareClicked())}>
                  {t("share.button")}
                </Button>
              }
            >
              <Share client={client} root={project.root} openAtFirst={shareWanted} />
            </Suspense>
          </div>
        </div>
      </header>
      {projectMenu.dialogs}
      {fileDialog}
      <div className="project-body">
        {narrow ? (
          <div className="dock" style={{ gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)" }}>
            {area("center", ["game", "chat", "canvas", ...extras], phoneActive, setPhoneActive)}
          </div>
        ) : (
          <ChatColumns maximized={maximized}>
            {(resizer) => (
              <>
                {area("left", ["chat"], "chat", () => {}, resizer)}
                {area("center", ["game", "canvas", ...extras], center, setCenter)}
              </>
            )}
          </ChatColumns>
        )}
      </div>
    </div>
  );
}

/** The two areas side by side; the chat's edge drags its width, which is kept. */
function ChatColumns({ maximized, children }: { maximized?: "left" | "center"; children: (resizer: ReactNode) => ReactNode }) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(CHAT_WIDTH_KEY)) || 380);
  const dock = useRef<HTMLDivElement>(null);
  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    const left = dock.current!.getBoundingClientRect().left;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    let latest = width;
    const move = (moved: PointerEvent) => setWidth((latest = Math.round(Math.min(640, Math.max(280, moved.clientX - left)))));
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      localStorage.setItem(CHAT_WIDTH_KEY, String(latest));
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  };
  const resizer = (
    <div
      className="dock-resizer dock-resizer-left"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t("panels.resizeChat")}
      aria-valuenow={width}
      onPointerDown={drag}
      onDoubleClick={() => (setWidth(380), localStorage.removeItem(CHAT_WIDTH_KEY))}
    />
  );
  return (
    <div
      ref={dock}
      className="dock"
      style={
        (maximized
          ? { gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)", gridTemplateAreas: `"${maximized}"` }
          : { gridTemplateColumns: `minmax(160px, ${width}px) minmax(320px, 1fr)`, gridTemplateRows: "minmax(0, 1fr)", gridTemplateAreas: '"left center"' }) as CSSProperties
      }
    >
      {children(resizer)}
    </div>
  );
}

interface Tab {
  id: PanelId;
  label: string;
  icon: IconComponent;
  badge?: number;
  closable: boolean;
}

function DockArea({
  name,
  tabs,
  active,
  onSelect,
  onClose,
  add,
  toolbar,
  extra,
  maximize,
  hidden = false,
  children,
}: {
  name: "left" | "center";
  tabs: Tab[];
  active: PanelId;
  onSelect: (id: PanelId) => void;
  onClose: (id: PanelId) => void;
  add?: ReactNode;
  toolbar?: ReactNode;
  extra?: ReactNode;
  maximize?: { on: boolean; toggle: () => void };
  hidden?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`dock-area dock-area-${name}`} style={{ gridArea: name === "left" ? "left" : undefined, display: hidden ? "none" : undefined }}>
      <div className={`dock-tabs${tabs.length === 1 ? " is-single" : ""}`}>
        <div className="dock-tab-list" role="tablist">
          {tabs.map(({ id, label, icon: Icon, badge, closable }) => (
            <div key={id} className={`dock-tab${id === active ? " is-active" : ""}`}>
              <button type="button" role="tab" aria-selected={id === active} tabIndex={id === active ? 0 : -1} className="dock-tab-button" onClick={() => onSelect(id)} onDoubleClick={maximize?.toggle}>
                <span className="dock-tab-icon" aria-hidden="true">
                  <Icon size="md" />
                </span>
                <span className="dock-tab-label">{label}</span>
                {badge ? <span className="dock-tab-badge">{badge}</span> : null}
              </button>
              {closable && (
                <button type="button" className="dock-tab-close" aria-label={t("panels.close", { name: label })} onClick={() => onClose(id)}>
                  <X size="sm" />
                </button>
              )}
            </div>
          ))}
        </div>
        {add}
        {/* There even when empty: it takes the room, so Maximize stays at the end, as OhMyGame's. */}
        <div className="dock-toolbar">{toolbar ? <div className="dock-view-toolbar">{toolbar}</div> : null}</div>
        {maximize ? (
          <IconButton size="sm" className="dock-maximize" label={t(maximize.on ? "panels.restore" : "panels.maximize")} onClick={maximize.toggle}>
            {maximize.on ? <Minimize size="md" /> : <Maximize size="md" />}
          </IconButton>
        ) : null}
      </div>
      <div className="dock-body">{children}</div>
      {extra}
    </section>
  );
}

/** The collapsed sidebar, as OhMyGame's project rail: home, every project, a new one, the account. */
function Rail({ current, projects }: { current: ProjectInfo; projects: ProjectInfo[] }) {
  return (
    <nav className="sidebar project-rail" aria-label={t("sidebar.projectNavigation")}>
      <div className="sidebar-head">
        <a href="/" className="sidebar-brand" aria-label={t("sidebar.brandHome")} onClick={(event) => follow(event, "/")}>
          <BrandLogo size={32} />
        </a>
      </div>
      <div className="sidebar-group sidebar-recent">
        <div className="sidebar-project-list">
          {projects
            .filter((project) => !project.missing)
            .map((project) => {
              const here = project.root === current.root;
              return (
                <a
                  key={project.root}
                  href={projectPath(project)}
                  className={`sidebar-app${here ? " is-active" : ""}`}
                  aria-label={project.name}
                  aria-current={here ? "page" : undefined}
                  title={project.name}
                  onClick={(event) => follow(event, projectPath(project))}
                >
                  <ProjectCover project={project} className="sidebar-app-cover" iconSize={18} mark />
                </a>
              );
            })}
        </div>
        <Tooltip content={t("sidebar.newProject")} placement="right-start">
          <a href="/" className="sidebar-app sidebar-app-new" aria-label={t("sidebar.newProject")} onClick={(event) => follow(event, "/")}>
            <CirclePlus size="md" />
          </a>
        </Tooltip>
      </div>
      <span className="sidebar-spacer" />
      <div className="sidebar-group">
        <button type="button" className="sidebar-item" aria-label={t("sidebar.search")} title={t("sidebar.search")} onClick={openCommandMenu}>
          <span className="sidebar-item-icon" aria-hidden="true">
            <Search size="md" />
          </span>
          <span className="sidebar-item-label">{t("sidebar.search")}</span>
        </button>
        <div className="sidebar-account-row">
          <AccountMenu avatarSize={28} />
        </div>
      </div>
    </nav>
  );
}

/** OhMyGame's game panel: the preview filling the panel. */
function GamePanel({ title, preview, empty, reloads, error, onRetry, children }: { title: string; preview?: string; empty: boolean; reloads: number; error?: string; onRetry: () => void; children?: ReactNode }) {
  // As OhMyGame's empty preview: where the game will be, and how to get one.
  if (empty && !error)
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          <Empty fill title={t("game.emptyTitle")} description={t("game.emptyDescription")} />
        </div>
      </section>
    );
  if (error)
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          <Empty fill title={t("game.notRunning")} description={error} tone="error" action={<Button onClick={onRetry}>{t("game.tryAgain")}</Button>} />
          {children}
        </div>
      </section>
    );
  return (
    <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
      <div className="coding-workspace-preview-panel">
        <div className="viewer-stage viewer-stage-fit">
          <div className="preview-frame-wrap">
            {preview && <iframe key={reloads} className="preview-frame" src={preview} title={title} allow="autoplay; fullscreen; gamepad" />}
          </div>
        </div>
        {children}
      </div>
    </section>
  );
}

function PlaytestPanel({ root, playtest, error, playing, onPlaytest }: { root: string; playtest: Playtest | null | undefined; error?: string; playing: boolean; onPlaytest: (record?: boolean) => void }) {
  if (playtest === undefined) return null;
  const button = (
    <Button variant="secondary" size="sm" disabled={playing} icon={playing ? <Spinner size="sm" /> : <Running size="sm" />} onClick={() => onPlaytest()}>
      {t("game.playtest")}
    </Button>
  );
  // The same playtest, kept as a video too.
  const record = (
    <Button variant="ghost" size="sm" disabled={playing} icon={<Film size="sm" />} onClick={() => onPlaytest(true)}>
      {t("playtest.record")}
    </Button>
  );
  if (!playtest)
    return <Empty fill title={playing ? t("playtest.playing") : t("playtest.none")} description={error ?? t("playtest.noneHint")} tone={error ? "error" : undefined} action={playing ? undefined : button} />;
  const problems = [...(playtest.errors ?? []), ...(playtest.failedRequests ?? []), ...(playtest.console ?? []).filter((line) => line.startsWith("error"))];
  const status = playtest.incomplete
    ? { text: t("playtest.incomplete"), tone: "" }
    : playtest.stoppedAt
      ? { text: t("playtest.stopped"), tone: "is-danger" }
      : problems.length
        ? { text: t(problems.length === 1 ? "playtest.oneError" : "playtest.errors", { count: problems.length }), tone: "is-danger" }
        : { text: t("playtest.clean"), tone: "is-success" };
  return (
    <div className="playtest scroll-on-hover">
      <div className="playtest-head">
        <strong>{t("playtest.last")}</strong>
        <span className={`playtest-status ${status.tone}`}>{status.text}</span>
        <span className="playtest-time">{playing ? t("playtest.playing") : ago(playtest.at)}</span>
        {record}
        {button}
      </div>
      {error && <p className="playtest-problems is-danger">{error}</p>}
      {playtest.video && (
        // A playtest has no sound, so nothing to caption.
        <video key={playtest.video} className="playtest-video" src={fileUrl(root, playtest.video)} controls muted playsInline aria-label={t("playtest.recording")} />
      )}
      <div className="playtest-shots">
        {playtest.screenshots.slice(-4).map((shot) => (
          <a key={shot} href={fileUrl(root, shot)} target="_blank" rel="noreferrer">
            <img src={fileUrl(root, shot)} alt="" />
          </a>
        ))}
      </div>
      {(playtest.stoppedAt || problems.length > 0) && (
        <ul className="playtest-problems is-danger">
          {playtest.stoppedAt && <li>{t("playtest.stoppedAt", { step: playtest.stoppedAt })}</li>}
          {problems.slice(0, 5).map((problem, index) => (
            <li key={index} title={problem}>
              {problem}
            </li>
          ))}
        </ul>
      )}
      {playtest.state !== undefined && <p className="playtest-problems">{describeState(playtest.state)}</p>}
    </div>
  );
}

/** score: 300 · lives: 3 · player: {"x":12} */
function describeState(state: unknown): string {
  if (!state || typeof state !== "object" || Array.isArray(state)) return JSON.stringify(state);
  return Object.entries(state)
    .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join(" · ");
}

function Job({ subject, startedAt }: { subject: string; startedAt: string }) {
  const seconds = Math.max(0, Math.floor((useNow(true) - Date.parse(startedAt)) / 1000));
  return (
    <div className="asset-job">
      <Spinner size="sm" />
      <span className="asset-job-subject" title={subject}>
        {subject}
      </span>
      <span className="asset-job-time">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
    </div>
  );
}

/** Opens a file: a model in the viewer, the rest in a tab of their own. */
function useOpenFile(root: string): [(path: string) => void, ReactNode] {
  const [model, setModel] = useState<string>();
  const openFile = (path: string) => (viewable(path) ? setModel(path) : open(fileUrl(root, path), "_blank"));
  const dialog = model ? <ModelDialog url={fileUrl(root, model)} name={model.slice(model.lastIndexOf("/") + 1)} onClose={() => setModel(undefined)} /> : null;
  return [openFile, dialog];
}

/** `cover` is the card's picture: a chosen one is an asset here, marked and with a menu to go back to the playtest's. */
const KINDS = ["image", "audio", "video", "model"] as const satisfies readonly Asset["kind"][];
const IS_MAC = /Mac/.test(navigator.platform);

function AssetsPanel({ root, cover, icon, assets, jobs }: { root: string; cover: string | undefined; icon: string | undefined; assets: Asset[] | undefined; jobs: { id: string; subject: string; startedAt: string }[] }) {
  const [openFile, dialog] = useOpenFile(root);
  const toast = useToast();
  const [kind, setKind] = useState<"all" | Asset["kind"]>("all");
  const [query, setQuery] = useState("");
  const local = isLocal();
  const reveal = async (file: string) => {
    try {
      await projectClient(root).run("project_reveal", { file });
    } catch (cause) {
      toast({ title: t("assets.revealFailed"), description: (cause as { body?: { message?: string } }).body?.message ?? String(cause), tone: "danger" });
    }
  };
  const setPicture = async (entry: "project_cover" | "project_icon", input: { image?: string; auto?: boolean; clear?: boolean }) => {
    try {
      await projectClient(root).run(entry, input);
      publishProjects(await listProjects());
    } catch (cause) {
      toast({ title: t("assets.coverFailed"), description: (cause as { body?: { message?: string } }).body?.message ?? String(cause), tone: "danger" });
    }
  };
  if (!assets) return null;
  if (!assets.length && !jobs.length) return <Empty fill title={t("assets.none")} description={t("assets.noneHint")} />;
  // Kinds the project has, in the old app's order; with one kind there's nothing to pick.
  const kinds = KINDS.filter((each) => assets.some((asset) => asset.kind === each));
  const shownKind = kinds.includes(kind as Asset["kind"]) ? kind : "all";
  const words = query.trim().toLowerCase();
  const shown = assets.filter((asset) => (shownKind === "all" || asset.kind === shownKind) && (!words || asset.path.toLowerCase().includes(words)));
  const group = (title: string, inGame: boolean) => {
    const items = shown.filter((asset) => asset.inGame === inGame);
    if (!items.length) return null;
    return (
      <section className="asset-group">
        <h3>{title}</h3>
        <div className="asset-grid">
          {items.map((asset) => {
            const isCover = cover === `${root}/${asset.path}`;
            const isIcon = icon === `${root}/${asset.path}`;
            const canCover = asset.kind === "image" && /\.(png|jpe?g|webp|gif)$/i.test(asset.path);
            const items = [
              ...(canCover
                ? [
                    isCover ? { label: t("assets.autoCover"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_cover", { auto: true }) } : { label: t("assets.setCover"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_cover", { image: asset.path }) },
                    isIcon ? { label: t("assets.clearIcon"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_icon", { clear: true }) } : { label: t("assets.setIcon"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_icon", { image: asset.path }) },
                  ]
                : []),
              // Finder opens on the computer running the engine: of no use from a phone.
              ...(local ? [{ label: IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void reveal(asset.path) }] : []),
            ];
            return (
              <ContextMenu key={asset.path} disabled={!items.length} items={items}>
                <MediaTile
                  src={asset.kind === "image" ? fileUrl(root, asset.path) : undefined}
                  category={asset.kind}
                  name={inGame ? asset.path : asset.path.slice(asset.path.lastIndexOf("/") + 1)}
                  meta={size(asset.size)}
                  ratio="1 / 1"
                  badge={[isCover && t("assets.cover"), isIcon && t("assets.icon")].filter(Boolean).join(" · ") || undefined}
                  onClick={() => openFile(asset.path)}
                />
              </ContextMenu>
            );
          })}
        </div>
      </section>
    );
  };
  return (
    <div className="assets scroll-on-hover">
      {assets.length > 0 && (
        <div className="assets-toolbar">
          {kinds.length > 1 && (
            <Tabs
              variant="pills"
              label={t("assets.kinds")}
              value={shownKind}
              onChange={setKind}
              tabs={[
                { value: "all" as const, label: t("assets.kind.all"), count: assets.length },
                ...kinds.map((each) => ({ value: each, label: t(`assets.kind.${each}`), icon: <CategoryMark category={each} />, count: assets.filter((asset) => asset.kind === each).length })),
              ]}
            />
          )}
          <div className="assets-search">
            <SearchInput value={query} onChange={setQuery} label={t("assets.search")} placeholder={t("assets.search")} />
          </div>
        </div>
      )}
      {jobs.map((job) => (
        <Job key={job.id} subject={job.subject} startedAt={job.startedAt} />
      ))}
      {group(t("assets.inGame"), true)}
      {group(t("assets.generated"), false)}
      {assets.length > 0 && !shown.length && <Empty title={t("assets.noMatch")} />}
      {dialog}
    </div>
  );
}

interface FolderNode {
  folders: Map<string, FolderNode>;
  files: ProjectFile[];
}

function FilesPanel({ root, files }: { root: string; files: ProjectFile[] | undefined }) {
  const [openFile, dialog] = useOpenFile(root);
  const tree = useMemo(() => {
    const top: FolderNode = { folders: new Map(), files: [] };
    for (const file of files ?? []) {
      let folder = top;
      for (const part of file.path.split("/").slice(0, -1)) {
        if (!folder.folders.has(part)) folder.folders.set(part, { folders: new Map(), files: [] });
        folder = folder.folders.get(part)!;
      }
      folder.files.push(file);
    }
    return top;
  }, [files]);
  if (!files) return null;
  if (!files.length) return <Empty fill title={t("files.none")} />;
  return (
    <ul className="files scroll-on-hover">
      <FolderRows root={root} folder={tree} depth={0} openFile={openFile} />
      {dialog}
    </ul>
  );
}

function FolderRows({ root, folder, depth, openFile }: { root: string; folder: FolderNode; depth: number; openFile: (path: string) => void }) {
  const indent = { paddingLeft: depth * 14 + 8 };
  return (
    <>
      {[...folder.folders].map(([name, inner]) => (
        <li key={name}>
          <div className="files-row is-folder" style={indent}>
            {name}/
          </div>
          <ul>
            <FolderRows root={root} folder={inner} depth={depth + 1} openFile={openFile} />
          </ul>
        </li>
      ))}
      {folder.files.map((file) => (
        <li key={file.path}>
          <a
            href={fileUrl(root, file.path)}
            target="_blank"
            rel="noreferrer"
            className="files-row"
            style={indent}
            onClick={(event) => {
              if (!viewable(file.path)) return;
              event.preventDefault();
              openFile(file.path);
            }}
          >
            <span>{file.path.slice(file.path.lastIndexOf("/") + 1)}</span>
            <small>{size(file.size)}</small>
          </a>
        </li>
      ))}
    </>
  );
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
