// The Design panel and shared Markdown document view: reads and edits real Markdown files in the project
// (such as docs/design.md, DESIGN.md, README.md) through `omg file write` and `omg project design`.
// Reads like a document with its H2/H3 outline beside it, edits as Markdown, or both side by side; goes into
// the next message whole ("Reference in chat") or as selected text ("Add to chat"). Saves carry a `--base`
// snapshot so concurrent edits by an agent are never silently overwritten.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { EngineClient } from "@omg/client";
import type { ProjectChangedEvent } from "@omg/protocol";
import { fileUrl, onNewEvents } from "../engine.ts";
import { ChevronDown, Download, ExternalLink, FileText, Image, MessageCircle, MoreHorizontal, Plus, Star, StarBold } from "../icons.ts";
import { t } from "../i18n.ts";
import { Markdown, type ProjectFileLinkController } from "../markdown.tsx";
import { Alert, Button, DropdownMenu, Empty, IconButton, Loading, SegmentedControl, scrollMotion, type MenuEntry } from "../ui/index.ts";
import { GameIcon } from "../game-icon.tsx";
import { useTextPick } from "./text-pick.tsx";
import { keepChoice } from "../choices.ts";
import { intoProject, MediaPicker } from "./media-picker.tsx";
import { download } from "../download.ts";
import type { useFileActions } from "./code-actions.tsx";
import type { MediaItem, OpenFile, ProjectFile } from "./project.tsx";

export type DocumentView = "read" | "edit" | "split";

interface Heading {
  level: 2 | 3;
  text: string;
  element: HTMLElement;
}

/** Typing is saved once it pauses this long, and when the editor is left. */
const SAVE_AFTER_MS = 600;
/** Largest Markdown file read in full (matches `file_write`'s 1 MB limit); larger files open read-only, truncated. */
const MAX_MARKDOWN_BYTES = 1024 * 1024;

export interface DesignReference {
  /** Project-relative path (e.g. docs/design.md). */
  path: string;
  title: string;
}

export const isMarkdownFile = (filePath: string) => !filePath.startsWith(".") && !filePath.includes("/.") && /\.(?:md|markdown)$/i.test(filePath);
export const isAgentNote = (filePath: string) => filePath === "AGENTS.md" || filePath === "CLAUDE.md";

/** Human-friendly display name for a Markdown path (stem without .md/.markdown). */
export function documentTitle(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  return base.replace(/\.(?:md|markdown)$/i, "") || base;
}

/** Relative Markdown link from `fromFile` (e.g. `docs/design.md`) to project-relative `target`. */
function relativeMarkdownPath(fromFile: string | undefined, target: string): string {
  if (!fromFile || !fromFile.includes("/")) return target;
  const fromParts = fromFile.split("/").slice(0, -1);
  const toParts = target.split("/");
  let common = 0;
  while (common < fromParts.length && common < toParts.length - 1 && fromParts[common] === toParts[common]) common++;
  const up = fromParts.length - common;
  return [...Array(up).fill(".."), ...toParts.slice(common)].join("/");
}

/** Main design first, then project docs alphabetically, then agent notes (`AGENTS.md`) last. */
export function sortMarkdownPaths(paths: string[], main?: string): string[] {
  return [...paths].sort((a, b) => {
    if (a === main) return -1;
    if (b === main) return 1;
    const aAgent = isAgentNote(a) ? 1 : 0;
    const bAgent = isAgentNote(b) ? 1 : 0;
    if (aAgent !== bAgent) return aAgent - bAgent;
    return a.localeCompare(b);
  });
}

const documentViews = (): { value: DocumentView; label: string }[] => [
  { value: "read", label: t("designDoc.read") },
  { value: "edit", label: t("designDoc.edit") },
  { value: "split", label: t("designDoc.split") },
];

export function ConflictNotice({ onUseTheirs, onKeepMine, className }: { onUseTheirs: () => void; onKeepMine: () => void; className?: string }) {
  return (
    <div className={className ? `design-doc-notice ${className}` : "design-doc-notice"}>
      <Alert
        tone="danger"
        title={t("designDoc.conflict")}
        action={
          <>
            <Button size="sm" onClick={onUseTheirs}>
              {t("designDoc.useTheirs")}
            </Button>
            <Button size="sm" variant="primary" onClick={onKeepMine}>
              {t("designDoc.keepMine")}
            </Button>
          </>
        }
      />
    </div>
  );
}

/**
 * Shared read/edit/conflict/picture-insert state for a project Markdown file.
 * Used by both the Design panel and the Code panel's Markdown view.
 */
export function useMarkdownFile({
  client,
  root,
  filePath,
  active = true,
  refreshTick,
  onFailed,
}: {
  client: EngineClient;
  root: string;
  filePath: string | undefined;
  active?: boolean;
  refreshTick?: number;
  onFailed: (message: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ path: string; text: string; truncated?: boolean }>();
  const [draft, setDraft] = useState<{ path: string; text: string }>();
  const draftRef = useRef<{ path: string; text: string } | undefined>(undefined);
  draftRef.current = draft;
  const [conflicts, setConflicts] = useState<Record<string, string>>({});
  const [picking, setPicking] = useState(false);

  const failed = useRef(onFailed);
  failed.current = onFailed;
  const say = useCallback((cause: unknown) => failed.current(cause instanceof Error ? cause.message : String(cause)), []);

  const typing = useRef(false);
  const savingCounts = useRef(new Map<string, number>());
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const bases = useRef(new Map<string, string>());
  const pending = useRef<{ path: string; text: string } | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cursor = useRef<number | undefined>(undefined);

  const isSaving = (target: string) => (savingCounts.current.get(target) ?? 0) > 0;
  const conflict = filePath && conflicts[filePath] !== undefined ? { path: filePath, text: conflicts[filePath]! } : undefined;
  const settle = (target: string, text?: string) =>
    setConflicts(({ [target]: _settled, ...rest }) => (text === undefined ? rest : { ...rest, [target]: text }));

  const readSeq = useRef(0);
  const read = useCallback(
    async (target: string) => {
      const seq = ++readSeq.current;
      try {
        const response = await fetch(fileUrl(root, target), { cache: "no-store", headers: { Range: `bytes=0-${MAX_MARKDOWN_BYTES - 1}` } });
        if (seq !== readSeq.current) return;
        if (response.status === 404) {
          bases.current.delete(target);
          setLoaded((current) => (current?.path === target ? undefined : current));
          if (!typing.current && !isSaving(target) && pending.current?.path !== target) {
            if (draftRef.current?.path === target) draftRef.current = undefined;
            setDraft((current) => (current?.path === target ? undefined : current));
          }
          return;
        }
        if (response.status === 416) {
          setLoaded({ path: target, text: "" });
          if (!typing.current && !isSaving(target) && pending.current?.path !== target) {
            bases.current.set(target, "");
            if (draftRef.current?.path === target) draftRef.current = undefined;
            setDraft((current) => (current?.path === target ? undefined : current));
          }
          return;
        }
        if (!response.ok) throw new Error(String(response.status));
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (seq !== readSeq.current) return;
        const rangeTotal = response.status === 206 ? Number(response.headers.get("content-range")?.split("/")[1]) : NaN;
        const truncated = (Number.isFinite(rangeTotal) && rangeTotal > MAX_MARKDOWN_BYTES) || bytes.length > MAX_MARKDOWN_BYTES;
        const content = new TextDecoder().decode(truncated ? bytes.subarray(0, MAX_MARKDOWN_BYTES) : bytes);
        setLoaded({ path: target, text: content, ...(truncated ? { truncated: true } : {}) });
        if (truncated) {
          bases.current.delete(target);
          if (draftRef.current?.path === target) draftRef.current = undefined;
          setDraft((current) => (current?.path === target ? undefined : current));
        } else if (!typing.current && !isSaving(target) && pending.current?.path !== target) {
          bases.current.set(target, content);
          if (draftRef.current?.path === target) draftRef.current = undefined;
          setDraft((current) => (current?.path === target ? undefined : current));
        }
      } catch (cause) {
        if (seq === readSeq.current) say(cause);
      }
    },
    [root, say],
  );

  const flush = useCallback(
    (force = false) => {
      clearTimeout(timer.current);
      const save = pending.current;
      pending.current = undefined;
      if (!save) return writeQueue.current;
      savingCounts.current.set(save.path, (savingCounts.current.get(save.path) ?? 0) + 1);
      const run = async () => {
        const from = force ? undefined : bases.current.get(save.path);
        try {
          const result = await client.run("file_write", { path: save.path, content: save.text, ...(from !== undefined ? { base: from } : {}) });
          const data = result.data as { merged?: boolean; content?: string } | undefined;
          const written = data?.merged && typeof data.content === "string" ? data.content : save.text;
          const hasNewerEdit = pending.current?.path === save.path || (draftRef.current?.path === save.path && draftRef.current.text !== save.text);
          if (hasNewerEdit) {
            // Advance base to the exact flushed text so the next save three-way merges any merged lines with newer edits.
            bases.current.set(save.path, save.text);
          } else {
            bases.current.set(save.path, written);
            if (draftRef.current?.path === save.path && draftRef.current.text === save.text) {
              draftRef.current = undefined;
              setDraft((current) => (current?.path === save.path && current.text === save.text ? undefined : current));
            }
          }
          setLoaded((current) => (current?.path === save.path ? { path: save.path, text: written } : current));
          settle(save.path);
        } catch (cause) {
          if ((cause as { body?: { code?: string } }).body?.code === "conflict") settle(save.path, save.text);
          else say(cause);
        } finally {
          const left = (savingCounts.current.get(save.path) ?? 1) - 1;
          if (left > 0) savingCounts.current.set(save.path, left);
          else savingCounts.current.delete(save.path);
        }
      };
      const next = writeQueue.current.then(run, run);
      writeQueue.current = next.catch(() => {});
      return next;
    },
    [client, say],
  );

  useEffect(() => () => void flush(), [filePath, flush]);
  useEffect(() => {
    const onPageHide = () => void flush();
    const onVisibilityChange = () => {
      if (document.hidden) void flush();
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [flush]);

  useEffect(() => {
    if (!active || !filePath) {
      readSeq.current++;
      if (!filePath) setLoaded(undefined);
      return;
    }
    void read(filePath);
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = onNewEvents((event) => {
      if (event.type !== "project.changed") return;
      const changed = event.data as ProjectChangedEvent;
      if (changed.project !== root || (!changed.truncated && !changed.files.includes(filePath))) return;
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => void read(filePath), 60);
    });
    return () => {
      readSeq.current++;
      stop();
      clearTimeout(reloadTimer);
    };
  }, [active, filePath, read, root]);

  const lastRefreshTick = useRef(refreshTick);
  useEffect(() => {
    if (refreshTick === lastRefreshTick.current) return;
    lastRefreshTick.current = refreshTick;
    if (active && filePath) void read(filePath);
  }, [active, filePath, read, refreshTick]);

  const truncated = Boolean(loaded && loaded.path === filePath && loaded.truncated);

  const edit = (text: string) => {
    if (!filePath || truncated) return;
    const next = { path: filePath, text };
    draftRef.current = next;
    setDraft(next);
    if (conflict) return settle(filePath, text);
    pending.current = next;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), SAVE_AFTER_MS);
  };

  const currentDraft = draft && draft.path === filePath ? draft.text : undefined;
  const text = conflict?.text ?? currentDraft ?? (loaded && loaded.path === filePath ? loaded.text : undefined);
  const shown = useRef({ path: filePath, text: text ?? "" });
  shown.current = { path: filePath, text: text ?? "" };

  const insertPicture = async (item: Parameters<typeof intoProject>[1]) => {
    if (truncated) return;
    const into = filePath;
    try {
      const target = await intoProject(root, item);
      if (shown.current.path !== into) return;
      const current = shown.current.text;
      const at = Math.min(cursor.current ?? current.length, current.length);
      const name = target.slice(target.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
      const link = relativeMarkdownPath(into, target);
      const picture = `![${name}](${/[\s()]/.test(link) ? `<${link}>` : link})`;
      const before = current.slice(0, at);
      edit(`${before}${before && !before.endsWith("\n") ? "\n\n" : ""}${picture}\n${current.slice(at)}`);
    } catch (cause) {
      say(cause);
    }
  };

  const keepMine = () => {
    if (!conflict) return;
    pending.current = conflict;
    void flush(true);
  };

  const useTheirs = () => {
    if (!conflict) return;
    settle(conflict.path);
    if (draftRef.current?.path === conflict.path) draftRef.current = undefined;
    setDraft((current) => (current?.path === conflict.path ? undefined : current));
    void read(conflict.path);
  };

  const resetDraft = () => {
    void flush();
    draftRef.current = undefined;
    setDraft(undefined);
  };

  return {
    text,
    truncated,
    conflict,
    picking,
    setPicking,
    edit,
    flush,
    resetDraft,
    insertPicture,
    keepMine,
    useTheirs,
    setCursor: (at: number) => {
      cursor.current = at;
    },
    setTyping: (now: boolean) => {
      typing.current = now;
      if (!now) void flush();
    },
  };
}

/** The Design panel and its toolbar; state lives with the project page so toolbar, canvas and panel share it. */
export function useDesign({
  client,
  root,
  files,
  knownFiles: passedKnownFiles,
  actions,
  active = true,
  referenced,
  onReference,
  onQuote,
  onAskAgent,
  onOpenFile,
  fileLinks,
  onChanged,
  onFailed,
}: {
  client: EngineClient;
  root: string;
  /** Project files already loaded by project.tsx. */
  files: ProjectFile[] | undefined;
  /** Memoized set of project file paths shared across panels. */
  knownFiles?: ReadonlySet<string>;
  actions: ReturnType<typeof useFileActions>;
  /** False while the Design panel is closed so edits don't trigger unused fetches. */
  active?: boolean;
  /** Project-relative path of the document attached to the next chat message, if any. */
  referenced?: string;
  onReference: (document: DesignReference | undefined) => void;
  onQuote: (text: string) => void;
  onAskAgent: (text: string) => void;
  onOpenFile?: OpenFile;
  fileLinks?: ProjectFileLinkController;
  onChanged: () => void;
  onFailed: (message: string) => void;
}): {
  content: ReactNode;
  toolbar: ReactNode;
  openDocument: (path: string) => void;
  followRename: (from: string, to: string) => void;
} {
  const storageKey = `design-document:${root}`;
  const [chosen, setChosen] = useState<string | undefined>(() => {
    try {
      return localStorage.getItem(storageKey) ?? undefined;
    } catch {
      return undefined;
    }
  });
  const [mainDesign, setMainDesign] = useState<string | undefined>();
  const [view, setView] = useState<DocumentView>("read");

  const failed = useRef(onFailed);
  failed.current = onFailed;
  const say = useCallback((cause: unknown) => failed.current(cause instanceof Error ? cause.message : String(cause)), []);

  const loadMain = useCallback(async () => {
    try {
      const result = (await client.run("project_design", {})).data as { design: string | null };
      setMainDesign(result.design ?? undefined);
    } catch {
      setMainDesign(undefined);
    }
  }, [client]);

  const mainDesignRef = useRef(mainDesign);
  mainDesignRef.current = mainDesign;

  useEffect(() => {
    if (!active) return;
    void loadMain();
    const stop = onNewEvents((event) => {
      if (event.type !== "project.changed") return;
      const changed = event.data as ProjectChangedEvent;
      if (changed.project === root && (changed.truncated || changed.files.includes("ohmygame.json") || (mainDesignRef.current && changed.files.includes(mainDesignRef.current)))) void loadMain();
    });
    return stop;
  }, [active, loadMain, root]);

  const ownKnownFiles = useMemo(() => (passedKnownFiles || !files ? undefined : new Set(files.map((file) => file.path))), [passedKnownFiles, files]);
  const knownFiles = passedKnownFiles ?? ownKnownFiles;
  const documents = useMemo(() => {
    if (!files) return undefined;
    const paths = files.map((file) => file.path).filter(isMarkdownFile);
    if (mainDesign && !paths.includes(mainDesign)) paths.push(mainDesign);
    return sortMarkdownPaths(paths, mainDesign);
  }, [files, mainDesign]);
  const contentDocs = useMemo(() => documents?.filter((filePath) => !isAgentNote(filePath)), [documents]);
  const agentDocs = useMemo(() => documents?.filter(isAgentNote), [documents]);

  // Show an explicitly chosen doc (even AGENTS.md), else the main design doc, else the first content doc.
  // When only AGENTS.md exists, default to the empty state while still letting the user switch to it from the toolbar.
  const doc =
    (chosen && documents?.includes(chosen) ? chosen : undefined) ??
    (mainDesign && documents?.includes(mainDesign) ? mainDesign : undefined) ??
    contentDocs?.[0];

  const file = useMarkdownFile({ client, root, filePath: doc, active, onFailed });

  const choose = useCallback(
    (target: string) => {
      file.resetDraft();
      setChosen(target);
      keepChoice(storageKey, target);
    },
    [file, storageKey],
  );

  const followRename = useCallback(
    (from: string, to: string) => {
      setChosen((current) => {
        if (!current) return current;
        if (current === from || current.startsWith(`${from}/`)) {
          const next = to + current.slice(from.length);
          keepChoice(storageKey, next);
          return next;
        }
        return current;
      });
      void loadMain();
    },
    [loadMain, storageKey],
  );

  const create = async () => {
    try {
      const isFirst = !contentDocs?.length;
      const target = isFirst ? "docs/design.md" : "docs/untitled.md";
      const made = (await client.run("file_new", { path: target, free: true })).data as { path: string };
      if (isFirst && !mainDesign) {
        await client.run("project_design", { path: made.path });
        setMainDesign(made.path);
      }
      onChanged();
      choose(made.path);
      setView("edit");
    } catch (cause) {
      say(cause);
    }
  };

  const toggleMain = async (target: string) => {
    try {
      if (target === mainDesign) {
        await client.run("project_design", { clear: true });
        setMainDesign(undefined);
      } else {
        await client.run("project_design", { path: target });
        setMainDesign(target);
      }
    } catch (cause) {
      say(cause);
    }
  };

  const views = documentViews();

  const pickerItems: MenuEntry[] = [
    ...(contentDocs?.length
      ? [
          { heading: t("designDoc.documents") },
          ...contentDocs.map((item) => ({
            label: documentTitle(item),
            description: item === mainDesign ? `${t("canvasDoc.main")} · ${item}` : item,
            checked: item === doc,
            onSelect: () => choose(item),
          })),
        ]
      : []),
    ...(agentDocs?.length
      ? [
          ...(contentDocs?.length ? (["separator"] as const) : []),
          { heading: t("designDoc.agentDocs") },
          ...agentDocs.map((item) => ({
            label: documentTitle(item),
            description: item === mainDesign ? `${t("canvasDoc.main")} · ${item}` : item,
            checked: item === doc,
            onSelect: () => choose(item),
          })),
        ]
      : []),
    ...((documents?.length ?? 0) > 0 ? (["separator"] as const) : []),
    { label: t("designDoc.newDocument"), icon: <Plus size="sm" />, onSelect: () => void create() },
  ];

  const toolbar = doc ? (
    <div className="design-doc-tools">
      <DropdownMenu
        placement="bottom-start"
        trigger={(props) => (
          <button
            {...props}
            type="button"
            className="design-doc-switcher"
            title={doc}
            aria-label={t("designDoc.switchDocument", { title: documentTitle(doc) })}
          >
            <FileText size="sm" aria-hidden="true" />
            <span className="design-doc-switcher-name">{documentTitle(doc)}</span>
            {doc === mainDesign ? <StarBold size="xs" className="design-doc-switcher-star" aria-hidden="true" /> : null}
            <ChevronDown size="xs" aria-hidden="true" />
          </button>
        )}
        items={pickerItems}
      />
      {!file.truncated ? <SegmentedControl<DocumentView> size="sm" label={t("canvasDoc.view")} value={view} onChange={setView} options={views} /> : null}
      {!file.truncated && view !== "read" ? (
        <IconButton size="sm" label={t("designDoc.insertPicture")} onClick={() => file.setPicking(true)}>
          <Image size="sm" />
        </IconButton>
      ) : null}
      <DropdownMenu
        placement="bottom-end"
        trigger={(props) => (
          <IconButton {...props} size="sm" label={t("canvasDoc.options")}>
            <MoreHorizontal size="sm" />
          </IconButton>
        )}
        items={[
          {
            label: t("designDoc.reference"),
            icon: <MessageCircle size="sm" />,
            checked: referenced === doc,
            onSelect: () => onReference(referenced === doc ? undefined : { path: doc, title: documentTitle(doc) }),
          },
          {
            label: doc === mainDesign ? t("designDoc.clearMain") : t("canvasDoc.setMain"),
            icon: doc === mainDesign ? <StarBold size="sm" /> : <Star size="sm" />,
            onSelect: () => void toggleMain(doc),
          },
          "separator",
          ...actions.fileItems({ path: doc, folder: false }),
          {
            label: t("canvasDoc.download"),
            icon: <Download size="sm" />,
            disabled: file.text === undefined,
            onSelect: () => file.text !== undefined && download(new Blob([file.text], { type: "text/markdown" }), `${documentTitle(doc) || "document"}.md`),
          },
          "separator",
          actions.deleteItem({ path: doc, folder: false }),
        ]}
      />
    </div>
  ) : documents?.length ? (
    <div className="design-doc-tools">
      <DropdownMenu
        placement="bottom-start"
        trigger={(props) => (
          <IconButton {...props} size="sm" className="design-doc-picker" label={t("designDoc.documents")}>
            <FileText size="md" />
          </IconButton>
        )}
        items={pickerItems}
      />
    </div>
  ) : null;

  const openRelative: OpenFile = (target, details, gallery) => {
    if (isMarkdownFile(target) && documents?.includes(target)) choose(target);
    else onOpenFile?.(target, details, gallery);
  };
  const designFileLinks = useMemo<ProjectFileLinkController | undefined>(
    () =>
      fileLinks
        ? {
            open: (target, suffix) => {
              if (isMarkdownFile(target) && documents?.includes(target)) choose(target);
              else fileLinks.open(target, suffix);
            },
            menu: fileLinks.menu,
          }
        : undefined,
    [choose, documents, fileLinks],
  );

  let content: ReactNode;
  if (!documents) content = <Loading />;
  else if (!doc)
    content = (
      <Empty
        fill
        art={<GameIcon name="book" tone="neutral" size={40} />}
        title={t("designDoc.empty")}
        action={
          <>
            <Button variant="primary" onClick={() => onAskAgent(t("designDoc.writePrompt"))}>
              {t("designDoc.askAgent")}
            </Button>
            <Button onClick={() => void create()}>{t("designDoc.newDocument")}</Button>
          </>
        }
      />
    );
  else
    content = (
      <MarkdownDocument
        key={doc}
        view={file.truncated ? "read" : view}
        text={file.text}
        truncated={file.truncated}
        root={root}
        folder={doc.includes("/") ? doc.slice(0, doc.lastIndexOf("/") + 1) : ""}
        knownFiles={knownFiles}
        onEdit={file.edit}
        onCursor={file.setCursor}
        onTyping={file.setTyping}
        onQuote={onQuote}
        onFile={openRelative}
        fileLinks={designFileLinks}
      />
    );

  return {
    openDocument: choose,
    followRename,
    content: (
      <section className="design-doc-panel" aria-label={t("designDoc.label")}>
        {file.conflict ? <ConflictNotice onUseTheirs={file.useTheirs} onKeepMine={file.keepMine} /> : null}
        {content}
        {file.picking && (
          <MediaPicker
            title={t("designDoc.insertPicture")}
            root={root}
            kinds={["image"]}
            upload="image/*"
            onClose={() => file.setPicking(false)}
            onPick={(items) => {
              file.setPicking(false);
              if (items[0]) void file.insertPicture(items[0]);
            }}
          />
        )}
      </section>
    ),
    toolbar,
  };
}

/** Shared Markdown viewer/editor embedded inside the Code panel when a .md file is selected. */
export function CodeMarkdownView({
  client,
  root,
  filePath,
  knownFiles,
  refreshTick,
  referenced,
  onReference,
  onQuote,
  onOpenFile,
  fileLinks,
  onOpenInDesign,
  onFailed,
}: {
  client: EngineClient;
  root: string;
  filePath: string;
  knownFiles?: ReadonlySet<string>;
  refreshTick?: number;
  referenced?: string;
  onReference?: (document: DesignReference | undefined) => void;
  onQuote?: (text: string) => void;
  onOpenFile: OpenFile;
  fileLinks?: ProjectFileLinkController;
  onOpenInDesign?: (path: string) => void;
  onFailed: (message: string) => void;
}) {
  const [view, setView] = useState<DocumentView>("read");
  const file = useMarkdownFile({ client, root, filePath, active: true, refreshTick, onFailed });
  const views = documentViews();
  const folder = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/") + 1) : "";
  return (
    <div className="design-doc-panel code-markdown-panel">
      <div className="code-markdown-bar">
        {!file.truncated ? <SegmentedControl<DocumentView> size="sm" label={t("canvasDoc.view")} value={view} onChange={setView} options={views} /> : <span />}
        <div className="code-markdown-actions">
          {!file.truncated && view !== "read" ? (
            <IconButton size="sm" label={t("designDoc.insertPicture")} onClick={() => file.setPicking(true)}>
              <Image size="md" />
            </IconButton>
          ) : null}
          {onReference ? (
            <IconButton
              size="sm"
              label={t("designDoc.reference")}
              aria-pressed={referenced === filePath}
              onClick={() => onReference(referenced === filePath ? undefined : { path: filePath, title: documentTitle(filePath) })}
            >
              <MessageCircle size="md" />
            </IconButton>
          ) : null}
          {onOpenInDesign ? (
            <IconButton size="sm" label={t("designDoc.openInDesign")} onClick={() => onOpenInDesign(filePath)}>
              <ExternalLink size="md" />
            </IconButton>
          ) : null}
        </div>
      </div>
      {file.conflict ? <ConflictNotice onUseTheirs={file.useTheirs} onKeepMine={file.keepMine} /> : null}
      <MarkdownDocument
        key={filePath}
        view={file.truncated ? "read" : view}
        text={file.text}
        truncated={file.truncated}
        root={root}
        folder={folder}
        knownFiles={knownFiles}
        onEdit={file.edit}
        onCursor={file.setCursor}
        onTyping={file.setTyping}
        onQuote={onQuote}
        onFile={onOpenFile}
        fileLinks={fileLinks}
      />
      {file.picking && (
        <MediaPicker
          title={t("designDoc.insertPicture")}
          root={root}
          kinds={["image"]}
          upload="image/*"
          onClose={() => file.setPicking(false)}
          onPick={(items) => {
            file.setPicking(false);
            if (items[0]) void file.insertPicture(items[0]);
          }}
        />
      )}
    </div>
  );
}

/** Shared read / edit / split Markdown body with live H2/H3 outline and text-selection "Add to chat". */
export function MarkdownDocument({
  view,
  text,
  truncated = false,
  root,
  folder = "",
  knownFiles,
  onEdit,
  onCursor,
  onTyping,
  onQuote,
  onFile,
  fileLinks,
}: {
  view: DocumentView;
  text?: string;
  truncated?: boolean;
  root: string;
  folder?: string;
  knownFiles?: ReadonlySet<string>;
  onEdit: (text: string) => void;
  onCursor: (at: number) => void;
  onTyping: (typing: boolean) => void;
  onQuote?: (text: string) => void;
  onFile?: OpenFile;
  fileLinks?: ProjectFileLinkController;
}) {
  const page = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<Heading[]>([]);
  const [current, setCurrent] = useState<HTMLElement>();
  const noop = useCallback(() => {}, []);
  const pick = useTextPick(page, t("designDoc.addToChat"), onQuote ?? noop);
  const openMarkdownFile = useCallback(
    (target: string) => {
      if (!onFile) return;
      const gallery: MediaItem[] = [];
      const seen = new Set<string>();
      for (const node of page.current?.querySelectorAll<HTMLElement>("[data-markdown-image]") ?? []) {
        const imagePath = node.dataset.markdownImage;
        if (!imagePath || seen.has(imagePath)) continue;
        seen.add(imagePath);
        gallery.push({ path: imagePath });
      }
      onFile(target, undefined, gallery.length > 1 ? gallery : undefined);
    },
    [onFile],
  );

  useLayoutEffect(() => {
    const headings = [...(page.current?.querySelectorAll<HTMLElement>(".markdown-content h2, .markdown-content h3") ?? [])];
    setOutline(headings.map((element) => ({ level: element.tagName === "H2" ? 2 : 3, text: element.textContent ?? "", element })));
  }, [text, view]);

  const follow = () => {
    const top = page.current?.getBoundingClientRect().top ?? 0;
    setCurrent(outline.filter((item) => item.element.getBoundingClientRect().top - top <= 24).at(-1)?.element);
  };
  useEffect(follow, [outline]);

  if (text === undefined) return <Loading />;
  return (
    <div className={`design-doc is-${view}`}>
      {view === "read" && outline.length ? (
        <nav className="design-doc-outline" aria-label={t("designDoc.outline")}>
          {outline.map((item, index) => (
            <button
              key={index}
              type="button"
              title={item.text}
              aria-current={item.element === current ? "location" : undefined}
              className={`design-doc-outline-item is-h${item.level}${item.element === current ? " is-current" : ""}`}
              onClick={() => item.element.scrollIntoView({ block: "start", behavior: scrollMotion() })}
            >
              {item.text}
            </button>
          ))}
        </nav>
      ) : null}
      {view !== "read" ? (
        <textarea
          className="design-doc-source"
          aria-label={t("canvasDoc.markdown")}
          spellCheck={false}
          value={text}
          onChange={(event) => onEdit(event.target.value)}
          onFocus={() => onTyping(true)}
          onBlur={(event) => {
            onCursor(event.currentTarget.selectionStart);
            onTyping(false);
          }}
        />
      ) : null}
      <div ref={page} className="design-doc-page" hidden={view === "edit"} onMouseUp={onQuote ? pick.onMouseUp : undefined} onScroll={follow}>
        <div className="design-doc-text">
          {text.trim() ? (
            <Markdown text={text} root={root} baseDir={folder || undefined} knownFiles={knownFiles} levels {...(onFile ? { onFile: openMarkdownFile } : {})} fileLinks={fileLinks} />
          ) : (
            <p className="design-doc-blank">{t("canvas.emptyDocument")}</p>
          )}
          {truncated ? <p className="file-content-note">{t("files.truncated")}</p> : null}
        </div>
        {onQuote ? pick.button : null}
      </div>
    </div>
  );
}
