// The chat's thread: turns folded as OhMyGame shows them, what changed in each, the steps a turn took, and the
// agent's questions as cards anyone can answer (chat.tsx holds the chat's state).
import { isComposing } from "../keys.ts";
import { sendsMessage } from "../preferences.ts";
import { EngineCallError } from "@omg/client";
import type { ChatAnswer, ChatDelegateRef, ChatErrorDiagnostics, ChatQuestionAnswers, ChatItem } from "@omg/protocol";
import { memo, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { fileUrl, projectClient, useCanManageHost, useNow } from "../engine.ts";
import { type ClassifiedRelayError, classifyRelayError, money, openPlansDialog } from "../relay-store.ts";
import { openSignIn } from "./account.tsx";
import { projectPath, refreshProjects } from "../shell.tsx";
import { useCopied } from "../clipboard.ts";
import { ChangeCounts, DiffHunks, type FileDiff } from "../diff-view.tsx";
import { formatBytes, formatDuration } from "../format.ts";
import { language, t } from "../i18n.ts";
import { ArrowLeft, ArrowLeftRight, ArrowRight, Box, ChatSquare, Check, ChevronRight, ClipboardList, Clock, Copy, CornerDownRight, Cpu, DangerCircle, ExternalLink, FilePlus, FileText, Film, Folder, GitBranch, type IconComponent, InfoCircle, Layers3, Minimize, Pause, Skill as SkillMark, MousePointer2, Pencil, Play, RefreshCw, Rocket, SettingsMinimal, Spinner, Terminal, Trash2, UsersGroupRounded, X } from "../icons.ts";
import { AudioPlayer } from "../audio-player.tsx";
import { claimAudioPlayback, confirmAudioPlayback, releaseAudioElement, releaseAudioPlayback } from "../audio-waveform.ts";
import { useImageContextMenu } from "../image-viewer.tsx";
import { foldDelegateWaits, foldGenerationWaits } from "./generation-steps.ts";
import { stepProjectFile } from "../paths.ts";
import { coalesceSteps, helperActivityLabel, helperIcon, isLaunchHelper, runningStepsSummary, stepLine, type StepParts, stepsSummary, type Tool, words } from "./steps.ts";
import { Markdown, PlainTextWithLinks, type ProjectFileLinkController, WebLink } from "../markdown.tsx";
import { stripChatDirectives } from "../markdown-blocks.ts";
import { useForegroundVideo, useMediaThumbnail, useVideoLifecycle } from "../media-thumbnails.ts";
import { ModelStill, viewable } from "./model-view.tsx";
import { Button, CategoryMark, Disclosure, FLOATING_OVERLAY_SELECTOR, IconButton, Input, Kbd, PIXEL_ART } from "../ui/index.ts";
import { boardName } from "./canvas-boards.tsx";
import { type ChatState } from "./chat.tsx";
import { type OpenFile } from "./project.tsx";
import { focusLabel, renderMentions } from "./chat-composer.tsx";

/** The chat's turns; what a chat went back from is left out, shown folded where it went back (`rewound`). */
export function chatTurns(items: ChatItem[], folded: Set<string>): ChatTurn[] {
  const visible = foldDelegateWaits(items.filter((item) => item.kind !== "todos" && !folded.has(item.id) && !waitsForAnswer(item)));
  const turns = turnsOf(group(visible));
  for (const turn of turns) {
    if (!turn.rewound) continue;
    const fromId = Number(turn.rewound.from);
    const toId = Number(turn.rewound.id);
    turn.rewoundSaid = items.filter(
      (item): item is ChatItem & { kind: "user" | "agent" } =>
        Number(item.id) >= fromId && Number(item.id) < toId && (item.kind === "user" || item.kind === "agent") && Boolean(item.text.trim()),
    );
  }
  // Collapse consecutive agent-switch dividers when only empty failed retries (`Earlier` returns null) sit between them.
  const collapsed: ChatTurn[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.switched) {
      let next = i + 1;
      while (next < turns.length && turns[next]!.rewound && !turns[next]!.rewoundSaid?.some((item) => item.kind === "agent")) next++;
      if (next < turns.length && turns[next]!.switched) continue;
    }
    collapsed.push(turn);
  }
  return collapsed;
}

function sameArray<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameEntry(a: Entry, b: Entry): boolean {
  if (a === b) return true;
  return Array.isArray(a) && Array.isArray(b) && sameArray(a, b);
}

function sameTurn(a: ChatTurn, b: ChatTurn): boolean {
  if (a.user !== b.user || a.rewound !== b.rewound || a.switched !== b.switched) return false;
  if (!sameArray(a.rewoundSaid, b.rewoundSaid)) return false;
  if (a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i++) if (!sameEntry(a.entries[i]!, b.entries[i]!)) return false;
  return true;
}

const turnStabilityKey = (turn: ChatTurn, index: number) =>
  turn.rewound ? `r:${turn.rewound.id}` : turn.switched ? `s:${turn.switched.id}` : turn.user?.id ?? `i:${index}`;

/** Defers mounting collapsed `<details>` children until toggled open so folded tool outputs/diffs stay out of the DOM. */
function LazyDetails({ className, summary, children }: { className?: string; summary: ReactNode; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className={className}
      onToggle={(event) => {
        if (event.currentTarget === event.target) setOpen(event.currentTarget.open);
      }}
    >
      {summary}
      {open ? children() : null}
    </details>
  );
}

/** A question still waiting: it shows above the composer, not in the chat. */
export const waitsForAnswer = (item: ChatItem) => (item.kind === "confirm" && !item.answer) || (item.kind === "questions" && !item.answers && !item.skipped);

/** The ids of the items a later `rewound` item folds, as the engine's `foldedItems`. */
function foldedItems(items: ChatItem[]): Set<string> {
  const folded = new Set<string>();
  const ranges: [number, number][] = [];
  for (const item of items) if (item.kind === "rewound") ranges.push([Number(item.from), Number(item.id)]);
  if (!ranges.length) return folded;
  for (const each of items) {
    const id = Number(each.id);
    if (ranges.some(([from, to]) => id >= from && id < to)) folded.add(each.id);
  }
  return folded;
}

const messageTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function formatMessageTime(at: string): string {
  const locale = language();
  let formatter = messageTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    messageTimeFormatters.set(locale, formatter);
  }
  return formatter.format(Date.parse(at));
}

/** Turns a thread draws at first, and how many more each "Show earlier" adds: a long chat opens as fast as a short one. */
const TURNS_SHOWN = 60;

interface TurnActions {
  copyUser: (text: string, id: string) => void;
  startEdit: (id: string, text: string) => void;
  changeEdit: (id: string, draft: string) => void;
  cancelEdit: () => void;
  goBack: (id: string, text?: string, conflicts?: "keep" | "overwrite") => void;
  startRetry: (id: string) => void;
  cancelRetry: () => void;
  undo: ChatState["undo"];
  diff: ChatState["diff"];
  branch: (itemId: string) => void;
  carryOutPlan: () => void;
  scheduleLimit: () => void;
  compact: () => void;
  openDelegate: (delegate: ChatDelegateRef) => void;
  stopDelegate: (jobId: string) => void;
}

export function Thread({
  state,
  items,
  onOpenFile,
  fileLinks,
  fileVersions,
}: {
  state: ChatState;
  items: ChatItem[];
  onOpenFile?: OpenFile;
  fileLinks?: ProjectFileLinkController;
  fileVersions?: ReadonlyMap<string, string>;
}) {
  const { status } = state;
  const busy = status === "working" || status === "waiting";
  const folded = useMemo(() => foldedItems(items), [items]);
  const prevTurnsRef = useRef<ChatTurn[]>([]);
  const turns = useMemo(() => {
    const next = chatTurns(items, folded);
    const prevByKey = new Map<string, ChatTurn>();
    for (let i = 0; i < prevTurnsRef.current.length; i++) {
      const prev = prevTurnsRef.current[i]!;
      prevByKey.set(turnStabilityKey(prev, i), prev);
    }
    const stabilized = next.map((turn, index) => {
      const prev = prevByKey.get(turnStabilityKey(turn, index));
      return prev && sameTurn(prev, turn) ? prev : turn;
    });
    prevTurnsRef.current = stabilized;
    return stabilized;
  }, [items, folded]);
  const threadGallery = useMemo(() => {
    const seen = new Set<string>();
    const paths: { path: string }[] = [];
    for (const turn of turns) {
      if (turn.rewound || turn.switched) continue;
      for (const each of turn.entries) {
        if (!Array.isArray(each)) continue;
        for (const step of each) {
          for (const file of step.files ?? []) {
            if (seen.has(file)) continue;
            seen.add(file);
            paths.push({ path: file });
          }
        }
      }
    }
    return paths;
  }, [turns]);
  const openFileRef = useRef(onOpenFile);
  openFileRef.current = onOpenFile;
  const galleryRef = useRef(threadGallery);
  galleryRef.current = threadGallery;
  const hasOpenFile = Boolean(onOpenFile);
  const stableOpenFile = useMemo<OpenFile | undefined>(
    () => (hasOpenFile ? (file, details, gallery) => openFileRef.current?.(file, details, gallery) : undefined),
    [hasOpenFile],
  );
  const stableOpenMedia = useMemo<((file: string) => void) | undefined>(
    () => (hasOpenFile ? (file) => openFileRef.current?.(file, undefined, galleryRef.current) : undefined),
    [hasOpenFile],
  );
  // How many of the latest turns show, for this chat; another chat starts again from the latest.
  const [shown, setShown] = useState({ chat: state.current, turns: TURNS_SHOWN });
  const showing = shown.chat === state.current ? shown.turns : TURNS_SHOWN;
  const from = Math.max(0, turns.length - showing);
  const earlierRef = useRef<HTMLDivElement>(null);
  const scrollBeforeEarlier = useRef<{ body: Element; top: number; height: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const saved = scrollBeforeEarlier.current;
    if (!saved) return;
    scrollBeforeEarlier.current = undefined;
    saved.body.scrollTop = saved.top + (saved.body.scrollHeight - saved.height);
  }, [showing]);
  const waiting = status === "waiting" || items.some(waitsForAnswer);
  // The latest message the person sent: a turn after it that ended on an error can send it again.
  const lastTurn = turns.at(-1);
  const latestUser = lastTurn?.user?.id;
  // The running turn goes quiet: no step running and no reply being written (a reply still for a second). The agent is
  // thinking, as OhMyGame says under its last step.
  const running = busy && lastTurn && !lastTurn.rewound && !lastTurn.switched ? lastTurn : undefined;
  const lastEntry = running?.entries.at(-1);
  // Wait a full second after any new prose or finished tool before flipping to "Thinking", so fast tools (e.g. 30ms reads/edits) stay visible as they tick past.
  const activityKey = !lastEntry
    ? ""
    : Array.isArray(lastEntry)
      ? `tools:${lastEntry.length}:${lastEntry.filter((step) => step.status === "running").length}:${lastEntry.at(-1)?.id}:${lastEntry.at(-1)?.status}`
      : lastEntry.kind === "agent"
        ? `agent:${lastEntry.id}:${lastEntry.text.length}`
        : `item:${lastEntry.id}`;
  const settled = useSettled(activityKey, 1000);
  // The chat's latest answer, below which nothing else answered: it keeps its buttons in sight.
  const answered = turns.findLastIndex((turn, index) => !(busy && index === turns.length - 1) && !turn.rewound && !turn.switched && splitTurn(turn.entries).final.length > 0);
  const retryPending = !Array.isArray(lastEntry) && lastEntry?.kind === "note" && lastEntry.about === "retrying";
  const quiet = Boolean(running && lastEntry && !retryPending && !waiting && !running.entries.some((entry) => Array.isArray(entry) && entry.some((step) => step.status === "running")) && settled);
  // The chat's latest plan, while nothing the person said came after it.
  const latest = items.findLast((item) => item.kind === "plan" || item.kind === "user");
  const lastPlan = latest?.kind === "plan" ? latest.id : undefined;
  /** Highest non-undone, non-folded `changes` item id, so `changedAfter(userId)` is an O(1) comparison. */
  const latestChangesId = useMemo(() => {
    let max = -1;
    for (const item of items) {
      if (item.kind === "changes" && !item.undone && !folded.has(item.id)) {
        const n = Number(item.id);
        if (n > max) max = n;
      }
    }
    return max;
  }, [items, folded]);
  const afterLimitScheduled = state.later.some((each) => each.afterLimit);
  const chatKey = `${state.root}\0${state.current ?? ""}`;
  const chatKeyRef = useRef(chatKey);
  chatKeyRef.current = chatKey;
  /** The message being changed, scoped to the current chat so switching chats never leaks drafts. */
  const [editing, setEditing] = useState<{ chat: string; id: string; draft: string }>();
  /** A retry that would roll back files from later turns waits for confirmation first. */
  const [retrying, setRetrying] = useState<{ chat: string; id: string }>();
  /** Going back stopped at files edited since: the person chooses to keep or overwrite them. */
  const [conflict, setConflict] = useState<{ chat: string; id: string; text?: string; message: string }>();
  /** Chat key with an in-flight `chat_edit` request so double-submits are blocked and controls stay disabled. */
  const [submittingChat, setSubmittingChat] = useState<string>();
  const submittingRef = useRef(false);
  const editSeqRef = useRef(0);
  const { copied, copy } = useCopied<string>();
  const activeEditing = editing?.chat === chatKey ? editing : undefined;
  const activeRetrying = retrying?.chat === chatKey ? retrying.id : undefined;
  const activeConflict = conflict?.chat === chatKey ? conflict : undefined;
  const activeSubmitting = submittingChat === chatKey;
  useEffect(() => {
    editSeqRef.current += 1;
    submittingRef.current = false;
    setSubmittingChat(undefined);
    setEditing(undefined);
    setRetrying(undefined);
    setConflict(undefined);
  }, [chatKey]);
  useEffect(() => {
    if (busy) setRetrying(undefined);
  }, [busy]);
  const goBack = (id: string, text?: string, conflicts?: "keep" | "overwrite") => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    const seq = ++editSeqRef.current;
    const targetChat = chatKeyRef.current;
    setSubmittingChat(targetChat);
    setConflict(undefined);
    state.edit(id, text, conflicts).then(
      () => {
        if (editSeqRef.current !== seq || chatKeyRef.current !== targetChat) return;
        submittingRef.current = false;
        setSubmittingChat(undefined);
        if (text !== undefined) setEditing(undefined);
      },
      (cause: unknown) => {
        if (editSeqRef.current !== seq || chatKeyRef.current !== targetChat) return;
        submittingRef.current = false;
        setSubmittingChat(undefined);
        if (cause instanceof EngineCallError && cause.body.code === "conflict" && (cause.body.message.includes("changed after the turn") || /--conflicts/.test(cause.body.message))) {
          setConflict({ chat: targetChat, id, ...(text !== undefined ? { text } : {}), message: t("chat.editConflict") });
        } else {
          state.fail(cause);
        }
      },
    );
  };
  const actionsRef = useRef<TurnActions>(undefined!);
  actionsRef.current = {
    copyUser: (text, id) => void copy(text, id),
    startEdit: (id, text) => {
      if (submittingRef.current) return;
      setRetrying(undefined);
      setConflict(undefined);
      setEditing({ chat: chatKeyRef.current, id, draft: text });
    },
    changeEdit: (id, draft) => {
      setEditing({ chat: chatKeyRef.current, id, draft });
      setConflict((current) => (current?.id === id ? undefined : current));
    },
    cancelEdit: () => {
      if (submittingRef.current) return;
      setEditing(undefined);
      setConflict(undefined);
    },
    goBack,
    startRetry: (id) => {
      if (submittingRef.current) return;
      setEditing(undefined);
      setConflict(undefined);
      setRetrying({ chat: chatKeyRef.current, id });
    },
    cancelRetry: () => setRetrying(undefined),
    undo: state.undo,
    diff: state.diff,
    branch: state.branch,
    carryOutPlan: () => {
      state.setPlanning(false);
      void state.send(t("chat.carryOutPlanPrompt")).catch(() => {});
    },
    scheduleLimit: () => void state.schedule("limit").catch(state.fail),
    compact: () => void state.send("/compact").catch(() => {}),
    openDelegate: (delegate: ChatDelegateRef) => void state.openDelegate(delegate),
    stopDelegate: (jobId: string) => void state.stopDelegate(jobId),
  };
  const actions = useMemo<TurnActions>(
    () => ({
      copyUser: (text, id) => actionsRef.current.copyUser(text, id),
      startEdit: (id, text) => actionsRef.current.startEdit(id, text),
      changeEdit: (id, draft) => actionsRef.current.changeEdit(id, draft),
      cancelEdit: () => actionsRef.current.cancelEdit(),
      goBack: (id, text, conflicts) => actionsRef.current.goBack(id, text, conflicts),
      startRetry: (id) => actionsRef.current.startRetry(id),
      cancelRetry: () => actionsRef.current.cancelRetry(),
      undo: (item, direction, conflicts) => actionsRef.current.undo(item, direction, conflicts),
      diff: (item, file) => actionsRef.current.diff(item, file),
      branch: (itemId) => actionsRef.current.branch(itemId),
      carryOutPlan: () => actionsRef.current.carryOutPlan(),
      scheduleLimit: () => actionsRef.current.scheduleLimit(),
      compact: () => actionsRef.current.compact(),
      openDelegate: (delegate) => actionsRef.current.openDelegate(delegate),
      stopDelegate: (jobId) => actionsRef.current.stopDelegate(jobId),
    }),
    [],
  );
  const { loadMentions } = state;
  const hasMention = items.some((item) => item.kind === "user" && item.text.includes("@"));
  useEffect(() => {
    if (hasMention) loadMentions();
  }, [hasMention, loadMentions]);

  const hiddenWaitingDelegates = useMemo(() => {
    if (from <= 0) return [] as Tool[];
    const found: Tool[] = [];
    for (const turn of turns.slice(0, from)) {
      for (const each of turn.entries) {
        if (!Array.isArray(each)) continue;
        for (const step of each) {
          if (step.status === "running" && step.step?.action === "helper" && step.step.helper?.delegate && step.helperProgress?.state === "waiting") {
            found.push(step);
          }
        }
      }
    }
    return found;
  }, [turns, from]);

  return (
    <>
      {hiddenWaitingDelegates.length > 0 && <WaitingDelegateBanner delegates={hiddenWaitingDelegates} onOpen={actions.openDelegate} />}
      {from > 0 && (
        <div ref={earlierRef} className="chat-show-earlier">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const body = earlierRef.current?.closest(".agent-body");
              if (body) scrollBeforeEarlier.current = { body, top: body.scrollTop, height: body.scrollHeight };
              setShown({ chat: state.current, turns: showing + TURNS_SHOWN });
            }}
          >
            {t("chat.showEarlier", { count: from })}
          </Button>
        </div>
      )}
      {turns.slice(from).map((turn, index) => {
        const turnIndex = from + index;
        if (turn.rewound) return <Earlier key={turn.rewound.id} said={turn.rewoundSaid ?? []} root={state.root} />;
        if (turn.switched) return <SwitchedDivider key={turn.switched.id} item={turn.switched} agents={state.agents} />;
        const key = turn.user?.id ?? `turn-${turnIndex}`;
        const active = busy && turnIndex === turns.length - 1;
        const userId = turn.user?.id;
        const hasUserId = (target: string | undefined) =>
          Boolean(target && (userId === target || turn.entries.some((each) => !Array.isArray(each) && each.kind === "user" && each.id === target)));
        const activePlanId = lastPlan && turn.entries.some((each) => !Array.isArray(each) && each.kind === "plan" && each.id === lastPlan) ? lastPlan : undefined;
        return (
          <Turn
            key={key}
            turn={turn}
            root={state.root}
            fileVersions={fileVersions}
            active={active}
            busy={busy}
            waiting={active && waiting}
            quiet={active && quiet}
            isLatestAnswered={turnIndex === answered}
            isLatestUserTurn={Boolean(hasUserId(latestUser))}
            latestChangesId={latestChangesId}
            activePlanId={activePlanId}
            afterLimitScheduled={afterLimitScheduled}
            canCompact={state.canCompact}
            agent={state.agent}
            mentions={state.mentions}
            editing={hasUserId(activeEditing?.id) ? activeEditing : undefined}
            editingAny={Boolean(activeEditing)}
            retryingId={hasUserId(activeRetrying) ? activeRetrying : undefined}
            conflict={hasUserId(activeConflict?.id) ? activeConflict : undefined}
            submitting={activeSubmitting}
            copiedId={hasUserId(copied) ? copied : undefined}
            onOpenFile={stableOpenFile}
            onOpenMedia={stableOpenMedia}
            fileLinks={fileLinks}
            actions={actions}
          />
        );
      })}
    </>
  );
}

interface TurnProps {
  turn: ChatTurn;
  root: string;
  fileVersions?: ReadonlyMap<string, string>;
  active: boolean;
  busy: boolean;
  waiting: boolean;
  quiet: boolean;
  isLatestAnswered: boolean;
  isLatestUserTurn: boolean;
  latestChangesId: number;
  activePlanId: string | undefined;
  afterLimitScheduled: boolean;
  canCompact: boolean;
  agent: string | undefined;
  mentions: ChatState["mentions"];
  editing: { id: string; draft: string } | undefined;
  editingAny: boolean;
  retryingId: string | undefined;
  conflict: { id: string; text?: string; message: string } | undefined;
  submitting: boolean;
  copiedId: string | undefined;
  onOpenFile?: OpenFile;
  onOpenMedia?: (file: string) => void;
  fileLinks?: ProjectFileLinkController;
  actions: TurnActions;
}

export function sameTurnFileVersions(
  turn: ChatTurn,
  prev: ReadonlyMap<string, string> | undefined,
  next: ReadonlyMap<string, string> | undefined,
): boolean {
  if (prev === next) return true;
  if (turn.user?.images) {
    for (const file of turn.user.images) if (prev?.get(file) !== next?.get(file)) return false;
  }
  for (const entry of turn.entries) {
    if (Array.isArray(entry)) {
      for (const step of entry) {
        if (step.files) {
          for (const file of step.files) if (prev?.get(file) !== next?.get(file)) return false;
        }
        if (step.step?.action === "read") {
          const file = stepProjectFile(step.step);
          if (file && prev?.get(file) !== next?.get(file)) return false;
        }
      }
    } else if (entry.kind === "user" && entry.images) {
      for (const file of entry.images) if (prev?.get(file) !== next?.get(file)) return false;
    }
  }
  return true;
}

function areTurnPropsEqual(prev: TurnProps, next: TurnProps): boolean {
  return (
    prev.turn === next.turn &&
    prev.root === next.root &&
    prev.active === next.active &&
    prev.busy === next.busy &&
    prev.waiting === next.waiting &&
    prev.quiet === next.quiet &&
    prev.isLatestAnswered === next.isLatestAnswered &&
    prev.isLatestUserTurn === next.isLatestUserTurn &&
    prev.latestChangesId === next.latestChangesId &&
    prev.activePlanId === next.activePlanId &&
    prev.afterLimitScheduled === next.afterLimitScheduled &&
    prev.canCompact === next.canCompact &&
    prev.agent === next.agent &&
    prev.mentions === next.mentions &&
    prev.editing === next.editing &&
    prev.editingAny === next.editingAny &&
    prev.retryingId === next.retryingId &&
    prev.conflict === next.conflict &&
    prev.submitting === next.submitting &&
    prev.copiedId === next.copiedId &&
    prev.onOpenFile === next.onOpenFile &&
    prev.onOpenMedia === next.onOpenMedia &&
    prev.fileLinks === next.fileLinks &&
    prev.actions === next.actions &&
    sameTurnFileVersions(next.turn, prev.fileVersions, next.fileVersions)
  );
}

/** Inline sent-message editor: places the caret at the end once on mount so typing and IME composition stay undisturbed, auto-grows with content, and keeps actions clear of the composer fade. */
function UserMessageEditor({
  draft,
  busy,
  submitting,
  hasChangesAfter,
  onChange,
  onCancel,
  onSubmit,
}: {
  draft: string;
  busy: boolean;
  submitting: boolean;
  hasChangesAfter: boolean;
  onChange: (draft: string) => void;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const editorRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const lastHeightRef = useRef(0);

  const fit = useCallback((revealOnGrowth: boolean) => {
    const el = fieldRef.current;
    if (!el) return;
    const scrollTop = el.scrollTop;
    el.style.height = "auto";
    const nextHeight = el.scrollHeight;
    el.style.height = `${nextHeight}px`;
    if (el.scrollHeight > el.clientHeight) el.scrollTop = scrollTop;
    if (revealOnGrowth && lastHeightRef.current > 0 && nextHeight > lastHeightRef.current) {
      editorRef.current?.scrollIntoView({ block: "nearest" });
    }
    lastHeightRef.current = nextHeight;
  }, []);

  useLayoutEffect(() => {
    fit(lastHeightRef.current > 0);
  }, [draft, fit]);

  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (el) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
    editorRef.current?.scrollIntoView({ block: "nearest" });
  }, []);

  useEffect(() => {
    const el = fieldRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (el.offsetWidth === width) return;
      width = el.offsetWidth;
      fit(false);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fit]);

  return (
    <div
      ref={editorRef}
      className="user-message-editor"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          isComposing(event) ||
          submitting ||
          document.querySelector('[aria-modal="true"]') ||
          document.querySelector(FLOATING_OVERLAY_SELECTOR)
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <textarea
        ref={fieldRef}
        rows={1}
        value={draft}
        readOnly={submitting}
        aria-label={t("chat.editMessage")}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (!sendsMessage(event)) return;
          event.preventDefault();
          if (draft.trim() && !busy && !submitting) onSubmit(draft.trim());
        }}
      />
      {hasChangesAfter && <p className="user-message-editor-note">{t("chat.editUndoes")}</p>}
      <div className="user-message-editor-actions">
        <Button size="sm" variant="ghost" disabled={submitting} onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" variant="primary" disabled={busy || submitting || !draft.trim()} onClick={() => onSubmit(draft.trim())}>
          {t("chat.send")}
        </Button>
      </div>
    </div>
  );
}

/** One conversation turn; memoized with stable props/callbacks so streaming tokens only re-render the active turn. */
const Turn = memo(function Turn({
  turn,
  root,
  fileVersions,
  active,
  busy,
  waiting,
  quiet,
  isLatestAnswered,
  isLatestUserTurn,
  latestChangesId,
  activePlanId,
  afterLimitScheduled,
  canCompact,
  agent,
  mentions,
  editing,
  editingAny,
  retryingId,
  conflict,
  submitting,
  copiedId,
  onOpenFile,
  onOpenMedia,
  fileLinks,
  actions,
}: TurnProps) {
  const turnRef = useRef<HTMLElement>(null);
  const restoreEditFocusRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const id = restoreEditFocusRef.current;
    if (!id || editing) return;
    restoreEditFocusRef.current = undefined;
    const buttons = turnRef.current?.querySelectorAll<HTMLButtonElement>("button[data-edit-message]");
    if (!buttons) return;
    for (const button of buttons) {
      if (button.dataset.editMessage === id) {
        button.focus({ preventScroll: true });
        break;
      }
    }
  }, [editing]);
  const userMessage = (item: ChatItem & { kind: "user" }) => {
    const itemEditingDraft = editing?.id === item.id ? editing.draft : undefined;
    const itemConflict = conflict?.id === item.id ? conflict : undefined;
    const itemCopied = copiedId === item.id;
    const itemRetrying = retryingId === item.id;
    const itemHasChangesAfter = latestChangesId > Number(item.id);
    return (
      <div key={item.id} className="user-input">
        {item.images?.length ? (
          <div className="user-message-images">
            {item.images.map((file, number) => (
              <ChatUserImage
                key={file}
                url={fileUrl(root, file, fileVersions?.get(file))}
                name={file.split("/").at(-1) ?? file}
                label={t("chat.picture", { number: number + 1 })}
                onOpen={onOpenFile ? () => onOpenFile(file, undefined, item.images!.map((path) => ({ path }))) : undefined}
              />
            ))}
          </div>
        ) : null}
        {item.files?.length || item.folders?.length ? (
          <div className="user-message-attachments" aria-label={t("chat.files")}>
            {[...(item.files ?? []).map((file) => ({ path: file, Icon: FileText })), ...(item.folders ?? []).map((folder) => ({ path: folder, Icon: Folder }))].map(({ path, Icon }) => (
              <div key={path} className="user-message-attachment" title={path}>
                <Icon size="sm" />
                <span>{path.split(/[\\/]/).at(-1)}</span>
              </div>
            ))}
          </div>
        ) : null}
        {itemEditingDraft !== undefined ? (
          <UserMessageEditor
            key={item.id}
            draft={itemEditingDraft}
            busy={busy}
            submitting={submitting}
            hasChangesAfter={itemHasChangesAfter}
            onChange={(draft) => actions.changeEdit(item.id, draft)}
            onCancel={() => {
              restoreEditFocusRef.current = item.id;
              actions.cancelEdit();
            }}
            onSubmit={(text) => actions.goBack(item.id, text)}
          />
        ) : (
          <div className="user-message">{renderMentions(item.text, mentions, "message")}</div>
        )}
        {itemConflict && (
          <div className="chat-edit-conflict" role="alert">
            <span>{itemConflict.message}</span>
            <Button size="sm" variant="secondary" disabled={busy || submitting} onClick={() => actions.goBack(item.id, itemConflict.text, "keep")}>
              {t("chat.keepMine")}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy || submitting} onClick={() => actions.goBack(item.id, itemConflict.text, "overwrite")}>
              {t("chat.overwrite")}
            </Button>
          </div>
        )}
        {item.steered || item.plan || item.canvas || item.elements?.length || item.skill || item.document ? (
          <div className="user-message-contexts" aria-label={t("chat.context")}>
            {item.steered ? (
              <div className="user-message-context">
                <CornerDownRight size={12} />
                <span>{t("chat.steeredBadge")}</span>
              </div>
            ) : null}
            {item.plan ? (
              <div className="user-message-context">
                <ClipboardList size={12} />
                <span>{t("permissionMode.plan")}</span>
              </div>
            ) : null}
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
        {itemEditingDraft === undefined && (
          <div className="user-message-actions">
            <button
              type="button"
              className={itemCopied ? "is-copied" : undefined}
              aria-label={itemCopied ? t("common.copied") : t("chat.copyMessage")}
              title={itemCopied ? t("common.copied") : t("common.copy")}
              onClick={() => actions.copyUser(item.text, item.id)}
            >
              {itemCopied ? <Check size="sm" /> : <Copy size="sm" />}
            </button>
            {!busy && !item.steered && (
              <button
                type="button"
                data-edit-message={item.id}
                disabled={submitting}
                aria-label={t("chat.editMessage")}
                title={t("chat.edit")}
                onClick={() => actions.startEdit(item.id, item.text)}
              >
                <Pencil size="sm" />
              </button>
            )}
          </div>
        )}
        {itemRetrying && (
          <div className="chat-edit-conflict" role="alert">
            <span>{t("chat.editUndoes")}</span>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || submitting}
              onClick={() => {
                actions.cancelRetry();
                actions.goBack(item.id);
              }}
            >
              {t("common.retry")}
            </Button>
            <Button size="sm" variant="ghost" disabled={submitting} onClick={actions.cancelRetry}>
              {t("common.cancel")}
            </Button>
          </div>
        )}
      </div>
    );
  };

  // `live`: in the running turn, steps show what they made under them and keep a stable single-line slot; `latest`: the
  // frontier tool group shows the latest single step while ticking and morphs into "Thinking" once `thinking` (`quiet`)
  // settles, saving the group summary for when that phase finishes.
  const entry = (item: Entry, live = false, latest = false, thinking = false) =>
    Array.isArray(item) ? (
      item[0]?.step?.action === "helper" ? (
        <HelperGroup key={item[0]!.id} helpers={item} live={live} root={root} fileVersions={fileVersions} onOpenFile={onOpenFile} onOpenMedia={onOpenMedia} fileLinks={fileLinks} onOpenDelegate={actions.openDelegate} onStopDelegate={actions.stopDelegate} />
      ) : (
        <Steps key={item[0]!.id} steps={item} live={live} latest={latest} thinking={thinking} root={root} fileVersions={fileVersions} onOpenFile={onOpenFile} onOpenMedia={onOpenMedia} />
      )
    ) : item.kind === "agent" ? (
      <div key={item.id} className="assistant-message">
        <Markdown text={item.text} root={root} onFile={onOpenFile} fileLinks={fileLinks} directives />
      </div>
    ) : item.kind === "confirm" ? (
      <Event key={item.id} icon={confirmIcon(item)} muted={item.answer === "no"} text={t(item.answer === "no" ? "chat.denied" : item.answer === "always" ? "chat.allowedAlways" : "chat.allowed", { subject: item.step?.target ?? item.title })} />
    ) : item.kind === "questions" ? (
      <QuestionsOutcome key={item.id} item={item} />
    ) : item.kind === "plan" ? (
      <section key={item.id} className="proposed-plan" aria-label={t("proposedPlan.label")}>
        <span className="chat-card-kind">
          <ClipboardList size="xs" aria-hidden="true" />
          {t("proposedPlan.label")}
        </span>
        <Markdown text={item.text} root={root} onFile={onOpenFile} fileLinks={fileLinks} />
        {/* The latest plan, once its turn ended: carried out by a message out of plan mode. */}
        {!busy && item.id === activePlanId ? (
          <footer className="proposed-plan-actions">
            <Button size="sm" variant="primary" onClick={actions.carryOutPlan}>
              {t("proposedPlan.carryOut")}
            </Button>
          </footer>
        ) : null}
      </section>
    ) : item.kind === "note" ? (
      item.about === "stopped" ? null : item.about === "retrying" ? (
        live && item.text ? <Event key={item.id} icon={RefreshCw} wrap text={t("chat.modelRetrying", { detail: cleanRetryingDetail(item.text) })} /> : null
      ) : item.about ? (
        <TurnError
          key={item.id}
          item={item}
          retry={
            isLatestUserTurn && turn.user && Number(item.id) > Number(turn.user.id) && !busy && !editingAny
              ? () => (latestChangesId > Number(turn.user!.id) ? actions.startRetry(turn.user!.id) : actions.goBack(turn.user!.id))
              : undefined
          }
          agent={agent}
          busy={busy || submitting}
          canCompact={canCompact && !busy}
          onCompact={actions.compact}
          afterLimitScheduled={afterLimitScheduled}
          onScheduleLimit={actions.scheduleLimit}
        />
      ) : item.diagnostics ? (
        <div key={item.id}>
          <Event icon={InfoCircle} wrap text={item.text} />
          <ChatDiagnostics text={item.text} diagnostics={item.diagnostics} />
        </div>
      ) : (
        <Event key={item.id} icon={InfoCircle} wrap text={item.text} />
      )
    ) : item.kind === "user" ? (
      userMessage(item)
    ) : item.kind === "changes" ? (
      <TurnChanges key={item.id} item={item} root={root} busy={busy} onUndo={actions.undo} onDiff={actions.diff} onOpenFile={onOpenFile} />
    ) : item.kind === "skill" ? (
      <SkillSaved key={item.id} item={item} root={root} />
    ) : null;

  const since = turn.user?.at ?? firstAt(turn.entries[0]);
  // The turn running: what it does so far, under how long it has worked.
  if (active) {
    const lastEntry = turn.entries.at(-1);
    const lastIsTools = Array.isArray(lastEntry);
    const lastIsSteps = lastIsTools && lastEntry[0]?.step?.action !== "helper";
    return (
      <article ref={turnRef} className="agent-turn">
        {turn.user && userMessage(turn.user)}
        {/* Waiting on a question with nothing done yet: the card above the composer is all there is. */}
        {(!waiting || turn.entries.length > 0) && (
          <section className="work-activity work-activity-active">
            {!waiting && <Working since={since} started={turn.entries.length > 0} />}
            {turn.entries.length > 0 && (
              <div className="active-work-items">
                {turn.entries.map((each, eachIndex) => {
                  const isFrontier = !waiting && lastIsTools && eachIndex === turn.entries.length - 1;
                  return entry(each, true, isFrontier, isFrontier && lastIsSteps && quiet);
                })}
                {quiet && !lastIsSteps && (
                  <div className="thinking-activity" role="status">
                    <Shimmer text={t("chat.thinking")} />
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </article>
    );
  }
  // A finished turn: its work folded under how long it took, the answer it ended with, its changes.
  const { work, final, footer } = splitTurn(turn.entries);
  const stopped = turn.entries.some((each) => !Array.isArray(each) && each.kind === "note" && each.about === "stopped");
  const workTools = work.flatMap((each) => (Array.isArray(each) ? each : []));
  const workHelpers = workTools.filter((step) => step.step?.action === "helper");
  const waitingDelegates = workHelpers.filter(
    (step) => step.status === "running" && step.step?.helper?.delegate && step.helperProgress?.state === "waiting",
  );
  const renderHelperSummaryTag = (helpers: Tool[]) => {
    if (!helpers.length) return null;
    const failed = helpers.filter((step) => step.status === "failed").length;
    const waitingList = helpers.filter(
      (step) => step.status === "running" && step.step?.helper?.delegate && step.helperProgress?.state === "waiting",
    );
    const activeCount = helpers.filter((step) => step.status === "running" && step.step?.helper?.delegate).length;
    return (
      <span className="work-summary-helpers">
        <span>·</span>
        <UsersGroupRounded size="xs" aria-hidden="true" />
        <span>{t(helpers.length === 1 ? "steps.summary.helpersCount" : "steps.summary.helpersCountMany", { count: helpers.length })}</span>
        {activeCount > 0 ? <span className="work-summary-helpers-running">· {t(activeCount === 1 ? "steps.helpersRunningOne" : "steps.helpersRunning", { count: activeCount })}</span> : null}
        {waitingList.length > 0 ? <span className="work-summary-helpers-waiting">· {t("steps.helpersWaiting", { count: waitingList.length })}</span> : null}
        {failed > 0 ? <span className="work-summary-helpers-failed">· {t("steps.summary.helpersFailed", { count: failed })}</span> : null}
      </span>
    );
  };
  const { files: made, times: madeTimes } = collectStepFiles(workTools);
  // Always lift trailing terminal error/limit notes out of the `.work-items` vertical rail so instant 0-step failures
  // never sit under an empty "Worked for 3s" rail and multi-step failures render cleanly below the work list.
  const isTerminalNote = (each: Entry) => !Array.isArray(each) && each.kind === "note" && Boolean(each.about) && each.about !== "stopped" && each.about !== "retrying";
  let splitErrorAt = work.length;
  while (splitErrorAt > 0 && isTerminalNote(work[splitErrorAt - 1]!)) splitErrorAt -= 1;
  const priorWork = work.slice(0, splitErrorAt);
  const trailingErrors = work.slice(splitErrorAt);
  const isVisibleWork = (entries: Entry[]) => entries.some((each) => Array.isArray(each) || each.kind !== "note" || each.about !== "stopped");
  const segments = splitWorkBySteered(priorWork);
  const lastSteeredIndex = segments.findLastIndex((segment) => segment.kind === "steered");
  const lastWorkSegmentIndex = segments.findLastIndex((segment) => segment.kind === "work" && isVisibleWork(segment.entries));
  const renderWorkBlock = (segmentEntries: Entry[], segmentTook: string, segmentHelpers: Tool[], isStoppedSegment: boolean, key: string) => {
    const summaryMain = (
      <span className="work-summary-main">
        <span className="work-summary-duration">{t(isStoppedSegment ? "chat.stoppedAfter" : "chat.workedFor", { duration: segmentTook })}</span>
        {renderHelperSummaryTag(segmentHelpers)}
      </span>
    );
    return !final.length && workTools.length <= 40 ? (
      <section key={key} className="work-activity work-activity-stopped">
        <div className="work-summary work-summary-stopped">{summaryMain}</div>
        <div className="work-items">{segmentEntries.map((each) => entry(each, false))}</div>
      </section>
    ) : (
      <LazyDetails
        key={key}
        className="work-activity"
        summary={
          <summary className="work-summary">
            {summaryMain}
            <ChevronRight className="work-chevron" size="sm" />
          </summary>
        }
      >
        {() => <div className="work-items">{segmentEntries.map((each) => entry(each, false))}</div>}
      </LazyDetails>
    );
  };
  return (
    <article ref={turnRef} className="agent-turn">
      {turn.user && userMessage(turn.user)}
      {/* No answer at the end (stopped, failed): keep short prior work open, fold huge interrupted turns so thousands of steps don't flood the DOM. */}
      {segments.map((segment, index) => {
        if (segment.kind === "steered") return userMessage(segment.item);
        if (!isVisibleWork(segment.entries)) return null;
        const prev = segments[index - 1];
        const next = segments[index + 1];
        const segSince = prev?.kind === "steered" ? prev.item.at : since;
        const segUntil = next?.kind === "steered" ? next.item.at : index === lastWorkSegmentIndex ? lastAt(turn.entries) : lastAt(segment.entries);
        const segTools = segment.entries.flatMap((each) => (Array.isArray(each) ? each : []));
        const segHelpers = segTools.filter((step) => step.step?.action === "helper");
        const isStoppedSegment = stopped && index === lastWorkSegmentIndex && lastWorkSegmentIndex > lastSteeredIndex;
        return renderWorkBlock(segment.entries, duration(segSince, segUntil), segHelpers, isStoppedSegment, `work-${firstAt(segment.entries[0]) ?? index}-${index}`);
      })}
      {stopped && !final.length && trailingErrors.length === 0 && lastWorkSegmentIndex <= lastSteeredIndex ? (
        <div className="stopped-work-note">{t(lastSteeredIndex >= 0 ? "chat.stopped" : "chat.stoppedBefore")}</div>
      ) : null}
      {waitingDelegates.length > 0 && <WaitingDelegateBanner delegates={waitingDelegates} onOpen={actions.openDelegate} />}
      {trailingErrors.length > 0 && trailingErrors.map((each) => entry(each, false))}
      {made.length > 0 && <StepFiles files={made} root={root} fileVersions={fileVersions} stepTimes={madeTimes} onOpenFile={onOpenMedia} />}
      {final.length > 0 ? (
        <FinalResponse
          items={final as (ChatItem & { kind: "agent" | "plan" })[]}
          latest={isLatestAnswered}
          usage={turnUsage(footer)}
          other={(each) => entry(each)}
          root={root}
          onFile={onOpenFile}
          fileLinks={fileLinks}
          onBranch={busy ? undefined : () => actions.branch(final.at(-1) && !Array.isArray(final.at(-1)) ? (final.at(-1) as ChatItem).id : turn.user!.id)}
        >
          {footer.map((each) => entry(each))}
        </FinalResponse>
      ) : (
        footer.map((each) => entry(each))
      )}
    </article>
  );
}, areTurnPropsEqual);

/** Between-turn divider marking where the chat switched to another agent CLI. */
const SwitchedDivider = memo(function SwitchedDivider({ item, agents }: { item: ChatItem & { kind: "switched" }; agents: ChatState["agents"] }) {
  const titleOf = (name: string) => agents.find((each) => each.name === name)?.title ?? name;
  const to = titleOf(item.agent);
  const from = titleOf(item.from);
  const label = t("chat.switched", { agent: to });
  const detail = `${from} → ${to} · ${formatMessageTime(item.at)}`;
  return (
    <div className="chat-switch-divider" role="separator" aria-label={label} title={detail}>
      <span className="chat-switch-divider-label">
        <ArrowLeftRight size="xs" aria-hidden="true" />
        <span>{label}</span>
      </span>
    </div>
  );
});

/** What a chat went back from (`chat_edit`), folded where it went back: the messages and replies it had. */
const Earlier = memo(function Earlier({ said, root }: { said: (ChatItem & { kind: "user" | "agent" })[]; root: string }) {
  // Omit failed/stopped attempts that never produced an assistant reply so retrying a quota or network error stays clean.
  if (!said.some((item) => item.kind === "agent")) return null;
  return (
    <LazyDetails
      className="work-activity chat-earlier"
      summary={
        <summary className="work-summary">
          <span>{t("chat.earlier")}</span>
          <ChevronRight className="work-chevron" size="sm" />
        </summary>
      }
    >
      {() => (
        <div className="work-items chat-earlier-items">
          {said.map((item) =>
            item.kind === "user" ? (
              <div key={item.id} className="user-input">
                <div className="user-message">{item.text}</div>
              </div>
            ) : (
              <div key={item.id} className="assistant-message">
                <Markdown text={item.text} root={root} directives />
              </div>
            ),
          )}
        </div>
      )}
    </LazyDetails>
  );
});

/** What a turn's agent read and wrote, for its time's tip: kept off the transcript, as OhMyGame shows none. */
function turnUsage(entries: Entry[]): string | undefined {
  const usage = entries.find((entry): entry is ChatItem & { kind: "usage" } => !Array.isArray(entry) && entry.kind === "usage")?.usage;
  return usage && t("chat.usageTurn", { input: tokenCount(usage.input + usage.cacheRead + usage.cacheWrite), output: tokenCount(usage.output) });
}

/** The answer a turn ended with, its changes, and OhMyGame's footer: copy it, branch from it, and when it came. */
/** `other` draws what isn't a reply: the plan a turn proposed. The chat's latest answer keeps its buttons in sight. */
function FinalResponse({ items, latest, usage, other, root, onFile, fileLinks, onBranch, children }: { items: (ChatItem & { kind: "agent" | "plan" })[]; latest: boolean; usage?: string; other: (item: ChatItem) => ReactNode; root: string; onFile?: (file: string) => void; fileLinks?: ProjectFileLinkController; onBranch?: () => void; children: ReactNode }) {
  const { copied, copy } = useCopied();
  const text = items.map((item) => (item.kind === "agent" ? stripChatDirectives(item.text) : item.text)).filter(Boolean).join("\n\n");
  const at = items.at(-1)!.at;
  return (
    <div className={`assistant-response${latest ? " assistant-response-latest" : ""}`}>
      {items.map((item) =>
        item.kind === "agent" ? (
          <div key={item.id} className="assistant-message">
            <Markdown text={item.text} root={root} onFile={onFile} fileLinks={fileLinks} directives />
          </div>
        ) : (
          other(item)
        ),
      )}
      {children}
      <div className="assistant-response-footer">
        <button
          type="button"
          className={copied ? "is-copied" : undefined}
          aria-label={copied ? t("common.copied") : t("chat.copyResponse")}
          title={copied ? t("common.copied") : t("common.copy")}
          onClick={() => void copy(text)}
        >
          {copied ? <Check size="sm" /> : <Copy size="sm" />}
        </button>
        <button type="button" aria-label={t("chat.branch")} title={t("chat.branch")} disabled={!onBranch} onClick={onBranch}>
          <GitBranch size="sm" />
        </button>
        <time dateTime={at} title={usage}>{formatMessageTime(at)}</time>
      </div>
    </div>
  );
}

type Entry = ChatItem | Tool[];

type ChatTurn = {
  user?: ChatItem & { kind: "user" };
  entries: Entry[];
  rewound?: ChatItem & { kind: "rewound" };
  rewoundSaid?: (ChatItem & { kind: "user" | "agent" })[];
  switched?: ChatItem & { kind: "switched" };
};

/** The chat by turns: each message the person sent, with what came after it; mid-turn steered messages stay inside their active turn, while rewinds and agent switches sit between turns. */
function turnsOf(entries: Entry[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const item of entries) {
    if (!Array.isArray(item) && item.kind === "user" && !item.steered) turns.push({ user: item, entries: [] });
    else if (!Array.isArray(item) && item.kind === "rewound") turns.push({ rewound: item, entries: [] });
    else if (!Array.isArray(item) && item.kind === "switched") turns.push({ switched: item, entries: [] });
    else if (turns.length) turns.at(-1)!.entries.push(item);
    else turns.push({ entries: [item] });
  }
  return turns;
}

export type WorkSegment =
  | { kind: "work"; entries: Entry[] }
  | { kind: "steered"; item: ChatItem & { kind: "user" } };

/** Splits finished-turn prior work at mid-turn steered user messages so they stay visible outside collapsed work details. */
export function splitWorkBySteered(entries: Entry[]): WorkSegment[] {
  const segments: WorkSegment[] = [];
  let current: Entry[] = [];
  for (const item of entries) {
    if (!Array.isArray(item) && item.kind === "user" && item.steered) {
      if (current.length) {
        segments.push({ kind: "work", entries: current });
        current = [];
      }
      segments.push({ kind: "steered", item });
    } else {
      current.push(item);
    }
  }
  if (current.length) segments.push({ kind: "work", entries: current });
  return segments;
}

/** As OhMyGame's turn: the work (steps, words on the way, questions), the answer it ended with (and its plan), then its changes, saved skills, and usage. */
export function splitTurn(entries: Entry[]): { work: Entry[]; final: Entry[]; footer: Entry[] } {
  // Ignore historical whitespace-only agent records so empty turns keep work visible without orphaned response actions.
  const visible = entries.filter((entry) => Array.isArray(entry) || entry.kind !== "agent" || Boolean(entry.text.trim()));
  let end = visible.length;
  while (end > 0 && !Array.isArray(visible[end - 1]) && ["changes", "usage", "skill"].includes((visible[end - 1] as ChatItem).kind)) end--;
  let start = end;
  // A plan proposed in plan mode shows with the answer, not folded into the work.
  while (start > 0 && !Array.isArray(visible[start - 1]) && ["agent", "plan"].includes((visible[start - 1] as ChatItem).kind)) start--;
  return { work: visible.slice(0, start), final: visible.slice(start, end), footer: visible.slice(end) };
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
export function Event({ icon: Icon, text, muted = false, error = false, wrap = false }: { icon: IconComponent; text: string; muted?: boolean; error?: boolean; wrap?: boolean }) {
  return (
    <div className={`timeline-event${muted ? " timeline-event-muted" : ""}${error ? " timeline-event-error" : ""}${wrap ? " timeline-event-wrap" : ""}`} title={wrap ? undefined : text}>
      <Icon size="sm" aria-hidden="true" />
      <span className="approval-outcome">{text}</span>
    </div>
  );
}

/** "Saved the Skill level-tips": the Skill a turn asked to save one wrote; View opens it, Studio polishes it independently, and it can go to every project. */
function SkillSaved({ item, root }: { item: ChatItem & { kind: "skill" }; root: string }) {
  const local = useCanManageHost();
  const [moved, setMoved] = useState(false);
  const [working, setWorking] = useState<"share" | "studio">();
  const [error, setError] = useState<string>();
  const view = () => navigate(`/skills?${new URLSearchParams({ name: item.name, ...(moved ? { scope: "global" } : { scope: "project", root }) })}`);
  const share = async () => {
    setWorking("share");
    setError(undefined);
    try {
      await projectClient(root).run("skill_move", { name: item.name, to: "global" }, { yes: true });
      setMoved(true);
    } catch (cause) {
      setError(callFailure(cause).message);
    }
    setWorking(undefined);
  };
  const openStudio = async () => {
    setWorking("studio");
    setError(undefined);
    try {
      const result = await projectClient(root).run("skill_studio", {
        name: item.name,
        scope: moved ? "global" : "project",
        action: moved ? "move" : "copy",
      });
      const data = result.data as { projectName: string };
      await refreshProjects();
      navigate(projectPath({ name: data.projectName }));
    } catch (cause) {
      setError(callFailure(cause).message);
      setWorking(undefined);
    }
  };
  return (
    <div className="chat-skill-saved">
      <div className="chat-skill-saved-head">
        <SkillMark size="sm" aria-hidden="true" />
        <div className="chat-skill-saved-copy">
          <span className="chat-skill-saved-title">{t(moved ? "chat.skillShared" : item.updated ? "chat.skillUpdated" : "chat.skillSaved", { name: item.name })}</span>
          {item.description ? <span className="chat-skill-saved-description">{item.description}</span> : null}
        </div>
      </div>
      <div className="chat-skill-actions">
        {local ? (
          <Button size="sm" variant="ghost" disabled={working !== undefined} onClick={() => void openStudio()}>
            {t("chat.skillPolish")}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={view}>
          {t("chat.skillView")}
        </Button>
        {!moved && local ? (
          <Button size="sm" variant="ghost" disabled={working !== undefined} onClick={() => void share()}>
            {t("chat.skillShare")}
          </Button>
        ) : null}
      </div>
      {error ? <p className="chat-skill-error timeline-event-error">{error}</p> : null}
    </div>
  );
}

type Changes = ChatItem & { kind: "changes" };

const callFailure = (cause: unknown) => (cause as { body?: { code?: string; message?: string } }).body ?? { message: cause instanceof Error ? cause.message : String(cause) };

/** Scrolls the chat so `element`, opened at the bottom, isn't clipped below the scrollable viewport. */
function revealAboveComposer(element: Element | null | undefined) {
  const body = element?.closest(".agent-body");
  if (!element || !body) return;
  const hidden = element.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom + 8;
  if (hidden > 0) body.scrollTop += hidden;
}

/** What a turn changed in the project's files, under its answer, with Undo and Reapply (OhMyGame's turn changes). */
function TurnChanges({ item, root, busy, onUndo, onDiff, onOpenFile }: { item: Changes; root: string; busy: boolean; onUndo: ChatState["undo"]; onDiff: ChatState["diff"]; onOpenFile?: (file: string) => void }) {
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
        <ChangeCounts added={item.added} removed={item.removed} />
        {item.undone ? <span className="turn-changes-badge">{item.kept ? t("chat.changes.partlyUndone") : t("chat.changes.undone")}</span> : null}
        <ChevronRight className={`turn-change-chevron${open ? " is-open" : ""}`} size="sm" aria-hidden="true" />
      </button>
      {open ? (
        <div>
          <ul className="turn-changes-list">
            {item.files.map((file) => (
              <ChangedFile key={file.path} item={item.id} checkpoint={item.checkpoint} root={root} file={file} load={onDiff} onOpenFile={onOpenFile} />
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
                <Button size="sm" variant="primary" disabled={disabled} onClick={() => void run(conflict.direction, "keep")}>
                  {t("chat.changes.keep")}
                </Button>
                <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void run(conflict.direction, "overwrite")}>
                  {t("chat.changes.overwrite")}
                </Button>
                <Button size="sm" variant="ghost" disabled={working} onClick={() => setConflict(undefined)}>
                  {t("common.cancel")}
                </Button>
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

const sizeOf = (bytes: number | undefined) => (bytes === undefined ? "—" : formatBytes(bytes));

/** Compact display for a moved file: `dir/{old → new}` when the parent folder stayed the same, else `from → to`. */
function formatRename(from: string, to: string): string {
  const slashFrom = from.lastIndexOf("/");
  const slashTo = to.lastIndexOf("/");
  const dirFrom = slashFrom >= 0 ? from.slice(0, slashFrom) : "";
  const dirTo = slashTo >= 0 ? to.slice(0, slashTo) : "";
  if (dirFrom === dirTo) return dirFrom ? `${dirFrom}/{${from.slice(slashFrom + 1)} → ${to.slice(slashTo + 1)}}` : `${from} → ${to}`;
  return `${from} → ${to}`;
}

type ChangeEntry = Changes["files"][number];
const AUDIO = /\.(?:mp3|wav|ogg|m4a)$/i;
const CHECKPOINT_PICTURE = /\.(?:png|jpe?g|webp|gif)$/i;
const PICTURE = /\.(?:png|jpe?g|webp|gif|svg)$/i;
const VIDEO = /\.(?:mp4|webm|mov)$/i;
const MODEL = /\.(?:glb|gltf)$/i;
type PreviewMediaKind = "audio" | "image" | "video";
const previewMediaKind = (file: string): PreviewMediaKind | undefined => (AUDIO.test(file) ? "audio" : CHECKPOINT_PICTURE.test(file) ? "image" : VIDEO.test(file) ? "video" : undefined);

/** Inline diff video player: shows a bounded poster when idle and only mounts a live `<video>` on play. */
function DiffVideoPreview({ src }: { src: string }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playingSrc, setPlayingSrc] = useState<string>();
  const playing = playingSrc === src;
  const thumb = useMediaThumbnail(stageRef, src, "video", { rootMargin: "160px", active: !playing });
  useVideoLifecycle(videoRef, playing ? src : undefined);
  useForegroundVideo(playing);

  return (
    <div ref={stageRef} className="turn-change-video-stage">
      {playing ? (
        <video
          key={src}
          ref={videoRef}
          className="turn-change-video"
          src={src}
          poster={thumb.src}
          controls
          autoPlay
          playsInline
          preload="metadata"
          onEnded={() => setPlayingSrc(undefined)}
        />
      ) : (
        <>
          {thumb.src ? (
            <img className="turn-change-video" src={thumb.src} alt="" draggable={false} decoding="async" />
          ) : (
            <Film size={24} className="canvas-video-mark" aria-hidden="true" />
          )}
          <button
            type="button"
            className="canvas-video-play"
            aria-label={t("assets.play")}
            title={t("assets.play")}
            onClick={() => setPlayingSrc(src)}
          >
            <Play size="md" aria-hidden="true" />
          </button>
        </>
      )}
    </div>
  );
}

/** Inline preview for added, removed, modified, or moved audio/image/video files from their kept checkpoint objects. */
function MediaDiffPreview({ root, checkpoint, path, diff, kind }: { root: string; checkpoint: string; path: string; diff: FileDiff; kind: PreviewMediaKind }) {
  const name = path.split("/").at(-1) ?? path;
  const render = (side: "before" | "after") => {
    const src = fileUrl(root, path, { id: checkpoint, side });
    if (kind === "audio") return <AudioPlayer className="turn-change-audio" variant="card" src={src} fileName={name} fileBytes={diff.bytes[side]} />;
    if (kind === "video") return <DiffVideoPreview src={src} />;
    return <img className="turn-change-image" src={src} alt={name} loading="lazy" />;
  };
  const hasBefore = (diff.bytes.before ?? 0) > 0;
  const hasAfter = (diff.bytes.after ?? 0) > 0;
  if (hasBefore && hasAfter && diff.change === "modified") {
    return (
      <div className={`turn-change-media turn-change-media-pair turn-change-media-${kind}`}>
        <div className="turn-change-media-slot">
          <span className="turn-change-media-label">
            {t("chat.changes.before")} · {sizeOf(diff.bytes.before)}
          </span>
          {render("before")}
        </div>
        <div className="turn-change-media-slot">
          <span className="turn-change-media-label">
            {t("chat.changes.after")} · {sizeOf(diff.bytes.after)}
          </span>
          {render("after")}
        </div>
      </div>
    );
  }
  const side: "before" | "after" = hasAfter ? "after" : "before";
  const bytes = hasAfter ? diff.bytes.after : diff.bytes.before;
  const label = hasAfter ? sizeOf(bytes) : `${t(diff.change === "removed" ? "chat.changes.beforeDeleted" : "chat.changes.before")} · ${sizeOf(bytes)}`;
  return (
    <div className={`turn-change-media turn-change-media-${kind}`}>
      <div className="turn-change-media-slot">
        <span className="turn-change-media-label">{label}</span>
        {render(side)}
      </div>
    </div>
  );
}

/** A file the turn changed; opening it shows what the turn did to it, line by line, as OhMyGame's. */
function ChangedFile({ item, checkpoint, root, file, load, onOpenFile }: { item: string; checkpoint: string; root: string; file: ChangeEntry; load: ChatState["diff"]; onOpenFile?: (file: string) => void }) {
  const { path, change, from } = file;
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
  const loaded = diff && !("failed" in diff) ? diff : undefined;
  const added = loaded?.hunks ? loaded.added : file.added;
  const removed = loaded?.hunks ? loaded.removed : file.removed;
  const isBinary = Boolean(loaded?.binary ?? file.binary);
  const isLarge = Boolean(loaded?.large ?? file.large);
  const bytes = loaded?.bytes ?? file.bytes;
  const label = change === "renamed" && from ? formatRename(from, path) : path;
  const icon =
    change === "added" ? (
      <FilePlus size="xs" className="turn-change-icon-added" aria-hidden="true" />
    ) : change === "removed" ? (
      <Trash2 size="xs" className="turn-change-icon-removed" aria-hidden="true" />
    ) : change === "renamed" ? (
      <ArrowRight size="xs" className="turn-change-icon-renamed" aria-hidden="true" />
    ) : (
      <Pencil size="xs" aria-hidden="true" />
    );
  const meta = () => {
    if (change === "renamed") {
      return <span className="turn-change-kind">{bytes?.after !== undefined ? sizeOf(bytes.after) : t("chat.changes.kind.renamed")}</span>;
    }
    if (!isBinary && !isLarge && (added || removed)) return <ChangeCounts added={added} removed={removed} />;
    if ((isBinary || isLarge) && bytes) {
      if (change === "added" && bytes.after !== undefined) return <ChangeCounts added={sizeOf(bytes.after)} />;
      if (change === "removed" && bytes.before !== undefined) return <ChangeCounts removed={sizeOf(bytes.before)} />;
      if (bytes.before !== undefined && bytes.after !== undefined) return <span className="turn-change-kind">{`${sizeOf(bytes.before)} → ${sizeOf(bytes.after)}`}</span>;
    }
    return <span className="turn-change-kind">{t(`chat.changes.kind.${change}`)}</span>;
  };
  const body = () => {
    if (!diff) return <p className="turn-changes-note">{t("chat.changes.loadingFile")}</p>;
    if ("failed" in diff)
      return (
        <p className="turn-changes-error" role="alert">
          {diff.failed}
        </p>
      );
    const media = previewMediaKind(path);
    const hasMedia = media && ((diff.bytes.before ?? 0) > 0 || (diff.bytes.after ?? 0) > 0);
    if (diff.change === "renamed" && diff.from) {
      return (
        <>
          <p className="turn-changes-note">{t("chat.changes.renamed", { from: diff.from })}</p>
          {hasMedia ? <MediaDiffPreview root={root} checkpoint={checkpoint} path={path} diff={diff} kind={media} /> : null}
        </>
      );
    }
    if (hasMedia) return <MediaDiffPreview root={root} checkpoint={checkpoint} path={path} diff={diff} kind={media} />;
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
      <div className="turn-change-head">
        <button className="turn-change-row" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="turn-change-path">
            {icon}
            <span title={label}>{label}</span>
          </span>
          {meta()}
          <ChevronRight className={`turn-change-chevron${open ? " is-open" : ""}`} size="xs" aria-hidden="true" />
        </button>
        {onOpenFile && file.change !== "removed" ? (
          <button
            type="button"
            className="turn-change-open"
            title={t("chat.openFile", { name: path.split("/").at(-1) ?? path })}
            aria-label={t("chat.openFile", { name: path.split("/").at(-1) ?? path })}
            onClick={() => onOpenFile(path)}
          >
            <ExternalLink size="xs" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {open ? body() : null}
    </li>
  );
}

/** Formats a step line so file basenames stay sharp while long directories truncate quietly. */
function StepLabel({ label, parts, count = 1, active = false }: { label: string; parts?: StepParts; count?: number; active?: boolean }) {
  return (
    <span className={`tool-label${parts || count > 1 ? " tool-label-structured" : ""}`} title={label}>
      {parts ? (
        <>
          {parts.before ? (active ? <Shimmer text={parts.before} className="tool-verb" /> : <span className="tool-verb">{parts.before}</span>) : null}
          <span className="tool-target-name">{parts.name}</span>
          {parts.dir ? <span className="tool-target-dir">{parts.dir}</span> : null}
          {parts.after ? <span className="tool-verb">{parts.after}</span> : null}
        </>
      ) : count > 1 ? (
        <span className="tool-label-text">{label}</span>
      ) : active ? (
        <Shimmer text={label} />
      ) : (
        label
      )}
      {count > 1 ? <span className="tool-count">×{count}</span> : null}
    </span>
  );
}

/** Compact alert strip(s) for delegated worker chats waiting on human input. */
function WaitingDelegateBanner({ delegates, onOpen }: { delegates: Tool[]; onOpen: (delegate: ChatDelegateRef) => void }) {
  return (
    <div className="helper-waiting-banner" role="status">
      {delegates.map((step) => {
        const delegate = step.step!.helper!.delegate!;
        return (
          <button key={step.id} type="button" className="helper-waiting-strip" onClick={() => onOpen(delegate)}>
            <span className="helper-waiting-dot" aria-hidden="true" />
            <span className="helper-waiting-text">
              {t("steps.delegateNeedsInput", {
                project: delegate.projectName || delegate.agent,
                detail: step.helperProgress?.activityTitle || step.step?.target || "",
              })}
            </span>
            <span className="helper-waiting-link">
              {t("steps.delegateOpen")}
              <ExternalLink size="xs" aria-hidden="true" />
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Inline subagent ("helper") cluster: single aligned 13px header icon with a borderless native tree on expand. */
export function HelperGroup({
  helpers,
  live = false,
  root,
  fileVersions,
  onOpenFile,
  onOpenMedia,
  fileLinks,
  onOpenDelegate,
  onStopDelegate,
}: {
  helpers: Tool[];
  live?: boolean;
  root: string;
  fileVersions?: ReadonlyMap<string, string>;
  onOpenFile?: (file: string) => void;
  onOpenMedia?: (file: string) => void;
  fileLinks?: ProjectFileLinkController;
  onOpenDelegate?: (delegate: ChatDelegateRef) => void;
  onStopDelegate?: (jobId: string) => void;
}) {
  const allLaunch = helpers.every(isLaunchHelper);
  const running = helpers.filter((step) => step.status === "running");
  const waitingCount = running.filter((step) => step.helperProgress?.state === "waiting").length;
  const failedCount = helpers.filter((step) => step.status === "failed").length;
  const activeDelegateJobs = running
    .map((step) => step.step?.helper?.delegate?.jobId)
    .filter((jobId): jobId is string => Boolean(jobId));
  const anyRunning = running.length > 0;
  const runningAllLaunch = anyRunning && running.every(isLaunchHelper);
  const userToggled = useRef(false);
  const [open, setOpen] = useState(() => !allLaunch && helpers.length > 1 && (!live || anyRunning));
  useEffect(() => {
    if (userToggled.current || allLaunch || helpers.length <= 1) return;
    if (live) setOpen(anyRunning);
  }, [allLaunch, helpers.length, live, anyRunning]);
  const { files: made, times: madeTimes } = collectStepFiles(helpers);
  const toggle = () => {
    userToggled.current = true;
    setOpen((prev) => !prev);
  };

  // Single helper (tracked or launch-only): borderless single line matching OhMyGame's native step rows.
  if (helpers.length === 1) {
    return (
      <>
        <div className="helper-single">
          <HelperRow helper={helpers[0]!} root={root} onOpenFile={onOpenFile} fileLinks={fileLinks} onOpenDelegate={onOpenDelegate} onStopDelegate={onStopDelegate} />
        </div>
        {live && made.length > 0 && <StepFiles files={made} root={root} fileVersions={fileVersions} stepTimes={madeTimes} onOpenFile={onOpenMedia ?? onOpenFile} />}
      </>
    );
  }

  // Multiple helpers: single aligned 13px icon + concise label + borderless native tree (launch-only stays collapsed with Rocket).
  const headerLabel = anyRunning
    ? runningAllLaunch
      ? t(running.length === 1 ? "steps.helpersStartingOne" : "steps.helpersStarting", { count: running.length })
      : t(running.length === 1 ? "steps.helpersRunningOne" : "steps.helpersRunning", { count: running.length })
    : stepsSummary(helpers);
  const GroupIcon = (anyRunning ? runningAllLaunch : allLaunch) ? Rocket : UsersGroupRounded;

  return (
    <>
      <div className="helper-group">
        <div className="helper-group-row">
          <button type="button" className="helper-group-head" aria-expanded={open} onClick={toggle}>
            <GroupIcon size={13} className={`helper-group-icon${!anyRunning && failedCount > 0 ? " is-failed" : ""}`} aria-hidden="true" />
            <span className="helper-group-label">
              <Shimmer text={headerLabel} active={anyRunning} title={headerLabel} />
            </span>
            {waitingCount > 0 ? (
              <span className="helper-group-waiting">· {t("steps.helpersWaiting", { count: waitingCount })}</span>
            ) : null}
            {!open && anyRunning && failedCount > 0 ? (
              <span className="helper-group-failed">· {t("steps.summary.helpersFailed", { count: failedCount })}</span>
            ) : null}
            <ChevronRight size="sm" className={`helper-group-chevron${open ? " is-open" : ""}`} aria-hidden="true" />
          </button>
          {activeDelegateJobs.length > 1 && onStopDelegate ? (
            <button
              type="button"
              className="helper-row-action is-danger"
              onClick={() => {
                for (const jobId of activeDelegateJobs) onStopDelegate(jobId);
              }}
            >
              {t("steps.delegateStopAll")}
            </button>
          ) : null}
        </div>
        {open && (
          <div className="helper-tree">
            {helpers.map((helper) => (
              <HelperRow key={helper.id} helper={helper} grouped root={root} onOpenFile={onOpenFile} fileLinks={fileLinks} onOpenDelegate={onOpenDelegate} onStopDelegate={onStopDelegate} />
            ))}
          </div>
        )}
      </div>
      {live && made.length > 0 && <StepFiles files={made} root={root} fileVersions={fileVersions} stepTimes={madeTimes} onOpenFile={onOpenMedia ?? onOpenFile} />}
    </>
  );
}

/** One borderless helper row: 13px monochrome semantic icon, concise task title, quiet sub-line activity while running, and expandable details. */
export function HelperRow({
  helper,
  grouped = false,
  root,
  onOpenFile,
  fileLinks,
  onOpenDelegate,
  onStopDelegate,
}: {
  helper: Tool;
  grouped?: boolean;
  root: string;
  onOpenFile?: (file: string) => void;
  fileLinks?: ProjectFileLinkController;
  onOpenDelegate?: (delegate: ChatDelegateRef) => void;
  onStopDelegate?: (jobId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { copied, copy } = useCopied();
  const step = helper.step;
  const delegate = step?.helper?.delegate;
  const launchOnly = isLaunchHelper(helper);
  const outcome = step?.helper?.outcome;
  const Icon = helperIcon(step);
  const running = helper.status === "running";
  const waiting = running && helper.helperProgress?.state === "waiting";
  const confirmedDone = helper.status === "done" && !launchOnly && outcome !== "unknown";
  const target = step?.target?.trim();
  const title = launchOnly && !grouped ? stepLine(helper).label : target || stepLine(helper).label;
  const activity = !launchOnly && running ? helperActivityLabel(helper) : undefined;
  const recent = launchOnly ? [] : (helper.helperProgress?.recent ?? []);
  const delegateMeta = delegate
    ? [delegate.projectName, delegate.agent, delegate.model].filter(Boolean).join(" · ")
    : undefined;
  const subline = running
    ? [delegate ? [delegate.projectName, delegate.agent].filter(Boolean).join(" · ") : undefined, activity].filter(Boolean).join(" · ") || undefined
    : !launchOnly && helper.status === "done" && outcome === "unknown"
      ? [delegateMeta, t("steps.target.helperBackground.without")].filter(Boolean).join(" · ")
      : helper.status === "failed" && outcome === "interrupted" && Boolean(target)
        ? [delegateMeta, t("steps.target.helperStopped.without")].filter(Boolean).join(" · ")
        : delegateMeta;
  const hasBody = recent.length > 0 || Boolean(helper.detail);
  const stateClass = helper.status === "failed" ? "is-failed" : waiting ? "is-waiting" : running ? "is-running" : "is-done";
  const statusMark = helper.status === "failed" ? <X size="xs" /> : waiting ? <span className="helper-waiting-dot" aria-hidden="true" /> : running ? <Spinner size="xs" /> : confirmedDone ? <Check size="xs" /> : null;

  const content = (
    <span className="helper-row-inner">
      <span className="helper-row-head">
        <Icon size={13} className="helper-row-icon" aria-hidden="true" />
        <span className="helper-row-title" title={title}>{title}</span>
        {hasBody ? <ChevronRight size="xs" className={`helper-row-chevron${expanded ? " is-open" : ""}`} aria-hidden="true" /> : null}
        {statusMark ? (
          <span className="helper-row-status" aria-label={waiting ? "waiting" : helper.status}>
            {statusMark}
          </span>
        ) : null}
      </span>
      {subline ? (
        <span className="helper-row-activity" title={subline}>
          {running && !waiting ? <Shimmer text={subline} /> : subline}
        </span>
      ) : null}
    </span>
  );

  return (
    <div className={`helper-row ${stateClass}`}>
      <div className="helper-row-wrap">
        {hasBody ? (
          <button type="button" className="helper-row-trigger" aria-expanded={expanded} onClick={() => setExpanded((prev) => !prev)}>
            {content}
          </button>
        ) : (
          <div className="helper-row-static">{content}</div>
        )}
        {delegate && (onOpenDelegate || (running && delegate.jobId && onStopDelegate)) ? (
          <span className="helper-row-actions">
            {onOpenDelegate ? (
              <button
                type="button"
                className={`helper-row-action${waiting ? " is-waiting" : ""}`}
                onClick={() => onOpenDelegate(delegate)}
                title={t("steps.delegateOpen")}
              >
                <span>{t(waiting ? "steps.delegateReview" : "steps.delegateOpen")}</span>
                <ExternalLink size="xs" aria-hidden="true" />
              </button>
            ) : null}
            {running && delegate.jobId && onStopDelegate ? (
              <button
                type="button"
                className="helper-row-action is-danger"
                onClick={() => onStopDelegate(delegate.jobId!)}
                title={t("steps.delegateStop")}
                aria-label={t("steps.delegateStop")}
              >
                {t("steps.delegateStop")}
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      {hasBody && expanded ? (
        <div className="helper-row-body">
          {recent.length > 0 ? (
            <ul className="helper-recent-steps">
              {recent.map((each, idx) => {
                const sub = each.step
                  ? stepLine({ id: `${helper.id}-sub-${idx}`, at: helper.at, kind: "tool", title: each.title, status: each.status, step: each.step })
                  : { icon: Terminal, label: each.title };
                const SubIcon = sub.icon;
                return (
                  <li key={`${idx}-${each.title}`} className={`is-${each.status}`}>
                    <SubIcon size={12} aria-hidden="true" />
                    <span title={sub.label}>{sub.label}</span>
                    <span className="helper-recent-status" aria-hidden="true">
                      {each.status === "running" ? <Spinner size="xs" /> : each.status === "failed" ? <X size="xs" /> : <Check size="xs" />}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {helper.detail ? (
            <div className="helper-detail-markdown">
              <button
                type="button"
                className={`tool-details-copy${copied ? " is-copied" : ""}`}
                aria-label={t(copied ? "common.copied" : "common.copy")}
                title={t(copied ? "common.copied" : "common.copy")}
                onClick={() => void copy(helper.detail!)}
              >
                {copied ? <Check size="xs" /> : <Copy size="xs" />}
              </button>
              <Markdown
                text={helper.detail}
                root={delegate?.project ?? root}
                onFile={delegate ? undefined : onOpenFile}
                fileLinks={delegate ? undefined : fileLinks}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Tool calls in a row, folded into one stable line (morphing smoothly with "Thinking" while live) so expanded turns stay scannable. */
function Steps({ steps: rawSteps, live = false, latest = false, thinking = false, root, fileVersions, onOpenFile, onOpenMedia }: { steps: Tool[]; live?: boolean; latest?: boolean; thinking?: boolean; root: string; fileVersions?: ReadonlyMap<string, string>; onOpenFile?: (file: string) => void; onOpenMedia?: (file: string) => void }) {
  const steps = foldGenerationWaits(rawSteps);
  const merged = coalesceSteps(steps);
  const running = runningStepsSummary(steps);
  // On the active frontier: show the running step(s), or briefly keep the just-finished step visible so fast tools don't
  // vanish in one frame, then morph into "Thinking" after silence (`thinking`). Once the phase ends, show the group summary.
  const shown = running ?? (latest && !thinking ? stepLine(steps.at(-1)!) : undefined);
  const showThinking = !running && thinking;
  const label = showThinking ? t("chat.thinking") : shown?.label ?? stepsSummary(steps);
  const Icon = shown?.icon ?? stepLine(steps.at(-1)!).icon;
  const { files: made, times: madeTimes } = collectStepFiles(rawSteps);
  const renderRows = () =>
    merged.map(({ step, count }) => {
      const { icon: StepIcon, label: line, parts } = stepLine(step);
      const expandable = hasStepDetails(step, Boolean(onOpenFile), Boolean(root));
      const row = (
        <div className={`tool-activity tool-row timeline-activity tool-${step.status === "done" ? "completed" : step.status === "running" ? "inProgress" : "failed"}${expandable ? " tool-row-expandable" : ""}`}>
          <StepIcon size={13} aria-hidden="true" />
          <StepLabel label={line} parts={parts} count={count} active={step.status === "running"} />
          {expandable ? <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" /> : null}
          <span className="tool-result" aria-label={step.status}>
            {step.status === "failed" ? <X size="xs" /> : step.status === "running" ? <Spinner size="xs" /> : null}
          </span>
        </div>
      );
      return expandable ? (
        <LazyDetails key={step.id} className="tool-activity-details" summary={<summary>{row}</summary>}>
          {() => stepDetails(step, root, fileVersions, onOpenFile)}
        </LazyDetails>
      ) : (
        <div key={step.id}>{row}</div>
      );
    });
  return (
    <>
      {/* A single finished non-live step lists directly without a redundant 1-item group wrapper. */}
      {!live && merged.length === 1 && !running ? (
        <div className="tool-flat-list">{renderRows()}</div>
      ) : (
        <LazyDetails
          className="tool-activity-group"
          summary={
            <summary className={`tool-group-summary${showThinking ? " tool-group-thinking" : ""}`}>
              {!showThinking && <Icon size={13} aria-hidden="true" />}
              <Shimmer
                text={showThinking ? label : shown?.parts ? [shown.parts.before, shown.parts.name, shown.parts.after].filter(Boolean).join(" ") : label}
                active={Boolean(running) || showThinking}
                role={showThinking ? "status" : undefined}
                className="tool-label"
                title={label}
              />
              <ChevronRight className="tool-group-chevron" size="sm" aria-hidden="true" />
            </summary>
          }
        >
          {() => <div className="tool-group-items">{renderRows()}</div>}
        </LazyDetails>
      )}
      {live && made.length > 0 && <StepFiles files={made} root={root} fileVersions={fileVersions} stepTimes={madeTimes} onOpenFile={onOpenMedia ?? onOpenFile} />}
    </>
  );
}

/** Whether `stepDetails` would render an expandable disclosure drawer for `step`. */
function hasStepDetails(step: Tool, hasOpenFile: boolean, hasRoot: boolean): boolean {
  if (step.detail || step.generation?.error?.provider) return true;
  const { action, target } = step.step ?? {};
  if (!target) return false;
  if (action === "command" || action === "web_search" || action === "helper" || action === "other") return true;
  if (action === "web_fetch") return /^https?:\/\//.test(target);
  const file = stepProjectFile(step.step);
  return Boolean(file && (hasOpenFile || (hasRoot && action === "read" && PICTURE.test(file))));
}

/** What a step did, as fits its kind: the command and its output, the file it worked on, the page or search, the entry. */
function stepDetails(step: Tool, root: string, fileVersions?: ReadonlyMap<string, string>, onOpenFile?: (file: string) => void): ReactNode {
  const { action, target, server, name } = step.step ?? {};
  // One path in the project: the file opens; outside-project paths without output need no empty disclosure drawer.
  const file = stepProjectFile(step.step);
  const readImage = root && action === "read" && file && PICTURE.test(file) ? file : undefined;
  const head =
    action === "command" && target ? (
      <pre className="tool-shell-command">
        <span className="tool-shell-prompt">$</span> {target}
      </pre>
    ) : file && onOpenFile ? (
      <button type="button" className="tool-detail-open" onClick={() => onOpenFile(file)}>
        {file}
      </button>
    ) : readImage ? (
      <span className="tool-detail-link">{readImage}</span>
    ) : action === "web_fetch" && target && /^https?:\/\//.test(target) ? (
      <WebLink className="tool-detail-link" href={target}>
        {target}
      </WebLink>
    ) : action === "web_search" && target ? (
      <div className="tool-detail-block">
        <span className="tool-detail-label">{t("chat.searchedFor")}</span>
        <span className="tool-detail-link">{target}</span>
      </div>
    ) : (action === "helper" || action === "other") && target ? (
      <span className="tool-detail-link">{target}</span>
    ) : action === "mcp" && server && name && step.detail ? (
      <span className="tool-detail-label">
        {server} · {name}
      </span>
    ) : null;
  const preview = readImage ? (
    <ToolDetailImage
      root={root}
      file={readImage}
      version={fileVersions?.get(readImage)}
      onOpen={onOpenFile ? () => onOpenFile(readImage) : undefined}
    />
  ) : null;
  const provider = step.generation?.error?.provider;
  const detail = provider ? [
    t("steps.generationModel", { model: provider.model }),
    step.detail,
    provider.code,
    provider.type,
    provider.requestId && t("steps.generationRequest", { id: provider.requestId }),
  ].filter(Boolean).join("\n") : step.detail;
  if (!head && !preview && !detail) return null;
  const copyable = action === "command" ? [target, detail].filter(Boolean).join("\n") : detail;
  return <ToolDetailsDrawer action={action} head={head} preview={preview} detail={detail} copyable={copyable} />;
}

/** Inline preview for an image read by a tool step; silently disappears if a temp file was removed since. */
function ToolDetailImage({ root, file, version, onOpen }: { root: string; file: string; version?: string; onOpen?: () => void }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const [pixelatedSrc, setPixelatedSrc] = useState<string>();
  const url = fileUrl(root, file, version);
  const name = file.split("/").at(-1) ?? file;
  const { onContextMenu, menu } = useImageContextMenu(url, name, { contained: true });
  if (failedUrl === url) return null;
  const image = (
    <img
      className={`tool-detail-image${pixelatedSrc === url ? " is-pixelated" : ""}`}
      src={url}
      alt={name}
      loading="lazy"
      decoding="async"
      onLoad={(event) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalWidth && Math.max(naturalWidth, naturalHeight) <= PIXEL_ART) setPixelatedSrc(url);
      }}
      onError={() => setFailedUrl(url)}
    />
  );
  return (
    <>
      {onOpen ? (
        <button type="button" className="tool-detail-image-open" aria-label={t("chat.openFile", { name })} onClick={onOpen} onContextMenu={onContextMenu}>
          {image}
        </button>
      ) : (
        <span className="tool-detail-image-frame" onContextMenu={onContextMenu}>
          {image}
        </span>
      )}
      {menu}
    </>
  );
}

function ToolDetailsDrawer({ action, head, preview, detail, copyable }: { action?: string; head: ReactNode; preview?: ReactNode; detail?: string; copyable?: string }) {
  const { copied, copy } = useCopied();
  return (
    <div className={`tool-details${action === "command" ? " tool-shell-details" : ""}`}>
      {copyable ? (
        <button
          type="button"
          className={`tool-details-copy${copied ? " is-copied" : ""}`}
          aria-label={t(copied ? "common.copied" : "common.copy")}
          title={t(copied ? "common.copied" : "common.copy")}
          onClick={() => void copy(copyable)}
        >
          {copied ? <Check size="xs" /> : <Copy size="xs" />}
        </button>
      ) : null}
      {head}
      {preview}
      {detail ? (
        <pre className={action === "command" ? "tool-shell-output" : undefined}>
          <PlainTextWithLinks text={detail} />
        </pre>
      ) : null}
    </div>
  );
}

/** Inline play/pause toggle overlaid on a 96×96 generated sound tile so short SFX preview right in the thread. */
function AudioArtifactTile({ url, name, onOpen }: { url: string; name: string; onOpen?: () => void }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const setAudioNode = useCallback((node: HTMLAudioElement | null) => {
    if (audioRef.current && audioRef.current !== node) releaseAudioElement(audioRef.current);
    audioRef.current = node;
  }, []);
  const [playing, setPlaying] = useState(false);
  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      claimAudioPlayback(audio);
      void audio.play().catch(() => {
        releaseAudioPlayback(audio);
        setPlaying(false);
      });
    } else {
      audio.pause();
    }
  };
  const open = () => {
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
      setPlaying(false);
    }
    onOpen?.();
  };
  const mark = <CategoryMark category="audio" size={20} />;
  return (
    <>
      <audio
        ref={setAudioNode}
        src={url}
        preload="none"
        onPlay={(event) => setPlaying(confirmAudioPlayback(event.currentTarget))}
        onEnded={(event) => {
          releaseAudioPlayback(event.currentTarget);
          setPlaying(false);
        }}
        onPause={(event) => {
          if (!event.currentTarget.paused) return;
          releaseAudioPlayback(event.currentTarget);
          setPlaying(false);
        }}
      />
      {onOpen ? (
        <button type="button" className="tool-artifact-open" aria-label={t("chat.openFile", { name })} onClick={open}>
          {mark}
        </button>
      ) : (
        mark
      )}
      <IconButton
        size="sm"
        className="asset-tile-action tool-artifact-play"
        label={t(playing ? "assets.pause" : "assets.play")}
        active={playing}
        onClick={toggle}
      >
        {playing ? <Pause size="xs" /> : <Play size="xs" />}
      </IconButton>
    </>
  );
}

/** Unique files made by `steps`, paired with each file's latest step timestamp for cache-busting fallback. */
function collectStepFiles(steps: Tool[]): { files: string[]; times: Map<string, string> } {
  const times = new Map<string, string>();
  const files: string[] = [];
  for (const step of steps) {
    for (const file of step.files ?? []) {
      if (!times.has(file)) files.push(file);
      times.set(file, step.at);
    }
  }
  return { files, times };
}

function ChatUserImage({ url, name, label, onOpen }: { url: string; name: string; label: string; onOpen?: () => void }) {
  const { onContextMenu, menu } = useImageContextMenu(url, name, { contained: true });
  return (
    <>
      {onOpen ? (
        <button type="button" className="user-message-image-open" aria-label={label} onClick={onOpen} onContextMenu={onContextMenu}>
          <img src={url} alt={label} loading="lazy" decoding="async" />
        </button>
      ) : (
        <img src={url} alt={label} loading="lazy" decoding="async" onContextMenu={onContextMenu} />
      )}
      {menu}
    </>
  );
}

/** One generated media tile in a chat turn, using bounded image/video thumbnails and versioned 3D stills. */
function StepFileTile({
  file,
  root,
  version,
  stepAt,
  onOpenFile,
}: {
  file: string;
  root: string;
  version?: string;
  stepAt?: string;
  onOpenFile?: (file: string) => void;
}) {
  const tileRef = useRef<HTMLDivElement>(null);
  const [failedUrl, setFailedUrl] = useState<string>();
  const [pixelatedSrc, setPixelatedSrc] = useState<string>();
  const name = file.split("/").at(-1) ?? file;
  const url = fileUrl(root, file, version);
  const isPicture = PICTURE.test(file);
  const isVideo = VIDEO.test(file);
  const isModel = MODEL.test(file);
  const isAudio = AUDIO.test(file);
  const wantsThumb = isPicture || isVideo;
  const thumb = useMediaThumbnail(tileRef, wantsThumb ? url : undefined, isVideo ? "video" : "image", {
    rootMargin: "160px",
    trackExit: true,
  });
  const imageMenu = useImageContextMenu(url, name, { disabled: !isPicture, contained: true });

  if (isPicture && (failedUrl === url || thumb.failed)) return null;
  if (isVideo && thumb.missing) return null;
  if (isAudio) {
    return (
      <div ref={tileRef} className="tool-artifact-tile">
        <AudioArtifactTile url={url} name={name} onOpen={onOpenFile ? () => onOpenFile(file) : undefined} />
      </div>
    );
  }
  const Kind = isModel ? Box : FileText;
  const videoFailed = isVideo && (failedUrl === url || thumb.failed);
  const tile = isPicture ? (
    thumb.src ? (
      <img
        src={thumb.src}
        alt={name}
        loading="lazy"
        decoding="async"
        className={pixelatedSrc === thumb.src ? "is-pixelated" : undefined}
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth && Math.max(naturalWidth, naturalHeight) <= PIXEL_ART) setPixelatedSrc(thumb.src);
        }}
        onError={() => setFailedUrl(url)}
      />
    ) : (
      <CategoryMark category="image" size={20} />
    )
  ) : isVideo ? (
    <>
      {thumb.src && failedUrl !== url ? (
        <img src={thumb.src} alt={name} className="is-cover" loading="lazy" decoding="async" onError={() => setFailedUrl(url)} />
      ) : videoFailed ? (
        <span className="tool-artifact-kind tool-artifact-kind-video">
          <Film size="lg" aria-hidden="true" />
          <span className="tool-artifact-name">{name}</span>
        </span>
      ) : (
        <span className="tool-artifact-kind tool-artifact-loading">
          <Film size="lg" aria-hidden="true" />
        </span>
      )}
      <span className="tool-artifact-badge" aria-hidden="true">
        <Play size="xs" />
      </span>
      {thumb.duration !== undefined && thumb.duration > 0 ? (
        <span className="tool-artifact-duration" aria-hidden="true">
          {formatDuration(thumb.duration)}
        </span>
      ) : null}
    </>
  ) : isModel && viewable(file) ? (
    <ModelStill url={url} version={version ?? stepAt ?? file} />
  ) : (
    <span className="tool-artifact-kind">
      <Kind size="lg" aria-hidden="true" />
      <span className="tool-artifact-name">{name}</span>
    </span>
  );
  return (
    <div ref={tileRef} className={`tool-artifact-tile${isPicture ? " tool-artifact-tile-image" : ""}`} onContextMenu={isPicture ? imageMenu.onContextMenu : undefined}>
      {onOpenFile ? (
        <button type="button" className="tool-artifact-open" aria-label={t("chat.openFile", { name })} onClick={() => onOpenFile(file)}>
          {tile}
        </button>
      ) : (
        tile
      )}
      {isPicture ? imageMenu.menu : null}
    </div>
  );
}

/** Files steps made, as square tiles of one size: a picture or video poster, a model still or sound matching Assets; each opens. */
function StepFiles({
  files,
  root,
  fileVersions,
  stepTimes,
  onOpenFile,
}: {
  files: string[];
  root: string;
  fileVersions?: ReadonlyMap<string, string>;
  stepTimes?: ReadonlyMap<string, string>;
  onOpenFile?: (file: string) => void;
}) {
  if (!files.length) return null;
  return (
    <div className="tool-artifact-strip">
      {files.map((file) => (
        <StepFileTile key={file} file={file} root={root} version={fileVersions?.get(file)} stepAt={stepTimes?.get(file)} onOpenFile={onOpenFile} />
      ))}
    </div>
  );
}

/** Strips duplicated leading "Retrying" / "Reconnecting..." prefixes already stated by `chat.modelRetrying`. */
function cleanRetryingDetail(text: string): string {
  return text.replace(/^(?:retrying|reconnecting\.{0,3})\s*:?\s*/i, "").trim() || text.trim();
}

export type TurnErrorCategory = "signedOut" | "limit" | "modelUnavailable" | "upstream" | "auth" | "network" | "context" | "failed";

export interface ParsedTurnError {
  category: TurnErrorCategory;
  status?: number;
  code?: string;
  badge?: string;
  cleanMessage?: string;
  prettyRaw: string;
}

/** Parses upstream JSON error payloads and classifies a failed chat turn into a clear recovery category. */
export function parseTurnError(item: Pick<ChatItem & { kind: "note" }, "text" | "about" | "diagnostics">): ParsedTurnError {
  const raw = (item.diagnostics?.detail ?? item.text ?? "").trim();
  const text = (item.text ?? "").trim();
  let status = item.diagnostics?.status;
  let code = item.diagnostics?.code;
  let cleanMessage: string | undefined;
  let prettyRaw = raw || text;

  const jsonStart = raw.indexOf("{");
  const jsonEnd = raw.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1)) as {
        status?: unknown;
        code?: unknown;
        type?: unknown;
        message?: unknown;
        error?: { code?: unknown; type?: unknown; message?: unknown };
      };
      const inner = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
      if (status === undefined && typeof parsed?.status === "number") status = parsed.status;
      if (!code && typeof inner?.code === "string" && inner.code.trim()) code = inner.code.trim();
      if (!code && typeof inner?.type === "string" && inner.type.trim() && inner.type !== "error") code = inner.type.trim();
      if (typeof inner?.message === "string" && inner.message.trim()) cleanMessage = inner.message.trim();
      prettyRaw = JSON.stringify(parsed, null, 2);
    } catch {
      // Fall back to plain text below.
    }
  }

  if (status === undefined) {
    const statusMatch = /\b(?:HTTP|status(?:[\s_-]*code)?)\s*[:=]?\s*([45]\d\d)\b/i.exec(text) ?? /^([45]\d\d)(?::|\s)/.exec(text);
    if (statusMatch) status = Number(statusMatch[1]);
  }
  if (!cleanMessage && text) {
    cleanMessage = text.replace(/\s+/g, " ").trim();
  }

  const combined = `${code ?? ""} ${text} ${raw}`;
  let category: TurnErrorCategory;
  if (item.about === "signedOut") {
    category = "signedOut";
  } else if (item.about === "limit") {
    category = "limit";
  } else if (code === "context_length_exceeded" || /context.?length|prompt is too long|too many tokens|maximum context/i.test(combined)) {
    category = "context";
  } else if (
    status === 422 ||
    status === 503 ||
    status === 529 ||
    code === "gateway_model_group_unavailable" ||
    code === "overloaded_error" ||
    /gateway_model_group_unavailable|model.+unavailable|at capacity|overloaded/i.test(combined)
  ) {
    category = "modelUnavailable";
  } else if (
    status === 401 ||
    code === "authentication_error" ||
    code === "invalid_api_key" ||
    /no api key|provider .+ is disabled|settings [›→] providers|invalid.?api.?key|\b401\b|unauthorized/i.test(combined)
  ) {
    category = "auth";
  } else if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    code === "EAI_AGAIN" ||
    code === "EHOSTUNREACH" ||
    /proxy|econnrefused|enotfound|etimedout|econnreset|network|fetch failed|unable to connect|socket hang up/i.test(combined)
  ) {
    category = "network";
  } else if (status !== undefined && status >= 500 && status < 600) {
    category = "upstream";
  } else {
    category = "failed";
  }

  const badge =
    status !== undefined
      ? `HTTP ${status}`
      : code && /^[A-Z0-9_]{3,32}$/.test(code)
        ? code
        : undefined;

  return { category, status, code, badge, cleanMessage, prettyRaw };
}

function diagnosticRows(diagnostics?: ChatErrorDiagnostics, parsed?: ParsedTurnError): [string, string, string][] {
  const rows: [string, string, string][] = [];
  const status = diagnostics?.status ?? parsed?.status;
  const code = diagnostics?.code ?? parsed?.code;
  if (status !== undefined) rows.push(["Status", "status", String(status)]);
  if (diagnostics?.provider) rows.push(["Provider", "provider", diagnostics.provider]);
  if (diagnostics?.model) rows.push(["Model", "model", diagnostics.model]);
  if (code) rows.push(["Code", "code", code]);
  if (diagnostics?.requestId) rows.push(["Request ID", "request_id", diagnostics.requestId]);
  if (diagnostics?.proxy) rows.push(["Proxy", "proxy", diagnostics.proxy]);
  if (diagnostics?.retries !== undefined) rows.push(["Retries", "retries", String(diagnostics.retries)]);
  return rows;
}

function formatDiagnostics(text: string, rows: readonly [string, string, string][], diagnostics?: ChatErrorDiagnostics, parsed?: ParsedTurnError): string {
  const lines = rows.map(([, key, value]) => `${key}: ${value}`);
  const raw = parsed?.prettyRaw || diagnostics?.detail || text.trim();
  if (raw) lines.push(`message: ${raw}`);
  return lines.join("\n");
}

function DiagnosticsBody({ text, diagnostics, parsed }: { text: string; diagnostics?: ChatErrorDiagnostics; parsed?: ParsedTurnError }) {
  const { copied, copy } = useCopied();
  const metaRows = useMemo(() => diagnosticRows(diagnostics, parsed), [diagnostics, parsed]);
  const formatted = useMemo(() => formatDiagnostics(text, metaRows, diagnostics, parsed), [text, metaRows, diagnostics, parsed]);
  const rawBody = parsed?.prettyRaw || diagnostics?.detail || text.trim();

  return (
    <div className="turn-error-details">
      <IconButton
        size="sm"
        className={`turn-error-copy${copied ? " is-copied" : ""}`}
        label={t(copied ? "common.copied" : "chat.copyDetails")}
        onClick={() => void copy(formatted)}
      >
        {copied ? <Check size="xs" /> : <Copy size="xs" />}
      </IconButton>
      {metaRows.length > 0 ? (
        <dl className="turn-error-meta">
          {metaRows.map(([label, , value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {rawBody ? (
        <div className={metaRows.length > 0 ? "turn-error-raw-wrap" : undefined}>
          {metaRows.length > 0 ? <span className="turn-error-raw-label">{t("chat.rawResponse")}</span> : null}
          <pre className="turn-error-raw">{rawBody}</pre>
        </div>
      ) : null}
    </div>
  );
}

function ChatDiagnostics({ text, diagnostics }: { text: string; diagnostics: ChatErrorDiagnostics }) {
  return (
    <Disclosure className="chat-diagnostics" summary={t("chat.showDetails")}>
      <DiagnosticsBody text={text} diagnostics={diagnostics} />
    </Disclosure>
  );
}

/** Title and hint for a refusal from OhMyGame's relay. */
function relayEnded(relay: ClassifiedRelayError, resets: string): [string, string] {
  const say = (key: string, options?: Record<string, string | number>) => t(`chat.relayError.${key}`, options);
  switch (relay.kind) {
    case "subscription_required":
      return [say("subscriptionRequiredTitle"), say("subscriptionRequiredHint")];
    case "model_not_entitled":
      return [say("modelNotEntitledTitle"), say("modelNotEntitledHint")];
    case "quota_exhausted": {
      const used = relay.totalUsd !== undefined && relay.usedUsd !== undefined ? t("settings.account.includedUsageUsed", { used: money(relay.usedUsd), total: money(relay.totalUsd) }) : "";
      const next = resets ? say("quotaResetsHint", { time: resets }) : say("quotaExhaustedHint");
      return [say("quotaExhaustedTitle"), [used, next].filter(Boolean).join(" · ")];
    }
    case "route_unavailable":
      return [say("routeUnavailableTitle"), say("routeUnavailableHint")];
    case "personal_exhausted":
      return [say("dailyCreditsTitle"), say("dailyCreditsHint")];
    case "rate_limited":
      return [say("rateLimitedTitle"), relay.retryAfterSeconds ? say("rateLimitedWaitHint", { seconds: relay.retryAfterSeconds }) : say("rateLimitedHint")];
    case "account_suspended":
      return [say("accountSuspendedTitle"), say("accountSuspendedHint")];
    case "auth_required":
      return [say("authRequiredTitle"), say("authRequiredHint")];
    case "provider_disabled":
      return [say("providerDisabledTitle"), say("providerDisabledHint")];
    case "model_not_found":
      return [say("modelNotFoundTitle"), say("modelNotFoundHint")];
  }
}

/**
 * A turn that ended on an error: borderless native timeline entry matching `.helper-group` and `.tool-row`,
 * with parsed human copy, contextual recovery actions, and a unified collapsible diagnostics drawer.
 */
function TurnError({
  item,
  retry,
  agent,
  busy,
  canCompact,
  onCompact,
  afterLimitScheduled,
  onScheduleLimit,
}: {
  item: ChatItem & { kind: "note" };
  retry?: () => void;
  agent?: string;
  busy?: boolean;
  canCompact?: boolean;
  onCompact?: () => void;
  afterLimitScheduled: boolean;
  onScheduleLimit: () => void;
}) {
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => parseTurnError(item), [item]);
  const relay = classifyRelayError(parsed.code, parsed.status, item.diagnostics?.meta, item.diagnostics?.model, item.diagnostics?.provider);
  const resetsAt = relay?.kind === "quota_exhausted" ? relay.resetsAt : item.resets;
  const resets = resetsAt ? new Intl.DateTimeFormat(language(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(Date.parse(resetsAt)) : "";
  const limitReset = !relay && parsed.category === "limit" && Boolean(item.resets && Date.parse(item.resets) > Date.now());
  const urlMatch = /https?:\/\/[^\s<>()]+/i.exec(item.text);
  const rawUrl = urlMatch?.[0].replace(/["'`}\]).,;:!?]+$/, "");
  const isSafeBillingOrigin = (url: string) => /^https:\/\/[^/]+/.test(url) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(url);
  const billingUrl =
    !relay && rawUrl && isSafeBillingOrigin(rawUrl) && (parsed.category === "limit" || /\/(?:billing|plans|upgrade|pricing|subscriptions?|account)\b/i.test(rawUrl))
      ? rawUrl
      : undefined;

  const isOhMyGameProvider = item.diagnostics?.provider === "ohmygame" || Boolean(item.diagnostics?.model?.startsWith("ohmygame/"));
  const recovery: { label: string; to: string } | undefined = relay
    ? relay.kind === "provider_disabled"
      ? { label: t("chat.openProviders"), to: "/settings/providers/ohmygame" }
      : undefined
    : parsed.category === "signedOut"
      ? { label: t("chat.openAgents"), to: agent ? `/settings/agents/${encodeURIComponent(agent)}` : "/settings/agents" }
      : parsed.category === "auth"
        ? isOhMyGameProvider
          ? { label: t("chat.openAccount"), to: "/settings/account" }
          : { label: t("chat.openProviders"), to: "/settings/providers" }
        : parsed.category === "network"
          ? { label: t("chat.openNetwork"), to: "/settings/network" }
          : /isn't installed|could not run|program not found|didn't answer|closed output|quit \(/i.test(item.text)
            ? { label: t("chat.openAgents"), to: agent ? `/settings/agents/${encodeURIComponent(agent)}` : "/settings/agents" }
            : undefined;

  let title: string;
  let description: string;
  if (relay) [title, description] = relayEnded(relay, resets);
  else switch (parsed.category) {
    case "signedOut":
      title = t("chat.endedSignedOut");
      description = t("chat.endedSignedOutHint");
      break;
    case "limit":
      title = t("chat.endedLimit");
      description = resets ? t("chat.endedLimitHint", { time: resets }) : t("chat.endedLimitHintNoTime");
      break;
    case "modelUnavailable":
      title = t("chat.endedModelUnavailable");
      description = t("chat.endedModelUnavailableHint");
      break;
    case "upstream":
      title = t("chat.endedUpstream");
      description = t("chat.endedUpstreamHint");
      break;
    case "auth":
      title = t("chat.endedAuth");
      description = t("chat.endedAuthHint");
      break;
    case "network":
      title = t("chat.endedNetwork");
      description = item.diagnostics?.proxy ? t("chat.endedNetworkProxyHint", { proxy: item.diagnostics.proxy }) : t("chat.endedNetworkHint");
      break;
    case "context":
      title = t("chat.endedContext");
      description = t("chat.endedContextHint");
      break;
    default:
      title = t("chat.endedFailed");
      description = parsed.cleanMessage && parsed.cleanMessage.length <= 180 && !parsed.cleanMessage.startsWith("{") ? parsed.cleanMessage : t("chat.endedFailedHint");
      break;
  }

  const showSwitchModel =
    !busy &&
    (relay
      ? relay.kind !== "rate_limited" && relay.kind !== "auth_required" && relay.kind !== "account_suspended"
      : parsed.category === "modelUnavailable" ||
        parsed.category === "limit" ||
        parsed.category === "context" ||
        parsed.category === "upstream" ||
        parsed.category === "auth");
  // Sending it again only helps when the relay's refusal passes on its own.
  const again = relay && relay.kind !== "route_unavailable" && relay.kind !== "rate_limited" ? undefined : retry;
  const showPlans = relay?.kind === "subscription_required" || relay?.kind === "model_not_entitled" || relay?.kind === "quota_exhausted";
  const openModelPicker = (event: MouseEvent<HTMLButtonElement>) => {
    const trigger = event.currentTarget.closest(".agent-pane")?.querySelector<HTMLButtonElement>(".model-selector-trigger");
    if (trigger && !trigger.disabled) trigger.click();
  };

  return (
    <div className="turn-error" role="alert">
      <div className="turn-error-head">
        <DangerCircle className="turn-error-icon" size="sm" aria-hidden="true" />
        <div className="turn-error-title-wrap">
          <span className="turn-error-title">{title}</span>
          {parsed.badge && !relay ? <span className="turn-error-badge">{parsed.badge}</span> : null}
        </div>
        <button type="button" className="turn-error-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <ChevronRight size="xs" aria-hidden="true" />
          <span>{t("chat.showDetails")}</span>
        </button>
      </div>
      <div className="turn-error-body">
        <p className="turn-error-text">{description}</p>
        {again || showPlans || relay?.kind === "auth_required" || (parsed.category === "context" && canCompact && onCompact) || showSwitchModel || recovery || billingUrl ? (
          <div className="turn-error-actions">
            {showPlans ? (
              <Button size="sm" variant="secondary" onClick={() => openPlansDialog({ highlightModel: item.diagnostics?.model })}>
                {t("settings.account.viewPlans")}
              </Button>
            ) : null}
            {relay?.kind === "auth_required" ? (
              <Button size="sm" variant="secondary" onClick={openSignIn}>
                {t("sidebar.signIn")}
              </Button>
            ) : null}
            {limitReset && retry ? (
              <Button size="sm" variant="secondary" icon={<Clock size="sm" />} disabled={afterLimitScheduled} onClick={onScheduleLimit}>
                {t(afterLimitScheduled ? "chat.continuesAtReset" : "chat.continueAtReset")}
              </Button>
            ) : null}
            {parsed.category === "context" && canCompact && onCompact ? (
              <Button size="sm" variant="secondary" icon={<Minimize size="sm" />} onClick={onCompact}>
                {t("chat.compactContext")}
              </Button>
            ) : null}
            {again ? (
              <Button size="sm" variant={limitReset || (parsed.category === "context" && canCompact) ? "ghost" : "secondary"} icon={<RefreshCw size="sm" />} onClick={again}>
                {t("common.retry")}
              </Button>
            ) : null}
            {showSwitchModel ? (
              <Button size="sm" variant="ghost" icon={<Cpu size="sm" />} onClick={openModelPicker}>
                {t("chat.switchModel")}
              </Button>
            ) : null}
            {recovery ? (
              <Button size="sm" variant={again ? "ghost" : "secondary"} icon={<SettingsMinimal size="sm" />} onClick={() => navigate(recovery.to)}>
                {recovery.label}
              </Button>
            ) : null}
            {billingUrl ? (
              <Button size="sm" variant="ghost" icon={<ExternalLink size="sm" />} onClick={() => window.open(billingUrl, "_blank", "noopener,noreferrer")}>
                {t("chat.openBilling")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {open ? <DiagnosticsBody text={item.text} diagnostics={item.diagnostics} parsed={parsed} /> : null}
      </div>
    </div>
  );
}

/** True when keyboard focus is inside a text input so card/pane hotkeys never hijack typing. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";
}

const INTERACTIVE_ACTIVATION_SELECTOR = 'button, summary, a[href], [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="combobox"]';

function isInteractiveActivationTarget(target: EventTarget | null): boolean {
  return Boolean(target && typeof (target as Element).closest === "function" && (target as Element).closest(INTERACTIVE_ACTIVATION_SELECTOR));
}

function isCardVisible(card: HTMLElement | null): card is HTMLElement {
  if (!card || !card.isConnected) return false;
  if (card.closest('[hidden], [aria-hidden="true"]')) return false;
  const view = card.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === "function") {
    const style = view.getComputedStyle(card);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/**
 * Guards window-level shortcuts on approval and questionnaire cards: ignores typing, IME, repeats, open modals,
 * hidden/background panels, native Enter activation on focused buttons/summaries, and ambiguous multi-card panes.
 */
export function shouldHandleCardShortcut(event: KeyboardEvent, card: HTMLElement | null): boolean {
  if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || isComposing(event)) return false;
  if (isEditableTarget(event.target)) return false;
  if (!isCardVisible(card)) return false;
  const doc = card.ownerDocument ?? (typeof document !== "undefined" ? document : undefined);
  if (doc?.querySelector('[aria-modal="true"]')) return false;
  if (doc?.querySelector(FLOATING_OVERLAY_SELECTOR)) return false;
  if (event.key === "Enter" && isInteractiveActivationTarget(event.target)) return false;
  const ownPane = card.closest(".agent-pane");
  const targetPane = event.target && typeof (event.target as Element).closest === "function" ? (event.target as Element).closest(".agent-pane") : null;
  // Never let a keystroke inside another chat pane (such as Skill Lab beside main Chat) trigger this card.
  if (targetPane && ownPane && targetPane !== ownPane) return false;
  if (doc) {
    const visibleCards = [...doc.querySelectorAll<HTMLElement>(".questionnaire-card")].filter(isCardVisible);
    if (visibleCards.length > 1) {
      const scope = ownPane ?? card;
      if (!event.target || typeof scope.contains !== "function" || !scope.contains(event.target as Node)) return false;
    }
  }
  return true;
}

/** `more`: how many other questions wait after this one. */
export function Question({ item, agentTitle, more = 0, onAnswer }: { item: ChatItem & { kind: "confirm" }; agentTitle: string; more?: number; onAnswer: (question: string, answer: ChatAnswer) => Promise<boolean> }) {
  const asking = approvalOf(item, agentTitle);
  const Icon = confirmIcon(item);
  const cardRef = useRef<HTMLElement>(null);
  const [sending, setSending] = useState<ChatAnswer | false>(false);
  // Brief guard when a chained approval takes the previous one's place so rapid clicks never auto-approve it.
  const [guarding, setGuarding] = useState(false);
  const prevId = useRef(item.id);
  useEffect(() => {
    setSending(false);
    if (prevId.current !== item.id) {
      prevId.current = item.id;
      setGuarding(true);
      const timer = window.setTimeout(() => setGuarding(false), 260);
      return () => clearTimeout(timer);
    }
  }, [item.id]);
  const locked = Boolean(sending) || guarding;
  const reply = async (answer: ChatAnswer) => {
    if (locked) return;
    setSending(answer);
    const ok = await onAnswer(item.id, answer);
    if (!ok) setSending(false);
  };
  const replyRef = useRef(reply);
  replyRef.current = reply;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleCardShortcut(event, cardRef.current)) return;
      const key = event.key.toLowerCase();
      if (key === "y" || event.key === "Enter") {
        event.preventDefault();
        void replyRef.current("yes");
      } else if (key === "a" && item.always) {
        event.preventDefault();
        void replyRef.current("always");
      } else if (key === "n" || event.key === "Escape") {
        event.preventDefault();
        void replyRef.current("no");
      }
    };
    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  }, [item.always]);
  return (
    <section ref={cardRef} className="questionnaire-card approval-card" aria-label={t("chat.approval")}>
      <header>
        <Icon size="sm" aria-hidden="true" />
        <strong>{asking.title}</strong>
        {more ? <small>{t("chat.approvalMore", { count: more })}</small> : null}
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
        <Button size="sm" variant="primary" aria-keyshortcuts="y" disabled={locked} onClick={() => void reply("yes")}>
          {sending === "yes" ? <Spinner size="xs" /> : null}
          {t("chat.allow")}
          <span className="card-kbd" aria-hidden="true">
            <Kbd>Y</Kbd>
          </span>
        </Button>
        {item.always && (
          <Button size="sm" aria-keyshortcuts="a" disabled={locked} onClick={() => void reply("always")}>
            {sending === "always" ? <Spinner size="xs" /> : null}
            {t("chat.alwaysAllow")}
            <span className="card-kbd" aria-hidden="true">
              <Kbd>A</Kbd>
            </span>
          </Button>
        )}
        <Button size="sm" variant="ghost" className="approval-card-deny" aria-keyshortcuts="n" disabled={locked} onClick={() => void reply("no")}>
          {sending === "no" ? <Spinner size="xs" /> : null}
          {t("chat.deny")}
          <span className="card-kbd" aria-hidden="true">
            <Kbd>N</Kbd>
          </span>
        </Button>
      </footer>
    </section>
  );
}

/** Where a questions card is, per item: kept while the card closes and opens again (the floating bar, a reload of the chat). */
const MAX_DRAFTS = 100;
const drafts = new Map<string, { index: number; picked: ChatQuestionAnswers; own: Record<string, string>; writing: Record<string, boolean> }>();

/**
 * Splits a trailing "(Recommended)" / "(推荐)" / "（推荐）" marker off an option label for badge rendering while
 * keeping the original label untouched in submitted answers (matching the engine's `recommended` detector).
 */
export function splitRecommendedLabel(raw: string): { label: string; badge?: string } {
  const match = raw.match(/\s*(?:\((Recommended|推荐)\)|（(推荐)）)\s*$/i);
  if (!match || match.index === undefined) return { label: raw };
  const label = raw.slice(0, match.index).trim();
  if (!label) return { label: raw };
  return { label, badge: match[1] ?? match[2] };
}

/**
 * The agent's questions with choices, as OhMyGame's questionnaire card: one at a time with previous and next, options
 * to pick (several where it takes them), "Answer manually" where it takes the person's own words, Skip and Submit.
 */
export function Questions({ draftKey, item, onAnswer, onHold }: { draftKey: string; item: ChatItem & { kind: "questions" }; onAnswer: (item: string, answers: ChatQuestionAnswers | undefined) => Promise<boolean>; onHold?: (item: string) => void }) {
  const cardRef = useRef<HTMLElement>(null);
  const manualInputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(() => drafts.get(draftKey) ?? { index: 0, picked: {}, own: {}, writing: {} });
  const [sending, setSending] = useState(false);
  const update = (next: typeof draft) => {
    // Touching the card stops the recommended answers going in by themselves (chat.answerAfter).
    if (item.answerAt) onHold?.(item.id);
    drafts.delete(draftKey);
    drafts.set(draftKey, next);
    while (drafts.size > MAX_DRAFTS) {
      const oldest = drafts.keys().next().value;
      if (oldest === undefined) break;
      drafts.delete(oldest);
    }
    setDraft(next);
  };
  const index = item.questions.length ? Math.max(0, Math.min(draft.index, item.questions.length - 1)) : 0;
  const question = item.questions[index];
  const writing = (id: string) => draft.writing[id] || !item.questions.find((each) => each.id === id)!.options.length;
  const answerOf = (id: string): string[] => {
    const multiple = item.questions.find((each) => each.id === id)!.multiple;
    const own = draft.own[id]?.trim();
    if (!writing(id)) return draft.picked[id] ?? [];
    return [...new Set([...(multiple ? (draft.picked[id] ?? []) : []), ...(own ? [own] : [])])];
  };
  const answered = (id: string) => answerOf(id).length > 0;
  const last = index === item.questions.length - 1;
  const send = async (skip: boolean) => {
    if (sending || (!skip && item.questions.some((each) => !answered(each.id)))) return;
    setSending(true);
    const ok = await onAnswer(item.id, skip ? undefined : Object.fromEntries(item.questions.map((each) => [each.id, answerOf(each.id)])));
    if (ok) drafts.delete(draftKey);
    else setSending(false);
  };
  const picked = question ? (draft.picked[question.id] ?? []) : [];
  const keysRef = useRef({ draft, index, last, question, picked, sending, answered, update, send });
  keysRef.current = { draft, index, last, question, picked, sending, answered, update, send };
  useEffect(() => {
    if (!item.questions.length) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleCardShortcut(event, cardRef.current)) return;
      const state = keysRef.current;
      if (state.sending || !state.question) return;
      if (event.key >= "1" && event.key <= "9") {
        const option = state.question.options[Number(event.key) - 1];
        if (!option) return;
        event.preventDefault();
        state.update({
          ...state.draft,
          writing: { ...state.draft.writing, [state.question.id]: state.question.multiple ? Boolean(state.draft.writing[state.question.id]) : false },
          picked: {
            ...state.draft.picked,
            [state.question.id]: state.question.multiple
              ? state.picked.includes(option.label)
                ? state.picked.filter((label) => label !== option.label)
                : [...state.picked, option.label]
              : [option.label],
          },
        });
      } else if (event.key === "ArrowLeft" && state.index > 0) {
        event.preventDefault();
        state.update({ ...state.draft, index: state.index - 1 });
      } else if (event.key === "ArrowRight" && !state.last) {
        event.preventDefault();
        state.update({ ...state.draft, index: state.index + 1 });
      } else if (event.key === "Enter") {
        if (state.last && !item.questions.some((each) => !state.answered(each.id))) {
          event.preventDefault();
          void state.send(false);
        } else if (!state.last && state.answered(state.question.id)) {
          event.preventDefault();
          state.update({ ...state.draft, index: state.index + 1 });
        }
      }
    };
    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  }, [item.questions]);
  if (!question) return null;
  const own = writing(question.id);
  const eyebrow = [question.header, question.multiple ? t("questionnaire.multiple") : undefined].filter(Boolean).join(" · ");
  const onManualKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposing(event) || event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (last) {
      if (!item.questions.some((each) => !answered(each.id))) void send(false);
    } else if (answered(question.id)) {
      update({ ...draft, index: index + 1 });
    }
  };
  return (
    <section ref={cardRef} className="questionnaire-card" aria-label={t("questionnaire.label")}>
      <header>
        <div className="questionnaire-title">
          {eyebrow ? <span className="questionnaire-header">{eyebrow}</span> : null}
          <strong>{question.question}</strong>
        </div>
        {item.questions.length > 1 ? (
          <div className="questionnaire-navigation">
            <button type="button" disabled={sending || index === 0} aria-label={t("questionnaire.previous")} onClick={() => update({ ...draft, index: index - 1 })}>
              <ArrowLeft size="sm" />
            </button>
            <span>{t("questionnaire.position", { current: index + 1, total: item.questions.length })}</span>
            <button type="button" disabled={sending || last} aria-label={t("questionnaire.next")} onClick={() => update({ ...draft, index: index + 1 })}>
              <ArrowRight size="sm" />
            </button>
          </div>
        ) : null}
      </header>
      <div className="questionnaire-options" role={question.multiple ? "group" : "radiogroup"} aria-label={question.question} data-multiple={question.multiple || undefined}>
        {question.options.map((option, optionIndex) => {
          const checked = (!own || Boolean(question.multiple)) && picked.includes(option.label);
          const display = splitRecommendedLabel(option.label);
          return (
            <button
              type="button"
              key={option.label}
              role={question.multiple ? "checkbox" : "radio"}
              aria-checked={checked}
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
              <span className="questionnaire-option-mark-slot" aria-hidden="true">
                <span className="questionnaire-option-mark">{question.multiple && checked ? <Check size="xs" /> : null}</span>
              </span>
              <span className="questionnaire-option-copy">
                <strong>
                  <span>{display.label}</span>
                  {display.badge ? <small>{display.badge}</small> : null}
                </strong>
                {option.description ? <span>{option.description}</span> : null}
              </span>
              {optionIndex < 9 ? (
                <span className="questionnaire-option-key" aria-hidden="true">
                  {optionIndex + 1}
                </span>
              ) : null}
            </button>
          );
        })}
        {question.other && question.options.length > 0 ? (
          <div
            className={`questionnaire-manual-row${own ? " questionnaire-option-selected" : ""}`}
            onClick={(event) => {
              if (sending || event.target === manualInputRef.current || (event.target as Element).closest("button")) return;
              if (!own) update({ ...draft, writing: { ...draft.writing, [question.id]: true } });
              manualInputRef.current?.focus();
            }}
          >
            <button
              type="button"
              className="questionnaire-manual-toggle"
              role={question.multiple ? "checkbox" : "radio"}
              aria-checked={own}
              aria-label={t("questionnaire.answerManually")}
              disabled={sending}
              onClick={() => {
                const nextOwn = question.multiple ? !own : true;
                update({ ...draft, writing: { ...draft.writing, [question.id]: nextOwn } });
                if (nextOwn) manualInputRef.current?.focus();
              }}
            >
              <span className="questionnaire-option-mark-slot" aria-hidden="true">
                <span className="questionnaire-option-mark">{question.multiple && own ? <Check size="xs" /> : null}</span>
              </span>
            </button>
            <input
              ref={manualInputRef}
              key={question.id}
              type="text"
              className="questionnaire-manual-input"
              aria-label={t("questionnaire.answerManually")}
              placeholder={own ? t("questionnaire.typeAnswer") : t("questionnaire.answerManually")}
              disabled={sending}
              maxLength={2000}
              value={draft.own[question.id] ?? ""}
              onFocus={() => {
                if (!own) update({ ...draft, writing: { ...draft.writing, [question.id]: true } });
              }}
              onChange={(event) =>
                update({
                  ...draft,
                  writing: { ...draft.writing, [question.id]: true },
                  own: { ...draft.own, [question.id]: event.target.value },
                })
              }
              onKeyDown={onManualKeyDown}
            />
          </div>
        ) : question.other ? (
          <div className="questionnaire-manual">
            <Input
              key={question.id}
              className="questionnaire-text"
              size="sm"
              aria-label={question.question}
              autoFocus
              placeholder={t("questionnaire.typeAnswer")}
              disabled={sending}
              maxLength={2000}
              value={draft.own[question.id] ?? ""}
              onChange={(event) => update({ ...draft, own: { ...draft.own, [question.id]: event.target.value } })}
              onKeyDown={onManualKeyDown}
            />
          </div>
        ) : null}
      </div>
      <footer>
        <div className="questionnaire-meta">
          {item.questions.length > 1 ? (
            <div className="questionnaire-dots" role="tablist" aria-label={t("questionnaire.label")}>
              {item.questions.map((each, dotIndex) => (
                <button
                  key={each.id}
                  type="button"
                  role="tab"
                  aria-selected={dotIndex === index}
                  aria-label={t("questionnaire.position", { current: dotIndex + 1, total: item.questions.length })}
                  disabled={sending}
                  className={`questionnaire-dot${dotIndex === index ? " is-current" : ""}${answered(each.id) ? " is-answered" : ""}`}
                  onClick={() => update({ ...draft, index: dotIndex })}
                />
              ))}
            </div>
          ) : null}
          {item.answerAt ? <AnswersAt at={item.answerAt} /> : null}
        </div>
        <div className="questionnaire-actions">
          <Button size="sm" variant="ghost" disabled={sending} onClick={() => void send(true)}>
            {t("questionnaire.skip")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={sending || (last ? item.questions.some((each) => !answered(each.id)) : !answered(question.id))}
            onClick={() => (last ? void send(false) : update({ ...draft, index: index + 1 }))}
          >
            {sending ? <Spinner size="xs" /> : null}
            {last ? t("questionnaire.submitAll") : t("questionnaire.next")}
            <span className="card-kbd" aria-hidden="true">
              <Kbd>↵</Kbd>
            </span>
          </Button>
        </div>
      </footer>
    </section>
  );
}

/** "Recommended answers in 2:41", counting down to when the engine picks them. */
function AnswersAt({ at }: { at: string }) {
  const [now, setNow] = useState(Date.now());
  const target = Date.parse(at);
  useEffect(() => {
    if (!Number.isFinite(target) || target <= Date.now()) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= target) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [target]);
  const seconds = Math.max(0, Math.ceil((target - now) / 1000));
  return <span className="questionnaire-hint">{t("questionnaire.autoIn", { time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` })}</span>;
}

/** Questions answered or skipped, in the chat: folded, opening to each question and its answer, as OhMyGame's. */
function QuestionsOutcome({ item }: { item: ChatItem & { kind: "questions" } }) {
  return (
    <LazyDetails
      className="questionnaire-outcome"
      summary={
        <summary className={`timeline-event timeline-event-expandable${item.answers ? "" : " timeline-event-muted"}`}>
          <ChatSquare size="sm" aria-hidden="true" />
          <span>{t(item.auto ? "questionnaire.answeredAuto" : item.answers ? "questionnaire.answered" : "questionnaire.notAnswered")}</span>
          <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" />
        </summary>
      }
    >
      {() => (
        <dl className="questionnaire-answers">
          {item.questions.map((question) => (
            <div key={question.id}>
              <dt>{question.question}</dt>
              {item.answers?.[question.id] ? <dd>{item.answers[question.id]!.join(", ")}</dd> : null}
            </div>
          ))}
        </dl>
      )}
    </LazyDetails>
  );
}

function confirmIcon(item: ChatItem & { kind: "confirm" }): IconComponent {
  return item.step ? stepLine({ ...item, kind: "tool", status: "done", step: item.step }).icon : Terminal;
}

/** What OhMyGame's approval card says for a question: a command, files or a tool, from its step; the engine's own words otherwise. */
function approvalOf(item: ChatItem & { kind: "confirm" }, agent: string): { title: string; code?: string; path?: string } {
  const step = item.step;
  if (step?.action === "command") return { title: t("chat.asksCommand", { agent }), code: step.target ?? item.title };
  if (step && ["edit", "write", "read", "list"].includes(step.action)) return { title: t("chat.asksFiles", { agent }), ...(step.target ? { path: step.target } : {}) };
  if (step && step.action !== "todo") {
    const tool = step.action === "search" || step.action === "web_search" || step.action === "web_fetch" || step.action === "helper" ? stepLine({ ...item, kind: "tool", status: "running", step }).label : words(step.name ?? "");
    if (tool) return { title: t("chat.asksTool", { agent, tool }), ...(step.target ? { code: step.target } : {}) };
  }
  return { title: t("chat.asks", { agent }), code: item.title };
}

/** OhMyGame's turn summary while the agent works: "Thinking" until it does something, then "Working for 12s". */
function Working({ since, started }: { since?: string; started: boolean }) {
  const now = useNow(started);
  return (
    <div className="work-summary work-summary-active">
      {started ? (
        <span className="work-summary-duration">{t("chat.workingFor", { duration: duration(since, now) })}</span>
      ) : (
        <Shimmer text={t("chat.thinking")} role="status" />
      )}
    </div>
  );
}

/** Text with OhMyGame's sheen passing over it while it is live: the agent thinking, a step running. */
function Shimmer({ text, active = true, className, title, role }: { text: string; active?: boolean; className?: string; title?: string; role?: "status" }) {
  return (
    <span className={[className, active ? "activity-shimmer" : undefined].filter(Boolean).join(" ") || undefined} title={title} role={role}>
      {text}
    </span>
  );
}

/** Whether `key` has stayed the same for `ms`. */
function useSettled(key: string, ms: number): boolean {
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setSettled(key), ms);
    return () => clearTimeout(timer);
  }, [key, ms]);
  return settled === key;
}

/** Items in order; consecutive helper steps stay grouped separately from regular tools so helpers are never erased into generic step counts. */
function group(items: ChatItem[]): (ChatItem | Tool[])[] {
  const out: (ChatItem | Tool[])[] = [];
  const seenAlways = new Set<string>();
  const isHelper = (item: ChatItem) => item.kind === "tool" && item.step?.action === "helper";
  for (const item of items) {
    if (item.kind === "user" || item.kind === "rewound") seenAlways.clear();
    if (item.kind === "confirm" && item.answer === "always") {
      const key = item.step ? `${item.step.action}:${item.step.server ?? ""}:${item.step.name ?? ""}:${item.step.target ?? item.title}` : item.title;
      if (seenAlways.has(key)) continue;
      seenAlways.add(key);
    }
    const last = out.at(-1);
    if (item.kind === "tool" && Array.isArray(last) && isHelper(item) === isHelper(last[0]!)) last.push(item);
    else out.push(item.kind === "tool" ? [item] : item);
  }
  // The turn's file changes are noted after its usage; the usage line closes the turn under them.
  for (let index = 0; index < out.length - 1; index++) {
    const [here, next] = [out[index]!, out[index + 1]!];
    if (!Array.isArray(here) && here.kind === "usage" && !Array.isArray(next) && next.kind === "changes") [out[index], out[index + 1]] = [next, here];
  }
  return out;
}
