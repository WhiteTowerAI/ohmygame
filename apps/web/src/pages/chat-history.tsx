// The chat panel's history, as OhMyGame's (conversation-menu.tsx): the project's chats to switch between, rename and
// archive, a search once there are many, the archived ones to bring back or delete for good, and what the shown chat's
// agent is told (conversation-instructions-dialog.tsx).
import type { ChatSummary } from "@omg/protocol";
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react";
import { cancelChatPrefetch, scheduleChatPrefetch } from "../chat-cache.ts";
import { useCopied } from "../clipboard.ts";
import { download } from "../download.ts";
import { ago } from "../engine.ts";
import { pathName } from "../paths.ts";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Archive, Check, ChevronLeft, Copy, Download, FileText, History, MessageSquarePlus, MoreHorizontal, PanelToggle, Pencil, RotateCcw, Search, Spinner, Trash2, X } from "../icons.ts";
import { Alert, Button, Checkbox, CodeBlock, Collapsible, Dialog, DropdownMenu, Empty, Field, IconButton, Loading, MenuAtPoint, type MenuEntry, Popover, RadioGroup, Select, Skeleton, useToast } from "../ui/index.ts";
import { alertChatKey, selectProjectChatNotice } from "../run-alert-state.ts";
import { useProjectAlerts } from "../run-alerts.ts";
import type { ChatExportData, ChatExportScope, ChatInstructions, ChatState } from "./chat.tsx";

/** Below this many chats the list fits at a glance and needs no search. */
const SEARCH_FROM = 8;

const titleOf = (chat: ChatSummary) => chat.title || t("chat.newConversation");

export interface ChatExportTarget {
  id: string;
  title: string;
  /** True when rewound/folded turns are known to exist, false when known absent, undefined for unloaded chats. */
  hasFolded?: boolean;
}

/** Builds an export target for the currently open chat, including whether it has folded/rewound turns. */
export function currentExportTarget(state: ChatState): ChatExportTarget | undefined {
  const id = state.current;
  if (!id) return undefined;
  const currentChat = state.chats?.find((chat) => chat.id === id);
  const hasFolded = state.itemsStore.getStructureSnapshot().some((item) => item.kind === "rewound");
  return { id, title: currentChat ? titleOf(currentChat) : t("chat.newConversation"), hasFolded };
}

/** Builds an export target for any chat, preserving `hasFolded` when it is the currently loaded chat. */
function exportTargetFor(state: ChatState, chat: ChatSummary): ChatExportTarget {
  return chat.id === state.current ? (currentExportTarget(state) ?? { id: chat.id, title: titleOf(chat) }) : { id: chat.id, title: titleOf(chat) };
}

export const SESSIONS_MIN_WIDTH = 168;
export const SESSIONS_MAX_WIDTH = 320;
export const SESSIONS_DEFAULT_WIDTH = 208;
const SESSIONS_MIN_DOCK_WIDTH = 480;

export function clampSessionsWidth(width: number, max = SESSIONS_MAX_WIDTH): number {
  const ceiling = Math.max(SESSIONS_MIN_WIDTH, Math.min(SESSIONS_MAX_WIDTH, Math.round(max)));
  return Math.min(ceiling, Math.max(SESSIONS_MIN_WIDTH, Math.round(width)));
}

function handleConversationListKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button.conversation-option")];
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  buttons[(at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
}

function useArchivedChats(state: ChatState) {
  const [archived, setArchived] = useState<ChatSummary[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const open = () => {
    if (loading) return;
    setLoading(true);
    setError(undefined);
    void state
      .archived()
      .then(
        (list) => setArchived(list),
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      )
      .finally(() => setLoading(false));
  };
  const reset = () => {
    setArchived(undefined);
    setError(undefined);
  };
  return { archived, setArchived, loading, error, clearError: () => setError(undefined), open, reset };
}

function ChatDialogs({
  state,
  showing,
  exporting,
  onCloseInstructions,
  onCloseExport,
}: {
  state: ChatState;
  showing?: string;
  exporting?: ChatExportTarget;
  onCloseInstructions?: () => void;
  onCloseExport: () => void;
}) {
  return (
    <>
      {showing && onCloseInstructions ? <InstructionsDialog load={() => state.instructions(showing)} onClose={onCloseInstructions} /> : null}
      {exporting ? (
        <ChatExportDialog
          target={exporting}
          exportChat={(format, scope, includeFolded) => state.exportChat(exporting.id, format, scope, includeFolded)}
          onClose={onCloseExport}
        />
      ) : null}
    </>
  );
}

function ArchivedChatList({
  state,
  variant,
  archived,
  onArchivedChange,
  onExport,
}: {
  state: ChatState;
  variant: "popover" | "sidebar";
  archived: ChatSummary[];
  onArchivedChange: React.Dispatch<React.SetStateAction<ChatSummary[] | undefined>>;
  onExport: (target: ChatExportTarget) => void;
}) {
  const sidebar = variant === "sidebar";
  const [busy, setBusy] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const [error, setError] = useState<string>();

  const act = async (id: string, operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(id);
    setError(undefined);
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  };
  const drop = (id: string) => onArchivedChange((list) => list?.filter((chat) => chat.id !== id));
  const remove = (id: string) => {
    if (confirming !== id) return setConfirming(id);
    void act(id, async () => {
      await state.remove(id);
      setConfirming(undefined);
      drop(id);
    });
  };

  return (
    <>
      <div className="conversation-list" onKeyDown={handleConversationListKeyDown}>
        {archived.map((chat) => (
          <div className="conversation-row is-archived" key={chat.id}>
            <span className="conversation-option">
              <span className="conversation-option-title" title={titleOf(chat)}>{titleOf(chat)}</span>
              {!sidebar ? <span className="conversation-option-meta">{ago(chat.updatedAt)}</span> : null}
            </span>
            <span className="conversation-row-actions is-visible">
              <button
                type="button"
                className="conversation-rename-button"
                disabled={!!busy}
                onClick={() => onExport({ id: chat.id, title: titleOf(chat) })}
                title={t("chat.exportName", { title: titleOf(chat) })}
                aria-label={t("chat.exportName", { title: titleOf(chat) })}
              >
                <Download size="sm" />
              </button>
              <button
                type="button"
                className="conversation-rename-button"
                disabled={!!busy}
                onClick={() => void act(chat.id, async () => (await state.restore(chat.id), drop(chat.id)))}
                title={t("chat.restoreName", { title: titleOf(chat) })}
                aria-label={t("chat.restoreName", { title: titleOf(chat) })}
              >
                {busy === chat.id && confirming !== chat.id ? <Spinner size="sm" /> : <RotateCcw size="sm" />}
              </button>
              <button
                type="button"
                className={`conversation-rename-button is-danger${confirming === chat.id ? " is-confirming" : ""}`}
                disabled={!!busy}
                onClick={() => remove(chat.id)}
                onBlur={() => setConfirming((id) => (id === chat.id ? undefined : id))}
                title={t("chat.deleteName", { title: titleOf(chat) })}
                aria-label={t("chat.deleteName", { title: titleOf(chat) })}
              >
                {confirming === chat.id ? t("chat.confirmDelete") : <Trash2 size="sm" />}
              </button>
            </span>
          </div>
        ))}
        {!archived.length ? <div className="conversation-menu-empty">{t("chat.noArchived")}</div> : null}
      </div>
      {archived.length ? <p className="conversation-archive-hint">{t("chat.archivedHint")}</p> : null}
      {error ? (
        <p className="conversation-menu-error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

function ActiveChatList({
  state,
  variant,
  onSelectChat,
  onPinSidebar,
  onOpenArchived,
  loadingArchived,
  onShowInstructions,
  onExport,
  externalError,
  onClearExternalError,
}: {
  state: ChatState;
  variant: "popover" | "sidebar";
  onSelectChat: (id: string) => void;
  onPinSidebar?: () => void;
  onOpenArchived?: () => void;
  loadingArchived?: boolean;
  onShowInstructions?: (id: string) => void;
  onExport: (target: ChatExportTarget) => void;
  externalError?: string;
  onClearExternalError?: () => void;
}) {
  const chats = state.chats ?? [];
  const loading = state.chats === undefined;
  const sidebar = variant === "sidebar";
  const alerts = useProjectAlerts();
  const [editing, setEditing] = useState<string>();
  const [title, setTitle] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string>();
  const [ownError, setOwnError] = useState<string>();
  const [rowMenu, setRowMenu] = useState<{ chatId: string; x: number; y: number }>();
  const error = ownError ?? externalError;
  const setError = (message: string | undefined) => {
    setOwnError(message);
    if (!message) onClearExternalError?.();
  };
  const editInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => cancelChatPrefetch, []);

  useEffect(() => {
    if (sidebar) return;
    requestAnimationFrame(() => (searchInput.current ?? listRef.current?.querySelector<HTMLElement>("button.conversation-option"))?.focus());
  }, [sidebar]);
  useEffect(() => {
    if (!editing) return;
    editInput.current?.focus();
    editInput.current?.select();
  }, [editing]);

  const act = async (id: string, operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(id);
    setError(undefined);
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  };
  const startRename = (chat: ChatSummary) => {
    setEditing(chat.id);
    setTitle(titleOf(chat));
    setError(undefined);
  };
  const submitRename = (event: FormEvent) => {
    event.preventDefault();
    const named = title.trim();
    if (!editing || !named) return;
    void act(editing, async () => {
      await state.rename(editing, named);
      setEditing(undefined);
    });
  };

  const showSearch = chats.length >= SEARCH_FROM;
  useEffect(() => {
    if (!showSearch && query) setQuery("");
  }, [showSearch, query]);

  const needle = showSearch ? query.trim().toLowerCase() : "";
  const shown = chats.filter((chat) => !needle || titleOf(chat).toLowerCase().includes(needle));
  const menuChat = rowMenu ? chats.find((chat) => chat.id === rowMenu.chatId) : undefined;
  const rowMenuItems: MenuEntry[] = menuChat
    ? [
        {
          label: t("chat.rename"),
          icon: <Pencil size="sm" />,
          onSelect: () => startRename(menuChat),
        },
        {
          label: t("chat.export"),
          icon: <Download size="sm" />,
          onSelect: () => onExport(exportTargetFor(state, menuChat)),
        },
        "separator",
        {
          label: t("chat.archive"),
          icon: <Archive size="sm" />,
          disabled: !!busy || menuChat.status === "working" || menuChat.status === "waiting",
          onSelect: () => void act(menuChat.id, () => state.archive(menuChat.id)),
        },
      ]
    : [];

  const searchBox = showSearch ? (
    <label className="project-switcher-search">
      <Search size="sm" />
      <input ref={searchInput} aria-label={t("chat.historySearch")} value={query} placeholder={t("chat.historySearch")} onChange={(event) => setQuery(event.target.value)} />
    </label>
  ) : null;

  return (
    <>
      {sidebar ? (
        searchBox
      ) : onPinSidebar ? (
        <div className="conversation-popover-head">
          {searchBox ?? <div className="conversation-menu-label">{t("chat.history")}</div>}
          <IconButton size="sm" className="conversation-pin-sidebar" label={t("chat.showSidebar")} onClick={onPinSidebar}>
            <PanelToggle size="sm" />
          </IconButton>
        </div>
      ) : (
        searchBox ?? <div className="conversation-menu-label">{t("chat.history")}</div>
      )}
      <div ref={listRef} className="conversation-list" onKeyDown={handleConversationListKeyDown}>
        {loading ? (
          <div className="project-sessions-skeleton" role="status" aria-label={t("common.loading")}>
            <Skeleton width="84%" height={14} radius={6} />
            <Skeleton width="68%" height={14} radius={6} />
            <Skeleton width="76%" height={14} radius={6} />
          </div>
        ) : (
          shown.map((chat) =>
            editing === chat.id ? (
              <form className="conversation-rename" key={chat.id} onSubmit={submitRename}>
                <input
                  ref={editInput}
                  aria-label={t("chat.renameLabel")}
                  disabled={!!busy}
                  maxLength={60}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && isComposing(event)) {
                      event.preventDefault();
                    } else if (event.key === "Escape" && !isComposing(event)) {
                      event.preventDefault();
                      event.stopPropagation();
                      setEditing(undefined);
                    }
                  }}
                />
                <button type="submit" disabled={!title.trim() || !!busy} title={t("common.save")} aria-label={t("common.save")}>
                  {busy ? <Spinner size="sm" /> : <Check size="sm" />}
                </button>
                <button type="button" disabled={!!busy} onClick={() => setEditing(undefined)} title={t("common.cancel")} aria-label={t("common.cancel")}>
                  <X size="sm" />
                </button>
              </form>
            ) : (
              (() => {
                const active = chat.id === state.current;
                const unread = alerts.unreadChats.has(alertChatKey(state.root, chat.id));
                const live = chat.status === "working" || chat.status === "waiting";
                const menuOpen = sidebar && menuChat?.id === chat.id;
                const delegated = chat.parent ? t("chat.delegatedFrom", { project: chat.parent.projectName || pathName(chat.parent.project) }) : undefined;
                const titleTip = delegated ? `${titleOf(chat)} · ${delegated}` : titleOf(chat);
                return (
                  <div
                    className={`conversation-row${sidebar && active ? " is-active" : ""}${menuOpen ? " is-menu-open" : ""}`}
                    key={chat.id}
                    onContextMenu={
                      sidebar
                        ? (event) => {
                            event.preventDefault();
                            setRowMenu({ chatId: chat.id, x: event.clientX, y: event.clientY });
                          }
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      className="conversation-option"
                      aria-current={active ? "true" : undefined}
                      onPointerEnter={!active && chat.status !== "working" ? () => scheduleChatPrefetch(state.root, chat.id, state.panel) : undefined}
                      onPointerLeave={cancelChatPrefetch}
                      onFocus={!active && chat.status !== "working" ? () => scheduleChatPrefetch(state.root, chat.id, state.panel) : undefined}
                      onBlur={cancelChatPrefetch}
                      onClick={() => onSelectChat(chat.id)}
                    >
                      <span className="conversation-option-title" title={sidebar ? titleTip : undefined}>
                        {titleOf(chat)}
                      </span>
                      {sidebar ? (
                        live || unread ? (
                          <span className="conversation-option-meta">
                            {live ? (
                              <span className={`conversation-option-live${chat.status === "waiting" ? " is-waiting" : ""}`}>
                                <span
                                  className={`conversation-status-dot${chat.status === "waiting" ? " is-waiting" : ""}`}
                                  aria-hidden="true"
                                />
                                <span className="visually-hidden">
                                  {t(chat.status === "waiting" ? "chat.waitingOnYou" : "chat.historyRunning")}
                                </span>
                              </span>
                            ) : (
                              <span className="conversation-option-live">
                                <span className="conversation-status-dot is-unread" aria-hidden="true" />
                                <span className="visually-hidden">{t("projectCard.unread")}</span>
                              </span>
                            )}
                          </span>
                        ) : null
                      ) : (
                        <>
                          <span className="conversation-option-meta">
                            {delegated ? <span className="conversation-option-parent">{delegated}</span> : null}
                            {live ? (
                              <span className={`conversation-option-live${chat.status === "waiting" ? " is-waiting" : ""}`}>
                                <span className={`conversation-status-dot${chat.status === "waiting" ? " is-waiting" : ""}`} aria-hidden="true" />
                                {t(chat.status === "waiting" ? "chat.waitingOnYou" : "chat.historyRunning")}
                              </span>
                            ) : unread ? (
                              <span className="conversation-option-live">
                                <span className="conversation-status-dot is-unread" aria-hidden="true" />
                                {ago(chat.updatedAt)}
                              </span>
                            ) : (
                              ago(chat.updatedAt)
                            )}
                          </span>
                          <span className="conversation-option-mark" aria-hidden="true">
                            {active ? <Check size="sm" /> : null}
                          </span>
                        </>
                      )}
                    </button>
                    {sidebar ? (
                      <span className="conversation-row-actions">
                        <button
                          type="button"
                          className="conversation-rename-button"
                          disabled={busy === chat.id}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          aria-label={t("chat.moreFor", { title: titleOf(chat) })}
                          title={t("chat.more")}
                          onClick={(event) => {
                            const rect = event.currentTarget.getBoundingClientRect();
                            setRowMenu({ chatId: chat.id, x: rect.right, y: rect.bottom + 4 });
                          }}
                        >
                          {busy === chat.id ? <Spinner size="sm" /> : <MoreHorizontal size="sm" />}
                        </button>
                      </span>
                    ) : (
                      <span className="conversation-row-actions">
                        <button type="button" className="conversation-rename-button" onClick={() => startRename(chat)} title={t("chat.renameName", { title: titleOf(chat) })} aria-label={t("chat.renameName", { title: titleOf(chat) })}>
                          <Pencil size="sm" />
                        </button>
                        <button
                          type="button"
                          className="conversation-rename-button"
                          disabled={!!busy || live}
                          onClick={() => void act(chat.id, () => state.archive(chat.id))}
                          title={t("chat.archiveName", { title: titleOf(chat) })}
                          aria-label={t("chat.archiveName", { title: titleOf(chat) })}
                        >
                          {busy === chat.id ? <Spinner size="sm" /> : <Archive size="sm" />}
                        </button>
                      </span>
                    )}
                  </div>
                );
              })()
            ),
          )
        )}
        {!loading && !shown.length ? <div className="conversation-menu-empty">{chats.length ? t("chat.historyNoMatch") : t("chat.historyEmpty")}</div> : null}
      </div>
      {!sidebar ? (
        <div>
          {onOpenArchived ? (
            <button type="button" className="conversation-archive-link" disabled={loadingArchived} onClick={onOpenArchived}>
              {loadingArchived ? <Spinner size="sm" /> : <Archive size="sm" />}
              <span>{t("chat.archived")}</span>
            </button>
          ) : null}
          {state.current ? (
            <button
              type="button"
              className="conversation-archive-link"
              onClick={() => {
                const target = currentExportTarget(state);
                if (target) onExport(target);
              }}
            >
              <Download size="sm" />
              <span>{t("chat.export")}</span>
            </button>
          ) : null}
          {state.current && onShowInstructions ? (
            <button type="button" className="conversation-archive-link" onClick={() => onShowInstructions(state.current!)}>
              <FileText size="sm" />
              <span>{t("chat.instructions")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="conversation-menu-error" role="alert">
          {error}
        </p>
      ) : null}
      {sidebar ? <MenuAtPoint point={menuChat && rowMenu ? { x: rowMenu.x, y: rowMenu.y } : undefined} onClose={() => setRowMenu(undefined)} items={rowMenuItems} /> : null}
    </>
  );
}

/** Current-conversation secondary actions (`…` in the Chat panel header when the sessions sidebar is open). */
export function ChatMoreMenu({ state }: { state: ChatState }) {
  const [showing, setShowing] = useState<string>();
  const [exporting, setExporting] = useState<ChatExportTarget>();
  if (!state.current) return null;
  const currentId = state.current;
  return (
    <>
      <DropdownMenu
        placement="bottom-end"
        items={[
          {
            label: t("chat.export"),
            icon: <Download size="sm" />,
            onSelect: () => {
              const target = currentExportTarget(state);
              if (target) setExporting(target);
            },
          },
          {
            label: t("chat.instructions"),
            icon: <FileText size="sm" />,
            onSelect: () => setShowing(currentId),
          },
        ]}
        trigger={(props) => (
          <IconButton {...props} size="sm" label={t("chat.more")}>
            <MoreHorizontal size="sm" />
          </IconButton>
        )}
      />
      <ChatDialogs state={state} showing={showing} exporting={exporting} onCloseInstructions={() => setShowing(undefined)} onCloseExport={() => setExporting(undefined)} />
    </>
  );
}

export function ChatHistory({ state, onPinSidebar }: { state: ChatState; onPinSidebar?: () => void }) {
  const chats = state.chats ?? [];
  const alerts = useProjectAlerts();
  const [open, setOpen] = useState(false);
  const archive = useArchivedChats(state);
  const [showing, setShowing] = useState<string>();
  const [exporting, setExporting] = useState<ChatExportTarget>();
  const trigger = useRef<HTMLButtonElement>(null);

  const close = () => {
    cancelChatPrefetch();
    setOpen(false);
    archive.reset();
  };

  const bgStatus = selectProjectChatNotice({
    project: state.root,
    chatVisible: true,
    currentChatId: state.current,
    chats,
    unreadChats: alerts.unreadChats,
  })?.kind;

  return (
    <>
      <IconButton
        ref={trigger}
        size="sm"
        label={t("chat.history")}
        disabled={!state.chats}
        className={`conversation-history-trigger${open ? " is-active" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => (open ? close() : setOpen(true))}
      >
        <History size="sm" />
        {bgStatus ? <span className={`conversation-history-dot is-${bgStatus}`} aria-hidden="true" /> : null}
      </IconButton>
      <Popover open={open} onClose={close} anchor={trigger} placement="bottom-end" className="conversation-popover" label={t("chat.history")}>
        {open ? (
          <div id="chat-history-popover">
            {archive.archived ? (
              <>
                <div className="conversation-archive-head">
                  <button type="button" className="conversation-archive-back" onClick={() => archive.setArchived(undefined)} aria-label={t("chat.historyBack")} title={t("chat.historyBack")}>
                    <ChevronLeft size="sm" />
                  </button>
                  <span>{t("chat.archived")}</span>
                </div>
                <ArchivedChatList
                  state={state}
                  variant="popover"
                  archived={archive.archived}
                  onArchivedChange={archive.setArchived}
                  onExport={(target) => {
                    close();
                    setExporting(target);
                  }}
                />
              </>
            ) : (
              <ActiveChatList
                state={state}
                variant="popover"
                onSelectChat={(id) => {
                  close();
                  state.open(id);
                }}
                onPinSidebar={
                  onPinSidebar
                    ? () => {
                        close();
                        onPinSidebar();
                      }
                    : undefined
                }
                onOpenArchived={archive.open}
                loadingArchived={archive.loading}
                externalError={archive.error}
                onClearExternalError={archive.clearError}
                onShowInstructions={(id) => {
                  close();
                  setShowing(id);
                }}
                onExport={(target) => {
                  close();
                  setExporting(target);
                }}
              />
            )}
          </div>
        ) : null}
      </Popover>
      <ChatDialogs state={state} showing={showing} exporting={exporting} onCloseInstructions={() => setShowing(undefined)} onCloseExport={() => setExporting(undefined)} />
    </>
  );
}

/** Lightweight collapsible, drag-resizable project-level conversation sidebar, docked left of the panel dock on desktop. */
export function ChatSessionsSidebar({
  state,
  width,
  onWidthChange,
  onSelectChat,
  onNewChat,
  onClose,
}: {
  state: ChatState;
  width: number;
  onWidthChange: (width: number | null) => void;
  onSelectChat: (id: string) => void;
  onNewChat: () => void;
  onClose: () => void;
}) {
  const asideRef = useRef<HTMLElement>(null);
  const resizing = useRef<{ left: number; max: number; width: number } | null>(null);
  const archive = useArchivedChats(state);
  const [exporting, setExporting] = useState<ChatExportTarget>();

  useEffect(
    () => () => {
      document.documentElement.classList.remove("is-resizing-sessions");
      asideRef.current?.style.removeProperty("--drag-sessions-width");
    },
    [],
  );

  const maxAllowed = () => {
    const workspaceWidth = asideRef.current?.parentElement?.getBoundingClientRect().width;
    return workspaceWidth ? Math.min(SESSIONS_MAX_WIDTH, Math.max(SESSIONS_MIN_WIDTH, workspaceWidth - SESSIONS_MIN_DOCK_WIDTH)) : SESSIONS_MAX_WIDTH;
  };

  const stopResize = () => {
    const drag = resizing.current;
    if (!drag) return;
    resizing.current = null;
    document.documentElement.classList.remove("is-resizing-sessions");
    asideRef.current?.style.removeProperty("--drag-sessions-width");
    if (drag.width !== width) onWidthChange(drag.width);
  };

  return (
    <aside
      ref={asideRef}
      className="project-sessions"
      aria-label={t("chat.sessions")}
      style={{ "--sessions-width": `${width}px` } as CSSProperties}
    >
      <div className="project-sessions-head">
        {archive.archived ? (
          <div className="project-sessions-head-start">
            <IconButton size="sm" label={t("chat.historyBack")} onClick={() => archive.setArchived(undefined)}>
              <ChevronLeft size="sm" />
            </IconButton>
            <span className="project-sessions-title">{t("chat.archived")}</span>
          </div>
        ) : (
          <span className="project-sessions-title">{t("chat.sessions")}</span>
        )}
        <div className="project-sessions-actions">
          {!archive.archived ? (
            <>
              <IconButton size="sm" label={t("chat.newConversation")} onClick={onNewChat} disabled={!state.current}>
                <MessageSquarePlus size="sm" />
              </IconButton>
              <IconButton size="sm" label={t("chat.archived")} onClick={archive.open} disabled={archive.loading}>
                {archive.loading ? <Spinner size="sm" /> : <Archive size="sm" />}
              </IconButton>
            </>
          ) : null}
          <IconButton size="sm" label={t("chat.hideSidebar")} onClick={onClose}>
            <PanelToggle size="sm" />
          </IconButton>
        </div>
      </div>
      {archive.archived ? (
        <ArchivedChatList state={state} variant="sidebar" archived={archive.archived} onArchivedChange={archive.setArchived} onExport={setExporting} />
      ) : (
        <ActiveChatList
          state={state}
          variant="sidebar"
          onSelectChat={onSelectChat}
          onExport={setExporting}
          externalError={archive.error}
          onClearExternalError={archive.clearError}
        />
      )}
      <div
        className="project-sessions-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("chat.resizeSidebar")}
        tabIndex={0}
        aria-valuenow={width}
        aria-valuemin={SESSIONS_MIN_WIDTH}
        aria-valuemax={SESSIONS_MAX_WIDTH}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0 || !asideRef.current) return;
          event.preventDefault();
          resizing.current = { left: asideRef.current.getBoundingClientRect().left, max: maxAllowed(), width };
          event.currentTarget.setPointerCapture(event.pointerId);
          document.documentElement.classList.add("is-resizing-sessions");
        }}
        onPointerMove={(event) => {
          const drag = resizing.current;
          if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          drag.width = clampSessionsWidth(event.clientX - drag.left, drag.max);
          asideRef.current?.style.setProperty("--drag-sessions-width", `${drag.width}px`);
        }}
        onPointerUp={stopResize}
        onPointerCancel={stopResize}
        onLostPointerCapture={stopResize}
        onDoubleClick={() => onWidthChange(null)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") onWidthChange(clampSessionsWidth(width - 16, maxAllowed()));
          else if (event.key === "ArrowRight") onWidthChange(clampSessionsWidth(width + 16, maxAllowed()));
          else return;
          event.preventDefault();
        }}
      />
      <ChatDialogs state={state} exporting={exporting} onCloseExport={() => setExporting(undefined)} />
    </aside>
  );
}

/** Exports one conversation as redacted Markdown (for reading/sharing) or structured JSON (for post-mortem analysis). */
export function ChatExportDialog({
  target,
  exportChat,
  onClose,
}: {
  target: ChatExportTarget;
  exportChat: (format: "markdown" | "json", scope: ChatExportScope, includeFolded: boolean) => Promise<ChatExportData>;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<"markdown" | "json">("markdown");
  const [scope, setScope] = useState<ChatExportScope>("all");
  const [includeFolded, setIncludeFolded] = useState(false);
  const [busy, setBusy] = useState<"copy" | "download">();
  const [error, setError] = useState<string>();
  const { copied, copy } = useCopied();
  const toast = useToast();

  const run = async (mode: "copy" | "download") => {
    if (busy) return;
    setBusy(mode);
    setError(undefined);
    try {
      const data = await exportChat(format, scope, format === "markdown" && includeFolded);
      if (mode === "copy") {
        const ok = await copy(data.content);
        if (!ok) {
          setError(t("common.copyFailed"));
        } else {
          toast({ title: t("chat.exportCopied"), tone: "success" });
        }
      } else {
        download(new Blob([data.content], { type: data.mimeType }), data.filename);
        toast({ title: t("chat.exported", { name: data.filename }), tone: "success" });
        onClose();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      onClose={onClose}
      title={t("chat.exportTitle")}
      description={target.title}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={!!busy}
            className={copied ? "is-copied" : undefined}
            icon={busy === "copy" ? <Spinner size="sm" /> : copied ? <Check size="sm" /> : <Copy size="sm" />}
            onClick={() => void run("copy")}
          >
            {copied ? t("common.copied") : t("common.copy")}
          </Button>
          <Button
            variant="primary"
            disabled={!!busy}
            icon={busy === "download" ? <Spinner size="sm" /> : <Download size="sm" />}
            onClick={() => void run("download")}
          >
            {t("chat.exportDownload")}
          </Button>
        </>
      }
    >
      <div className="conversation-export">
        <Field label={t("chat.exportScope")}>
          {(props) => (
            <Select
              {...props}
              label={t("chat.exportScope")}
              value={scope}
              onChange={(next) => {
                setScope(next);
                setError(undefined);
              }}
              options={[
                { value: "all", label: t("chat.exportScopeAll"), description: t("chat.exportScopeAllHint") },
                { value: "messages", label: t("chat.exportScopeMessages"), description: t("chat.exportScopeMessagesHint") },
                { value: "user", label: t("chat.exportScopeUser"), description: t("chat.exportScopeUserHint") },
                { value: "agent", label: t("chat.exportScopeAgent"), description: t("chat.exportScopeAgentHint") },
              ]}
            />
          )}
        </Field>
        <Field label={t("chat.exportFormat")}>
          {() => (
            <RadioGroup
              label={t("chat.exportFormat")}
              value={format}
              onChange={(next) => {
                setFormat(next);
                setError(undefined);
              }}
              options={[
                {
                  value: "markdown",
                  label: t("chat.exportMarkdown"),
                  description: t("chat.exportMarkdownHint"),
                },
                {
                  value: "json",
                  label: t("chat.exportJson"),
                  description: t("chat.exportJsonHint"),
                },
              ]}
            />
          )}
        </Field>
        {format === "markdown" && target.hasFolded !== false ? (
          <Checkbox
            checked={includeFolded}
            onChange={setIncludeFolded}
            label={t("chat.exportIncludeFolded")}
          />
        ) : null}
        {error ? <Alert tone="danger" title={error} /> : null}
      </div>
    </Dialog>
  );
}

/** What OhMyGame tells the chat's agent, the person's own instructions, and the Skills and MCP servers it gets. */
function InstructionsDialog({ load, onClose }: { load: () => Promise<ChatInstructions>; onClose: () => void }) {
  const [shown, setShown] = useState<ChatInstructions>();
  const [error, setError] = useState<string>();
  const { copied, copy } = useCopied();
  useEffect(() => {
    let active = true;
    load().then(
      (loaded) => active && setShown(loaded),
      (cause: unknown) => active && setError(cause instanceof Error ? cause.message : String(cause)),
    );
    return () => {
      active = false;
    };
    // Loaded once, for the chat it opened on.
  }, []);
  const all = [shown?.instructions, shown?.own].filter(Boolean).join("\n\n");
  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      title={t("chat.instructions")}
      description={shown ? t("chat.instructionsHint", { agent: shown.agent }) : undefined}
      footer={
        <>
          {all ? (
            <Button variant="secondary" className={copied ? "is-copied" : undefined} onClick={() => void copy(all)}>
              {copied ? t("common.copied") : t("chat.instructionsCopy")}
            </Button>
          ) : null}
          <Button onClick={onClose}>{t("common.close")}</Button>
        </>
      }
    >
      <div className="conversation-instructions">
        {error ? <Empty tone="error" title={error} /> : !shown ? <Loading /> : null}
        {shown ? (
          <>
            {shown.instructions ? <CodeBlock title={t("chat.instructionsNext")} code={shown.instructions} /> : null}
            {shown.own ? <CodeBlock title={t("chat.instructionsOwn")} code={shown.own} /> : <p className="settings-detail-hint">{t("chat.instructionsNoOwn")}</p>}
            <Collapsible title={t("chat.instructionsSkills")} meta={String(shown.skills.length)}>
              <ul className="conversation-instructions-tools">{shown.skills.length ? shown.skills.map((name) => <li key={name}><code>{name}</code></li>) : <li>{t("chat.instructionsNone")}</li>}</ul>
            </Collapsible>
            <Collapsible title={t("chat.instructionsMcp")} meta={String(shown.mcp.length)}>
              <ul className="conversation-instructions-tools">{shown.mcp.length ? shown.mcp.map((name) => <li key={name}><code>{name}</code></li>) : <li>{t("chat.instructionsNone")}</li>}</ul>
            </Collapsible>
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
