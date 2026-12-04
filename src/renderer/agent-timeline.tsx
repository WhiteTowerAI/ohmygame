import { approvalOutcomeLabel } from "./approval-card.js";
import { ChangeCounts } from "./change-counts.js";
import { FileDiff } from "./file-diff.js";
import { sendsMessage } from "./general-preferences.js";
import {
  Check,
  ChatSquare,
  Film,
  GitBranch,
  Spinner,
  ChevronRight,
  Copy,
  DangerCircle,
  Diskette,
  FileText,
  Gamepad2,
  Image,
  InfoCircle,
  Pencil,
  Plug,
  RefreshCw,
  Search,
  Terminal,
  Toolbox,
  WandSparkles,
  X,
  type IconComponent,
} from "./icons.js";
import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { DiffHunk } from "../shared/line-diff.js";
import type { ConversationAttachment, ConversationCapabilities, FileDiffPreview, LimitResume, PromptContextLabel, PromptImage, ThreadItem, ThreadItemError, ToolArtifact, Turn as ThreadTurn } from "../shared/contracts.js";
import { getWorkspaceAsset } from "./api.js";
import { terminalAgentItemId } from "../shared/turns.js";
import { splitPluginMentions } from "../shared/plugins.js";
import { PluginGlyph, PluginMentionGlyph } from "./plugin-icons.js";
import { ImageGallery } from "./image-viewer.js";
import { AssetDialogShell, AssetMedia, useNearViewport } from "./asset-gallery.js";
import { humanizeIdentifier, mcpToolBrand, mcpToolLabel } from "./mcp-tool-presentation.js";
import { builtInTool, builtInToolIcon, pluginTool, toolDisplayName, type PluginToolPlugin } from "./tool-presentation.js";
import { formatBytes } from "./format-bytes.js";
import { toolGroupSummary, type ToolItem } from "./work-items.js";
import { ModelThumbnail } from "./model-thumbnail.js";
import { useWorkspaceAssetUrl } from "./use-workspace-asset-url.js";
import { collectArtifacts, mergeCompletedCompactionTurns, projectTurnDisplay, turnDisplayClock, type TurnDisplay } from "./turn-display.js";
import { SelectedTextMenu } from "./selected-text-menu.js";
import { PromptContextIcon } from "./chat-reference.js";
import { GodotIcon } from "./godot-icon.js";
import { MarkdownContent } from "./markdown-content.js";
import { LazyDetails } from "./lazy-details.js";
import { agentErrorDiagnosticRows, agentErrorDiagnosticText, agentErrorPresentation } from "./agent-error-presentation.js";
import { language, t } from "./i18n.js";
import { scheduleTime } from "./later-command.js";
import { settingsHash, type SettingsSection } from "./routes.js";
import { Button, Switch, Tooltip } from "./ui/index.js";
import { TurnChangesFooter, TurnChangesViews, type TurnChangesControls } from "./turn-changes.js";

type ToolCallItem = Extract<ThreadItem, { type: "dynamicToolCall" | "mcpToolCall" }>;

interface AgentTimelineProps {
  turns: ThreadTurn[];
  projectId?: string;
  workspacePath?: string;
  onOpenWorkspaceFile?: (path: string) => void;
  onOpenInBrowser?: (url: string) => void;
  revisionDisabled?: boolean;
  onRevise?: (prompt: string) => Promise<boolean>;
  /** Shows under each finished turn what it changed in the workspace, with a way to undo it. */
  changeControls?: TurnChangesControls;
  /** Changes whenever the files of the workspace may have changed, so that what the turns show of them is read again. */
  workspaceRevision?: number;
  onAddToChat?: (text: string) => void;
  onBranch?: (entryId: string) => void;
  branchDisabled?: boolean;
  waitingForInput?: boolean;
  /** The installed plugins, for the icons of those a message mentions. */
  plugins?: ConversationCapabilities["plugins"];
  /** The continue after a usage limit, shown on the error card of the turn that failed last. */
  limitResume?: LimitResume;
  onLimitResumeChange?: (on: boolean) => void;
}

const ModelRevision = createContext(0);
const WorkspaceLinkContext = createContext<Pick<AgentTimelineProps, "workspacePath" | "onOpenWorkspaceFile" | "onOpenInBrowser"> & { projectId: string }>({ projectId: "" });
const PluginsContext = createContext<ConversationCapabilities["plugins"]>([]);
const NO_PLUGINS: ConversationCapabilities["plugins"] = [];
const LimitResumeContext = createContext<(LimitResume & { onChange?: (on: boolean) => void }) | undefined>(undefined);
/** Sends the failed latest message again, on the turn whose error card offers it. */
const RetryContext = createContext<{ onRetry: () => void; disabled: boolean } | undefined>(undefined);
const completedDisplays = new WeakMap<ThreadTurn, TurnDisplay>();

function turnDisplay(turn: ThreadTurn): TurnDisplay {
  if (turn.status === "inProgress") return projectTurnDisplay(turn);
  let display = completedDisplays.get(turn);
  if (!display) { display = projectTurnDisplay(turn); completedDisplays.set(turn, display); }
  return display;
}

export const AgentTimeline = memo(function AgentTimeline(props: AgentTimelineProps) {
  return <ModelRevision.Provider value={props.workspaceRevision ?? 0}><ConversationTimeline key={props.turns[0]?.conversationId} {...props} /></ModelRevision.Provider>;
});

const HISTORY_PAGE = 40;

function ConversationTimeline({ turns: sourceTurns, projectId = "", workspacePath, onOpenWorkspaceFile, onOpenInBrowser, revisionDisabled, onRevise, changeControls, workspaceRevision, onAddToChat, onBranch, branchDisabled, waitingForInput = false, plugins = NO_PLUGINS, limitResume, onLimitResumeChange }: AgentTimelineProps) {
  const [selectionRoot, setSelectionRoot] = useState<HTMLDivElement | null>(null);
  const [editingItemId, setEditingItemId] = useState<string>();
  const [draft, setDraft] = useState("");
  const [copiedItemId, setCopiedItemId] = useState<string>();
  const [copiedAssistantId, setCopiedAssistantId] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const turns = useMemo(() => mergeCompletedCompactionTurns(sourceTurns), [sourceTurns]);
  const [oldest, setOldest] = useState<string>();
  const requestedIndex = oldest ? turns.findIndex((turn) => turn.id === oldest) : -1;
  const recentStart = Math.max(0, turns.length - HISTORY_PAGE);
  const start = requestedIndex >= 0 ? Math.min(requestedIndex, recentStart) : recentStart;
  const visible = useMemo(() => turns.slice(start), [turns, start]);
  const anchor = useRef<{ element: HTMLElement; top: number; height: number } | null>(null);
  const loadEarlier = useCallback(() => {
    if (start === 0) return;
    const element = selectionRoot?.closest<HTMLElement>(".agent-body, .floating-chat-thread");
    if (element) anchor.current = { element, top: element.scrollTop, height: element.scrollHeight };
    setOldest(turns[Math.max(0, start - HISTORY_PAGE)].id);
  }, [selectionRoot, start, turns]);
  useLayoutEffect(() => {
    const previous = anchor.current;
    if (previous) {
      previous.element.scrollTop = previous.top + previous.element.scrollHeight - previous.height;
      anchor.current = null;
    }
  }, [oldest]);
  useEffect(() => {
    const element = selectionRoot?.closest<HTMLElement>(".agent-body, .floating-chat-thread");
    if (!start || !element) return;
    let last = element.scrollTop;
    const onScroll = () => {
      const top = element.scrollTop;
      if (top < last) {
        if (top < 160) loadEarlier();
        else if (!oldest) setOldest(turns[start].id);
      }
      last = top;
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [selectionRoot, start, oldest, turns, loadEarlier]);
  const displays = useMemo(() => visible.map(turnDisplay), [visible]);
  const workspaceLinks = useMemo(() => ({ projectId, workspacePath, onOpenWorkspaceFile, onOpenInBrowser }), [projectId, workspacePath, onOpenWorkspaceFile, onOpenInBrowser]);
  const limitResumeControl = useMemo(() => limitResume && { ...limitResume, onChange: onLimitResumeChange }, [limitResume, onLimitResumeChange]);
  const activeIndex = turns.findIndex((turn) => turn.status === "inProgress");
  const lastFailedIndex = turns.findLastIndex((turn) => turn.status === "failed");
  const latestSteeringIndex = turns.findLastIndex((turn) => turn.steering);
  const steeringPending = activeIndex >= 0 && latestSteeringIndex > activeIndex;
  const latestUserId = turns.findLast((turn) => turn.items.some((item) => item.type === "userMessage"))?.items.find((item) => item.type === "userMessage")?.id;
  const latestAssistantId = displays
    .filter((display) => display.status !== "inProgress")
    .flatMap((display) => display.finalMessages)
    .findLast((item) => item.status === "completed" && Boolean(item.text.trim()))
    ?.id;
  useEffect(() => {
    if (editingItemId && editingItemId !== latestUserId) setEditingItemId(undefined);
  }, [editingItemId, latestUserId]);

  const copy = useCallback(async (item: Extract<ThreadItem, { type: "userMessage" }>) => {
    if (!item.text) return;
    try {
      await navigator.clipboard.writeText(item.text);
    } catch {
      return;
    }
    setCopiedItemId(item.id);
    window.setTimeout(() => setCopiedItemId((current) => current === item.id ? undefined : current), 1_500);
  }, []);

  const copyAssistant = useCallback(async (id: string, text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setCopiedAssistantId(id);
    window.setTimeout(() => setCopiedAssistantId((current) => current === id ? undefined : current), 1_500);
  }, []);

  const edit = useCallback((item: Extract<ThreadItem, { type: "userMessage" }>) => {
    setEditingItemId(item.id);
    setDraft(item.text);
  }, []);
  const cancelEdit = useCallback(() => setEditingItemId(undefined), []);

  const submitRevision = useCallback(async () => {
    if (!onRevise || submitting || revisionDisabled || !draft.trim()) return;
    setSubmitting(true);
    try {
      if (await onRevise(draft)) setEditingItemId(undefined);
    } finally {
      setSubmitting(false);
    }
  }, [onRevise, submitting, revisionDisabled, draft]);

  // A failed latest turn can be sent again as it was, without retyping it.
  const latestUserText = turns.at(-1)?.items.find((item) => item.type === "userMessage")?.text;
  const retryLatest = useMemo(() => onRevise && latestUserText?.trim() ? {
    disabled: Boolean(revisionDisabled || submitting),
    onRetry: () => {
      if (submitting || revisionDisabled) return;
      setSubmitting(true);
      void Promise.resolve(onRevise(latestUserText)).finally(() => setSubmitting(false));
    },
  } : undefined, [onRevise, latestUserText, revisionDisabled, submitting]);

  return (
    <WorkspaceLinkContext.Provider value={workspaceLinks}>
      <PluginsContext.Provider value={plugins}>
        <div className="agent-timeline-selection-root" ref={setSelectionRoot}>
          {start > 0 ? <Button size="sm" variant="ghost" onClick={loadEarlier}>{t("timeline.earlierMessages")}</Button> : null}
          <TurnChangesViews key={turns[0]?.conversationId} workspaceRevision={workspaceRevision}>
            {visible.map((turn, index) => (
              <LimitResumeContext.Provider key={turn.id} value={start + index === lastFailedIndex ? limitResumeControl : undefined}>
              <RetryContext.Provider value={start + index === turns.length - 1 && turn.status === "failed" ? retryLatest : undefined}>
              <Turn
                turn={turn}
                waitingForInput={turn.status === "inProgress" && waitingForInput}
                steeringPending={steeringPending && start + index === latestSteeringIndex}
                changeControls={changeControls}
                assistantControls={{
                  copiedItemId: copiedAssistantId,
                  latestItemId: latestAssistantId,
                  onCopy: copyAssistant,
                  onBranch,
                  branchDisabled,
                }}
                userControls={{
                  editing: displays[index].user?.id === editingItemId && editingItemId === latestUserId,
                  draft: displays[index].user?.id === editingItemId ? draft : "",
                  copied: displays[index].user?.id === copiedItemId,
                  canEdit: Boolean(onRevise && displays[index].user?.text && displays[index].user?.id === latestUserId),
                  disabled: Boolean(revisionDisabled || submitting),
                  onCopy: copy,
                  onEdit: edit,
                  onDraftChange: setDraft,
                  onCancel: cancelEdit,
                  onSubmit: submitRevision,
                }}
              />
              </RetryContext.Provider>
              </LimitResumeContext.Provider>
            ))}
          </TurnChangesViews>
          {onAddToChat ? <SelectedTextMenu root={selectionRoot} onAdd={onAddToChat} /> : null}
        </div>
      </PluginsContext.Provider>
    </WorkspaceLinkContext.Provider>
  );
}

interface UserControls {
  editing: boolean;
  copied: boolean;
  canEdit: boolean;
  disabled: boolean;
  draft: string;
  onCopy: (item: Extract<ThreadItem, { type: "userMessage" }>) => void;
  onEdit: (item: Extract<ThreadItem, { type: "userMessage" }>) => void;
  onDraftChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

interface AssistantControls {
  copiedItemId?: string;
  onBranch?: (entryId: string) => void;
  branchDisabled?: boolean;
  latestItemId?: string;
  onCopy: (id: string, text: string) => void;
}

const Turn = memo(function Turn({ turn, waitingForInput, steeringPending = false, userControls, assistantControls, changeControls }: {
  turn: ThreadTurn;
  waitingForInput: boolean;
  steeringPending?: boolean;
  userControls: UserControls;
  assistantControls: AssistantControls;
  changeControls?: TurnChangesControls;
}) {
  const active = turn.status === "inProgress";
  // Rebuilding the display every second re-renders the whole turn, so wait
  // for the next moment the display can change instead.
  const [displayTime, setDisplayTime] = useState(() => turnDisplayClock(turn, Date.now()).time);
  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    const update = () => {
      const now = Date.now();
      const clock = turnDisplayClock(turn, now);
      setDisplayTime(clock.time);
      if (clock.next !== undefined) timer = window.setTimeout(update, clock.next - now);
    };
    update();
    return () => window.clearTimeout(timer);
  }, [turn, active]);
  const display = useMemo(() => active ? projectTurnDisplay(turn, displayTime, waitingForInput) : turnDisplay(turn), [turn, active, displayTime, waitingForInput]);
  const fileChanges = changeControls && display.status !== "inProgress" && display.user?.checkpointId && display.user.changes && display.user.changes.files > 0
    ? <TurnChangesFooter checkpointId={display.user.checkpointId} changes={display.user.changes} controls={changeControls} />
    : null;
  return (
    <article className="agent-turn">
      <UserInput item={display.user} controls={userControls} />
      {display.status === "inProgress" ? <ActiveWork display={display} /> : null}
      {display.status !== "inProgress" && (display.work.length > 0 || display.status === "cancelled") ? <CompletedWork display={display} /> : null}
      {display.messages.map((item) => <TimelineItem key={item.id} item={item} />)}
      {display.finalMessages.length > 0
        ? <FinalResponse items={display.finalMessages} controls={assistantControls} changes={fileChanges} active={active} />
        : null}
      {display.waitingAfterResponse ? <ThinkingActivity /> : null}
      {display.finalMessages.length === 0 ? fileChanges : null}
      {steeringPending ? <SteeringActivity /> : null}
    </article>
  );
}, (previous, next) => previous.turn === next.turn &&
  previous.waitingForInput === next.waitingForInput && previous.steeringPending === next.steeringPending &&
  equalControls(previous.userControls, next.userControls) && equalControls(previous.assistantControls, next.assistantControls) &&
  previous.changeControls === next.changeControls);

function equalControls<T extends object>(previous: T, next: T): boolean {
  return (Object.keys(previous) as (keyof T)[]).every((key) => previous[key] === next[key]);
}

function SteeringActivity() {
  return (
    <div className="thinking-activity" role="status">
      <ShimmerText text={t("timeline.waitingToSteer")} />
    </div>
  );
}

function FinalResponse({ items, controls, changes, active }: {
  items: Extract<ThreadItem, { type: "agentMessage" }>[];
  controls: AssistantControls;
  changes: ReactNode;
  active: boolean;
}) {
  const copyable = active ? [] : items.filter((item) => item.status === "completed" && Boolean(item.text.trim()));
  const last = copyable.at(-1);
  const responseId = last?.id;
  const text = copyable.map((item) => item.text).join("\n\n");
  const timestamp = last?.timestamp;
  const branchEntryId = last?.branchEntryId;
  return (
    <div className={`assistant-response${responseId && responseId === controls.latestItemId ? " assistant-response-latest" : ""}`}>
      {items.map((item) => <TimelineItem key={item.id} item={item} hideError={active && Boolean(item.error)} />)}
      {changes}
      {responseId ? (
        <div className="assistant-response-footer">
          <button type="button" aria-label={t("timeline.copyResponse")} title={t("common.copy")} onClick={() => controls.onCopy(responseId, text)}>
            {responseId === controls.copiedItemId ? <Check size="sm" /> : <Copy size="sm" />}
          </button>
          {controls.onBranch ? <button type="button" aria-label={t("timeline.branchChat")} title={t("timeline.branchChat")} disabled={controls.branchDisabled || !branchEntryId} onClick={() => branchEntryId && controls.onBranch?.(branchEntryId)}><GitBranch size="sm" /></button> : null}
          {timestamp ? <time dateTime={new Date(timestamp).toISOString()}>{formatResponseTime(timestamp)}</time> : null}
        </div>
      ) : null}
    </div>
  );
}

// Language is fixed for the page lifetime; share the formatter across responses.
const responseTimeFormat = new Intl.DateTimeFormat(language, {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function formatResponseTime(timestamp: number): string {
  return responseTimeFormat.format(timestamp);
}

/** The message as written, with each plugin it mentions shown as the plugin. */
function UserMessageText({ text, mentions = [] }: { text: string; mentions?: Extract<ThreadItem, { type: "userMessage" }>["mentions"] }) {
  const plugins = useContext(PluginsContext);
  return <>{splitPluginMentions(text, mentions).map((part, index) => {
    if (typeof part === "string") return part;
    return <span key={index} className="user-message-plugin" title={t("timeline.pluginMention", { name: part.displayName })}>
      <PluginMentionGlyph mention={part} plugins={plugins} size={14} />
      <span>{part.displayName}</span>
    </span>;
  })}</>;
}

function UserInput({ item, controls }: { item: Extract<ThreadItem, { type: "userMessage" }> | undefined; controls: UserControls }) {
  const plugins = useContext(PluginsContext);
  if (!item) return null;
  const source = item.source;
  const plugin = source && plugins.find((plugin) => plugin.id === source.plugin || `${plugin.marketplaceId}/${plugin.name}` === source.plugin);
  // Feishu keeps this exact envelope in history for delivery reconciliation. Only
  // its attributed leading marker is presentation metadata; ordinary brackets stay text.
  const marker = source?.plugin === "ohmygame/feishu" ? /^\[Feishu message (om_[a-zA-Z0-9_-]{1,100})\]\n\n/.exec(item.text) : null;
  const text = marker ? item.text.slice(marker[0].length) : item.text;
  const visibleItem = marker ? { ...item, text } : item;
  const visualAttachmentNames = new Set(item.images?.map((image) => image.name).filter((name): name is string => Boolean(name)) ?? []);
  const attachments = item.attachments?.filter((attachment) => !visualAttachmentNames.has(attachment.relativePath)) ?? [];
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || !sendsMessage(event)) return;
    event.preventDefault();
    controls.onSubmit();
  }
  return (
    <div className="user-input">
      {source ? <div className="user-message-source">
        <PluginGlyph plugin={plugin ?? { id: source.plugin }} size={14} />
        <span title={source.plugin}>{t("timeline.pluginSource", { plugin: plugin?.displayName ?? source.plugin })}</span>
        {marker ? <Tooltip content={<><div>{source.plugin}</div><div>{marker[1]}</div></>}>
          <button type="button" className="user-message-source-details" aria-label={t("timeline.pluginSourceDetails")}><InfoCircle size="sm" aria-hidden="true" /></button>
        </Tooltip> : null}
      </div> : null}
      {item.images?.length ? (
        <ImageGallery className="user-message-images" images={item.images} alt={(index) => t("timeline.attachedImage", { number: index + 1 })} />
      ) : null}
      {attachments.length ? <UserAttachments attachments={attachments} /> : null}
      {item.contexts?.length ? <UserContexts contexts={item.contexts} /> : null}
      {controls.editing ? (
        <div className="user-message-editor">
          <textarea
            autoFocus
            value={controls.draft}
            onChange={(event) => controls.onDraftChange(event.target.value)}
            onFocus={(event) => {
              const end = event.currentTarget.value.length;
              event.currentTarget.setSelectionRange(end, end);
            }}
            onKeyDown={keyDown}
            disabled={controls.disabled}
            aria-label={t("timeline.editMessage")}
          />
          <div className="user-message-editor-actions">
            <button type="button" onClick={controls.onCancel} disabled={controls.disabled}>{t("common.cancel")}</button>
            <button className="primary" type="button" onClick={controls.onSubmit} disabled={controls.disabled || !controls.draft.trim()}>{t("common.send")}</button>
          </div>
        </div>
      ) : item.text ? (
        <>
          <div className="user-message"><UserMessageText text={text} mentions={item.mentions} /></div>
          <div className="user-message-actions">
            <button type="button" aria-label={t("timeline.copyMessage")} title={t("common.copy")} onClick={() => controls.onCopy(visibleItem)}>
              {controls.copied ? <Check size="sm" /> : <Copy size="sm" />}
            </button>
            {controls.canEdit ? (
              <button type="button" aria-label={t("timeline.editMessage")} title={t("common.edit")} onClick={() => controls.onEdit(visibleItem)} disabled={controls.disabled}>
                <Pencil size="sm" />
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

function UserContexts({ contexts }: { contexts: PromptContextLabel[] }) {
  return <div className="user-message-contexts" aria-label={t("timeline.editorContext")}>
    {contexts.map((context, index) => <div className="user-message-context" key={`${context.kind}:${index}`} title={context.label}>
      <PromptContextIcon kind={context.kind} />
      <span>{context.label}</span>
    </div>)}
  </div>;
}

function UserAttachments({ attachments }: { attachments: ConversationAttachment[] }) {
  return <div className="user-message-attachments" aria-label={t("attachments.files")}>
    {attachments.map((attachment, index) => <div className="user-message-attachment" key={`${attachment.relativePath}:${index}`} title={`${attachment.relativePath} · ${formatBytes(attachment.size)}`}>
      <FileText size="sm" />
      <span>{attachment.relativePath}</span>
      <small>{attachment.kind}</small>
    </div>)}
  </div>;
}

function ShimmerText({ text, active = true, className, title, role }: {
  text: string;
  active?: boolean;
  className?: string;
  title?: string;
  role?: "status" | "alert";
}) {
  const classes = [className, active ? "activity-shimmer" : undefined].filter(Boolean).join(" ") || undefined;
  return (
    <span className={classes} title={title} role={role}>
      {text}
      {active ? <span className="activity-shimmer-highlight" aria-hidden="true">{text}</span> : null}
    </span>
  );
}

function ActiveWork({ display }: { display: TurnDisplay }) {
  return (
    <section className="work-activity work-activity-active">
      <ActiveWorkSummary display={display} />
      {display.work.length > 0 ? (
        <div className="active-work-items">
          <WorkItems items={display.work} images={display.user?.images} running activeRetryId={display.activeRetryId} />
        </div>
      ) : null}
    </section>
  );
}

/** Only the elapsed time changes every second, so only this line re-renders. */
function ActiveWorkSummary({ display }: { display: TurnDisplay }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!display.working) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [display.working]);
  const label = display.working ? t("timeline.workingFor", { duration: activeTurnDuration(display, now) }) : t("timeline.thinking");
  return (
    <div className={`work-summary work-summary-active${display.working ? "" : " work-summary-thinking"}`}>
      <ShimmerText text={label} active={!display.working} />
    </div>
  );
}

function CompletedWork({ display }: { display: TurnDisplay }) {
  if (display.status === "completed" && !display.user && display.finalMessages.length === 0 && display.messages.length === 0 && display.work.length > 0 &&
    display.work.every((item) => item.kind === "item" && item.item.type === "contextCompaction")) {
    return <WorkItems items={display.work} />;
  }
  const content = <div className="work-items">
    <WorkItems items={display.work} images={display.user?.images} failed={display.status === "failed"} />
    {display.status === "cancelled" && display.work.length === 0 ? (
      <div className="stopped-work-note">{display.hadThinking ? t("timeline.stoppedThinking") : t("timeline.stoppedBefore")}</div>
    ) : null}
  </div>;
  if (display.status === "cancelled" || display.status === "failed") {
    return (
      <section className={`work-activity ${display.status === "cancelled" ? "work-activity-stopped" : "work-activity-failed"}`}>
        <div className={`work-summary ${display.status === "cancelled" ? "work-summary-stopped" : "work-summary-failed"}`}>
          <span>{display.status === "cancelled" ? t("timeline.stoppedAfter", { duration: turnDuration(display) }) : t("timeline.workedFor", { duration: turnDuration(display) })}</span>
        </div>
        {content}
      </section>
    );
  }
  return (
    <LazyDetails className="work-activity" summary={
      <summary className="work-summary">
        <span>{t("timeline.workedFor", { duration: turnDuration(display) })}</span>
        <ChevronRight className="work-chevron" size="sm" />
      </summary>}>
      {content}
    </LazyDetails>
  );
}

function WorkItems({ items, images, failed = false, running = false, activeRetryId }: { items: TurnDisplay["work"]; images?: PromptImage[]; failed?: boolean; running?: boolean; activeRetryId?: string }) {
  const rendered = items.map((item) => {
    if (item.kind === "tool-group") return <ToolActivityGroup key={item.id} tools={item.tools} thinking={item.thinking} />;
    if (item.kind === "thinking") return <ThinkingActivity key={item.id} />;
    if (item.item.type === "retry") return <AgentErrorActivity key={item.item.id} error={item.item.error} retry={item.item} active={item.item.id === activeRetryId} />;
    return <TimelineItem
      key={item.item.id}
      item={item.item}
      images={item.item.type === "imageRead" ? images : undefined}
      hideError={item.item.type === "agentMessage" && Boolean(item.item.error)}
    />;
  });
  if (failed || running) {
    const hasFailedRetry = items.some((work) => work.kind === "item" && work.item.type === "retry" && work.item.status === "failed");
    const error = items.findLast((work) => work.kind === "item" && work.item.type === "agentMessage" && work.item.error &&
      (failed || work.item.id === terminalAgentItemId(work.item.turnId)));
    if (!hasFailedRetry && error?.kind === "item" && error.item.type === "agentMessage" && error.item.error) {
      rendered.push(<AgentErrorActivity key="turn-connection-error" error={error.item.error} />);
    }
  }
  return rendered;
}

/** Tools that end in one image, video or 3D file, so a running call can hold its place. */
const GENERATING_TOOLS = new Set(["generate_image", "generate_video", "generate_3d_asset", "animate_3d_asset"]);

function ToolActivityGroup({ tools, thinking }: { tools: ToolItem[]; thinking: boolean }) {
  const { projectId } = useContext(WorkspaceLinkContext);
  const artifacts = useMemo(() => collectArtifacts(tools), [tools]);
  const pending = tools.filter((tool) => tool.type === "dynamicToolCall" && GENERATING_TOOLS.has(tool.tool) && (tool.status === "preparing" || tool.status === "inProgress")).length;
  // An agent may run its calls one at a time: the one running names the group, not those behind it.
  const busy = tools.some((tool) => tool.status === "inProgress");
  const runningTool = tools.findLast((tool) => tool.status === "inProgress") ?? tools.findLast((tool) => tool.status === "preparing");
  const plugins = useContext(PluginsContext);
  const runningPresentation = runningTool ? toolPresentation(runningTool, plugins) : undefined;
  const runningLabel = runningTool && runningPresentation ? runningToolGroupLabel(runningTool, runningPresentation.label, plugins) : undefined;
  const showThinking = thinking && !runningTool;
  const summaryLabel = showThinking ? t("timeline.thinking") : runningLabel ?? toolGroupSummary(tools, plugins);
  return (<>
    <LazyDetails className="tool-activity-group" summary={
      <summary className={`tool-group-summary${showThinking ? " tool-group-summary-thinking" : ""}`}>
        {showThinking ? null : <ToolGlyph presentation={runningPresentation ?? { icon: toolGroupIcon(tools) }} />}
        <ShimmerText text={summaryLabel} active={Boolean(runningTool || showThinking)} className="tool-label" title={summaryLabel} role={showThinking ? "status" : undefined} />
        <ChevronRight className="tool-group-chevron" size="sm" aria-hidden="true" />
      </summary>}>
      <div className="tool-group-items">
        {tools.map((tool) => <ToolActivity key={tool.id} item={tool} completed={tool.status === "completed" || tool.status === "failed"} queued={busy && isQueued(tool)} />)}
      </div>
    </LazyDetails>
    {/* Outside the fold, so a result shows without opening the calls that made it. */}
    <ArtifactStrip projectId={projectId} artifacts={artifacts} pending={pending} />
  </>);
}

type ToolIcon = IconComponent | typeof GodotIcon;

/** A tool's icon, or the plugin's own for a plugin's tool. */
function ToolGlyph({ presentation }: { presentation: { icon: ToolIcon; plugin?: PluginToolPlugin } }) {
  const Icon = presentation.icon;
  return presentation.plugin
    ? <span className="tool-brand-icon tool-plugin-glyph" aria-hidden="true"><PluginGlyph plugin={presentation.plugin} size={13} /></span>
    : <Icon size={13} aria-hidden="true" />;
}

function toolGroupIcon(tools: ToolItem[]): ToolIcon {
  if (tools.some((tool) => tool.type === "dynamicToolCall" && tool.tool === "generate_image")) return WandSparkles;
  if (tools.some((tool) => tool.type === "dynamicToolCall" && (tool.tool === "edit" || tool.tool === "write"))) return Pencil;
  if (tools.some((tool) => tool.type === "dynamicToolCall" && (tool.tool === "read" || tool.tool === "ls"))) return FileText;
  if (tools.some((tool) => tool.type === "dynamicToolCall" && (tool.tool === "grep" || tool.tool === "find"))) return Search;
  if (tools.some((tool) => tool.type === "dynamicToolCall" && tool.tool === "bash")) return Terminal;
  if (tools.some((tool) => tool.type === "dynamicToolCall" && tool.tool === "game_use")) return Gamepad2;
  const named = tools.find((tool) => tool.type === "dynamicToolCall" && builtInToolIcon(tool.tool));
  if (named?.type === "dynamicToolCall") return builtInToolIcon(named.tool)!;
  const mcpCalls = tools.filter((tool): tool is Extract<ToolItem, { type: "mcpToolCall" }> => tool.type === "mcpToolCall");
  if (mcpCalls.some((call) => mcpToolBrand(call) === "godot")) return GodotIcon;
  if (mcpCalls.length > 0) return Plug;
  return Toolbox;
}

function turnDuration(display: TurnDisplay): string {
  return formatRoundedDuration(display.durationMs);
}

function formatRoundedDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return t("timeline.duration.seconds", { seconds: 0 });
  const seconds = Math.max(1, Math.round(milliseconds / 1_000));
  return durationLabel(seconds);
}

function activeTurnDuration(display: TurnDisplay, now: number): string {
  const workTimestamps = display.work.flatMap((item) => {
    if (item.kind === "item") return [item.item.timestamp];
    if (item.kind === "tool-group") return item.tools.map((tool) => tool.timestamp);
    return [];
  });
  const startedAt = [display.user?.timestamp, ...workTimestamps]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    .reduce((earliest, value) => Math.min(earliest, value), now);
  return formatDuration(Math.max(0, now - startedAt));
}

function compactionStats(tokensBefore: number, estimatedTokensAfter?: number): string {
  const formatter = new Intl.NumberFormat(language);
  const before = formatter.format(tokensBefore);
  return estimatedTokensAfter === undefined
    ? t("timeline.compactedFrom", { before })
    : t("timeline.compactedFromTo", { before, after: formatter.format(estimatedTokensAfter) });
}

function compactionLabel(item: Extract<ThreadItem, { type: "contextCompaction" }>): string {
  if (item.error) return item.error.message;
  if (item.status === "completed") return t("timeline.compaction.completed");
  if (item.status === "cancelled") return t("timeline.compaction.cancelled");
  if (item.status === "failed") return t("timeline.compaction.failed");
  return t("timeline.compaction.running");
}

function formatDuration(milliseconds: number): string {
  return durationLabel(Math.floor(milliseconds / 1_000));
}

function durationLabel(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? t("timeline.duration.minutes", { minutes, seconds: seconds % 60 }) : t("timeline.duration.seconds", { seconds });
}

function ThinkingActivity() {
  return (
    <div className="thinking-activity" role="status">
      <ShimmerText text={t("timeline.thinking")} />
    </div>
  );
}

function TimelineItem({ item, images, hideError = false }: { item: ThreadItem; images?: PromptImage[]; hideError?: boolean }) {
  const workspaceLinks = useContext(WorkspaceLinkContext);
  if (item.type === "reasoning") return null;
  if (item.type === "userInputRequest") return <LazyDetails className="questionnaire-outcome" summary={
    <summary className={`timeline-event timeline-event-expandable${item.status === "completed" ? "" : " timeline-event-muted"}`}>
      <ChatSquare size="sm" aria-hidden="true" />
      <span>{t(item.autoAnswered ? "questionnaire.answeredAutomatically" : item.status === "completed" ? "questionnaire.answered" : "questionnaire.notAnswered")}</span>
      <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" />
    </summary>}>
    <dl className="questionnaire-answers">{item.questions.map((question) => {
      const answer = item.answers?.find((answer) => answer.questionId === question.id);
      return <div key={question.id}>
        <dt>{question.prompt}</dt>
        {answer ? <dd>{answer.label}</dd> : null}
      </div>;
    })}</dl>
  </LazyDetails>;
  if (item.type === "modelChange") {
    return (
      <div className="model-change-event" role="status">
        <span>{t("timeline.switchedTo", { model: item.name ?? item.model.id })}</span>
      </div>
    );
  }
  if (item.type === "imageRead") {
    const label = item.count === 1 ? t("timeline.viewedImage") : t("timeline.viewedImages", { count: item.count });
    if (images?.length) {
      return (
        <LazyDetails className="image-read-details" summary={
          <summary className="timeline-event timeline-event-expandable">
            <Image size="sm" aria-hidden="true" />
            <span>{label}</span>
            <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" />
          </summary>}>
          <ImageGallery className="image-read-previews" images={images}
            alt={(index) => images[index]!.name ?? t("timeline.viewedImageName", { number: index + 1 })} />
        </LazyDetails>
      );
    }
    return (
      <div className="timeline-event">
        <Image size="sm" aria-hidden="true" />
        <span>{label}</span>
      </div>
    );
  }
  if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") return <ToolActivity item={item} />;
  if (item.type === "approvalRequest") {
    const label = approvalOutcomeLabel(item);
    return (
      <div className={`timeline-event${item.status === "completed" && item.decision !== "deny" ? "" : " timeline-event-muted"}`} title={label}>
        <Terminal size="sm" aria-hidden="true" />
        <span className="approval-outcome">{label}</span>
      </div>
    );
  }
  if (item.type === "contextCompaction") {
    const label = compactionLabel(item);
    const icon = <Diskette size="sm" aria-hidden="true" />;
    const shimmering = item.status === "inProgress";
    if (item.status === "completed" && item.summary) {
      return (
        <LazyDetails className="compaction-details" summary={
          <summary className="timeline-event timeline-event-expandable">
            {icon}
            <ShimmerText text={label} active={shimmering} />
            <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" />
          </summary>}>
          <div className="compaction-content">
            {item.tokensBefore !== undefined ? <p className="compaction-stats">{compactionStats(item.tokensBefore, item.estimatedTokensAfter)}</p> : null}
            <MarkdownContent text={item.summary} {...workspaceLinks} />
          </div>
        </LazyDetails>
      );
    }
    return (
      <div className={`timeline-event${item.status === "failed" ? " timeline-event-error" : ""}`}>
        {icon}
        <ShimmerText text={label} active={shimmering} />
      </div>
    );
  }
  if (item.type === "proposedPlan") {
    return (
      <section className="proposed-plan" aria-label={t("proposedPlan.label")}>
        <span className="chat-card-kind">{t("proposedPlan.label")}</span>
        <MarkdownContent text={item.markdown} {...workspaceLinks} />
      </section>
    );
  }
  if (item.type === "agentMessage") {
    if (!item.text && item.status === "completed") return null;
    if (!item.text.trim() && hideError) return null;
    const message = (
      <div className={`assistant-message assistant-${item.status}`}>
        {item.text ? <MarkdownContent text={item.text} {...workspaceLinks} /> : null}
        {item.status === "cancelled" && !item.text ? <span className="muted-text">{t("timeline.stopped")}</span> : null}
        {item.status === "interrupted" && !item.text ? <span className="muted-text">{t("timeline.interrupted")}</span> : null}
      </div>
    );
    if (!item.error || hideError) return message;
    return (
      <>
        {message}
        <AgentErrorActivity error={item.error} />
      </>
    );
  }
  return null;
}

function AgentErrorActivity({ error, retry, active = false }: { error: ThreadItemError; retry?: Extract<ThreadItem, { type: "retry" }>; active?: boolean }) {
  if (!retry || retry.status === "failed") return <AgentErrorCard error={error} />;
  const shimmering = active && retry.status === "inProgress";
  const label = retry.attempt === undefined
    ? t("timeline.reconnectingUnknown")
    : retry.maxAttempts === undefined
      ? t("timeline.reconnectingAttempt", { attempt: retry.attempt })
      : t("timeline.reconnecting", { attempt: retry.attempt, max: retry.maxAttempts });
  return (
    <LazyDetails className="connection-activity-details" summary={
      <summary className="tool-activity tool-row timeline-activity connection-activity">
        <RefreshCw size="sm" aria-hidden="true" />
        <ShimmerText text={label} active={shimmering} className="tool-label" title={label} role={shimmering ? "status" : undefined} />
        <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" />
      </summary>}>
      <AgentErrorDetails error={error} />
    </LazyDetails>
  );
}

const NETWORK_ERRORS = new Set(["dns_error", "connection_refused", "connection_reset", "timeout", "tls_error", "network_error"]);

/** The settings page that fixes an error, where its guidance points there. */
function errorSettings(code: ThreadItemError["code"]): SettingsSection | undefined {
  if (code === "runtime_incompatible" || code === "runtime_probe_failed") return "agents";
  if (code === "model_not_configured" || code === "authentication_failed") return "providers";
  return code && NETWORK_ERRORS.has(code) ? "network" : undefined;
}

/**
 * A turn that ended on an error: what happened and what to do, with the
 * provider's own response behind Details, the same rows the copy button takes.
 */
function AgentErrorCard({ error }: { error: ThreadItemError }) {
  const [open, setOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const copied = copyStatus === "copied";
  useEffect(() => { setCopyStatus("idle"); }, [error]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopyStatus("idle"), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const presentation = agentErrorPresentation(error);
  const preview = error.code ? "" : error.message.replace(/\s+/g, " ").trim();
  const settings = errorSettings(error.code);
  const limitResume = useContext(LimitResumeContext);
  const retry = useContext(RetryContext);
  async function copyDiagnostics() {
    try {
      await navigator.clipboard.writeText(agentErrorDiagnosticText(error));
      setCopyStatus("copied");
    } catch { setCopyStatus("failed"); }
  }
  return (
    <div className="agent-error-card" role="alert">
      <div className="agent-error-head">
        <DangerCircle size="sm" aria-hidden="true" />
        <strong>{presentation.title}</strong>
      </div>
      {preview ? <p className="agent-error-preview" title={preview}>{preview}</p> : null}
      <p className="agent-error-text">{presentation.message}</p>
      {open ? (
        <dl className="agent-error-rows">{agentErrorDiagnosticRows(error).map(([label, value], index) => <div key={`${label}:${index}`}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      ) : null}
      {copyStatus === "failed" ? <p className="agent-error-text" role="status">{t("timeline.copyFailed")}</p> : null}
      {limitResume && limitResume.state !== "skipped" ? <div className="agent-error-resume">
        <span>{t(limitResume.state === "armed" ? "timeline.limitResume.armed" : "timeline.limitResume.off", { time: scheduleTime(limitResume.at) })}</span>
        <Switch size="sm" label={t("timeline.limitResume.label")} checked={limitResume.state === "armed"} onChange={(on) => limitResume.onChange?.(on)} />
      </div> : null}
      <div className="agent-error-actions">
        {retry ? <Button size="sm" variant="primary" icon={<RefreshCw size="sm" />} disabled={retry.disabled} onClick={retry.onRetry}>{t("common.retry")}</Button> : null}
        {settings ? <Button size="sm" onClick={() => { window.location.hash = settingsHash(settings); }}>{t("timeline.openSettings")}</Button> : null}
        <span className="agent-error-spacer" />
        {open ? <Button size="sm" variant="ghost" onClick={() => void copyDiagnostics()}>{copied ? t("timeline.diagnosticsCopied") : t("timeline.copyDiagnostics")}</Button> : null}
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? t("timeline.hideDetails") : t("timeline.showDetails")}</Button>
      </div>
    </div>
  );
}

function AgentErrorDetails({ error }: { error: ThreadItemError }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const copied = copyStatus === "copied";
  useEffect(() => { setCopyStatus("idle"); }, [error]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopyStatus("idle"), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const rows = agentErrorDiagnosticRows(error);
  async function copyDiagnostics() {
    try {
      await navigator.clipboard.writeText(agentErrorDiagnosticText(error));
      setCopyStatus("copied");
    } catch { setCopyStatus("failed"); }
  }
  return (
    <div className="connection-activity-diagnostics">
      <dl className="connection-activity-error">{rows.map(([label, value], index) => <div key={`${label}:${index}`}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {copyStatus === "failed" ? <p className="connection-activity-guidance" role="status">{t("timeline.copyFailed")}</p> : null}
      <button type="button" className="connection-activity-copy" aria-label={copied ? t("timeline.diagnosticsCopied") : t("timeline.copyDiagnostics")} title={copied ? t("common.copied") : t("timeline.copyDiagnostics")} onClick={() => void copyDiagnostics()}>
        {copied ? <Check size="sm" aria-hidden="true" /> : <Copy size="sm" aria-hidden="true" />}
      </button>
    </div>
  );
}

/** A call the agent has finished writing and not started, as when it waits for the one before it. */
function isQueued(item: ToolItem): boolean {
  return item.type === "dynamicToolCall" && item.status === "preparing" && item.arguments !== undefined;
}

function ToolActivity({ item, completed = false, queued = false }: { item: Extract<ThreadItem, { type: "dynamicToolCall" | "mcpToolCall" }>; completed?: boolean; queued?: boolean }) {
  const plugins = useContext(PluginsContext);
  const presentation = completed ? completedToolPresentation(item, plugins) : toolPresentation(item, plugins);
  const label = item.status === "preparing" && item.type === "dynamicToolCall"
    ? queued ? t("timeline.queued", { tool: toolDisplayName(item.tool, plugins) }) : preparingToolLabel(item.tool, plugins)
    : presentation.label;
  const expandable = hasToolDetails(item);
  const row = (
    <div className={`tool-activity tool-row${expandable ? " tool-row-expandable" : ""} timeline-activity tool-${item.status}`}>
      <ToolGlyph presentation={presentation} />
      <span className="tool-label" title={label}>{label}</span>
      {item.type === "dynamicToolCall" && ["edit", "write"].includes(item.tool) && item.status === "completed" && item.lineChanges ? <ChangeCounts lines={item.lineChanges} /> : null}
      {expandable ? <ChevronRight className="tool-detail-chevron" size="xs" aria-hidden="true" /> : null}
      <span className="tool-result" aria-label={item.status}>
        {item.status === "failed" ? <X size="xs" /> : null}
      </span>
    </div>
  );
  if (!expandable) return row;
  return (
    <LazyDetails className="tool-activity-details" summary={<summary>{row}</summary>}>
      <ToolDetails item={item} />
    </LazyDetails>
  );
}

function ToolDetails({ item }: { item: ToolCallItem }) {
  const args = record(item.arguments);
  if (item.type === "dynamicToolCall" && item.tool === "web_search") return <WebSearchDetails item={item} args={args} />;
  if (item.type === "dynamicToolCall" && item.tool === "bash") return <ShellDetails item={item} command={text(args?.command)} />;
  if (item.type === "dynamicToolCall" && ["read", "grep", "find", "ls"].includes(item.tool)) return <FileOperationDetails item={item} args={args} />;
  if (item.type === "dynamicToolCall" && ["edit", "write"].includes(item.tool)) return <FileChangeDetails item={item} args={args} />;
  return <StructuredToolDetails item={item} />;
}

function WebSearchDetails({ item, args }: { item: Extract<ThreadItem, { type: "dynamicToolCall" }>; args: Record<string, unknown> | undefined }) {
  const query = text(args?.query);
  return <div className="tool-details">
    {query ? <ToolDetailBlock label={t("timeline.detail.query")}><code>{query}</code></ToolDetailBlock> : null}
    {item.webSearch ? <ToolDetailBlock label={t("timeline.detail.provider")}><code>{item.webSearch.providerName}</code></ToolDetailBlock> : null}
    {item.webSearch?.fallbackFrom ? <p className="tool-details-truncated">{t("timeline.detail.fallback", { provider: providerLabel(item.webSearch.fallbackFrom) })}</p> : null}
    {item.output ? <ToolDetailBlock label={t("timeline.detail.results")}><pre>{item.output}</pre></ToolDetailBlock> : null}
    {item.truncated ? <p className="tool-details-truncated">{t("timeline.detail.resultsTruncated")}</p> : null}
    {!item.output && item.status === "failed" ? <p className="tool-details-error">{t("timeline.detail.webSearchFailed")}</p> : null}
  </div>;
}

function ShellDetails({ item, command }: { item: ToolCallItem; command: string }) {
  return <div className="tool-details tool-shell-details">
    <ToolDetailBlock label={t("timeline.detail.shell")}><pre className="tool-shell-command"><span className="tool-shell-prompt">$</span> {command || t("timeline.detail.command")}</pre></ToolDetailBlock>
    {item.output ? <pre className="tool-shell-output">{item.output}</pre> : null}
    {item.truncated ? <p className="tool-details-truncated">{t("timeline.detail.outputTruncated")}</p> : null}
    {!item.output && item.status === "failed" ? <p className="tool-details-error">{t("timeline.detail.commandFailed")}</p> : null}
  </div>;
}

function FileOperationDetails({ item, args }: { item: ToolCallItem; args: Record<string, unknown> | undefined }) {
  return <div className="tool-details">
    {item.images?.length ? <ToolImagePreviews images={item.images} /> : null}
    {fileOperationContext(item.tool, args)}
    {item.output ? <ToolDetailBlock label={t("timeline.detail.result")}><pre>{item.output}</pre></ToolDetailBlock> : null}
    {item.truncated ? <p className="tool-details-truncated">{t("timeline.detail.resultTruncated")}</p> : null}
    {!item.output && item.status === "failed" ? <p className="tool-details-error">{t("timeline.detail.operationFailed")}</p> : null}
  </div>;
}

function FileChangeDetails({ item, args }: { item: ToolCallItem; args: Record<string, unknown> | undefined }) {
  const completed = item.type === "dynamicToolCall" && item.status === "completed";
  const diff = completed ? item.fileDiff : undefined;
  const files = completed ? item.fileDiffs : undefined;
  const mayBePartial = item.type === "dynamicToolCall" && item.status === "failed" && item.fileChangeMayBePartial;
  return <div className="tool-details">
    {files?.length ? files.map((file, index) => <ToolDetailBlock key={index} label={fileChangeLabel(file)}>
      <code>{file.path}</code>
      {file.change === "write" ? <>
        <p className="turn-changes-note">{t("timeline.detail.beforeWriteUnavailable")}</p>
        {file.hunks.length ? <pre>{file.hunks.flat().map((line) => line.text).join("\n")}</pre> : null}
        {file.truncated ? <p className="tool-details-truncated">{t("timeline.detail.outputTruncated")}</p> : null}
      </> : <ToolDiff diff={file} sameLines={file.change === "update" && !file.from && !file.truncated} />}
    </ToolDetailBlock>) : <>
      <ToolDetailBlock label={t("timeline.detail.file")}><code>{text(args?.path) || text(args?.file_path) || t("timeline.detail.unknownFile")}</code></ToolDetailBlock>
      {diff ? <ToolDetailBlock label={t("timeline.detail.diff")}><ToolDiff diff={diff} /></ToolDetailBlock> : null}
    </>}
    {item.output ? <ToolDetailBlock label={t("timeline.detail.result")}><pre>{item.output}</pre></ToolDetailBlock> : null}
    {item.truncated ? <p className="tool-details-truncated">{t("timeline.detail.resultTruncated")}</p> : null}
    {mayBePartial ? <p className="tool-details-error">{t("timeline.detail.fileChangeMayBePartial")}</p>
      : !item.output && item.status === "failed" ? <p className="tool-details-error">{t("timeline.detail.fileChangeFailed")}</p> : null}
  </div>;
}

/** `sameLines`: whether a diff without hunks means only line endings or permissions changed. */
function ToolDiff({ diff, sameLines = true }: { diff: { hunks: DiffHunk[]; truncated?: boolean }; sameLines?: boolean }) {
  return <>
    {diff.hunks.length ? <FileDiff hunks={diff.hunks} /> : sameLines ? <p className="turn-changes-note">{t("checkpoints.sameLines")}</p> : null}
    {diff.truncated ? <p className="tool-details-truncated">{t("timeline.detail.diffTruncated")}</p> : null}
  </>;
}

function fileChangeLabel(file: FileDiffPreview): string {
  if (file.change === "add") return t("timeline.detail.addedFile");
  if (file.change === "write") return t("timeline.detail.writtenFile");
  if (file.change === "delete") return t("timeline.detail.deletedFile");
  return file.from ? t("timeline.detail.movedFile", { path: file.from }) : t("timeline.detail.file");
}

function StructuredToolDetails({ item }: { item: ToolCallItem }) {
  return (
    <div className="tool-details">
      {item.images?.length ? <ToolImagePreviews images={item.images} /> : null}
      {item.arguments !== undefined ? <ToolDetailBlock label={t("timeline.detail.input")}><pre>{formatToolValue(item.arguments)}</pre></ToolDetailBlock> : null}
      {item.output ? <ToolDetailBlock label={t("timeline.detail.output")}><pre>{item.output}</pre></ToolDetailBlock> : null}
      {item.truncated ? <p className="tool-details-truncated">{t("timeline.detail.outputTruncated")}</p> : null}
      {!item.output && item.status === "failed" ? <p className="tool-details-error">{t("timeline.detail.toolFailed")}</p> : null}
    </div>
  );
}

function ToolImagePreviews({ images }: { images: PromptImage[] }) {
  return <ImageGallery className="tool-result-images" images={images}
    alt={(index) => images[index]!.name ?? (images.length === 1 ? t("timeline.detail.toolImage") : t("timeline.detail.toolImageNumber", { number: index + 1 }))} />;
}

function fileOperationContext(tool: string, args: Record<string, unknown> | undefined): ReactNode {
  const path = text(args?.path) || text(args?.file_path);
  const query = text(args?.pattern) || text(args?.query);
  if (tool === "read") return path ? <ToolDetailBlock label={t("timeline.detail.file")}><code>{path}</code></ToolDetailBlock> : null;
  if (query && path) return <ToolDetailBlock label={t("timeline.detail.search")}><code>{t("timeline.detail.queryIn", { query, path })}</code></ToolDetailBlock>;
  if (query) return <ToolDetailBlock label={t("timeline.detail.search")}><code>{query}</code></ToolDetailBlock>;
  return path ? <ToolDetailBlock label={t("timeline.detail.path")}><code>{path}</code></ToolDetailBlock> : null;
}

function ToolDetailBlock({ label, children }: { label: string; children: ReactNode }) {
  return <div className="tool-detail-block"><span className="tool-detail-label">{label}</span>{children}</div>;
}

function hasToolDetails(item: ToolCallItem): boolean {
  if (item.status === "failed" || item.truncated) return true;
  if (item.type === "mcpToolCall") return item.arguments !== undefined || Boolean(item.output) || Boolean(item.images?.length);
  if (item.tool === "bash") return Boolean(text(record(item.arguments)?.command) || item.output);
  if (["edit", "write"].includes(item.tool)) return Boolean(item.output || item.fileDiff || item.fileDiffs?.length);
  if (["read", "grep", "find", "ls"].includes(item.tool)) return Boolean(item.output || item.images?.length);
  return item.arguments !== undefined || Boolean(item.output) || Boolean(item.images?.length);
}

function formatToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A row of small results. Each opens whole; `pending` holds a place for every one still being made. */
function ArtifactStrip({ projectId, artifacts, pending }: { projectId?: string; artifacts: ToolArtifact[]; pending: number }) {
  if (!projectId || artifacts.length + pending === 0) return null;
  return <div className="tool-artifact-strip">
    {artifacts.map((artifact) => artifact.type === "model"
      ? <ModelResult key={artifact.path} projectId={projectId} path={artifact.path} />
      : <ArtifactThumbnail key={artifact.path} projectId={projectId} artifact={artifact} />)}
    {Array.from({ length: pending }, (_, index) => <span key={index} className="tool-artifact-tile tool-artifact-pending" role="status" aria-label={t("timeline.generating")}>
      <Spinner size="md" aria-hidden="true" />
    </span>)}
  </div>;
}

function ModelResult({ projectId, path }: { projectId: string; path: string }) {
  const [open, setOpen] = useState(false);
  const revision = useContext(ModelRevision);

  const name = path.split("/").at(-1) ?? path;
  const titleId = useId();
  return <div className="tool-artifact-tile" title={name}>
    <button type="button" className="tool-artifact-open" aria-label={t("imageViewer.open", { name })} onClick={() => setOpen(true)}>
      <ModelThumbnail project={projectId} path={path} revision={revision} label={name} />
    </button>
    {open ? createPortal(<AssetDialogShell title={name} labelledBy={titleId} footer={null} onClose={() => setOpen(false)}
      preview={<ResultModelPreview projectId={projectId} path={path} revision={revision} label={name} />} />, document.body) : null}
  </div>;
}

function ResultModelPreview({ projectId, path, revision, label }: { projectId: string; path: string; revision: number; label: string }) {
  const preview = useWorkspaceAssetUrl(projectId, path, revision, undefined, true, true);
  if (preview.url) return <AssetMedia type="model" url={preview.url} label={label} />;
  return preview.error ? <span role="alert">{preview.error}</span> : <span role="status">{t("modelPreview.loading")}</span>;
}

function ArtifactThumbnail({ projectId, artifact }: { projectId: string; artifact: ToolArtifact }) {
  const [preview, setPreview] = useState<{ url: string; blob: Blob }>();
  const [open, setOpen] = useState(false);
  const [target, visible] = useNearViewport<HTMLDivElement>();
  const titleId = useId();

  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let objectUrl: string | undefined;
    setPreview(undefined);
    void getWorkspaceAsset(projectId, artifact.path).then((blob) => {
      if (disposed) return;
      objectUrl = URL.createObjectURL(blob);
      setPreview({ url: objectUrl, blob });
    }).catch(() => undefined);
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifact.path, projectId, visible]);
  const name = artifact.path.split("/").at(-1) ?? artifact.path;
  if (artifact.type === "image") {
    return <div ref={target} className="tool-artifact-tile" title={name}>{preview
      ? <ImageGallery className="tool-generated-image-gallery" images={[{ ...preview, name }]} alt={() => t("timeline.generatedImage")} />
      : null}</div>;
  }
  const label = t("timeline.generatedVideo");
  return <div ref={target} className="tool-artifact-tile" title={name}>
    {preview ? <button type="button" className="tool-artifact-open" aria-label={t("imageViewer.open", { name: label })} onClick={() => setOpen(true)}>
      <video src={preview.url} muted playsInline preload="metadata" onLoadedMetadata={(event) => { event.currentTarget.currentTime = 0.01; }} />
      <span className="tool-artifact-badge" aria-hidden="true"><Film size="xs" /></span>
    </button> : null}
    {/* In the page body: a chat column can be narrower than the window the dialog covers. */}
    {open && preview ? createPortal(<AssetDialogShell title={name} labelledBy={titleId} footer={null} onClose={() => setOpen(false)}
      preview={<AssetMedia type={artifact.type} url={preview.url} label={label} />} />, document.body) : null}
  </div>;
}

function preparingToolLabel(toolName: string, plugins: ConversationCapabilities["plugins"]): string {
  switch (toolName) {
    case "bash":
    case "read":
    case "write":
    case "edit":
    case "web_search":
    case "mcp":
    case "game_use":
    case "tool": return t(`timeline.preparing.${toolName}`);
    default: return t("timeline.preparing.other", { tool: toolDisplayName(toolName, plugins) });
  }
}

function runningToolGroupLabel(item: ToolCallItem, label: string, plugins: ConversationCapabilities["plugins"]): string {
  if (item.type === "mcpToolCall") return label;
  switch (item.tool) {
    case "edit":
    case "write": return t("timeline.group.edit");
    case "read": return t("timeline.group.read");
    case "grep":
    case "find": return t("timeline.group.search");
    case "ls": return t("timeline.group.list");
    case "web_search": return t("timeline.group.web");
    default: return item.status === "preparing" ? preparingToolLabel(item.tool, plugins) : label;
  }
}

type ToolPresentation = { icon: ToolIcon; label: string; plugin?: PluginToolPlugin };

function toolPresentation(item: Extract<ThreadItem, { type: "dynamicToolCall" | "mcpToolCall" }>, plugins: ConversationCapabilities["plugins"]): ToolPresentation {
  if (item.type === "mcpToolCall") {
    return { icon: mcpToolBrand(item) === "godot" ? GodotIcon : Plug, label: mcpToolLabel(item) };
  }
  const toolName = item.tool;
  const args = item.arguments;
  const values = record(args);
  switch (toolName) {
    case "bash": return { icon: Terminal, label: t("timeline.running", { command: text(values?.command) || t("timeline.detail.command") }) };
    case "edit": return { icon: Pencil, label: withTarget("editing", values) };
    case "write": return { icon: FileText, label: withTarget("writing", values) };
    case "read": return { icon: FileText, label: withTarget("reading", values) };
    case "grep": return { icon: Search, label: searchLabel("searchingFor", values) };
    case "find": return { icon: Search, label: searchLabel("finding", values) };
    case "ls": return { icon: FileText, label: withTarget("listing", values) };
    case "web_search": return { icon: Search, label: searchLabel("searchingWeb", values) };
    case "game_use": return { icon: Gamepad2, label: playtestLabel(values, false) };
    default: return namedToolPresentation(toolName, plugins, false);
  }
}

function completedToolPresentation(item: Extract<ThreadItem, { type: "dynamicToolCall" | "mcpToolCall" }>, plugins: ConversationCapabilities["plugins"]): ToolPresentation {
  if (item.type === "mcpToolCall") {
    return { icon: mcpToolBrand(item) === "godot" ? GodotIcon : Plug, label: mcpToolLabel(item) };
  }
  const toolName = item.tool;
  const args = item.arguments;
  const values = record(args);
  switch (toolName) {
    case "bash": return { icon: Terminal, label: t("timeline.ran", { command: text(values?.command) || t("timeline.detail.command") }) };
    case "edit":
    case "write": return {
      icon: Pencil,
      label: item.status === "failed" && item.fileChangeMayBePartial
        ? t("timeline.detail.fileChangeIncomplete")
        : withTarget("edited", values),
    };
    case "read": return { icon: FileText, label: withTarget("read", values) };
    case "grep": return { icon: Search, label: searchLabel("searchedFor", values) };
    case "find": return { icon: Search, label: searchLabel("searchedFor", values) };
    case "ls": return { icon: FileText, label: withTarget("listed", values) };
    case "web_search": return { icon: Search, label: searchLabel("searchedWeb", values) };
    case "game_use": return { icon: Gamepad2, label: playtestLabel(values, true) };
    default: return namedToolPresentation(toolName, plugins, true);
  }
}

/** One of OhMyGame's own tools by its texts, a plugin's under the plugin, and any other by its name in words. */
function namedToolPresentation(toolName: string, plugins: ConversationCapabilities["plugins"], completed: boolean): ToolPresentation {
  const builtIn = builtInTool(toolName);
  if (builtIn) return { icon: builtIn.icon, label: completed ? builtIn.done() : builtIn.running };
  const plugin = pluginTool(toolName, plugins);
  if (plugin) return { icon: Plug, plugin: plugin.plugin, label: t("timeline.pluginTool", { plugin: plugin.plugin.displayName, tool: plugin.tool }) };
  const name = humanizeIdentifier(toolName);
  return { icon: Toolbox, label: completed ? t("timeline.used", { tool: name }) : name };
}

function playtestLabel(values: Record<string, unknown> | undefined, completed: boolean): string {
  const operation = text(values?.operation);
  switch (operation) {
    case "open":
    case "inspect":
    case "capture":
    case "close": return t(`timeline.playtest.${operation}.${completed ? "done" : "running"}`);
    case "act": {
      const count = Array.isArray(values?.actions) ? values.actions.length : 0;
      return t(`timeline.playtest.${count === 1 ? "action" : "actions"}.${completed ? "done" : "running"}`);
    }
    default: return t(`timeline.playtest.other.${completed ? "done" : "running"}`);
  }
}

function providerLabel(provider: "exa" | "parallel" | "custom"): string {
  return provider === "exa" ? "Exa" : provider === "parallel" ? "Parallel" : t("timeline.detail.customProvider");
}

function searchLabel(action: "searchingFor" | "finding" | "searchingWeb" | "searchedFor" | "searchedWeb", values: Record<string, unknown> | undefined): string {
  const query = text(values?.pattern) || text(values?.query);
  const target = text(values?.path) || text(values?.file_path);
  if (query && target) return t(`timeline.search.${action}.queryIn`, { query, target });
  if (query) return t(`timeline.search.${action}.query`, { query });
  return target ? t(`timeline.search.${action}.filesIn`, { target }) : t(`timeline.search.${action}.files`);
}

function withTarget(action: "editing" | "writing" | "reading" | "listing" | "edited" | "read" | "listed", values: Record<string, unknown> | undefined): string {
  const target = text(values?.path) || text(values?.file_path);
  return target ? t(`timeline.target.${action}.with`, { target }) : t(`timeline.target.${action}.without`);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
