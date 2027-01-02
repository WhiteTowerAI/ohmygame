// The chat's composer: the message box with pictures and files, picks from the game and canvas, the / menu,
// messages queued or sent later, and the model picker (chat.tsx holds the chat's state).
import { isComposing } from "../keys.ts";
import { sendNowShortcut, sendsMessage, sendsNow } from "../preferences.ts";
import { EngineCallError } from "@omg/client";
import { canSteerMessage, findMentions, mentionQueryAt, queuedEffectiveOverrides, type ChatCommand, type ChatDelivery, type ChatImmediateDelivery, type ChatItem, type ChatLater, type ChatPermissionMode, type ChatQueued, type ChatTodo } from "@omg/protocol";
import { type ClipboardEvent, type CSSProperties, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { handlePasteFiles } from "../clipboard.ts";
import { type DroppedEntry, useFileDrop } from "../file-drop.ts";
import { fileUrl, upload } from "../engine.ts";
import { freshId } from "../fresh-id.ts";
import { filesInEntry } from "../pick.ts";
import { zipFiles } from "../zip.ts";
import { language, t, wordsIn, wordValues } from "../i18n.ts";
import { ArrowUp, Check, ChevronDown, Circle, CircleStop, ClipboardList, Clock, CornerDownRight, FileText, Folder, Hand, InfoCircle, Layers3, Minimize, Skill as SkillMark, MousePointer2, Pencil, Plus, ShieldCheck, ShieldWarning, Spinner, Stop, Trash2, Upload, WandSparkles, X } from "../icons.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { SkillTile } from "../skill-tile.tsx";
import { DropdownMenu, FLOATING_OVERLAY_SELECTOR, Kbd, scrollAffects } from "../ui/index.ts";
import type { CanvasFocus } from "./canvas.tsx";
import { MediaPicker, type Picked } from "./media-picker.tsx";
import { formatBytes } from "../format.ts";
import { AgentUsageInline, OhMyGameQuotaInline } from "./agent-usage.tsx";
import { useAccountBilling } from "../relay-store.ts";
import { useUser } from "./account.tsx";
import { ModelPicker } from "./model-picker.tsx";
import { type ChatState, type Mention, type PickedElement, pickLabel, useChatStructuralItems } from "./chat.tsx";
import { chatDraftKey, clearChatDraftText, readChatDraft, writeChatDraft } from "./chat-drafts.ts";
import { type ChatDropItem, dropItemToComposer, registerDropTarget } from "./chat-drop.ts";
import { StarCap } from "./star-cap.tsx";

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

type Picture = { id: string; url: string; name: string; file: File } | { id: string; url: string; name: string; path: string };

const revokePicture = (url: string) => {
  if (url.startsWith("blob:")) URL.revokeObjectURL(url);
};

/** A file to send that isn't shown as a picture: uploaded on web, or kept at its local path in the desktop shell (same for a folder). */
type Attached = { id: string; file: File } | { id: string; localFile: { path: string; name: string; size: number } } | { id: string; folder: string };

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
  /** A project document file the message carries whole. */
  document?: { path: string; title: string };
  dropDocument: () => void;
  /** Text picked in a document, quoted into the box; a new `at` quotes again. */
  quote?: { text: string; at: number };
  /** Counts up each time "Save style as Skill" is asked for. */
  style: number;
  /** Words put in the box, replacing what's there ("Try it" from the plugins page, or a Plugin Builder starter). */
  draft?: string | { text: string; at: number };
  /** The chat was started to make a Skill (Skills › Add › Make with AI): the first message asks for one. */
  skill?: boolean;
  /** An image or reference sent from a plugin panel or the Assets panel. */
  attach?: { id: number; item: ChatDropItem };
}

export interface Picks {
  list: PickedElement[];
  remove: (index: number) => void;
  sent: (sent: PickedElement[]) => void;
}

export function Composer({ state, busy, waiting = false, blockingPrompt = false, blocked, autoFocus = false, focus, picks, asks }: { state: ChatState; busy: boolean; waiting?: boolean; blockingPrompt?: boolean; blocked?: boolean; autoFocus?: boolean; focus?: CanvasFocus; picks?: Picks; asks?: Asks }) {
  // As OhMyGame's: the open board goes with each message until taken off. Only the focus taken off stays off: the canvas
  // says a new one for each board, selection or click on a node, so choosing the same nodes again brings it back.
  const [dismissed, setDismissed] = useState<CanvasFocus>();
  const carried = focus && focus !== dismissed ? focus : undefined;
  const draftKey = chatDraftKey(state.root, state.current, state.panel);
  const [text, setText] = useState(() => readChatDraft(draftKey).text);
  const textRef = useRef(text);
  textRef.current = text;
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [attached, setAttached] = useState<Attached[]>([]);
  const [notice, setNotice] = useState<string>();
  const [dropping, setDropping] = useState(false);
  const [sending, setSending] = useState(false);
  const [todoDismissedFor, setTodoDismissedFor] = useState<string>();
  // "Save as Skill" picked from the / menu, or "Save style as Skill" from the canvas's pictures: the next message asks for it.
  // "make": Skills › Add › Make with AI opened this new chat; the message says what the Skill is for.
  const [savingSkill, setSavingSkill] = useState<false | "skill" | "style" | "make">(() => (asks?.skill ? "make" : false));
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const sendingKeyRef = useRef<string | undefined>(undefined);
  const promotedKeyRef = useRef<string | undefined>(undefined);
  const settledClearKeyRef = useRef<string | undefined>(undefined);
  const historyRef = useRef<{ index: number; draft: string } | null>(null);
  const [recallingHistory, setRecallingHistory] = useState(false);
  const updateText = useCallback((next: string | ((prev: string) => string), options?: { skipPersist?: boolean }) => {
    settledClearKeyRef.current = options?.skipPersist ? draftKeyRef.current : undefined;
    historyRef.current = null;
    setRecallingHistory(false);
    setText(next);
  }, []);
  const items = useChatStructuralItems(state);
  const sentHistory = useMemo(
    () => items.filter((item): item is ChatItem & { kind: "user" } => item.kind === "user" && Boolean(item.text.trim())).map((item) => item.text),
    [items],
  );
  const prevDraftKey = useRef(draftKey);
  useEffect(() => {
    const prevKey = prevDraftKey.current;
    if (prevKey !== draftKey) {
      prevDraftKey.current = draftKey;
      // Only promote the in-flight draft when our own `chat_start` created this exact chat ID (never on manual chat switches).
      if (sendingKeyRef.current === prevKey && promotedKeyRef.current === draftKey) {
        promotedKeyRef.current = undefined;
        sendingKeyRef.current = draftKey;
        writeChatDraft(prevKey, { text: "" });
        if (text) writeChatDraft(draftKey, { text });
        return;
      }
      updateText(readChatDraft(draftKey).text);
      setPictures((list) => {
        list.forEach((picture) => revokePicture(picture.url));
        return [];
      });
      setAttached([]);
      setSavingSkill(false);
      setNotice(undefined);
      return;
    }
    if (settledClearKeyRef.current === draftKey && text === "") return;
    writeChatDraft(draftKey, { text });
  }, [draftKey, text, updateText]);
  const field = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const depth = useRef(0);
  // Where the caret is, for the @ menu.
  const [caret, setCaret] = useState(0);
  const focusField = useCallback(() => {
    const frame = requestAnimationFrame(() => {
      const el = field.current;
      if (!el || el.offsetParent === null || document.querySelector('[aria-modal="true"]')) return;
      el.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const lastFocusRequest = useRef(state.focusRequest);
  useEffect(() => {
    if (state.focusRequest === lastFocusRequest.current) return;
    lastFocusRequest.current = state.focusRequest;
    return focusField();
  }, [state.focusRequest, focusField]);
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
    const next = typeof drafted === "string" ? drafted : drafted.text;
    updateText(next);
    // Focus after layout settles (e.g. when Chat was just unhidden) and move the caret to the end.
    const frame = requestAnimationFrame(() => {
      const el = field.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [drafted, updateText]);
  // Text picked in the Design panel or in the chat, quoted into the box.
  const quoteIn = useCallback(
    (quoted: { text: string } | undefined) => {
      if (!quoted) return;
      const block = `${quoted.text.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
      updateText((written) => (written.trim() ? `${written.trimEnd()}\n\n${block}` : block));
      field.current?.focus();
    },
    [updateText],
  );
  useEffect(() => quoteIn(asks?.quote), [asks?.quote, quoteIn]);
  useEffect(() => quoteIn(state.quote), [state.quote, quoteIn]);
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
  useEffect(() => () => shown.current.forEach((picture) => revokePicture(picture.url)), []);

  // Any file, as OhMyGame's: the agent sees a small picture, while there is room for one; it gets the rest's paths.
  const attachedBytes = (list: Attached[]) => list.reduce((sum, each) => sum + ("file" in each ? each.file.size : "localFile" in each ? each.localFile.size : 0), 0);
  const add = (files: File[]) => {
    const shownPictures: File[] = [];
    const others: File[] = [];
    for (const file of files) (PICTURE_TYPES.includes(file.type) && file.size <= MAX_PICTURE_BYTES && pictures.length + shownPictures.length < MAX_PICTURES ? shownPictures : others).push(file);
    if (others.some((file) => file.size > MAX_FILE_BYTES)) return setNotice(t("chat.fileTooLarge"));
    if (attached.length + others.length > MAX_FILES) return setNotice(t("chat.tooManyFiles"));
    if (attachedBytes(attached) + others.reduce((sum, file) => sum + file.size, 0) > MAX_FILES_BYTES) return setNotice(t("chat.filesTooLarge"));
    setNotice(undefined);
    setPictures((list) => [...list, ...shownPictures.map((file) => ({ id: freshId(), file, name: file.name, url: URL.createObjectURL(file) }))]);
    setAttached((list) => [...list, ...others.map((file) => ({ id: freshId(), file }))]);
  };
  const addNative = (entries: DroppedEntry[]) => {
    const nextPictures: Extract<Picture, { path: string }>[] = [];
    const nextAttached: Attached[] = [];
    for (const entry of entries) {
      if (entry.dir) {
        if (attached.some((each) => "folder" in each && each.folder === entry.path) || nextAttached.some((each) => "folder" in each && each.folder === entry.path)) continue;
        nextAttached.push({ id: freshId(), folder: entry.path });
        continue;
      }
      if (entry.preview && entry.size <= MAX_PICTURE_BYTES && pictures.length + nextPictures.length < MAX_PICTURES) {
        nextPictures.push({ id: freshId(), path: entry.path, name: entry.name, url: entry.preview });
        continue;
      }
      if (entry.size > MAX_FILE_BYTES) return setNotice(t("chat.fileTooLarge"));
      if (attached.some((each) => "localFile" in each && each.localFile.path === entry.path) || nextAttached.some((each) => "localFile" in each && each.localFile.path === entry.path)) continue;
      nextAttached.push({ id: freshId(), localFile: { path: entry.path, name: entry.name, size: entry.size } });
    }
    if (attached.length + nextAttached.length > MAX_FILES) return setNotice(t("chat.tooManyFiles"));
    if (attachedBytes(attached) + attachedBytes(nextAttached) > MAX_FILES_BYTES) return setNotice(t("chat.filesTooLarge"));
    if (!nextPictures.length && !nextAttached.length) return;
    setNotice(undefined);
    if (nextPictures.length) setPictures((list) => [...list, ...nextPictures]);
    if (nextAttached.length) setAttached((list) => [...list, ...nextAttached]);
    field.current?.focus();
  };
  useFileDrop(formRef, {
    disabled: blocked,
    onHover: setDropping,
    onDrop: addNative,
  });
  const attachItem = async (item: ChatDropItem) => {
    try {
      const converted = await dropItemToComposer(item);
      if (converted.files.length) add(converted.files);
      if (converted.text) {
        const snippet = converted.text;
        updateText((written) => (written.trim() ? `${written.trimEnd()}\n${snippet}` : snippet));
      }
      field.current?.focus();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const attachRef = useRef(attachItem);
  attachRef.current = attachItem;
  const attachedAsk = asks?.attach;
  useEffect(() => {
    if (!attachedAsk) return;
    void attachRef.current(attachedAsk.item);
  }, [attachedAsk]);
  useEffect(() => {
    const element = formRef.current;
    if (!element) return;
    return registerDropTarget({
      project: state.root,
      element,
      onHover: setDropping,
      onDrop: (item) => void attachRef.current(item),
    });
  }, [state.root]);
  const remove = (id: string) =>
    setPictures((list) => {
      const gone = list.find((picture) => picture.id === id);
      if (gone) revokePicture(gone.url);
      return list.filter((picture) => picture.id !== id);
    });

  const submit = async (event?: FormEvent, options?: { delivery?: ChatDelivery }) => {
    event?.preventDefault();
    // Asking for a Skill needs no words of its own; what's written adds to it.
    const message = text.trim() || (savingSkill === "style" ? t("chat.saveStylePrompt") : savingSkill && savingSkill !== "make" ? t("chat.saveSkillPrompt") : "");
    // While the agent works the message waits in the chat's queue, above the box (or goes now with ⌥/Alt+Enter).
    if (!message || sending || blocked) return;
    const isComposerFocus = (el: Element | null) =>
      el === field.current || el === document.body || (el instanceof HTMLElement && el.classList.contains("send-button"));
    const hadFocus = isComposerFocus(document.activeElement);
    const refocusIfKept = () => {
      if (hadFocus && !document.querySelector(FLOATING_OVERLAY_SELECTOR) && isComposerFocus(document.activeElement)) focusField();
    };
    const submittedRoot = state.root;
    const submittedPanel = state.panel;
    const submittedChat = state.current ?? null;
    const submittedKey = draftKey;
    const submittedText = text;
    const onStarted = (id: string) => {
      promotedKeyRef.current = chatDraftKey(submittedRoot, id, submittedPanel);
    };
    const settleSubmittedDraft = (sentChatId: string): boolean => {
      const resolvedKey = chatDraftKey(submittedRoot, sentChatId, submittedPanel);
      clearChatDraftText(submittedKey, submittedText);
      if (resolvedKey !== submittedKey) clearChatDraftText(resolvedKey, submittedText);
      if (draftKeyRef.current === submittedKey && resolvedKey !== submittedKey && textRef.current !== submittedText) {
        writeChatDraft(submittedKey, { text: "" });
        writeChatDraft(resolvedKey, { text: textRef.current });
      }
      return draftKeyRef.current === submittedKey || draftKeyRef.current === resolvedKey;
    };
    // `/later <when> [message]`: set to go later, as OhMyGame's; text only.
    const later = /^\/later(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/i.exec(message);
    if (later) {
      if (!later[1]) return setNotice(t("chat.laterInvalid"));
      if (pictures.length || attached.length || carried || picks?.list.length || savingSkill || asks?.document) return setNotice(t("chat.laterTextOnly"));
      promotedKeyRef.current = undefined;
      sendingKeyRef.current = submittedKey;
      setSending(true);
      try {
        const sentChatId = await state.schedule(later[1], later[2]?.trim() || undefined, { chat: submittedChat, onStarted });
        if (settleSubmittedDraft(sentChatId)) {
          if (textRef.current === submittedText) updateText("", { skipPersist: true });
          setNotice(undefined);
          refocusIfKept();
        }
      } catch (cause) {
        if (draftKeyRef.current === sendingKeyRef.current) {
          setNotice(cause instanceof EngineCallError && cause.body.code === "invalid_input" ? t(later[1].toLowerCase() === "limit" ? "chat.laterNoLimit" : "chat.laterInvalid") : cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        promotedKeyRef.current = undefined;
        sendingKeyRef.current = undefined;
        setSending(false);
      }
      return;
    }
    // `/plan [prompt]`: toggles plan mode when bare, or sends the prompt as a plan-mode turn.
    const planCommand = state.plans ? /^\/plan(?:\s+([\s\S]*))?$/i.exec(message) : null;
    if (planCommand && !planCommand[1]?.trim()) {
      state.setPlanning(!state.planning);
      updateText("");
      setNotice(undefined);
      refocusIfKept();
      return;
    }
    // A style is read from the pictures selected on the open canvas.
    if (savingSkill === "style" && !carried?.nodes.length) return setNotice(t("chat.stylePictures"));
    // `/save-skill [notes]`: works even if typed directly after dismissing the / menu.
    const saveSkillCommand = !savingSkill && !planCommand ? /^\/save-skill(?:\s+([\s\S]*))?$/i.exec(message) : null;
    const outgoing = planCommand ? planCommand[1]!.trim() : saveSkillCommand ? saveSkillCommand[1]?.trim() || t("chat.saveSkillPrompt") : message;
    const sendPlan = state.planning || Boolean(planCommand);
    const submittedPictures = new Set(pictures.map((picture) => picture.id));
    const submittedAttached = new Set(attached.map((each) => each.id));
    promotedKeyRef.current = undefined;
    sendingKeyRef.current = submittedKey;
    setSending(true);
    try {
      const elements = picks?.list ?? [];
      // Browser files go up first (PUT /v1/uploads); desktop files and folders pass their local paths directly.
      const files = await Promise.all(
        attached.map(async (each) =>
          "file" in each
            ? { path: await upload(each.file, each.file.name), name: each.file.name }
            : { path: "localFile" in each ? each.localFile.path : each.folder, name: "" },
        ),
      );
      const sentChatId = await state.send(outgoing, await Promise.all(pictures.map((picture) => ("file" in picture ? dataUrl(picture.file) : picture.path))), carried, elements, Boolean(savingSkill || saveSkillCommand), sendPlan, files, { ...(savingSkill === "style" ? { style: true } : {}), ...(asks?.document ? { document: asks.document.path } : {}), ...(options?.delivery ? { delivery: options.delivery } : {}), chat: submittedChat, onStarted });
      const stillViewingTarget = settleSubmittedDraft(sentChatId);
      picks?.sent(elements);
      if (asks?.document) asks.dropDocument();
      if (stillViewingTarget) {
        setSavingSkill(false);
        // Only clear the draft if the user hasn't started typing a follow-up while uploads/send ran (#119).
        if (textRef.current === submittedText) updateText("", { skipPersist: true });
        setPictures((list) => {
          const kept: Picture[] = [];
          for (const picture of list) {
            if (submittedPictures.has(picture.id)) revokePicture(picture.url);
            else kept.push(picture);
          }
          return kept;
        });
        setAttached((list) => list.filter((each) => !submittedAttached.has(each.id)));
        setNotice(undefined);
        refocusIfKept();
      }
    } catch (cause) {
      // A message that went wrong is said in the timeline; an upload that did, here. The text and files stay to try again.
      if (!(cause instanceof EngineCallError) && draftKeyRef.current === sendingKeyRef.current) setNotice(cause instanceof Error ? cause.message : String(cause));
    } finally {
      promotedKeyRef.current = undefined;
      sendingKeyRef.current = undefined;
      setSending(false);
    }
  };
  const pick = (item: MenuCommand) => {
    if (item.builtin === "skill") {
      setSavingSkill("skill");
      updateText("");
    } else if (item.builtin === "later") updateText("/later ");
    else if (item.builtin === "plan") {
      state.setPlanning(!state.planning);
      updateText("");
    }
    else updateText(`/${item.name} `);
    field.current?.focus();
  };
  // `@name ` in place of the `@` and the word typed after it.
  const mention = (name: string, from: number) => {
    const written = `@${name} `;
    updateText((before) => before.slice(0, from) + written + before.slice(caret));
    const end = from + written.length;
    setCaret(end);
    requestAnimationFrame(() => field.current?.setSelectionRange(end, end));
    field.current?.focus();
  };
  const menu = useComposerMenu(text, caret, state, { command: pick, mention }, recallingHistory);
  const applyHistory = (value: string, pos: number, recalling: boolean) => {
    setRecallingHistory(recalling);
    setText(value);
    setCaret(pos);
    requestAnimationFrame(() => field.current?.setSelectionRange(pos, pos));
  };
  // Clear stuck drop overlay if an internal/external drag ends outside the composer.
  useEffect(() => {
    const clearDrop = () => {
      depth.current = 0;
      setDropping(false);
    };
    addEventListener("dragend", clearDrop);
    addEventListener("drop", clearDrop);
    return () => {
      removeEventListener("dragend", clearDrop);
      removeEventListener("drop", clearDrop);
    };
  }, []);
  const hasDraft = Boolean(text.trim() || (savingSkill && savingSkill !== "make"));
  // Steerability depends on the active turn's agent (never a staged next-turn picker switch), active plan/prompt state, and message fields.
  const runningAgent = state.chat?.agent ?? state.agent;
  const agentSteers = Boolean(state.agents.find((candidate) => candidate.name === runningAgent)?.steers);
  const activeTurnPlan = Boolean(items.findLast((item): item is ChatItem & { kind: "user" } => item.kind === "user" && !item.steered)?.plan);
  const turnCanSteer = busy && !state.starting && !state.stopping && agentSteers && !blockingPrompt && !activeTurnPlan;
  const canSteer = (message: Parameters<typeof canSteerMessage>[1]) => turnCanSteer && canSteerMessage(runningAgent ?? "", message);
  const canSteerQueued = (item: ChatQueued, index: number) => {
    if (!turnCanSteer || !runningAgent) return false;
    const overrides = state.chat ? queuedEffectiveOverrides(state.chat, state.queued, index) : item;
    return canSteer({ text: item.text, plan: item.plan, skill: item.skill, ...overrides });
  };
  const draftCanSteer = canSteer({ text, plan: state.planning, skill: Boolean(savingSkill), ...state.draftOverrides });
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menu.onKeyDown(event)) return;
    // ⌥+Enter / Alt+Enter while busy: send the current draft immediately (non-destructive steer when eligible, else stop & send),
    // or promote the first queued message now when empty.
    if (busy && sendsNow(event)) {
      event.preventDefault();
      if (hasDraft) void submit(undefined, { delivery: draftCanSteer ? "steer" : "interrupt" });
      else if (state.queued.length && !blocked) {
        const first = state.queued[0]!;
        state.sendNow(first.id, canSteerQueued(first, 0) ? "steer" : "interrupt");
      }
      return;
    }
    // ArrowUp on an empty box recalls the latest queued message for quick editing (never falling through to older sent history while messages are queued).
    if (event.key === "ArrowUp" && !text && !isComposing(event) && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && state.queued.length) {
      const latest = state.queued.at(-1);
      event.preventDefault();
      if (latest && !latest.images?.length && !latest.files?.length && !latest.folders?.length) {
        void state.unqueue(latest.id).then((ok) => {
          if (!ok) return;
          updateText(latest.text);
          field.current?.focus();
        });
      }
      return;
    }
    // ArrowUp / ArrowDown cycle through sent prompts in this chat once the queue is empty, preserving any unsent draft.
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !isComposing(event) && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const el = event.currentTarget;
      const collapsed = el.selectionStart === el.selectionEnd;
      if (event.key === "ArrowUp" && collapsed && sentHistory.length && !text.slice(0, el.selectionStart).includes("\n")) {
        if (historyRef.current === null && el.selectionStart === 0) {
          event.preventDefault();
          const index = sentHistory.length - 1;
          const recalled = sentHistory[index]!;
          historyRef.current = { index, draft: text };
          applyHistory(recalled, recalled.includes("\n") ? 0 : recalled.length, true);
          return;
        }
        if (historyRef.current !== null) {
          event.preventDefault();
          const currentIndex = Math.min(historyRef.current.index, sentHistory.length - 1);
          const nextIndex = Math.max(0, currentIndex - 1);
          if (nextIndex !== historyRef.current.index) {
            const recalled = sentHistory[nextIndex]!;
            historyRef.current = { ...historyRef.current, index: nextIndex };
            applyHistory(recalled, recalled.includes("\n") ? 0 : recalled.length, true);
          }
          return;
        }
      }
      if (event.key === "ArrowDown" && collapsed && historyRef.current !== null && !text.slice(el.selectionEnd).includes("\n")) {
        event.preventDefault();
        const currentIndex = Math.min(historyRef.current.index, sentHistory.length - 1);
        const nextIndex = currentIndex + 1;
        if (nextIndex >= sentHistory.length) {
          const saved = historyRef.current.draft;
          historyRef.current = null;
          applyHistory(saved, saved.length, false);
        } else {
          const recalled = sentHistory[nextIndex]!;
          historyRef.current = { ...historyRef.current, index: nextIndex };
          applyHistory(recalled, recalled.length, true);
        }
        return;
      }
    }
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
      // In a browser/phone without the desktop shell, folders are packed as a ZIP of their files. Its entries are
      // taken synchronously while the drop's data is there.
      const dropped = [...event.dataTransfer.items].map((item) => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }));
      if (dropped.some(({ entry }) => entry?.isDirectory)) {
        void Promise.all(
          dropped.map(async ({ entry, file }) =>
            entry?.isDirectory ? new File([await zipFiles(await filesInEntry(entry as FileSystemDirectoryEntry))], `${entry.name}.zip`, { type: "application/zip" }) : file,
          ),
        ).then(
          (files) => add(files.filter((file): file is File => file !== null)),
          () => setNotice(t("chat.folderTooLarge")),
        );
        return;
      }
      if (event.dataTransfer.files.length) {
        add([...event.dataTransfer.files]);
      }
    },
    onPaste: (event: ClipboardEvent<HTMLElement>) => {
      handlePasteFiles(event, { onFiles: add, onNative: addNative, onError: setNotice });
    },
  };

  const turnTodo = turnTodos(items);
  const showTodos = Boolean(turnTodo?.todos.length) && (busy || todoDismissedFor !== turnTodo?.id);
  const nowKey = sendNowShortcut();
  const stopTitle = t("chat.stopTitle");
  const sendTitle = busy ? t(draftCanSteer ? "chat.sendQueuedSteerHint" : "chat.sendQueuedNowHint", { key: nowKey }) : t("chat.send");
  const showCompact = state.canCompact && items.some((item) => item.kind === "user");
  const contextPercent = showCompact ? lastContextPercent(items) : undefined;

  return (
    <div className="composer">
      {showTodos ? (
        <TodoProgress
          key={state.current ?? "new"}
          todos={turnTodo!.todos}
          busy={busy}
          onDismiss={busy ? undefined : () => setTodoDismissedFor(turnTodo!.id)}
        />
      ) : null}
      <ScheduledMessages
        items={state.later}
        onEdit={(item) => {
          // Back into the box as the command that sets it again (a missed one as plain text), as OhMyGame's.
          void state.unschedule(item.id).then((ok) => {
            if (!ok) return;
            updateText(item.missed ? item.text : `/later ${Math.max(1, Math.ceil((Date.parse(item.at) - Date.now()) / 60_000))}m ${item.text}`);
            field.current?.focus();
          });
        }}
        onRemove={(id) => void state.unschedule(id)}
      />
      <MessageQueue
        items={state.queued}
        canSteer={canSteerQueued}
        shortcut={nowKey}
        onEdit={(item) => {
          // Back into the box to change and send again; the old text there is kept below it.
          void state.unqueue(item.id).then((ok) => {
            if (!ok) return;
            updateText((written) => (written.trim() ? `${item.text}\n\n${written}` : item.text));
            field.current?.focus();
          });
        }}
        onSendNow={(id, delivery) => {
          state.sendNow(id, delivery);
          field.current?.focus();
        }}
        onRemove={(id) => void state.unqueue(id)}
      />
      {!state.panel ? (
        <StarCap
          canShow={!busy && !waiting && !blocked && !text.trim() && !pictures.length && !attached.length && !picks?.list.length && !savingSkill && !asks?.document && !dropping && !notice && !state.later.length && !state.queued.length}
          occupied={state.later.length > 0 || state.queued.length > 0}
          onRestoreFocus={() => field.current?.focus()}
        />
      ) : null}
      <form ref={formRef} className={`prompt-box prompt-box-project${dropping ? " prompt-box-drop-active" : ""}`} onSubmit={submit} {...drop}>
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
                <button type="button" onClick={() => setDismissed(focus)} aria-label={t("chat.removeContext", { label: carried.name })}>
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
              <div key={picture.id} className="composer-image" title={picture.name}>
                <img src={picture.url} alt={t("chat.picture", { number: number + 1 })} />
                <button type="button" onClick={() => remove(picture.id)} title={t("chat.removePicture")} aria-label={t("chat.removePicture")}>
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {attached.length ? (
          <div className="composer-attachments" aria-label={t("chat.files")}>
            {attached.map((each) => {
              const name = "file" in each ? each.file.name : "localFile" in each ? each.localFile.name : each.folder.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || each.folder;
              const tip = "file" in each ? `${name} · ${formatBytes(each.file.size)}` : "localFile" in each ? `${each.localFile.path} · ${formatBytes(each.localFile.size)}` : each.folder;
              return (
                <div key={each.id} className="composer-attachment" title={tip}>
                  {"folder" in each ? <Folder size="sm" /> : <FileText size="sm" />}
                  <span>{name}</span>
                  <button type="button" onClick={() => setAttached((list) => list.filter((other) => other.id !== each.id))} title={t("chat.removeFile", { name })} aria-label={t("chat.removeFile", { name })}>
                    <X size="xs" />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
        {menu.open ? <ComposerMenu {...menu} anchor={formRef} onDismiss={menu.dismiss} /> : null}
        <div className="prompt-box-input">
          <div className="prompt-box-editor">
            <PromptMentionMirror text={text} mentions={state.mentions} textarea={field} />
            <textarea
              ref={field}
              rows={1}
              value={text}
              className="prompt-editor"
              placeholder={savingSkill ? t(savingSkill === "make" ? "chat.makeSkillPlaceholder" : "chat.saveSkillPlaceholder") : t(waiting ? "chat.waitingFollowUp" : busy ? "chat.followUp" : items.length ? "chat.change" : "chat.start")}
              autoFocus={autoFocus}
              aria-label={t("chat.message")}
              {...(menu.open ? { role: "combobox", "aria-expanded": true, "aria-controls": "chat-commands", "aria-autocomplete": "list" as const, ...(menu.rows[menu.selected] ? { "aria-activedescendant": `chat-command-${menu.selected}` } : {}) } : {})}
              onChange={(event) => {
                updateText(event.target.value);
                setCaret(event.target.selectionStart);
              }}
              onFocus={() => menu.reopen()}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onKeyDown={onKeyDown}
            />
          </div>
        </div>
        {notice && (
          <div className="composer-notice" role="alert">
            <InfoCircle size="sm" aria-hidden="true" />
            <span>{notice}</span>
            <button type="button" className="composer-notice-dismiss" aria-label={t("chat.dismissNotice")} onClick={() => setNotice(undefined)}>
              <X size="xs" />
            </button>
          </div>
        )}
        <div className="prompt-box-toolbar">
          <div className="prompt-box-leading">
            <DropdownMenu
              placement="top-start"
              items={[
                { label: t("mediaPicker.fromAssets"), icon: <Layers3 size="sm" />, disabled: pictures.length >= MAX_PICTURES, onSelect: () => setPicking(true) },
                { label: t("mediaPicker.fromComputer"), icon: <Upload size="sm" />, onSelect: () => picker.current?.click() },
                ...(showCompact
                  ? ([
                      "separator",
                      {
                        label: t("chat.compact"),
                        description: contextPercent !== undefined ? t("chat.contextFull", { percent: contextPercent }) : t("chat.compactHint"),
                        icon: <Minimize size="sm" />,
                        disabled: busy,
                        onSelect: () => void state.send("/compact").catch(() => {}),
                      },
                    ] as const)
                  : []),
              ]}
              trigger={(props) => (
                <button
                  {...props}
                  onClick={() => {
                    if (!props["aria-expanded"] && !state.canCompact) state.loadCommands();
                    props.onClick();
                  }}
                  className="icon-button composer-attach-button"
                  type="button"
                  aria-label={t("chat.addFiles")}
                  title={t("chat.addFiles")}
                >
                  <Plus size="md" />
                </button>
              )}
            />
            <ModeSelector state={state} />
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
            {/* Touch devices lack Esc: keep Stop reachable beside Send while drafting without shifting desktop's single action slot. */}
            {busy ? (
              <button
                className={`icon-button stop-button${hasDraft ? " stop-button-touch" : ""}`}
                type="button"
                disabled={state.stopping}
                onClick={() => {
                  state.stop();
                  field.current?.focus();
                }}
                title={stopTitle}
                aria-label={t("chat.stop")}
              >
                {state.stopping ? <Spinner size="sm" /> : <Stop size="sm" />}
              </button>
            ) : null}
            {!busy || hasDraft ? (
              <button className="icon-button send-button" type="submit" disabled={!hasDraft || sending || blocked} title={sendTitle} aria-label={t(busy ? "chat.sendQueued" : "chat.send")}>
                {sending ? <Spinner size="sm" /> : busy ? <CornerDownRight size="sm" /> : <ArrowUp size="sm" />}
              </button>
            ) : null}
          </div>
        </div>
      </form>
    </div>
  );
}

const PERMISSION_META: Record<ChatPermissionMode, { icon: (size: "sm" | "md") => ReactNode; label: string; description: string }> = {
  ask: { icon: (size) => <Hand size={size} aria-hidden="true" />, label: "permissionMode.ask", description: "permissionMode.askDescription" },
  "accept-edits": { icon: (size) => <Pencil size={size} aria-hidden="true" />, label: "permissionMode.acceptEdits", description: "permissionMode.acceptEditsDescription" },
  auto: { icon: (size) => <ShieldCheck size={size} aria-hidden="true" />, label: "permissionMode.auto", description: "permissionMode.autoDescription" },
  bypass: { icon: (size) => <ShieldWarning size={size} aria-hidden="true" />, label: "permissionMode.bypass", description: "permissionMode.bypassDescription" },
};

/** Compact icon-only composer Mode button: Plan mode + the 4 unified native permission modes. */
function ModeSelector({ state }: { state: ChatState }) {
  const activeMode = state.planning ? "plan" : state.permission;
  const active = state.planning
    ? { icon: <ClipboardList size="md" aria-hidden="true" />, label: t("permissionMode.plan"), title: t("permissionMode.planDescription") }
    : { icon: PERMISSION_META[state.permission].icon("md"), label: t(PERMISSION_META[state.permission].label), title: t(PERMISSION_META[state.permission].description) };
  const items = [
    ...(state.plans
      ? ([
          {
            label: t("permissionMode.plan"),
            description: t("permissionMode.planDescription"),
            icon: <ClipboardList size="sm" />,
            radio: true,
            checked: state.planning,
            onSelect: () => state.setPlanning(!state.planning),
          },
          "separator",
        ] as const)
      : []),
    ...(["ask", "accept-edits", "auto", "bypass"] as const).map((mode) => ({
      label: t(PERMISSION_META[mode].label),
      description: t(PERMISSION_META[mode].description),
      icon: PERMISSION_META[mode].icon("sm"),
      radio: true,
      checked: !state.planning && state.permission === mode,
      ...(mode === "bypass" ? { danger: true } : {}),
      onSelect: () => state.setPermission(mode),
    })),
  ];
  return (
    <DropdownMenu
      placement="top-start"
      items={items}
      trigger={(props) => (
        <button
          {...props}
          type="button"
          className="icon-button composer-mode-button"
          // Intentionally monochrome neutral across all modes; do not add per-mode color tints.
          data-mode={activeMode}
          aria-label={`${t("permissionMode.label")}: ${active.label}`}
          title={`${active.label} — ${active.title}`}
        >
          {active.icon}
        </button>
      )}
    />
  );
}

/**
 * The `/` menu, as OhMyGame's: while the message is `/` and one word, the agent's commands that hold the word, those
 * starting with it first. Picking one writes `/<name> ` to go on writing; the agent runs it when the message goes.
 */
const SKILL_LABELS = { skill: "chat.saveSkill", style: "chat.saveStyleSkill", make: "chat.makeSkill" } as const;

/** OhMyGame's own entries in the / menu: Save as Skill, Send later, plan mode. */
type MenuCommand = ChatCommand & { builtin?: "skill" | "later" | "plan" };

/** A row of the / or @ menu, under its section's heading. */
export interface MenuRow {
  key: string;
  section: string;
  icon: ReactNode;
  label: string;
  /** Written as typed (`/name`, `@name`): set in the code font. */
  code?: boolean;
  description?: string;
  pick: () => void;
}

/** Renders `text` with recognized `@plugin` and `@skill` mentions highlighted (using the same scanner as the engine). */
export function renderMentions(text: string, mentions: Mention[] | "loading" | "failed" | undefined, as: "mirror" | "message"): ReactNode {
  if (!Array.isArray(mentions) || !mentions.length || !text.includes("@")) {
    return as === "mirror" && text.endsWith("\n") ? `${text}\u200b` : text;
  }
  const byName = new Map<string, Mention>();
  for (const each of mentions) byName.set(each.name.toLowerCase(), each);
  const parts: ReactNode[] = [];
  let last = 0;
  for (const span of findMentions(text)) {
    const hit = byName.get(span.name);
    if (!hit) continue;
    const token = text.slice(span.start, span.end);
    if (span.start > last) parts.push(text.slice(last, span.start));
    if (as === "mirror") {
      parts.push(
        <mark key={span.start} className="prompt-mention">
          {token}
        </mark>,
      );
    } else {
      const title = hit.displayName ? wordsIn(hit.displayName) : undefined;
      parts.push(
        <span key={span.start} className="prompt-mention" title={title && title !== hit.name ? title : undefined}>
          {token}
        </span>,
      );
    }
    last = span.end;
  }
  if (!parts.length) return as === "mirror" && text.endsWith("\n") ? `${text}\u200b` : text;
  if (last < text.length) parts.push(text.slice(last));
  if (as === "mirror" && text.endsWith("\n")) parts.push("\u200b");
  return parts;
}

/** Synchronized backdrop under a `.prompt-editor` textarea that paints soft pills behind recognized `@mentions`. */
function PromptMentionMirror({ text, mentions, textarea }: { text: string; mentions: Mention[] | "loading" | "failed" | undefined; textarea: RefObject<HTMLTextAreaElement | null> }) {
  const mirror = useRef<HTMLDivElement>(null);
  const shown = Array.isArray(mentions) && mentions.length > 0 && text.includes("@");
  const sync = useCallback(() => {
    const box = textarea.current;
    const layer = mirror.current;
    if (!box || !layer) return;
    layer.style.width = `${box.clientWidth}px`;
    layer.scrollTop = box.scrollTop;
    layer.scrollLeft = box.scrollLeft;
  }, [textarea]);
  useLayoutEffect(() => {
    const box = textarea.current;
    if (!shown || !box) return;
    sync();
    box.addEventListener("scroll", sync, { passive: true });
    const observer = new ResizeObserver(sync);
    observer.observe(box);
    return () => {
      box.removeEventListener("scroll", sync);
      observer.disconnect();
    };
  }, [shown, textarea, sync]);
  useEffect(() => {
    if (shown) sync();
  }, [shown, text, sync]);
  if (!shown) return null;
  return (
    <div ref={mirror} className="prompt-editor prompt-editor-mirror" aria-hidden="true">
      {renderMentions(text, mentions, "mirror")}
    </div>
  );
}

/** Matches `query` across canonical slug and localized titles (prefix matches first) and builds the `@` menu rows. */
export function mentionMenuRows(mentions: Mention[], query: string, onPick: (name: string) => void): MenuRow[] {
  const lowered = query.toLowerCase();
  const matchRank = (mention: Mention): 0 | 1 | 2 => {
    if (!lowered) return 0;
    let matched = false;
    for (const term of [mention.name, ...wordValues(mention.displayName)]) {
      const candidate = term.toLowerCase();
      if (candidate.startsWith(lowered)) return 0;
      if (candidate.includes(lowered)) matched = true;
    }
    return matched ? 1 : 2;
  };
  const sort = (list: Mention[]) =>
    list
      .map((mention) => ({ mention, rank: matchRank(mention) }))
      .filter(({ rank }) => rank < 2)
      .sort((a, b) => a.rank - b.rank || Number(Boolean(b.mention.starred)) - Number(Boolean(a.mention.starred)))
      .map(({ mention }) => mention);
  const row = (mention: Mention): MenuRow => {
    const label = (mention.displayName ? wordsIn(mention.displayName) : "") || mention.name;
    return {
      key: `${mention.kind}:${mention.name}`,
      section: t(mention.kind === "plugin" ? "chat.mentionPlugins" : "chat.mentionSkills"),
      icon:
        mention.kind === "plugin" ? (
          <PluginTile size="xs" slug={mention.name} name={label} icon={mention.icon} />
        ) : (
          <SkillTile size="xs" slug={mention.name} name={label} cover={mention.cover} plugin={mention.plugin} />
        ),
      label,
      ...(mention.description ? { description: mention.description } : {}),
      pick: () => onPick(mention.name),
    };
  };
  return [...sort(mentions.filter((mention) => mention.kind === "plugin")), ...sort(mentions.filter((mention) => mention.kind === "skill"))].map(row);
}

/** Whether the composer popup should stay visible (hides empty non-loading inline `@` queries so prose never traps the user). */
export function isComposerMenuOpen(state: {
  suppress?: boolean;
  triggerKey?: string;
  closedTrigger?: string;
  query: string;
  loading: boolean;
  rowCount: number;
}): boolean {
  if (state.suppress || !state.triggerKey || state.closedTrigger === state.triggerKey) return false;
  return state.triggerKey === "/" || state.loading || state.rowCount > 0 || state.query.length === 0;
}

/**
 * The box's menus, as OhMyGame's: `/` and one word for the agent's commands and OhMyGame's own, `@` and a word where
 * the caret is for the project's plugins and Skills, which the engine tells the agent about. Those that hold the word
 * come, ones starting with it first; arrows, Enter or Tab, Esc.
 */
function useComposerMenu(text: string, caret: number, state: ChatState, picks: { command: (command: MenuCommand) => void; mention: (name: string, from: number) => void }, suppress = false) {
  const slash = /^\/(\S*)$/.exec(text);
  const at = slash ? undefined : mentionQueryAt(text, caret);
  const triggerKey = slash ? "/" : at ? `@:${at.from}` : undefined;
  const [closedTrigger, setClosedTrigger] = useState<string>();
  const [selected, setSelected] = useState(0);
  const { loadCommands, loadMentions } = state;
  useEffect(() => {
    if (slash) loadCommands();
  }, [Boolean(slash), loadCommands]);
  const hasAt = text.includes("@");
  useEffect(() => {
    if (hasAt) loadMentions();
  }, [hasAt, loadMentions]);
  useEffect(() => {
    if (!triggerKey || (closedTrigger !== undefined && closedTrigger !== triggerKey)) setClosedTrigger(undefined);
  }, [triggerKey, closedTrigger]);
  const query = (slash?.[1] ?? at?.query ?? "").toLowerCase();
  useEffect(() => setSelected(0), [query, Boolean(slash), Boolean(at)]);
  const first = <T,>(list: T[], name: (each: T) => string) => list.filter((each) => name(each).toLowerCase().includes(query)).sort((a, b) => Number(!name(a).toLowerCase().startsWith(query)) - Number(!name(b).toLowerCase().startsWith(query)));
  let rows: MenuRow[] = [];
  if (slash) {
    // OhMyGame's own first, found by their names in either language.
    const own: MenuCommand[] = [
      { name: "save-skill", description: t("chat.saveSkillHint"), builtin: "skill" as const, words: `save skill ${t("chat.saveSkill")}` },
      { name: "later", description: t("chat.laterCommand"), builtin: "later" as const, words: "later schedule" },
      ...(state.plans ? [{ name: "plan", description: t(state.planning ? "planMode.turnOff" : "planMode.turnOn"), builtin: "plan" as const, words: "plan" }] : []),
    ]
      .filter((command) => !query || `${command.name} ${command.words}`.toLowerCase().includes(query))
      .map(({ words: _words, ...command }) => command);
    const theirs = first(Array.isArray(state.commands) ? state.commands : [], (command) => command.name);
    rows = [...own, ...theirs].map((command: MenuCommand) => ({
      key: `/${command.name}`,
      section: t("chat.commands"),
      icon: command.builtin === "skill" ? <SkillMark size="sm" /> : command.builtin === "later" ? <Clock size="sm" /> : command.builtin === "plan" ? <ClipboardList size="sm" /> : <WandSparkles size="sm" />,
      label: `/${command.name}`,
      code: true,
      ...(command.description ? { description: command.description } : {}),
      pick: () => picks.command(command),
    }));
  } else if (at) {
    rows = mentionMenuRows(Array.isArray(state.mentions) ? state.mentions : [], query, (name) => picks.mention(name, at.from));
  }
  const loading = slash ? state.commands === "loading" : state.mentions === "loading";
  const open = isComposerMenuOpen({ suppress, triggerKey, closedTrigger, query, loading, rowCount: rows.length });
  const index = Math.min(selected, Math.max(0, rows.length - 1));
  /** Handles the menu's keys; true when the key was its. */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || isComposing(event)) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!rows.length) return false;
      event.preventDefault();
      setSelected((index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setClosedTrigger(triggerKey);
      return true;
    }
    // With nothing matching, Enter sends what was written.
    if (((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") && rows[index]) {
      event.preventDefault();
      rows[index].pick();
      return true;
    }
    return false;
  };
  const dismiss = useCallback(() => setClosedTrigger(triggerKey), [triggerKey]);
  const reopen = useCallback(() => setClosedTrigger(undefined), []);
  return { open, rows, loading, selected: index, onHover: setSelected, onKeyDown, dismiss, reopen };
}

function ComposerMenu({
  rows,
  loading,
  selected,
  onHover,
  anchor,
  placement = "top",
  onDismiss,
}: {
  rows: MenuRow[];
  loading: boolean;
  selected: number;
  onHover: (index: number) => void;
  anchor: RefObject<HTMLElement | null>;
  placement?: "top" | "bottom";
  onDismiss?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ opacity: 0 });
  useEffect(() => {
    if (!onDismiss) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || root.current?.contains(target) || anchor.current?.contains(target)) return;
      onDismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [anchor, onDismiss]);
  // Portal into document.body anchored to the prompt box so overflow-clipping ancestors (like Dialog bodies) never
  // cut off the menu, flipping to whichever side has room without ever overlapping the box being typed in.
  useLayoutEffect(() => {
    const target = anchor.current;
    if (!target) return;
    const place = () => {
      const rect = target.getBoundingClientRect();
      const gap = 6;
      const margin = 8;
      const above = Math.max(0, rect.top - gap - margin);
      const below = Math.max(0, innerHeight - rect.bottom - gap - margin);
      const openBelow = placement === "bottom" ? below >= 180 || below >= above : above < 180 && below > above;
      const width = Math.min(rect.width, innerWidth - margin * 2);
      const left = Math.min(Math.max(margin, rect.left), innerWidth - width - margin);
      const maxHeight = Math.min(400, openBelow ? below : above);
      const next: CSSProperties = openBelow ? { top: rect.bottom + gap, left, width, maxHeight } : { bottom: innerHeight - rect.top + gap, left, width, maxHeight };
      setStyle((prev) => (prev.top === next.top && prev.bottom === next.bottom && prev.left === next.left && prev.width === next.width && prev.maxHeight === next.maxHeight ? prev : next));
    };
    const onScroll = (event: Event) => {
      if (scrollAffects(event.target, target)) place();
    };
    place();
    addEventListener("resize", place);
    addEventListener("scroll", onScroll, true);
    const observer = new ResizeObserver(place);
    observer.observe(target);
    return () => {
      removeEventListener("resize", place);
      removeEventListener("scroll", onScroll, true);
      observer.disconnect();
    };
  }, [anchor, placement]);
  // The chosen row stays in view as the arrow keys move through a long list.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`#chat-command-${selected}`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  // Prevent wheel/trackpad scrolling over the popup from chaining into the chat pane behind it (needed in WebKit when
  // the list doesn't overflow or hits its boundary inside a sticky ancestor).
  useEffect(() => {
    const menu = root.current;
    if (!menu) return;
    const onWheel = (event: WheelEvent) => {
      const scroller = list.current;
      if (!scroller || !scroller.contains(event.target as Node | null) || scroller.scrollHeight <= scroller.clientHeight) {
        event.preventDefault();
        return;
      }
      const atTop = scroller.scrollTop <= 0 && event.deltaY < 0;
      const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1 && event.deltaY > 0;
      if (atTop || atBottom) event.preventDefault();
    };
    menu.addEventListener("wheel", onWheel, { passive: false });
    return () => menu.removeEventListener("wheel", onWheel);
  }, []);
  return createPortal(
    <div ref={root} id="chat-commands" className="composer-command-menu composer-context-menu" role="listbox" aria-label={rows[0]?.section ?? t("chat.commands")} style={style} onMouseDown={(event) => event.preventDefault()}>
      <div ref={list} className="composer-context-menu-list" role="presentation">
        {rows.length ? (
          rows.map((row, index) => (
            <Fragment key={row.key}>
              {row.section !== rows[index - 1]?.section ? (
                <div className="composer-context-menu-section" role="presentation">
                  {row.section}
                </div>
              ) : null}
              <button id={`chat-command-${index}`} type="button" tabIndex={-1} role="option" aria-selected={selected === index} className={selected === index ? "is-selected" : undefined} onMouseEnter={() => onHover(index)} onClick={row.pick}>
                <span className="composer-context-menu-icon">{row.icon}</span>
                <span className={row.code ? "composer-context-menu-command" : undefined}>{row.label}</span>
                <small title={row.description}>{row.description}</small>
              </button>
            </Fragment>
          ))
        ) : (
          <div className="composer-context-menu-empty" role="status">
            {loading ? <Spinner size="sm" /> : t("chat.commandsNoMatch")}
          </div>
        )}
      </div>
      <div className="composer-context-menu-foot" aria-hidden="true">
        <Kbd>↑↓</Kbd>
        {t("chat.commandKeys.select")}
        <Kbd>↵</Kbd>
        {t("chat.commandKeys.use")}
        <Kbd>Esc</Kbd>
        {t("chat.commandKeys.close")}
      </div>
    </div>,
    document.body,
  );
}

/** The latest turn's to-do list: the last one since the person's last message (one sent into the turn is in it). */
function turnTodos(items: ChatItem[]): { id: string; todos: ChatTodo[] } | undefined {
  const last = items.findLast((item) => item.kind === "todos" || (item.kind === "user" && !item.steered));
  return last?.kind === "todos" ? { id: last.id, todos: last.todos } : undefined;
}

/** Latest reported context fullness (0–100) for the current conversation, if the agent reports it. */
function lastContextPercent(items: ChatItem[]): number | undefined {
  const last = items.findLast((item) => item.kind === "usage" || item.kind === "user");
  const context = last?.kind === "usage" ? last.usage.context : undefined;
  return context && context.window > 0 ? Math.min(100, Math.round((context.used / context.window) * 100)) : undefined;
}

/** The agent's progress through its to-do list, above the box while it works: one line, the whole list when opened. */
function TodoProgress({ todos, busy, onDismiss }: { todos: ChatTodo[] | undefined; busy: boolean; onDismiss?: () => void }) {
  const [open, setOpen] = useState(false);
  if (!todos?.length) return null;
  const done = todos.filter((todo) => todo.status === "done").length;
  const pct = Math.round((done / todos.length) * 100);
  const current = todos.find((todo) => todo.status === "running") ?? todos.find((todo) => todo.status === "pending") ?? todos.at(-1);
  return (
    <div className={`todo-progress${open ? " is-open" : ""}${done === todos.length ? " is-complete" : ""}`}>
      <div className="todo-progress-row">
        <button type="button" className="message-queue-row todo-progress-head" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ClipboardList className="message-queue-marker" size="xs" aria-hidden="true" />
          <span className="todo-progress-count">{t("chat.todoCount", { done, count: todos.length })}</span>
          <span className="message-queue-text" title={current?.text}>
            {open ? "" : current?.text}
          </span>
          <ChevronDown className={`todo-progress-chevron${open ? " is-open" : ""}`} size="xs" aria-hidden="true" />
        </button>
        {!busy && onDismiss ? (
          <button type="button" className="todo-progress-dismiss" aria-label={t("chat.dismissTodo")} title={t("chat.dismissTodo")} onClick={onDismiss}>
            <X size="xs" />
          </button>
        ) : null}
      </div>
      <div className="todo-progress-track" aria-hidden="true">
        <div className="todo-progress-fill" style={{ transform: `scaleX(${Math.min(1, Math.max(0, pct / 100))})` }} />
      </div>
      {open ? (
        <ol className="todo-progress-list">
          {todos.map((todo, index) => (
            <li key={index} className={`is-${todo.status}`}>
              {todo.status === "done" ? <Check size="xs" aria-hidden="true" /> : todo.status === "running" ? <Spinner size="xs" aria-hidden="true" /> : <Circle size="xs" aria-hidden="true" />}
              <span>{todo.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

/** Messages set to go later, above the box as OhMyGame's: when, what, change it, take it out. */
function ScheduledMessages({ items, onEdit, onRemove }: { items: ChatLater[]; onEdit: (item: ChatLater) => void; onRemove: (id: string) => void }) {
  if (!items.length) return null;
  const when = (at: string) => new Intl.DateTimeFormat(language(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(Date.parse(at));
  return (
    <div className="message-queue message-queue-tray" aria-label={t("chat.laterLabel")}>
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

/**
 * Messages sent while the agent works, as OhMyGame's queue above the prompt box: edit, send now (into the turn when
 * the agent `steers`, else stopping it) or remove.
 */
function MessageQueue({ items, canSteer, shortcut, onEdit, onSendNow, onRemove }: { items: ChatQueued[]; canSteer: (item: ChatQueued, index: number) => boolean; shortcut: string; onEdit: (item: ChatQueued) => void; onSendNow: (id: string, delivery: ChatImmediateDelivery) => void; onRemove: (id: string) => void }) {
  if (!items.length) return null;
  return (
    <div className="message-queue message-queue-tray" aria-label={t("chat.queue")}>
      {items.map((item, index) => {
        const attachmentCount = (item.images?.length ?? 0) + (item.files?.length ?? 0) + (item.folders?.length ?? 0);
        const steers = canSteer(item, index);
        const delivery: ChatImmediateDelivery = steers ? "steer" : "interrupt";
        const sendNowBase = t(steers ? "chat.queueSendNowSteerTitle" : "chat.queueSendNowTitle");
        return (
          <div key={item.id} className="message-queue-row">
            <CornerDownRight className="message-queue-marker" size="xs" aria-hidden="true" />
            <span className="message-queue-text" title={item.text}>
              {item.text}
            </span>
            {attachmentCount > 0 ? <span className="message-queue-badge">{t("chat.queueAttachments", { count: attachmentCount })}</span> : null}
            <div className="message-queue-controls">
              <div className="message-queue-actions">
                {/* Files can't go back into the box, so one with files is removed and sent again instead. */}
                <button type="button" disabled={attachmentCount > 0} onClick={() => onEdit(item)} title={attachmentCount > 0 ? t("chat.queueEditPictures") : t("chat.queueEdit")} aria-label={t("chat.queueEdit")}>
                  <Pencil size="xs" />
                </button>
                <button type="button" onClick={() => onRemove(item.id)} title={t("chat.queueRemove")} aria-label={t("chat.queueRemove")}>
                  <Trash2 size="xs" />
                </button>
              </div>
              <button
                type="button"
                className={`message-queue-send-now${steers ? "" : " is-interrupt"}`}
                onClick={() => onSendNow(item.id, delivery)}
                title={index === 0 ? `${sendNowBase} (${shortcut})` : sendNowBase}
              >
                {steers ? <CornerDownRight size="xs" /> : <CircleStop size="xs" />}
                <span>{t(steers ? "chat.queueSteer" : "chat.queueStopAndSend")}</span>
              </button>
            </div>
          </div>
        );
      })}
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
  const user = useUser();
  const isOhMyGame = Boolean(picker.value?.id.startsWith("ohmygame/"));
  const { billing, quotas } = useAccountBilling(isOhMyGame ? user?.id : undefined);
  // When an `ohmygame/*` model is selected, show OhMyGame period quota and HIDE Claude Code / Codex native 5h/7d windows.
  const extra = isOhMyGame
    ? <OhMyGameQuotaInline quotas={quotas} planName={billing?.current?.plan_name} />
    : state.limits.length && state.agent
      ? <AgentUsageInline limits={state.limits} agent={state.agent} compact />
      : undefined;
  return (
    <ModelPicker
      models={picker.models}
      failed={picker.failed}
      value={picker.value}
      valueAgentListed={picker.valueAgentListed}
      effort={state.effort}
      speed={state.speed}
      onOpen={state.loadModels}
      onPick={state.pick}
      // The model's own level is its default, so the agent goes on choosing it.
      onEffort={(level) => state.chooseEffort(level === picker.value?.defaultEffort ? "default" : level)}
      onSpeed={state.chooseSpeed}
      extra={extra}
    />
  );
}
