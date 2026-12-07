// The Design panel, as OhMyGame's (design-document-panel.tsx): the project's game design, the canvas document agents
// read as the game's design (canvas/index.json's `mainDocumentId`, which both apps keep). It reads like a document
// with its outline beside it, edits as Markdown, or both side by side; it goes into the next message whole
// ("Reference in chat") or as the text picked in it ("Add to chat"). The documents are the canvas's, read and changed
// through `omg canvas documents|document`, so the canvas and this panel show the same ones (docs/research/gaps.zh-CN.md §3).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { EngineClient } from "@omg/client";
import type { CanvasChangedEvent } from "@omg/protocol";
import { onEvents } from "../engine.ts";
import { Download, FileText, MessageCircle, MoreHorizontal, Plus, Spinner, Star } from "../icons.ts";
import { t } from "../i18n.ts";
import { Markdown } from "../markdown.tsx";
import { Button, DropdownMenu, Empty, IconButton, SegmentedControl, scrollMotion } from "../ui/index.ts";

type View = "read" | "edit" | "split";
interface Listed {
  id: string;
  title: string;
  main?: true;
}
interface Heading {
  level: 2 | 3;
  text: string;
  element: HTMLElement;
}
/** The height the Add to chat button takes beside a selection. */
const PICK_ROOM = 40;
/** Typing is saved once it pauses this long, and when the editor is left. */
const SAVE_AFTER_MS = 600;
/** What the agent is asked when there is no document, as OhMyGame's. */
const WRITE_ONE = "Write a game design document for this project and make it the main design document.";

export interface DesignReference {
  id: string;
  title: string;
}

/** The panel and its toolbar; the state lives with the project page, so the toolbar and the panel share it. */
export function useDesign({ client, root, referenced, onReference, onQuote, onAskAgent, onFailed }: {
  client: EngineClient;
  root: string;
  /** The document the next message carries, if any. */
  referenced?: string;
  onReference: (document: DesignReference | undefined) => void;
  onQuote: (text: string) => void;
  onAskAgent: (text: string) => void;
  onFailed: (message: string) => void;
}): { content: ReactNode; toolbar: ReactNode } {
  const storageKey = `design-document:${root}`;
  const [documents, setDocuments] = useState<Listed[]>();
  const [chosen, setChosen] = useState<string | undefined>(() => {
    try {
      return localStorage.getItem(storageKey) ?? undefined;
    } catch {
      return undefined;
    }
  });
  const [markdown, setMarkdown] = useState<{ id: string; text: string }>();
  const [draft, setDraft] = useState<string>();
  const [view, setView] = useState<View>("read");
  const doc = documents?.find((each) => each.id === chosen) ?? documents?.find((each) => each.main) ?? documents?.[0];
  // The page's callbacks change every render; what is said goes to the latest.
  const failed = useRef(onFailed);
  failed.current = onFailed;
  const say = useCallback((cause: unknown) => failed.current(cause instanceof Error ? cause.message : String(cause)), []);

  // The list, and the shown document's text; again when the canvas changes, unless the person is typing in it.
  const typing = useRef(false);
  const saving = useRef(false);
  const load = useCallback(async () => {
    try {
      const listed = (await client.run("canvas_documents", {})).data as { documents: Listed[] };
      setDocuments(listed.documents);
    } catch (cause) {
      setDocuments([]);
      say(cause);
    }
  }, [client, say]);
  const read = useCallback(
    async (id: string) => {
      try {
        const result = (await client.run("canvas_documents", { document: id })).data as { document: { markdown: string } };
        setMarkdown({ id, text: result.document.markdown });
        // What is being typed or saved stays shown; the next read after it shows what was saved.
        if (!typing.current && !saving.current) setDraft(undefined);
      } catch (cause) {
        say(cause);
      }
    },
    [client, say],
  );
  useEffect(() => {
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onEvents((event) => {
      if (event.type !== "canvas.changed" || (event.data as CanvasChangedEvent).project !== root) return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 60);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [load, root]);
  // Read again whenever the list is (a change anywhere comes as a new list).
  useEffect(() => {
    if (doc) void read(doc.id);
    else setMarkdown(undefined);
  }, [doc?.id, documents, read]);

  const choose = (id: string) => {
    void flush();
    setChosen(id);
    setDraft(undefined);
    try {
      localStorage.setItem(storageKey, id);
    } catch {
      /* The picker still works without storage. */
    }
  };

  // Edits: kept as a draft while typing, saved when typing pauses and when the editor is left.
  const pending = useRef<{ id: string; text: string } | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    const save = pending.current;
    pending.current = undefined;
    if (!save) return;
    saving.current = true;
    try {
      await client.run("canvas_document", { document: save.id, markdown: save.text });
    } catch (cause) {
      say(cause);
    } finally {
      saving.current = false;
    }
  }, [client, say]);
  useEffect(() => () => void flush(), [flush]);
  const edit = (text: string) => {
    if (!doc) return;
    setDraft(text);
    pending.current = { id: doc.id, text };
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), SAVE_AFTER_MS);
  };

  const create = async () => {
    try {
      const result = (await client.run("canvas_edit", { edits: [{ op: "add", type: "document", title: t("canvas.untitled"), markdown: "" }] })).data as { added?: string[] };
      const listed = (await client.run("canvas_documents", {})).data as { documents: (Listed & { node?: string })[] };
      setDocuments(listed.documents);
      const made = listed.documents.find((each) => each.node && result.added?.includes(each.node));
      if (made) {
        choose(made.id);
        setView("edit");
      }
    } catch (cause) {
      say(cause);
    }
  };
  const setMain = async (id: string) => {
    try {
      await client.run("canvas_document", { document: id, main: true });
      await load();
    } catch (cause) {
      say(cause);
    }
  };
  const text = draft ?? (markdown && markdown.id === doc?.id ? markdown.text : undefined);
  const download = () => {
    if (!doc || text === undefined) return;
    const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
    const link = window.document.createElement("a");
    link.href = url;
    link.download = `${doc.title || "document"}.md`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const views: { value: View; label: string }[] = [
    { value: "read", label: t("designDoc.read") },
    { value: "edit", label: t("designDoc.edit") },
    { value: "split", label: t("designDoc.split") },
  ];
  const toolbar = doc ? (
    <div className="design-doc-tools">
      <DropdownMenu
        placement="bottom-start"
        trigger={(props) => (
          <IconButton {...props} size="sm" className="design-doc-picker" label={t("designDoc.switchDocument", { title: doc.title })}>
            <FileText size="md" />
          </IconButton>
        )}
        items={[
          { heading: t("designDoc.documents") },
          ...(documents ?? []).map((each) => ({ label: each.title, ...(each.main ? { description: t("canvasDoc.main") } : {}), checked: each.id === doc.id, onSelect: () => choose(each.id) })),
          "separator" as const,
          { label: t("designDoc.newDocument"), icon: <Plus size="sm" />, onSelect: () => void create() },
        ]}
      />
      <SegmentedControl<View> size="sm" label={t("canvasDoc.view")} value={view} onChange={setView} options={views} />
      <DropdownMenu
        placement="bottom-end"
        trigger={(props) => (
          <IconButton {...props} size="sm" label={t("canvasDoc.options")}>
            <MoreHorizontal size="md" />
          </IconButton>
        )}
        items={[
          { label: t("designDoc.reference"), icon: <MessageCircle size="sm" />, checked: referenced === doc.id, onSelect: () => onReference(referenced === doc.id ? undefined : { id: doc.id, title: doc.title }) },
          { label: doc.main ? t("canvasDoc.main") : t("canvasDoc.setMain"), icon: <Star size="sm" />, disabled: Boolean(doc.main), onSelect: () => void setMain(doc.id) },
          { label: t("canvasDoc.download"), icon: <Download size="sm" />, disabled: text === undefined, onSelect: download },
        ]}
      />
    </div>
  ) : null;

  let content: ReactNode;
  if (!documents) content = <Spinner size="md" />;
  else if (!doc)
    content = (
      <Empty
        fill
        icon={<FileText size="md" />}
        title={t("designDoc.empty")}
        description={t("designDoc.emptyDetail")}
        action={
          <>
            <Button variant="primary" onClick={() => onAskAgent(WRITE_ONE)}>
              {t("designDoc.askAgent")}
            </Button>
            <Button onClick={() => void create()}>{t("designDoc.newDocument")}</Button>
          </>
        }
      />
    );
  else
    content = (
      <DesignDocument
        key={doc.id}
        view={view}
        text={text}
        onEdit={edit}
        onTyping={(now) => {
          typing.current = now;
          if (!now) void flush();
        }}
        onQuote={onQuote}
      />
    );
  return { content: <section className="design-doc-panel" aria-label={t("designDoc.label")}>{content}</section>, toolbar };
}

function DesignDocument({ view, text, onEdit, onTyping, onQuote }: { view: View; text?: string; onEdit: (text: string) => void; onTyping: (typing: boolean) => void; onQuote: (text: string) => void }) {
  const page = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<Heading[]>([]);
  const [current, setCurrent] = useState<HTMLElement>();
  const [pick, setPick] = useState<{ text: string; x: number; y: number; below: boolean }>();
  // The outline is the rendered document's sections.
  useLayoutEffect(() => {
    const headings = [...(page.current?.querySelectorAll<HTMLElement>(".markdown-content h2, .markdown-content h3") ?? [])];
    setOutline(headings.map((element) => ({ level: element.tagName === "H2" ? 2 : 3, text: element.textContent ?? "", element })));
  }, [text, view]);
  // The section being read: the last heading above the top of the page.
  const follow = () => {
    const top = page.current?.getBoundingClientRect().top ?? 0;
    setCurrent(outline.filter((item) => item.element.getBoundingClientRect().top - top <= 24).at(-1)?.element);
  };
  useEffect(follow, [outline]);
  // Text picked in the document offers itself to the chat.
  const onPick = (event: MouseEvent) => {
    const selection = getSelection();
    const picked = selection?.toString().trim();
    if (!picked || !selection?.rangeCount || !page.current) return setPick(undefined);
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    const frame = page.current.getBoundingClientRect();
    // Above the selection, or below it when that would leave the page; always in view.
    const below = rect.top - frame.top < PICK_ROOM;
    const y = Math.min(Math.max(below ? rect.bottom - frame.top : rect.top - frame.top, below ? 0 : PICK_ROOM), frame.height - (below ? PICK_ROOM : 0));
    const x = Math.min(Math.max(rect.left - frame.left + rect.width / 2, PICK_ROOM * 2), frame.width - PICK_ROOM * 2);
    setPick({ text: picked, x, y: y + page.current.scrollTop, below });
    event.stopPropagation();
  };
  if (text === undefined) return <Spinner size="md" />;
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
          onBlur={() => onTyping(false)}
        />
      ) : null}
      <div ref={page} className="design-doc-page" hidden={view === "edit"} onMouseUp={onPick} onScroll={follow}>
        <div className="design-doc-text">{text.trim() ? <Markdown text={text} levels /> : <p className="design-doc-blank">{t("canvas.emptyDocument")}</p>}</div>
        {pick ? (
          <button
            type="button"
            className={`design-doc-pick${pick.below ? " is-below" : ""}`}
            style={{ left: pick.x, top: pick.y }}
            onMouseUp={(event) => event.stopPropagation()}
            onClick={() => {
              onQuote(pick.text);
              setPick(undefined);
              getSelection()?.removeAllRanges();
            }}
          >
            <MessageCircle size="sm" />
            {t("designDoc.addToChat")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
