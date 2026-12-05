// The project page's chat with a coding agent (M6): what it says streams in, its tool calls fold into one line,
// and its questions wait as cards anyone can answer, here or on another device. Everything comes from the chat
// entries and the event stream; `omg chat` sees the same chat.
import type { EngineClient } from "@omg/client";
import type { ChatAnswer, ChatDeltaEvent, ChatItem, ChatItemEvent, ChatModel, ChatQueued, ChatQueueEvent, ChatStatus, ChatStatusEvent, ChatSummary } from "@omg/protocol";
import { type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ago, fileUrl, onEvents, useNow } from "../engine.ts";
import { t } from "../i18n.ts";
import { ArrowUp, ChevronDown, ChevronRight, CornerDownRight, DangerCircle, ExternalLink, FileText, History, type IconComponent, InfoCircle, MessageSquarePlus, Pencil, Plus, Search, Spinner, Stop, Terminal, Toolbox, Trash2, WandSparkles, X } from "../icons.ts";
import { Markdown } from "../markdown.tsx";
import { CopyCommand } from "./parts.tsx";
import { Button, DropdownMenu, Empty, IconButton, type MenuEntry } from "../ui/index.ts";

interface Agent {
  name: string;
  title: string;
  /** Whether its program is on this computer; the engine looks each time it lists chats. */
  installed: boolean;
  /** The one new chats use (the chat.agent setting, else the first installed). */
  default?: boolean;
  install?: { command: string; url: string; signIn: string };
}

export type ChatState = ReturnType<typeof useChat>;

/** One file of `omg chat diff`: lines for text, sizes only for a binary or large file. */
interface FileDiff {
  path: string;
  added: number;
  removed: number;
  hunks?: { kind: "same" | "added" | "removed"; text: string; before?: number; after?: number }[][];
  binary?: true;
  large?: true;
  clipped?: true;
  bytes: { before?: number; after?: number };
}

/** One project's chats: the list, the one shown, what it says, and what can be done with it. */
export function useChat(client: EngineClient, root: string) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>();
  /** The chat shown; undefined while writing the first message of a new one. */
  const [current, setCurrent] = useState<string>();
  const [newAgent, setNewAgent] = useState<string>();
  /** The model picked for the next message: a new chat's, or a change to the shown chat's. Undefined: as it is. */
  const [picked, setPicked] = useState<{ chat?: string; model: string }>();
  const [models, setModels] = useState<Record<string, ChatModel[] | "loading" | "failed">>({});
  const [items, setItems] = useState<ChatItem[]>([]);
  const [status, setStatus] = useState<ChatStatus>("off");
  /** Messages waiting for the agent's turn to end. */
  const [queued, setQueued] = useState<ChatQueued[]>([]);
  const [failed, setFailed] = useState<string>();
  const fail = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);
  const currentRef = useRef(current);
  currentRef.current = current;

  const loadList = useCallback(
    () =>
      client.run("chats", {}).then((result) => {
        const data = result.data as { chats: ChatSummary[]; agents: Agent[] };
        setAgents(data.agents);
        setChats(data.chats);
        return data;
      }),
    [client],
  );

  useEffect(() => {
    loadList().then((data) => setCurrent((chosen) => chosen ?? data.chats[0]?.id), fail);
  }, [loadList, fail]);

  // Without an agent, the person is likely installing one in a terminal: look again when they come back.
  const ready = useMemo(() => agents.filter((candidate) => candidate.installed), [agents]);
  const checkAgain = useCallback(() => void loadList().catch(fail), [loadList, fail]);
  useEffect(() => {
    if (!agents.length || ready.length) return;
    addEventListener("focus", checkAgain);
    return () => removeEventListener("focus", checkAgain);
  }, [agents.length, ready.length, checkAgain]);

  // The chosen chat: what it holds now, then what changes.
  useEffect(() => {
    setItems([]);
    setStatus("off");
    setQueued([]);
    if (!current) return;
    let stopped = false;
    void client
      .run("chat_show", { chat: current })
      .then((result) => {
        if (stopped) return;
        const data = result.data as { chat: ChatSummary; items: ChatItem[] };
        // Events seen before (or while) reading may repeat what it says; items replace by id, text by offset.
        setItems((seen) => merge(data.items, seen));
        setStatus(data.chat.status);
        setQueued(data.chat.queued ?? []);
      })
      .catch(fail);
    return () => {
      stopped = true;
    };
  }, [client, current, fail]);

  useEffect(
    () =>
      onEvents((event) => {
        if (!event.type.startsWith("chat.")) return;
        const data = event.data as ChatStatusEvent | ChatItemEvent | ChatDeltaEvent | ChatQueueEvent;
        if (data.project !== root) return;
        if (event.type === "chat.queue") {
          if (data.chat === currentRef.current) setQueued((data as ChatQueueEvent).queued);
          return;
        }
        if (event.type === "chat.status") {
          const { status: next } = data as ChatStatusEvent;
          setChats((list) => list?.map((chat) => (chat.id === data.chat ? { ...chat, status: next } : chat)));
          if (data.chat === currentRef.current) setStatus(next);
          return;
        }
        if (event.type === "chat.item") {
          const { item } = data as ChatItemEvent;
          setChats((list) => {
            // A chat started elsewhere (the CLI, another device) joins the list.
            if (list && !list.some((chat) => chat.id === data.chat)) void loadList().catch(() => {});
            return list?.map((chat) => (chat.id === data.chat ? { ...chat, updatedAt: item.at, title: chat.title || (item.kind === "user" ? item.text : "") } : chat));
          });
          if (data.chat === currentRef.current) setItems((list) => upsert(list, item));
          return;
        }
        if (data.chat !== currentRef.current) return;
        const delta = data as ChatDeltaEvent;
        setItems((list) =>
          list.map((item) => (item.id === delta.item && item.kind === "agent" && item.text.length >= delta.offset ? { ...item, text: item.text.slice(0, delta.offset) + delta.text } : item)),
        );
      }),
    [root, loadList],
  );

  const chat = chats?.find((candidate) => candidate.id === current);
  const agent = chat?.agent ?? newAgent ?? ready.find((candidate) => candidate.default)?.name ?? ready[0]?.name ?? agents[0]?.name;
  const agentTitle = agents.find((candidate) => candidate.name === agent)?.title ?? agent ?? "the agent";
  const model = picked && picked.chat === current ? picked.model : chat?.model;

  // Listing starts the agent's program, so it waits until the menu is opened; the engine keeps the list a while.
  const loadModels = useCallback(() => {
    if (!agent || models[agent]) return;
    setModels((known) => ({ ...known, [agent]: "loading" }));
    client.run("chat_models", { agent }).then(
      (result) => setModels((known) => ({ ...known, [agent]: (result.data as { models: ChatModel[] }).models })),
      () => setModels((known) => ({ ...known, [agent]: "failed" })),
    );
  }, [client, agent, models]);

  /** `images`: data: URLs; the engine keeps them in the chat's folder. */
  const send = async (text: string, images: string[] = []) => {
    setFailed(undefined);
    try {
      let id = current;
      if (!id) {
        const started = (await client.run("chat_start", { ...(agent ? { agent } : {}), ...(model ? { model } : {}) })).data as ChatSummary;
        setChats((list) => [started, ...(list ?? [])]);
        setCurrent((id = started.id));
      }
      // A model changed in the menu goes with the message; the chat keeps it for the next ones.
      const change = model && model !== chats?.find((candidate) => candidate.id === id)?.model ? model : undefined;
      // Its reply comes through the event stream; the job runs until the turn ends.
      await client.call("chat_send", { text, chat: id, ...(images.length ? { images } : {}), ...(change ? { model: change } : {}) }, { wait: 0 });
      if (change) setChats((list) => list?.map((candidate) => (candidate.id === id ? { ...candidate, model: change } : candidate)));
      setPicked(undefined);
    } catch (cause) {
      fail(cause);
      throw cause;
    }
  };
  return {
    agents,
    ready,
    checkAgain,
    chats,
    chat,
    current,
    open: setCurrent,
    /** A new chat starts with the next message. */
    startNew: () => setCurrent(undefined),
    root,
    agent,
    agentTitle,
    chooseAgent: (name: string) => {
      setNewAgent(name);
      setPicked(undefined);
    },
    model,
    models: agent ? models[agent] : undefined,
    loadModels,
    chooseModel: (id: string) => setPicked({ chat: current, model: id }),
    items,
    status,
    failed,
    send,
    stop: () => void client.run("chat_stop", { chat: current }).catch(fail),
    queued,
    unqueue: (id: string) => client.run("chat_unqueue", { id, chat: current }).then(() => undefined, fail),
    /** Stops the turn; the message goes next. */
    sendNow: (id: string) => void client.run("chat_send_now", { id, chat: current }).catch(fail),
    answer: (question: string, reply: ChatAnswer) => void client.run("chat_answer", { question, answer: reply, chat: current }).catch(fail),
    /** Undoes or redoes a turn's file changes; the item changes through the event stream. */
    undo: (item: string, direction: "undo" | "redo", conflicts?: "keep" | "overwrite") =>
      client.run(`chat_${direction}`, { item, chat: current, ...(conflicts ? { conflicts } : {}) }).then((result) => result.data as { changed: string[]; kept: string[] }),
    /** What a turn did to one file, line by line (`omg chat diff`). */
    diff: (item: string, file: string) => client.run("chat_diff", { item, file, chat: current }).then((result) => (result.data as { files: FileDiff[] }).files[0]!),
  };
}

/** The chat's tab title: what its first message asked. */
export function chatTitle(state: ChatState): string {
  return state.chat?.title || t("chat.newConversation");
}

/** The chat panel's toolbar, as OhMyGame's: the history and a new conversation. */
export function ChatActions({ state }: { state: ChatState }) {
  const total = useMemo(() => chatTotal(state.items), [state.items]);
  return (
    <div className="chat-header-actions">
      {total.turns > 0 && (
        <span className="chat-usage" title={t("chat.usageDetail", { input: tokenCount(total.read), cached: tokenCount(total.cached), output: tokenCount(total.output), turns: total.turns })}>
          {t("chat.usageTotal", { total: tokenCount(total.read + total.output) })}
        </span>
      )}
      {/* As OhMyGame's: history is always there, empty while there is none. */}
      {state.chats && (
        <DropdownMenu
          placement="bottom-end"
          items={[
            { heading: t("chat.history") },
            ...state.chats.map((option) => ({
              label: option.title || t("chat.newConversation"),
              description: ago(option.updatedAt),
              checked: option.id === state.current,
              radio: true,
              onSelect: () => state.open(option.id),
            })),
          ]}
          trigger={(props) => (
            <IconButton {...props} size="sm" label={t("chat.history")} disabled={!state.chats?.length}>
              <History size="md" />
            </IconButton>
          )}
        />
      )}
      <IconButton size="sm" label={t("chat.newConversation")} onClick={state.startNew} disabled={!state.current}>
        <MessageSquarePlus size="md" />
      </IconButton>
    </div>
  );
}

/** The chat panel, as OhMyGame's agent pane: the timeline, then a question waiting for an answer, then the composer. */
/** `placeholder`: the box's words in a project just made from Home, which also puts the cursor there. */
export function ChatPane({ state, placeholder }: { state: ChatState; placeholder?: string }) {
  const { chats, agents, items, status, failed, agentTitle } = state;
  const busy = status === "working" || status === "waiting";
  const body = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && body.current) body.current.scrollTop = body.current.scrollHeight;
  });
  const groups = useMemo(() => group(items.filter((item) => item.kind !== "confirm" || item.answer)), [items]);
  const waiting = items.find((item): item is ChatItem & { kind: "confirm" } => item.kind === "confirm" && !item.answer);

  if (chats === undefined) return failed ? <Empty fill tone="error" title={t("chat.loadFailed")} description={failed} /> : null;
  if (!state.ready.length && !chats.length) return <NoAgent agents={agents} onCheck={state.checkAgain} />;
  return (
    <section className="agent-pane" aria-label={t("panels.chat")}>
      <div
        ref={body}
        className="agent-body scroll-on-hover"
        onScroll={(event) => {
          const element = event.currentTarget;
          following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
      >
        <div className="timeline" aria-live="polite">
          {!items.length ? (
            <div className="chat-start">
              <Empty fill title={t("chat.startTitle")} description={t("chat.startDescription", { agent: agentTitle })} />
            </div>
          ) : (
            groups.map((entry, index) =>
              Array.isArray(entry) ? (
                <Steps key={entry[0]!.id} steps={entry} />
              ) : entry.kind === "user" ? (
                <div key={entry.id} className="user-input">
                  {entry.images?.length ? (
                    <div className="user-message-images">
                      {entry.images.map((file, number) => (
                        <img key={file} src={fileUrl(state.root, file)} alt={t("chat.picture", { number: number + 1 })} />
                      ))}
                    </div>
                  ) : null}
                  <div className="user-message">{entry.text}</div>
                </div>
              ) : entry.kind === "agent" ? (
                // The answer that ends a turn is spaced from the next one, as OhMyGame's final response.
                <div key={entry.id} className={endsTurn(groups, index) ? "assistant-response" : undefined}>
                  <div className="assistant-message">
                    <Markdown text={entry.text} />
                  </div>
                </div>
              ) : entry.kind === "confirm" ? (
                <Event key={entry.id} icon={Terminal} muted={entry.answer === "no"} text={t(entry.answer === "no" ? "chat.denied" : entry.answer === "always" ? "chat.allowedAlways" : "chat.allowed", { subject: entry.title })} />
              ) : entry.kind === "note" ? (
                <Event key={entry.id} icon={InfoCircle} text={entry.text} />
              ) : entry.kind === "changes" ? (
                <TurnChanges key={entry.id} item={entry} busy={busy} onUndo={state.undo} onDiff={state.diff} />
              ) : entry.kind === "usage" ? (
                <p key={entry.id} className="turn-usage">
                  {t("chat.usageTurn", { input: tokenCount(entry.usage.input + entry.usage.cacheRead + entry.usage.cacheWrite), output: tokenCount(entry.usage.output) })}
                </p>
              ) : null,
            )
          )}
          {busy && !waiting && <Working since={items.findLast((item) => item.kind === "user")?.at} />}
          {failed && <Event icon={DangerCircle} error text={failed} />}
        </div>
        <div className="chat-input">
          {waiting && <Question item={waiting} agentTitle={agentTitle} onAnswer={state.answer} />}
          <Composer state={state} busy={busy} placeholder={items.length ? undefined : placeholder} />
        </div>
      </div>
    </section>
  );
}

function endsTurn(groups: ReturnType<typeof group>, index: number): boolean {
  const next = groups[index + 1];
  // A turn's usage line, when its agent reported one, comes last and takes the space instead.
  return !next || (!Array.isArray(next) && next.kind === "user");
}

/** 950, 12.3k, 1.2M. */
function tokenCount(count: number): string {
  return count < 1000 ? String(count) : count < 1_000_000 ? `${Number((count / 1000).toFixed(1))}k` : `${Number((count / 1_000_000).toFixed(1))}M`;
}

/** What the chat's turns spent together, by the usage lines their agents reported. */
function chatTotal(items: ChatItem[]) {
  const total = { read: 0, cached: 0, output: 0, turns: 0 };
  for (const item of items)
    if (item.kind === "usage") {
      total.read += item.usage.input + item.usage.cacheRead + item.usage.cacheWrite;
      total.cached += item.usage.cacheRead;
      total.output += item.usage.output;
      total.turns++;
    }
  return total;
}

/** One line in the conversation: an answered question, a note from the engine, an error. */
function Event({ icon: Icon, text, muted = false, error = false }: { icon: IconComponent; text: string; muted?: boolean; error?: boolean }) {
  return (
    <div className={`timeline-event${muted ? " timeline-event-muted" : ""}${error ? " timeline-event-error" : ""}`} title={text}>
      <Icon size="sm" aria-hidden="true" />
      <span className="approval-outcome">{text}</span>
    </div>
  );
}

type Changes = ChatItem & { kind: "changes" };
const callFailure = (cause: unknown) => (cause as { body?: { code?: string; message?: string } }).body ?? { message: cause instanceof Error ? cause.message : String(cause) };

/** Scrolls the chat so `element`, opened at the bottom, isn't left under the composer. */
function revealAboveComposer(element: Element | null | undefined) {
  const body = element?.closest(".agent-body");
  const composer = body?.querySelector(".chat-input");
  if (!element || !body || !composer) return;
  const hidden = element.getBoundingClientRect().bottom - composer.getBoundingClientRect().top + 8;
  if (hidden > 0) body.scrollTop += hidden;
}

/** What a turn changed in the project's files, under its answer, with Undo and Reapply (OhMyGame's turn changes). */
function TurnChanges({ item, busy, onUndo, onDiff }: { item: Changes; busy: boolean; onUndo: ChatState["undo"]; onDiff: ChatState["diff"] }) {
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<string>();
  const [error, setError] = useState<string>();
  /** Files changed since, waiting for the person to keep or overwrite them. */
  const [conflict, setConflict] = useState<{ direction: "undo" | "redo"; message: string }>();
  // The choice opens below the list; it is scrolled up from under the composer, as it waits for an answer.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => revealAboveComposer(panel.current), [conflict]);
  const one = (key: string, count: number) => t(`chat.changes.${key}${count === 1 ? "One" : ""}`, { count });

  const run = async (direction: "undo" | "redo", conflicts?: "keep" | "overwrite") => {
    setWorking(true);
    setError(undefined);
    setResult(undefined);
    try {
      const { changed, kept } = await onUndo(item.id, direction, conflicts);
      setConflict(undefined);
      setResult([changed.length ? one(direction === "undo" ? "putBack" : "reapplied", changed.length) : t("chat.changes.nonePutBack"), ...(kept.length ? [one("kept", kept.length)] : [])].join(" "));
    } catch (cause) {
      const body = callFailure(cause);
      if (body.code === "conflict" && !conflicts && /--conflicts/.test(body.message ?? "")) setConflict({ direction, message: (body.message ?? "").replace(/ Keep (it|them) \(--conflicts keep\).*$/, "") });
      else setError(body.message);
    }
    setWorking(false);
  };
  const disabled = busy || working;

  return (
    <div className="turn-changes">
      <button className="turn-changes-summary turn-changes-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{one("files", item.count)}</span>
        {item.undone ? <span>{item.kept ? t("chat.changes.partlyUndone") : t("chat.changes.undone")}</span> : null}
        <ChevronRight className={`turn-change-chevron${open ? " is-open" : ""}`} size="sm" aria-hidden="true" />
      </button>
      {open ? (
        <div>
          <ul className="turn-changes-list">
            {item.files.map((file) => (
              <ChangedFile key={file.path} item={item.id} path={file.path} change={file.change} load={onDiff} />
            ))}
            {item.count > item.files.length ? <li className="turn-changes-note">{t("chat.changes.andMore", { count: item.count - item.files.length })}</li> : null}
          </ul>
          <div className="turn-changes-controls">
            {item.undone && item.kept ? (
              <button className="turn-changes-undo" type="button" disabled={disabled} onClick={() => void run("undo")}>
                {t("chat.changes.undoRest")}
              </button>
            ) : null}
            <button className="turn-changes-undo" type="button" disabled={disabled} onClick={() => void run(item.undone ? "redo" : "undo")}>
              {item.undone ? t("chat.changes.reapply") : t("chat.changes.undo")}
            </button>
          </div>
          {result ? (
            <p className="turn-changes-result" role="status">
              {result}
            </p>
          ) : null}
          {conflict ? (
            <div ref={panel} className="turn-changes-panel" role="group" aria-label={t("chat.changes.undo")}>
              <p>{conflict.message}</p>
              <p>{t("chat.changes.conflictsHint")}</p>
              <div className="turn-changes-actions">
                <button className="primary" type="button" disabled={disabled} onClick={() => void run(conflict.direction, "keep")}>
                  {t("chat.changes.keep")}
                </button>
                <button type="button" disabled={disabled} onClick={() => void run(conflict.direction, "overwrite")}>
                  {t("chat.changes.overwrite")}
                </button>
                <button type="button" disabled={working} onClick={() => setConflict(undefined)}>
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          ) : null}
          {error ? (
            <p className="turn-changes-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const SIGNS = { same: " ", added: "+", removed: "-" } as const;
const sizeOf = (bytes: number | undefined) => (bytes === undefined ? "—" : bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`);

/** A file the turn changed; opening it shows what the turn did to it, line by line, as OhMyGame's. */
function ChangedFile({ item, path, change, load }: { item: string; path: string; change: string; load: ChatState["diff"] }) {
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState<FileDiff | { failed: string }>();
  useEffect(() => {
    if (!open || diff) return;
    load(item, path).then(setDiff, (cause: unknown) => setDiff({ failed: callFailure(cause).message ?? String(cause) }));
  }, [open, diff, item, path, load]);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (open) revealAboveComposer(row.current);
  }, [open, diff]);
  const body = () => {
    if (!diff) return <p className="turn-changes-note">{t("chat.changes.loadingFile")}</p>;
    if ("failed" in diff)
      return (
        <p className="turn-changes-error" role="alert">
          {diff.failed}
        </p>
      );
    if (diff.binary || diff.large) return <p className="turn-changes-note">{t(diff.binary ? "chat.changes.binary" : "chat.changes.large", { before: sizeOf(diff.bytes.before), after: sizeOf(diff.bytes.after) })}</p>;
    if (!diff.hunks?.length) return <p className="turn-changes-note">{t(diff.bytes.before && diff.bytes.after ? "chat.changes.sameLines" : "chat.changes.emptyFile")}</p>;
    return (
      <>
        <div className="turn-change-diff">
          {diff.hunks.map((hunk, index) => (
            <div key={index}>
              {index > 0 ? <hr className="turn-change-gap" /> : null}
              {hunk.map((line, row) => (
                <div key={row} className={`turn-change-line turn-change-line-${line.kind}`}>
                  <span className="turn-change-line-number">{line.before}</span>
                  <span className="turn-change-line-number">{line.after}</span>
                  <span className="turn-change-line-sign">{SIGNS[line.kind]}</span>
                  <span className="turn-change-line-text">{line.text}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
        {diff.clipped ? <p className="turn-changes-note">{t("chat.changes.diffTruncated")}</p> : null}
      </>
    );
  };
  return (
    <li ref={row} className="turn-change">
      <button className="turn-change-row" type="button" title={path} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="turn-change-path">
          <Pencil size="xs" aria-hidden="true" />
          <span>{path}</span>
        </span>
        {diff && !("failed" in diff) && diff.hunks ? (
          <span className="change-counts">
            <span className={`change-count-added${diff.added ? "" : " is-zero"}`}>+{diff.added}</span>
            <span className={`change-count-removed${diff.removed ? "" : " is-zero"}`}>−{diff.removed}</span>
          </span>
        ) : (
          <span className="turn-change-kind">{t(`chat.changes.kind.${change}`)}</span>
        )}
        <ChevronRight className={`turn-change-chevron${open ? " is-open" : ""}`} size="xs" aria-hidden="true" />
      </button>
      {open ? body() : null}
    </li>
  );
}

type Tool = ChatItem & { kind: "tool" };

/** A tool's icon, from the verb its title starts with. */
function toolIcon(title: string): IconComponent {
  const verb = title.split(" ", 1)[0]!.toLowerCase();
  if (verb === "ran") return Terminal;
  if (verb === "read" || verb === "listed") return FileText;
  if (verb === "edited" || verb === "wrote" || verb === "created") return Pencil;
  if (verb === "searched" || verb === "found") return Search;
  if (/^(generat|spend)/.test(verb)) return WandSparkles;
  return Toolbox;
}

/** Tool calls in a row, folded into one line as OhMyGame does: the one running, or how many there were. */
function Steps({ steps }: { steps: Tool[] }) {
  const running = steps.findLast((step) => step.status === "running");
  const failures = steps.filter((step) => step.status === "failed").length;
  const shown = running ?? steps.at(-1)!;
  const Icon = toolIcon(shown.title);
  const label = steps.length > 1 && !running ? `${t("chat.steps", { count: steps.length })} · ${shown.title}` : shown.title;
  return (
    <details className="tool-activity-group">
      <summary className="tool-group-summary">
        <Icon size={13} aria-hidden="true" />
        <span className={`tool-label${running ? " activity-shimmer" : ""}`} title={label}>
          {label}
        </span>
        {failures > 0 && <span className="tool-group-failed">{t("chat.failed", { count: failures })}</span>}
        <ChevronRight className="tool-group-chevron" size="sm" aria-hidden="true" />
      </summary>
      <div className="tool-group-items">
        {steps.map((step) => {
          const StepIcon = toolIcon(step.title);
          const row = (
            <div className={`tool-activity tool-row timeline-activity tool-${step.status === "done" ? "completed" : step.status === "running" ? "inProgress" : "failed"}${step.detail ? " tool-row-expandable" : ""}`}>
              <StepIcon size={13} aria-hidden="true" />
              <span className="tool-label" title={step.title}>
                {step.title}
              </span>
              {step.detail ? <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" /> : null}
              <span className="tool-result" aria-label={step.status}>
                {step.status === "failed" ? <X size="xs" /> : null}
              </span>
            </div>
          );
          return step.detail ? (
            <details key={step.id} className="tool-activity-details">
              <summary>{row}</summary>
              <div className="tool-details">
                <pre className="tool-shell-output">{step.detail}</pre>
              </div>
            </details>
          ) : (
            <div key={step.id}>{row}</div>
          );
        })}
      </div>
    </details>
  );
}

/** OhMyGame's approval card, above the composer while it waits. */
/** Neither Claude Code nor Codex is on this computer: how to get one, from their own install commands. */
function NoAgent({ agents, onCheck }: { agents: Agent[]; onCheck: () => void }) {
  return (
    <Empty
      fill
      title={t("chat.noAgent")}
      description={t("chat.noAgentHint")}
      action={
        <div className="agent-install">
          {agents.flatMap((agent) => (agent.install ? [<InstallRow key={agent.name} title={agent.title} install={agent.install} />] : []))}
          <Button onClick={onCheck}>{t("chat.checkAgain")}</Button>
        </div>
      }
    />
  );
}

function InstallRow({ title, install }: { title: string; install: NonNullable<Agent["install"]> }) {
  return (
    <div className="agent-install-row">
      <div className="agent-install-head">
        <strong>{title}</strong>
        <a href={install.url} target="_blank" rel="noreferrer">
          {t("chat.installGuide")}
          <ExternalLink size="sm" />
        </a>
      </div>
      <CopyCommand command={install.command} />
    </div>
  );
}

function Question({ item, agentTitle, onAnswer }: { item: ChatItem & { kind: "confirm" }; agentTitle: string; onAnswer: (question: string, answer: ChatAnswer) => void }) {
  return (
    <section className="questionnaire-card approval-card" aria-label={t("chat.approval")}>
      <header>
        <Terminal size="sm" aria-hidden="true" />
        <strong>{t("chat.asks", { agent: agentTitle })}</strong>
      </header>
      <pre className="approval-card-detail">
        <code>{item.title}</code>
      </pre>
      {item.detail && <p className="approval-card-reason">{item.detail}</p>}
      <footer>
        <Button size="sm" variant="primary" onClick={() => onAnswer(item.id, "yes")}>
          {t("chat.allow")}
        </Button>
        {item.always && (
          <Button size="sm" onClick={() => onAnswer(item.id, "always")}>
            {t("chat.alwaysAllow")}
          </Button>
        )}
        <Button size="sm" variant="ghost" className="approval-card-deny" onClick={() => onAnswer(item.id, "no")}>
          {t("chat.deny")}
        </Button>
      </footer>
    </section>
  );
}

/** "Working for 12s", as OhMyGame's turn summary while the agent works. */
function Working({ since }: { since?: string }) {
  const now = useNow(true);
  const seconds = since ? Math.max(0, Math.floor((now - Date.parse(since)) / 1000)) : 0;
  const duration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return (
    <section className="work-activity work-activity-active">
      <div className="work-summary work-summary-active">
        <span className="activity-shimmer">{t("chat.workingFor", { duration })}</span>
      </div>
    </section>
  );
}

/** OhMyGame's prompt box: the text, then the agent in the model selector's place, then send or stop. */
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_PICTURES = 4;
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

interface Picture {
  id: string;
  file: File;
  url: string;
}

const dataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** OhMyGame's prompt box: what to say, pictures to send with it, the agent and its model, Send or Stop. */
function Composer({ state, busy, placeholder }: { state: ChatState; busy: boolean; placeholder?: string }) {
  const [text, setText] = useState("");
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [notice, setNotice] = useState<string>();
  const [dropping, setDropping] = useState(false);
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const depth = useRef(0);
  // Grows with what is written; the editor's own max-height caps it.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);
  // The previews' object URLs go with the composer.
  const shown = useRef(pictures);
  shown.current = pictures;
  useEffect(() => () => shown.current.forEach((picture) => URL.revokeObjectURL(picture.url)), []);

  const add = (files: File[]) => {
    const fitting = files.filter((file) => PICTURE_TYPES.includes(file.type));
    if (fitting.length < files.length) return setNotice(t("chat.picturesOnly"));
    if (fitting.some((file) => file.size > MAX_PICTURE_BYTES)) return setNotice(t("chat.pictureTooLarge"));
    if (pictures.length + fitting.length > MAX_PICTURES) return setNotice(t("chat.tooManyPictures", { count: MAX_PICTURES }));
    setNotice(undefined);
    setPictures((list) => [...list, ...fitting.map((file) => ({ id: crypto.randomUUID(), file, url: URL.createObjectURL(file) }))]);
  };
  const remove = (id: string) =>
    setPictures((list) => {
      const gone = list.find((picture) => picture.id === id);
      if (gone) URL.revokeObjectURL(gone.url);
      return list.filter((picture) => picture.id !== id);
    });

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const message = text.trim();
    // While the agent works the message waits in the chat's queue, above the box.
    if (!message || sending) return;
    setSending(true);
    try {
      await state.send(message, await Promise.all(pictures.map((picture) => dataUrl(picture.file))));
      setText("");
      pictures.forEach((picture) => URL.revokeObjectURL(picture.url));
      setPictures([]);
      setNotice(undefined);
    } catch {
      // Said in the timeline; the text and pictures stay to try again.
    }
    setSending(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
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
      <MessageQueue
        items={state.queued}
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
        {dropping ? <div className="prompt-box-drop-overlay">{t("chat.dropPictures")}</div> : null}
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
        <div className="prompt-box-input">
          <div className="prompt-box-editor">
            <textarea
              ref={field}
              rows={1}
              value={text}
              className="prompt-editor"
              placeholder={placeholder ?? t("chat.placeholder", { agent: state.agentTitle })}
              autoFocus={placeholder !== undefined}
              aria-label={t("chat.message")}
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
            {/* One thing to add, so the + picks pictures at once; OhMyGame's opens a menu of several. */}
            <button className="icon-button composer-attach-button" type="button" onClick={() => picker.current?.click()} disabled={pictures.length >= MAX_PICTURES} aria-label={t("chat.addPictures")} title={t("chat.addPictures")}>
              <Plus size="md" />
            </button>
            <input
              ref={picker}
              className="visually-hidden"
              type="file"
              accept={PICTURE_TYPES.join(",")}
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
              <button className="icon-button send-button" type="submit" disabled={!text.trim() || sending} title={t("chat.send")} aria-label={t("chat.send")}>
                {sending ? <Spinner size="sm" /> : <ArrowUp size="sm" />}
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}

/** Messages sent while the agent works, as OhMyGame's queue above the prompt box: edit, send now (stopping the turn) or remove. */
function MessageQueue({ items, onEdit, onSendNow, onRemove }: { items: ChatQueued[]; onEdit: (item: ChatQueued) => void; onSendNow: (id: string) => void; onRemove: (id: string) => void }) {
  if (!items.length) return null;
  return (
    <div className="message-queue" aria-label={t("chat.queue")}>
      {items.map((item) => (
        <div key={item.id} className="message-queue-row">
          <CornerDownRight className="message-queue-marker" size="xs" aria-hidden="true" />
          <span className="message-queue-text">{item.text}</span>
          <div className="message-queue-actions">
            {/* Pictures can't go back into the box, so one with pictures is removed and sent again instead. */}
            <button type="button" disabled={Boolean(item.images?.length)} onClick={() => onEdit(item)} title={item.images?.length ? t("chat.queueEditPictures") : undefined} aria-label={t("chat.queueEdit")}>
              <Pencil size="xs" />
            </button>
            <button type="button" onClick={() => onSendNow(item.id)} title={t("chat.queueSendNowTitle")}>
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
function ModelSelector({ state }: { state: ChatState }) {
  const { models, model } = state;
  const list = Array.isArray(models) ? models : [];
  const current = list.find((option) => option.id === model) ?? (model ? undefined : list.find((option) => option.default));
  const name = current?.title ?? model ?? t("chat.defaultModel");
  const items: MenuEntry[] = [];
  if (!state.chat && state.ready.length > 1)
    items.push(
      { heading: t("chat.agent") },
      ...state.ready.map((option) => ({ label: option.title, checked: option.name === state.agent, radio: true, onSelect: () => state.chooseAgent(option.name) })),
      "separator",
    );
  items.push({ heading: t("chat.modelOf", { agent: state.agentTitle }) });
  if (models === "loading" || models === undefined) items.push({ label: t("chat.loadingModels"), disabled: true });
  else if (models === "failed") items.push({ label: t("chat.modelsFailed"), disabled: true });
  else if (!list.length) items.push({ label: t("chat.noModels"), disabled: true });
  else
    items.push(
      ...list.map((option) => ({
        label: option.title,
        description: option.description,
        checked: option === current,
        radio: true,
        onSelect: () => state.chooseModel(option.id),
      })),
    );
  return (
    <div className="model-selector">
      <DropdownMenu
        placement="top-start"
        items={items}
        trigger={(props) => (
          <button
            {...props}
            onClick={() => {
              state.loadModels();
              props.onClick();
            }}
            type="button"
            className="model-selector-trigger"
            aria-label={t("chat.model")}
            title={state.chat ? undefined : state.agentTitle}
          >
            <span className="model-selector-name">{name}</span>
            <ChevronDown className="model-selector-caret" aria-hidden="true" size="sm" />
          </button>
        )}
      />
    </div>
  );
}

/** Items in order; tool calls in a row become one group. */
function group(items: ChatItem[]): (ChatItem | Tool[])[] {
  const out: (ChatItem | Tool[])[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (item.kind === "tool" && Array.isArray(last)) last.push(item);
    else out.push(item.kind === "tool" ? [item] : item);
  }
  // The turn's file changes are noted after its usage; the usage line closes the turn under them.
  for (let index = 0; index < out.length - 1; index++) {
    const [here, next] = [out[index]!, out[index + 1]!];
    if (!Array.isArray(here) && here.kind === "usage" && !Array.isArray(next) && next.kind === "changes") [out[index], out[index + 1]] = [next, here];
  }
  return out;
}

function upsert(list: ChatItem[], item: ChatItem): ChatItem[] {
  const index = list.findIndex((candidate) => candidate.id === item.id);
  if (index < 0) return [...list, item].sort(byId);
  const next = [...list];
  // A reply still streaming keeps the text it has when its item is resent empty.
  const before = list[index]!;
  next[index] = item.kind === "agent" && before.kind === "agent" && before.text.length > item.text.length && before.text.startsWith(item.text) ? { ...item, text: before.text } : item;
  return next;
}

/** What the chat said when read, with anything newer the events already brought. */
function merge(read: ChatItem[], seen: ChatItem[]): ChatItem[] {
  let list = read;
  for (const item of seen) list = upsert(list, item);
  return list;
}

const byId = (a: ChatItem, b: ChatItem) => Number(a.id) - Number(b.id);
