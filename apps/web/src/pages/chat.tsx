// The project page's chat with a coding agent (M6): what it says streams in, its tool calls fold into one line,
// and its questions wait as cards anyone can answer, here or on another device. Everything comes from the chat
// entries and the event stream; `omg chat` sees the same chat.
import type { EngineClient } from "@omg/client";
import type { ChatAnswer, ChatDeltaEvent, ChatItem, ChatItemEvent, ChatStatus, ChatStatusEvent, ChatSummary } from "@omg/protocol";
import { Button, Spinner } from "@pawkit/ui";
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ago, onEvents, useNow } from "../engine.ts";
import { t } from "../i18n.ts";
import { History, Pencil } from "../icons.ts";
import { Markdown } from "../markdown.tsx";
import { DropdownMenu, IconButton, Button as UiButton } from "../ui/index.ts";

interface Agent {
  name: string;
  title: string;
}

export type ChatState = ReturnType<typeof useChat>;

/** One project's chats: the list, the one shown, what it says, and what can be done with it. */
export function useChat(client: EngineClient, root: string) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>();
  /** The chat shown; undefined while writing the first message of a new one. */
  const [current, setCurrent] = useState<string>();
  const [newAgent, setNewAgent] = useState<string>();
  const [items, setItems] = useState<ChatItem[]>([]);
  const [status, setStatus] = useState<ChatStatus>("off");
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

  // The chosen chat: what it holds now, then what changes.
  useEffect(() => {
    setItems([]);
    setStatus("off");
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
        const data = event.data as ChatStatusEvent | ChatItemEvent | ChatDeltaEvent;
        if (data.project !== root) return;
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
  const agent = chat?.agent ?? newAgent ?? agents[0]?.name;
  const agentTitle = agents.find((candidate) => candidate.name === agent)?.title ?? agent ?? "the agent";

  const send = async (text: string) => {
    setFailed(undefined);
    try {
      let id = current;
      if (!id) {
        const started = (await client.run("chat_start", agent ? { agent } : {})).data as ChatSummary;
        setChats((list) => [started, ...(list ?? [])]);
        setCurrent((id = started.id));
      }
      // Its reply comes through the event stream; the job runs until the turn ends.
      await client.call("chat_send", { text, chat: id }, { wait: 0 });
    } catch (cause) {
      fail(cause);
      throw cause;
    }
  };
  return {
    agents,
    chats,
    chat,
    current,
    open: setCurrent,
    /** A new chat starts with the next message. */
    startNew: () => setCurrent(undefined),
    agent,
    agentTitle,
    chooseAgent: setNewAgent,
    items,
    status,
    failed,
    send,
    stop: () => void client.run("chat_stop", { chat: current }).catch(fail),
    answer: (question: string, reply: ChatAnswer) => void client.run("chat_answer", { question, answer: reply, chat: current }).catch(fail),
  };
}

/** The chat's tab title: what its first message asked. */
export function chatTitle(state: ChatState): string {
  return state.chat?.title || t("chat.newConversation");
}

/** The chat panel's toolbar, as OhMyGame's: the history and a new conversation. */
export function ChatActions({ state }: { state: ChatState }) {
  return (
    <div className="chat-header-actions">
      {state.chats && state.chats.length > 0 && (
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
            <IconButton {...props} size="sm" label={t("chat.history")}>
              <History size="md" />
            </IconButton>
          )}
        />
      )}
      <IconButton size="sm" label={t("chat.newConversation")} onClick={state.startNew} disabled={!state.current}>
        <Pencil size="md" />
      </IconButton>
    </div>
  );
}

export function ChatPane({ state }: { state: ChatState }) {
  const { chats, agents, chat, agentTitle, items, status, failed } = state;
  const busy = status === "working" || status === "waiting";
  if (chats === undefined) return failed ? <p className="text-[13px] text-danger">{failed}</p> : null;
  if (!agents.length) return <p className="py-6 text-center text-[13px] text-fg-2">No coding agent here. Install Claude Code or Codex, then reload.</p>;

  return (
    <div className="flex min-h-0 flex-1 flex-col p-3">
      <div className="mb-1 flex items-center gap-1 text-[13px]">
        <DropdownMenu
          items={agents.map((option) => ({ label: option.title, checked: option.name === state.agent, radio: true, onSelect: () => state.chooseAgent(option.name) }))}
          trigger={(props) => (
            <UiButton {...props} variant="ghost" size="sm" disabled={Boolean(chat)} title={chat ? "Each chat keeps its agent" : undefined}>
              {agentTitle}
            </UiButton>
          )}
        />
      </div>
      <Log items={items} agentTitle={agentTitle} onAnswer={state.answer} />
      {failed && <p className="pb-2 text-[12.5px] text-danger">{failed}</p>}
      {busy && <Working status={status} since={items.findLast((item) => item.kind === "user")?.at} />}
      <Composer placeholder={`Ask ${agentTitle}…`} busy={busy} onSend={state.send} onStop={state.stop} />
    </div>
  );
}

/** What the chat says, newest at the bottom; it follows new lines unless scrolled up. */
function Log({ items, agentTitle, onAnswer }: { items: ChatItem[]; agentTitle: string; onAnswer: (question: string, answer: ChatAnswer) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  });
  const groups = useMemo(() => group(items), [items]);
  return (
    <div
      ref={box}
      onScroll={(event) => {
        const element = event.currentTarget;
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
      }}
      className="-mx-1 flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-1 pt-1 pb-3 text-[13.5px]"
    >
      {!items.length && <p className="m-auto max-w-60 text-center text-[13px] text-fg-2">Tell {agentTitle} what to make or change. It works on this game's folder.</p>}
      {groups.map((entry) =>
        Array.isArray(entry) ? (
          <Steps key={entry[0]!.id} steps={entry} />
        ) : entry.kind === "user" ? (
          <div key={entry.id} className="max-w-[85%] self-end rounded-[10px] bg-fill px-3 py-1.5 whitespace-pre-wrap">
            {entry.text}
          </div>
        ) : entry.kind === "agent" ? (
          <Markdown key={entry.id} text={entry.text} />
        ) : entry.kind === "confirm" ? (
          <Question key={entry.id} item={entry} onAnswer={onAnswer} />
        ) : entry.kind === "note" ? (
          <p key={entry.id} className="text-center text-[12.5px] text-fg-2">
            {entry.text}
          </p>
        ) : null,
      )}
    </div>
  );
}

type Tool = ChatItem & { kind: "tool" };

/** Tool calls in a row, as one line: how many, and the last one; open it for each. */
function Steps({ steps }: { steps: Tool[] }) {
  const last = steps.at(-1)!;
  const running = steps.find((step) => step.status === "running");
  const failures = steps.filter((step) => step.status === "failed").length;
  return (
    <details className="group text-[12.5px] text-fg-2">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
        <span className="inline-block w-2.5 transition-none group-open:rotate-90">›</span>
        {running && <Spinner className="size-3" />}
        <span className="min-w-0 truncate">
          {steps.length > 1 ? `${steps.length} steps · ` : ""}
          {(running ?? last).title}
        </span>
        {failures > 0 && <span className="shrink-0 text-danger">{failures === 1 ? "1 failed" : `${failures} failed`}</span>}
      </summary>
      <ul className="mt-1 ml-4 grid gap-0.5">
        {steps.map((step) => (
          <li key={step.id} className={step.status === "failed" ? "text-danger" : undefined}>
            <div className="truncate" title={step.title}>
              {step.title}
            </div>
            {step.detail && <pre className="mt-0.5 mb-1 max-h-32 overflow-auto rounded-md bg-fill px-2 py-1 font-mono text-[11.5px] whitespace-pre-wrap text-fg-2">{step.detail}</pre>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function Question({ item, onAnswer }: { item: ChatItem & { kind: "confirm" }; onAnswer: (question: string, answer: ChatAnswer) => void }) {
  if (item.answer)
    return (
      <p className="flex min-w-0 gap-1 text-[12.5px] text-fg-2">
        <span className="min-w-0 truncate" title={item.title}>
          {item.title}
        </span>{" "}
        <span className={`shrink-0 ${item.answer === "no" ? "text-danger" : ""}`}>· {item.answer === "no" ? "No" : item.answer === "always" ? "Always" : "Yes"}</span>
      </p>
    );
  return (
    <div className="rounded-[10px] border border-hairline px-3 py-2.5">
      <div className="font-medium break-words">{item.title}</div>
      {item.detail && <div className="mt-0.5 text-[12.5px] whitespace-pre-wrap text-fg-2">{item.detail}</div>}
      <div className="mt-2.5 flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" onClick={() => onAnswer(item.id, "no")}>
          No
        </Button>
        {item.always && (
          <Button variant="secondary" size="sm" onClick={() => onAnswer(item.id, "always")}>
            Always
          </Button>
        )}
        <Button variant="primary" size="sm" onClick={() => onAnswer(item.id, "yes")}>
          Yes
        </Button>
      </div>
    </div>
  );
}

function Working({ status, since }: { status: ChatStatus; since?: string }) {
  const now = useNow(true);
  const seconds = since ? Math.max(0, Math.floor((now - Date.parse(since)) / 1000)) : 0;
  return (
    <div className="flex items-center gap-2 pb-2 text-[12.5px] text-fg-2">
      <Spinner className="size-3.5" />
      {status === "waiting" ? "Waiting for your answer" : "Working"} · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </div>
  );
}

function Composer({ placeholder, busy, onSend, onStop }: { placeholder: string; busy: boolean; onSend: (text: string) => Promise<void>; onStop: () => void }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  // Grows with what is written, up to six lines.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 6 * 20 + 8)}px`;
  }, [text]);
  const submit = async () => {
    const message = text.trim();
    if (!message || busy || sending) return;
    setSending(true);
    try {
      await onSend(message);
      setText("");
    } catch {
      // Said above the field; the text stays to try again.
    }
    setSending(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };
  return (
    <div className="field flex items-end gap-1.5 rounded-[10px] py-1.5 pr-1.5 pl-3">
      <textarea
        ref={field}
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label="Message"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        className="min-h-[28px] flex-1 resize-none bg-transparent py-1 text-[13.5px] leading-5 outline-none placeholder:text-fg-3 max-[700px]:text-[16px]"
      />
      {busy ? (
        <button type="button" onClick={onStop} aria-label="Stop" title="Stop" className="grid size-[30px] shrink-0 place-items-center rounded-lg bg-fg text-bg">
          <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden="true">
            <rect width="10" height="10" rx="1.5" fill="currentColor" />
          </svg>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!text.trim() || sending}
          aria-label="Send"
          title="Send"
          className="grid size-[30px] shrink-0 place-items-center rounded-lg bg-accent text-on-accent disabled:bg-fill disabled:text-fg-3"
        >
          {sending ? (
            <Spinner className="size-3.5" />
          ) : (
            <svg viewBox="0 0 16 16" className="size-4" aria-hidden="true">
              <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </button>
      )}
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
