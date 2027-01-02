// One project, in OhMyGame's project frame (project-frame.tsx): the rail of projects, the title bar with the
// project's name and Share, and the panels in four areas that tabs drag between (panels.tsx): the chat on the left,
// the game, the canvas and whatever else is open in the middle until moved. On a phone the panels share one area,
// the game first.
import { forgetProject, forgetWorkspaceRecent, IS_MAC, recentWorkspaceRoots, rememberProject, rememberWorkspace } from "../preferences.ts";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { navigate } from "../app.tsx";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { GameRecordStatus, useGameRecording } from "../game-recording.tsx";
import { gameLink, openStandaloneWindow, useGameWindow } from "../native-game.tsx";
import { ago, engine, fileUrl, fileVersion, isGameProject, isLocal, onNewEvents, onResync, pageSettled, pluginTitle, type Project as ProjectInfo, projectClient, projectDisplayName, projectKind, useCanManageHost, useGenerating } from "../engine.ts";
import { appendDocumentSuffix, classifyProjectHtml, isAppBundle, isDownloadableArtifact, isPreviewableHtmlFile, pathName, pathParent, previewErrorFile, previewPagePath, previewPageUrl } from "../paths.ts";
import { download } from "../download.ts";
import type { ProjectFileLinkController } from "../markdown.tsx";
import { t, wordsIn } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Circle,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  FolderOpen,
  Gamepad2,
  Globe2,
  House,
  MessageCircle,
  MessageSquarePlus,
  MoreHorizontal,
  MousePointer2,
  PanelToggle,
  Play,
  Plug,
  CirclePlus,
  ExternalLink,
  Search,
  RefreshCw,
  Running,
  SettingsMinimal,
  Share2,
  Skill as SkillMark,
  Smartphone,
  Spinner,
  Terminal,
  TriangleAlert,
  Upload,
  WindowFrame,
  X,
} from "../icons.ts";
import { framelessWindow, inShell, macWindow, openInNewWindow, syncWindowMeta, windowsWindow } from "../appearance.ts";
import { follow, PageFrame, projectPath, refreshProjects, useProjectsState, useSidebarLayout } from "../shell.tsx";
import { type ProjectNavChatContext, ProjectNavList } from "../project-list.tsx";
import { latestWorkspace } from "../project-order.ts";
import { CanvasModelsButton, useProjectMenu } from "./project-menu.tsx";
import { ProjectPluginsPill, useProjectPlugins } from "./project-plugins-dialog.tsx";
import { useFileActions } from "./code-actions.tsx";
import { Button, type Command, Dialog, type DialogNav, DropdownMenu, Empty, IconButton, Input, Loading, MenuAtPoint, type MenuEntry, Skeleton, Tooltip, useToast } from "../ui/index.ts";
import { copyText, useCopied } from "../clipboard.ts";
import { AudioDialog, ImageDialog } from "../image-viewer.tsx";
import { useMediaTools } from "../media-tools.ts";
import { openCommandMenu, useCommands } from "../command-menu.tsx";
import { AccountMenu } from "./account.tsx";
import { ChatActions, ChatInput, ChatPane, chatTitle, MAX_PICKS, type PickedElement, useChat } from "./chat.tsx";
import { ChatExportDialog, type ChatExportTarget, ChatSessionsSidebar, clampSessionsWidth, currentExportTarget, SESSIONS_DEFAULT_WIDTH } from "./chat-history.tsx";
import type { CanvasFocus } from "./canvas.tsx";
import { type DesignReference, documentTitle, isMarkdownFile, useDesign } from "./design.tsx";
import { ModelDialog, viewable } from "./model-view.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { PluginLogsDialog } from "./plugin-dialogs.tsx";
import type { ChatDropItem } from "./chat-drop.ts";
import { addPanel, type AreaId, areaOf, defaultLayout, isOwnPagePanel, isPluginPanel, type Layout, ownPageId, pageOfPanel, type PanelId, reconcileOwnPages, showPanel, visiblePanels } from "./panel-layout.ts";
import { BUILT_INS, builtInPanel, Dock, hasOwnLayout, loadLayout, ownPagePanel, type PanelDef, pluginPanel, saveLayout } from "./panels.tsx";
import { findPluginPage, pluginPagePath, pluginSection, pluginSettingsPath, usePluginPages } from "../plugin-pages.tsx";
import { isKind, openNewGame, startProject } from "./new-game.tsx";
import { useProjectPlugin, useProjectSkill } from "./studio-hooks.ts";
import { type GitState, type HiddenEntry, CodePanel, EXPLORER_COLLAPSED_KEY, MEDIA, extensionOf, fileIcon, isPreviewableMedia } from "./project-code.tsx";
import { GAME_SIZES, type GameSize, GamePanel, PlaytestPanel, AssetsPanel, useAssetImport } from "./project-panels.tsx";
import { classifyProjectChange, createDeferredReloader, type DeferredReloader } from "./project-refresh.ts";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";
import { isProjectBusy, projectAlerts, setActiveChatView, subscribeProjectAlerts, useProjectAlerts } from "../run-alerts.ts";
import { selectProjectChatNotice } from "../run-alert-state.ts";
import type { ProjectChangedEvent } from "@omg/protocol";
import { keepWindowChoice, useWindowChoice } from "../choices.ts";

// With its dialog and QR code, after the first screen, as the account is (H3), or at once when clicked before.
let shareClicked!: () => void;
const clicked = new Promise<void>((resolve) => (shareClicked = resolve));
const Share = lazy(async () => {
  await Promise.race([pageSettled, clicked]);
  return { default: (await import("./share.tsx")).Share };
});
const LazyQr = lazy(async () => ({ default: (await import("./share.tsx")).Qr }));
const LazyPublishDialog = lazy(async () => ({ default: (await import("./share.tsx")).PublishDialog }));
// React Flow and the canvas load when the canvas is first opened.
const Canvas = lazy(async () => ({ default: (await import("./canvas.tsx")).Canvas }));
// Plugin/Skill studio panels and video trimmer stay out of regular game project bundles until opened.
const PluginBuilder = lazy(async () => ({ default: (await import("./plugin-builder.tsx")).PluginBuilder }));
const SkillBuilder = lazy(async () => ({ default: (await import("./skill-builder.tsx")).SkillBuilder }));
const SkillLab = lazy(async () => ({ default: (await import("./skill-lab.tsx")).SkillLab }));
const VideoDialog = lazy(async () => ({ default: (await import("../video-trimmer.tsx")).VideoDialog }));

/** Ref-backed single-value store so high-frequency updates (canvas selection) only re-render subscribers. */
interface ExternalStore<T> {
  get: () => T;
  set: (value: T) => void;
  subscribe: (listener: () => void) => () => void;
}

function createExternalStore<T>(initial: T): ExternalStore<T> {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (value) => {
      if (Object.is(current, value)) return;
      current = value;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const EMPTY_VISIBLE_CHATS = 4;

export interface Playtest {
  at: string;
  folder?: string;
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
  /** Audio capture summary when recorded with audio enabled. */
  audio?: { captured: boolean; activeMs: number; peakDb?: number; sources: { webAudio: number; htmlMedia: number } };
}

export interface Asset {
  path: string;
  kind: "image" | "audio" | "video" | "model";
  size: number;
  modifiedAt: string;
  inGame: boolean;
  origin?: "generated" | "uploaded" | "source";
  prompt?: string;
  /** The model that made it, `<provider>/<id>`. */
  model?: string;
  credit?: { source: string; author?: string; license?: string; url?: string };
}

export interface ProjectFile {
  path: string;
  size: number;
  modifiedAt?: string;
}

const RAIL_HIDDEN_KEY = "ohmygame:project-rail-hidden";
const SESSIONS_OPEN_KEY = "ohmygame:project-sessions-open";
const SESSIONS_WIDTH_KEY = "ohmygame:project-sessions-width";

export function Project({ name, paid }: { name: string; paid: Set<string> }) {
  const { projects, error, retry } = useProjectsState();
  const { narrow } = useSidebarLayout();
  // A phone has no room for the rail: hidden until the title bar's button shows it, closing again when switching projects.
  const desktopRailHidden = useWindowChoice(RAIL_HIDDEN_KEY) === "1";
  const [narrowRailRoot, setNarrowRailRoot] = useState<string>();
  const [railChatContext, setRailChatContext] = useState<ProjectNavChatContext>();
  const project = projects?.find((candidate) => candidate.name === name && !candidate.missing);
  const projectRoot = project?.root;
  const railHidden = narrow ? !projectRoot || narrowRailRoot !== projectRoot : desktopRailHidden;
  const toggleRail = useCallback(() => {
    if (narrow) setNarrowRailRoot((open) => (open === projectRoot ? undefined : projectRoot));
    else keepWindowChoice(RAIL_HIDDEN_KEY, desktopRailHidden ? null : "1");
  }, [narrow, desktopRailHidden, projectRoot]);

  if (!projects) {
    // Keep `.project-frame` mounted while loading so frameless Windows caption controls hold their project-bar height.
    if (!error) return <div className="project-frame is-sidebar-collapsed" aria-busy="true" />;
    return (
      <PageFrame active="projects">
        <Empty
          fill
          tone="error"
          title={error}
          action={
            <Button variant="primary" onClick={retry}>
              {t("common.retry")}
            </Button>
          }
        />
      </PageFrame>
    );
  }
  const gone = !project && projects.find((candidate) => candidate.name === name && candidate.missing);
  if (gone) return <FolderGone project={gone} />;
  if (!project) {
    // Not opened at the start again: it's gone, or moved.
    forgetProject(name);
    return (
      <PageFrame active="projects">
        <Empty
          fill
          title={t("project.notFound", { name })}
          action={
            <Button variant="secondary" onClick={() => navigate("/projects")}>
              {t("project.backToProjects")}
            </Button>
          }
        />
      </PageFrame>
    );
  }
  return (
    <div className={`project-frame is-sidebar-collapsed${railHidden ? " is-rail-hidden" : ""}`}>
      <Rail current={project} projects={projects} chatContext={railChatContext?.root === project.root ? railChatContext : undefined} />
      <Workspace
        key={project.root}
        project={project}
        paid={paid}
        narrow={narrow}
        railHidden={railHidden}
        onToggleRail={toggleRail}
        onChatContext={setRailChatContext}
      />
    </div>
  );
}

/** The project's folder was moved or deleted: one place says so, with the ways on. */
function FolderGone({ project }: { project: ProjectInfo }) {
  const toast = useToast();
  const kind = projectKind(project);
  const back = kind === "plugin" ? "/plugins?tab=mine" : kind === "skill" ? "/skills?tab=mine" : "/projects";
  const remove = async () => {
    try {
      await engine.run("project_forget", { folder: project.root }, { yes: true });
      forgetProject(project.name);
      forgetWorkspaceRecent(project.root);
      await refreshProjects();
      navigate(back);
    } catch (cause) {
      toast({ title: t("projectMenu.forgetFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
    }
  };
  return (
    <PageFrame active={kind === "plugin" ? "plugins" : kind === "skill" ? "skills" : "projects"}>
      <Empty
        fill
        title={t("project.folderGone")}
        description={<span className="project-gone-path">{project.root}</span>}
        action={
          <>
            <Button variant="secondary" onClick={() => navigate(back)}>
              {kind === "plugin" ? t("plugins.mineTab") : kind === "skill" ? t("skills.mineTab") : t("project.backToProjects")}
            </Button>
            <Button onClick={() => void remove()}>{t("project.removeFromList")}</Button>
          </>
        }
      />
    </PageFrame>
  );
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

function Workspace({
  project,
  paid,
  narrow,
  railHidden,
  onToggleRail,
  onChatContext,
}: {
  project: ProjectInfo;
  paid: Set<string>;
  narrow: boolean;
  railHidden: boolean;
  onToggleRail: () => void;
  onChatContext: (context: ProjectNavChatContext) => void;
}) {
  const client = useMemo(() => projectClient(project.root), [project.root]);
  // Plugin and Skill studio projects live under Plugins/Skills › Mine and don't take over "Open to: Last project".
  useEffect(() => {
    if (isGameProject(project)) rememberProject(project.name);
    rememberWorkspace(project.root);
  }, [project]);
  const projectMenu = useProjectMenu(project);
  const [preview, setPreview] = useState<string>();
  const [previewLan, setPreviewLan] = useState<string>();
  const [previewServed, setPreviewServed] = useState<string>();
  const [previewResolved, setPreviewResolved] = useState(false);
  const [previewPage, setPreviewPage] = useState<{ file: string; subPath: string }>();
  const previewServedRef = useRef<string | undefined>(undefined);
  previewServedRef.current = previewServed;
  const previewUrlRef = useRef<string | undefined>(undefined);
  previewUrlRef.current = preview;
  const [phoneQrOpen, setPhoneQrOpen] = useState(false);
  // The project has no game page yet (an assets project, a game not made yet), or never will here (TapTap Maker).
  const [noPage, setNoPage] = useState<false | "empty" | "taptap-maker">(false);
  // The playtests kept (the last ten), newest first.
  const [playtests, setPlaytests] = useState<Playtest[]>();
  const [playing, setPlaying] = useState(false);
  const [playError, setPlayError] = useState<string>();
  const [assets, setAssets] = useState<Asset[]>();
  const [files, setFiles] = useState<ProjectFile[]>();
  const prevKnownFiles = useRef<Set<string> | undefined>(undefined);
  const knownFiles = useMemo(() => {
    if (!files) {
      prevKnownFiles.current = undefined;
      return undefined;
    }
    const prev = prevKnownFiles.current;
    if (prev && prev.size === files.length && files.every((file) => prev.has(file.path))) return prev;
    const next = new Set(files.map((file) => file.path));
    prevKnownFiles.current = next;
    return next;
  }, [files]);
  const [folders, setFolders] = useState<string[]>([]);
  const [hiddenFiles, setHiddenFiles] = useState<HiddenEntry[]>([]);
  const [ignoredFiles, setIgnoredFiles] = useState<string[]>([]);
  const [filesTruncated, setFilesTruncated] = useState(false);
  const [git, setGit] = useState<GitState>();
  const [codeFile, setCodeFile] = useState<string>();
  const [codeMode, setCodeMode] = useState<"preview" | "code">("code");
  const [codeSuffix, setCodeSuffix] = useState<string>();
  const [codeOpenTick, setCodeOpenTick] = useState(0);
  const selectCodeFile = useCallback((path: string | undefined) => {
    setCodeFile(path);
    setCodeMode("code");
    setCodeSuffix(undefined);
  }, []);
  const [failed, setFailed] = useState<string>();
  const fail = useCallback((cause: unknown) => {
    setFailed(cause instanceof Error ? cause.message : String(cause));
    void refreshProjects();
  }, []);
  // Just created (`?kind=` or `?template=`): the initial panels depend on the chosen starting point.
  // "Try it" on the plugins page (`?try=`): a new chat, its words in the box, not sent.
  // Skills › Add › Make with AI (`?skill=1`): a new chat that asks for a Skill.
  // Rail hover popover (`?chat=<id>` or `?new=1`): open that specific chat (kept in URL for Back/Forward), or start a new one.
  const [{ kind, template, tried, makingSkill, freshNew, initialChat }] = useState(() => {
    const query = new URLSearchParams(location.search);
    const template = query.get("template");
    const asked = query.get("kind");
    const words = query.get("try")?.trim().slice(0, 2000) || undefined;
    const skill = query.get("skill") === "1";
    const fresh = query.get("new") === "1";
    const chatId = query.get("chat") || undefined;
    if (asked || template || words || skill || fresh) {
      for (const key of ["kind", "template", "try", "skill", "new"]) query.delete(key);
      const rest = query.toString();
      history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}`);
    }
    return { kind: isKind(asked) ? asked : undefined, template, tried: words, makingSkill: skill, freshNew: fresh, initialChat: chatId };
  });
  const chat = useChat(client, project.root, { fresh: Boolean(tried) || makingSkill || freshNew, initialChat });

  const playtestSeq = useRef(0);
  useEffect(() => () => {
    playtestSeq.current++;
  }, []);
  const loadPlaytest = useCallback(() => {
    const seq = ++playtestSeq.current;
    return client.run("playtest_list", {}).then(
      (result) => {
        if (seq === playtestSeq.current) setPlaytests((result.data as { playtests: Playtest[] }).playtests);
      },
      (cause: unknown) => {
        if (seq === playtestSeq.current) fail(cause);
      },
    );
  }, [client, fail]);
  // Coalesced loaders: bursts of edits run at most one in-flight scan plus one trailing scan, ignoring disposed results.
  const assetsShownRef = useRef(false);
  const filesShownRef = useRef(false);
  const loadAssets = useCoalescedLoader(
    useCallback(
      async (active) => {
        try {
          const result = await client.run("project_assets", {});
          if (active()) setAssets((result.data as { assets: Asset[] }).assets);
        } catch (cause) {
          if (active()) fail(cause);
        }
      },
      [client, fail],
    ),
  );
  const loadFiles = useCoalescedLoader(
    useCallback(
      async (active) => {
        try {
          const result = await client.run("project_files", {});
          if (!active()) return;
          const data = result.data as { files: ProjectFile[]; folders?: string[]; hidden?: HiddenEntry[]; ignored?: string[]; truncated?: boolean };
          setFiles(data.files);
          setFolders(data.folders ?? []);
          setHiddenFiles(data.hidden ?? []);
          setIgnoredFiles(data.ignored ?? []);
          setFilesTruncated(Boolean(data.truncated));
        } catch (cause) {
          if (active()) fail(cause);
        }
      },
      [client, fail],
    ),
  );
  const loadGit = useCoalescedLoader(
    useCallback(
      async (active) => {
        try {
          const result = await client.run("file_changes", {});
          if (active()) setGit(result.data as GitState);
        } catch (cause) {
          if (active()) setGit({ failed: failure(cause) });
        }
      },
      [client],
    ),
  );
  const loadContents = useCallback(() => {
    loadFiles();
    if (assetsShownRef.current) loadAssets();
    if (filesShownRef.current) loadGit();
  }, [loadFiles, loadAssets, loadGit]);
  const jobs = useGenerating(paid, project.root, loadContents);
  const [designReference, setDesignReference] = useState<DesignReference>();
  const designRename = useRef<(from: string, to: string) => void>(() => {});
  const openPreviewHtmlRef = useRef<(file: string) => (() => void) | undefined>(() => undefined);
  const openDocumentHtmlRef = useRef<(file: string) => (() => void) | undefined>(() => undefined);
  const stablePreviewHtml = useCallback((file: string) => openPreviewHtmlRef.current(file), []);
  const stablePreviewDocument = useCallback((file: string) => openDocumentHtmlRef.current(file), []);
  const syncRenamedFile = useCallback((from: string, to: string, syncCode = false) => {
    if (syncCode) {
      setCodeFile((current) => {
        if (!current) return current;
        if (current === from || current.startsWith(`${from}/`)) return to + current.slice(from.length);
        return current;
      });
    }
    designRename.current(from, to);
    setDesignReference((current) => {
      if (!current) return current;
      if (current.path === from || current.path.startsWith(`${from}/`)) {
        const nextPath = to + current.path.slice(from.length);
        return { path: nextPath, title: documentTitle(nextPath) };
      }
      return current;
    });
    setPreviewPage((current) => {
      if (!current) return current;
      if (current.file === from || current.file.startsWith(`${from}/`)) {
        const nextFile = to + current.file.slice(from.length);
        const nextSub = previewPagePath(nextFile, previewServedRef.current);
        return nextSub ? { file: nextFile, subPath: nextSub } : undefined;
      }
      return current;
    });
  }, []);
  const onCanvasRenamed = useCallback((from: string, to: string) => syncRenamedFile(from, to, true), [syncRenamedFile]);
  const fileActions = useFileActions(project.root, {
    selected: codeFile,
    onSelect: selectCodeFile,
    onChanged: loadContents,
    previewHtml: stablePreviewHtml,
    previewDocument: stablePreviewDocument,
    onRenamed: syncRenamedFile,
    onDeleted: (deleted) => {
      setPreviewPage((current) => (current && (current.file === deleted || current.file.startsWith(`${deleted}/`)) ? undefined : current));
    },
  });
  useEffect(() => {
    if (!files) return;
    setDesignReference((current) => (current && !files.some((file) => file.path === current.path) ? undefined : current));
  }, [files]);

  // Asking for the preview again also rebuilds a game a plugin builds (Godot), so reloading asks first; what goes
  // wrong shows in the game panel, where the game would be.
  const host = useCanManageHost();
  const [previewError, setPreviewError] = useState<string>();
  const [reloads, setReloads] = useState(0);
  const activePreview = useMemo(
    () => (previewPage ? previewPageUrl(preview, previewPage.subPath) : noPage ? undefined : preview),
    [preview, previewPage, noPage],
  );
  const activePreviewLan = useMemo(
    () => (previewPage ? previewPageUrl(previewLan, previewPage.subPath) : previewLan),
    [previewLan, previewPage],
  );
  const hasActivePreview = Boolean(activePreview);
  const playWindow = useGameWindow(activePreview);
  const lastReload = useRef(reloads);
  const previewSeq = useRef(0);
  const previewReloaderRef = useRef<DeferredReloader | undefined>(undefined);
  const recordingActiveRef = useRef(false);
  const gamePreviewActiveRef = useRef(true);
  const gameMountedRef = useRef(false);
  const syncPreviewBlockedRef = useRef<() => void>(() => {});
  useEffect(() => () => {
    previewSeq.current++;
  }, []);
  const loadPreview = useCallback(({ reload = true }: { reload?: boolean } = {}) => {
    if (reload) previewReloaderRef.current?.markReloaded();
    const seq = ++previewSeq.current;
    return client.run("preview", {}).then(
      (result) => {
        if (seq !== previewSeq.current) return;
        const { url, lanUrl, served, page, kind } = result.data as { url: string; lanUrl?: string; served?: string; page?: boolean; kind?: "taptap-maker" };
        setNoPage(page === false && (kind ?? "empty"));
        // A paired phone can't reach this computer's localhost.
        setPreview(isLocal() ? url : (lanUrl ?? url));
        setPreviewLan(lanUrl);
        setPreviewServed(served);
        setPreviewResolved(true);
        setPreviewPage((current) => {
          if (!current) return current;
          const nextSub = previewPagePath(current.file, served);
          if (!nextSub || (page !== false && nextSub === "index.html")) return undefined;
          return nextSub === current.subPath ? current : { file: current.file, subPath: nextSub };
        });
        setPreviewError(undefined);
        if (reload) setReloads((count) => count + 1);
      },
      (cause: unknown) => {
        if (seq !== previewSeq.current) return;
        setPreviewResolved(true);
        setPreviewError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [client]);
  const refreshPreviewLan = useCallback(() => loadPreview({ reload: false }), [loadPreview]);
  // A plugin project (its ohmygame.json names the plugin's folder) opens on its first declared page or Plugin panel.
  // A Skill Studio project (its ohmygame.json names the skill folder) opens on Skill + Lab panels.
  const [pluginProject, setPluginProject] = useState(kind === "plugin" || projectKind(project) === "plugin");
  const skillProject = kind === "skill" || projectKind(project) === "skill";
  const ownPluginState = useProjectPlugin(client, project.root, project.pluginInfo?.name);
  const ownSkillState = useProjectSkill(client, project.root, skillProject);
  const ownPlugin = ownPluginState.plugin;
  const validOwnPlugin = ownPlugin && ownPlugin.problem === undefined ? ownPlugin : undefined;
  const ownPages = useMemo(() => (validOwnPlugin ? validOwnPlugin.pages : []), [validOwnPlugin]);
  const ownPageIds = useMemo(() => ownPages.map((each) => `page:${each.id}` as const), [ownPages]);

  useEffect(() => {
    if (!pluginProject) {
      void loadPreview();
      void loadPlaytest();
    } else {
      setPreviewResolved(true);
    }
    loadFiles();
  }, [pluginProject, loadPreview, loadPlaytest, loadFiles]);

  // Where the panels are (panels.tsx), kept for each project; on a phone, which one shows.
  const front: PanelId = pluginProject ? "plugin" : skillProject ? "skill" : kind === "assets" ? "canvas" : "game";
  // A project opened for the first time starts from the latest layout and keeps a copy of its own at once, so
  // arranging another project later doesn't move its panels.
  const openChatOnLoad = Boolean(initialChat || freshNew);
  const justCreated = Boolean(kind || template);
  const [firstOpen] = useState(() => justCreated || !hasOwnLayout(project.root));
  const [layout, setLayout] = useState<Layout>(() => {
    const loaded = loadLayout(project.root, defaultLayout(front), justCreated);
    return openChatOnLoad ? showPanel(loaded, "chat") : loaded;
  });
  // Whether the person arranged the panels since the page opened.
  const arranged = useRef(false);
  const changeLayout = (next: Layout) => {
    arranged.current = true;
    setLayout(next);
    saveLayout(project.root, next);
  };
  useEffect(() => {
    if (firstOpen && (!pluginProject || ownPlugin !== undefined)) saveLayout(project.root, layout);
    // Once, as it opened; changes are saved as they are made.
  }, [firstOpen, pluginProject, ownPlugin !== undefined, project.root]);
  const [phoneActive, setPhoneActive] = useState<PanelId>(openChatOnLoad ? "chat" : front);
  const focusChatOnOpen = justCreated || pluginProject || skillProject;
  const seenOwnPages = useRef<{ root: string; ids: Set<string> } | undefined>(undefined);
  useEffect(() => {
    if (!ownPlugin) return;
    if (!pluginProject) setPluginProject(true);
    if (ownPlugin.problem !== undefined) {
      if (seenOwnPages.current?.root !== project.root) seenOwnPages.current = { root: project.root, ids: new Set() };
      return;
    }
    const prev = seenOwnPages.current?.root === project.root ? seenOwnPages.current.ids : undefined;
    const nextPageIds = ownPages.map((each) => each.id);
    seenOwnPages.current = { root: project.root, ids: new Set(nextPageIds) };
    if (!prev) {
      if (firstOpen && !arranged.current) {
        const nextLayout = defaultLayout("plugin", ownPageIds);
        const finalLayout = openChatOnLoad ? showPanel(nextLayout, "chat") : nextLayout;
        setLayout(finalLayout);
        saveLayout(project.root, finalLayout);
        if (!openChatOnLoad) setPhoneActive(ownPageIds[0] ?? "plugin");
        return;
      }
    }
    setLayout((current) => {
      const updated = reconcileOwnPages(current, prev, nextPageIds);
      if (updated === current) return current;
      saveLayout(project.root, updated);
      return updated;
    });
  }, [ownPlugin, ownPages, ownPageIds, pluginProject, project.root, firstOpen, openChatOnLoad]);
  // One area filling the body for a while, as OhMyGame's Maximize; the others stay mounted out of sight.
  const [maximized, setMaximized] = useState<AreaId>();
  // Where panels open when they aren't in the layout, as the registry has it (plugin pages say so themselves).
  const homes = useRef(new Map<PanelId, AreaId>());
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  const show = useCallback(
    (id: PanelId) => {
      arranged.current = true;
      setLayout((current) => {
        const next = showPanel(current, id, homes.current.get(id));
        saveLayout(project.root, next);
        return next;
      });
      // The area it is in may be hidden behind a maximized one.
      setMaximized(undefined);
      if (narrowRef.current) setPhoneActive(id);
    },
    [project.root],
  );
  const chatNavRef = useRef({ open: chat.open, startNew: chat.startNew, show });
  chatNavRef.current = { open: chat.open, startNew: chat.startNew, show };
  // Respond to same-project `?chat=` / `?new=1` navigation and browser Back/Forward.
  useEffect(() => {
    const onPopState = () => {
      const query = new URLSearchParams(location.search);
      const chatId = query.get("chat");
      if (chatId) {
        chatNavRef.current.open(chatId);
        chatNavRef.current.show("chat");
        return;
      }
      if (query.get("new") === "1") {
        query.delete("new");
        const rest = query.toString();
        history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}`);
        chatNavRef.current.startNew();
        chatNavRef.current.show("chat");
      }
    };
    addEventListener("popstate", onPopState);
    return () => removeEventListener("popstate", onPopState);
  }, []);
  // Something generating lands in Assets: open it, without taking the place of what is shown.
  useEffect(() => {
    if (jobs.length)
      setLayout((current) => {
        const next = addPanel(current, "assets");
        if (next !== current) saveLayout(project.root, next);
        return next;
      });
  }, [jobs.length, project.root]);

  // AI playtest: the chat's agent plays the game itself with `omg play`, as only it knows the controls; the panel's
  // quick check below just watches it for two seconds. Desktop brings Playtest to front beside the chat; narrow/phone
  // views switch to Chat so the person sees the agent running or any setup prompt.
  const playWindowControl = playWindow.control;
  const playWindowOpen = playWindow.open;
  const projectTitle = projectDisplayName(project);
  const openPlayWindow = (close = false) =>
    void playWindowControl({ title: projectTitle, close, ...(close ? {} : { size: GAME_SIZES[gameSize] }) }).catch((cause) => setFailed(cause instanceof Error ? cause.message : String(cause)));
  useEffect(() => {
    if (reloads === lastReload.current) return;
    lastReload.current = reloads;
    if (playWindowOpen) void playWindowControl({ title: projectTitle, reload: true }).catch(() => {});
  }, [reloads, playWindowOpen, playWindowControl, projectTitle]);

  const askPlaytest = () => {
    show(narrow ? "chat" : "playtest");
    const request = previewPage
      ? t("game.playtestPagePrompt", { path: `/${previewPage.subPath}` })
      : t("game.playtestPrompt");
    void chat.send(request).catch(() => {});
  };
  const playtestNow = async () => {
    setPlaying(true);
    setPlayError(undefined);
    show("playtest");
    try {
      // The quick check, without knowing the controls: watch it for two seconds.
      await client.run("play", { step: ["shot", "wait 1000", "shot", "wait 1000"], ...(previewPage ? { path: `/${previewPage.subPath}` } : {}) });
      await loadPlaytest();
    } catch (cause) {
      setPlayError(cause instanceof Error ? cause.message : String(cause));
    }
    setPlaying(false);
  };
  // The game follows its files: reloaded a moment after they change, or deferred until every active/waiting chat
  // on this project finishes (and any live recording stops), using `run-alerts`' hydrated project state. Assets and
  // files refresh live on `project.changed`, scoped to what actually changed (conservatively on truncated batches).
  // Every `omg play` run refreshes the Playtest panel at once.
  useEffect(() => {
    const reloader = createDeferredReloader({
      blocked: isProjectBusy(projectAlerts(), project.root) || recordingActiveRef.current || !gamePreviewActiveRef.current,
      // Slightly longer than `Previews.#watch`'s 400 ms settle window so a late `preview.changed` right after turn end merges into one reload.
      settleMs: 450,
      onReload: () => {
        void loadPreview();
      },
    });
    previewReloaderRef.current = reloader;
    const syncBlocked = () => {
      reloader.setBlocked(isProjectBusy(projectAlerts(), project.root) || recordingActiveRef.current || !gamePreviewActiveRef.current);
    };
    syncPreviewBlockedRef.current = syncBlocked;
    const stopAlerts = subscribeProjectAlerts(syncBlocked);
    const stopEvents = onNewEvents((event) => {
      if (event.type === "plugin.event") {
        const plugin = event.data as { event?: string; project?: string; data?: { entry?: string } };
        if (plugin.event === "job.finished" && plugin.project === project.root && plugin.data?.entry === "play") void loadPlaytest();
        return;
      }
      if (event.type === "devices.changed") {
        if (!pluginProject) void refreshPreviewLan();
        return;
      }
      if (event.type === "project.changed") {
        const changed = event.data as ProjectChangedEvent;
        if (changed.project !== project.root) return;
        const scope = classifyProjectChange(changed);
        if (scope.files) loadFiles();
        if (scope.assets && assetsShownRef.current) loadAssets();
        if (scope.git && filesShownRef.current) loadGit();
        return;
      }
      if (event.type === "preview.changed") {
        const data = event.data as { project?: string };
        if (data.project !== project.root || pluginProject) return;
        reloader.notify();
      }
    });
    const stopResync = onResync(() => {
      loadContents();
      void loadPlaytest();
      if (!pluginProject && (gameMountedRef.current || previewUrlRef.current)) void loadPreview({ reload: false });
    });
    return () => {
      stopAlerts();
      stopEvents();
      stopResync();
      reloader.dispose();
      if (previewReloaderRef.current === reloader) previewReloaderRef.current = undefined;
      if (syncPreviewBlockedRef.current === syncBlocked) syncPreviewBlockedRef.current = () => {};
    };
  }, [project.root, pluginProject, loadAssets, loadContents, loadFiles, loadGit, loadPreview, loadPlaytest, refreshPreviewLan]);

  const [shareWanted, setShareWanted] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [exportChatTarget, setExportChatTarget] = useState<ChatExportTarget>();
  const assetImport = useAssetImport(project.root, loadAssets);
  // A project file a chat reply or turn change links to: preview-only for images, code/text or HTML preview in the Code panel.
  const [codeCompact, setCodeCompact] = useState(false);
  const codeExplorerCollapsed = useWindowChoice(EXPLORER_COLLAPSED_KEY) === "1";
  const toggleCodeExplorer = useCallback(() => keepWindowChoice(EXPLORER_COLLAPSED_KEY, codeExplorerCollapsed ? null : "1"), [codeExplorerCollapsed]);
  const openCodeFile = useCallback(
    (path: string, options?: { mode?: "preview" | "code"; suffix?: string }) => {
      setCodeFile(path);
      setCodeMode(options?.mode ?? "code");
      setCodeSuffix(options?.suffix);
      setCodeOpenTick((count) => count + 1);
      show("files");
    },
    [show],
  );
  const fileVersions = useMemo(() => {
    const map = new Map<string, string>();
    for (const asset of assets ?? []) {
      const version = fileVersion(asset);
      if (version) map.set(asset.path, version);
    }
    for (const file of files ?? []) {
      const version = fileVersion(file);
      if (version) map.set(file.path, version);
    }
    return map;
  }, [files, assets]);
  const [openFile, fileDialog] = useOpenFile(project.root, loadContents, { onOpenCode: openCodeFile, editable: false, fileVersions });

  // The canvas board open and what is selected on it, which the chat sends with a message while the canvas is in
  // sight (as OhMyGame's). Kept in an external store so clicking canvas nodes only re-renders ChatInput, not Workspace.
  // On a phone the chat takes the place of what was shown: the canvas just left still counts.
  const canvasFocusStore = useMemo(() => createExternalStore<CanvasFocus | undefined>(undefined), []);
  const phoneBeside = useRef<PanelId>(phoneActive);
  if (phoneActive !== "chat") phoneBeside.current = phoneActive;
  const [docVisible, setDocVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const onVisibility = () => setDocVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const shownPanels = narrow ? undefined : visiblePanels(layout, maximized);
  const gameShown = narrow ? phoneActive === "game" : shownPanels!.includes("game");
  const gamePreviewVisible = gameShown && docVisible;
  const gamePreviewActive = gamePreviewVisible || playWindowOpen;
  gamePreviewActiveRef.current = gamePreviewActive;
  useEffect(() => {
    syncPreviewBlockedRef.current();
  }, [gamePreviewActive]);
  const canvasShown = narrow ? phoneBeside.current === "canvas" : shownPanels!.includes("canvas");
  const assetsShown = narrow ? phoneActive === "assets" : shownPanels!.includes("assets");
  const filesShown = narrow ? phoneActive === "files" : shownPanels!.includes("files");
  const playtestShown = narrow ? phoneActive === "playtest" : shownPanels!.includes("playtest");
  assetsShownRef.current = assetsShown;
  filesShownRef.current = filesShown;
  // Opening or switching back to Assets or Code re-reads immediately so files and Git changes are fresh on entry.
  useEffect(() => {
    if (assetsShown) loadAssets();
  }, [assetsShown, loadAssets]);
  useEffect(() => {
    if (filesShown) loadGit();
  }, [filesShown, loadGit]);
  useEffect(() => {
    const onFocus = () => {
      void refreshProjects();
      if (assetsShownRef.current) loadAssets();
      if (filesShownRef.current) loadGit();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadAssets, loadGit]);

  // Plugins' project pages, for the + menu: each opens in the area its manifest names.
  const pluginPages = usePluginPages("project");
  const projectPlugins = useProjectPlugins(project.root, true);
  const makerPage = pluginPages?.find((page) => page.plugin === "taptap-maker");
  const makerPanel = makerPage && (`plugin:${makerPage.plugin}:${makerPage.id}` as const);
  // Maker supplies the game files only after the person creates or connects a project in its panel.
  useEffect(() => {
    if (template === "taptap-maker/game" && makerPanel && !arranged.current) show(makerPanel);
  }, [template, makerPanel]);

  // Picking an element in the game, as OhMyGame's: the preview's bridge (preview/bridge.ts) says it is there, takes
  // the next click as a pick while asked to, and posts it back. Only a pick asked of the game shown here is taken;
  // picks go with the next message.
  const gameFrame = useRef<HTMLIFrameElement>(null);
  const game = useMemo(() => gameLink(gameFrame), []);
  const recording = useGameRecording(game, project.root, () => show("assets"));
  const recordingActive = recording.status !== "idle";
  useEffect(() => {
    recordingActiveRef.current = recordingActive;
    syncPreviewBlockedRef.current();
  }, [recordingActive]);
  const [pickable, setPickable] = useState(false);
  const [picking, setPicking] = useState(false);
  const [picks, setPicks] = useState<PickedElement[]>([]);
  const [webglLost, setWebglLost] = useState(false);
  const [webglLostNotice, setWebglLostNotice] = useState(false);
  const lastWebglAutoReloadAt = useRef(0);
  const pickingNow = useRef(picking);
  pickingNow.current = picking;
  useEffect(() => {
    if (playWindowOpen && picking) setPicking(false);
  }, [playWindowOpen, picking]);
  const showRef = useRef(show);
  showRef.current = show;
  useEffect(
    () =>
      game.listen((said) => {
        const data = said as { ohmygame?: string; pick?: unknown } | null;
        if (!data || typeof data !== "object") return;
        // Every document the game loads says so first, a reload from inside the game too: its errors start clean.
        if (data.ohmygame === "bridge") {
          game.post({ ohmygame: "hello" });
          setPickable(true);
          setGameErrors([]);
          setWebglLost(false);
          setWebglLostNotice(false);
        }
        if (data.ohmygame === "webgl-lost") setWebglLost(true);
        if (data.ohmygame === "webgl-restored") {
          setWebglLost(false);
          setWebglLostNotice(false);
        }
        if (data.ohmygame === "game-error" && typeof (data as { message?: unknown }).message === "string" && (data as { message: string }).message.trim()) {
          const { message, where } = data as { message: string; where?: unknown };
          const whereText = typeof where === "string" && where.trim() ? where.trim() : undefined;
          const text = `${message}${whereText && !message.includes(whereText) ? `\n    at ${whereText}` : ""}`;
          setGameErrors((list) => {
            if (list.length >= 5 || list.some((item) => item.text === text)) return list;
            return [...list, { text, ...(whereText ? { where: whereText } : {}) }];
          });
        }
        if (data.ohmygame !== "picked" || !pickingNow.current) return;
        setPicking(false);
        const pick = pickedElement(data.pick);
        if (!pick) return;
        setPicks((list) => (list.some((each) => each.page === pick.page && each.selector === pick.selector) ? list : [...list, pick].slice(-MAX_PICKS)));
        if (narrowRef.current) showRef.current("chat");
      }),
    [game],
  );
  const gameMounted = Boolean(areaOf(layout, "game")) || recording.status !== "idle";
  gameMountedRef.current = gameMounted;
  useEffect(() => {
    if (gameMounted) return;
    setPickable(false);
    setPicking(false);
    setGameErrors([]);
    setWebglLost(false);
    setWebglLostNotice(false);
  }, [gameMounted]);
  // If WebGL context loss persists after returning to a visible game panel (past a brief grace window for the game's
  // own `webglcontextrestored` handler), recover automatically once per minute when not recording, else offer Reload.
  useEffect(() => {
    if (!webglLost) {
      setWebglLostNotice(false);
      return;
    }
    if (!gamePreviewVisible || playWindowOpen) return;
    const timer = setTimeout(() => {
      const now = Date.now();
      if (!recordingActiveRef.current && now - lastWebglAutoReloadAt.current > 60_000) {
        lastWebglAutoReloadAt.current = now;
        setWebglLost(false);
        void loadPreview();
      } else {
        setWebglLostNotice(true);
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, [webglLost, gamePreviewVisible, playWindowOpen, loadPreview]);
  useEffect(() => {
    game.post({ ohmygame: "pick", active: picking });
    if (!picking) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isComposing(event)) setPicking(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [picking]);
  // The size the game is tried at (More › Size), while the page is open.
  const [gameSize, setGameSize] = useState<GameSize>("fit");
  // Up to 5 runtime errors since the game loaded, under the game; a page loading anew starts clean.
  const [gameErrors, setGameErrors] = useState<{ text: string; where?: string }[]>([]);
  const resolvedGameErrors = useMemo(
    () =>
      gameErrors.map((item) => {
        const file = previewErrorFile(item.where, files);
        return { text: item.text, ...(file ? { file } : {}) };
      }),
    [files, gameErrors],
  );
  // Defer preview page transitions while a live recording is active so stopping finishes saving before the view unmounts.
  const pendingPreviewPageRef = useRef<{ next: { file: string; subPath: string } | undefined; openGame: boolean } | undefined>(undefined);
  const stopRecordingRef = useRef(recording.stop);
  stopRecordingRef.current = recording.stop;
  const commitPreviewPage = useCallback(
    (next: { file: string; subPath: string } | undefined, openGame: boolean) => {
      setPreviewPage(next);
      if (openGame) {
        show("game");
        if (!previewUrlRef.current) void loadPreview();
      }
    },
    [show, loadPreview],
  );
  const applyPreviewPage = useCallback(
    (next: { file: string; subPath: string } | undefined, openGame: boolean) => {
      if (recordingActiveRef.current) {
        pendingPreviewPageRef.current = { next, openGame };
        stopRecordingRef.current();
        return;
      }
      commitPreviewPage(next, openGame);
    },
    [commitPreviewPage],
  );
  useEffect(() => {
    if (recordingActive || !pendingPreviewPageRef.current) return;
    const pending = pendingPreviewPageRef.current;
    pendingPreviewPageRef.current = undefined;
    commitPreviewPage(pending.next, pending.openGame);
  }, [recordingActive, commitPreviewPage]);
  // A page loading anew says again whether it can pick.
  useEffect(() => {
    setPickable(false);
    setPicking(false);
    setGameErrors([]);
    setWebglLost(false);
    setWebglLostNotice(false);
  }, [activePreview, reloads]);
  const previewHtmlAction = useMemo<((file: string) => (() => void) | undefined) | undefined>(() => {
    if (pluginProject || noPage === "taptap-maker") return undefined;
    return (file: string) => {
      const subPath = previewPagePath(file, previewServed);
      if (!subPath) return undefined;
      return () => {
        const next = subPath === "index.html" && !noPage ? undefined : { file, subPath };
        applyPreviewPage(next, true);
      };
    };
  }, [pluginProject, noPage, previewServed, applyPreviewPage]);
  openPreviewHtmlRef.current = previewHtmlAction ?? (() => undefined);
  openDocumentHtmlRef.current = (file: string) => (isPreviewableHtmlFile(file) ? () => openCodeFile(file, { mode: "preview" }) : undefined);
  const toast = useToast();
  const openHtmlInWindow = useCallback(
    (file: string, suffix?: string) => {
      if (!isLocal()) {
        toast({ title: t("files.previewLocalOnly") });
        return;
      }
      // On browsers, claim the new tab synchronously inside the click gesture so popup blockers don't drop it.
      const pendingTab = !inShell() ? window.open("", "_blank") : null;
      if (pendingTab) pendingTab.opener = null;
      void client.run("preview", { file }).then(
        (result) => {
          const base = (result.data as { url?: string }).url;
          if (!base) {
            pendingTab?.close();
            toast({ title: t("files.previewFailed"), tone: "danger" });
            return;
          }
          const targetUrl = appendDocumentSuffix(base, suffix);
          if (pendingTab) {
            pendingTab.location.replace(targetUrl);
          } else {
            void openStandaloneWindow(targetUrl, file).catch((cause: unknown) => {
              toast({ title: t("files.openFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
            });
          }
        },
        (cause: unknown) => {
          pendingTab?.close();
          toast({ title: t("files.previewFailed"), description: failure(cause), tone: "danger" });
        },
      );
    },
    [client, toast],
  );
  const openInDesignRef = useRef<(path: string) => void>(() => {});
  const previewPageRef = useRef(previewPage);
  previewPageRef.current = previewPage;
  const projectFileLinks = useMemo<ProjectFileLinkController>(() => {
    const local = isLocal();
    const revealFile = (file: string) => {
      void client
        .run("file_open", { path: file, with: "reveal" })
        .catch((cause: unknown) => {
          toast({ title: t("files.openFailed"), description: failure(cause), tone: "danger" });
        });
    };
    const copyPathEntry = (file: string): MenuEntry => ({
      label: t("files.copyPath"),
      icon: <Copy size="sm" />,
      onSelect: () => {
        void copyText(file).then((ok) => {
          toast(ok ? { title: t("common.copied") } : { title: t("common.copyFailed"), tone: "danger" });
        });
      },
    });
    const downloadEntry = (file: string): MenuEntry => ({
      label: t("files.download"),
      icon: <Download size="sm" />,
      onSelect: () => download(fileUrl(project.root, file), pathName(file)),
    });
    const revealEntry = (file: string): MenuEntry[] =>
      local ? [{ label: IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder"), icon: <FolderOpen size="sm" />, onSelect: () => revealFile(file) }] : [];
    const focusMainGame = () => {
      if (previewPageRef.current) applyPreviewPage(undefined, true);
      else {
        show("game");
        if (!previewUrlRef.current) void loadPreview();
      }
    };
    const htmlRoleOf = (file: string) =>
      classifyProjectHtml(file, {
        served: previewServed,
        previewResolved,
        hasMainPage: Boolean(preview) && !noPage && !previewError,
        pluginProject,
        taptapMaker: noPage === "taptap-maker",
      });
    return {
      open: (file, suffix) => {
        if (isPreviewableMedia(file)) {
          openFile(file);
          return;
        }
        if (isAppBundle(file)) {
          if (local) revealFile(file);
          else openCodeFile(file, { mode: "code" });
          return;
        }
        if (isDownloadableArtifact(file)) {
          download(fileUrl(project.root, file), pathName(file));
          return;
        }
        if (/\.html?$/i.test(file)) {
          const role = htmlRoleOf(file);
          if (role === "game-entry") {
            focusMainGame();
            return;
          }
          if (role === "game-subpage") {
            const openGame = previewHtmlAction?.(file);
            if (openGame) {
              openGame();
              return;
            }
          }
          if (role === "document") {
            openCodeFile(file, { mode: "preview", suffix });
            return;
          }
          openCodeFile(file, { mode: "code" });
          return;
        }
        openCodeFile(file, { mode: "code" });
      },
      menu: (file, suffix) => {
        if (/\.html?$/i.test(file)) {
          const role = htmlRoleOf(file);
          const gameAction = previewHtmlAction?.(file);
          const primary: MenuEntry[] = [];
          if (role === "game-entry") {
            primary.push({ label: t("files.previewInGame"), icon: <Play size="sm" />, onSelect: focusMainGame });
            if (isPreviewableHtmlFile(file)) {
              primary.push({ label: t("files.preview"), icon: <Eye size="sm" />, onSelect: () => openCodeFile(file, { mode: "preview", suffix }) });
            }
          } else if (role === "document") {
            primary.push({ label: t("files.preview"), icon: <Eye size="sm" />, onSelect: () => openCodeFile(file, { mode: "preview", suffix }) });
            if (local) {
              primary.push({
                label: inShell() ? t("files.openInWindow") : t("files.openInBrowser"),
                icon: <ExternalLink size="sm" />,
                onSelect: () => openHtmlInWindow(file, suffix),
              });
            }
            if (gameAction) primary.push({ label: t("files.previewInGame"), icon: <Play size="sm" />, onSelect: gameAction });
          } else if (role === "game-subpage" && gameAction) {
            primary.push({ label: t("files.previewInGame"), icon: <Play size="sm" />, onSelect: gameAction });
          }
          primary.push({ label: t("files.openInCode"), icon: <Code2 size="sm" />, onSelect: () => openCodeFile(file, { mode: "code" }) });
          return [...primary, "separator", downloadEntry(file), copyPathEntry(file), ...revealEntry(file)];
        }
        if (isAppBundle(file)) {
          return [
            ...revealEntry(file),
            { label: t("files.showInFiles"), icon: <Code2 size="sm" />, onSelect: () => openCodeFile(file, { mode: "code" }) },
            "separator",
            copyPathEntry(file),
          ];
        }
        if (isDownloadableArtifact(file)) {
          return [
            downloadEntry(file),
            ...revealEntry(file),
            { label: t("files.showInFiles"), icon: <Code2 size="sm" />, onSelect: () => openCodeFile(file, { mode: "code" }) },
            "separator",
            copyPathEntry(file),
          ];
        }
        if (isPreviewableMedia(file)) {
          return [
            { label: t("files.preview"), icon: <Eye size="sm" />, onSelect: () => openFile(file) },
            { label: t("files.showInFiles"), icon: <Code2 size="sm" />, onSelect: () => openCodeFile(file, { mode: "code" }) },
            "separator",
            downloadEntry(file),
            copyPathEntry(file),
            ...revealEntry(file),
          ];
        }
        if (isMarkdownFile(file)) {
          return [
            { label: t("designDoc.read"), icon: <FileText size="sm" />, onSelect: () => openCodeFile(file, { mode: "code" }) },
            { label: t("designDoc.openInDesign"), icon: <ExternalLink size="sm" />, onSelect: () => openInDesignRef.current(file) },
            "separator",
            downloadEntry(file),
            copyPathEntry(file),
            ...revealEntry(file),
          ];
        }
        return [
          { label: t("files.openInCode"), icon: <Code2 size="sm" />, onSelect: () => openCodeFile(file, { mode: "code" }) },
          "separator",
          downloadEntry(file),
          copyPathEntry(file),
          ...revealEntry(file),
        ];
      },
    };
  }, [
    applyPreviewPage,
    client,
    loadPreview,
    noPage,
    openCodeFile,
    openFile,
    openHtmlInWindow,
    pluginProject,
    preview,
    previewError,
    previewHtmlAction,
    previewResolved,
    previewServed,
    project.root,
    show,
    toast,
  ]);
  // The Design panel, as OhMyGame's: a document the next message carries whole, text picked in it quoted into the box,
  // and "Save style as Skill" asked from the canvas, which the box puts on the next message.
  const [quote, setQuote] = useState<{ text: string; at: number }>();
  const [attached, setAttached] = useState<{ id: number; item: ChatDropItem }>();
  const attachSeq = useRef(0);
  const attachToChat = (item: ChatDropItem) => {
    setAttached({ id: ++attachSeq.current, item });
    if (narrow) show("chat");
  };
  const [starter, setStarter] = useState<{ text: string; at: number }>();
  const [styleAsked, setStyleAsked] = useState(0);
  const [previewWidths, setPreviewWidths] = useState<Record<string, "fit" | "dock" | "narrow">>({});
  const [previewReloads, setPreviewReloads] = useState<Record<string, number>>({});
  const [previewLogsOpen, setPreviewLogsOpen] = useState(false);
  const linkOwnPlugin = () =>
    ownPluginState.link("studio").catch((cause: unknown) => {
      toast({ title: t("pluginBuilder.problems"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
    });
  const handleReference = useCallback(
    (document: DesignReference | undefined) => {
      setDesignReference(document);
      if (document && narrow) show("chat");
    },
    [narrow, show],
  );
  const handleQuote = useCallback(
    (text: string) => {
      setQuote({ text, at: Date.now() });
      if (narrow) show("chat");
    },
    [narrow, show],
  );
  const design = useDesign({
    client,
    root: project.root,
    files,
    knownFiles,
    actions: fileActions,
    active: Boolean(areaOf(layout, "design")),
    referenced: designReference?.path,
    onReference: handleReference,
    onQuote: handleQuote,
    onAskAgent: (text) => {
      void chat.send(text).catch(() => {});
      if (narrow) show("chat");
    },
    onOpenFile: openFile,
    fileLinks: projectFileLinks,
    onChanged: loadContents,
    // A reload failing because the folder went is said once, by the page that replaces this one: no toast over it.
    onFailed: (message) =>
      void refreshProjects().then((list) => {
        if (!list || !list.find((each) => each.root === project.root)?.missing) toast({ title: t("designDoc.actionFailed"), description: message, tone: "danger" });
      }),
  });
  designRename.current = design.followRename;
  const openInDesign = useCallback(
    (docPath: string) => {
      design.openDocument(docPath);
      show("design");
    },
    [design, show],
  );
  openInDesignRef.current = openInDesign;

  const chatArea = areaOf(layout, "chat");
  const sessionsPreferred = useWindowChoice(SESSIONS_OPEN_KEY) === "1";
  const sessionsWidth = clampSessionsWidth(Number(useWindowChoice(SESSIONS_WIDTH_KEY)) || SESSIONS_DEFAULT_WIDTH);
  const setSessionsOpen = useCallback((open: boolean) => keepWindowChoice(SESSIONS_OPEN_KEY, open ? "1" : null), []);
  const setSessionsWidth = useCallback((width: number | null) => keepWindowChoice(SESSIONS_WIDTH_KEY, width === null ? null : String(clampSessionsWidth(width))), []);
  const toggleSessionsSidebar = useCallback(() => setSessionsOpen(!sessionsPreferred), [sessionsPreferred, setSessionsOpen]);
  const showSessionsSidebar = !narrow && sessionsPreferred && (!maximized || maximized === chatArea);

  const chatVisible = narrow ? phoneActive === "chat" : visiblePanels(layout, maximized).includes("chat");
  const chatVisibleRef = useRef(chatVisible);
  chatVisibleRef.current = chatVisible;
  const alerts = useProjectAlerts();
  useEffect(() => {
    setActiveChatView({ project: project.root, chat: chatVisible && chat.current ? chat.current : null });
  }, [project.root, chatVisible, chat.current]);
  useEffect(() => () => setActiveChatView(undefined), []);
  const prefillChat = (text: string) => {
    setStarter({ text, at: Date.now() });
    if (!chatVisible) show("chat");
  };
  // Fix it: prefill the error into the chat composer so the person can review or add context before sending.
  const askToFix = (what: "start" | "crash", error: string) =>
    prefillChat(t(what === "start" ? "game.fixStartPrompt" : "game.fixCrashPrompt", { error }));
  const chatNotice = useMemo(
    () =>
      selectProjectChatNotice({
        project: project.root,
        chatVisible,
        currentChatId: chat.current,
        currentStatus: chat.status,
        currentAttention: chat.attention,
        chats: chat.chats,
        unreadChats: alerts.unreadChats,
      }),
    [project.root, chatVisible, chat.current, chat.status, chat.attention, chat.chats, alerts.unreadChats],
  );
  const openChatNotice = () => {
    if (chatNotice?.chatId && chatNotice.chatId !== chat.current) chat.open(chatNotice.chatId);
    if (!chatVisible) show("chat");
  };
  const chatNoticeLabel = chatNotice
    ? chatNotice.kind === "waiting"
      ? chatNotice.count > 1
        ? t("chat.backgroundWaitingMany", { count: chatNotice.count })
        : t("chat.waitingOnYou")
      : chatNotice.kind === "unread"
        ? chatNotice.count > 1
          ? t("chat.backgroundUnreadMany", { count: chatNotice.count })
          : t("chat.backgroundUnread")
        : chatNotice.background
          ? chatNotice.count > 1
            ? t("chat.backgroundWorkingMany", { count: chatNotice.count })
            : t("chat.backgroundWorking")
          : t("chat.workingNotice")
    : undefined;
  const chatInputNode = (
    <WorkspaceChatInput
      state={chat}
      autoFocus={focusChatOnOpen}
      canvasShown={canvasShown}
      canvasFocusStore={canvasFocusStore}
      picks={{ list: picks, remove: (index) => setPicks((list) => list.filter((_, at) => at !== index)), sent: (sent) => setPicks((list) => list.filter((pick) => !sent.includes(pick))) }}
      asks={{ document: designReference, dropDocument: () => setDesignReference(undefined), quote, attach: attached, style: styleAsked, ...(starter ? { draft: starter } : tried ? { draft: tried } : {}), ...(makingSkill && !chat.current ? { skill: true } : {}) }}
    />
  );

  const views: Record<(typeof BUILT_INS)[number], () => ReactNode> = {
    plugin: () => (
      <Suspense fallback={<Loading />}>
        <PluginBuilder
          client={client}
          state={ownPluginState}
          onOpenPage={(pageId) => show(`page:${pageId}`)}
          onPrompt={prefillChat}
        />
      </Suspense>
    ),
    skill: () => (
      <Suspense fallback={<Loading />}>
        <SkillBuilder
          client={client}
          root={project.root}
          state={ownSkillState}
          onOpenLab={() => show("lab")}
          onPrompt={prefillChat}
          onOpenFile={openFile}
          fileLinks={projectFileLinks}
        />
      </Suspense>
    ),
    lab: () => (
      <Suspense fallback={<Loading />}>
        <SkillLab
          client={client}
          root={project.root}
          studio={ownSkillState.studio}
          onSendFeedback={prefillChat}
          onOpenFile={openFile}
          onOpenGame={() => show("game")}
          onStudioChanged={() => void ownSkillState.reload()}
        />
      </Suspense>
    ),
    chat: () => <ChatPane state={chat} input={chatInputNode} onOpenFile={openFile} fileLinks={projectFileLinks} fileVersions={fileVersions} />,
    game: () => (
      <GamePanel
        title={projectDisplayName(project)}
        preview={activePreview}
        subpage={previewPage?.file}
        onResetSubpage={previewPage ? () => applyPreviewPage(undefined, false) : undefined}
        empty={noPage}
        reloads={reloads}
        size={gameSize}
        error={previewError}
        onRetry={() => void loadPreview()}
        crashes={resolvedGameErrors}
        onCrashClose={() => setGameErrors([])}
        onOpenFile={openCodeFile}
        onFix={askToFix}
        frame={gameFrame}
        picking={picking}
        visible={gamePreviewVisible}
        graphicsLost={webglLostNotice}
        away={playWindowOpen}
        onPlayHere={() => openPlayWindow(true)}
        onShowWindow={() => openPlayWindow(false)}
        onMaker={makerPanel ? () => show(makerPanel) : undefined}
      />
    ),
    canvas: () => (
      <Suspense fallback={<Loading />}>
        <Canvas
          client={client}
          root={project.root}
          phone={narrow}
          files={files}
          knownFiles={knownFiles}
          onFocus={canvasFocusStore.set}
          onOpenProjectModels={projectMenu.openModels}
          onOpenDesign={openInDesign}
          onChanged={loadContents}
          onRenamed={onCanvasRenamed}
          onSaveStyle={() => {
            setStyleAsked((count) => count + 1);
            if (!chatVisible) show("chat");
          }}
        />
      </Suspense>
    ),
    design: () => design.content,
    playtest: () => <PlaytestPanel root={project.root} playtests={playtests} error={playError} playing={playing} visible={playtestShown} onPlaytest={() => void playtestNow()} onAsk={askPlaytest} />,
    assets: () => (
      <AssetsPanel
        root={project.root}
        cover={project.cover}
        icon={project.icon}
        canSetProjectMedia={isGameProject(project)}
        assets={assets}
        jobs={jobs.map((job) => ({ id: job.id, subject: job.subject ?? job.progress?.message ?? t("assets.generating"), startedAt: job.startedAt }))}
        actions={fileActions}
        onChanged={loadContents}
        onAttach={attachToChat}
        importer={assetImport}
      />
    ),
    files: () => (
      <CodePanel
        root={project.root}
        files={files}
        knownFiles={knownFiles}
        folders={folders}
        hidden={hiddenFiles}
        ignored={ignoredFiles}
        truncated={filesTruncated}
        git={git}
        actions={fileActions}
        selected={codeFile}
        openTick={codeOpenTick}
        preferredMode={codeMode}
        openSuffix={codeSuffix}
        explorerCollapsed={codeExplorerCollapsed}
        onToggleExplorer={toggleCodeExplorer}
        onCompactChange={setCodeCompact}
        onSelect={selectCodeFile}
        onOpenFile={openFile}
        fileLinks={projectFileLinks}
        onRefresh={loadContents}
        narrow={narrow}
        visible={filesShown}
        referenced={designReference?.path}
        onReference={handleReference}
        onQuote={handleQuote}
        onOpenInDesign={openInDesign}
      />
    ),
  };
  const toolbars: Partial<Record<PanelId, ReactNode>> = {
    chat: (
      <ChatActions
        state={chat}
        sessionsSidebarOpen={showSessionsSidebar}
        onPinSessionsSidebar={narrow ? undefined : () => setSessionsOpen(true)}
      />
    ),
    canvas: <CanvasModelsButton project={project} />,
    design: design.toolbar,
    assets: (
      <div className="preview-controls">
        <IconButton size="sm" label={t(assetImport.importing ? "assets.importing" : "assets.upload")} disabled={assetImport.importing} onClick={assetImport.pick}>
          {assetImport.importing ? <Spinner size="sm" /> : <Upload size="sm" />}
        </IconButton>
        <IconButton size="sm" label={t("assets.refresh")} onClick={loadAssets}>
          <RefreshCw size="sm" />
        </IconButton>
      </div>
    ),
    // As OhMyGame's code panel: toggle the file list on desktop, open the selected file in its default app, an editor,
    // its folder, or an isolated preview window/tab for HTML files.
    files: (() => {
      const toggleTree =
        !narrow && !codeCompact ? (
          <IconButton size="sm" label={t(codeExplorerCollapsed ? "files.showExplorer" : "files.hideExplorer")} onClick={toggleCodeExplorer}>
            <PanelToggle size="sm" />
          </IconButton>
        ) : null;
      if (!codeFile) return toggleTree ? <div className="preview-controls">{toggleTree}</div> : null;
      const previewSelectedHtml = previewHtmlAction?.(codeFile);
      const isHtmlSelected = isPreviewableHtmlFile(codeFile);
      const openTabOrWindow = () => {
        if (isHtmlSelected && isLocal()) openHtmlInWindow(codeFile, codeSuffix);
        else void open(fileUrl(project.root, codeFile), "_blank", "noreferrer");
      };
      const external = fileActions.local ? (
        <DropdownMenu
          placement="bottom-end"
          items={[
            ...fileActions.openItems({ path: codeFile, folder: false }),
            "separator",
            {
              label: isHtmlSelected ? (inShell() ? t("files.openInWindow") : t("files.openInBrowser")) : t("files.openInTab"),
              icon: <Globe2 size="sm" />,
              onSelect: openTabOrWindow,
            },
          ]}
          trigger={(props) => (
            <IconButton {...props} size="sm" label={t("files.open")}>
              <ExternalLink size="sm" />
            </IconButton>
          )}
        />
      ) : (
        <IconButton size="sm" label={t("files.openInTab")} onClick={openTabOrWindow}>
          <ExternalLink size="sm" />
        </IconButton>
      );
      return (
        <div className="preview-controls">
          {toggleTree}
          {previewSelectedHtml ? (
            <IconButton size="sm" label={t("files.previewInGame")} onClick={previewSelectedHtml}>
              <Play size="sm" />
            </IconButton>
          ) : null}
          {external}
        </div>
      );
    })(),
    game: (
      <div className="preview-controls">
        <GameRecordStatus recording={recording} />
        <IconButton size="sm" className="preview-pick-button" label={picking ? t("game.stopPicking") : t("game.pickElement")} active={picking} disabled={playWindowOpen || (!pickable && !picking)} onClick={() => setPicking((now) => !now)}>
          <MousePointer2 size="sm" />
        </IconButton>
        <IconButton size="sm" label={t("game.playtest")} onClick={askPlaytest}>
          <Running size="sm" />
        </IconButton>
        <IconButton size="sm" label={t("game.reload")} onClick={() => void loadPreview()}>
          <RefreshCw size="sm" />
        </IconButton>
        <DropdownMenu
          placement="bottom-end"
          items={[
            // As OhMyGame's: recording in the More menu, once the game's page can record (its bridge said so).
            ...(pickable && hasActivePreview && recording.status === "idle" ? [{ label: t("gameRecording.start"), icon: <Circle size="sm" />, onSelect: recording.start }] : []),
            ...(activePreview ? [{ label: t("game.openInBrowser"), icon: <ExternalLink size="sm" />, onSelect: () => void open(activePreview, "_blank", "noreferrer") }] : []),
            ...(hasActivePreview && (activePreviewLan || host) ? [{ label: t("game.playOnPhone"), icon: <Smartphone size="sm" />, onSelect: () => setPhoneQrOpen(true) }] : []),
            "separator",
            { heading: t("game.size") },
            ...(Object.keys(GAME_SIZES) as GameSize[]).map((id) => ({ label: t(`game.sizes.${id}`), checked: gameSize === id, radio: true, onSelect: () => setGameSize(id) })),
          ]}
          trigger={(props) => (
            <IconButton {...props} size="sm" label={t("game.more")} disabled={!hasActivePreview}>
              <MoreHorizontal size="sm" />
            </IconButton>
          )}
        />
      </div>
    ),
  };
  // Plugin projects omit Game and Playtest while keeping Design, Canvas, Assets, Code, and companion plugins available in `+`.
  // Skill Studio projects show Skill + Sandbox Lab by default and keep Game/Playtest (backed by sandbox/), Canvas, Assets, Design, and Code available in `+`.
  const PLUGIN_PANELS = new Set<PanelId>(["chat", "plugin", "design", "canvas", "assets", "files"]);
  const SKILL_PANELS = new Set<PanelId>(["chat", "skill", "lab", "game", "playtest", "design", "canvas", "assets", "files"]);
  const ownPluginTitle = validOwnPlugin ? pluginTitle(validOwnPlugin) : projectDisplayName(project);
  const ownSkillPrimary = ownSkillState.studio?.skills[0];
  const ownSkillTitle =
    (ownSkillState.studio && ownSkillState.studio.skills.length > 1 && ownSkillState.studio.collection?.title) ||
    (ownSkillPrimary?.displayName ? wordsIn(ownSkillPrimary.displayName) : "") ||
    ownSkillPrimary?.name ||
    projectDisplayName(project);
  const headerTitle = pluginProject ? ownPluginTitle : skillProject ? ownSkillTitle : projectDisplayName(project);
  useEffect(() => {
    syncWindowMeta(`${headerTitle} — OhMyGame`, projectPath(project));
  }, [headerTitle, project]);
  const ownPluginSlug = validOwnPlugin?.name ?? ownPluginState.lastKnownName ?? project.pluginInfo?.name;
  const ownPluginTarget = ownPluginState.target;
  const ownPluginSandboxClient = useMemo(
    () => (ownPluginTarget?.root ? projectClient(ownPluginTarget.root) : client),
    [ownPluginTarget?.root, client],
  );
  const ownErrorCount = validOwnPlugin?.errorCount ?? 0;
  const ownPageDefs: PanelDef[] = pluginProject
    ? !validOwnPlugin
      ? [...new Set(Object.values(layout).flatMap((area) => area.panels.filter(isOwnPagePanel).map(ownPageId)))].map((id) =>
          ownPagePanel(
            { plugin: ownPluginSlug ?? project.name, id, title: id, icon: project.pluginInfo?.icon },
            () =>
              ownPlugin?.problem !== undefined ? (
                <Empty
                  fill
                  tone="error"
                  title={t("pluginBuilder.broken", { folder: ownPlugin.relative })}
                  description={ownPlugin.problem}
                  action={
                    <Button variant="primary" onClick={() => prefillChat(t("pluginBuilder.fixPrompt", { folder: ownPlugin.relative, details: ownPlugin.problem }))}>
                      {t("pluginBuilder.fixWithAi")}
                    </Button>
                  }
                />
              ) : (
                <Loading />
              ),
          ),
        )
      : ownPages.map((each) => {
          const pageTitle = each.title ? wordsIn(each.title) : ownPluginTitle;
          const widthPreset = previewWidths[each.id] ?? "fit";
          const isProjectPage = each.place === "project";
          const stagePlaceClass = widthPreset === "fit" && (each.place === "home" || each.place === "settings") ? ` is-place-${each.place}` : "";
          const toolbar = (
            <div className="preview-controls">
              <span className="plugin-preview-place">{t(`plugins.place.${each.place}`)}</span>
              {ownErrorCount > 0 ? (
                <Button size="sm" variant="ghost" className="plugin-error-button" icon={<TriangleAlert size="sm" />} onClick={() => setPreviewLogsOpen(true)}>
                  {t("plugins.logsCount", { count: ownErrorCount })}
                </Button>
              ) : null}
              <IconButton
                size="sm"
                label={t("pluginBuilder.refreshPreview")}
                disabled={!validOwnPlugin.linked}
                onClick={() => setPreviewReloads((now) => ({ ...now, [each.id]: (now[each.id] ?? 0) + 1 }))}
              >
                <RefreshCw size="sm" />
              </IconButton>
              <DropdownMenu
                placement="bottom-end"
                items={[
                  { heading: t("pluginBuilder.previewWidth") },
                  ...(["fit", "dock", "narrow"] as const).map((preset) => ({
                    label: t(`pluginBuilder.widths.${preset}`),
                    checked: widthPreset === preset,
                    radio: true,
                    onSelect: () => setPreviewWidths((now) => ({ ...now, [each.id]: preset })),
                  })),
                ]}
                trigger={(props) => (
                  <IconButton {...props} size="sm" label={t("pluginBuilder.previewWidth")}>
                    <MoreHorizontal size="sm" />
                  </IconButton>
                )}
              />
            </div>
          );
          return ownPagePanel(
            { plugin: validOwnPlugin.name, id: each.id, title: pageTitle, icon: validOwnPlugin.icon },
            () =>
              validOwnPlugin.linked ? (
                <div className={`plugin-preview-stage is-${widthPreset}${stagePlaceClass}`}>
                  <div className="plugin-preview-frame">
                    <PluginPanel
                      client={isProjectPage ? ownPluginSandboxClient : client}
                      {...(isProjectPage ? { root: ownPluginTarget?.root ?? project.root, onAttach: attachToChat } : {})}
                      plugin={validOwnPlugin.name}
                      page={each.id}
                      reloadKey={(previewReloads[each.id] ?? 0) + (isProjectPage ? (ownPluginTarget?.revision ?? 0) * 10_000 : 0)}
                      deferProject={project.root}
                      onOpenPage={(targetPage) => {
                        if (targetPage === undefined) {
                          show("plugin");
                          return undefined;
                        }
                        const found = (validOwnPlugin.pages ?? []).find((item) => item.id === targetPage);
                        if (!found) return `${validOwnPlugin.name} has no page ${targetPage}`;
                        show(`page:${found.id}`);
                        return undefined;
                      }}
                    />
                  </div>
                </div>
              ) : (
                <Empty
                  fill
                  title={pageTitle}
                  description={t("pluginBuilder.notInUse")}
                  action={
                    <Button variant="primary" icon={ownPluginState.linking ? <Spinner size="sm" /> : <Play size="sm" />} disabled={ownPluginState.linking} onClick={() => void linkOwnPlugin()}>
                      {t("pluginBuilder.previewInStudio")}
                    </Button>
                  }
                />
              ),
            { toolbar },
          );
        })
    : [];
  const externalPluginPages = (pluginPages ?? Object.values(layout).flatMap((area) => area.panels.filter(isPluginPanel).flatMap((id) => pageOfPanel(id) ?? []))).filter(
    (page) => !pluginProject || page.plugin !== ownPluginSlug,
  );
  const registry: PanelDef[] = [
    ...BUILT_INS.filter((id) => (pluginProject ? PLUGIN_PANELS.has(id) : skillProject ? SKILL_PANELS.has(id) : id !== "plugin" && id !== "skill" && id !== "lab")).map((id) =>
      builtInPanel(id, views[id], {
        toolbar: toolbars[id],
        // Keep Chat (unsent attachments), Canvas (board/undo state), Skill Lab (active A/B runs), and an actively recording Game alive across close/reopen.
        keepMounted: id === "chat" || id === "canvas" || (id === "lab" && skillProject) || (id === "game" && recording.status !== "idle"),
        // Beside the other panels on a phone, the chat is named by what it is, not by its first message.
        ...(id === "chat" && !narrow ? { heading: chatTitle(chat), headingLoading: chat.chats === undefined && !chat.chat } : {}),
        ...(id === "assets" && jobs.length ? { badge: jobs.length } : {}),
      }),
    ),
    ...ownPageDefs,
    ...externalPluginPages.map((page) =>
      pluginPanel(page, () => (
        <PluginPanel
          client={client}
          root={project.root}
          plugin={page.plugin}
          page={page.id}
          onAttach={attachToChat}
          onOpenPage={async (targetPage) => {
            if (targetPage === undefined) {
              navigate(pluginSettingsPath(page.plugin));
              return undefined;
            }
            const found = await findPluginPage(page.plugin, targetPage);
            if (!found) return `${page.plugin} has no page ${targetPage}`;
            if (found.place === "project") {
              show(`plugin:${found.plugin}:${found.id}`);
              return undefined;
            }
            if (found.place === "sidebar") navigate(pluginPagePath(found));
            else if (found.place === "settings") navigate(`/settings/${pluginSection(found)}`);
            else if (found.place === "home") navigate("/");
            return undefined;
          }}
        />
      )),
    ),
  ];
  homes.current = new Map(registry.flatMap((panel) => (panel.home ? [[panel.id, panel.home] as const] : [])));
  const onSelectRailChat = useCallback((id: string) => {
    chatNavRef.current.open(id);
    if (!chatVisibleRef.current) chatNavRef.current.show("chat");
  }, []);
  const onNewRailChat = useCallback(() => {
    chatNavRef.current.startNew();
    if (!chatVisibleRef.current) chatNavRef.current.show("chat");
  }, []);
  const canShare = !pluginProject && !skillProject && noPage !== "taptap-maker";
  const canExport = isGameProject(project);
  const canOpenTerminal = inShell() && !project.missing;
  const openTerminal = projectMenu.openTerminal;
  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;
  const panelCommandsKey = registry.map((panel) => `${panel.id}:${panel.title}`).join("\0");
  const projectCommands = useMemo<Command[]>(() => {
    const chats = chat.chats ?? [];
    const projectFiles = files ?? [];
    return [
      ...registry.map((panel) => ({
        id: `panel-${panel.id}`,
        group: t("commandMenu.panels"),
        label: panel.title,
        keywords: `${panel.id} ${t("commandMenu.keywords.panel")}`,
        icon: panel.icon,
        run: () => showRef.current(panel.id),
      })),
      {
        id: "project-new-chat",
        group: t("commandMenu.chats"),
        label: t("chat.newConversation"),
        keywords: t("commandMenu.keywords.newChat"),
        icon: <MessageSquarePlus size={16} />,
        run: onNewRailChat,
      },
      ...(!narrow
        ? [
            {
              id: "project-toggle-sessions-sidebar",
              group: t("commandMenu.chats"),
              label: t(sessionsPreferred ? "chat.hideSidebarCommand" : "chat.showSidebarCommand"),
              keywords: t("commandMenu.keywords.sessionsSidebar"),
              icon: <PanelToggle size={16} />,
              run: toggleSessionsSidebar,
            },
          ]
        : []),
      ...(chat.current
        ? [
            {
              id: "project-export-chat",
              group: t("commandMenu.chats"),
              label: t("chat.export"),
              keywords: t("commandMenu.keywords.exportChat"),
              icon: <Download size={16} />,
              run: () => {
                const target = currentExportTarget(chat);
                if (target) setExportChatTarget(target);
              },
            },
          ]
        : []),
      ...chats.map((item, index) => ({
        id: `chat-${project.root}-${item.id}`,
        group: t("commandMenu.chats"),
        label: item.title || t("chat.newConversation"),
        subtitle: item.updatedAt ? ago(item.updatedAt) : undefined,
        keywords: item.title ? undefined : t("commandMenu.keywords.newChat"),
        searchOnly: index >= EMPTY_VISIBLE_CHATS,
        icon: <MessageCircle size={16} />,
        run: () => onSelectRailChat(item.id),
      })),
      ...projectFiles.map((file) => {
        const { icon: FileIcon } = fileIcon(file.path);
        return {
          id: `file-${project.root}-${file.path}`,
          group: t("commandMenu.files"),
          label: pathName(file.path),
          subtitle: pathParent(file.path) || undefined,
          keywords: file.path,
          searchOnly: true,
          icon: <FileIcon size={16} />,
          run: () => openFileRef.current(file.path),
        };
      }),
      ...(canOpenTerminal
        ? [
            {
              id: "project-open-terminal",
              group: t("commandMenu.actions"),
              label: t("projectMenu.openTerminal"),
              keywords: "terminal shell console cli bash zsh cmd powershell",
              icon: <Terminal size={16} />,
              run: () => void openTerminal(),
            },
          ]
        : []),
      ...(canShare
        ? [
            {
              id: "project-action-share",
              group: t("commandMenu.actions"),
              label: t("share.toCommunity"),
              keywords: t("commandMenu.keywords.share"),
              icon: <Share2 size={16} />,
              run: () => setPublishOpen(true),
            },
          ]
        : []),
      {
        id: "project-action-settings",
        group: t("commandMenu.actions"),
        label: t("projectMenu.settings"),
        keywords: t("commandMenu.keywords.projectSettings"),
        icon: <SettingsMinimal size={16} />,
        run: projectMenu.openSettings,
      },
      ...(canExport
        ? [
            {
              id: "project-action-export",
              group: t("commandMenu.actions"),
              label: t("projectMenu.export"),
              keywords: t("commandMenu.keywords.export"),
              icon: <Download size={16} />,
              run: projectMenu.openExport,
            },
          ]
        : []),
    ];
  }, [
    panelCommandsKey,
    project.root,
    chat.chats,
    chat.current,
    files,
    canOpenTerminal,
    openTerminal,
    canShare,
    canExport,
    projectMenu.openSettings,
    projectMenu.openExport,
    onSelectRailChat,
    onNewRailChat,
    narrow,
    sessionsPreferred,
    toggleSessionsSidebar,
  ]);
  useCommands(projectCommands);
  useEffect(() => {
    onChatContext({
      root: project.root,
      chats: chat.chats,
      currentChatId: chat.current,
      onSelectChat: onSelectRailChat,
      onNewChat: onNewRailChat,
    });
  }, [onChatContext, project.root, chat.chats, chat.current, onSelectRailChat, onNewRailChat]);
  return (
    <>
      {/* In the desktop shell the title bar: it drags the window, except where it can be pressed. */}
      <header className="project-top" {...(framelessWindow() ? { "data-tauri-drag-region": "deep" } : {})}>
        <div className="project-top-start">
          <div className="project-title-start">
            <div className="project-title-toggle">
              <IconButton size="sm" label={railHidden ? t("sidebar.showRail") : t("sidebar.hideRail")} aria-expanded={!railHidden} onClick={onToggleRail}>
                <PanelToggle size="md" />
              </IconButton>
            </div>
            <div className="project-title-name">
              <DropdownMenu
                items={projectMenu.menu}
                trigger={(props) => (
                  <button {...props} type="button" className="project-name">
                    <span title={headerTitle}>{headerTitle}</span>
                    <ChevronDown size="xs" aria-hidden="true" />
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
            <ProjectPluginsPill projectRoot={project.root} projectPlugins={projectPlugins} onManageAll={projectMenu.openPlugins} />
            {chatNotice && chatNoticeLabel ? (
              <Button
                size="sm"
                variant={chatNotice.kind === "waiting" ? "primary" : "ghost"}
                className="project-chat-pill"
                title={chatNotice.title || undefined}
                onClick={openChatNotice}
              >
                <span
                  className={`project-chat-dot${chatNotice.kind === "waiting" ? " is-attention" : chatNotice.kind === "unread" ? " is-unread" : ""}`}
                  aria-hidden="true"
                />
                {chatNoticeLabel}
              </Button>
            ) : null}
            {!pluginProject && (!noPage || hasActivePreview) && (
              <span className="project-top-play">
                {inShell() ? (
                  <IconButton size="sm" active={playWindowOpen} disabled={!activePreview} label={playWindowOpen ? t("game.returnToWindow") : t("game.playInWindow")} onClick={() => openPlayWindow(false)}>
                    <Play size="sm" />
                  </IconButton>
                ) : activePreview ? (
                  <a className="ui-icon-button ui-icon-button-sm" href={activePreview} target="_blank" rel="noreferrer" aria-label={t("game.openInBrowser")} title={t("game.openInBrowser")}>
                    <Play size="sm" />
                  </a>
                ) : (
                  <IconButton size="sm" disabled label={t("game.openInBrowser")}>
                    <Play size="sm" />
                  </IconButton>
                )}
              </span>
            )}
            {/* Plugin and Skill Studio projects publish from their own panels; TapTap Maker games publish on Maker. */}
            {pluginProject || skillProject || noPage === "taptap-maker" ? null : (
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
      {fileActions.dialogs}
      {fileDialog}
      {previewLogsOpen && validOwnPlugin ? (
        <PluginLogsDialog
          client={client}
          plugin={validOwnPlugin.name}
          title={ownPluginTitle}
          targetRoot={ownPluginTarget?.root}
          onClose={() => setPreviewLogsOpen(false)}
          onFixWithAi={prefillChat}
          onChanged={() => void ownPluginState.reload()}
        />
      ) : null}
      {phoneQrOpen ? <PhonePreviewQrDialog url={activePreviewLan} onRefreshPreview={refreshPreviewLan} onClose={() => setPhoneQrOpen(false)} /> : null}
      {publishOpen ? (
        <Suspense fallback={null}>
          <LazyPublishDialog client={client} root={project.root} onClose={() => setPublishOpen(false)} />
        </Suspense>
      ) : null}
      <div className="project-body">
        <div className={`project-workspace${showSessionsSidebar ? " has-sessions" : ""}`}>
          {showSessionsSidebar ? (
            <ChatSessionsSidebar
              state={chat}
              width={sessionsWidth}
              onWidthChange={setSessionsWidth}
              onSelectChat={onSelectRailChat}
              onNewChat={onNewRailChat}
              onClose={() => setSessionsOpen(false)}
            />
          ) : null}
          <Dock
            project={project.root}
            layout={layout}
            panels={registry}
            onChange={changeLayout}
            onReset={() => changeLayout(defaultLayout(pluginProject ? "plugin" : skillProject ? "skill" : front, pluginProject ? ownPageIds : []))}
            maximized={maximized}
            onMaximize={setMaximized}
            phone={narrow}
            phoneActive={phoneActive}
            onPhoneSelect={setPhoneActive}
            starredPlugins={projectPlugins.starred}
            onToggleStar={projectPlugins.toggleStar}
          />
        </div>
        {exportChatTarget ? (
          <ChatExportDialog
            target={exportChatTarget}
            exportChat={(format, scope, includeFolded) => chat.exportChat(exportChatTarget.id, format, scope, includeFolded)}
            onClose={() => setExportChatTarget(undefined)}
          />
        ) : null}
      </div>
    </>
  );
}

/** Isolates canvas focus updates to ChatInput so selecting nodes on the canvas never re-renders Workspace. */
function WorkspaceChatInput({
  canvasShown,
  canvasFocusStore,
  ...props
}: Omit<Parameters<typeof ChatInput>[0], "focus"> & {
  canvasShown: boolean;
  canvasFocusStore: ExternalStore<CanvasFocus | undefined>;
}) {
  const canvasFocus = useSyncExternalStore(canvasFocusStore.subscribe, () => (canvasShown ? canvasFocusStore.get() : undefined));
  return <ChatInput {...props} focus={canvasFocus} />;
}

/** The collapsed sidebar: in a game project it switches games; in a plugin or skill studio it returns to its Mine tab and switches workspaces of the same kind. */
function Rail({ current, projects, chatContext }: { current: ProjectInfo; projects: ProjectInfo[]; chatContext?: ProjectNavChatContext }) {
  const [creating, setCreating] = useState(false);
  const [brandMenu, setBrandMenu] = useState<{ x: number; y: number }>();
  const kind = projectKind(current);
  const isPlugin = kind === "plugin";
  const isSkill = kind === "skill";
  const isStudio = isPlugin || isSkill;
  const items = useMemo(() => projects.filter((project) => !project.missing && projectKind(project) === kind), [projects, kind]);
  const backHref = isPlugin ? "/plugins?tab=mine" : isSkill ? "/skills?tab=mine" : "/";
  const backLabel = isPlugin ? t("plugins.backToPlugins") : isSkill ? t("skills.backToSkills") : t("sidebar.brandHome");
  const newLabel = isPlugin ? t("plugins.createWithAi") : isSkill ? t("skills.createWithAi") : t("sidebar.newProject");
  const createStudio = async () => {
    if (creating) return;
    setCreating(true);
    try {
      await startProject(isPlugin ? "plugin" : "skill", projects);
    } finally {
      setCreating(false);
    }
  };
  const brandMenuItems: MenuEntry[] = (() => {
    if (!brandMenu) return [];
    const live = projects.filter((project) => !project.missing);
    const recent = recentWorkspaceRoots();
    const spaceDefs: { kind: "game" | "skill" | "plugin"; label: string; icon: ReactNode }[] = [
      { kind: "game", label: t("sidebar.spaceGames"), icon: <Gamepad2 size="sm" /> },
      { kind: "skill", label: t("sidebar.skills"), icon: <SkillMark size="sm" /> },
      { kind: "plugin", label: t("sidebar.plugins"), icon: <Plug size="sm" /> },
    ];
    const spaceItems: MenuEntry[] = [];
    for (const def of spaceDefs) {
      if (def.kind === kind) continue;
      const target = latestWorkspace(
        live.filter((project) => projectKind(project) === def.kind),
        recent,
      );
      if (!target) continue;
      const dest = projectPath(target);
      spaceItems.push({
        label: def.label,
        icon: def.icon,
        onSelect: (event) => {
          if (event?.metaKey || event?.ctrlKey) void openInNewWindow(dest);
          else navigate(dest);
        },
      });
    }
    const footerItems: MenuEntry[] = [];
    if (isStudio) {
      footerItems.push({
        label: t("sidebar.home"),
        icon: <House size="sm" />,
        onSelect: (event) => {
          if (event?.metaKey || event?.ctrlKey) void openInNewWindow("/?home=1", { forceNew: true });
          else navigate("/");
        },
      });
    }
    footerItems.push({
      label: t("sidebar.newWindow"),
      icon: <WindowFrame size="sm" />,
      onSelect: () => void openInNewWindow("/?home=1", { forceNew: true }),
    });
    return [...spaceItems, ...(spaceItems.length && footerItems.length ? (["separator"] as const) : []), ...footerItems];
  })();
  return (
    <nav className="sidebar project-rail" aria-label={t("sidebar.projectNavigation")}>
      {/* The rail's corner of the title bar, under the macOS window controls; elsewhere the logo below takes it. */}
      {macWindow() ? <div className="sidebar-titlebar" data-tauri-drag-region="deep" /> : null}
      <div className="sidebar-head" {...(windowsWindow() ? { "data-tauri-drag-region": "deep" } : {})}>
        <a
          href={backHref}
          className={`sidebar-brand${isStudio ? " sidebar-studio-back" : ""}`}
          aria-label={backLabel}
          title={backLabel}
          onClick={(event) => follow(event, backHref)}
          onContextMenu={(event) => {
            event.preventDefault();
            setBrandMenu({ x: event.clientX, y: event.clientY });
          }}
        >
          {isStudio ? (
            <span className="sidebar-studio-back-tile" aria-hidden="true">
              <span className="sidebar-studio-back-glyph is-context">
                {isPlugin ? <Plug size="md" /> : <SkillMark size="md" />}
              </span>
              <span className="sidebar-studio-back-glyph is-arrow">
                <ArrowLeft size="md" />
              </span>
            </span>
          ) : (
            <BrandLogo seasonal size={windowsWindow() ? 24 : 32} />
          )}
        </a>
      </div>
      <div className="sidebar-group sidebar-recent">
        <ProjectNavList items={items} variant="rail" activeRoot={current.root} chatContext={chatContext} />
        <Tooltip content={newLabel} placement="right-start">
          <button
            type="button"
            className="sidebar-app sidebar-app-new"
            disabled={creating}
            aria-label={newLabel}
            onClick={() => (isStudio ? void createStudio() : openNewGame())}
          >
            {creating ? <Spinner size="md" /> : <CirclePlus size="md" />}
          </button>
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
          <AccountMenu avatarSize={28} iconOnly />
        </div>
      </div>
      <MenuAtPoint point={brandMenu} items={brandMenuItems} onClose={() => setBrandMenu(undefined)} />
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

/** One entry in a media viewer gallery (path + optional details rendered below the viewer footer). */
export interface MediaItem {
  path: string;
  details?: ReactNode;
}

export type OpenFile = (path: string, details?: ReactNode, gallery?: readonly MediaItem[]) => void;

/**
 * Opens a file: a picture, a sound, a model or a video in its viewer (a video where it can be trimmed, a picture where
 * it can be cropped), `details` under it, and optional `gallery` for prev/next navigation; the rest in a tab of their
 * own. `onMade`: the viewer saved new files.
 */
export function useOpenFile(
  root: string,
  onMade?: () => void,
  options?: { onOpenCode?: (path: string) => void; editable?: boolean; fileVersions?: ReadonlyMap<string, string> },
): [OpenFile, ReactNode] {
  const onOpenCode = options?.onOpenCode;
  const editable = options?.editable ?? true;
  const fileVersions = options?.fileVersions;
  const [shown, setShown] = useState<{ items: MediaItem[]; index: number }>();
  const toast = useToast();
  const openFile = useCallback<OpenFile>(
    (path, details, gallery) => {
      if (!isPreviewableMedia(path)) {
        if (onOpenCode) onOpenCode(path);
        else open(fileUrl(root, path), "_blank");
        return;
      }
      if (gallery?.length) {
        const items = gallery.filter((item) => isPreviewableMedia(item.path));
        const index = items.findIndex((item) => item.path === path);
        if (index >= 0) {
          setShown({ items, index });
          return;
        }
      }
      setShown({ items: [{ path, details }], index: 0 });
    },
    [root, onOpenCode],
  );
  if (!shown) return [openFile, null];
  const current = shown.items[shown.index];
  if (!current) return [openFile, null];
  const { path, details } = current;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const close = () => setShown(undefined);
  const nav: DialogNav | undefined =
    shown.items.length > 1
      ? {
          index: shown.index,
          total: shown.items.length,
          onPrev: shown.index > 0 ? () => setShown((prev) => (prev && prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev)) : undefined,
          onNext: shown.index < shown.items.length - 1 ? () => setShown((prev) => (prev && prev.index < prev.items.length - 1 ? { ...prev, index: prev.index + 1 } : prev)) : undefined,
        }
      : undefined;
  const made = (paths: string[]) => {
    close();
    onMade?.();
    toast({ title: paths.length === 1 ? t("assets.saved", { path: paths[0]! }) : t("assets.made", { count: paths.length }) });
  };
  const kind = MEDIA[extensionOf(path)];
  const version = fileVersions?.get(path);
  const dialog = viewable(path) ? (
    editable ? (
      <ModelWithToolsDialog root={root} path={path} version={version} name={name} details={details} nav={nav} onClose={close} onSaved={made} />
    ) : (
      <ModelDialog url={fileUrl(root, path, version)} name={name} root={root} path={path} editable={false} details={details} nav={nav} onClose={close} />
    )
  ) : kind === "video" ? (
    <Suspense fallback={null}>
      {editable ? (
        <VideoWithToolsDialog root={root} path={path} version={version} details={details} nav={nav} onClose={close} onSaved={made} />
      ) : (
        <VideoDialog root={root} path={path} version={version} editable={false} details={details} nav={nav} onClose={close} />
      )}
    </Suspense>
  ) : kind === "image" ? (
    editable ? (
      <PictureDialog root={root} path={path} version={version} details={details} nav={nav} onClose={close} onSaved={made} />
    ) : (
      <ImageDialog root={root} path={path} version={version} editable={false} details={details} nav={nav} onClose={close} />
    )
  ) : (
    <AudioDialog root={root} path={path} version={version} details={details} nav={nav} onClose={close} />
  );
  return [openFile, dialog];
}

/** A project picture in the viewer, with the tools there are for pictures. */
function PictureDialog(props: { root: string; path: string; version?: string; details: ReactNode; nav?: DialogNav; onClose: () => void; onSaved: (paths: string[]) => void }) {
  const tools = useMediaTools(props.root);
  return <ImageDialog {...props} tools={tools.filter((tool) => tool.media.includes("image"))} />;
}

/** A project video in the viewer, with the tools there are for videos. */
function VideoWithToolsDialog(props: { root: string; path: string; version?: string; details: ReactNode; nav?: DialogNav; onClose: () => void; onSaved: (paths: string[]) => void }) {
  const tools = useMediaTools(props.root);
  return <VideoDialog {...props} tools={tools.filter((tool) => tool.media.includes("video"))} />;
}

/** A project 3D model in the viewer, with the tools there are for 3D models. */
function ModelWithToolsDialog({ version, ...props }: { root: string; path: string; version?: string; name: string; details: ReactNode; nav?: DialogNav; onClose: () => void; onSaved: (paths: string[]) => void }) {
  const tools = useMediaTools(props.root);
  return <ModelDialog {...props} url={fileUrl(props.root, props.path, version)} tools={tools.filter((tool) => tool.media.includes("3d"))} />;
}

interface PairedDevice {
  id: string;
  name: string;
}

interface PairingOffer {
  url: string;
  code: string;
  expiresAt: string;
  baselineCount: number;
}

/** Local network QR code, phone pairing, and paired-device management for playing the current preview on a phone. */
function PhonePreviewQrDialog({ url, onRefreshPreview, onClose }: { url: string | undefined; onRefreshPreview: () => Promise<void>; onClose: () => void }) {
  const local = useCanManageHost();
  const { copied, copy } = useCopied();
  const { copied: codeCopied, copy: copyCode } = useCopied();
  const [devices, setDevices] = useState<PairedDevice[] | undefined>(local ? undefined : []);
  const [pairing, setPairing] = useState<PairingOffer>();
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState<"pairing" | "refreshing" | string>();
  const [error, setError] = useState<string>();
  const pairingRef = useRef<PairingOffer>(undefined);
  pairingRef.current = pairing;
  const urlRef = useRef(url);
  urlRef.current = url;
  const mountedRef = useRef(true);
  const refreshSeq = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshSeq.current++;
    };
  }, []);

  const refresh = useCallback(
    async (forcePreview = false) => {
      if (!local) return;
      const seq = ++refreshSeq.current;
      try {
        const result = await engine.run("device_list", {});
        if (!mountedRef.current || seq !== refreshSeq.current) return;
        const data = result.data as { devices: PairedDevice[]; url?: string };
        setDevices(data.devices);
        setError(undefined);
        const current = pairingRef.current;
        const justPaired = Boolean(current && data.devices.length > current.baselineCount);
        if (justPaired) {
          setPairing(undefined);
          setExpired(false);
        }
        if (forcePreview || (!urlRef.current && data.devices.length > 0 && Boolean(data.url))) void onRefreshPreview();
      } catch (cause) {
        if (!mountedRef.current || seq !== refreshSeq.current) return;
        setDevices((prev) => prev ?? []);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [local, onRefreshPreview],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!local) return;
    return onNewEvents((event) => {
      if (event.type === "devices.changed") void refresh();
    });
  }, [local, refresh]);

  useEffect(() => {
    if (!pairing) {
      setExpired(false);
      return;
    }
    const remaining = Date.parse(pairing.expiresAt) - Date.now();
    if (remaining <= 0) {
      setExpired(true);
      return;
    }
    setExpired(false);
    const timer = window.setTimeout(() => setExpired(true), remaining);
    return () => clearTimeout(timer);
  }, [pairing]);

  const startPair = async () => {
    setBusy("pairing");
    setError(undefined);
    try {
      const result = await engine.run("pair", {});
      if (!mountedRef.current) return;
      const data = result.data as { url: string; code: string; expiresAt: string };
      setPairing({ ...data, baselineCount: devices?.length ?? 0 });
      setExpired(false);
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current) setBusy(undefined);
    }
  };

  const removeDevice = async (device: PairedDevice) => {
    setBusy(device.id);
    setError(undefined);
    try {
      await engine.run("device_unpair", { device: device.id });
      if (!mountedRef.current) return;
      await refresh();
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current) setBusy(undefined);
    }
  };

  const retryNetwork = async () => {
    setBusy("refreshing");
    setError(undefined);
    await refresh(true);
    if (mountedRef.current) setBusy(undefined);
  };

  const hasDevices = (devices?.length ?? 0) > 0;
  const showPlayQr = !pairing && Boolean(url) && (!local || hasDevices);
  const manualPairUrl = pairing ? pairing.url.split("#")[0]! : "";
  const description = pairing
    ? t("game.playOnPhonePairingHint")
    : showPlayQr
      ? t("game.playOnPhoneHint")
      : devices === undefined
        ? t("game.playOnPhoneHint")
        : hasDevices
          ? t("game.playOnPhoneNoLan")
          : t("game.playOnPhoneSetupHint");

  return (
    <Dialog open size="sm" title={t("game.playOnPhone")} description={description} onClose={onClose}>
      <div className="community-share">
        {pairing ? (
          <>
            <div className={`share-qr${expired ? " is-expired" : ""}`}>
              <Suspense fallback={<Skeleton width={148} height={148} radius={8} />}>
                <LazyQr text={pairing.url} size={148} />
              </Suspense>
            </div>
            <p className="phone-preview-note">{t("game.playOnPhonePairManual", { url: manualPairUrl })}</p>
            <Input
              readOnly
              value={pairing.code}
              className="phone-preview-code"
              aria-label={t("gate.code")}
              onFocus={(event) => event.currentTarget.select()}
              suffix={
                <IconButton size="sm" label={codeCopied ? t("game.playOnPhoneCodeCopied") : t("game.playOnPhoneCopyCode")} onClick={() => void copyCode(pairing.code)}>
                  {codeCopied ? <Check size="sm" /> : <Copy size="sm" />}
                </IconButton>
              }
            />
            {expired ? (
              <p className="community-share-error" role="alert">
                {t("game.playOnPhoneCodeExpired")}
              </p>
            ) : null}
            <div className="phone-preview-actions">
              {hasDevices ? (
                <Button size="sm" variant="ghost" onClick={() => setPairing(undefined)}>
                  {t("common.back")}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={expired ? "primary" : "secondary"}
                disabled={busy === "pairing"}
                icon={busy === "pairing" ? <Spinner size="sm" aria-hidden="true" /> : <RefreshCw size="sm" />}
                onClick={() => void startPair()}
              >
                {t("game.playOnPhoneNewCode")}
              </Button>
            </div>
          </>
        ) : showPlayQr && url ? (
          <>
            <Input
              readOnly
              value={url}
              aria-label={t("share.link")}
              onFocus={(event) => event.currentTarget.select()}
              suffix={
                <IconButton size="sm" label={copied ? t("share.linkCopied") : t("share.copyLink")} onClick={() => void copy(url)}>
                  {copied ? <Check size="sm" /> : <Copy size="sm" />}
                </IconButton>
              }
            />
            <div className="share-qr">
              <Suspense fallback={<Skeleton width={148} height={148} radius={8} />}>
                <LazyQr text={url} size={148} />
              </Suspense>
            </div>
          </>
        ) : devices === undefined ? (
          <>
            <Skeleton width="100%" height={36} radius={8} />
            <div className="share-qr">
              <Skeleton width={148} height={148} radius={8} />
            </div>
          </>
        ) : hasDevices ? (
          <Button
            variant="primary"
            disabled={busy === "refreshing"}
            icon={busy === "refreshing" ? <Spinner size="sm" aria-hidden="true" /> : <RefreshCw size="sm" />}
            onClick={() => void retryNetwork()}
          >
            {t("common.retry")}
          </Button>
        ) : (
          <Button
            variant="primary"
            disabled={busy === "pairing"}
            icon={busy === "pairing" ? <Spinner size="sm" aria-hidden="true" /> : <Smartphone size="sm" />}
            onClick={() => void startPair()}
          >
            {t("game.playOnPhonePair")}
          </Button>
        )}
        {error ? (
          <p className="community-share-error" role="alert">
            {error}
          </p>
        ) : null}
        {local && !pairing && devices && devices.length > 0 ? (
          <div className="phone-preview-devices">
            <div className="phone-preview-devices-head">
              <span>{t("game.playOnPhoneDevices")}</span>
              <Button size="sm" variant="ghost" disabled={busy === "pairing"} onClick={() => void startPair()}>
                {t("game.playOnPhonePairAnother")}
              </Button>
            </div>
            <ul className="phone-preview-device-list">
              {devices.map((device) => (
                <li key={device.id} className="phone-preview-device">
                  <Smartphone size="sm" aria-hidden="true" />
                  <span title={device.name}>{device.name}</span>
                  <IconButton
                    size="sm"
                    label={t("game.playOnPhoneRemoveDevice", { name: device.name })}
                    disabled={busy === device.id}
                    onClick={() => void removeDevice(device)}
                  >
                    {busy === device.id ? <Spinner size="sm" aria-hidden="true" /> : <X size="sm" />}
                  </IconButton>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

