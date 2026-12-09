// The chat's composer: the message box with pictures and files, picks from the game and canvas, the / menu,
// messages queued or sent later, and the model picker (chat.tsx holds the chat's state).
import { sendsMessage } from "../preferences.ts";
import { EngineCallError } from "@omg/client";
import type { ChatCommand, ChatLater, ChatQueued } from "@omg/protocol";
import { type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fileUrl, upload } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { ArrowUp, Bolt, ClipboardList, Clock, CornerDownRight, FileText, Layers3, Skill as SkillMark, MousePointer2, Pencil, Plus, Spinner, Stop, Trash2, Upload, WandSparkles, X } from "../icons.ts";
import { DropdownMenu, Kbd } from "../ui/index.ts";
import type { CanvasFocus } from "./canvas.tsx";
import { MediaPicker, type Picked } from "./media-picker.tsx";
import { size } from "./file-history.tsx";
import { AgentUsageInline } from "./agent-usage.tsx";
import { ModelPicker } from "./model-picker.tsx";
import { type PickedElement, type ChatState, pickLabel } from "./chat.tsx";

/** OhMyGame's prompt box: the text, then the agent in the model selector's place, then send or stop. */
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

const MAX_PICTURES = 4;

const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

const PICTURE_FILE = /\.(png|jpe?g|webp|gif)$/i;

/** Other files, as OhMyGame's attachments: each up to 500 MB, a thousand and 1 GB at a time. */
const MAX_FILES = 1000;

const MAX_FILE_BYTES = 500 * 1024 ** 2;

const MAX_FILES_BYTES = 1024 ** 3;

const PICTURE_TYPE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

/** A picture picked from a project, as a file to send like one from this computer. */
async function pictureOf(item: Picked | File): Promise<File> {
  if (item instanceof File) return item;
  const response = await fetch(fileUrl(item.root, item.path));
  if (!response.ok) throw new Error(t("chat.pictureFailed"));
  const name = item.path.slice(item.path.lastIndexOf("/") + 1);
  return new File([await response.blob()], name, { type: PICTURE_TYPE[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "" });
}

interface Picture {
  id: string;
  file: File;
  url: string;
}

/** A file to send that isn't shown as a picture: uploaded when the message goes. */
interface Attached {
  id: string;
  file: File;
}

const dataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** OhMyGame's prompt box: what to say, pictures to send with it, the agent and its model, Send or Stop. */
/** "Levels (2 selected)": a canvas board a message is about, as OhMyGame's chips name it. */
export const focusLabel = (name: string, selected: number) => `${name}${selected ? t("chat.selectedCount", { count: selected }) : ""}`;

/** Elements picked in the game, which go with the next message and leave with it. */
/** What other panels put on the next message: the Design panel's document and quotes, the canvas's style Skill. */
export interface Asks {
  /** A canvas document the message carries whole. */
  document?: { id: string; title: string };
  dropDocument: () => void;
  /** Text picked in a document, quoted into the box; a new `at` quotes again. */
  quote?: { text: string; at: number };
  /** Counts up each time "Save style as Skill" is asked for. */
  style: number;
  /** Words put in the box once, replacing what's there ("Try it" from the plugins page). */
  draft?: string;
  /** The chat was started to make a Skill (Skills › Add › Make with AI): the first message asks for one. */
  skill?: boolean;
}

export interface Picks {
  list: PickedElement[];
  remove: (index: number) => void;
  sent: (sent: PickedElement[]) => void;
}

/** What each project's box says, unsent: it stays when the page is drawn again (a resync after the engine restarted). */
const unsent = new Map<string, string>();

export function Composer({ state, busy, blocked, placeholder, focus, picks, asks }: { state: ChatState; busy: boolean; blocked?: boolean; placeholder?: string; focus?: CanvasFocus; picks?: Picks; asks?: Asks }) {
  // As OhMyGame's: the open board goes with each message until taken off; a new board or selection brings it back.
  const focusKey = focus ? `${focus.board}:${focus.nodes.join(",")}` : undefined;
  const [dismissed, setDismissed] = useState<string>();
  const carried = focus && focusKey !== dismissed ? focus : undefined;
  const [text, setText] = useState(() => unsent.get(state.root) ?? "");
  useEffect(() => {
    if (text) unsent.set(state.root, text);
    else unsent.delete(state.root);
  }, [state.root, text]);
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [attached, setAttached] = useState<Attached[]>([]);
  const [notice, setNotice] = useState<string>();
  const [dropping, setDropping] = useState(false);
  const [sending, setSending] = useState(false);
  // "Save as Skill" picked from the / menu: the next message asks for it.
  // "Save as Skill" picked from the / menu, or "Save style as Skill" from the canvas's pictures: the next message asks for it.
  // "make": Skills › Add › Make with AI opened this new chat; the message says what the Skill is for.
  const [savingSkill, setSavingSkill] = useState<false | "skill" | "style" | "make">(() => (asks?.skill ? "make" : false));
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const depth = useRef(0);
  const slash = useSlashMenu(text, state);
  // As OhMyGame's: the canvas asks for a style Skill; picked text from the Design panel is quoted into the box.
  const styleAsked = asks?.style ?? 0;
  useEffect(() => {
    if (!styleAsked) return;
    setSavingSkill("style");
    field.current?.focus();
  }, [styleAsked]);
  const drafted = asks?.draft;
  useEffect(() => {
    if (!drafted) return;
    setText(drafted);
    field.current?.focus();
  }, [drafted]);
  const quoted = asks?.quote;
  useEffect(() => {
    if (!quoted) return;
    const block = `${quoted.text.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
    setText((written) => (written.trim() ? `${written.trimEnd()}\n\n${block}` : block));
    field.current?.focus();
  }, [quoted]);
  // Grows with what is written; the editor's own max-height caps it. Text put in before the box is on the page (it
  // waits in a detached holder until the chat panel takes it) is measured again once the box has its width.
  const fit = useCallback(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, []);
  useLayoutEffect(fit, [text, fit]);
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    let width = element.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (element.offsetWidth === width) return;
      width = element.offsetWidth;
      fit();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [fit]);
  // The previews' object URLs go with the composer.
  const shown = useRef(pictures);
  shown.current = pictures;
  useEffect(() => () => shown.current.forEach((picture) => URL.revokeObjectURL(picture.url)), []);

  // Any file, as OhMyGame's: the agent sees a small picture, while there is room for one; it gets the rest's paths.
  const add = (files: File[]) => {
    const shownPictures: File[] = [];
    const others: File[] = [];
    for (const file of files) (PICTURE_TYPES.includes(file.type) && file.size <= MAX_PICTURE_BYTES && pictures.length + shownPictures.length < MAX_PICTURES ? shownPictures : others).push(file);
    if (others.some((file) => file.size > MAX_FILE_BYTES)) return setNotice(t("chat.fileTooLarge"));
    if (attached.length + others.length > MAX_FILES) return setNotice(t("chat.tooManyFiles"));
    if ([...attached.map((each) => each.file), ...others].reduce((sum, file) => sum + file.size, 0) > MAX_FILES_BYTES) return setNotice(t("chat.filesTooLarge"));
    setNotice(undefined);
    setPictures((list) => [...list, ...shownPictures.map((file) => ({ id: crypto.randomUUID(), file, url: URL.createObjectURL(file) }))]);
    setAttached((list) => [...list, ...others.map((file) => ({ id: crypto.randomUUID(), file }))]);
  };
  const remove = (id: string) =>
    setPictures((list) => {
      const gone = list.find((picture) => picture.id === id);
      if (gone) URL.revokeObjectURL(gone.url);
      return list.filter((picture) => picture.id !== id);
    });

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    // Asking for a Skill needs no words of its own; what's written adds to it.
    const message = text.trim() || (savingSkill === "style" ? SAVE_STYLE_TEXT : savingSkill && savingSkill !== "make" ? SAVE_SKILL_TEXT : "");
    // While the agent works the message waits in the chat's queue, above the box.
    if (!message || sending || blocked) return;
    // `/later <when> [message]`: set to go later, as OhMyGame's; text only.
    const later = /^\/later(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/i.exec(message);
    if (later) {
      if (!later[1]) return setNotice(t("chat.laterInvalid"));
      if (pictures.length || attached.length || carried || picks?.list.length || savingSkill || asks?.document) return setNotice(t("chat.laterTextOnly"));
      setSending(true);
      try {
        await state.schedule(later[1], later[2]?.trim() || undefined);
        setText("");
        setNotice(undefined);
      } catch (cause) {
        setNotice(cause instanceof EngineCallError && cause.body.code === "invalid_input" ? t(later[1].toLowerCase() === "limit" ? "chat.laterNoLimit" : "chat.laterInvalid") : cause instanceof Error ? cause.message : String(cause));
      }
      setSending(false);
      return;
    }
    // A style is read from the pictures selected on the open canvas.
    if (savingSkill === "style" && !carried?.nodes.length) return setNotice(t("chat.stylePictures"));
    setSending(true);
    try {
      const elements = picks?.list ?? [];
      // Files go up first (PUT /v1/uploads); the message takes them from there.
      const files = await Promise.all(attached.map(async (each) => ({ path: await upload(each.file, each.file.name), name: each.file.name })));
      await state.send(message, await Promise.all(pictures.map((picture) => dataUrl(picture.file))), carried, elements, Boolean(savingSkill), state.planning, files, { ...(savingSkill === "style" ? { style: true } : {}), ...(asks?.document ? { document: asks.document.id } : {}) });
      picks?.sent(elements);
      if (asks?.document) asks.dropDocument();
      setSavingSkill(false);
      setText("");
      pictures.forEach((picture) => URL.revokeObjectURL(picture.url));
      setPictures([]);
      setAttached([]);
      setNotice(undefined);
    } catch (cause) {
      // A message that went wrong is said in the timeline; an upload that did, here. The text and files stay to try again.
      if (!(cause instanceof EngineCallError)) setNotice(cause instanceof Error ? cause.message : String(cause));
    }
    setSending(false);
  };
  const pick = (item: MenuCommand) => {
    if (item.builtin === "skill") {
      setSavingSkill("skill");
      setText("");
    } else if (item.builtin === "later") setText("/later ");
    else if (item.builtin === "plan") {
      state.setPlanning(!state.planning);
      setText("");
    }
    else setText(`/${item.name} `);
    field.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash.onKeyDown(event, pick)) return;
    if (sendsMessage(event)) {
      event.preventDefault();
      void submit();
    }
  };
  const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");
  const drop = {
    onDragEnter: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setDropping(true);
    },
    onDragOver: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDropping(false);
    },
    onDrop: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current = 0;
      setDropping(false);
      add([...event.dataTransfer.files]);
    },
    onPaste: (event: ClipboardEvent) => {
      const files = [...event.clipboardData.files];
      if (!files.length) return;
      event.preventDefault();
      add(files);
    },
  };

  return (
    <div className="composer">
      <ScheduledMessages
        items={state.later}
        onEdit={(item) => {
          // Back into the box as the command that sets it again (a missed one as plain text), as OhMyGame's.
          void state.unschedule(item.id).then(() => {
            setText(item.missed ? item.text : `/later ${Math.max(1, Math.ceil((Date.parse(item.at) - Date.now()) / 60_000))}m ${item.text}`);
            field.current?.focus();
          });
        }}
        onRemove={(id) => void state.unschedule(id)}
      />
      <MessageQueue
        items={state.queued}
        steers={Boolean(state.agents.find((candidate) => candidate.name === state.agent)?.steers)}
        onEdit={(item) => {
          // Back into the box to change and send again; the old text there is kept below it.
          void state.unqueue(item.id).then(() => {
            setText((written) => (written.trim() ? `${item.text}\n\n${written}` : item.text));
            field.current?.focus();
          });
        }}
        onSendNow={state.sendNow}
        onRemove={(id) => void state.unqueue(id)}
      />
      <form className={`prompt-box prompt-box-project${dropping ? " prompt-box-drop-active" : ""}`} onSubmit={submit} {...drop}>
        {dropping ? <div className="prompt-box-drop-overlay">{t("chat.dropFiles")}</div> : null}
        {carried || picks?.list.length || savingSkill || asks?.document ? (
          <div className="composer-contexts" aria-label={t("chat.contexts")}>
            {savingSkill ? (
              <div className="composer-context">
                <SkillMark size={12} />
                <span>{t(SKILL_LABELS[savingSkill])}</span>
                <button type="button" onClick={() => setSavingSkill(false)} aria-label={t("chat.removeContext", { label: t(SKILL_LABELS[savingSkill]) })}>
                  <X size="xs" />
                </button>
              </div>
            ) : null}
            {asks?.document ? (
              <div className="composer-context" title={asks.document.title}>
                <FileText size={12} />
                <span>{asks.document.title}</span>
                <button type="button" onClick={asks.dropDocument} aria-label={t("chat.removeContext", { label: asks.document.title })}>
                  <X size="xs" />
                </button>
              </div>
            ) : null}
            {carried ? (
              <div className="composer-context is-canvas-board" title={carried.name}>
                <Layers3 size={12} />
                <span>{focusLabel(carried.name, carried.nodes.length)}</span>
                <button type="button" onClick={() => setDismissed(focusKey)} aria-label={t("chat.removeContext", { label: carried.name })}>
                  <X size="xs" />
                </button>
              </div>
            ) : null}
            {picks?.list.map((pick, index) => (
              <div key={`${pick.page}:${pick.selector}`} className="composer-context" title={`${pick.page} · ${pick.selector}`}>
                <MousePointer2 size={12} />
                <span>{pickLabel(pick)}</span>
                <button type="button" onClick={() => picks.remove(index)} aria-label={t("chat.removeContext", { label: pickLabel(pick) })}>
                  <X size="xs" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {pictures.length ? (
          <div className="composer-images" aria-label={t("chat.pictures")}>
            {pictures.map((picture, number) => (
              <div key={picture.id} className="composer-image" title={picture.file.name}>
                <img src={picture.url} alt={t("chat.picture", { number: number + 1 })} />
                <button type="button" onClick={() => remove(picture.id)} title={t("chat.removePicture")} aria-label={t("chat.removePicture")}>
                  <X size="xs" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {attached.length ? (
          <div className="composer-attachments" aria-label={t("chat.files")}>
            {attached.map((each) => (
              <div key={each.id} className="composer-attachment" title={`${each.file.name} · ${size(each.file.size)}`}>
                <FileText size="sm" />
                <span>{each.file.name}</span>
                <button type="button" onClick={() => setAttached((list) => list.filter((other) => other.id !== each.id))} title={t("chat.removeFile", { name: each.file.name })} aria-label={t("chat.removeFile", { name: each.file.name })}>
                  <X size="xs" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {slash.open ? <CommandMenu {...slash} onPick={pick} /> : null}
        <div className="prompt-box-input">
          <div className="prompt-box-editor">
            <textarea
              ref={field}
              rows={1}
              value={text}
              className="prompt-editor"
              placeholder={savingSkill ? t(savingSkill === "make" ? "chat.makeSkillPlaceholder" : "chat.saveSkillPlaceholder") : (placeholder ?? t(busy ? "chat.followUp" : "chat.change"))}
              autoFocus={placeholder !== undefined}
              aria-label={t("chat.message")}
              {...(slash.open ? { role: "combobox", "aria-expanded": true, "aria-controls": "chat-commands", "aria-autocomplete": "list" as const, ...(slash.items[slash.selected] ? { "aria-activedescendant": `chat-command-${slash.selected}` } : {}) } : {})}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={onKeyDown}
            />
          </div>
        </div>
        {notice && (
          <p className="composer-notice" role="alert">
            {notice}
          </p>
        )}
        <div className="prompt-box-toolbar">
          <div className="prompt-box-leading">
            <DropdownMenu
              placement="top-start"
              items={[
                { label: t("mediaPicker.fromAssets"), icon: <Layers3 size="sm" />, disabled: pictures.length >= MAX_PICTURES, onSelect: () => setPicking(true) },
                { label: t("mediaPicker.fromComputer"), icon: <Upload size="sm" />, onSelect: () => picker.current?.click() },
                ...(state.plans || state.chat ? (["separator"] as const) : []),
                ...(state.plans ? ([{ label: t("planMode.mode"), icon: <ClipboardList size="sm" />, checked: state.planning, onSelect: () => state.setPlanning(!state.planning) }] as const) : []),
                ...(state.chat ? ([{ label: t("autoMode.mode"), icon: <Bolt size="sm" />, checked: state.auto, onSelect: () => state.setAuto(!state.auto) }] as const) : []),
              ]}
              trigger={(props) => (
                <button {...props} className="icon-button composer-attach-button" type="button" aria-label={t("chat.addFiles")} title={t("chat.addFiles")}>
                  <Plus size="md" />
                </button>
              )}
            />
            {state.planning ? (
              <span className="composer-plan-mode" aria-label={t("planMode.active")} title={t("planMode.active")}>
                <ClipboardList size="sm" aria-hidden="true" />
                <span className="composer-plan-mode-label">{t("planMode.mode")}</span>
                <button type="button" onClick={() => state.setPlanning(false)} title={t("planMode.exit")} aria-label={t("planMode.exit")}>
                  <X size="xs" aria-hidden="true" />
                </button>
              </span>
            ) : null}
            {state.auto ? (
              <span className="composer-plan-mode" aria-label={t("autoMode.active")} title={t("autoMode.active")}>
                <Bolt size="sm" aria-hidden="true" />
                <span className="composer-plan-mode-label">{t("autoMode.mode")}</span>
                <button type="button" onClick={() => state.setAuto(false)} title={t("autoMode.exit")} aria-label={t("autoMode.exit")}>
                  <X size="xs" aria-hidden="true" />
                </button>
              </span>
            ) : null}
            {picking && (
              <MediaPicker
                title={t("chat.addPictures")}
                root={state.root}
                kinds={["image"]}
                accept={(path) => PICTURE_FILE.test(path)}
                multiple={{ max: MAX_PICTURES - pictures.length, action: (count) => t("mediaPicker.add", { count }) }}
                upload={PICTURE_TYPES.join(",")}
                onClose={() => setPicking(false)}
                onPick={(items) => {
                  setPicking(false);
                  void Promise.all(items.map(pictureOf)).then(add, (cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)));
                  field.current?.focus();
                }}
              />
            )}
            <input
              ref={picker}
              className="visually-hidden"
              type="file"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                add([...(event.target.files ?? [])]);
                event.target.value = "";
                field.current?.focus();
              }}
            />
          </div>
          <div className="prompt-box-actions">
            <ModelSelector state={state} />
            {busy && !text.trim() ? (
              <button className="icon-button stop-button" type="button" onClick={state.stop} title={t("chat.stop")} aria-label={t("chat.stop")}>
                <Stop size="sm" />
              </button>
            ) : (
              <button className="icon-button send-button" type="submit" disabled={!text.trim() || sending || blocked} title={t("chat.send")} aria-label={t("chat.send")}>
                {sending ? <Spinner size="sm" /> : <ArrowUp size="sm" />}
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}

/**
 * The `/` menu, as OhMyGame's: while the message is `/` and one word, the agent's commands that hold the word, those
 * starting with it first. Picking one writes `/<name> ` to go on writing; the agent runs it when the message goes.
 */
/** What the person's message says when they carry out a plan from its card; it goes to the agent, so in English. */
export const CARRY_OUT_PLAN = "Go ahead with the plan.";

/** What the person's message says when they ask for a Skill and write nothing more; it goes to the agent, so in English. */
const SAVE_SKILL_TEXT = "Save this as a Skill.";
const SKILL_LABELS = { skill: "chat.saveSkill", style: "chat.saveStyleSkill", make: "chat.makeSkill" } as const;

const SAVE_STYLE_TEXT = "Save this style as a Skill.";

/** A row of the / menu: one of the agent's commands, or OhMyGame's own (Save as Skill). */
/** OhMyGame's own entries: Save as Skill, Send later. */
type MenuCommand = ChatCommand & { builtin?: "skill" | "later" | "plan" };

function useSlashMenu(text: string, state: ChatState) {
  const typed = /^\/(\S*)$/.exec(text);
  const [closedFor, setClosedFor] = useState<string>();
  const [selected, setSelected] = useState(0);
  const { loadCommands } = state;
  useEffect(() => {
    if (typed) loadCommands();
  }, [Boolean(typed), loadCommands]);
  const query = typed?.[1]!.toLowerCase() ?? "";
  useEffect(() => setSelected(0), [query]);
  const known = Array.isArray(state.commands) ? state.commands : [];
  // OhMyGame's own first: Save as Skill, found by its name in either language.
  const own: MenuCommand[] = [
    { name: t("chat.saveSkill"), description: t("chat.saveSkillHint"), builtin: "skill" as const, words: "save skill" },
    { name: "later", description: t("chat.laterCommand"), builtin: "later" as const, words: "later schedule" },
    ...(state.plans ? [{ name: "plan", description: t(state.planning ? "planMode.turnOff" : "planMode.turnOn"), builtin: "plan" as const, words: "plan" }] : []),
  ]
    .filter((command) => !query || `${command.name} ${command.words}`.toLowerCase().includes(query))
    .map(({ words: _words, ...command }) => command);
  const theirs = known.filter((command) => command.name.toLowerCase().includes(query)).sort((a, b) => Number(!a.name.toLowerCase().startsWith(query)) - Number(!b.name.toLowerCase().startsWith(query)));
  const items: MenuCommand[] = [...own, ...theirs];
  const open = Boolean(typed) && closedFor !== text;
  const at = Math.min(selected, Math.max(0, items.length - 1));
  /** Handles the menu's keys; true when the key was its. */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, pick: (command: MenuCommand) => void): boolean => {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length) setSelected((at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setClosedFor(text);
      return true;
    }
    // With nothing matching, Enter sends what was written.
    if (((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") && items[at]) {
      event.preventDefault();
      pick(items[at]);
      return true;
    }
    return false;
  };
  return { open, items, selected: at, onHover: setSelected, onKeyDown };
}

function CommandMenu({ items, selected, onHover, onPick }: { items: MenuCommand[]; selected: number; onHover: (index: number) => void; onPick: (command: MenuCommand) => void }) {
  const list = useRef<HTMLDivElement>(null);
  // The chosen row stays in view as the arrow keys move through a long list.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`#chat-command-${selected}`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  return (
    <div ref={list} id="chat-commands" className="composer-command-menu composer-context-menu" role="listbox" aria-label={t("chat.commands")} onMouseDown={(event) => event.preventDefault()}>
      {items.length ? (
        <>
          <div className="composer-context-menu-section" role="presentation">
            {t("chat.commands")}
          </div>
          {items.map((command, index) => (
            <button
              key={command.name}
              id={`chat-command-${index}`}
              type="button"
              tabIndex={-1}
              role="option"
              aria-selected={selected === index}
              className={selected === index ? "is-selected" : undefined}
              onMouseEnter={() => onHover(index)}
              onClick={() => onPick(command)}
            >
              <span className="composer-context-menu-icon">{command.builtin === "skill" ? <SkillMark size="sm" /> : command.builtin === "later" ? <Clock size="sm" /> : command.builtin === "plan" ? <ClipboardList size="sm" /> : <WandSparkles size="sm" />}</span>
              <span className={`composer-context-menu-command${command.builtin === "skill" ? " is-plain" : ""}`}>{command.builtin === "skill" ? command.name : `/${command.name}`}</span>
              <small>{command.description}</small>
            </button>
          ))}
        </>
      ) : (
        <div className="composer-context-menu-empty" role="status">
          {t("chat.commandsNoMatch")}
        </div>
      )}
      <div className="composer-context-menu-foot" aria-hidden="true">
        <Kbd>↑↓</Kbd>
        {t("chat.commandKeys.select")}
        <Kbd>↵</Kbd>
        {t("chat.commandKeys.use")}
        <Kbd>Esc</Kbd>
        {t("chat.commandKeys.close")}
      </div>
    </div>
  );
}

/**
 * Messages sent while the agent works, as OhMyGame's queue above the prompt box: edit, send now (into the turn when
 * the agent `steers`, else stopping it) or remove.
 */
/** Messages set to go later, above the box as OhMyGame's: when, what, change it, take it out. */
function ScheduledMessages({ items, onEdit, onRemove }: { items: ChatLater[]; onEdit: (item: ChatLater) => void; onRemove: (id: string) => void }) {
  if (!items.length) return null;
  const when = (at: string) => new Intl.DateTimeFormat(language(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(Date.parse(at));
  return (
    <div className="message-queue" aria-label={t("chat.laterLabel")}>
      {items.map((item) => (
        <div key={item.id} className="message-queue-row">
          <Clock className="message-queue-marker" size="xs" aria-hidden="true" />
          <span className={`message-queue-time${item.missed ? " is-missed" : ""}`} title={item.afterLimit ? t("chat.laterAfterLimit") : undefined}>
            {item.missed ? t("chat.laterMissed", { time: when(item.at) }) : when(item.at)}
          </span>
          <span className="message-queue-text" title={item.text}>
            {item.text}
          </span>
          <div className="message-queue-actions">
            <button type="button" onClick={() => onEdit(item)} aria-label={t("chat.laterEdit")} title={t("chat.laterEdit")}>
              <Pencil size="xs" />
            </button>
            <button type="button" onClick={() => onRemove(item.id)} aria-label={t("chat.laterRemove")} title={t("chat.laterRemove")}>
              <Trash2 size="xs" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

function MessageQueue({ items, steers, onEdit, onSendNow, onRemove }: { items: ChatQueued[]; steers: boolean; onEdit: (item: ChatQueued) => void; onSendNow: (id: string) => void; onRemove: (id: string) => void }) {
  if (!items.length) return null;
  return (
    <div className="message-queue" aria-label={t("chat.queue")}>
      {items.map((item) => (
        <div key={item.id} className="message-queue-row">
          <CornerDownRight className="message-queue-marker" size="xs" aria-hidden="true" />
          <span className="message-queue-text">{item.text}</span>
          <div className="message-queue-actions">
            {/* Files can't go back into the box, so one with files is removed and sent again instead. */}
            <button type="button" disabled={Boolean(item.images?.length || item.files?.length)} onClick={() => onEdit(item)} title={item.images?.length || item.files?.length ? t("chat.queueEditPictures") : undefined} aria-label={t("chat.queueEdit")}>
              <Pencil size="xs" />
            </button>
            <button type="button" onClick={() => onSendNow(item.id)} title={t(steers ? "chat.queueSendNowSteerTitle" : "chat.queueSendNowTitle")}>
              <CornerDownRight size="xs" />
              <span>{t("chat.queueSendNow")}</span>
            </button>
            <button type="button" onClick={() => onRemove(item.id)} aria-label={t("chat.queueRemove")}>
              <Trash2 size="xs" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The agent and its model, in one menu where OhMyGame has its model picker. A new chat picks its agent here; a chat
 * keeps its agent, but its model can change for the next message. The models come from the agent's own program.
 */
/** The composer's model picker: a new chat's lists every ready agent's models, a chat's only its agent's. */
function ModelSelector({ state }: { state: ChatState }) {
  const { picker } = state;
  return (
    <ModelPicker
      models={picker.models}
      failed={picker.failed}
      value={picker.value}
      effort={state.effort}
      onOpen={state.loadModels}
      onPick={state.pick}
      // The model's own level is its default, so the agent goes on choosing it.
      onEffort={(level) => state.chooseEffort(level === picker.value?.defaultEffort ? "default" : level)}
      // The subscription's windows, as OhMyGame's composer shows them: what's left before the agent stops.
      extra={state.limits.length && state.agent ? <AgentUsageInline limits={state.limits} agent={state.agent} compact /> : undefined}
    />
  );
}
