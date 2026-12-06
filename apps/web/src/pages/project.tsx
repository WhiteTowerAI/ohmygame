// One project, in OhMyGame's project frame (project-frame.tsx): the rail of projects, the title bar with the
// project's name and Share, and the panels in four areas that tabs drag between (panels.tsx): the chat on the left,
// the game, the canvas and whatever else is open in the middle until moved. On a phone the panels share one area,
// the game first.
import { forgetProject, rememberProject } from "../preferences.ts";
import { type CSSProperties, lazy, type ReactNode, type RefObject, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { navigate } from "../app.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { GameRecordStatus, useGameRecording } from "../game-recording.tsx";
import { HighlightedCode } from "../highlighted-code.tsx";
import { ago, engine, fileUrl, isLocal, listProjects, onEvents, pageSettled, type Project as ProjectInfo, projectClient, useGenerating, useNow } from "../engine.ts";
import { t } from "../i18n.ts";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleCheck,
  FileCode2,
  FileDocument,
  FilePlain,
  FileStyle,
  Globe2,
  Music2,
  Film,
  Folder,
  FolderOpen,
  Image,
  MoreHorizontal,
  MousePointer2,
  PanelToggle,
  Play,
  CirclePlus,
  ExternalLink,
  Search,
  RefreshCw,
  Running,
  Share2,
  SlidersHorizontal,
  Spinner,
  type IconComponent,
} from "../icons.ts";
import { follow, PageFrame, ProjectCover, projectPath, publishProjects, useProjects, useSidebarLayout } from "../shell.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import { type FileTarget, useFileActions } from "./code-actions.tsx";
import { ChangeCounts, DiffHunks, type FileDiff } from "../diff-view.tsx";
import { Button, CategoryMark, ContextMenu, DropdownMenu, Empty, IconButton, MediaTile, MenuAtPoint, SearchInput, Tabs, Tooltip, useToast } from "../ui/index.ts";
import { openCommandMenu } from "../command-menu.tsx";
import { AccountMenu } from "./account.tsx";
import { ChatActions, ChatInput, ChatPane, chatTitle, MAX_PICKS, type PickedElement, useChat } from "./chat.tsx";
import { FloatingChat } from "./floating-chat.tsx";
import type { CanvasFocus } from "./canvas.tsx";
import { type DesignReference, useDesign } from "./design.tsx";
import { ModelDialog, ModelView, viewable } from "./model-view.tsx";
import { Markdown } from "../markdown.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { addPanel, type AreaId, BUILT_INS, builtInPanel, defaultLayout, Dock, hasOwnLayout, isPluginPanel, type Layout, loadLayout, pageOfPanel, type PanelDef, type PanelId, pluginPanel, saveLayout, showPanel, visiblePanels } from "./panels.tsx";
import { usePluginPages } from "../plugin-pages.tsx";
import { isKind, kindPlaceholder, kindStart } from "./home.tsx";
import { PluginBuilder } from "./plugin-builder.tsx";
import { TUNING_FILES, TuningPanel } from "./tuning.tsx";
import { SourceBrowser, SourceTabs, useAssetSources } from "./asset-sources.tsx";
import { saveTrimmed, VideoDialog, videoFile, VideoTrimmer } from "../video-trimmer.tsx";

// With its dialog and QR code, after the first screen, as the account is (H3), or at once when clicked before.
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

const RAIL_HIDDEN_KEY = "ohmygame:project-rail-hidden";

export function Project({ name, paid }: { name: string; paid: Set<string> }) {
  const projects = useProjects();
  if (!projects) return null;
  const project = projects.find((candidate) => candidate.name === name && !candidate.missing);
  const gone = !project && projects.find((candidate) => candidate.name === name && candidate.missing);
  if (gone) return <FolderGone project={gone} />;
  if (!project) {
    // Not opened at the start again: it's gone, or moved.
    forgetProject(name);
    return (
      <PageFrame active="projects">
        <Empty title={t("project.notFound", { name })} />
      </PageFrame>
    );
  }
  return <Workspace key={project.root} project={project} projects={projects} paid={paid} />;
}

/** The project's folder was moved or deleted: one place says so, with the ways on. */
function FolderGone({ project }: { project: ProjectInfo }) {
  const toast = useToast();
  const remove = async () => {
    try {
      await engine.run("project_forget", { folder: project.root }, { yes: true });
      forgetProject(project.name);
      publishProjects(await listProjects());
      navigate("/projects");
    } catch (cause) {
      toast({ title: t("projectMenu.forgetFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
    }
  };
  return (
    <PageFrame active="projects">
      <Empty
        fill
        title={t("project.folderGone")}
        description={<span className="project-gone-path">{project.root}</span>}
        action={
          <>
            <Button variant="secondary" onClick={() => navigate("/projects")}>
              {t("project.backToProjects")}
            </Button>
            <Button onClick={() => void remove()}>{t("project.removeFromList")}</Button>
          </>
        }
      />
    </PageFrame>
  );
}

/** The folder of the open project can go while it is open: the list is read again when the page comes back, or a call fails. */
const recheckProjects = () => void listProjects().then(publishProjects, () => {});

function Workspace({ project, projects, paid }: { project: ProjectInfo; projects: ProjectInfo[]; paid: Set<string> }) {
  const client = useMemo(() => projectClient(project.root), [project.root]);
  useEffect(() => rememberProject(project.name), [project.name]);
  const projectMenu = useProjectMenu(project);
  const { narrow } = useSidebarLayout();
  // A phone has no room for the rail: hidden until the title bar's button shows it.
  const [railHidden, setRailHidden] = useState(() => localStorage.getItem(RAIL_HIDDEN_KEY) === "1" || matchMedia("(max-width: 720px)").matches);
  const [preview, setPreview] = useState<string>();
  // The project has no game page yet (an assets project, a game not made yet), or never will in Next (TapTap Maker).
  const [noPage, setNoPage] = useState<false | "empty" | "taptap-maker">(false);
  const [playtest, setPlaytest] = useState<Playtest | null>();
  const [playing, setPlaying] = useState(false);
  const [playError, setPlayError] = useState<string>();
  const [assets, setAssets] = useState<Asset[]>();
  const [files, setFiles] = useState<ProjectFile[]>();
  const [folders, setFolders] = useState<string[]>([]);
  const [git, setGit] = useState<GitState>();
  const [codeFile, setCodeFile] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const fail = useCallback((cause: unknown) => {
    setFailed(cause instanceof Error ? cause.message : String(cause));
    recheckProjects();
  }, []);
  useEffect(() => {
    window.addEventListener("focus", recheckProjects);
    return () => window.removeEventListener("focus", recheckProjects);
  }, []);
  // Made just now from Home (`?kind=`): the asset kind opens on the canvas, and the chat's box asks for the kind's game.
  // "Try it" on the plugins page (`?try=`): a new chat, its words in the box, not sent.
  const [{ kind, tried }] = useState(() => {
    const query = new URLSearchParams(location.search);
    const asked = query.get("kind");
    const words = query.get("try")?.trim().slice(0, 2000) || undefined;
    if (asked || words) history.replaceState(null, "", location.pathname);
    return { kind: isKind(asked) ? asked : undefined, tried: words };
  });
  const chat = useChat(client, project.root, { fresh: Boolean(tried) });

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
      .then((result) => {
        const data = result.data as { files: ProjectFile[]; folders?: string[] };
        setFiles(data.files);
        setFolders(data.folders ?? []);
      })
      .catch(fail);
    void client.run("file_changes", {}).then(
      (result) => setGit(result.data as GitState),
      (cause: unknown) => setGit({ failed: (cause as { body?: { message?: string } }).body?.message ?? String(cause) }),
    );
  }, [client, fail]);
  const jobs = useGenerating(paid, project.root, loadContents);
  const fileActions = useFileActions(project.root, { selected: codeFile, onSelect: setCodeFile, onChanged: loadContents });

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
          const { url, lanUrl, built, page, kind } = result.data as { url: string; lanUrl?: string; built?: true; page?: boolean; kind?: "taptap-maker" };
          setTunable(!built);
          setNoPage(page === false && (kind ?? "empty"));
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

  // Where the panels are (panels.tsx), kept for each project; on a phone, which one shows.
  const front: PanelId = kind === "plugin" ? "plugin" : kind === "assets" ? "canvas" : "game";
  const [layout, setLayout] = useState<Layout>(() => loadLayout(project.root, defaultLayout(front)));
  const changeLayout = (next: Layout) => {
    setLayout(next);
    saveLayout(project.root, next);
  };
  const [phoneActive, setPhoneActive] = useState<PanelId>(front);
  // A plugin project (its ohmygame.json names the plugin's folder) opens on its Plugin panel the first time.
  const [pluginProject, setPluginProject] = useState(kind === "plugin");
  // What the chat asks for: the kind it was made as, and a plugin project's whenever it opens.
  const chatKind = kind ?? (pluginProject ? "plugin" : undefined);
  useEffect(() => {
    void client
      .run("project_plugin", {})
      .then((result) => {
        if (!(result.data as { plugin: unknown }).plugin) return;
        setPluginProject(true);
        if (hasOwnLayout(project.root)) return;
        changeLayout(defaultLayout("plugin"));
        setPhoneActive("plugin");
      })
      .catch(() => {});
    // Once a project; the layout is the person's after that.
  }, [client, project.root]);
  // One area filling the body for a while, as OhMyGame's Maximize; the others stay mounted out of sight.
  const [maximized, setMaximized] = useState<AreaId>();
  // Where panels open when they aren't in the layout, as the registry has it (plugin pages say so themselves).
  const homes = useRef(new Map<PanelId, AreaId>());
  const show = (id: PanelId) => {
    setLayout((current) => {
      const next = showPanel(current, id, homes.current.get(id));
      saveLayout(project.root, next);
      return next;
    });
    // The area it is in may be hidden behind a maximized one.
    setMaximized(undefined);
    if (narrow) setPhoneActive(id);
  };
  // Something generating lands in Assets: open it, without taking the place of what is shown.
  useEffect(() => {
    if (jobs.length)
      setLayout((current) => {
        const next = addPanel(current, "assets");
        if (next !== current) saveLayout(project.root, next);
        return next;
      });
  }, [jobs.length, project.root]);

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

  // The canvas board open and what is selected on it, which the chat sends with a message while the canvas is in
  // sight (as OhMyGame's). On a phone the chat takes the place of what was shown: the canvas just left still counts.
  const [canvasFocus, setCanvasFocus] = useState<CanvasFocus>();
  const phoneBeside = useRef<PanelId>(phoneActive);
  if (phoneActive !== "chat") phoneBeside.current = phoneActive;
  const canvasShown = narrow ? phoneBeside.current === "canvas" : visiblePanels(layout, maximized).includes("canvas");

  // Plugins' project pages, for the + menu: each opens in the area its manifest names.
  const pluginPages = usePluginPages("project");
  const makerPage = pluginPages?.find((page) => page.plugin === "taptap-maker");

  // Picking an element in the game, as OhMyGame's: the preview's bridge (preview/tuning.ts) says it is there, takes
  // the next click as a pick while asked to, and posts it back. Only a pick asked of the game shown here is taken;
  // picks go with the next message.
  const gameFrame = useRef<HTMLIFrameElement>(null);
  const recording = useGameRecording(gameFrame, project.root, () => show("assets"));
  const [pickable, setPickable] = useState(false);
  const [picking, setPicking] = useState(false);
  const [picks, setPicks] = useState<PickedElement[]>([]);
  const pickingNow = useRef(picking);
  pickingNow.current = picking;
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      const frame = gameFrame.current?.contentWindow;
      const data = event.data as { ohmygame?: string; pick?: unknown } | null;
      if (!frame || event.source !== frame || !data || typeof data !== "object") return;
      if (data.ohmygame === "bridge") setPickable(true);
      if (data.ohmygame !== "picked" || !pickingNow.current) return;
      setPicking(false);
      const pick = pickedElement(data.pick);
      if (!pick) return;
      setPicks((list) => (list.some((each) => each.page === pick.page && each.selector === pick.selector) ? list : [...list, pick].slice(-MAX_PICKS)));
      if (narrow) show("chat");
    };
    window.addEventListener("message", heard);
    return () => window.removeEventListener("message", heard);
  });
  useEffect(() => {
    gameFrame.current?.contentWindow?.postMessage({ ohmygame: "pick", active: picking }, "*");
    if (!picking) return;
    const escape = (event: globalThis.KeyboardEvent) => event.key === "Escape" && setPicking(false);
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [picking]);
  // A page loading anew says again whether it can pick.
  useEffect(() => {
    setPickable(false);
    setPicking(false);
  }, [preview, reloads]);

  // The Design panel, as OhMyGame's: a document the next message carries whole, text picked in it quoted into the box,
  // and "Save style as Skill" asked from the canvas, which the box puts on the next message.
  const toast = useToast();
  const [designReference, setDesignReference] = useState<DesignReference>();
  const [quote, setQuote] = useState<{ text: string; at: number }>();
  const [styleAsked, setStyleAsked] = useState(0);
  const design = useDesign({
    client,
    root: project.root,
    referenced: designReference?.id,
    onReference: (document) => {
      setDesignReference(document);
      if (document && narrow) show("chat");
    },
    onQuote: (text) => {
      setQuote({ text, at: Date.now() });
      if (narrow) show("chat");
    },
    onAskAgent: (text) => {
      void chat.send(text);
      if (narrow) show("chat");
    },
    // A reload failing because the folder went is said once, by the page that replaces this one: no toast over it.
    onFailed: (message) =>
      void listProjects().then(
        (list) => {
          publishProjects(list);
          if (!list.find((each) => each.root === project.root)?.missing) toast({ title: t("designDoc.actionFailed"), description: message, tone: "danger" });
        },
        () => toast({ title: t("designDoc.actionFailed"), description: message, tone: "danger" }),
      ),
  });

  // The question waiting for an answer and the composer: in the chat panel, or in the floating bar over the area in
  // front while the chat panel is out of sight (not on a phone, where the chat is a tab like the rest).
  const [chatInput] = useState(() => Object.assign(document.createElement("div"), { className: "chat-input" }));
  const floating = !narrow && chat.chats !== undefined && (chat.ready.length > 0 || chat.chats.length > 0) && !visiblePanels(layout, maximized).includes("chat");

  const views: Record<(typeof BUILT_INS)[number], () => ReactNode> = {
    plugin: () => <PluginBuilder client={client} />,
    chat: () => <ChatPane state={chat} input={chatInput} floating={floating} start={chatKind && kindStart(chatKind)} onOpenFile={openFile} />,
    game: () => (
      <GamePanel title={project.name} preview={noPage ? undefined : preview} empty={noPage} reloads={reloads} error={previewError} onRetry={() => void loadPreview()} frame={gameFrame} picking={picking} {...(makerPage ? { onMaker: () => show(`plugin:${makerPage.plugin}:${makerPage.id}`) } : {})}>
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
        <Canvas
          client={client}
          root={project.root}
          phone={narrow}
          onFocus={setCanvasFocus}
          onSaveStyle={() => {
            setStyleAsked((count) => count + 1);
            if (narrow) show("chat");
          }}
        />
      </Suspense>
    ),
    design: () => design.content,
    playtest: () => <PlaytestPanel root={project.root} playtest={playtest} error={playError} playing={playing} onPlaytest={(record) => void playtestNow(record)} />,
    assets: () => <AssetsPanel root={project.root} cover={project.cover} icon={project.icon} assets={assets} jobs={jobs.map((job) => ({ id: job.id, subject: job.subject ?? job.progress?.message ?? t("assets.generating"), startedAt: job.startedAt }))} />,
    files: () => <CodePanel root={project.root} files={files} folders={folders} git={git} actions={fileActions} selected={codeFile} onSelect={setCodeFile} onRefresh={loadContents} narrow={narrow} />,
  };
  const toolbars: Partial<Record<PanelId, ReactNode>> = {
    chat: <ChatActions state={chat} />,
    design: design.toolbar,
    // As OhMyGame's code panel: the file opens in its default app, an editor or its folder on this computer; a page
    // anywhere can open it in a tab of its own.
    ...(codeFile && files?.some((file) => file.path === codeFile)
      ? {
          files: fileActions.local ? (
            <DropdownMenu
              placement="bottom-end"
              items={[...fileActions.openItems({ path: codeFile, folder: false }), "separator", { label: t("files.openInTab"), icon: <Globe2 size="sm" />, onSelect: () => void open(fileUrl(project.root, codeFile), "_blank", "noreferrer") }]}
              trigger={(props) => (
                <IconButton {...props} size="sm" label={t("files.open")}>
                  <ExternalLink size="md" />
                </IconButton>
              )}
            />
          ) : (
            <IconButton size="sm" label={t("files.openInTab")} onClick={() => void open(fileUrl(project.root, codeFile), "_blank", "noreferrer")}>
              <ExternalLink size="md" />
            </IconButton>
          ),
        }
      : {}),
    game: (
      <div className="preview-controls">
        <GameRecordStatus recording={recording} />
        <IconButton size="sm" className="preview-pick-button" label={picking ? t("game.stopPicking") : t("game.pickElement")} active={picking} disabled={!pickable && !picking} onClick={() => setPicking((now) => !now)}>
          <MousePointer2 size="md" />
        </IconButton>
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
            // As OhMyGame's: recording in the More menu, once the game's page can record (its bridge said so).
            ...(pickable && preview && !noPage && recording.status === "idle" ? [{ label: t("gameRecording.start"), icon: <Circle size="md" />, onSelect: recording.start }] : []),
            ...(tunable ? [{ label: t("gameTuning.title"), icon: <SlidersHorizontal size="md" />, checked: tuning, onSelect: () => setTuning((open) => !open) }] : []),
            ...(preview && !noPage ? [{ label: t("game.openInBrowser"), icon: <ExternalLink size="md" />, onSelect: () => void open(preview, "_blank", "noreferrer") }] : []),
          ]}
          trigger={(props) => (
            <IconButton {...props} size="sm" label={t("game.more")} disabled={!tunable && (!preview || !!noPage)}>
              <MoreHorizontal size="md" />
            </IconButton>
          )}
        />
      </div>
    ),
  };
  // Every panel this project can show, the built-in ones and plugins' alike. Until the plugins' pages are listed, the
  // ones left open count as there.
  const registry: PanelDef[] = [
    ...BUILT_INS.filter((id) => id !== "plugin" || pluginProject).map((id) =>
      builtInPanel(id, views[id], {
        toolbar: toolbars[id],
        // Beside the other panels on a phone, the chat is named by what it is, not by its first message.
        ...(id === "chat" && !narrow ? { heading: chatTitle(chat) } : {}),
        ...(id === "assets" && jobs.length ? { badge: jobs.length } : {}),
      }),
    ),
    ...(pluginPages ?? Object.values(layout).flatMap((area) => area.panels.filter(isPluginPanel).flatMap((id) => pageOfPanel(id) ?? []))).map((page) => pluginPanel(page, () => <PluginPanel client={client} plugin={page.plugin} page={page.id} />)),
  ];
  homes.current = new Map(registry.flatMap((panel) => (panel.home ? [[panel.id, panel.home] as const] : [])));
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
            {/* A plugin project publishes its plugin from the Plugin panel, a TapTap Maker game on Maker: there is no web game to share. */}
            {pluginProject || noPage === "taptap-maker" ? null : (
              <Suspense
                fallback={
                  <Button variant="primary" size="sm" icon={<Share2 size="sm" />} onClick={() => (setShareWanted(true), shareClicked())}>
                    {t("share.button")}
                  </Button>
                }
              >
                <Share client={client} root={project.root} openAtFirst={shareWanted} />
              </Suspense>
            )}
          </div>
        </div>
      </header>
      {projectMenu.dialogs}
      {fileDialog}
      <div className="project-body">
        <Dock
          layout={layout}
          panels={registry}
          onChange={changeLayout}
          onReset={() => changeLayout(defaultLayout(front))}
          maximized={maximized}
          onMaximize={setMaximized}
          phone={narrow}
          phoneActive={phoneActive}
          onPhoneSelect={setPhoneActive}
          overlay={floating ? <FloatingChat key={chat.current} state={chat} input={chatInput} onExpand={() => show("chat")} onOpenFile={openFile} /> : undefined}
        />
        {createPortal(
          <ChatInput
            state={chat}
            placeholder={chatKind && kindPlaceholder(chatKind)}
            focus={canvasShown ? canvasFocus : undefined}
            picks={{ list: picks, remove: (index) => setPicks((list) => list.filter((_, at) => at !== index)), sent: (sent) => setPicks((list) => list.filter((pick) => !sent.includes(pick))) }}
            asks={{ document: designReference, dropDocument: () => setDesignReference(undefined), quote, style: styleAsked, ...(tried ? { draft: tried } : {}) }}
          />,
          chatInput,
        )}
      </div>
    </div>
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
/** A picked element as the bridge sent it, if it is one: a page can post anything. */
function pickedElement(value: unknown): PickedElement | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { tag, text, selector, box, page } = value as Record<string, unknown>;
  const numbers = box && typeof box === "object" ? (["x", "y", "width", "height"] as const).map((key) => (box as Record<string, unknown>)[key]) : [];
  if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(tag) || typeof selector !== "string" || !selector || typeof page !== "string" || !page) return undefined;
  if (numbers.length !== 4 || !numbers.every((number) => typeof number === "number" && Number.isFinite(number))) return undefined;
  const [x, y, width, height] = numbers as number[];
  return { tag, ...(typeof text === "string" && text.trim() ? { text: text.replace(/\s+/g, " ").trim().slice(0, 120) } : {}), selector: selector.slice(0, 500), box: { x: x!, y: y!, width: width!, height: height! }, page: page.slice(0, 2000) };
}

function GamePanel({ title, preview, empty, reloads, error, onRetry, frame, picking, onMaker, children }: { title: string; preview?: string; empty: false | "empty" | "taptap-maker"; reloads: number; error?: string; onRetry: () => void; frame: RefObject<HTMLIFrameElement | null>; picking: boolean; onMaker?: () => void; children?: ReactNode }) {
  // As OhMyGame's empty preview: where the game will be, and how to get one. A TapTap Maker game runs in Maker's own
  // window, from the TapTap Maker plugin's panel; without the plugin, the Plugins page adds it.
  if (empty && !error)
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          {empty === "taptap-maker" ? (
            <Empty
              fill
              title={t("game.makerTitle")}
              description={t(onMaker ? "game.makerDescription" : "game.makerAdd")}
              action={onMaker ? <Button onClick={onMaker}>{t("game.makerOpen")}</Button> : <Button onClick={() => navigate("/plugins")}>{t("game.makerPlugins")}</Button>}
            />
          ) : (
            <Empty fill title={t("game.emptyTitle")} description={t("game.emptyDescription")} />
          )}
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
            {preview && <iframe ref={frame} key={reloads} className="preview-frame" src={preview} title={title} allow="autoplay; fullscreen; gamepad" />}
          </div>
        </div>
        {picking ? (
          <span className="preview-pick-hint" role="status">
            {t("game.pickHint")}
          </span>
        ) : null}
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

/** Opens a file: a model in the viewer, a video where it can be trimmed, the rest in a tab of their own. */
function useOpenFile(root: string): [(path: string) => void, ReactNode] {
  const [model, setModel] = useState<string>();
  const [video, setVideo] = useState<string>();
  const toast = useToast();
  const openFile = (path: string) => (viewable(path) ? setModel(path) : MEDIA[extensionOf(path)] === "video" ? setVideo(path) : open(fileUrl(root, path), "_blank"));
  const dialog = model ? (
    <ModelDialog url={fileUrl(root, model)} name={model.slice(model.lastIndexOf("/") + 1)} onClose={() => setModel(undefined)} />
  ) : video ? (
    <VideoDialog root={root} path={video} onClose={() => setVideo(undefined)} onSaved={(saved) => (setVideo(undefined), toast({ title: t("videoTrim.saved", { path: saved }) }))} />
  ) : null;
  return [openFile, dialog];
}

/** `cover` is the card's picture: a chosen one is an asset here, marked and with a menu to go back to the playtest's. */
const KINDS = ["image", "audio", "video", "model"] as const satisfies readonly Asset["kind"][];
const IS_MAC = /Mac/.test(navigator.platform);

type AssetsProps = { root: string; cover: string | undefined; icon: string | undefined; assets: Asset[] | undefined; jobs: { id: string; subject: string; startedAt: string }[] };

/** The project's assets and, when installed plugins have them, a tab for each asset source (asset-sources.tsx). */
function AssetsPanel(props: AssetsProps) {
  const sources = useAssetSources();
  const [tab, setTab] = useState("");
  // A source whose plugin went away takes the panel back to the project.
  const source = sources.find((each) => each.id === tab);
  const tabs = sources.length ? <SourceTabs sources={sources} value={source?.id ?? ""} onChange={setTab} /> : null;
  if (!source) return <ProjectAssets {...props} tabs={tabs} />;
  return (
    <div className="assets scroll-on-hover">
      <div className="library-filter-row assets-filter-row">{tabs}</div>
      <SourceBrowser key={source.id} root={props.root} source={source} onShow={() => setTab("")} />
    </div>
  );
}

function ProjectAssets({ root, cover, icon, assets, jobs, tabs }: AssetsProps & { tabs: ReactNode }) {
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
  const tabRow = tabs ? <div className="library-filter-row assets-filter-row">{tabs}</div> : null;
  if (!assets.length && !jobs.length)
    return tabRow ? (
      <div className="assets scroll-on-hover">
        {tabRow}
        <Empty fill title={t("assets.none")} description={t("assets.noneHint")} />
      </div>
    ) : (
      <Empty fill title={t("assets.none")} description={t("assets.noneHint")} />
    );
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
      {tabRow}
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
  path: string;
  folders: Map<string, FolderNode>;
  files: ProjectFile[];
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const extensionOf = (path: string) => path.slice(path.lastIndexOf(".") + 1).toLowerCase();
const MEDIA: Record<string, "image" | "audio" | "video"> = { png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image", svg: "image", mp3: "audio", ogg: "audio", wav: "audio", m4a: "audio", mp4: "video", webm: "video", mov: "video" };
/** What the viewer reads at most; more shows "(truncated)". */
const TEXT_LIMIT = 512 * 1024;

/** A file's icon from its extension, tinted with the kind of file it is, as OhMyGame's code panel. Whole class names: the
 * style copy keeps the classes the code names. */
function fileIcon(name: string): { icon: IconComponent; tone: string } {
  const extension = extensionOf(name);
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "gd", "cs", "py"].includes(extension)) return { icon: FileCode2, tone: "tone-code" };
  if (["css", "scss"].includes(extension)) return { icon: FileStyle, tone: "tone-video" };
  if (["html", "htm"].includes(extension)) return { icon: Globe2, tone: "tone-data" };
  if (["json", "toml", "yaml", "yml"].includes(extension)) return { icon: FileCode2, tone: "tone-audio" };
  if (["md", "txt"].includes(extension)) return { icon: FileDocument, tone: "tone-document" };
  if (MEDIA[extension] === "image") return { icon: Image, tone: "tone-image" };
  if (MEDIA[extension] === "audio") return { icon: Music2, tone: "tone-audio" };
  return { icon: FilePlain, tone: "tone-text" };
}

/**
 * The project's files, as OhMyGame's code panel: a folding tree with a filter on the left, the picked file on the right
 * (code with line numbers, Markdown read, media played, models turned). On a phone the file takes the panel, with a way back.
 */
function CodePanel({ root, files, folders, git, actions, selected, onSelect, onRefresh, narrow }: { root: string; files: ProjectFile[] | undefined; folders: string[]; git: GitState | undefined; actions: ReturnType<typeof useFileActions>; selected: string | undefined; onSelect: (path: string | undefined) => void; onRefresh: () => void; narrow: boolean }) {
  const [filter, setFilter] = useState("");
  // As OhMyGame's: in a Git repository, the files or what changed since the last commit.
  const [view, setView] = useState<"files" | "changes">("files");
  const [changePath, setChangePath] = useState<string>();
  const changes = git && "available" in git && git.available ? git.changes : undefined;
  const changing = view === "changes" && !!changes;
  const changed = useMemo(() => new Map((changes ?? []).map((item) => [item.path, item.change])), [changes]);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number; target?: FileTarget }>();
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  // A file picked from elsewhere, such as a link in a Markdown file, shows in the tree.
  useEffect(() => {
    if (!selected?.includes("/")) return;
    const parts = selected.split("/").slice(0, -1);
    setOpen((current) => new Set([...current, ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))]));
  }, [selected]);
  const [width, setWidth] = useState(240);
  const box = useRef<HTMLDivElement>(null);
  const tree = useMemo(() => {
    const top: FolderNode = { path: "", folders: new Map(), files: [] };
    const folderOf = (parts: string[]) => {
      let folder = top;
      for (const part of parts) {
        if (!folder.folders.has(part)) folder.folders.set(part, { path: folder.path ? `${folder.path}/${part}` : part, folders: new Map(), files: [] });
        folder = folder.folders.get(part)!;
      }
      return folder;
    };
    // Empty folders show too, so a new one has somewhere to be.
    for (const path of folders) folderOf(path.split("/"));
    for (const file of files ?? []) folderOf(file.path.split("/").slice(0, -1)).files.push(file);
    return top;
  }, [files, folders]);
  const term = filter.trim().toLocaleLowerCase();
  const rows = useMemo(() => treeRows(tree, term, open), [tree, term, open]);
  const file = files?.find((each) => each.path === selected);
  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  if (!files) return null;
  const showFile = narrow && (changing ? !!changePath : !!file);
  const shownChanges = (changes ?? []).filter((item) => item.path.toLocaleLowerCase().includes(term));
  return (
    <div className="code-view" ref={box} style={{ "--file-explorer-width": `${width}px` } as CSSProperties}>
      <div className="file-explorer" hidden={showFile}>
        {git && ("failed" in git || git.available) ? (
          <div className="file-explorer-views">
            {"failed" in git ? (
              <span className="git-changes-note" role="alert" title={git.failed}>
                {t("files.gitFailed")}
              </span>
            ) : (
              <nav aria-label={t("files.views")}>
                <button type="button" aria-pressed={!changing} onClick={() => setView("files")}>
                  {t("files.viewFiles")}
                </button>
                <button
                  type="button"
                  aria-pressed={changing}
                  onClick={() => {
                    setView("changes");
                    onRefresh();
                  }}
                >
                  {t("files.viewChanges")}
                  <span className="git-change-count">{changes?.length}</span>
                </button>
              </nav>
            )}
          </div>
        ) : null}
        <div className="file-explorer-filter">
          <label className="file-filter">
            <Search size="sm" aria-hidden="true" />
            <input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t("files.filter")} aria-label={t("files.filterLabel")} />
          </label>
          <IconButton size="sm" label={t("files.refresh")} onClick={onRefresh}>
            <RefreshCw size="xs" />
          </IconButton>
          {/* Right-click has these too; a phone has no right-click (a picked file's header has its own). */}
          <DropdownMenu
            placement="bottom-end"
            items={actions.menu()}
            trigger={(props) => (
              <IconButton {...props} size="sm" label={t("files.more")}>
                <MoreHorizontal size="xs" />
              </IconButton>
            )}
          />
        </div>
        {changing ? (
          <div className="git-changes-list scroll-on-hover" aria-label={t("files.viewChanges")}>
            {shownChanges.length ? (
              shownChanges.map((item) => (
                <button key={item.path} type="button" className={`git-change-row${item.path === changePath ? " is-selected" : ""}`} aria-pressed={item.path === changePath} title={item.path} onClick={() => setChangePath(item.path)}>
                  <span className={`git-change-kind git-change-kind-${item.change}`} title={item.untracked ? t("files.gitUntracked") : t(`chat.changes.kind.${item.change}`)}>
                    {item.change === "added" ? "A" : item.change === "removed" ? "D" : "M"}
                  </span>
                  <span className="git-change-path">{item.path}</span>
                  {item.added === undefined ? <span className="git-change-unknown">—</span> : <ChangeCounts added={item.added} removed={item.removed ?? 0} />}
                </button>
              ))
            ) : (
              <p className="git-changes-note">{changes?.length ? t("files.gitNoMatch") : t("files.gitClean")}</p>
            )}
          </div>
        ) : null}
        <div
          hidden={changing}
          className="file-tree scroll-on-hover"
          role="tree"
          aria-label={t("panels.files")}
          onContextMenu={(event) => {
            event.preventDefault();
            const row = (event.target as HTMLElement).closest<HTMLElement>("[data-path]");
            setMenuAt({ x: event.clientX, y: event.clientY, ...(row ? { target: { path: row.dataset.path!, folder: row.dataset.folder === "true" } } : {}) });
          }}
        >
          {rows.map(({ depth, folder, path, name }) => (
            <div key={path} className="file-tree-row" role="treeitem" data-path={path} data-folder={folder} aria-expanded={folder ? !!term || open.has(path) : undefined} aria-selected={!folder && path === selected}>
              <div
                className={`file-tree-node${!folder && path === selected ? " file-tree-node-selected" : ""}`}
                style={{ paddingLeft: depth * 12 }}
                title={path}
                onClick={() => (folder ? toggle(path) : onSelect(path))}
              >
                {folder ? (
                  <button type="button" tabIndex={-1} className={`file-tree-toggle${term || open.has(path) ? " file-tree-toggle-open" : ""}`} aria-label={name}>
                    <ChevronRight size="sm" aria-hidden="true" />
                  </button>
                ) : (
                  <span className="file-tree-spacer" />
                )}
                {folder ? (
                  term || open.has(path) ? (
                    <FolderOpen className="file-tree-folder-icon" size="sm" aria-hidden="true" />
                  ) : (
                    <Folder className="file-tree-folder-icon" size="sm" aria-hidden="true" />
                  )
                ) : (
                  (() => {
                    const { icon: Icon, tone } = fileIcon(name);
                    return <Icon className={`file-tree-file-icon ${tone}`} size={14} aria-hidden="true" />;
                  })()
                )}
                {(() => {
                  const mark = folder ? undefined : changed.get(path);
                  return mark === "added" || mark === "modified" ? (
                    <span className={`file-tree-git-${mark}`} title={t(mark === "added" ? "files.gitAdded" : "files.gitModified")}>
                      {name}
                    </span>
                  ) : (
                    <span>{name}</span>
                  );
                })()}
              </div>
            </div>
          ))}
        </div>
        <MenuAtPoint point={menuAt} items={menuAt ? actions.menu(menuAt.target) : []} onClose={() => setMenuAt(undefined)} />
      </div>
      {!narrow && (
        <div
          className="file-explorer-resizer"
          role="separator"
          aria-label={t("files.resize")}
          aria-orientation="vertical"
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            const target = event.currentTarget;
            target.setPointerCapture(event.pointerId);
            const start = { x: event.clientX, width: target.previousElementSibling!.getBoundingClientRect().width, maximum: Math.min(480, box.current!.clientWidth - 241) };
            const move = (moved: PointerEvent) => setWidth(Math.round(Math.max(140, Math.min(start.maximum, start.width + moved.clientX - start.x))));
            const stop = () => {
              target.removeEventListener("pointermove", move);
              target.removeEventListener("lostpointercapture", stop);
            };
            target.addEventListener("pointermove", move);
            target.addEventListener("lostpointercapture", stop);
          }}
        />
      )}
      <div className="file-content" aria-label={changing ? changePath : file?.path} hidden={narrow && !showFile}>
        {changing ? (
          changePath && changes?.some((item) => item.path === changePath) ? (
            <GitDiff key={changePath} root={root} path={changePath} first={!(git as { head?: string }).head} reload={git} narrow={narrow} onBack={() => setChangePath(undefined)} />
          ) : (
            <Empty fill icon={<CircleCheck size="md" />} title={changes?.length ? t("files.pick") : t("files.gitClean")} />
          )
        ) : file ? (
          <>
            {narrow && (
              <div className="file-content-header">
                <button type="button" className="file-content-back" onClick={() => onSelect(undefined)} aria-label={t("files.back")}>
                  <ChevronLeft size="sm" aria-hidden="true" />
                </button>
                <span className="file-content-path">{file.path}</span>
                {/* What right-click has in the tree: a phone has no right-click. */}
                <DropdownMenu
                  placement="bottom-end"
                  items={actions.menu({ path: file.path, folder: false })}
                  trigger={(props) => (
                    <IconButton {...props} size="sm" label={t("files.fileActions", { name: file.path.slice(file.path.lastIndexOf("/") + 1) })}>
                      <MoreHorizontal size="xs" />
                    </IconButton>
                  )}
                />
              </div>
            )}
            <FileView key={file.path} root={root} file={file} onOpen={(path) => onSelect(path)} />
          </>
        ) : (
          <Empty fill icon={<FolderOpen size="md" />} title={files.length ? t("files.pick") : t("files.none")} />
        )}
      </div>
      {actions.dialogs}
    </div>
  );
}

/** The tree as the rows on screen: open folders' insides, or while filtering what matches and the folders it is in. */
function treeRows(top: FolderNode, term: string, open: Set<string>): { depth: number; folder: boolean; path: string; name: string }[] {
  const rows: { depth: number; folder: boolean; path: string; name: string }[] = [];
  const matches = (name: string) => name.toLocaleLowerCase().includes(term);
  const walk = (folder: FolderNode, depth: number, inMatch: boolean): boolean => {
    let any = false;
    for (const [name, inner] of [...folder.folders].sort(([left], [right]) => left.localeCompare(right))) {
      const at = rows.length;
      rows.push({ depth, folder: true, path: inner.path, name });
      const self = !term || inMatch || matches(name);
      const inside = term ? walk(inner, depth + 1, self) : open.has(inner.path) && walk(inner, depth + 1, true);
      if (term && !self && !inside) rows.splice(at);
      else any = true;
    }
    for (const file of [...folder.files].sort((left, right) => left.path.localeCompare(right.path))) {
      const name = nameOf(file.path);
      if (term && !inMatch && !matches(name)) continue;
      rows.push({ depth, folder: false, path: file.path, name });
      any = true;
    }
    return any;
  };
  walk(top, 0, false);
  return rows;
}

/** One file as OhMyGame's code panel shows it. */
/** A video in the code panel, as OhMyGame's: it plays and trims in place; the kept part is saved beside it and opened. */
function FileVideo({ root, path, onSaved }: { root: string; path: string; onSaved: (path: string) => void }) {
  const url = fileUrl(root, path);
  const load = useCallback(() => videoFile(url, path), [url, path]);
  return <VideoTrimmer url={url} label={nameOf(path)} loadSource={load} onSave={async (video) => onSaved(await saveTrimmed(root, path, video))} />;
}

function FileView({ root, file, onOpen }: { root: string; file: ProjectFile; onOpen: (path: string) => void }) {
  const url = fileUrl(root, file.path);
  const media = MEDIA[extensionOf(file.path)];
  const [text, setText] = useState<{ content: string; truncated: boolean; binary: boolean } | "failed">();
  useEffect(() => {
    if (media || viewable(file.path)) return;
    let current = true;
    void fetch(url, { headers: { Range: `bytes=0-${TEXT_LIMIT - 1}` } })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const bytes = new Uint8Array(await response.arrayBuffer());
        const binary = bytes.subarray(0, 8000).includes(0);
        const content = new TextDecoder().decode(bytes.subarray(0, TEXT_LIMIT));
        if (current) setText({ content, truncated: file.size > TEXT_LIMIT, binary });
      })
      .catch(() => current && setText("failed"));
    return () => {
      current = false;
    };
  }, [url, media, file.path, file.size]);
  if (media)
    return (
      <div className="workspace-media-preview">
        {media === "image" ? <img src={url} alt={nameOf(file.path)} /> : media === "audio" ? <audio src={url} controls /> : <FileVideo root={root} path={file.path} onSaved={onOpen} />}
      </div>
    );
  if (viewable(file.path))
    return (
      <div className="workspace-media-preview">
        <ModelView url={url} label={nameOf(file.path)} />
      </div>
    );
  if (!text) return <Empty fill icon={<Spinner size="md" />} title={t("files.loading")} />;
  if (text === "failed") return <Empty fill tone="error" title={t("files.failed")} />;
  if (text.binary) return <Empty fill title={t("files.binary")} />;
  const note = text.truncated ? <p className="file-content-note">{t("files.truncated")}</p> : null;
  if (extensionOf(file.path) === "md") {
    const folder = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : "";
    return (
      <div className="file-content-markdown scroll-on-hover">
        <Markdown text={text.content} root={root} onFile={(path) => onOpen(`${folder}${path}`)} />
        {note}
      </div>
    );
  }
  return (
    <>
      <HighlightedCode path={file.path} content={text.content} />
      {note}
    </>
  );
}

interface GitChange {
  path: string;
  change: "added" | "modified" | "removed";
  untracked?: true;
  added?: number;
  removed?: number;
}
/** `omg file changes`, or why it couldn't be read. */
type GitState = { available: false } | { available: true; head?: string; changes: GitChange[]; truncated?: true } | { failed: string };

/** One file against the last commit, as OhMyGame's Changes view: its path, counts and base, then the lines. */
function GitDiff({ root, path, first, reload, narrow, onBack }: { root: string; path: string; first: boolean; reload: unknown; narrow: boolean; onBack: () => void }) {
  const [diff, setDiff] = useState<FileDiff | { failed: string }>();
  useEffect(() => {
    let live = true;
    void projectClient(root)
      .run("file_diff", { path })
      .then(
        (result) => live && setDiff(result.data as FileDiff),
        (cause: unknown) => live && setDiff({ failed: (cause as { body?: { message?: string } }).body?.message ?? String(cause) }),
      );
    return () => {
      live = false;
    };
  }, [root, path, reload]);
  let body: ReactNode;
  if (!diff) body = <Empty fill icon={<Spinner size="md" />} title={t("files.loading")} />;
  else if ("failed" in diff)
    body = (
      <p className="git-changes-note" role="alert">
        {diff.failed}
      </p>
    );
  else if (diff.unsupported) body = <p className="git-changes-note">{t("files.gitUnsupported")}</p>;
  else if (diff.large) body = <p className="git-changes-note">{t("files.gitTooLarge")}</p>;
  else if (diff.binary) body = <p className="git-changes-note">{t("files.gitBinary")}</p>;
  else if (!diff.hunks?.length) body = <p className="git-changes-note">{diff.bytes.before && diff.bytes.after ? t("files.gitNoTextChanges") : t("chat.changes.emptyFile")}</p>;
  else
    body = (
      <>
        <DiffHunks hunks={diff.hunks} />
        {diff.clipped ? <p className="git-changes-note">{t("chat.changes.diffTruncated")}</p> : null}
      </>
    );
  return (
    <>
      <div className="file-content-header">
        {narrow && (
          <button type="button" className="file-content-back" onClick={onBack} aria-label={t("files.back")}>
            <ChevronLeft size="sm" aria-hidden="true" />
          </button>
        )}
        <span className="file-content-path" title={path}>
          {path}
        </span>
        {diff && !("failed" in diff) && diff.hunks ? <ChangeCounts added={diff.added} removed={diff.removed} /> : null}
        <span className="git-diff-base">{t(first ? "files.gitFirstCommit" : "files.gitBase")}</span>
      </div>
      <div className="git-diff-content scroll-on-hover">{body}</div>
    </>
  );
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
