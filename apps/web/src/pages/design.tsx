// The Design panel, as OhMyGame's (design-document-panel.tsx): the project's game design, the canvas document agents
// read as the game's design (.ohmygame/canvas/index.json's `mainDocumentId`, the old app's field). It reads like a document
// with its outline beside it, edits as Markdown, or both side by side; it goes into the next message whole
// ("Reference in chat") or as the text picked in it ("Add to chat"). The documents are the canvas's, read and changed
// through `omg canvas documents|document`, so the canvas and this panel show the same ones. A save says what it was
// written from: one changed meanwhile (an agent's edit) isn't overwritten, and the person picks which to keep.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { EngineClient } from "@omg/client";
import type { CanvasChangedEvent } from "@omg/protocol";
import { onNewEvents } from "../engine.ts";
import { Download, FileText, Image, MessageCircle, MoreHorizontal, Plus, Star } from "../icons.ts";
import { t } from "../i18n.ts";
import { Markdown } from "../markdown.tsx";
import { Alert, Button, DropdownMenu, Empty, IconButton, Loading, SegmentedControl, scrollMotion } from "../ui/index.ts";
import { GameIcon } from "../game-icon.tsx";
import { useTextPick } from "./text-pick.tsx";
import { keepChoice } from "../choices.ts";
import { intoProject, MediaPicker } from "./media-picker.tsx";
import { download } from "../download.ts";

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
/** Typing is saved once it pauses this long, and when the editor is left. */
const SAVE_AFTER_MS = 600;
/** What the agent is asked when there is no document, as OhMyGame's. */
const WRITE_ONE = "Write a game design document for this project and make it the main design document.";

export interface DesignReference {
  id: string;
  title: string;
}

/** The panel and its toolbar; the state lives with the project page, so the toolbar and the panel share it. */
export function useDesign({ client, root, active = true, referenced, onReference, onQuote, onAskAgent, onFailed }: {
  client: EngineClient;
  root: string;
  /** False while the Design panel is closed so canvas edits don't trigger unused document fetches. */
  active?: boolean;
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
  /** The document being saved. */
  const saving = useRef<string | undefined>(undefined);
  /** Each document's text as last read or saved: what a draft of it is written from. */
  const bases = useRef(new Map<string, string>());
  /** Saves refused because the document changed meanwhile: the person's text for each, kept until they choose. */
  const [conflicts, setConflicts] = useState<Record<string, string>>({});
  const conflict = doc && conflicts[doc.id] !== undefined ? { id: doc.id, text: conflicts[doc.id]! } : undefined;
  const settle = (id: string, text?: string) =>
    setConflicts(({ [id]: _settled, ...rest }) => (text === undefined ? rest : { ...rest, [id]: text }));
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
        if (!typing.current && saving.current !== id && pending.current?.id !== id) {
          bases.current.set(id, result.document.markdown);
          setDraft(undefined);
        }
      } catch (cause) {
        say(cause);
      }
    },
    [client, say],
  );
  useEffect(() => {
    if (!active) return;
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onNewEvents((event) => {
      if (event.type !== "canvas.changed" || (event.data as CanvasChangedEvent).project !== root) return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 60);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [active, load, root]);
  // Read again whenever the list is (a change anywhere comes as a new list).
  useEffect(() => {
    if (!active) return;
    if (doc) void read(doc.id);
    else setMarkdown(undefined);
  }, [active, doc?.id, documents, read]);

  // A document left with a refused save keeps it: it shows again, still to be chosen, on coming back.
  const choose = (id: string) => {
    void flush();
    setChosen(id);
    setDraft(undefined);
    keepChoice(storageKey, id);
  };

  // Edits: kept as a draft while typing, saved when typing pauses and when the editor is left. `force` keeps the
  // person's text over a change made meanwhile.
  const pending = useRef<{ id: string; text: string } | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(
    async (force = false) => {
      clearTimeout(timer.current);
      const save = pending.current;
      pending.current = undefined;
      if (!save) return;
      saving.current = save.id;
      const from = force ? undefined : bases.current.get(save.id);
      try {
        await client.run("canvas_document", { document: save.id, markdown: save.text, ...(from !== undefined ? { base: from } : {}) });
        bases.current.set(save.id, save.text);
        settle(save.id);
      } catch (cause) {
        if ((cause as { body?: { code?: string } }).body?.code === "conflict") settle(save.id, save.text);
        else say(cause);
      } finally {
        saving.current = undefined;
      }
    },
    [client, say],
  );
  useEffect(() => () => void flush(), [flush]);
  const edit = (text: string) => {
    if (!doc) return;
    setDraft(text);
    // Until the person chooses, nothing more is saved over the other change.
    if (conflict) return settle(doc.id, text);
    pending.current = { id: doc.id, text };
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), SAVE_AFTER_MS);
  };
  // A picture from the assets, as Markdown where the editor's cursor was (else at the end); one from elsewhere is copied in.
  const cursor = useRef<number | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  const insertPicture = async (item: Parameters<typeof intoProject>[1]) => {
    const into = doc?.id;
    try {
      const path = await intoProject(root, item);
      // Into the text as it is now: the person may have typed, or gone to another document, while it was copied.
      if (shown.current.id !== into) return;
      const current = shown.current.text;
      const at = Math.min(cursor.current ?? current.length, current.length);
      const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
      const picture = `![${name}](${/[\s()]/.test(path) ? `<${path}>` : path})`;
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
    settle(conflict.id);
    setDraft(undefined);
    void read(conflict.id);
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
  const text = conflict?.text ?? draft ?? (markdown && markdown.id === doc?.id ? markdown.text : undefined);
  const shown = useRef({ id: doc?.id, text: text ?? "" });
  shown.current = { id: doc?.id, text: text ?? "" };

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
      {view !== "read" ? (
        <IconButton size="sm" label={t("designDoc.insertPicture")} onClick={() => setPicking(true)}>
          <Image size="md" />
        </IconButton>
      ) : null}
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
          { label: t("canvasDoc.download"), icon: <Download size="sm" />, disabled: text === undefined, onSelect: () => text !== undefined && download(new Blob([text], { type: "text/markdown" }), `${doc.title || "document"}.md`) },
        ]}
      />
    </div>
  ) : null;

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
        root={root}
        onCursor={(at) => (cursor.current = at)}
        onTyping={(now) => {
          typing.current = now;
          if (!now) void flush();
        }}
        onQuote={onQuote}
      />
    );
  return {
    content: (
      <section className="design-doc-panel" aria-label={t("designDoc.label")}>
        {conflict ? (
          <div className="design-doc-notice">
            <Alert
              tone="danger"
              title={t("designDoc.conflict")}
              action={
                <>
                  <Button size="sm" onClick={useTheirs}>
                    {t("designDoc.useTheirs")}
                  </Button>
                  <Button size="sm" variant="primary" onClick={keepMine}>
                    {t("designDoc.keepMine")}
                  </Button>
                </>
              }
            />
          </div>
        ) : null}
        {content}
        {picking && (
          <MediaPicker
            title={t("designDoc.insertPicture")}
            root={root}
            kinds={["image"]}
            upload="image/*"
            onClose={() => setPicking(false)}
            onPick={(items) => {
              setPicking(false);
              if (items[0]) void insertPicture(items[0]);
            }}
          />
        )}
      </section>
    ),
    toolbar,
  };
}

function DesignDocument({ view, text, root, onEdit, onCursor, onTyping, onQuote }: { view: View; text?: string; root: string; onEdit: (text: string) => void; onCursor: (at: number) => void; onTyping: (typing: boolean) => void; onQuote: (text: string) => void }) {
  const page = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<Heading[]>([]);
  const [current, setCurrent] = useState<HTMLElement>();
  const pick = useTextPick(page, t("designDoc.addToChat"), onQuote);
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
      <div ref={page} className="design-doc-page" hidden={view === "edit"} onMouseUp={pick.onMouseUp} onScroll={follow}>
        <div className="design-doc-text">{text.trim() ? <Markdown text={text} root={root} levels /> : <p className="design-doc-blank">{t("canvas.emptyDocument")}</p>}</div>
        {pick.button}
      </div>
    </div>
  );
}
