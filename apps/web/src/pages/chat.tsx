// The project page's chat with a coding agent (M6): what it says streams in, its tool calls fold into one line,
// and its questions wait as cards anyone can answer, here or on another device. Everything comes from the chat
// entries and the event stream; `omg chat` sees the same chat.
import { sendsMessage } from "../preferences.ts";
import { EngineCallError, type EngineClient } from "@omg/client";
import type { AgentLimit, ChatAnswer, ChatQuestionAnswers, ChatChangedEvent, ChatCommand, ChatDeltaEvent, ChatItem, ChatItemEvent, ChatLater, ChatLaterEvent, ChatModel, ChatQueued, ChatQueueEvent, ChatStatus, ChatStatusEvent, ChatSummary } from "@omg/protocol";
import { type ClipboardEvent, type ReactNode, type DragEvent, type FormEvent, type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { fileUrl, isLocal, onEvents, projectClient, upload, useNow } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { ChangeCounts, DiffHunks, type FileDiff } from "../diff-view.tsx";
import { language, t } from "../i18n.ts";
import { ArrowLeft, ArrowLeftRight, ArrowRight, ArrowUp, Bolt, ChatSquare, Check, ClipboardList, ChevronRight, Clock, Copy, CornerDownRight, DangerCircle, ExternalLink, FileText, GitBranch, type IconComponent, InfoCircle, Layers3, MessageSquarePlus, Skill as SkillMark, MousePointer2, Pencil, Plus, RotateCcw, Spinner, Stop, Terminal, Trash2, Upload, WandSparkles, X } from "../icons.ts";
import { runningLine, stepLine, stepsSummary, type Tool, words } from "./steps.ts";
import { Markdown } from "../markdown.tsx";
import { CopyCommand } from "./parts.tsx";
import { openSignIn } from "./account.tsx";
import { Alert, Button, DropdownMenu, Empty, IconButton, Input, Kbd } from "../ui/index.ts";
import type { CanvasFocus } from "./canvas.tsx";
import { boardName } from "./canvas-boards.tsx";
import { place } from "./panels.tsx";
import { ChatHistory } from "./chat-history.tsx";
import { MediaPicker, type Picked } from "./media-picker.tsx";
import { size } from "./file-history.tsx";
import { AgentUsageInline } from "./agent-usage.tsx";
import { ModelPicker, pickerModels, type PickerModel } from "./model-picker.tsx";

interface Agent {
  name: string;
  title: string;
  /** Whether its program is on this computer; the engine looks each time it lists chats. */
  installed: boolean;
  /** The one new chats use (the chat.agent setting, else the first installed). */
  default?: boolean;
  install?: { command: string; url: string; signIn: string };
  /** A message sent now goes into the turn running rather than stopping it. */
  steers?: boolean;
  /** It has a plan mode (`chat_send --plan`). */
  plans?: boolean;
  /** What it needs before its own models answer: signing in to its program, or a language model's key (Pi). */
  needs?: "signIn" | "key";
}

export type ChatState = ReturnType<typeof useChat>;

/** `chat_instructions`' data: OhMyGame's instructions for the agent, the person's own, and what else it gets. */
export interface ChatInstructions {
  agent: string;
  instructions?: string;
  own?: string;
  skills: string[];
  mcp: string[];
}

/** An element picked in the game preview, as the preview's bridge describes it; chat_send takes up to six. */
export interface PickedElement {
  tag: string;
  text?: string;
  selector: string;
  box: { x: number; y: number; width: number; height: number };
  page: string;
}
export const MAX_PICKS = 6;
/** `<button> "Start"`: a picked element as the chat names it, the engine's words for it. */
export const pickLabel = (pick: Pick<PickedElement, "tag" | "text">) => `<${pick.tag}>${pick.text?.trim() ? ` "${pick.text.trim()}"` : ""}`;

/** One project's chats: the list, the one shown, what it says, and what can be done with it. */
/** `fresh`: start on a new chat instead of the latest ("Try it" from the plugins page puts its words in its box). */
export function useChat(client: EngineClient, root: string, { fresh = false }: { fresh?: boolean } = {}) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>();
  /** The chat shown; undefined while writing the first message of a new one. */
  const [current, setCurrent] = useState<string>();
  const [newAgent, setNewAgent] = useState<string>();
  /**
   * The model and effort picked for the next message: a new chat's, or a change to the shown chat's. Undefined: as
   * it is; effort "default": the agent's own.
   */
  /** A model chosen in the menu for the next message; `agent`: another agent's, which the chat moves to with it. */
  const [picked, setPicked] = useState<{ chat?: string; agent?: string; model?: string; effort?: string }>();
  const [models, setModels] = useState<Record<string, ChatModel[] | "loading" | "failed">>({});
  const [commands, setCommands] = useState<Record<string, ChatCommand[] | "loading" | "failed">>({});
  /** Each agent's subscription windows, asked when the model menu opens (the engine asks its program once a minute). */
  const [limits, setLimits] = useState<Record<string, AgentLimit[]>>({});
  const [items, setItems] = useState<ChatItem[]>([]);
  const [status, setStatus] = useState<ChatStatus>("off");
  /** Messages waiting for the agent's turn to end. */
  const [queued, setQueued] = useState<ChatQueued[]>([]);
  /** Messages set to go later (`/later`). */
  const [later, setLater] = useState<ChatLater[]>([]);
  const [failed, setFailed] = useState<string>();
  /** Plan mode, as OhMyGame's composer: on until turned off, for an agent that has one. */
  const [planning, setPlanning] = useState(false);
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

  const startFresh = useRef(fresh);
  useEffect(() => {
    loadList().then((data) => setCurrent((chosen) => chosen ?? (startFresh.current ? undefined : data.chats[0]?.id)), fail);
  }, [loadList, fail]);

  // Without an agent, the person is likely installing one in a terminal: look again when they come back.
  const ready = useMemo(() => agents.filter((candidate) => candidate.installed), [agents]);
  const checkAgain = useCallback(() => void loadList().catch(fail), [loadList, fail]);
  // Coming back from installing one, signing in in a terminal or adding a key: asked again.
  const needed = !ready.length || agents.some((candidate) => candidate.needs);
  useEffect(() => {
    if (!agents.length || !needed) return;
    addEventListener("focus", checkAgain);
    return () => removeEventListener("focus", checkAgain);
  }, [agents.length, needed, checkAgain]);

  // The chosen chat: what it holds now, then what changes.
  useEffect(() => {
    setItems([]);
    setStatus("off");
    setQueued([]);
    setLater([]);
    if (!current) return;
    let stopped = false;
    void client
      .run("chat_show", { chat: current })
      .then((result) => {
        if (stopped) return;
        const data = result.data as { chat: ChatSummary; items: ChatItem[]; later?: ChatLater[] };
        // Events seen before (or while) reading may repeat what it says; items replace by id, text by offset.
        setItems((seen) => merge(data.items, seen));
        setStatus(data.chat.status);
        setQueued(data.chat.queued ?? []);
        setLater(data.later ?? []);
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
        const data = event.data as ChatStatusEvent | ChatItemEvent | ChatDeltaEvent | ChatQueueEvent | ChatLaterEvent;
        if (data.project !== root) return;
        if (event.type === "chat.changed") {
          const { summary } = data as ChatChangedEvent;
          // Renamed or brought back: in the list as it is now; archived or deleted: out of it, and no longer shown.
          if (summary && !summary.archivedAt) setChats((list) => (list?.some((chat) => chat.id === summary.id) ? list.map((chat) => (chat.id === summary.id ? { ...chat, title: summary.title, auto: summary.auto } : chat)) : [summary, ...(list ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))));
          else {
            setChats((list) => list?.filter((chat) => chat.id !== data.chat));
            if (data.chat === currentRef.current) setCurrent(undefined);
          }
          return;
        }
        if (event.type === "chat.later") {
          if (data.chat === currentRef.current) setLater((data as ChatLaterEvent).later);
          return;
        }
        if (event.type === "chat.queue") {
          if (data.chat === currentRef.current) setQueued((data as ChatQueueEvent).queued);
          return;
        }
        if (event.type === "chat.status") {
          const { status: next } = data as ChatStatusEvent;
          setChats((list) => list?.map((chat) => (chat.id === data.chat ? { ...chat, status: next } : chat)));
          if (data.chat === currentRef.current) setStatus(next);
          // A turn that ended may have found the agent signed out: what it needs is asked again.
          if (next === "idle") void loadList().catch(() => {});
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
  const mine = picked && picked.chat === current ? picked : undefined;
  // Another agent's model chosen in a chat: the chat moves to it with the next message.
  const moving = chat && mine?.agent && mine.agent !== chat.agent ? mine.agent : undefined;
  const agent = moving ?? chat?.agent ?? newAgent ?? ready.find((candidate) => candidate.default)?.name ?? ready[0]?.name ?? agents[0]?.name;
  const agentTitle = agents.find((candidate) => candidate.name === agent)?.title ?? agent ?? "the agent";
  const model = mine?.model ?? (moving ? undefined : chat?.model);
  // Another model starts at its own effort, as the engine does it.
  const effort = mine?.effort !== undefined ? (mine.effort === "default" ? undefined : mine.effort) : mine?.model && mine.model !== chat?.model ? undefined : chat?.effort;

  // Listing starts the agent's program, so it waits until the menu is opened; the engine keeps the list a while. Every
  // ready agent's models are offered, so choosing one chooses its agent; in a chat, its own agent's come first.
  const listedAgents = useMemo(() => (chat ? [...agents.filter((candidate) => candidate.name === chat.agent), ...ready.filter((candidate) => candidate.name !== chat.agent)] : ready), [chat, agents, ready]);
  const loadModels = useCallback(() => {
    if (!agent) return;
    client.run("chat_limits", { agent }).then(
      (result) => setLimits((known) => ({ ...known, [agent]: (result.data as { agents: { limits: AgentLimit[] }[] }).agents[0]?.limits ?? [] })),
      () => {},
    );
    for (const { name } of listedAgents) {
      if (models[name]) continue;
      setModels((known) => ({ ...known, [name]: "loading" }));
      client.run("chat_models", { agent: name }).then(
        (result) => setModels((known) => ({ ...known, [name]: (result.data as { models: ChatModel[] }).models })),
        () => setModels((known) => ({ ...known, [name]: "failed" })),
      );
    }
  }, [client, agent, models, listedAgents]);
  /** What the picker lists: undefined while none has answered yet. */
  const picker = useMemo(() => {
    const lists = listedAgents.map((each) => ({ each, list: models[each.name] }));
    const loaded = lists.flatMap(({ each, list }) => (Array.isArray(list) ? pickerModels(each, list) : []));
    const pending = lists.some(({ list }) => list === "loading" || list === undefined);
    return { models: loaded.length || !pending ? loaded : undefined, failed: !loaded.length && lists.length > 0 && lists.every(({ list }) => list === "failed") };
  }, [listedAgents, models]);
  const ownModels = agent ? models[agent] : undefined;
  const ownList = Array.isArray(ownModels) ? ownModels : [];
  const shownModel = ownList.find((option) => option.id === model) ?? (model ? undefined : ownList.find((option) => option.default));
  const pickerValue = picker.models?.find((option) => option.agent === agent && option.id === shownModel?.id) ?? (model && agent ? { agent, id: model, title: model, group: agent, groupName: agentTitle } : undefined);

  // Asked when "/" is typed, once for each agent while the page is open: Skills added later need a reload.
  const loadCommands = useCallback(() => {
    if (!agent || commands[agent]) return;
    setCommands((known) => ({ ...known, [agent]: "loading" }));
    client.run("chat_commands", { agent }).then(
      (result) => setCommands((known) => ({ ...known, [agent]: (result.data as { commands: ChatCommand[] }).commands })),
      () => setCommands((known) => ({ ...known, [agent]: "failed" })),
    );
  }, [client, agent, commands]);

  /**
   * `images`: data: URLs; the engine keeps them in the chat's folder. `focus`: the canvas board it is about;
   * `elements`: what was picked in the game. `skill`: save what the chat worked out as a Skill.
   */
  /** The chat shown, or a new one made for the first message. */
  const ensureChat = async (): Promise<string> => {
    if (current) return current;
    const started = (await client.run("chat_start", { ...(agent ? { agent } : {}), ...(model ? { model } : {}) })).data as ChatSummary;
    setChats((list) => [started, ...(list ?? [])]);
    setCurrent(started.id);
    return started.id;
  };
  /** `files`: other files the page uploaded, where the engine keeps them and their own names. */
  /** `extra`: the Skill is the selected pictures' style; a canvas document the message carries whole. */
  const send = async (text: string, images: string[] = [], focus?: CanvasFocus, elements: PickedElement[] = [], skill = false, plan = false, files: { path: string; name: string }[] = [], extra: { style?: boolean; document?: string } = {}) => {
    setFailed(undefined);
    try {
      const id = await ensureChat();
      // A model changed in the menu goes with the message, with its agent when that is another; the chat keeps them.
      const change = model && (moving || model !== chats?.find((candidate) => candidate.id === id)?.model) ? model : undefined;
      const level = mine?.effort;
      // Its reply comes through the event stream; the job runs until the turn ends.
      await client.call("chat_send", { text, chat: id, ...(images.length ? { images } : {}), ...(files.length ? { files: files.map((file) => file.path), names: files.map((file) => file.name) } : {}), ...(moving ? { agent: moving } : {}), ...(change ? { model: change } : {}), ...(level ? { effort: level } : {}), ...(focus ? { board: focus.board, nodes: focus.nodes } : {}), ...(elements.length ? { elements } : {}), ...(skill ? { skill: true } : {}), ...(skill && extra.style ? { style: true } : {}), ...(extra.document ? { document: extra.document } : {}), ...(plan ? { plan: true } : {}) }, { wait: 0 });
      if (change || level || moving) setChats((list) => list?.map((candidate) => (candidate.id === id ? { ...candidate, ...(moving ? { agent: moving } : {}), ...(change ? { model: change } : {}), ...(effort ? { effort } : { effort: undefined }) } : candidate)));
      setPicked(undefined);
    } catch (cause) {
      fail(cause);
      throw cause;
    }
  };
  const plans = Boolean(agents.find((candidate) => candidate.name === agent)?.plans);
  return {
    agents,
    /** Plan mode is on, for an agent that has one; `plans`: the chat's agent has one. */
    planning: planning && plans,
    plans,
    setPlanning,
    /** Auto (`chat_auto`): the open chat answers its agent's questions and spending yes; publishing still asks. */
    auto: Boolean(chat?.auto),
    setAuto: (on: boolean) => {
      if (!current) return;
      void client
        .run("chat_auto", { chat: current, state: on ? "on" : "off" })
        .then((result) => {
          const updated = (result.data as { chat: ChatSummary }).chat;
          setChats((list) => list?.map((each) => (each.id === updated.id ? { ...each, auto: updated.auto } : each)));
        })
        .catch(fail);
    },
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
    models: ownModels,
    /** The models the picker lists, its choice, and whether none could be listed. */
    picker: { ...picker, value: pickerValue },
    loadModels,
    /** The agent's subscription windows, once the model menu asked for them. */
    limits: agent ? (limits[agent] ?? []) : [],
    /** The `/` commands the agent runs here, once asked for. */
    commands: agent ? commands[agent] : undefined,
    loadCommands,
    chooseModel: (id: string) => setPicked({ chat: current, model: id }),
    /** A model from the picker, of this agent or (in a new chat) another, at the level it was last used at. */
    pick: (option: PickerModel, level?: string) => {
      if (!chat) setNewAgent(option.agent);
      const other = chat && option.agent !== chat.agent ? { agent: option.agent } : {};
      setPicked({ chat: current, ...other, model: option.id, ...(level ? { effort: level === option.defaultEffort ? "default" : level } : {}) });
    },
    /** How hard the model thinks: one of its `efforts`, or "default" for the agent's own. */
    effort,
    chooseEffort: (level: string) => setPicked({ chat: current, ...(mine?.agent ? { agent: mine.agent } : {}), ...(mine?.model ? { model: mine.model } : {}), effort: level }),
    items,
    status,
    failed,
    send,
    stop: () => void client.run("chat_stop", { chat: current }).catch(fail),
    queued,
    later,
    /** Sets a message to go later (`omg chat later`): `when` is 30m, 2h, 1d, 02:30 or limit. Rejects when it can't. */
    schedule: async (when: string, text?: string) => {
      setFailed(undefined);
      const id = await ensureChat();
      await client.run("chat_later", { when, chat: id, ...(text ? { text } : {}) });
    },
    unschedule: (id: string) => client.run("chat_unschedule", { id, chat: current }).then(() => undefined, fail),
    unqueue: (id: string) => client.run("chat_unqueue", { id, chat: current }).then(() => undefined, fail),
    /** Stops the turn; the message goes next. */
    sendNow: (id: string) => void client.run("chat_send_now", { id, chat: current }).catch(fail),
    answer: (question: string, reply: ChatAnswer) => void client.run("chat_answer", { question, answer: reply, chat: current }).catch(fail),
    /** Answers the agent's questions with choices, or skips them (undefined); false when the engine refused. */
    answerQuestions: (item: string, answers: ChatQuestionAnswers | undefined) =>
      client.run("chat_answer", { question: item, chat: current, ...(answers ? { answers } : { skip: true }) }).then(
        () => true,
        (cause: unknown) => {
          fail(cause);
          return false;
        },
      ),
    /** Undoes or redoes a turn's file changes; the item changes through the event stream. */
    undo: (item: string, direction: "undo" | "redo", conflicts?: "keep" | "overwrite") =>
      client.run(`chat_${direction}`, { item, chat: current, ...(conflicts ? { conflicts } : {}) }).then((result) => result.data as { changed: string[]; kept: string[] }),
    /** What a turn did to one file, line by line (`omg chat diff`). */
    diff: (item: string, file: string) => client.run("chat_diff", { item, file, chat: current }).then((result) => (result.data as { files: FileDiff[] }).files[0]!),
    /**
     * Goes back to the person's message `item` and sends it again, as `text` when given (`omg chat edit`). Rejects
     * with what stopped it (a file edited since: `conflicts` chooses); the turn then comes through the event stream.
     */
    edit: async (item: string, text?: string, conflicts?: "keep" | "overwrite") => {
      setFailed(undefined);
      // Held a moment, so what stops it before the turn starts comes back here.
      const response = await client.call("chat_edit", { item, chat: current, ...(text !== undefined ? { text } : {}), ...(conflicts ? { conflicts } : {}) }, { wait: 2000 });
      if ("error" in response) throw new EngineCallError(response.error);
    },
    rename: (id: string, title: string) => client.run("chat_rename", { title, chat: id }).then(() => undefined),
    archive: (id: string) => client.run("chat_archive", { chat: id }).then(() => undefined),
    /** The archived chats (`omg chat list --archived`), to bring back or delete. */
    archived: () => client.run("chats", { archived: true }).then((result) => (result.data as { chats: ChatSummary[] }).chats),
    restore: (id: string) => client.run("chat_archive", { chat: id, restore: true }).then(() => undefined),
    /** For good: asked first in the menu. */
    remove: (id: string) => client.run("chat_delete", { chat: id }, { yes: true }).then(() => undefined),
    /** What OhMyGame tells the chat's agent (`omg chat instructions`). */
    instructions: (id: string) => client.run("chat_instructions", { chat: id }).then((result) => result.data as ChatInstructions),
    /** A new chat with the conversation through the turn `item` is in; it is shown. */
    branch: (item: string) =>
      void client
        .run("chat_branch", { item, chat: current })
        .then((result) => {
          const branched = (result.data as { chat: ChatSummary }).chat;
          setChats((list) => [branched, ...(list ?? []).filter((each) => each.id !== branched.id)]);
          setCurrent(branched.id);
        })
        .catch(fail),
    fail,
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
      {/* As OhMyGame's: history is always there, empty while there is none. */}
      {state.chats && <ChatHistory state={state} />}
      <IconButton size="sm" label={t("chat.newConversation")} onClick={state.startNew} disabled={!state.current}>
        <MessageSquarePlus size="md" />
      </IconButton>
    </div>
  );
}

/** The chat panel, as OhMyGame's agent pane: the timeline, then a question waiting for an answer, then the composer. */
/**
 * `input` holds the question and the composer (ChatInput), rendered elsewhere so they keep what is typed as they
 * move between this panel and the floating bar; `floating` says they are in the bar now.
 */
export function ChatPane({ state, input, floating, start, onOpenFile }: { state: ChatState; input: HTMLElement; floating: boolean; start?: string; onOpenFile?: (file: string) => void }) {
  const { chats, agents, items, failed } = state;
  const body = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && body.current) body.current.scrollTop = body.current.scrollHeight;
  });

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
              <Empty fill title={t("chat.startTitle")} description={start ?? t("chat.start.other")} />
            </div>
          ) : (
            <Thread state={state} onOpenFile={onOpenFile} />
          )}
          {failed && <Event icon={DangerCircle} error wrap text={failed} />}
        </div>
        <div
          className="dock-mount"
          ref={(slot) => {
            if (slot && !floating) place(slot, input);
          }}
        />
      </div>
    </section>
  );
}

/** The question waiting for an answer and the composer, which the chat panel and the floating bar take turns to hold. */
export function ChatInput({ state, placeholder, focus, picks, asks }: { state: ChatState; placeholder?: string; focus?: CanvasFocus; picks?: Picks; asks?: Asks }) {
  const { items, status, agentTitle } = state;
  const busy = status === "working" || status === "waiting";
  const waiting = items.find((item): item is ChatItem & { kind: "confirm" } => item.kind === "confirm" && !item.answer);
  const asking = items.find((item): item is ChatItem & { kind: "questions" } => item.kind === "questions" && !item.answers && !item.skipped);
  // OhMyGame's models run without the agent's own sign-in.
  const agent = state.agents.find((candidate) => candidate.name === state.agent);
  const needs = agent?.needs === "key" || (agent?.needs === "signIn" && !state.model?.startsWith("ohmygame/")) ? agent.needs : undefined;
  return (
    <>
      {waiting ? <Question item={waiting} agentTitle={agentTitle} onAnswer={state.answer} /> : asking ? <Questions key={asking.id} item={asking} onAnswer={state.answerQuestions} /> : null}
      {agent && needs ? <AgentSetup agent={agent} needs={needs} /> : null}
      <Composer state={state} busy={busy} blocked={Boolean(needs)} placeholder={items.length ? undefined : placeholder} focus={focus} picks={picks} asks={asks} />
    </>
  );
}

/** The chat's turns; what a chat went back from is left out, shown folded where it went back (`rewound`). */
function chatTurns(items: ChatItem[]) {
  const folded = foldedItems(items);
  return turnsOf(group(items.filter((item) => !folded.has(item.id) && !waitsForAnswer(item))));
}

/** A question still waiting: it shows above the composer, not in the chat. */
export const waitsForAnswer = (item: ChatItem) => (item.kind === "confirm" && !item.answer) || (item.kind === "questions" && !item.answers && !item.skipped);

/** The ids of the items a later `rewound` item folds, as the engine's `foldedItems`. */
function foldedItems(items: ChatItem[]): Set<string> {
  const folded = new Set<string>();
  for (const rewound of items) {
    if (rewound.kind !== "rewound") continue;
    for (const each of items) if (Number(each.id) >= Number(rewound.from) && Number(each.id) < Number(rewound.id)) folded.add(each.id);
  }
  return folded;
}

/** How many turns the chat has. */
export const turnCount = (state: ChatState) => chatTurns(state.items).length;

/** The chat's turns from `since` on, as the chat panel and the floating bar show them. */
/** Turns a thread draws at first, and how many more each "Show earlier" adds: a long chat opens as fast as a short one. */
const TURNS_SHOWN = 60;

export function Thread({ state, since = 0, onOpenFile }: { state: ChatState; since?: number; onOpenFile?: (file: string) => void }) {
  const { items, status } = state;
  const busy = status === "working" || status === "waiting";
  const turns = useMemo(() => chatTurns(items), [items]);
  // How many of the latest turns show, for this chat; another chat starts again from the latest.
  const [shown, setShown] = useState({ chat: state.current, turns: TURNS_SHOWN });
  const showing = shown.chat === state.current ? shown.turns : TURNS_SHOWN;
  const from = Math.max(since, turns.length - showing);
  const waiting = items.some(waitsForAnswer);
  // The chat's latest plan, while nothing the person said came after it.
  const latest = items.findLast((item) => item.kind === "plan" || item.kind === "user");
  const lastPlan = latest?.kind === "plan" ? latest.id : undefined;
  /** The message being changed, and what it says so far. */
  const [editing, setEditing] = useState<{ id: string; draft: string }>();
  /** Going back stopped at files edited since: the person chooses to keep or overwrite them. */
  const [conflict, setConflict] = useState<{ id: string; text?: string; message: string }>();
  const [copied, setCopied] = useState<string>();
  const goBack = (id: string, text?: string, conflicts?: "keep" | "overwrite") => {
    setConflict(undefined);
    state.edit(id, text, conflicts).then(
      () => setEditing(undefined),
      (cause: unknown) => {
        if (cause instanceof EngineCallError && cause.body.code === "conflict" && cause.body.message.includes("changed after the turn")) setConflict({ id, ...(text !== undefined ? { text } : {}), message: t("chat.editConflict") });
        else state.fail(cause);
      },
    );
  };
  // Files later turns changed, which going back puts back.
  const changedAfter = (id: string) => items.some((item) => item.kind === "changes" && !item.undone && Number(item.id) > Number(id) && !foldedItems(items).has(item.id));
  const userMessage = (item: ChatItem & { kind: "user" }) => (
    <div key={item.id} className="user-input">
      {item.images?.length ? (
        <div className="user-message-images">
          {item.images.map((file, number) => (
            <img key={file} src={fileUrl(state.root, file)} alt={t("chat.picture", { number: number + 1 })} />
          ))}
        </div>
      ) : null}
      {item.files?.length ? (
        <div className="user-message-attachments" aria-label={t("chat.files")}>
          {item.files.map((file) => (
            <div key={file} className="user-message-attachment" title={file}>
              <FileText size="sm" />
              <span>{file.slice(file.lastIndexOf("/") + 1)}</span>
            </div>
          ))}
        </div>
      ) : null}
      {editing?.id === item.id ? (
        <div className="user-message-editor">
          <textarea
            autoFocus
            value={editing.draft}
            aria-label={t("chat.editMessage")}
            onChange={(event) => setEditing({ id: item.id, draft: event.target.value })}
            onFocus={(event) => event.currentTarget.setSelectionRange(event.currentTarget.value.length, event.currentTarget.value.length)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setEditing(undefined);
              if (!sendsMessage(event)) return;
              event.preventDefault();
              if (editing.draft.trim() && !busy) goBack(item.id, editing.draft.trim());
            }}
          />
          {changedAfter(item.id) && <p className="user-message-editor-note">{t("chat.editUndoes")}</p>}
          <div className="user-message-editor-actions">
            <button type="button" onClick={() => setEditing(undefined)}>
              {t("common.cancel")}
            </button>
            <button className="primary" type="button" disabled={busy || !editing.draft.trim()} onClick={() => goBack(item.id, editing.draft.trim())}>
              {t("chat.send")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="user-message">{item.text}</div>
          <div className="user-message-actions">
            <button
              type="button"
              aria-label={t("chat.copyMessage")}
              title={t("common.copy")}
              onClick={() =>
                void copyText(item.text).then((done) => {
                  if (!done) return;
                  setCopied(item.id);
                  setTimeout(() => setCopied(undefined), 1500);
                })
              }
            >
              {copied === item.id ? <Check size="sm" /> : <Copy size="sm" />}
            </button>
            <button type="button" aria-label={t("chat.editMessage")} title={t("chat.edit")} disabled={busy} onClick={() => setEditing({ id: item.id, draft: item.text })}>
              <Pencil size="sm" />
            </button>
            <button type="button" aria-label={t("chat.retryHere")} title={t("chat.retryHere")} disabled={busy} onClick={() => goBack(item.id)}>
              <RotateCcw size="sm" />
            </button>
          </div>
        </>
      )}
      {conflict?.id === item.id && (
        <div className="chat-edit-conflict" role="alert">
          <span>{conflict.message}</span>
          <Button size="sm" variant="secondary" onClick={() => goBack(item.id, conflict.text, "keep")}>
            {t("chat.keepMine")}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => goBack(item.id, conflict.text, "overwrite")}>
            {t("chat.overwrite")}
          </Button>
        </div>
      )}
      {item.canvas || item.elements?.length || item.skill || item.document ? (
        <div className="user-message-contexts" aria-label={t("chat.context")}>
          {item.skill ? (
            <div className="user-message-context">
              <SkillMark size={12} />
              <span>{t(item.style ? "chat.saveStyleSkill" : "chat.saveSkill")}</span>
            </div>
          ) : null}
          {item.document ? (
            <div className="user-message-context" title={item.document}>
              <FileText size={12} />
              <span>{item.document}</span>
            </div>
          ) : null}
          {item.canvas ? (
            <div className="user-message-context" title={boardName(item.canvas.name)}>
              <Layers3 size={12} />
              <span>{focusLabel(boardName(item.canvas.name), item.canvas.selected)}</span>
            </div>
          ) : null}
          {item.elements?.map((label, index) => (
            <div key={index} className="user-message-context" title={label}>
              <MousePointer2 size={12} />
              <span>{label}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
  const entry = (item: Entry) =>
    Array.isArray(item) ? (
      <Steps key={item[0]!.id} steps={item} />
    ) : item.kind === "agent" ? (
      <div key={item.id} className="assistant-message">
        <Markdown text={item.text} root={state.root} onFile={onOpenFile} />
      </div>
    ) : item.kind === "confirm" ? (
      <Event key={item.id} icon={Terminal} muted={item.answer === "no"} text={t(item.answer === "no" ? "chat.denied" : item.answer === "always" ? "chat.allowedAlways" : "chat.allowed", { subject: item.step?.target ?? item.title })} />
    ) : item.kind === "questions" ? (
      <QuestionsOutcome key={item.id} item={item} />
    ) : item.kind === "plan" ? (
      <section key={item.id} className="proposed-plan" aria-label={t("proposedPlan.label")}>
        <span className="chat-card-kind">{t("proposedPlan.label")}</span>
        <Markdown text={item.text} root={state.root} onFile={onOpenFile} />
        {/* The latest plan, once its turn ended: carried out by a message out of plan mode. */}
        {!busy && item.id === lastPlan ? (
          <footer className="proposed-plan-actions">
            <Button
              size="sm"
              onClick={() => {
                state.setPlanning(false);
                void state.send(CARRY_OUT_PLAN).catch(() => {});
              }}
            >
              {t("proposedPlan.carryOut")}
            </Button>
          </footer>
        ) : null}
      </section>
    ) : item.kind === "note" ? (
      <Event key={item.id} icon={InfoCircle} wrap text={item.text} />
    ) : item.kind === "switched" ? (
      <Event key={item.id} icon={ArrowLeftRight} text={t("chat.switched", { agent: state.agents.find((each) => each.name === item.agent)?.title ?? item.agent })} />
    ) : item.kind === "changes" ? (
      <TurnChanges key={item.id} item={item} busy={busy} onUndo={state.undo} onDiff={state.diff} />
    ) : item.kind === "skill" ? (
      <SkillSaved key={item.id} item={item} root={state.root} />
    ) : null;

  return (
    <>
      {from > since && (
        <div className="chat-show-earlier">
          <Button size="sm" variant="ghost" onClick={() => setShown({ chat: state.current, turns: showing + TURNS_SHOWN })}>
            {t("chat.showEarlier", { count: from - since })}
          </Button>
        </div>
      )}
      {turns.slice(from).map((turn, index) => {
              const last = from + index === turns.length - 1;
              if (turn.rewound) return <Earlier key={turn.rewound.id} rewound={turn.rewound} items={items} root={state.root} />;
              const key = turn.user?.id ?? `turn-${from + index}`;
              const since = turn.user?.at ?? firstAt(turn.entries[0]);
              // The turn running: what it does so far, under how long it has worked.
              if (last && busy)
                return (
                  <article key={key} className="agent-turn">
                    {turn.user && userMessage(turn.user)}
                    <section className="work-activity work-activity-active">
                      {!waiting && <Working since={since} />}
                      {turn.entries.length > 0 && <div className="active-work-items">{turn.entries.map(entry)}</div>}
                    </section>
                  </article>
                );
              // A finished turn: its work folded under how long it took, the answer it ended with, its changes.
              const { work, final, footer } = splitTurn(turn.entries);
              return (
                <article key={key} className="agent-turn">
                  {turn.user && userMessage(turn.user)}
                  {/* No answer at the end (stopped, failed): the work is what there is, open, as OhMyGame's. */}
                  {work.length > 0 && !final.length ? (
                    <section className="work-activity work-activity-stopped">
                      <div className="work-summary work-summary-stopped">
                        <span>{t("chat.workedFor", { duration: duration(since, lastAt(turn.entries)) })}</span>
                      </div>
                      <div className="work-items">{work.map(entry)}</div>
                    </section>
                  ) : work.length > 0 && (
                    <details className="work-activity">
                      <summary className="work-summary">
                        <span>{t("chat.workedFor", { duration: duration(since, lastAt(turn.entries)) })}</span>
                        <ChevronRight className="work-chevron" size="sm" />
                      </summary>
                      <div className="work-items">{work.map(entry)}</div>
                    </details>
                  )}
                  {final.length > 0 ? (
                    <FinalResponse items={final as (ChatItem & { kind: "agent" | "plan" })[]} usage={turnUsage(footer)} other={entry} root={state.root} onFile={onOpenFile} onBranch={busy ? undefined : () => state.branch(final.at(-1) && !Array.isArray(final.at(-1)) ? (final.at(-1) as ChatItem).id : turn.user!.id)}>
                      {footer.map(entry)}
                    </FinalResponse>
                  ) : (
                    footer.map(entry)
                  )}
                </article>
              );
            })}
    </>
  );
}

/** What a chat went back from (`chat_edit`), folded where it went back: the messages and replies it had. */
function Earlier({ rewound, items, root }: { rewound: ChatItem & { kind: "rewound" }; items: ChatItem[]; root: string }) {
  const said = items.filter((item): item is ChatItem & { kind: "user" | "agent" } => Number(item.id) >= Number(rewound.from) && Number(item.id) < Number(rewound.id) && (item.kind === "user" || item.kind === "agent") && Boolean(item.text.trim()));
  return (
    <details className="work-activity chat-earlier">
      <summary className="work-summary">
        <span>{t("chat.earlier")}</span>
        <ChevronRight className="work-chevron" size="sm" />
      </summary>
      <div className="work-items chat-earlier-items">
        {said.map((item) =>
          item.kind === "user" ? (
            <div key={item.id} className="user-input">
              <div className="user-message">{item.text}</div>
            </div>
          ) : (
            <div key={item.id} className="assistant-message">
              <Markdown text={item.text} root={root} />
            </div>
          ),
        )}
      </div>
    </details>
  );
}

/** What a turn's agent read and wrote, for its time's tip: kept off the transcript, as OhMyGame shows none. */
function turnUsage(entries: Entry[]): string | undefined {
  const usage = entries.find((entry): entry is ChatItem & { kind: "usage" } => !Array.isArray(entry) && entry.kind === "usage")?.usage;
  return usage && t("chat.usageTurn", { input: tokenCount(usage.input + usage.cacheRead + usage.cacheWrite), output: tokenCount(usage.output) });
}

/** The answer a turn ended with, its changes, and OhMyGame's footer: copy it, branch from it, and when it came. */
/** `other` draws what isn't a reply: the plan a turn proposed. */
function FinalResponse({ items, usage, other, root, onFile, onBranch, children }: { items: (ChatItem & { kind: "agent" | "plan" })[]; usage?: string; other: (item: ChatItem) => ReactNode; root: string; onFile?: (file: string) => void; onBranch?: () => void; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const text = items.map((item) => item.text).join("\n\n");
  const at = items.at(-1)!.at;
  return (
    <div className="assistant-response">
      {items.map((item) =>
        item.kind === "agent" ? (
          <div key={item.id} className="assistant-message">
            <Markdown text={item.text} root={root} onFile={onFile} />
          </div>
        ) : (
          other(item)
        ),
      )}
      {children}
      <div className="assistant-response-footer">
        <button
          type="button"
          aria-label={t("chat.copyResponse")}
          title={t("common.copy")}
          onClick={() =>
            void copyText(text).then((copied) => {
              if (!copied) return;
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? <Check size="sm" /> : <Copy size="sm" />}
        </button>
        <button type="button" aria-label={t("chat.branch")} title={t("chat.branch")} disabled={!onBranch} onClick={onBranch}>
          <GitBranch size="sm" />
        </button>
        <time dateTime={at} title={usage}>{new Intl.DateTimeFormat(language(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(Date.parse(at))}</time>
      </div>
    </div>
  );
}

type Entry = ChatItem | Tool[];

type ChatTurn = { user?: ChatItem & { kind: "user" }; entries: Entry[]; rewound?: ChatItem & { kind: "rewound" } };

/** The chat by turns: each message the person sent, with what came after it; where the chat went back, a turn of its own. */
function turnsOf(entries: Entry[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const item of entries) {
    if (!Array.isArray(item) && item.kind === "user") turns.push({ user: item, entries: [] });
    else if (!Array.isArray(item) && item.kind === "rewound") turns.push({ rewound: item, entries: [] });
    else if (turns.length) turns.at(-1)!.entries.push(item);
    else turns.push({ entries: [item] });
  }
  return turns;
}

/** As OhMyGame's turn: the work (steps, words on the way, questions), the answer it ended with (and its plan), then its changes and usage. */
function splitTurn(entries: Entry[]): { work: Entry[]; final: Entry[]; footer: Entry[] } {
  let end = entries.length;
  while (end > 0 && !Array.isArray(entries[end - 1]) && ["changes", "usage"].includes((entries[end - 1] as ChatItem).kind)) end--;
  let start = end;
  // A plan proposed in plan mode shows with the answer, not folded into the work.
  while (start > 0 && !Array.isArray(entries[start - 1]) && ["agent", "plan"].includes((entries[start - 1] as ChatItem).kind)) start--;
  return { work: entries.slice(0, start), final: entries.slice(start, end), footer: entries.slice(end) };
}

const firstAt = (item: Entry | undefined) => (Array.isArray(item) ? item[0]?.at : item?.at);
const lastAt = (entries: Entry[]) => {
  const item = entries.at(-1);
  return Array.isArray(item) ? item.at(-1)?.at : item?.at;
};

/** "12 秒", "1 分 3 秒": from `since` to `until`, or to now. */
function duration(since: string | undefined, until?: string | number): string {
  const end = typeof until === "number" ? until : until ? Date.parse(until) : Date.now();
  const seconds = since ? Math.max(0, Math.round((end - Date.parse(since)) / 1000)) : 0;
  return seconds < 60 ? t("chat.seconds", { seconds }) : t("chat.minutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

/** 950, 12.3k, 1.2M. */
function tokenCount(count: number): string {
  return count < 1000 ? String(count) : count < 1_000_000 ? `${Number((count / 1000).toFixed(1))}k` : `${Number((count / 1_000_000).toFixed(1))}M`;
}

/** One line in the conversation: an answered question, a note from the engine, an error; `wrap`: said whole, over lines. */
function Event({ icon: Icon, text, muted = false, error = false, wrap = false }: { icon: IconComponent; text: string; muted?: boolean; error?: boolean; wrap?: boolean }) {
  return (
    <div className={`timeline-event${muted ? " timeline-event-muted" : ""}${error ? " timeline-event-error" : ""}${wrap ? " timeline-event-wrap" : ""}`} title={wrap ? undefined : text}>
      <Icon size="sm" aria-hidden="true" />
      <span className="approval-outcome">{text}</span>
    </div>
  );
}

/** "Saved the Skill level-tips": the Skill a turn asked to save one wrote; View opens it, and it can go to every project. */
function SkillSaved({ item, root }: { item: ChatItem & { kind: "skill" }; root: string }) {
  const [moved, setMoved] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const view = () => navigate(`/skills?${new URLSearchParams({ name: item.name, ...(moved ? { scope: "global" } : { scope: "project", root }) })}`);
  const share = async () => {
    setWorking(true);
    setError(undefined);
    try {
      await projectClient(root).run("skill_move", { name: item.name, to: "global" }, { yes: true });
      setMoved(true);
    } catch (cause) {
      setError(callFailure(cause).message);
    }
    setWorking(false);
  };
  return (
    <div className="timeline-event chat-skill-saved">
      <SkillMark size="sm" aria-hidden="true" />
      <span className="approval-outcome">{t(moved ? "chat.skillShared" : item.updated ? "chat.skillUpdated" : "chat.skillSaved", { name: item.name })}</span>
      <span className="chat-skill-actions">
        <Button size="sm" variant="ghost" onClick={view}>
          {t("chat.skillView")}
        </Button>
        {!moved && isLocal() ? (
          <Button size="sm" variant="ghost" disabled={working} onClick={() => void share()}>
            {t("chat.skillShare")}
          </Button>
        ) : null}
      </span>
      {error ? <span className="chat-skill-actions timeline-event-error">{error}</span> : null}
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
        {item.added !== undefined && (item.added || item.removed) ? <ChangeCounts added={item.added} removed={item.removed ?? 0} /> : null}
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
        <DiffHunks hunks={diff.hunks} />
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
          <ChangeCounts added={diff.added} removed={diff.removed} />
        ) : (
          <span className="turn-change-kind">{t(`chat.changes.kind.${change}`)}</span>
        )}
        <ChevronRight className={`turn-change-chevron${open ? " is-open" : ""}`} size="xs" aria-hidden="true" />
      </button>
      {open ? body() : null}
    </li>
  );
}

/** Tool calls in a row, folded into one line as OhMyGame does: the one running, or what they did together. */
function Steps({ steps }: { steps: Tool[] }) {
  const running = steps.findLast((step) => step.status === "running");
  const shown = running ? runningLine(running) : undefined;
  const label = shown?.label ?? stepsSummary(steps);
  const Icon = shown?.icon ?? stepLine(steps.at(-1)!).icon;
  return (
    <details className="tool-activity-group">
      <summary className="tool-group-summary">
        <Icon size={13} aria-hidden="true" />
        <span className={`tool-label${running ? " activity-shimmer" : ""}`} title={label}>
          {label}
        </span>
        <ChevronRight className="tool-group-chevron" size="sm" aria-hidden="true" />
      </summary>
      <div className="tool-group-items">
        {steps.map((step) => {
          const { icon: StepIcon, label: line } = stepLine(step);
          const row = (
            <div className={`tool-activity tool-row timeline-activity tool-${step.status === "done" ? "completed" : step.status === "running" ? "inProgress" : "failed"}${step.detail ? " tool-row-expandable" : ""}`}>
              <StepIcon size={13} aria-hidden="true" />
              <span className="tool-label" title={line}>
                {line}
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
              <div className="tool-details tool-shell-details">
                {step.step?.action === "command" && step.step.target ? (
                  <pre className="tool-shell-command">
                    <span className="tool-shell-prompt">$</span> {step.step.target}
                  </pre>
                ) : null}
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

/**
 * Above the composer while the chat's agent can't answer yet: Pi without a language model (sign in or add a key), or
 * Claude Code or Codex signed out (their own command, run in a terminal). What was typed stays until it can go.
 */
function AgentSetup({ agent, needs }: { agent: Agent; needs: "signIn" | "key" }) {
  if (needs === "key")
    return (
      <div className="chat-agent-setup">
        <Alert
          title={t("projects.keyMissing")}
          action={
            <>
              <Button size="sm" variant="primary" onClick={openSignIn}>
                {t("sidebar.signIn")}
              </Button>
              <Button size="sm" onClick={() => navigate("/settings/providers")}>
                {t("projects.keyMissingAdd")}
              </Button>
            </>
          }
        >
          {t("projects.keyMissingHint")}
        </Alert>
      </div>
    );
  return (
    <div className="chat-agent-setup">
      <Alert title={t("chat.signedOut", { agent: agent.title })}>
        {agent.install ? <CopyCommand command={agent.install.signIn} /> : null}
        {t("chat.signedOutHint")}
      </Alert>
    </div>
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
  const asking = approvalOf(item, agentTitle);
  return (
    <section className="questionnaire-card approval-card" aria-label={t("chat.approval")}>
      <header>
        <Terminal size="sm" aria-hidden="true" />
        <strong>{asking.title}</strong>
      </header>
      {asking.path ? (
        <p className="approval-card-path">
          <code>{asking.path}</code>
        </p>
      ) : asking.code ? (
        <pre className="approval-card-detail">
          <code>{asking.code}</code>
        </pre>
      ) : null}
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

/** Where a questions card is, per item: kept while the card closes and opens again (the floating bar, a reload of the chat). */
const drafts = new Map<string, { index: number; picked: ChatQuestionAnswers; own: Record<string, string>; writing: Record<string, boolean> }>();

/**
 * The agent's questions with choices, as OhMyGame's questionnaire card: one at a time with previous and next, options
 * to pick (several where it takes them), "Answer manually" where it takes the person's own words, Skip and Submit.
 */
function Questions({ item, onAnswer }: { item: ChatItem & { kind: "questions" }; onAnswer: (item: string, answers: ChatQuestionAnswers | undefined) => Promise<boolean> }) {
  const [draft, setDraft] = useState(() => drafts.get(item.id) ?? { index: 0, picked: {}, own: {}, writing: {} });
  const [sending, setSending] = useState(false);
  const update = (next: typeof draft) => {
    drafts.set(item.id, next);
    setDraft(next);
  };
  const question = item.questions[draft.index];
  if (!question) return null;
  const writing = (id: string) => draft.writing[id] || !item.questions.find((each) => each.id === id)!.options.length;
  const answerOf = (id: string): string[] => {
    const multiple = item.questions.find((each) => each.id === id)!.multiple;
    const own = draft.own[id]?.trim();
    if (!writing(id)) return draft.picked[id] ?? [];
    return [...(multiple ? (draft.picked[id] ?? []) : []), ...(own ? [own] : [])];
  };
  const answered = (id: string) => answerOf(id).length > 0 && (!draft.writing[id] || Boolean(draft.own[id]?.trim()));
  const last = draft.index === item.questions.length - 1;
  const send = async (skip: boolean) => {
    if (sending || (!skip && item.questions.some((each) => !answered(each.id)))) return;
    setSending(true);
    const ok = await onAnswer(item.id, skip ? undefined : Object.fromEntries(item.questions.map((each) => [each.id, answerOf(each.id)])));
    if (ok) drafts.delete(item.id);
    else setSending(false);
  };
  const picked = draft.picked[question.id] ?? [];
  const own = writing(question.id);
  return (
    <section className="questionnaire-card" aria-label={t("questionnaire.label")}>
      <header>
        <div className="questionnaire-title">
          <strong>{question.question}</strong>
        </div>
        {item.questions.length > 1 ? (
          <div className="questionnaire-navigation">
            <button type="button" disabled={sending || draft.index === 0} aria-label={t("questionnaire.previous")} onClick={() => update({ ...draft, index: draft.index - 1 })}>
              <ArrowLeft size="sm" />
            </button>
            <span>{t("questionnaire.position", { current: draft.index + 1, total: item.questions.length })}</span>
            <button type="button" disabled={sending || last} aria-label={t("questionnaire.next")} onClick={() => update({ ...draft, index: draft.index + 1 })}>
              <ArrowRight size="sm" />
            </button>
          </div>
        ) : null}
      </header>
      {question.multiple ? <span className="questionnaire-hint">{t("questionnaire.multiple")}</span> : null}
      <div className="questionnaire-options" data-multiple={question.multiple || undefined}>
        {question.options.map((option) => {
          const checked = (!own || Boolean(question.multiple)) && picked.includes(option.label);
          return (
            <button
              type="button"
              key={option.label}
              aria-pressed={checked}
              disabled={sending}
              className={checked ? "questionnaire-option-selected" : undefined}
              onClick={() =>
                update({
                  ...draft,
                  writing: { ...draft.writing, [question.id]: question.multiple ? Boolean(draft.writing[question.id]) : false },
                  picked: { ...draft.picked, [question.id]: question.multiple ? (picked.includes(option.label) ? picked.filter((label) => label !== option.label) : [...picked, option.label]) : [option.label] },
                })
              }
            >
              <span className="questionnaire-option-mark" aria-hidden="true">
                {checked ? <Check size="xs" /> : null}
              </span>
              <span className="questionnaire-option-copy">
                <strong>{option.label}</strong>
                {option.description ? <span>{option.description}</span> : null}
              </span>
            </button>
          );
        })}
        {question.other && question.options.length > 0 ? (
          <button
            type="button"
            aria-pressed={own}
            aria-expanded={own}
            disabled={sending}
            className={own ? "questionnaire-option-selected" : undefined}
            onClick={() => update({ ...draft, writing: { ...draft.writing, [question.id]: question.multiple ? !own : true } })}
          >
            <span className="questionnaire-option-mark" aria-hidden="true">
              {own ? <Check size="xs" /> : null}
            </span>
            <span className="questionnaire-option-copy">
              <strong>{t("questionnaire.answerManually")}</strong>
            </span>
          </button>
        ) : null}
        {question.other && own ? (
          <Input
            key={question.id}
            className="questionnaire-text"
            size="sm"
            aria-label={question.options.length ? t("questionnaire.answerManually") : question.question}
            autoFocus={question.options.length > 0}
            placeholder={t("questionnaire.typeAnswer")}
            disabled={sending}
            maxLength={2000}
            value={draft.own[question.id] ?? ""}
            onChange={(event) => update({ ...draft, own: { ...draft.own, [question.id]: event.target.value } })}
          />
        ) : null}
      </div>
      <footer>
        <div className="questionnaire-actions">
          <button type="button" className="questionnaire-skip" disabled={sending} onClick={() => void send(true)}>
            {t("questionnaire.skip")}
          </button>
          <Button
            size="sm"
            disabled={sending || (last ? item.questions.some((each) => !answered(each.id)) : !answered(question.id))}
            onClick={() => (last ? void send(false) : update({ ...draft, index: draft.index + 1 }))}
          >
            {last ? t("questionnaire.submitAll") : t("questionnaire.next")}
          </Button>
        </div>
      </footer>
    </section>
  );
}

/** Questions answered or skipped, in the chat: folded, opening to each question and its answer, as OhMyGame's. */
function QuestionsOutcome({ item }: { item: ChatItem & { kind: "questions" } }) {
  return (
    <details className="questionnaire-outcome">
      <summary className={`timeline-event timeline-event-expandable${item.answers ? "" : " timeline-event-muted"}`}>
        <ChatSquare size="sm" aria-hidden="true" />
        <span>{t(item.answers ? "questionnaire.answered" : "questionnaire.notAnswered")}</span>
        <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" />
      </summary>
      <dl className="questionnaire-answers">
        {item.questions.map((question) => (
          <div key={question.id}>
            <dt>{question.question}</dt>
            {item.answers?.[question.id] ? <dd>{item.answers[question.id]!.join(", ")}</dd> : null}
          </div>
        ))}
      </dl>
    </details>
  );
}

/** What OhMyGame's approval card says for a question: a command, files or a tool, from its step; the engine's own words otherwise. */
function approvalOf(item: ChatItem & { kind: "confirm" }, agent: string): { title: string; code?: string; path?: string } {
  const step = item.step;
  if (step?.action === "command") return { title: t("chat.asksCommand", { agent }), code: step.target ?? item.title };
  if (step && ["edit", "write", "read", "list"].includes(step.action)) return { title: t("chat.asksFiles", { agent }), ...(step.target ? { path: step.target } : {}) };
  if (step && step.action !== "todo") return { title: t("chat.asksTool", { agent, tool: step.action === "web_search" || step.action === "web_fetch" || step.action === "helper" ? stepLine({ ...item, kind: "tool", status: "running", step }).label : words(step.name ?? "") }) };
  return { title: t("chat.asks", { agent }), code: item.title };
}

/** "Working for 12s", as OhMyGame's turn summary while the agent works. */
function Working({ since }: { since?: string }) {
  const now = useNow(true);
  return (
    <div className="work-summary work-summary-active">
      <span className="activity-shimmer">{t("chat.workingFor", { duration: duration(since, now) })}</span>
    </div>
  );
}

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
const focusLabel = (name: string, selected: number) => `${name}${selected ? t("chat.selectedCount", { count: selected }) : ""}`;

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
}

export interface Picks {
  list: PickedElement[];
  remove: (index: number) => void;
  sent: (sent: PickedElement[]) => void;
}

/** What each project's box says, unsent: it stays when the page is drawn again (a resync after the engine restarted). */
const unsent = new Map<string, string>();

function Composer({ state, busy, blocked, placeholder, focus, picks, asks }: { state: ChatState; busy: boolean; blocked?: boolean; placeholder?: string; focus?: CanvasFocus; picks?: Picks; asks?: Asks }) {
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
  const [savingSkill, setSavingSkill] = useState<false | "skill" | "style">(false);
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
    const message = text.trim() || (savingSkill === "style" ? SAVE_STYLE_TEXT : savingSkill ? SAVE_SKILL_TEXT : "");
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
                <span>{t(savingSkill === "style" ? "chat.saveStyleSkill" : "chat.saveSkill")}</span>
                <button type="button" onClick={() => setSavingSkill(false)} aria-label={t("chat.removeContext", { label: t(savingSkill === "style" ? "chat.saveStyleSkill" : "chat.saveSkill") })}>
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
              placeholder={savingSkill ? t("chat.saveSkillPlaceholder") : (placeholder ?? t(busy ? "chat.followUp" : "chat.change"))}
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
const CARRY_OUT_PLAN = "Go ahead with the plan.";

/** What the person's message says when they ask for a Skill and write nothing more; it goes to the agent, so in English. */
const SAVE_SKILL_TEXT = "Save this as a Skill.";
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
              title={[command.builtin === "skill" ? command.name : `/${command.name}`, command.argument, command.description].filter(Boolean).join(" · ")}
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
