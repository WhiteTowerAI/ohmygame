// The project's file actions, as OhMyGame's code panel's: new file and folder, rename, copy the path, delete, and on
// the computer running the engine opening in the default app, the folder or an editor; the assets panel takes some.
// Deleting can be undone: the engine keeps 7 days of recently deleted (OhMyGame deleted for good).
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../clipboard.ts";
import { ago, isLocal, projectClient } from "../engine.ts";
import { t } from "../i18n.ts";
import { Code2, Copy, ExternalLink, Eye, FilePlus, FileText, FolderOpen, FolderPlus, Pencil, Play, RotateCcw, Trash2 } from "../icons.ts";
import { Button, Dialog, Empty, Input, type MenuEntry, useConfirm, useToast } from "../ui/index.ts";

export interface FileTarget {
  path: string;
  folder: boolean;
}

interface Deleted {
  id: string;
  path: string;
  folder: boolean;
  deletedAt: string;
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const IS_MAC = /Mac/.test(navigator.platform);
const IS_WINDOWS = /Win/.test(navigator.platform);
const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** Engine/Git paths whose write operations are restricted in `edit.ts`. */
export function fileProtection(path: string): "own" | "project-file" | "media" | false {
  const cleaned = path.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  const segments = cleaned.toLowerCase().split("/");
  const top = segments[0] ?? "";
  if (top === ".git") return "own";
  if (top === ".ohmygame") return segments.length > 2 && segments[1] === "media" ? "media" : "own";
  if (cleaned.toLowerCase() === "ohmygame.json") return "project-file";
  return false;
}

/** `path` once `from` is called `to` (or gone, for undefined), when it is `from` or inside it. */
const moved = (path: string, from: string, to: string | undefined) => (path === from || path.startsWith(`${from}/`) ? to && to + path.slice(from.length) : path);

/** The editors on the computer running the engine, looked up once. */
let editorsFound: Promise<{ id: string; name: string }[]> | undefined;

export function useFileActions(
  root: string,
  {
    selected,
    onSelect,
    onChanged,
    onRenamed,
    onDeleted,
    previewHtml,
    previewDocument,
  }: {
    selected: string | undefined;
    onSelect: (path: string | undefined) => void;
    onChanged: () => void;
    onRenamed?: (from: string, to: string) => void;
    onDeleted?: (path: string) => void;
    previewHtml?: (path: string) => (() => void) | undefined;
    previewDocument?: (path: string) => (() => void) | undefined;
  },
) {
  const client = useMemo(() => projectClient(root), [root]);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [naming, setNaming] = useState<{ kind: "file" | "folder"; at: string } | { kind: "rename"; target: FileTarget }>();
  const [showDeleted, setShowDeleted] = useState(false);
  const local = isLocal();
  const [editors, setEditors] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (!local) return;
    let live = true;
    editorsFound ??= client.run("file_open", {}).then(
      (result) => (result.data as { editors: { id: string; name: string }[] }).editors,
      () => [],
    );
    void editorsFound.then((found) => live && setEditors(found));
    return () => {
      live = false;
    };
  }, [client, local]);

  const openWith = async (path: string, way: string) => {
    try {
      await client.run("file_open", { path, with: way });
    } catch (cause) {
      toast({ title: t("files.openFailed"), description: failure(cause), tone: "danger" });
    }
  };
  const restore = async (item: Deleted) => {
    try {
      await client.run("file_restore", { id: item.id });
      onChanged();
      toast({ title: t("files.restored", { path: item.path }) });
      return true;
    } catch (cause) {
      toast({ title: t("files.changeFailed"), description: failure(cause), tone: "danger" });
      return false;
    }
  };
  const remove = async (target: FileTarget) => {
    const confirmed = await confirm({
      title: target.folder ? t("files.deleteFolderTitle") : t("files.deleteFileTitle"),
      description: t("files.deleteNote", { path: target.path }),
      confirmLabel: t("files.delete"),
      danger: true,
    });
    if (!confirmed) return;
    try {
      const item = (await client.run("file_delete", { path: target.path })).data as Deleted;
      if (selected) onSelect(moved(selected, target.path, undefined));
      onDeleted?.(target.path);
      onChanged();
      toast({ title: t("files.deleted", { path: target.path }), action: { label: t("files.undo"), onClick: () => void restore(item) } });
    } catch (cause) {
      toast({ title: t("files.changeFailed"), description: failure(cause), tone: "danger" });
    }
  };

  /** Where a file or folder opens outside the page: only on the computer running the engine. */
  const openItems = (target: FileTarget): MenuEntry[] =>
    local
      ? [
          target.folder
            ? { label: t("files.openFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openWith(target.path, "default") }
            : { label: t("files.openDefault"), icon: <ExternalLink size="sm" />, onSelect: () => void openWith(target.path, "default") },
          ...(target.folder ? [] : [{ label: IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openWith(target.path, "reveal") }]),
          ...editors.map((editor) => ({ label: t("files.openIn", { app: editor.name }), icon: <Code2 size="sm" />, onSelect: () => void openWith(target.path, editor.id) })),
          ...(!target.folder && (IS_MAC || IS_WINDOWS) ? [{ label: IS_MAC ? t("files.openInTextEdit") : t("files.openInNotepad"), icon: <FileText size="sm" />, onSelect: () => void openWith(target.path, "text") }] : []),
        ]
      : [];

  const copyPathItem = (target: FileTarget): MenuEntry => ({
    label: t("files.copyPath"),
    icon: <Copy size="sm" />,
    onSelect: () => void copyText(target.path).then((done) => toast(done ? { title: t("common.copied") } : { title: t("common.copyFailed"), tone: "danger" })),
  });
  /** Renaming and copying the path of a file or folder, for any list of them. */
  const fileItems = (target: FileTarget): MenuEntry[] => [
    { label: t("files.rename"), icon: <Pencil size="sm" />, onSelect: () => setNaming({ kind: "rename", target }) },
    copyPathItem(target),
  ];
  const deleteItem = (target: FileTarget): MenuEntry => ({ label: t("files.delete"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void remove(target) });

  /** A right-clicked file or folder's actions; the tree's empty space (or the More button) has the first ones. */
  const menu = (target?: FileTarget, extra?: MenuEntry[]): MenuEntry[] => {
    const at = target ? (target.folder ? target.path : parentOf(target.path)) : "";
    const opens = target ? openItems(target) : [];
    const previewDoc = target && !target.folder ? previewDocument?.(target.path) : undefined;
    const previewGame = target && !target.folder ? previewHtml?.(target.path) : undefined;
    const previewItems: MenuEntry[] = [
      ...(previewDoc ? [{ label: t("files.preview"), icon: <Eye size="sm" />, onSelect: previewDoc }] : []),
      ...(previewGame ? [{ label: t("files.previewInGame"), icon: <Play size="sm" />, onSelect: previewGame }] : []),
    ];
    const protection = target ? fileProtection(target.path) : false;
    if (target && protection === "own") {
      return [...previewItems, ...(previewItems.length ? ["separator" as const] : []), copyPathItem(target), ...(opens.length ? ["separator" as const, ...opens] : [])];
    }
    const canCreate = !target || protection !== "media";
    const canModify = Boolean(target && protection !== "project-file");
    const items: MenuEntry[] = [...previewItems];
    if (canCreate) {
      if (items.length) items.push("separator");
      items.push(
        { label: t("files.newFile"), icon: <FilePlus size="sm" />, onSelect: () => setNaming({ kind: "file", at }) },
        { label: t("files.newFolder"), icon: <FolderPlus size="sm" />, onSelect: () => setNaming({ kind: "folder", at }) },
      );
    }
    if (target) {
      if (items.length) items.push("separator");
      items.push(...(canModify ? fileItems(target) : [copyPathItem(target)]));
    } else {
      if (items.length) items.push("separator");
      items.push({ label: t("files.recentlyDeleted"), icon: <RotateCcw size="sm" />, onSelect: () => setShowDeleted(true) });
      if (extra?.length) items.push("separator", ...extra);
    }
    if (opens.length) items.push("separator", ...opens);
    if (target && canModify) items.push("separator", deleteItem(target));
    return items;
  };

  const dialogs = (
    <>
      {naming && (
        <NameDialog
          title={naming.kind === "rename" ? t("files.renameTitle", { name: nameOf(naming.target.path) }) : naming.kind === "file" ? t("files.newFile") : t("files.newFolder")}
          initial={naming.kind === "rename" ? nameOf(naming.target.path) : ""}
          onClose={() => setNaming(undefined)}
          onSave={async (name) => {
            if (naming.kind === "rename") {
              const { path } = (await client.run("file_rename", { path: naming.target.path, name })).data as { path: string };
              if (selected) onSelect(moved(selected, naming.target.path, path));
              onRenamed?.(naming.target.path, path);
            } else {
              const { path } = (await client.run("file_new", { path: naming.at ? `${naming.at}/${name}` : name, folder: naming.kind === "folder" })).data as { path: string };
              if (naming.kind === "file") onSelect(path);
            }
            setNaming(undefined);
            onChanged();
          }}
        />
      )}
      {showDeleted && <RecentlyDeleted root={root} onClose={() => setShowDeleted(false)} onRestore={restore} />}
      {confirmDialog}
    </>
  );
  return { menu, fileItems, deleteItem, openItems, dialogs, local };
}

/** A name for a new file or folder, or a new name: as OhMyGame's, the name alone and why it couldn't be used. */
function NameDialog({ title, initial, onClose, onSave }: { title: string; initial: string; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const typed = name.trim();
  // On opening, the name without its extension is picked, as editors do; focusing again later leaves the text alone.
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const dot = initial.lastIndexOf(".");
    field.current?.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="sm"
      title={title}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" type="submit" form="file-name" disabled={busy || !typed}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        id="file-name"
        onSubmit={(event) => {
          event.preventDefault();
          if (!typed || typed === initial) return onClose();
          setBusy(true);
          setFailed(undefined);
          onSave(typed).catch((cause: unknown) => {
            setFailed(failure(cause));
            setBusy(false);
          });
        }}
      >
        <div className="ui-field">
          <div className="ui-field-control">
            <Input
              aria-label={t("files.name")}
              aria-describedby={failed ? "file-name-error" : undefined}
              aria-invalid={failed ? true : undefined}
              value={name}
              onChange={(event) => setName(event.target.value)}
              ref={field}
              spellCheck={false}
            />
            {failed ? (
              <p id="file-name-error" className="ui-field-error">
                {failed}
              </p>
            ) : null}
          </div>
        </div>
      </form>
    </Dialog>
  );
}

/** What was deleted in the last 7 days, newest first, each with a way back. */
function RecentlyDeleted({ root, onClose, onRestore }: { root: string; onClose: () => void; onRestore: (item: Deleted) => Promise<boolean> }) {
  const [items, setItems] = useState<Deleted[]>();
  useEffect(() => {
    let live = true;
    void projectClient(root)
      .run("file_restore", {})
      .then(
        (result) => live && setItems((result.data as { deleted: Deleted[] }).deleted),
        () => live && setItems([]),
      );
    return () => {
      live = false;
    };
  }, [root]);
  let body: ReactNode = null;
  if (items && !items.length) body = <Empty title={t("files.nothingDeleted")} />;
  else if (items)
    body = (
      <ul className="recently-deleted">
        {items.map((item) => (
          <li key={item.id}>
            {item.folder ? <FolderOpen size="sm" aria-hidden="true" /> : <FileText size="sm" aria-hidden="true" />}
            <span className="recently-deleted-path" title={item.path}>
              {item.path}
            </span>
            <span className="recently-deleted-time">{ago(item.deletedAt)}</span>
            <Button size="sm" onClick={() => void onRestore(item).then((done) => done && setItems((list) => list?.filter((each) => each.id !== item.id)))}>
              {t("files.restore")}
            </Button>
          </li>
        ))}
      </ul>
    );
  return (
    <Dialog open onClose={onClose} size="sm" title={t("files.recentlyDeleted")}>
      {body}
    </Dialog>
  );
}
