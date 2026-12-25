// Shared project pinning, drag-to-reorder, context menu, and hover conversation popover for the left project rail and
// Quick access sidebar. Pinning and manual order are pure UI display choices stored via `/v1/ui` (`choices.ts`).
import type { ChatSummary } from "@omg/protocol";
import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { navigate } from "./app.tsx";
import { inShell } from "./appearance.ts";
import { keepChoice, readChoice, useChoice } from "./choices.ts";
import { copyText } from "./clipboard.ts";
import { ago, isGameProject, isLocal, onNewEvents, onResync, type Project, projectClient, projectDisplayName } from "./engine.ts";
import { t } from "./i18n.ts";
import { isComposing } from "./keys.ts";
import { Check, Copy, FolderOpen, MessageSquarePlus, Pencil, Pin, Plus, Spinner, Terminal, Trash2 } from "./icons.ts";
import { ForgetProjectDialog, openProjectTerminal, RenameProjectDialog } from "./pages/project-menu.tsx";
import { useProjectAlerts } from "./run-alerts.ts";
import { ProjectCover, follow, projectPath } from "./shell.tsx";
import { revealScrollTop, splitOrderedProjects, visibleUnpinnedProjects } from "./project-order.ts";
import { IconButton, MenuAtPoint, type MenuEntry, useAnchoredPosition, useToast } from "./ui/index.ts";

const PINNED_KEY = "ohmygame:pinned-projects";
const ORDER_KEY = "ohmygame:project-order";
/** Pixels of vertical movement before a press becomes a drag reorder instead of a click. */
const DRAG_THRESHOLD = 5;
const HOVER_OPEN_MS = 180;
const HOVER_CLOSE_MS = 160;
const MAX_POPOVER_CHATS = 12;
const CHAT_CACHE_TTL_MS = 30_000;
const MAX_CHAT_CACHE = 40;

function parseRootList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeRootList(key: string, roots: string[]): void {
  const unique = [...new Set(roots.filter(Boolean))];
  keepChoice(key, unique.length ? JSON.stringify(unique) : null);
}

/** Subscribed list of pinned project roots in display order. */
export function usePinnedProjects(): string[] {
  const raw = useChoice(PINNED_KEY);
  return useMemo(() => parseRootList(raw), [raw]);
}

/** Subscribed manual order of unpinned project roots. */
export function useProjectOrder(): string[] {
  const raw = useChoice(ORDER_KEY);
  return useMemo(() => parseRootList(raw), [raw]);
}

export function isProjectPinned(root: string, pinned: readonly string[]): boolean {
  return pinned.includes(root);
}

/** Pins `root` to the top section, or unpins it back to recent projects. */
export function toggleProjectPin(root: string): boolean {
  const pinned = parseRootList(readChoice(PINNED_KEY));
  const index = pinned.indexOf(root);
  if (index >= 0) {
    pinned.splice(index, 1);
    writeRootList(PINNED_KEY, pinned);
    return false;
  }
  pinned.push(root);
  writeRootList(PINNED_KEY, pinned);
  const order = parseRootList(readChoice(ORDER_KEY));
  if (order.includes(root)) writeRootList(ORDER_KEY, order.filter((each) => each !== root));
  return true;
}

/** Keeps pinned ordering, manual ordering, and per-project UI choices aligned when a project folder is renamed. */
export function renameProjectChoices(from: string, to: string): void {
  if (!from || !to || from === to) return;
  for (const key of [PINNED_KEY, ORDER_KEY]) {
    const current = parseRootList(readChoice(key));
    if (!current.includes(from)) continue;
    writeRootList(
      key,
      current.map((root) => (root === from ? to : root)),
    );
  }
  for (const prefix of ["ohmygame:layout:", "design-document:"]) {
    const saved = readChoice(`${prefix}${from}`);
    if (saved !== null) {
      keepChoice(`${prefix}${to}`, saved);
      keepChoice(`${prefix}${from}`, null);
    }
  }
}

/** Reorders `fromRoot` relative to `targetRoot` using fresh choices read at commit time (crossing the divider pins/unpins). */
function applyProjectMove(allScopeItems: readonly Project[], fromRoot: string, targetRoot: string, edge: "before" | "after"): void {
  if (fromRoot === targetRoot) return;
  const scopeSet = new Set(allScopeItems.map((project) => project.root));
  if (!scopeSet.has(fromRoot) || !scopeSet.has(targetRoot)) return;
  const pinnedRoots = parseRootList(readChoice(PINNED_KEY));
  const orderRoots = parseRootList(readChoice(ORDER_KEY));
  const { pinned, recent } = splitOrderedProjects(allScopeItems, pinnedRoots, orderRoots);
  const scopePinned = pinned.map((project) => project.root);
  const scopeRecent = recent.map((project) => project.root);
  const targetPinned = scopePinned.includes(targetRoot);

  const nextScopePinned = scopePinned.filter((root) => root !== fromRoot);
  const nextScopeRecent = scopeRecent.filter((root) => root !== fromRoot);
  const destination = targetPinned ? nextScopePinned : nextScopeRecent;
  const targetIndex = destination.indexOf(targetRoot);
  if (targetIndex < 0) return;
  destination.splice(edge === "before" ? targetIndex : targetIndex + 1, 0, fromRoot);

  // Preserve pinned/ordered roots from other scopes (e.g. plugin projects vs game projects).
  const otherPinned = pinnedRoots.filter((root) => !scopeSet.has(root));
  const otherOrder = orderRoots.filter((root) => !scopeSet.has(root));
  writeRootList(PINNED_KEY, [...otherPinned, ...nextScopePinned]);
  writeRootList(ORDER_KEY, [...otherOrder, ...nextScopeRecent]);
}

// On-demand, bounded LRU cache of other projects' conversation summaries for the hover popover.
const chatCache = new Map<string, { chats: ChatSummary[]; at: number }>();
const chatVersion = new Map<string, number>();
const loadingChats = new Map<string, { version: number; promise: Promise<ChatSummary[]> }>();
const chatCacheListeners = new Set<(projectRoot?: string) => void>();
let watchingChats = false;

function bumpChatVersion(project: string): void {
  chatVersion.set(project, (chatVersion.get(project) ?? 0) + 1);
  if (chatVersion.size > MAX_CHAT_CACHE * 4) {
    const oldest = chatVersion.keys().next().value;
    if (oldest !== undefined) chatVersion.delete(oldest);
  }
}

function ensureChatCacheWatcher(): void {
  if (watchingChats) return;
  watchingChats = true;
  onNewEvents((event) => {
    // Only chat metadata/lifecycle changes affect the hover summary list; per-item streaming events do not.
    if (event.type !== "chat.changed" && event.type !== "chat.status") return;
    const project = (event.data as { project?: string }).project;
    if (!project) return;
    const relevant = chatCache.has(project) || loadingChats.has(project);
    bumpChatVersion(project);
    chatCache.delete(project);
    if (relevant) for (const listener of chatCacheListeners) listener(project);
  });
  onResync(() => {
    chatCache.clear();
    for (const root of loadingChats.keys()) bumpChatVersion(root);
    for (const listener of chatCacheListeners) listener(undefined);
  });
}

function cachedProjectChats(root: string): ChatSummary[] | undefined {
  const entry = chatCache.get(root);
  if (!entry) return undefined;
  if (Date.now() - entry.at >= CHAT_CACHE_TTL_MS) {
    chatCache.delete(root);
    return undefined;
  }
  chatCache.delete(root);
  chatCache.set(root, entry);
  return entry.chats;
}

function loadProjectChats(root: string): Promise<ChatSummary[]> {
  ensureChatCacheWatcher();
  const cached = cachedProjectChats(root);
  if (cached) return Promise.resolve(cached);
  const version = chatVersion.get(root) ?? 0;
  const pending = loadingChats.get(root);
  if (pending && pending.version === version) return pending.promise;
  const entry: { version: number; promise: Promise<ChatSummary[]> } = {
    version,
    promise: projectClient(root)
      .run("chats", {})
      .then((result) => {
        const chats = ((result.data as { chats?: ChatSummary[] }).chats ?? []).filter((chat) => !chat.archivedAt && !chat.panel);
        // Only cache if no invalidating chat event arrived while this request was in flight.
        if ((chatVersion.get(root) ?? 0) === version) {
          chatCache.delete(root);
          chatCache.set(root, { chats, at: Date.now() });
          while (chatCache.size > MAX_CHAT_CACHE) {
            const oldest = chatCache.keys().next().value;
            if (oldest === undefined) break;
            chatCache.delete(oldest);
          }
          return chats;
        }
        // Leave uncached when invalidated mid-flight instead of recursing in a tight RPC loop; the next hover re-fetches cleanly.
        return chats;
      })
      .finally(() => {
        if (loadingChats.get(root) === entry) loadingChats.delete(root);
      }),
  };
  loadingChats.set(root, entry);
  return entry.promise;
}

export interface ProjectNavChatContext {
  /** Root of the project currently open in the workspace. */
  root: string;
  /** Already-loaded chats for the current project (zero extra RPC on hover). */
  chats?: ChatSummary[];
  /** Currently open chat id in the workspace. */
  currentChatId?: string;
  /** Switches to a chat in the current project and brings the Chat panel forward. */
  onSelectChat: (chatId: string) => void;
  /** Starts a fresh conversation in the current project and brings the Chat panel forward. */
  onNewChat: () => void;
}

interface DropIndicator {
  root: string;
  edge: "before" | "after";
}

/**
 * Renders pinned + unpinned projects in stable spatial order (pinned first, then newly added by `addedAt` + manual drag
 * order) with pointer drag-to-reorder, right-click pin/actions menu, keyboard Alt+Up/Down reordering, and (in `rail`
 * variant) a right-side hover/keyboard conversation popover.
 */
export function ProjectNavList({
  items,
  variant,
  activeRoot,
  limit = 0,
  chatContext,
}: {
  items: readonly Project[];
  variant: "rail" | "sidebar";
  activeRoot?: string;
  /** Max total items in expanded/collapsed Quick access (0 = all). Pinned and active-attention projects are never truncated. */
  limit?: number;
  chatContext?: ProjectNavChatContext;
}) {
  const pinnedRoots = usePinnedProjects();
  const orderRoots = useProjectOrder();
  const alerts = useProjectAlerts();
  const toast = useToast();

  const { pinned, recent } = useMemo(() => splitOrderedProjects(items, pinnedRoots, orderRoots), [items, pinnedRoots, orderRoots]);
  const keepVisible = useMemo(() => {
    if (limit <= 0) return undefined;
    const set = new Set<string>();
    for (const project of items) {
      if (project.root === activeRoot || alerts.working.has(project.root) || alerts.waiting.has(project.root) || alerts.unread.has(project.root)) {
        set.add(project.root);
      }
    }
    return set;
  }, [limit, items, activeRoot, alerts.working, alerts.waiting, alerts.unread]);
  const shownRecent = useMemo(() => visibleUnpinnedProjects(recent, pinned.length, limit, keepVisible), [recent, pinned.length, limit, keepVisible]);
  const visible = useMemo(() => [...pinned, ...shownRecent], [pinned, shownRecent]);
  const pinnedSet = useMemo(() => new Set(pinned.map((project) => project.root)), [pinned]);

  const listRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const itemNodes = useRef(new Map<string, HTMLAnchorElement>());
  const scrolledActive = useRef<string | undefined>(undefined);

  // Reveal the active project before paint when switching to one outside the rail's scroll window (e.g. from ⌘K or Projects).
  useLayoutEffect(() => {
    if (!activeRoot) {
      scrolledActive.current = undefined;
      return;
    }
    if (scrolledActive.current === activeRoot) return;
    const container = listRef.current;
    const node = itemNodes.current.get(activeRoot);
    if (!container || !node) return;
    scrolledActive.current = activeRoot;
    const containerRect = container.getBoundingClientRect();
    const itemRect = node.getBoundingClientRect();
    if (containerRect.height <= 0 || itemRect.height <= 0) return;
    const style = getComputedStyle(container);
    const next = revealScrollTop(
      container.scrollTop,
      containerRect.top,
      containerRect.bottom,
      itemRect.top,
      itemRect.bottom,
      Number.parseFloat(style.paddingTop) || 0,
      Number.parseFloat(style.paddingBottom) || 0,
    );
    if (next !== container.scrollTop) container.scrollTop = next;
  }, [activeRoot, visible]);

  const [dragging, setDragging] = useState<string>();
  const [drop, setDrop] = useState<DropIndicator>();
  const suppressClick = useRef(false);
  const dragCleanup = useRef<(() => void) | undefined>(undefined);

  // Hover/keyboard conversation popover (only in `rail` icon mode — both project Rail and collapsed sidebar).
  const [hovered, setHovered] = useState<{ root: string; keyboard: boolean }>();
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;

  const [menu, setMenu] = useState<{ project: Project; x: number; y: number }>();

  const cancelHoverTimers = useCallback(() => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    openTimer.current = undefined;
    closeTimer.current = undefined;
  }, []);

  const closeHover = useCallback(
    (restoreFocus = false) => {
      const prevRoot = hoveredRef.current?.root;
      const wasKeyboard = hoveredRef.current?.keyboard;
      cancelHoverTimers();
      setHovered(undefined);
      if (restoreFocus && wasKeyboard && prevRoot) {
        requestAnimationFrame(() => itemNodes.current.get(prevRoot)?.focus());
      }
    },
    [cancelHoverTimers],
  );

  const scheduleCloseHover = useCallback(() => {
    clearTimeout(openTimer.current);
    openTimer.current = undefined;
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      setHovered(undefined);
      closeTimer.current = undefined;
    }, HOVER_CLOSE_MS);
  }, []);

  const handleIconEnter = useCallback(
    (project: Project, pointerType: string) => {
      if (variant !== "rail" || pointerType === "touch" || dragging || menu) return;
      clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
      if (hoveredRef.current?.root === project.root) return;
      clearTimeout(openTimer.current);
      // Warm switch between adjacent rail icons feels instant once the popover is already open.
      const delay = hoveredRef.current ? 0 : HOVER_OPEN_MS;
      openTimer.current = setTimeout(() => {
        setHovered({ root: project.root, keyboard: false });
        openTimer.current = undefined;
      }, delay);
    },
    [variant, dragging, menu],
  );

  // Close the popover if its project disappears from the visible list.
  useEffect(() => {
    setHovered((current) => (current && visible.some((project) => project.root === current.root) ? current : undefined));
  }, [visible]);

  useEffect(
    () => () => {
      cancelHoverTimers();
      dragCleanup.current?.();
    },
    [cancelHoverTimers],
  );

  const openProjectChat = useCallback(
    (project: Project, chatId?: string, fresh = false) => {
      closeHover();
      if (chatContext && project.root === chatContext.root) {
        if (fresh) chatContext.onNewChat();
        else if (chatId) chatContext.onSelectChat(chatId);
        return;
      }
      const query = fresh ? "?new=1" : chatId ? `?chat=${encodeURIComponent(chatId)}` : "";
      navigate(`${projectPath(project)}${query}`);
    },
    [chatContext, closeHover],
  );

  const startDrag = useCallback(
    (event: ReactPointerEvent<HTMLAnchorElement>, project: Project) => {
      if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch" || visible.length < 2) return;
      const pointerId = event.pointerId;
      const sourceEl = event.currentTarget;
      const startY = event.clientY;
      let active = false;
      let cancelledByEscape = false;

      const computeDrop = (clientY: number): DropIndicator | undefined => {
        const container = listRef.current;
        if (!container) return undefined;
        const nodes = [...container.querySelectorAll<HTMLElement>("[data-project-root]")];
        if (!nodes.length) return undefined;
        const divider = container.querySelector<HTMLElement>(".sidebar-project-divider");
        const dividerMid = divider ? divider.getBoundingClientRect().top + divider.getBoundingClientRect().height / 2 : undefined;

        for (let index = 0; index < nodes.length; index++) {
          const node = nodes[index]!;
          const rect = node.getBoundingClientRect();
          const root = node.dataset.projectRoot!;
          if (clientY < rect.top) {
            if (index > 0) {
              const prev = nodes[index - 1]!;
              // Above the divider midpoint appends to the pinned section; below prepends to recent.
              if (dividerMid !== undefined && prev.dataset.pinned === "true" && node.dataset.pinned !== "true" && clientY < dividerMid) {
                return { root: prev.dataset.projectRoot!, edge: "after" };
              }
            }
            return { root, edge: "before" };
          }
          if (clientY <= rect.bottom) {
            return { root, edge: clientY < rect.top + rect.height / 2 ? "before" : "after" };
          }
        }
        const last = nodes.at(-1)!;
        return { root: last.dataset.projectRoot!, edge: "after" };
      };

      const releaseCapture = () => {
        try {
          if (sourceEl.hasPointerCapture(pointerId)) sourceEl.releasePointerCapture(pointerId);
        } catch {
          // Element may have unmounted.
        }
      };

      const cleanupListeners = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey);
        sourceEl.removeEventListener("lostpointercapture", onLostCapture);
        dragCleanup.current = undefined;
      };

      const clearDragUi = () => {
        document.body.classList.remove("is-dragging-project");
        setDragging(undefined);
        setDrop(undefined);
        releaseCapture();
      };

      const armClickSuppression = () => {
        suppressClick.current = true;
        requestAnimationFrame(() => {
          suppressClick.current = false;
        });
      };

      const finish = (commit: boolean, clientY?: number) => {
        cleanupListeners();
        if (!active) return;
        clearDragUi();
        if (commit && clientY !== undefined) {
          const target = computeDrop(clientY);
          if (target && target.root !== project.root) {
            applyProjectMove(itemsRef.current, project.root, target.root, target.edge);
          }
        }
        armClickSuppression();
      };

      const onMove = (move: PointerEvent) => {
        if (move.pointerId !== pointerId || cancelledByEscape) return;
        if (!active) {
          if (Math.abs(move.clientY - startY) < DRAG_THRESHOLD) return;
          active = true;
          closeHover();
          setMenu(undefined);
          setDragging(project.root);
          document.body.classList.add("is-dragging-project");
          try {
            sourceEl.setPointerCapture(pointerId);
          } catch {
            // Best effort; window listeners still track the pointer.
          }
        }
        const next = computeDrop(move.clientY);
        setDrop((current) => (current?.root === next?.root && current?.edge === next?.edge ? current : next));
      };
      const onUp = (up: PointerEvent) => {
        if (up.pointerId !== pointerId) return;
        if (cancelledByEscape) {
          cleanupListeners();
          armClickSuppression();
          return;
        }
        finish(true, up.clientY);
      };
      const onCancel = (cancel: PointerEvent) => {
        if (cancel.pointerId !== pointerId) return;
        finish(false);
      };
      const onLostCapture = () => {
        if (active && !cancelledByEscape) finish(false);
      };
      const onKey = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== "Escape" || !active) return;
        // Cancel the drag visuals now, but keep suppressing the click until this pointer gesture actually releases.
        cancelledByEscape = true;
        suppressClick.current = true;
        clearDragUi();
      };

      dragCleanup.current?.();
      dragCleanup.current = () => {
        cleanupListeners();
        if (active) clearDragUi();
        suppressClick.current = false;
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKey);
      sourceEl.addEventListener("lostpointercapture", onLostCapture);
    },
    [visible.length, closeHover],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLAnchorElement>, index: number, project: Project) => {
      if (variant === "rail" && !event.altKey && !event.metaKey && !event.ctrlKey && event.key === "ArrowRight") {
        event.preventDefault();
        cancelHoverTimers();
        setHovered({ root: project.root, keyboard: true });
        return;
      }
      if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
      const to = index + (event.key === "ArrowUp" ? -1 : 1);
      if (to < 0 || to >= visible.length) return;
      event.preventDefault();
      const target = visible[to]!;
      applyProjectMove(itemsRef.current, project.root, target.root, event.key === "ArrowUp" ? "before" : "after");
      requestAnimationFrame(() => itemNodes.current.get(project.root)?.focus());
    },
    [variant, cancelHoverTimers, visible],
  );

  const handleLinkClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>, project: Project) => {
      if (suppressClick.current) {
        event.preventDefault();
        return;
      }
      closeHover();
      follow(event, projectPath(project));
    },
    [closeHover],
  );

  const openFolder = useCallback(
    async (project: Project) => {
      try {
        await projectClient(project.root).run("project_reveal", { file: "." });
      } catch (cause) {
        toast({ title: t("projectMenu.openFolderFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
      }
    },
    [toast],
  );

  const openTerminal = useCallback((project: Project) => openProjectTerminal(project.root, toast), [toast]);

  const copyPath = useCallback(
    async (project: Project) => {
      if (await copyText(project.root)) toast({ title: t("projectMenu.pathCopied") });
      else toast({ title: t("common.copyFailed"), description: project.root, tone: "danger" });
    },
    [toast],
  );

  const [renaming, setRenaming] = useState<Project>();
  const [forgetting, setForgetting] = useState<Project>();

  const menuEntries: MenuEntry[] = menu
    ? [
        {
          label: t("chat.newConversation"),
          icon: <MessageSquarePlus size="sm" />,
          onSelect: () => openProjectChat(menu.project, undefined, true),
        },
        {
          label: isProjectPinned(menu.project.root, pinnedRoots) ? t("projectMenu.unpin") : t("projectMenu.pin"),
          icon: <Pin size="sm" />,
          onSelect: () => void toggleProjectPin(menu.project.root),
        },
        "separator",
        ...(isGameProject(menu.project)
          ? [
              {
                label: t("projectMenu.rename"),
                icon: <Pencil size="sm" />,
                onSelect: () => setRenaming(menu.project),
              },
            ]
          : []),
        ...(isLocal()
          ? [{ label: t("projectMenu.openFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openFolder(menu.project) }]
          : []),
        ...(inShell() && !menu.project.missing
          ? [{ label: t("projectMenu.openTerminal"), icon: <Terminal size="sm" />, onSelect: () => void openTerminal(menu.project) }]
          : []),
        { label: t("projectMenu.copyPath"), icon: <Copy size="sm" />, onSelect: () => void copyPath(menu.project) },
        "separator",
        {
          label: t("projectMenu.forget"),
          icon: <Trash2 size="sm" />,
          danger: true,
          onSelect: () => setForgetting(menu.project),
        },
      ]
    : [];

  const bindNode = (root: string) => (el: HTMLAnchorElement | null) => {
    if (el) itemNodes.current.set(root, el);
    else itemNodes.current.delete(root);
  };

  const renderItem = (project: Project, index: number): ReactNode => {
    const here = project.root === activeRoot;
    const pinnedHere = pinnedSet.has(project.root);
    const dragged = dragging === project.root;
    const dropClass = drop?.root === project.root && dragging !== project.root ? (drop.edge === "before" ? " is-drop-before" : " is-drop-after") : "";
    const busy = alerts.working.has(project.root);
    const waiting = alerts.waiting.has(project.root);
    const unread = !here && alerts.unread.has(project.root);
    const status = waiting ? "waiting" : busy ? "working" : unread ? "unread" : undefined;
    const statusLabel = status ? t(`projectCard.${status}`) : undefined;

    if (variant === "rail") {
      return (
        <a
          key={project.root}
          ref={bindNode(project.root)}
          href={projectPath(project)}
          draggable={false}
          data-project-root={project.root}
          data-pinned={pinnedHere ? "true" : undefined}
          data-dragged={dragged ? "" : undefined}
          className={`sidebar-app${here ? " is-active" : ""}${status ? ` has-status is-${status}` : ""}${dropClass}`}
          aria-label={statusLabel ? `${projectDisplayName(project)} (${statusLabel})` : projectDisplayName(project)}
          aria-current={here ? "page" : undefined}
          aria-haspopup="dialog"
          aria-expanded={hovered?.root === project.root}
          aria-keyshortcuts="ArrowRight Alt+ArrowUp Alt+ArrowDown"
          onPointerDown={(event) => startDrag(event, project)}
          onPointerEnter={(event) => handleIconEnter(project, event.pointerType)}
          onPointerLeave={scheduleCloseHover}
          onKeyDown={(event) => handleKeyDown(event, index, project)}
          onClick={(event) => handleLinkClick(event, project)}
          onContextMenu={(event) => {
            event.preventDefault();
            closeHover();
            setMenu({ project, x: event.clientX, y: event.clientY });
          }}
        >
          <ProjectCover project={project} className="sidebar-app-cover" iconSize={18} mark />
          {status ? (
            <span className={`sidebar-app-status is-${status}`} title={statusLabel} aria-hidden="true">
              {status === "working" ? <Spinner size={10} /> : null}
            </span>
          ) : null}
        </a>
      );
    }

    return (
      <a
        key={project.root}
        ref={bindNode(project.root)}
        href={projectPath(project)}
        draggable={false}
        data-project-root={project.root}
        data-pinned={pinnedHere ? "true" : undefined}
        data-dragged={dragged ? "" : undefined}
        className={`sidebar-item sidebar-project-row${here ? " is-active" : ""}${dropClass}`}
        aria-current={here ? "page" : undefined}
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        onPointerDown={(event) => startDrag(event, project)}
        onKeyDown={(event) => handleKeyDown(event, index, project)}
        onClick={(event) => handleLinkClick(event, project)}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ project, x: event.clientX, y: event.clientY });
        }}
      >
        <span className="sidebar-item-icon" aria-hidden="true">
          <ProjectCover project={project} className="sidebar-cover" iconSize={12} mark />
        </span>
        <span className="sidebar-item-label">{projectDisplayName(project)}</span>
        {status === "waiting" ? (
          <span className="sidebar-project-status is-waiting" title={statusLabel} aria-hidden="true">
            <span className="project-status-dot is-waiting" />
          </span>
        ) : status === "working" ? (
          <span className="sidebar-project-status" title={statusLabel} aria-hidden="true">
            <Spinner size="xs" />
          </span>
        ) : status === "unread" ? (
          <span className="sidebar-project-status is-unread" title={statusLabel} aria-hidden="true">
            <span className="project-status-dot is-unread" />
          </span>
        ) : pinnedHere ? (
          <span className="sidebar-project-pin" aria-hidden="true">
            <Pin size="xs" />
          </span>
        ) : null}
      </a>
    );
  };

  // Single flat array keeps each project's `<a>` mounted when pinning/unpinning moves it across the divider.
  const renderedRows: ReactNode[] = [];
  for (let index = 0; index < visible.length; index++) {
    if (pinned.length > 0 && shownRecent.length > 0 && index === pinned.length) {
      renderedRows.push(<div key="__divider__" className="sidebar-project-divider" role="separator" />);
    }
    renderedRows.push(renderItem(visible[index]!, index));
  }

  const hoveredIndex = hovered ? visible.findIndex((project) => project.root === hovered.root) : -1;
  const hoveredProject = hoveredIndex >= 0 ? visible[hoveredIndex] : undefined;

  return (
    <>
      <div ref={listRef} className="sidebar-project-list">
        {renderedRows}
      </div>
      {variant === "rail" && hovered && hoveredProject ? (
        <ProjectHoverPopover
          key={hoveredProject.root}
          project={hoveredProject}
          getAnchor={() => itemNodes.current.get(hoveredProject.root) ?? null}
          autoFocus={hovered.keyboard}
          pinned={pinnedSet.has(hoveredProject.root)}
          chatContext={chatContext}
          onEnter={() => {
            clearTimeout(closeTimer.current);
            closeTimer.current = undefined;
          }}
          onLeave={scheduleCloseHover}
          onClose={() => closeHover(true)}
          onTogglePin={() => void toggleProjectPin(hoveredProject.root)}
          onOpenProject={() => {
            closeHover();
            navigate(projectPath(hoveredProject));
          }}
          onSelectChat={(chatId) => openProjectChat(hoveredProject, chatId)}
          onNewChat={() => openProjectChat(hoveredProject, undefined, true)}
        />
      ) : null}
      <MenuAtPoint point={menu ? { x: menu.x, y: menu.y } : undefined} onClose={() => setMenu(undefined)} items={menuEntries} />
      {renaming ? <RenameProjectDialog project={renaming} onClose={() => setRenaming(undefined)} /> : null}
      {forgetting ? <ForgetProjectDialog project={forgetting} onClose={() => setForgetting(undefined)} /> : null}
    </>
  );
}

function ProjectHoverPopover({
  project,
  getAnchor,
  autoFocus,
  pinned,
  chatContext,
  onEnter,
  onLeave,
  onClose,
  onTogglePin,
  onOpenProject,
  onSelectChat,
  onNewChat,
}: {
  project: Project;
  getAnchor: () => HTMLElement | null;
  autoFocus: boolean;
  pinned: boolean;
  chatContext?: ProjectNavChatContext;
  onEnter: () => void;
  onLeave: () => void;
  onClose: () => void;
  onTogglePin: () => void;
  onOpenProject: () => void;
  onSelectChat: (chatId: string) => void;
  onNewChat: () => void;
}) {
  const anchorRef = useRef<HTMLElement | null>(null);
  anchorRef.current = getAnchor();
  const panelRef = useRef<HTMLDivElement>(null);
  const style = useAnchoredPosition(true, anchorRef, panelRef, "right-start", 10);

  const isCurrent = chatContext?.root === project.root;
  const [fetched, setFetched] = useState<{ root: string; chats: ChatSummary[] } | undefined>(() => {
    if (isCurrent) return undefined;
    const cached = cachedProjectChats(project.root);
    return cached ? { root: project.root, chats: cached } : undefined;
  });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!autoFocus) return;
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>("button")?.focus());
  }, [autoFocus]);

  useEffect(() => {
    if (isCurrent) return;
    let live = true;
    setFailed(false);
    const load = () => {
      const cached = cachedProjectChats(project.root);
      if (cached) {
        setFetched({ root: project.root, chats: cached });
        return;
      }
      void loadProjectChats(project.root).then(
        (list) => live && setFetched({ root: project.root, chats: list }),
        () => live && setFailed(true),
      );
    };
    load();
    const onInvalidated = (changedRoot?: string) => {
      if (!changedRoot || changedRoot === project.root) load();
    };
    chatCacheListeners.add(onInvalidated);
    return () => {
      live = false;
      chatCacheListeners.delete(onInvalidated);
    };
  }, [isCurrent, project.root]);

  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isComposing(event)) {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  const chats = isCurrent ? chatContext.chats : fetched?.root === project.root ? fetched.chats : undefined;
  const shown = chats?.slice(0, MAX_POPOVER_CHATS);

  const display = projectDisplayName(project);

  return createPortal(
    <div
      ref={panelRef}
      className="ui-popover conversation-popover rail-project-popover"
      role="dialog"
      aria-label={display}
      style={style}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
    >
      <div className="rail-popover-head">
        <button type="button" className="rail-popover-title" onClick={onOpenProject}>
          {display}
        </button>
        <div className="rail-popover-actions">
          <IconButton
            size="sm"
            className={`rail-popover-pin${pinned ? " is-pinned" : ""}`}
            label={pinned ? t("projectMenu.unpin") : t("projectMenu.pin")}
            aria-pressed={pinned}
            onClick={onTogglePin}
          >
            <Pin size="sm" />
          </IconButton>
          <IconButton size="sm" label={t("chat.newConversation")} onClick={onNewChat}>
            <Plus size="sm" />
          </IconButton>
        </div>
      </div>
      {shown === undefined ? (
        <div className="rail-popover-state">{failed ? <span>{t("sidebar.noChatsYet")}</span> : <Spinner size="sm" />}</div>
      ) : shown.length === 0 ? (
        <div className="rail-popover-state">
          <span>{t("sidebar.noChatsYet")}</span>
        </div>
      ) : (
        <div className="conversation-list rail-popover-chats">
          {shown.map((chat) => {
            const active = isCurrent && chat.id === chatContext.currentChatId;
            const waitingChat = chat.status === "waiting";
            const running = chat.status === "working";
            return (
              <button key={chat.id} type="button" className={`rail-popover-chat${active ? " is-active" : ""}`} onClick={() => onSelectChat(chat.id)}>
                <span className="conversation-option-title">{chat.title || t("chat.newConversation")}</span>
                {waitingChat || running || active ? (
                  <span className="rail-popover-chat-mark" title={waitingChat ? t("projectCard.waiting") : running ? t("projectCard.working") : undefined} aria-hidden="true">
                    {waitingChat ? <span className="project-status-dot is-waiting" /> : running ? <Spinner size="xs" /> : <Check size="xs" />}
                  </span>
                ) : null}
                <span className="conversation-option-meta">{ago(chat.updatedAt)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>,
    document.body,
  );
}
