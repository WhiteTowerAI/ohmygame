// The project page's Code panel: the file tree, a file's view and its Git changes.
import type { ProjectChangedEvent } from "@omg/protocol";
import { type CSSProperties, lazy, type ReactNode, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { HighlightedCode } from "../highlighted-code.tsx";
import { inShell } from "../appearance.ts";
import { keepWindowChoice, useWindowChoice } from "../choices.ts";
import { download } from "../download.ts";
import { fileUrl, fileVersion, isLocal, onNewEvents, onResync, projectClient } from "../engine.ts";
import { GAME_IFRAME_ALLOW, GAME_IFRAME_SANDBOX } from "../game-frame.ts";
import { t } from "../i18n.ts";
import { useVirtualRows } from "../list-window.tsx";
import type { ProjectFileLinkController } from "../markdown.tsx";
import { openStandaloneWindow } from "../native-game.tsx";
import { appendDocumentSuffix, isPreviewableHtmlFile, pathName } from "../paths.ts";
import {
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FileDocument,
  FilePlain,
  FileStyle,
  Globe2,
  Music2,
  Folder,
  FolderOpen,
  Image,
  MoreHorizontal,
  Search,
  RefreshCw,
  type IconComponent,
} from "../icons.ts";
import { fileProtection, type FileTarget, useFileActions } from "./code-actions.tsx";
import { ChangeCounts, DiffHunks, type FileDiff } from "../diff-view.tsx";
import { Button, DropdownMenu, Empty, IconButton, Loading, MenuAtPoint, type MenuEntry, SegmentedControl, useToast } from "../ui/index.ts";
import { AudioPlayer } from "../audio-player.tsx";
import { ImageFileView } from "../image-viewer.tsx";
import { ModelFileView, viewable } from "./model-view.tsx";
import { CodeMarkdownView, type DesignReference, isMarkdownFile } from "./design.tsx";
import type { OpenFile, ProjectFile } from "./project.tsx";
import { affectedLazyDirs, fileChangeTouchesPath, hasPathPrefix, reconcileSelectedPath } from "./project-refresh.ts";

const VideoFileView = lazy(async () => ({ default: (await import("../video-trimmer.tsx")).VideoFileView }));

export interface HiddenEntry {
  path: string;
  folder: boolean;
}

interface LoadedDir {
  files: ProjectFile[];
  folders: string[];
  truncated: boolean;
}

interface FolderNode {
  path: string;
  folders: Map<string, FolderNode>;
  files: ProjectFile[];
}

const SHOW_HIDDEN_KEY = "ohmygame:code-show-hidden";
export const EXPLORER_COLLAPSED_KEY = "ohmygame:code-explorer-collapsed";
const EMPTY_HIDDEN: HiddenEntry[] = [];
const EMPTY_IGNORED: string[] = [];

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export const extensionOf = (path: string) => path.slice(path.lastIndexOf(".") + 1).toLowerCase();

export const MEDIA: Record<string, "image" | "audio" | "video"> = { png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image", svg: "image", avif: "image", ico: "image", mp3: "audio", ogg: "audio", wav: "audio", m4a: "audio", mp4: "video", webm: "video", mov: "video" };

/** Whether a project file opens in a media viewer modal (image, audio, video, or 3D model). */
export const isPreviewableMedia = (path: string) => Boolean(viewable(path) || MEDIA[extensionOf(path)]);

/** What the viewer reads at most; more shows "(truncated)". */
const TEXT_LIMIT = 512 * 1024;

/** Decodes a text file preview cleanly, holding back an incomplete trailing UTF-8 sequence when truncated. */
export function decodeTextPreview(
  bytes: Uint8Array,
  truncated: boolean,
  limit = TEXT_LIMIT,
): { content: string; truncated: boolean; binary: boolean } {
  const isTruncated = truncated || bytes.length > limit;
  const slice = bytes.length > limit ? bytes.subarray(0, limit) : bytes;
  const binary = slice.subarray(0, 8000).includes(0);
  if (binary) return { content: "", truncated: isTruncated, binary: true };
  // `{ stream: isTruncated }` buffers any partial multi-byte character cut at the byte limit instead of emitting U+FFFD.
  const content = new TextDecoder("utf-8").decode(slice, { stream: isTruncated });
  return { content, truncated: isTruncated, binary: false };
}
/** Fixed height of a row in `.file-tree` (matches `.file-tree-row` in `app.css`). */
const TREE_ROW_HEIGHT = 24;

/** A file's icon from its extension, tinted with the kind of file it is, as OhMyGame's code panel. Whole class names: the
 * style copy keeps the classes the code names. */
export function fileIcon(name: string): { icon: IconComponent; tone: string } {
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
export function CodePanel({
  root,
  files,
  knownFiles,
  folders,
  hidden = EMPTY_HIDDEN,
  ignored = EMPTY_IGNORED,
  truncated = false,
  git,
  actions,
  selected,
  openTick = 0,
  preferredMode = "code",
  openSuffix,
  explorerCollapsed = false,
  onToggleExplorer,
  onCompactChange,
  onSelect,
  onOpenFile,
  fileLinks,
  onRefresh,
  narrow,
  visible = true,
  referenced,
  onReference,
  onQuote,
  onOpenInDesign,
}: {
  root: string;
  files: ProjectFile[] | undefined;
  knownFiles?: ReadonlySet<string>;
  folders: string[];
  hidden?: HiddenEntry[];
  ignored?: string[];
  truncated?: boolean;
  git: GitState | undefined;
  actions: ReturnType<typeof useFileActions>;
  selected: string | undefined;
  openTick?: number;
  preferredMode?: "preview" | "code";
  openSuffix?: string;
  explorerCollapsed?: boolean;
  onToggleExplorer?: () => void;
  onCompactChange?: (compact: boolean) => void;
  onSelect: (path: string | undefined) => void;
  onOpenFile?: OpenFile;
  fileLinks?: ProjectFileLinkController;
  onRefresh: () => void;
  narrow: boolean;
  visible?: boolean;
  referenced?: string;
  onReference?: (document: DesignReference | undefined) => void;
  onQuote?: (text: string) => void;
  onOpenInDesign?: (path: string) => void;
}) {
  const client = useMemo(() => projectClient(root), [root]);
  const ownKnownFiles = useMemo(() => (knownFiles || !files ? undefined : new Set(files.map((item) => item.path))), [knownFiles, files]);
  const fileSet = knownFiles ?? ownKnownFiles;
  const showHidden = useWindowChoice(SHOW_HIDDEN_KEY) === "1";
  const toggleShowHidden = useCallback(() => keepWindowChoice(SHOW_HIDDEN_KEY, showHidden ? null : "1"), [showHidden]);
  const [filter, setFilter] = useState("");
  // As OhMyGame's: in a Git repository, the files or what changed since the last commit.
  const [view, setView] = useState<"files" | "changes">("files");
  const [changePath, setChangePath] = useState<string>();
  const changes = git && "available" in git && git.available ? git.changes : undefined;
  const changing = view === "changes" && !!changes;
  const changed = useMemo(() => new Map((changes ?? []).map((item) => [item.path, item.change])), [changes]);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number; target?: FileTarget }>();
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [activePath, setActivePath] = useState<string | undefined>(selected);
  const [loadedDirs, setLoadedDirs] = useState<Map<string, LoadedDir>>(() => new Map());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const dirSeq = useRef(0);
  const failedDirs = useRef<Set<string>>(new Set());
  const treeId = useId();
  const pendingScroll = useRef<string | undefined>(undefined);
  const hiddenSet = useMemo(() => new Set(hidden.map((entry) => entry.path)), [hidden]);
  const ignoredSet = useMemo(() => new Set(ignored), [ignored]);
  // Hidden folders and every subfolder discovered beneath them load one level at a time on expand.
  const lazyFolders = useMemo(() => {
    const set = new Set<string>();
    for (const entry of hidden) if (entry.folder) set.add(entry.path);
    for (const [dir, data] of loadedDirs) {
      if (!hasPathPrefix(dir, hiddenSet)) continue;
      for (const folder of data.folders) set.add(folder);
    }
    return set;
  }, [hidden, hiddenSet, loadedDirs]);
  const loadDir = useCallback(
    (dir: string) => {
      const seq = dirSeq.current;
      failedDirs.current.delete(dir);
      setLoadingDirs((current) => (current.has(dir) ? current : new Set([...current, dir])));
      void client
        .run("project_files", { dir })
        .then(
          (result) => {
            if (seq !== dirSeq.current) return;
            const data = result.data as { files?: ProjectFile[]; folders?: string[]; truncated?: boolean };
            setLoadedDirs((current) => {
              const next = new Map(current);
              next.set(dir, { files: data.files ?? [], folders: data.folders ?? [], truncated: Boolean(data.truncated) });
              return next;
            });
          },
          () => {
            if (seq !== dirSeq.current) return;
            failedDirs.current.add(dir);
          },
        )
        .finally(() => {
          if (seq !== dirSeq.current) return;
          setLoadingDirs((current) => {
            if (!current.has(dir)) return current;
            const next = new Set(current);
            next.delete(dir);
            return next;
          });
        });
    },
    [client],
  );
  useEffect(() => () => {
    dirSeq.current++;
  }, []);
  useEffect(() => {
    if (!showHidden) return;
    for (const dir of open) {
      if (lazyFolders.has(dir) && !loadedDirs.has(dir) && !loadingDirs.has(dir) && !failedDirs.current.has(dir)) {
        loadDir(dir);
      }
    }
  }, [showHidden, open, lazyFolders, loadedDirs, loadingDirs, loadDir]);
  // Reload only expanded lazy directories affected by a `project.changed` batch (or all of them on manual refresh / resync / truncated batch).
  const [manualRefresh, setManualRefresh] = useState(0);
  const openRef = useRef(open);
  openRef.current = open;
  const lazyFoldersRef = useRef(lazyFolders);
  lazyFoldersRef.current = lazyFolders;
  useEffect(() => {
    if (!showHidden) return;
    const reloadAll = () => {
      for (const dir of affectedLazyDirs(openRef.current, lazyFoldersRef.current, { truncated: true })) loadDir(dir);
    };
    const stopEvents = onNewEvents((event) => {
      if (event.type !== "project.changed") return;
      const changed = event.data as ProjectChangedEvent;
      if (changed.project !== root) return;
      for (const dir of affectedLazyDirs(openRef.current, lazyFoldersRef.current, changed)) loadDir(dir);
    });
    const stopResync = onResync(reloadAll);
    return () => {
      stopEvents();
      stopResync();
    };
  }, [root, showHidden, loadDir]);
  const handleRefresh = useCallback(() => {
    dirSeq.current++;
    failedDirs.current.clear();
    setLoadingDirs(new Set());
    if (showHidden) {
      for (const dir of affectedLazyDirs(openRef.current, lazyFoldersRef.current, { truncated: true })) loadDir(dir);
    }
    setManualRefresh((count) => count + 1);
    onRefresh();
  }, [loadDir, onRefresh, showHidden]);
  // A file picked from elsewhere, such as a link in chat or Markdown, shows in the tree.
  useEffect(() => {
    if (!selected) return;
    setView("files");
    setActivePath(selected);
    pendingScroll.current = selected;
    if (!selected.includes("/")) return;
    const parts = selected.split("/").slice(0, -1);
    setOpen((current) => new Set([...current, ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))]));
  }, [selected, openTick]);
  // Reconcile newly created hidden roots or stale expanded hidden dirs once per open (ProjectWatch ignores `dist`, `.git`, etc.).
  const reconciled = useRef<{ key: string; root: boolean; dirs: Set<string> }>({ key: "", root: false, dirs: new Set() });
  useEffect(() => {
    if (!selected || !fileSet) return;
    const key = `${selected}\0${openTick}`;
    if (reconciled.current.key !== key) reconciled.current = { key, root: false, dirs: new Set() };
    const { needsRootRefresh, staleDir } = reconcileSelectedPath(selected, fileSet, hiddenSet, loadedDirs);
    if (needsRootRefresh) {
      if (reconciled.current.root) return;
      reconciled.current.root = true;
      onRefresh();
      return;
    }
    if (showHidden && staleDir && !loadingDirs.has(staleDir) && !reconciled.current.dirs.has(staleDir)) {
      reconciled.current.dirs.add(staleDir);
      loadDir(staleDir);
    }
  }, [selected, openTick, fileSet, hiddenSet, loadedDirs, loadingDirs, showHidden, onRefresh, loadDir]);
  const [width, setWidth] = useState(240);
  const [compactPane, setCompactPane] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const resizing = useRef<{ x: number; start: number; max: number; width: number } | null>(null);
  useEffect(
    () => () => {
      box.current?.style.removeProperty("--drag-file-explorer-width");
    },
    [],
  );
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const w = element.clientWidth;
        if (w > 0) setCompactPane(w < 520);
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [Boolean(files)]);
  const loadedFileMap = useMemo(() => {
    const map = new Map<string, ProjectFile>();
    for (const [dir, data] of loadedDirs) {
      if (!hasPathPrefix(dir, hiddenSet)) continue;
      for (const item of data.files) map.set(item.path, item);
    }
    return map;
  }, [loadedDirs, hiddenSet]);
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
    const seenFiles = new Set<string>();
    const addFile = (item: ProjectFile) => {
      if (seenFiles.has(item.path)) return;
      seenFiles.add(item.path);
      folderOf(item.path.split("/").slice(0, -1)).files.push(item);
    };
    // Empty folders show too, so a new one has somewhere to be.
    for (const path of folders) folderOf(path.split("/"));
    for (const item of files ?? []) addFile(item);
    if (showHidden) {
      for (const entry of hidden) {
        if (entry.folder) folderOf(entry.path.split("/"));
        else addFile({ path: entry.path, size: 0 });
      }
      for (const [dir, data] of loadedDirs) {
        if (!hasPathPrefix(dir, hiddenSet)) continue;
        for (const folder of data.folders) folderOf(folder.split("/"));
        for (const item of data.files) addFile(item);
      }
    }
    return top;
  }, [files, folders, showHidden, hidden, hiddenSet, loadedDirs]);
  const truncatedDirs = useMemo(() => {
    const set = new Set<string>();
    for (const [dir, data] of loadedDirs) if (data.truncated) set.add(dir);
    return set;
  }, [loadedDirs]);
  const term = filter.trim().toLocaleLowerCase();
  const rows = useMemo(
    () => treeRows(tree, term, open, hiddenSet, ignoredSet, loadingDirs, truncatedDirs),
    [tree, term, open, hiddenSet, ignoredSet, loadingDirs, truncatedDirs],
  );
  const treeVirtual = useVirtualRows({ count: rows.length, rowHeight: TREE_ROW_HEIGHT, overscan: 12 });
  const resetTreeScroll = treeVirtual.reset;
  const scrollTreeTo = treeVirtual.scrollToIndex;
  useEffect(() => {
    resetTreeScroll();
  }, [term, resetTreeScroll]);
  useEffect(() => {
    const target = pendingScroll.current;
    if (!target || changing) return;
    const index = rows.findIndex((row) => !row.status && row.path === target);
    if (index < 0) return;
    pendingScroll.current = undefined;
    scrollTreeTo(index);
  }, [rows, selected, openTick, changing, scrollTreeTo]);
  const matchedFile = selected ? (files?.find((each) => each.path === selected) ?? loadedFileMap.get(selected)) : undefined;
  const directOpen = Boolean(selected && !matchedFile);
  const file = matchedFile ?? (selected ? { path: selected, size: 0 } : undefined);
  const openMarkdownFile = useCallback<OpenFile>(
    (path, details, gallery) => {
      if (onOpenFile && isPreviewableMedia(path)) {
        onOpenFile(path, details, gallery);
        return;
      }
      onSelect(path);
    },
    [onOpenFile, onSelect],
  );
  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  const compact = narrow || compactPane;
  useEffect(() => {
    onCompactChange?.(compact);
  }, [compact, onCompactChange]);
  if (!files) return null;
  const showFile = compact && (changing ? !!changePath : !!file);
  const hideExplorer = compact ? showFile : explorerCollapsed;
  const shownChanges = (changes ?? []).filter((item) => item.path.toLocaleLowerCase().includes(term));
  const visibleRows = rows.slice(treeVirtual.start, treeVirtual.end);
  const activeIndex = activePath ? rows.findIndex((row) => !row.status && row.path === activePath) : -1;
  const focusRow = (index: number) => {
    const target = rows[index];
    if (!target || target.status) return;
    setActivePath(target.path);
    scrollTreeTo(index);
  };
  const nextSelectableIndex = (from: number, step: 1 | -1) => {
    for (let i = from + step; i >= 0 && i < rows.length; i += step) if (!rows[i]!.status) return i;
    return -1;
  };
  const finishResize = () => {
    const drag = resizing.current;
    if (!drag) return;
    resizing.current = null;
    box.current?.style.removeProperty("--drag-file-explorer-width");
    if (drag.width !== width) setWidth(drag.width);
  };
  const extraMenu: MenuEntry[] =
    hidden.length || showHidden
      ? [{ label: t("files.showHidden"), checked: showHidden, onSelect: toggleShowHidden }]
      : [];
  const hiddenPreview =
    hidden.length <= 3
      ? hidden.map((entry) => nameOf(entry.path)).join(", ")
      : `${hidden
          .slice(0, 3)
          .map((entry) => nameOf(entry.path))
          .join(", ")}…`;
  const hiddenToggleLabel = showHidden
    ? hidden.length
      ? `${t("files.hideHidden")} · ${t("files.hiddenShowing", { count: hidden.length })}`
      : t("files.hideHidden")
    : `${t("files.showHidden")} · ${t("files.hiddenSummary", { count: hidden.length, names: hiddenPreview })}`;
  const isSelectedReadOnly = Boolean(file && fileProtection(file.path) === "own");
  const isSelectedInHidden = Boolean(file && hasPathPrefix(file.path, hiddenSet));
  const isSelectedHidden = Boolean(file && (directOpen || isSelectedInHidden));
  const showDesktopHeader = Boolean(file && !compact && (explorerCollapsed || directOpen || isSelectedReadOnly));
  const revealExplorerAction =
    !compact && explorerCollapsed && onToggleExplorer ? (
      <Button size="sm" onClick={onToggleExplorer}>
        {t("files.showExplorer")}
      </Button>
    ) : undefined;
  return (
    <div className="code-view" ref={box} style={{ "--file-explorer-width": `var(--drag-file-explorer-width, ${width}px)` } as CSSProperties}>
      <div className="file-explorer" hidden={hideExplorer}>
        {git && ("failed" in git || git.available) ? (
          <div className="file-explorer-views">
            {"failed" in git ? (
              <span className="git-changes-note" role="alert" data-tooltip={git.failed}>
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
                    handleRefresh();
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
          <IconButton size="sm" label={t("files.refresh")} onClick={handleRefresh}>
            <RefreshCw size="xs" />
          </IconButton>
          {/* Right-click has these too; a phone has no right-click (a picked file's header has its own). */}
          <DropdownMenu
            placement="bottom-end"
            items={actions.menu(undefined, extraMenu)}
            trigger={(props) => (
              <IconButton {...props} size="sm" label={t("files.more")}>
                <MoreHorizontal size="xs" />
              </IconButton>
            )}
          />
        </div>
        {changing ? (
          <div className="git-changes-list" aria-label={t("files.viewChanges")}>
            {shownChanges.length ? (
              shownChanges.map((item) => (
                <button key={item.path} type="button" className={`git-change-row${item.path === changePath ? " is-selected" : ""}`} aria-pressed={item.path === changePath} onClick={() => setChangePath(item.path)}>
                  <span className={`git-change-kind git-change-kind-${item.change}`} aria-label={item.untracked ? t("files.gitUntracked") : t(`chat.changes.kind.${item.change}`)}>
                    {item.change === "added" ? "A" : item.change === "removed" ? "D" : "M"}
                  </span>
                  <span className="git-change-path" title={item.path}>{item.path}</span>
                  {item.added === undefined ? <span className="git-change-unknown">—</span> : <ChangeCounts added={item.added} removed={item.removed} />}
                </button>
              ))
            ) : (
              <p className="git-changes-note">{changes?.length ? t("files.gitNoMatch") : t("files.gitClean")}</p>
            )}
          </div>
        ) : null}
        <div
          ref={treeVirtual.ref}
          hidden={changing}
          className="file-tree"
          role="tree"
          tabIndex={0}
          aria-label={t("panels.files")}
          aria-activedescendant={activeIndex >= treeVirtual.start && activeIndex < treeVirtual.end ? `${treeId}-row-${activeIndex}` : undefined}
          onScroll={treeVirtual.onScroll}
          onKeyDown={(event) => {
            if (!rows.length || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              const next = nextSelectableIndex(activeIndex, 1);
              if (next >= 0) focusRow(next);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              const prev = activeIndex <= 0 ? nextSelectableIndex(-1, 1) : nextSelectableIndex(activeIndex, -1);
              if (prev >= 0) focusRow(prev);
            } else if (event.key === "Home") {
              event.preventDefault();
              const first = nextSelectableIndex(-1, 1);
              if (first >= 0) focusRow(first);
            } else if (event.key === "End") {
              event.preventDefault();
              const last = nextSelectableIndex(rows.length, -1);
              if (last >= 0) focusRow(last);
            } else if (event.key === "ArrowRight" && activeIndex >= 0) {
              const row = rows[activeIndex]!;
              if (row.folder) {
                event.preventDefault();
                if (!term && !open.has(row.path)) toggle(row.path);
                else {
                  const child = nextSelectableIndex(activeIndex, 1);
                  if (child >= 0 && rows[child]!.depth > row.depth) focusRow(child);
                }
              }
            } else if (event.key === "ArrowLeft" && activeIndex >= 0) {
              const row = rows[activeIndex]!;
              if (row.folder && !term && open.has(row.path)) {
                event.preventDefault();
                toggle(row.path);
              } else if (row.depth > 0) {
                const parent = row.path.slice(0, row.path.lastIndexOf("/"));
                const parentIndex = rows.findIndex((candidate) => !candidate.status && candidate.path === parent);
                if (parentIndex >= 0) {
                  event.preventDefault();
                  focusRow(parentIndex);
                }
              }
            } else if ((event.key === "Enter" || event.key === " ") && activeIndex >= 0) {
              event.preventDefault();
              const row = rows[activeIndex]!;
              if (row.folder) toggle(row.path);
              else onSelect(row.path);
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            const row = (event.target as HTMLElement).closest<HTMLElement>("[data-path]");
            setMenuAt({ x: event.clientX, y: event.clientY, ...(row ? { target: { path: row.dataset.path!, folder: row.dataset.folder === "true" } } : {}) });
          }}
        >
          {treeVirtual.top > 0 ? <div aria-hidden="true" style={{ height: treeVirtual.top }} /> : null}
          {visibleRows.map(({ depth, folder, path, name, dimmed, status }, offset) => {
            const index = treeVirtual.start + offset;
            if (status) {
              return (
                <div key={path} className="file-tree-row">
                  <div className="file-tree-status-row" style={{ paddingLeft: depth * 12 + 20 }}>
                    <span>{name}</span>
                  </div>
                </div>
              );
            }
            return (
              <div
                key={path}
                id={`${treeId}-row-${index}`}
                className="file-tree-row"
                role="treeitem"
                data-path={path}
                data-folder={folder}
                aria-expanded={folder ? !!term || open.has(path) : undefined}
                aria-selected={!folder && path === selected}
              >
                <div
                  className={`file-tree-node${dimmed ? " file-tree-node-dimmed" : ""}${!folder && path === selected ? " file-tree-node-selected" : ""}${path === activePath ? " file-tree-node-active" : ""}`}
                  style={{ paddingLeft: depth * 12 }}
                  title={path}
                  onClick={() => {
                    setActivePath(path);
                    treeVirtual.nodeRef.current?.focus({ preventScroll: true });
                    if (folder) toggle(path);
                    else onSelect(path);
                  }}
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
            );
          })}
          {treeVirtual.bottom > 0 ? <div aria-hidden="true" style={{ height: treeVirtual.bottom }} /> : null}
        </div>
        {!changing && (truncated || hidden.length > 0 || showHidden) ? (
          <div className={`file-explorer-footer${truncated ? " is-truncated" : ""}`}>
            {truncated ? (
              <span className="file-explorer-footer-text" title={t("files.truncatedList", { count: files.length.toLocaleString() })}>
                {t("files.truncatedList", { count: files.length.toLocaleString() })}
              </span>
            ) : null}
            {hidden.length > 0 || showHidden ? (
              <IconButton
                size="sm"
                className="file-explorer-hidden-toggle"
                active={showHidden}
                label={hiddenToggleLabel}
                onClick={toggleShowHidden}
              >
                {showHidden ? <Eye size="sm" /> : <EyeOff size="sm" />}
              </IconButton>
            ) : null}
          </div>
        ) : null}
        <MenuAtPoint point={menuAt} items={menuAt ? actions.menu(menuAt.target, menuAt.target ? undefined : extraMenu) : []} onClose={() => setMenuAt(undefined)} />
      </div>
      {!compact && !explorerCollapsed && (
        <div
          className="file-explorer-resizer"
          role="separator"
          aria-label={t("files.resize")}
          aria-orientation="vertical"
          aria-valuenow={width}
          aria-valuemin={140}
          aria-valuemax={480}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || !box.current) return;
            event.preventDefault();
            const start = event.currentTarget.previousElementSibling!.getBoundingClientRect().width;
            resizing.current = { x: event.clientX, start, max: Math.max(140, Math.min(480, box.current.clientWidth - 241)), width: Math.round(start) };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const drag = resizing.current;
            if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
            drag.width = Math.round(Math.max(140, Math.min(drag.max, drag.start + event.clientX - drag.x)));
            box.current?.style.setProperty("--drag-file-explorer-width", `${drag.width}px`);
          }}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onLostPointerCapture={finishResize}
        />
      )}
      <div className="file-content" aria-label={changing ? changePath : file?.path} hidden={compact && !showFile}>
        {changing ? (
          changePath && changes?.some((item) => item.path === changePath) ? (
            (() => {
              const selectedChange = changes.find((item) => item.path === changePath)!;
              const gitHead = (git as { head?: string }).head ?? "";
              const changeSig = `${gitHead}\0${selectedChange.change}\0${selectedChange.untracked ? 1 : 0}\0${selectedChange.added ?? ""}\0${selectedChange.removed ?? ""}`;
              return (
                <GitDiff
                  key={changePath}
                  root={root}
                  path={changePath}
                  first={!gitHead}
                  changeSig={changeSig}
                  manualRefresh={manualRefresh}
                  narrow={compact}
                  onBack={() => setChangePath(undefined)}
                />
              );
            })()
          ) : (
            <Empty fill icon={<CircleCheck size="md" />} title={changes?.length ? t("files.pick") : t("files.gitClean")} action={revealExplorerAction} />
          )
        ) : file ? (
          <>
            {(compact || showDesktopHeader) && (
              <div className="file-content-header">
                {compact && (
                  <button type="button" className="file-content-back" onClick={() => onSelect(undefined)} aria-label={t("files.back")}>
                    <ChevronLeft size="sm" aria-hidden="true" />
                  </button>
                )}
                <span className="file-content-path" title={file.path}>
                  {file.path}
                </span>
                {(isSelectedReadOnly || isSelectedHidden) && (
                  <span className="file-content-meta">
                    {isSelectedReadOnly ? (
                      <span className="file-content-badge">{t("files.readOnly")}</span>
                    ) : isSelectedHidden ? (
                      <span className="file-content-badge">{t("files.hiddenFile")}</span>
                    ) : null}
                    {!compact && !showHidden && isSelectedInHidden ? (
                      <button type="button" className="file-explorer-footer-action" onClick={toggleShowHidden}>
                        {t("files.showInTree")}
                      </button>
                    ) : null}
                  </span>
                )}
                {compact && (
                  /* What right-click has in the tree: a phone has no right-click. */
                  <DropdownMenu
                    placement="bottom-end"
                    items={actions.menu({ path: file.path, folder: false })}
                    trigger={(props) => (
                      <IconButton {...props} size="sm" label={t("files.fileActions", { name: file.path.slice(file.path.lastIndexOf("/") + 1) })}>
                        <MoreHorizontal size="xs" />
                      </IconButton>
                    )}
                  />
                )}
              </div>
            )}
            <FileView
              key={file.path}
              root={root}
              file={file}
              knownFiles={fileSet}
              visible={visible}
              openTick={openTick}
              preferredMode={preferredMode}
              openSuffix={openSuffix}
              refreshTick={manualRefresh + openTick}
              onOpen={(path) => onSelect(path)}
              onOpenFile={openMarkdownFile}
              fileLinks={fileLinks}
              referenced={referenced}
              onReference={onReference}
              onQuote={onQuote}
              onOpenInDesign={onOpenInDesign}
            />
          </>
        ) : (
          <Empty
            fill
            icon={<FolderOpen size="md" />}
            title={files.length || (showHidden && hidden.length) ? t("files.pick") : t("files.none")}
            action={revealExplorerAction}
          />
        )}
      </div>
    </div>
  );
}

interface TreeRow {
  depth: number;
  folder: boolean;
  path: string;
  name: string;
  dimmed: boolean;
  status?: "loading" | "truncated";
}

/** The tree as the rows on screen: open folders' insides, or while filtering what matches and the folders it is in. */
function treeRows(
  top: FolderNode,
  term: string,
  open: Set<string>,
  hiddenSet: ReadonlySet<string>,
  ignoredSet: ReadonlySet<string>,
  loadingDirs: ReadonlySet<string>,
  truncatedDirs: ReadonlySet<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];
  const matches = (name: string) => name.toLocaleLowerCase().includes(term);
  const isDimmed = (path: string) => hasPathPrefix(path, hiddenSet) || hasPathPrefix(path, ignoredSet);
  const walk = (folder: FolderNode, depth: number, inMatch: boolean): boolean => {
    let any = false;
    for (const [name, inner] of [...folder.folders].sort(([left], [right]) => left.localeCompare(right))) {
      const at = rows.length;
      rows.push({ depth, folder: true, path: inner.path, name, dimmed: isDimmed(inner.path) });
      const self = !term || inMatch || matches(name);
      const isOpen = !term && open.has(inner.path);
      const inside = term ? walk(inner, depth + 1, self) : isOpen && walk(inner, depth + 1, true);
      if (isOpen && loadingDirs.has(inner.path) && inner.folders.size === 0 && inner.files.length === 0) {
        rows.push({ depth: depth + 1, folder: false, path: `${inner.path}::loading`, name: t("files.loadingFolder"), dimmed: true, status: "loading" });
      } else if (isOpen && truncatedDirs.has(inner.path)) {
        rows.push({ depth: depth + 1, folder: false, path: `${inner.path}::truncated`, name: t("files.dirTruncated"), dimmed: true, status: "truncated" });
      }
      if (term && !self && !inside) rows.splice(at);
      else any = true;
    }
    for (const file of [...folder.files].sort((left, right) => left.path.localeCompare(right.path))) {
      const name = nameOf(file.path);
      if (term && !inMatch && !matches(name)) continue;
      rows.push({ depth, folder: false, path: file.path, name, dimmed: isDimmed(file.path) });
      any = true;
    }
    return any;
  };
  walk(top, 0, false);
  return rows;
}

/** Plain/highlighted text viewer for source and text files in the Code panel. */
function CodeTextView({
  file,
  url,
  refreshTick = 0,
}: {
  file: ProjectFile;
  url: string;
  refreshTick?: number;
}) {
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const loadedPath = useRef<string | undefined>(undefined);
  const [text, setText] = useState<{ content: string; truncated: boolean; binary: boolean } | "failed">();
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    if (loadedPath.current !== file.path) {
      loadedPath.current = undefined;
      setText(undefined);
    }
    void fetch(url, { cache: "no-store", headers: { Range: `bytes=0-${TEXT_LIMIT - 1}` }, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const bytes = new Uint8Array(await response.arrayBuffer());
        const rangeTotal = Number(response.headers.get("content-range")?.split("/")[1]);
        const truncated = file.size > TEXT_LIMIT || (Number.isFinite(rangeTotal) && rangeTotal > TEXT_LIMIT) || bytes.length > TEXT_LIMIT;
        const decoded = decodeTextPreview(bytes, truncated);
        if (current) {
          loadedPath.current = file.path;
          setText(decoded);
        }
      })
      .catch((cause: unknown) => {
        if (!current || (cause instanceof DOMException && cause.name === "AbortError")) return;
        // Preserve already-displayed content on a transient refresh failure rather than wiping the view blank.
        if (loadedPath.current === file.path) {
          toastRef.current({ title: t("files.failed"), tone: "danger" });
        } else {
          setText("failed");
        }
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [url, file.path, file.size, file.modifiedAt, refreshTick]);
  if (!text) return <Loading label={t("files.loading")} />;
  if (text === "failed") return <Empty fill tone="error" title={t("files.failed")} />;
  if (text.binary) return <Empty fill title={t("files.binary")} />;
  const note = text.truncated ? <p className="file-content-note">{t("files.truncated")}</p> : null;
  return (
    <>
      <HighlightedCode path={file.path} content={text.content} />
      {note}
    </>
  );
}

type HtmlViewMode = "preview" | "code";

/** Isolated HTML artifact preview / source viewer inside the Code panel (mirrors CodeMarkdownView). */
function CodeHtmlView({
  root,
  file,
  url,
  openTick = 0,
  preferredMode = "code",
  openSuffix,
  refreshTick = 0,
}: {
  root: string;
  file: ProjectFile;
  url: string;
  openTick?: number;
  preferredMode?: HtmlViewMode;
  openSuffix?: string;
  refreshTick?: number;
}) {
  const client = useMemo(() => projectClient(root), [root]);
  const toast = useToast();
  const [view, setView] = useState<HtmlViewMode>(preferredMode);
  const [previewState, setPreviewState] = useState<
    { status: "idle" | "loading" | "local-only" } | { status: "ready"; file: string; url: string } | { status: "error"; error: string }
  >({ status: "idle" });
  const [previewRetry, setPreviewRetry] = useState(0);
  const [frameReload, setFrameReload] = useState(0);
  const seqRef = useRef(0);
  const lastOpenRef = useRef(`${file.path}\0${openTick}\0${preferredMode}`);

  useEffect(() => {
    const token = `${file.path}\0${openTick}\0${preferredMode}`;
    if (lastOpenRef.current === token) return;
    lastOpenRef.current = token;
    setView(preferredMode);
  }, [file.path, openTick, preferredMode]);

  useEffect(() => {
    if (view !== "preview") return;
    return onResync(() => {
      setPreviewRetry((count) => count + 1);
      setFrameReload((count) => count + 1);
    });
  }, [view]);

  useEffect(() => {
    if (view !== "preview") return;
    if (!isLocal()) {
      setPreviewState({ status: "local-only" });
      return;
    }
    const seq = ++seqRef.current;
    setPreviewState((current) => (current.status === "ready" && current.file === file.path ? current : { status: "loading" }));
    void client.run("preview", { file: file.path }).then(
      (result) => {
        if (seq !== seqRef.current) return;
        const data = result.data as { url?: string };
        if (!data.url) {
          setPreviewState({ status: "error", error: t("files.previewFailed") });
          return;
        }
        setPreviewState({ status: "ready", file: file.path, url: appendDocumentSuffix(data.url, openSuffix) });
      },
      (cause: unknown) => {
        if (seq !== seqRef.current) return;
        const message = (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
        setPreviewState({ status: "error", error: message });
      },
    );
    return () => {
      seqRef.current++;
    };
  }, [client, file.path, openSuffix, openTick, previewRetry, view]);

  const previewUrl = previewState.status === "ready" && previewState.file === file.path ? previewState.url : undefined;
  const views: { value: HtmlViewMode; label: string }[] = [
    { value: "preview", label: t("files.preview") },
    { value: "code", label: t("files.code") },
  ];

  return (
    <div className="design-doc-panel code-markdown-panel code-html-panel">
      <div className="code-markdown-bar">
        <SegmentedControl<HtmlViewMode> size="sm" label={t("files.previewView")} value={view} onChange={setView} options={views} />
        <div className="code-markdown-actions">
          {view === "preview" && isLocal() ? (
            <>
              <IconButton
                size="sm"
                label={t("game.reload")}
                disabled={previewState.status === "loading"}
                onClick={() => {
                  // Always reacquire the preview server in case it was evicted, stopped via CLI, or the engine restarted.
                  setPreviewRetry((count) => count + 1);
                  setFrameReload((count) => count + 1);
                }}
              >
                <RefreshCw size="sm" />
              </IconButton>
              {inShell() ? (
                <IconButton
                  size="sm"
                  label={t("files.openInWindow")}
                  disabled={!previewUrl}
                  onClick={() => {
                    if (!previewUrl) return;
                    void openStandaloneWindow(previewUrl, file.path).catch((cause: unknown) => {
                      toast({ title: t("files.openFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
                    });
                  }}
                >
                  <ExternalLink size="sm" />
                </IconButton>
              ) : previewUrl ? (
                <a
                  className="ui-icon-button ui-icon-button-sm"
                  href={previewUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={t("files.openInBrowser")}
                  title={t("files.openInBrowser")}
                >
                  <ExternalLink size="sm" />
                </a>
              ) : (
                <IconButton size="sm" label={t("files.openInBrowser")} disabled>
                  <ExternalLink size="sm" />
                </IconButton>
              )}
            </>
          ) : null}
        </div>
      </div>
      {view === "code" ? (
        <div className="code-html-source">
          <CodeTextView file={file} url={url} refreshTick={refreshTick} />
        </div>
      ) : previewState.status === "local-only" ? (
        <Empty
          fill
          icon={<Globe2 size="md" />}
          title={t("files.previewLocalOnly")}
          action={
            <>
              <Button size="sm" onClick={() => setView("code")}>
                {t("files.openInCode")}
              </Button>
              <Button size="sm" onClick={() => download(url, pathName(file.path))}>
                {t("files.download")}
              </Button>
            </>
          }
        />
      ) : previewState.status === "error" ? (
        <Empty
          fill
          tone="error"
          title={t("files.previewFailed")}
          description={previewState.error}
          action={
            <>
              <Button size="sm" variant="primary" onClick={() => setPreviewRetry((count) => count + 1)}>
                {t("common.retry")}
              </Button>
              <Button size="sm" onClick={() => setView("code")}>
                {t("files.openInCode")}
              </Button>
            </>
          }
        />
      ) : previewUrl ? (
        <div className="code-html-stage">
          <iframe
            key={`${previewUrl}\0${frameReload}`}
            className="code-html-frame"
            src={previewUrl}
            title={file.path}
            sandbox={GAME_IFRAME_SANDBOX}
            allow={GAME_IFRAME_ALLOW}
            referrerPolicy="no-referrer"
          />
        </div>
      ) : (
        <Loading label={t("files.loading")} />
      )}
    </div>
  );
}

/** One file as OhMyGame's code panel shows it. */
function FileView({
  root,
  file,
  knownFiles,
  visible = true,
  openTick = 0,
  preferredMode = "code",
  openSuffix,
  refreshTick = 0,
  onOpen,
  onOpenFile,
  fileLinks,
  referenced,
  onReference,
  onQuote,
  onOpenInDesign,
}: {
  root: string;
  file: ProjectFile;
  knownFiles?: ReadonlySet<string>;
  visible?: boolean;
  openTick?: number;
  preferredMode?: HtmlViewMode;
  openSuffix?: string;
  refreshTick?: number;
  onOpen: (path: string) => void;
  onOpenFile?: OpenFile;
  fileLinks?: ProjectFileLinkController;
  referenced?: string;
  onReference?: (document: DesignReference | undefined) => void;
  onQuote?: (text: string) => void;
  onOpenInDesign?: (path: string) => void;
}) {
  const url = fileUrl(root, file.path, fileVersion(file));
  const media = MEDIA[extensionOf(file.path)];
  const isMarkdown = isMarkdownFile(file.path);
  const isHtml = isPreviewableHtmlFile(file.path);
  const client = useMemo(() => projectClient(root), [root]);
  const toast = useToast();
  if (media)
    return (
      <div className="workspace-media-preview">
        {media === "image" ? (
          <ImageFileView key={url} root={root} path={file.path} url={url} refreshTick={refreshTick} />
        ) : media === "audio" ? (
          <div className="workspace-audio-preview">
            <AudioPlayer key={url} variant="viewer" src={url} fileName={file.path} fileBytes={file.size} />
          </div>
        ) : (
          <Suspense fallback={<Loading />}>
            <VideoFileView key={url} root={root} path={file.path} url={url} visible={visible} onSaved={onOpen} />
          </Suspense>
        )}
      </div>
    );
  if (viewable(file.path))
    return (
      <div className="workspace-media-preview">
        <ModelFileView url={url} label={nameOf(file.path)} path={file.path} visible={visible} />
      </div>
    );
  if (isMarkdown) {
    return (
      <CodeMarkdownView
        client={client}
        root={root}
        filePath={file.path}
        knownFiles={knownFiles}
        refreshTick={refreshTick}
        referenced={referenced}
        onReference={onReference}
        onQuote={onQuote}
        onOpenFile={onOpenFile ?? onOpen}
        fileLinks={fileLinks}
        onOpenInDesign={onOpenInDesign}
        onFailed={(message) => toast({ title: t("designDoc.actionFailed"), description: message, tone: "danger" })}
      />
    );
  }
  if (isHtml) {
    return (
      <CodeHtmlView
        root={root}
        file={file}
        url={url}
        openTick={openTick}
        preferredMode={preferredMode}
        openSuffix={openSuffix}
        refreshTick={refreshTick}
      />
    );
  }
  return <CodeTextView file={file} url={url} refreshTick={refreshTick} />;
}

interface GitChange {
  path: string;
  change: "added" | "modified" | "removed";
  untracked?: true;
  added?: number;
  removed?: number;
}

/** `omg file changes`, or why it couldn't be read. */
export type GitState = { available: false } | { available: true; head?: string; changes: GitChange[]; truncated?: true } | { failed: string };

/** One file against the last commit, as OhMyGame's Changes view: its path, counts and base, then the lines. */
function GitDiff({
  root,
  path,
  first,
  changeSig,
  manualRefresh,
  narrow,
  onBack,
}: {
  root: string;
  path: string;
  first: boolean;
  changeSig: string;
  manualRefresh: number;
  narrow: boolean;
  onBack: () => void;
}) {
  const [diff, setDiff] = useState<FileDiff | { failed: string }>();
  const [fileTick, setFileTick] = useState(0);
  useEffect(() => {
    const bump = () => setFileTick((tick) => tick + 1);
    const stopEvents = onNewEvents((event) => {
      if (event.type !== "project.changed") return;
      const changed = event.data as ProjectChangedEvent;
      if (changed.project === root && fileChangeTouchesPath(changed, path)) bump();
    });
    const stopResync = onResync(bump);
    return () => {
      stopEvents();
      stopResync();
    };
  }, [root, path]);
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
  }, [root, path, changeSig, manualRefresh, fileTick]);
  let body: ReactNode;
  if (!diff) body = <Loading label={t("files.loading")} />;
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
      <div className="git-diff-content">{body}</div>
    </>
  );
}
