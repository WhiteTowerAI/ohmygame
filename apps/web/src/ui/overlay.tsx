import {
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, CircleCheck, DangerCircle, InfoCircle, Search, X } from "../icons.js";
import { t } from "../i18n.js";
import { isComposing } from "../keys.ts";
import { Button, IconButton } from "./button.js";
import { rankCommands, type SearchableCommand, type TextRange } from "./command-search.ts";
import { Kbd } from "./display.js";
import "./overlay.css";

export type Placement =
  | "bottom-start"
  | "bottom-end"
  | "top-start"
  | "top"
  | "bottom"
  | "right"
  | "right-start";

/** Selector matching open non-modal floating overlays (Popovers, DropdownMenus, Selects, and ModelPicker). */
export const FLOATING_OVERLAY_SELECTOR = ".ui-popover, .model-picker";

/** True when a capture-phase scroll event on `target` can move `element`'s viewport coordinates. */
export function scrollAffects(target: EventTarget | null, element: Element | null): boolean {
  if (!element || !target) return false;
  if ((typeof window !== "undefined" && target === window) || (typeof document !== "undefined" && target === document)) return true;
  return target !== element && typeof (target as Node).contains === "function" && (target as Node).contains(element);
}

/** Fixed-position coordinates that keep `floating` beside `anchor` inside the window. */
export function useAnchoredPosition(
  open: boolean,
  anchor: RefObject<Element | null>,
  floating: RefObject<HTMLElement | null>,
  placement: Placement,
  offset = 6,
) {
  // Unplaced, the panel is transparent rather than hidden, so a menu can focus
  // its first item before the position lands (it does so before paint).
  const [style, setStyle] = useState<React.CSSProperties>({ opacity: 0 });
  const update = useCallback(() => {
    const a = anchor.current?.getBoundingClientRect();
    const f = floating.current;
    if (!a || !f) return;
    const width = f.offsetWidth,
      height = f.offsetHeight;
    let top = placement.startsWith("top")
      ? a.top - height - offset
      : placement === "right"
        ? a.top + a.height / 2 - height / 2
        : placement === "right-start"
          ? a.top
          : a.bottom + offset;
    let left = placement.endsWith("end")
      ? a.right - width
      : placement === "top" || placement === "bottom"
        ? a.left + a.width / 2 - width / 2
        : placement.startsWith("right")
          ? a.right + offset
          : a.left;
    if (
      placement.startsWith("bottom") &&
      top + height > innerHeight - 8 &&
      a.top - height - offset > 8
    )
      top = a.top - height - offset;
    if (placement.startsWith("top") && top < 8) top = a.bottom + offset;
    left = Math.min(Math.max(8, left), innerWidth - width - 8);
    top = Math.min(Math.max(8, top), innerHeight - height - 8);
    // It grows out of its trigger: from the trigger's middle, as near as the panel reaches.
    const originX = Math.min(Math.max(0, a.left + a.width / 2 - left), width);
    const originY = Math.min(Math.max(0, a.top + a.height / 2 - top), height);
    const transformOrigin = `${Math.round(originX)}px ${Math.round(originY)}px`;
    setStyle((prev) =>
      prev.opacity === undefined &&
      prev.top === top &&
      prev.left === left &&
      prev.transformOrigin === transformOrigin
        ? prev
        : { top, left, transformOrigin },
    );
  }, [anchor, floating, placement, offset]);
  useLayoutEffect(() => {
    if (!open) {
      setStyle({ opacity: 0 });
      return;
    }
    const onScroll = (event: Event) => {
      if (scrollAffects(event.target, anchor.current)) update();
    };
    update();
    addEventListener("resize", update);
    addEventListener("scroll", onScroll, true);
    // A panel whose content changes size, as a list switching views, is placed again.
    const resized = new ResizeObserver(update);
    if (floating.current) resized.observe(floating.current);
    return () => {
      removeEventListener("resize", update);
      removeEventListener("scroll", onScroll, true);
      resized.disconnect();
    };
  }, [open, anchor, floating, update]);
  return style;
}

/** Lets nested portaled popovers (such as a Select inside a Popover) stay inside their parent's dismiss boundary. */
const OverlayNesting = createContext<((node: HTMLElement) => () => void) | null>(null);

/** Closes on a press outside `refs` or on Escape; `refs[0]` is the anchor, which gets focus back from inside. */
function useDismiss(
  open: boolean,
  onClose: () => void,
  refs: RefObject<HTMLElement | null>[],
  descendants?: RefObject<Set<HTMLElement>>,
) {
  // Keep the latest onClose in a ref so parent re-renders with inline handlers never churn document listeners.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && refs.some((ref) => ref.current?.contains(target))) return;
      if (target && descendants && [...descendants.current].some((node) => node.contains(target))) return;
      // Clicking a modal backdrop dismisses only this floating layer instead of closing the enclosing dialog too.
      if (target instanceof Element && target.classList.contains("ui-backdrop")) event.stopPropagation();
      closeRef.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isComposing(event)) {
        // Let the innermost open nested popover handle Escape first.
        if (descendants && descendants.current.size > 0) return;
        event.preventDefault();
        event.stopPropagation();
        const focused = refs.some((ref) => ref.current?.contains(document.activeElement));
        closeRef.current();
        if (focused) {
          const anchorEl = refs[0]?.current;
          if (anchorEl) {
            const target = anchorEl.tabIndex >= 0 ? anchorEl : anchorEl.querySelector<HTMLElement>("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])");
            (target ?? anchorEl).focus();
          }
        }
      }
    };
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, refs, descendants]);
}

// ---------- Popover ----------

/** A floating panel anchored to `anchor`. The caller owns `open`. */
export function Popover({
  open,
  onClose,
  anchor,
  placement = "bottom-start",
  matchWidth = false,
  className = "",
  children,
  label,
}: {
  open: boolean;
  onClose: () => void;
  anchor: RefObject<HTMLElement | null>;
  placement?: Placement;
  matchWidth?: boolean;
  className?: string;
  label?: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const descendants = useRef(new Set<HTMLElement>());
  const registerWithParent = useContext(OverlayNesting);
  const registerChild = useCallback(
    (node: HTMLElement) => {
      descendants.current.add(node);
      const unregisterParent = registerWithParent?.(node);
      return () => {
        descendants.current.delete(node);
        unregisterParent?.();
      };
    },
    [registerWithParent],
  );
  useLayoutEffect(() => {
    if (!open || !registerWithParent || !panel.current) return;
    return registerWithParent(panel.current);
  }, [open, registerWithParent]);
  const style = useAnchoredPosition(open, anchor, panel, placement);
  const refs = useRef([anchor, panel]).current;
  useDismiss(open, onClose, refs, descendants);
  if (!open) return null;
  return createPortal(
    <OverlayNesting.Provider value={registerChild}>
      <div
        ref={panel}
        className={`ui-popover ${className}`}
        role="dialog"
        aria-label={label}
        style={{
          ...style,
          ...(matchWidth && anchor.current
            ? { minWidth: Math.min(anchor.current.offsetWidth, Math.max(0, innerWidth - 16)) }
            : {}),
        }}
      >
        {children}
      </div>
    </OverlayNesting.Provider>,
    document.body,
  );
}

// ---------- Tooltip ----------

/** Shows `content` immediately on hover or focus. The child must accept a ref and event props. */
export function Tooltip({
  content,
  placement = "top",
  children,
}: {
  content: ReactNode;
  placement?: Placement;
  children: ReactElement<Record<string, unknown>>;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  const id = useId();
  const style = useAnchoredPosition(open, anchor, tip, placement);
  const show = () => setOpen(true);
  const hide = () => setOpen(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !isComposing(event)) setOpen(false); };
    const onPointerDown = (event: PointerEvent) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(false);
    };
    const away = () => setOpen(false);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("wheel", away, { capture: true, passive: true });
    window.addEventListener("blur", away);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("wheel", away, true);
      window.removeEventListener("blur", away);
    };
  }, [open]);
  if (!isValidElement(children)) return children;
  const childProps = children.props;
  const childRef = childProps.ref as ((node: HTMLElement | null) => void) | RefObject<HTMLElement | null> | undefined;
  return (
    <>
      {cloneElement(children, {
        ref: (node: HTMLElement | null) => {
          anchor.current = node;
          if (typeof childRef === "function") childRef(node);
          else if (childRef && typeof childRef === "object" && "current" in childRef) childRef.current = node;
        },
        onPointerEnter: (event: React.PointerEvent) => {
          show();
          (childProps.onPointerEnter as ((event: React.PointerEvent) => void) | undefined)?.(event);
        },
        onPointerLeave: (event: React.PointerEvent) => {
          hide();
          (childProps.onPointerLeave as ((event: React.PointerEvent) => void) | undefined)?.(event);
        },
        onFocus: (event: React.FocusEvent) => {
          show();
          (childProps.onFocus as ((event: React.FocusEvent) => void) | undefined)?.(event);
        },
        onBlur: (event: React.FocusEvent) => {
          hide();
          (childProps.onBlur as ((event: React.FocusEvent) => void) | undefined)?.(event);
        },
        // A click that does something hides the tip; on a mark that only
        // explains, such as a help icon, it shows it.
        onClick: (event: React.MouseEvent) => {
          const onClick = childProps.onClick as ((event: React.MouseEvent) => void) | undefined;
          if (!onClick && !childProps.href) return show();
          hide();
          onClick?.(event);
        },
        "aria-describedby": open ? id : undefined,
      })}
      {open
        ? createPortal(
            <div
              ref={tip}
              id={id}
              role="tooltip"
              className="ui-tooltip"
              style={style}
            >
              {content}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

// ---------- Menu ----------

export interface MenuItem {
  label: ReactNode;
  /** A second line under the label. */
  description?: ReactNode;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Makes it a checkbox item; a check shows while it is on. */
  checked?: boolean;
  /** With `checked`, one choice of several, like a segmented control's. */
  radio?: boolean;
  onSelect?: (event?: React.MouseEvent<HTMLButtonElement>) => void;
}
export type MenuEntry = MenuItem | "separator" | { heading: string };

function MenuList({
  items,
  onClose,
}: {
  items: readonly MenuEntry[];
  onClose: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  // Labels line up past an icon column only when some item has an icon.
  const hasIcons = items.some((item) => typeof item === "object" && "label" in item && item.icon);
  useEffect(() => {
    list.current
      ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      ?.focus();
  }, []);
  const move = (event: React.KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = [
      ...(list.current?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      ) ?? []),
    ];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[
      (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) %
        buttons.length
    ]?.focus();
  };
  return (
    <div ref={list} className="ui-menu" role="menu" onKeyDown={move}>
      {items.map((item, index) =>
        item === "separator" ? (
          <div key={index} className="ui-menu-separator" role="separator" />
        ) : "heading" in item ? (
          <div key={index} className="ui-menu-heading">
            {item.heading}
          </div>
        ) : (
          <button
            key={index}
            type="button"
            role={item.checked === undefined ? "menuitem" : item.radio ? "menuitemradio" : "menuitemcheckbox"}
            aria-checked={item.checked}
            disabled={item.disabled}
            className={`ui-menu-item${item.danger ? " is-danger" : ""}${item.description ? " has-description" : ""}`}
            onClick={(event) => {
              item.onSelect?.(event);
              onClose();
            }}
          >
            {hasIcons ? (
              <span className="ui-menu-icon" aria-hidden="true">
                {item.icon}
              </span>
            ) : null}
            <span className="ui-menu-label">
              {item.label}
              {item.description ? (
                <small className="ui-menu-description">
                  {item.description}
                </small>
              ) : null}
            </span>
            {item.shortcut ? (
              <kbd className="ui-menu-shortcut">{item.shortcut}</kbd>
            ) : null}
            {item.checked ? (
              <Check size="sm" className="ui-menu-check" aria-hidden="true" />
            ) : null}
          </button>
        ),
      )}
    </div>
  );
}

/** A dropdown menu opened by `trigger`, which receives the toggle props. */
export function DropdownMenu({
  trigger,
  items,
  header,
  onOpenChange,
  placement = "bottom-start",
}: {
  trigger: (props: {
    ref: RefObject<HTMLButtonElement | null>;
    onClick: () => void;
    "aria-expanded": boolean;
    "aria-haspopup": "menu";
  }) => ReactNode;
  items: readonly MenuEntry[];
  /** Optional content rendered above the menu items (e.g. a compact summary card). */
  header?: (close: () => void) => ReactNode;
  onOpenChange?: (open: boolean) => void;
  placement?: Placement;
}) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const setNext = useCallback(
    (next: boolean) => {
      if (openRef.current === next) return;
      openRef.current = next;
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const close = useCallback(() => setNext(false), [setNext]);
  return (
    <>
      {trigger({
        ref: anchor,
        onClick: () => setNext(!open),
        "aria-expanded": open,
        "aria-haspopup": "menu",
      })}
      <Popover
        open={open}
        onClose={close}
        anchor={anchor}
        placement={placement}
        className="ui-popover-menu"
      >
        {header ? header(() => { close(); anchor.current?.focus(); }) : null}
        <MenuList
          items={items}
          onClose={() => {
            close();
            anchor.current?.focus();
          }}
        />
      </Popover>
    </>
  );
}

/**
 * Whether the user has an active text selection extending outside `container` that includes the pointer.
 * Keeps native Copy / Look Up / Translate menus working when right-clicking a multi-word prose selection
 * that happens to cross an inline link, while still letting entity menus open on unselected or smart-selected links.
 */
export function hasExternalTextSelection(container: EventTarget | null, event: { clientX: number; clientY: number }): boolean {
  if (!(container instanceof Node) || (event.clientX === 0 && event.clientY === 0)) return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !selection.toString().length) return false;
  let spansOutside = false;
  let hitsPointer = false;
  const pad = 2;
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (!container.contains(range.commonAncestorContainer)) spansOutside = true;
    const rects = range.getClientRects();
    for (let j = 0; j < rects.length; j++) {
      const rect = rects[j]!;
      if (rect.width === 0 && rect.height === 0) continue;
      if (
        event.clientX >= rect.left - pad &&
        event.clientX <= rect.right + pad &&
        event.clientY >= rect.top - pad &&
        event.clientY <= rect.bottom + pad
      ) {
        hitsPointer = true;
      }
    }
  }
  return spansOutside && hitsPointer;
}

/**
 * A right-click menu for an element of the caller's own: spread
 * `onContextMenu` on it and render `menu` beside it.
 */
export function useContextMenu(items: readonly MenuEntry[], { disabled = false, contained = false, preserveExternalSelection = false, menuClassName = "", resetKey }: {
  /** Right-click does nothing, and the browser's own menu stays away. */
  disabled?: boolean;
  /** Keeps the right-click from an enclosing area's menu. */
  contained?: boolean;
  /** Let native selection menus win when the pointer sits inside a text selection spanning outside this element. */
  preserveExternalSelection?: boolean;
  /** Added to the menu's popover, so a menu opened over a high overlay can stack above it. */
  menuClassName?: string;
  /** Dismisses an open menu when the target it represents changes (e.g. a refreshed media URL). */
  resetKey?: unknown;
} = {}): { onContextMenu: (event: React.MouseEvent) => void; menu: ReactNode } {
  const [point, setPoint] = useState<{ x: number; y: number }>();
  const close = useCallback(() => setPoint(undefined), []);
  useEffect(() => {
    if (disabled) setPoint(undefined);
  }, [disabled]);
  useEffect(() => {
    setPoint(undefined);
  }, [resetKey]);
  return {
    onContextMenu: (event) => {
      if (preserveExternalSelection && hasExternalTextSelection(event.currentTarget, event)) return;
      event.preventDefault();
      if (contained && !disabled) event.stopPropagation();
      if (disabled) return;
      if (event.clientX === 0 && event.clientY === 0 && event.currentTarget instanceof Element) {
        const rect = event.currentTarget.getBoundingClientRect();
        setPoint({ x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.bottom) });
      } else {
        setPoint({ x: event.clientX, y: event.clientY });
      }
    },
    menu: <MenuAtPoint point={disabled ? undefined : point} items={items} onClose={close} className={menuClassName} />,
  };
}

/** `items` as a menu at `point`, for an area that tracks what was right-clicked itself. */
export function MenuAtPoint({ point, items, onClose, className = "" }: {
  point?: { x: number; y: number };
  items: readonly MenuEntry[];
  onClose: () => void;
  className?: string;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const open = Boolean(point);
  const wasOpen = useRef(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else if (!open && wasOpen.current) {
      const active = document.activeElement;
      // Only restore focus when closing the unfocusable-anchor menu dropped focus to body (Escape, selection, or reset).
      if (!active || active === document.body) {
        const previous = returnFocus.current;
        const top = openModals.at(-1)?.current;
        if (previous?.isConnected && (!top || top.contains(previous))) previous.focus({ preventScroll: true });
        else top?.focus({ preventScroll: true });
      }
      returnFocus.current = null;
    }
    wasOpen.current = open;
  }, [open]);
  return <>
    {point
      ? createPortal(
          <span
            ref={anchor}
            className="ui-context-anchor"
            style={{ left: point.x, top: point.y }}
          />,
          document.body,
        )
      : null}
    <Popover
      key={point ? `${point.x}:${point.y}` : undefined}
      open={open}
      onClose={onClose}
      anchor={anchor}
      placement="bottom-start"
      className={`ui-popover-menu ${className}`}
    >
      <MenuList items={items} onClose={onClose} />
    </Popover>
  </>;
}

/** Opens `items` at the pointer on right-click inside `children`. */
export function ContextMenu({
  items,
  disabled = false,
  inline = false,
  menuClassName = "",
  children,
}: {
  items: readonly MenuEntry[];
  /** Right-click does nothing; the wrapper stays, so its children are not remounted. */
  disabled?: boolean;
  /** Wraps the children in a span, for a target inside running text such as a link. */
  inline?: boolean;
  /** Added to the menu's popover, so a menu opened over a high overlay can stack above it. */
  menuClassName?: string;
  children: ReactNode;
}) {
  // An inline target sits inside a larger area that may have a menu of its own or span a prose selection.
  const { onContextMenu, menu } = useContextMenu(items, { disabled, contained: inline, preserveExternalSelection: inline, menuClassName });
  const Wrapper = inline ? "span" : "div";
  return (
    <Wrapper className="ui-context-area" onContextMenu={onContextMenu}>
      {children}
      {menu}
    </Wrapper>
  );
}

// ---------- Dialog and Sheet ----------

// The open modals' panels. Only the one holding focus answers Escape and Tab
// (the innermost, when one holds another), so a menu opened over a dialog
// closes alone; with focus outside them all, the last opened answers.
const openModals: RefObject<HTMLDivElement | null>[] = [];

function modalFor(target: EventTarget | null): RefObject<HTMLDivElement | null> | undefined {
  const holding = openModals.filter((modal) => target instanceof Node && modal.current?.contains(target));
  return holding.find((modal) => holding.every((other) => other === modal || !modal.current?.contains(other.current))) ?? openModals.at(-1);
}

const MODAL_INITIAL_FOCUS =
  '[autofocus]:not(:disabled), input:not([type="hidden"], [type="checkbox"], [type="radio"], [type="file"], [type="range"], [type="button"], [type="submit"], [type="reset"], :disabled), textarea:not(:disabled), select:not(:disabled)';

/** Focus, Esc and Tab handling for a modal panel, nested modals included. */
export function useModal(open: boolean, onClose: () => void) {
  const panel = useRef<HTMLDivElement>(null);
  // Read the latest onClose without re-running the effect, which would move
  // focus back to the first field on every render of an inline handler.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    openModals.push(panel);
    const previous = document.activeElement as HTMLElement | null;
    // Content that focused its own field on mount keeps it. Otherwise focus an
    // explicit target or text/select field, falling back to the modal container
    // itself so info/media dialogs never highlight an arbitrary button on open.
    if (!panel.current?.contains(document.activeElement)) {
      const target = panel.current?.querySelector<HTMLElement>("[data-modal-initial-focus]")
        ?? panel.current?.querySelector<HTMLElement>(MODAL_INITIAL_FOCUS);
      (target ?? panel.current)?.focus({ preventScroll: true });
    }
    const onKey = (event: KeyboardEvent) => {
      if (modalFor(event.target) !== panel) return;
      if (event.key === "Escape" && !event.defaultPrevented && !isComposing(event)) {
        // Handled here, so a page's own Escape listener doesn't close it too.
        event.stopPropagation();
        close.current();
      }
      if (event.key !== "Tab" || !panel.current) return;
      const focusable = [
        ...panel.current.querySelectorAll<HTMLElement>(
          "button, [href], input, select, textarea, summary, [tabindex]:not([tabindex='-1'])",
        ),
      ].filter((el) => !el.hasAttribute("disabled") && el.getAttribute("tabindex") !== "-1" && !el.closest("[hidden]"));
      const first = focusable[0],
        last = focusable.at(-1);
      // From the panel itself, or after a menu closed and left focus nowhere,
      // Tab moves into the panel; with nothing to focus there, focus stays on it.
      const active = document.activeElement;
      if (!first || active === panel.current || active === document.body) {
        event.preventDefault();
        if (!first) panel.current.focus();
        else (event.shiftKey ? last! : first).focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const index = openModals.indexOf(panel);
      if (index >= 0) openModals.splice(index, 1);
      const top = openModals.at(-1)?.current;
      if (previous?.isConnected && (!top || top.contains(previous))) previous.focus();
      else top?.focus();
    };
  }, [open]);
  return panel;
}

/** Previous/next item navigation in a Dialog's header, with ArrowLeft / ArrowRight shortcuts. */
export interface DialogNav {
  index: number;
  total: number;
  onPrev?: () => void;
  onNext?: () => void;
}

/** A centered modal. Closes on Esc, the close button, or a click on the backdrop. */
export function Dialog({
  open,
  onClose,
  title,
  description,
  footer,
  size = "md",
  nav,
  className,
  backdropClassName,
  panelRef,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  nav?: DialogNav;
  className?: string;
  /** Extra class on the backdrop, e.g. `ui-backdrop-viewer` to stack media viewers above Windows window controls. */
  backdropClassName?: string;
  /** Optional ref to the dialog panel container (e.g. for dialog-wide native OS file-drop targets). */
  panelRef?: RefObject<HTMLDivElement | null>;
  children?: ReactNode;
}) {
  const panel = useModal(open, onClose);
  const setPanel = useCallback(
    (node: HTMLDivElement | null) => {
      panel.current = node;
      if (panelRef) panelRef.current = node;
    },
    [panel, panelRef],
  );
  const id = useId();
  const hasNav = Boolean(nav && nav.total > 1);
  const onPrev = nav?.onPrev;
  const onNext = nav?.onNext;
  useEffect(() => {
    if (!open || !hasNav) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isComposing(event)) return;
      if (modalFor(event.target) !== panel) return;
      if (document.querySelector(FLOATING_OVERLAY_SELECTOR)) return;
      const target = event.target as HTMLElement | null;
      if (target && (["INPUT", "TEXTAREA", "SELECT", "AUDIO", "VIDEO"].includes(target.tagName) || target.isContentEditable || target.getAttribute("role") === "slider")) return;
      if (event.key === "ArrowLeft" && onPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === "ArrowRight" && onNext) {
        event.preventDefault();
        onNext();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, hasNav, onPrev, onNext, panel]);
  if (!open) return null;
  return createPortal(
    <div
      className={`ui-backdrop${backdropClassName ? ` ${backdropClassName}` : ""}`}
      onContextMenu={(event) => event.stopPropagation()}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={setPanel}
        tabIndex={-1}
        className={`ui-dialog ui-dialog-${size}${className ? ` ${className}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
      >
        <div className="ui-dialog-head">
          <div>
            <h2 id={id} className="ui-dialog-title">
              {title}
            </h2>
            {description ? (
              <p className="ui-dialog-description">{description}</p>
            ) : null}
          </div>
          <div className="ui-dialog-controls">
            {hasNav && nav ? (
              <>
                <span className="ui-dialog-count" aria-live="polite">
                  {nav.index + 1} / {nav.total}
                </span>
                <IconButton size="sm" label={t("common.previous")} disabled={!nav.onPrev} onClick={nav.onPrev}>
                  <ChevronLeft size="sm" />
                </IconButton>
                <IconButton size="sm" label={t("common.next")} disabled={!nav.onNext} onClick={nav.onNext}>
                  <ChevronRight size="sm" />
                </IconButton>
              </>
            ) : null}
            <IconButton
              size="sm"
              label={t("common.close")}
              className="ui-dialog-close"
              onClick={onClose}
            >
              <X size="md" />
            </IconButton>
          </div>
        </div>
        {children ? <div className="ui-dialog-body">{children}</div> : null}
        {footer ? <div className="ui-dialog-footer">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

export interface ConfirmRequest {
  title: ReactNode;
  description?: ReactNode;
  confirmLabel: string;
  /** Deleting or otherwise losing work. */
  danger?: boolean;
}

/**
 * Asks before an action in the app's own dialog, in place of `window.confirm`:
 * `if (!(await confirm({ ... }))) return;`. Render the returned dialog once.
 */
export function useConfirm(): [confirm: (request: ConfirmRequest) => Promise<boolean>, dialog: ReactNode] {
  const [pending, setPending] = useState<{ request: ConfirmRequest; resolve: (confirmed: boolean) => void }>();
  const confirm = useCallback((request: ConfirmRequest) => new Promise<boolean>((resolve) => {
    setPending((current) => {
      current?.resolve(false);
      return { request, resolve };
    });
  }), []);
  // A dialog still open when its owner goes away answers no.
  const latest = useRef(pending);
  latest.current = pending;
  useEffect(() => () => latest.current?.resolve(false), []);
  const settle = (confirmed: boolean) => {
    pending?.resolve(confirmed);
    setPending(undefined);
  };
  const dialog = (
    <Dialog
      open={!!pending}
      size="sm"
      onClose={() => settle(false)}
      title={pending?.request.title}
      description={pending?.request.description}
      footer={
        <>
          {/* Enter shouldn't lose work, so a danger confirm starts on Cancel. */}
          <Button autoFocus={!!pending?.request.danger} onClick={() => settle(false)}>{t("common.cancel")}</Button>
          <Button variant={pending?.request.danger ? "danger" : "primary"} autoFocus={!pending?.request.danger} onClick={() => settle(true)}>
            {pending?.request.confirmLabel}
          </Button>
        </>
      }
    />
  );
  return [confirm, dialog];
}

export interface Command extends SearchableCommand {
  icon?: ReactNode;
  shortcut?: string;
  run: () => void;
  /** Optional handler invoked on Cmd/Ctrl+Enter or Cmd/Ctrl+Click. */
  openInNewWindow?: () => void;
}

function HighlightedText({ text, ranges }: { text: string; ranges: readonly TextRange[] }) {
  if (!ranges.length) return <>{text}</>;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) nodes.push(text.slice(cursor, range.start));
    nodes.push(
      <mark key={`${range.start}-${range.end}`} className="ui-command-match">
        {text.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return <>{nodes}</>;
}

/**
 * The command menu: type to filter, arrows to move, Enter to run. Commands list
 * under their group's heading, ranked by match relevance while searching.
 */
export function CommandMenu({
  open,
  onClose,
  commands,
  placeholder,
  recentIds,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  commands: readonly Command[];
  placeholder?: string;
  recentIds?: readonly string[];
  onSelect?: (command: Command) => void;
}) {
  const panel = useModal(open, onClose);
  const id = useId();
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const filtered = useMemo(
    () => rankCommands(commands, query, { recentIds, recentGroup: t("commandMenu.recent") }),
    [commands, query, recentIds],
  );
  const active = useMemo(() => {
    if (!filtered.length) return 0;
    if (!activeId) return 0;
    const found = filtered.findIndex((item) => item.command.id === activeId);
    return found >= 0 ? found : 0;
  }, [filtered, activeId]);
  useEffect(() => {
    if (open) return;
    setQuery("");
    setActiveId(undefined);
  }, [open]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  if (!open) return null;
  const run = (command?: Command, inNewWindow = false) => {
    if (!command) return;
    onSelect?.(command);
    onClose();
    if (inNewWindow && command.openInNewWindow) command.openInNewWindow();
    else command.run();
  };
  const option = (index: number) => `${id}-option-${index}`;
  return createPortal(
    <div
      className="ui-backdrop ui-command-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={panel} tabIndex={-1} className="ui-command" role="dialog" aria-modal="true" aria-label={t("commandMenu.label")}>
        <div className="ui-command-input">
          <Search size="md" aria-hidden="true" />
          <input
            value={query}
            placeholder={placeholder ?? t("commandMenu.placeholder")}
            aria-label={t("commandMenu.label")}
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={filtered[active] ? option(active) : undefined}
            aria-autocomplete="list"
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveId(undefined);
            }}
            onKeyDown={(event) => {
              if (isComposing(event)) return;
              if (event.key === "ArrowDown" && filtered.length) {
                event.preventDefault();
                setActiveId(filtered[(active + 1) % filtered.length]?.command.id);
              } else if (event.key === "ArrowUp" && filtered.length) {
                event.preventDefault();
                setActiveId(filtered[(active - 1 + filtered.length) % filtered.length]?.command.id);
              } else if (event.key === "Enter") {
                event.preventDefault();
                run(filtered[active]?.command, event.metaKey || event.ctrlKey);
              } else if (event.key === "Escape") {
                // Closes the menu before Escape reaches a dialog beneath that
                // listens for it on the document or window.
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            }}
          />
          <Kbd>Esc</Kbd>
        </div>
        <div ref={list} id={`${id}-list`} className="ui-command-list" role="listbox" aria-label={t("commandMenu.label")}>
          {filtered.length ? filtered.map((entry, index) => {
            const { command, group, labelRanges, subtitleRanges } = entry;
            return (
              <Fragment key={command.id}>
                {group !== filtered[index - 1]?.group ? <div className="ui-command-heading" role="presentation">{group}</div> : null}
                <div
                  id={option(index)}
                  data-index={index}
                  role="option"
                  aria-selected={index === active}
                  className={`ui-command-item${index === active ? " is-active" : ""}`}
                  onPointerMove={() => setActiveId(command.id)}
                  onClick={(event) => run(command, event.metaKey || event.ctrlKey)}
                >
                  <span className="ui-command-icon" aria-hidden="true">{command.icon}</span>
                  <span className="ui-command-text">
                    <span className="ui-command-label">
                      <HighlightedText text={command.label} ranges={labelRanges} />
                    </span>
                    {command.subtitle ? (
                      <span className="ui-command-subtitle">
                        <HighlightedText text={command.subtitle} ranges={subtitleRanges} />
                      </span>
                    ) : null}
                  </span>
                  {command.shortcut ? <kbd>{command.shortcut}</kbd> : null}
                </div>
              </Fragment>
            );
          }) : <p className="ui-command-empty">{t("commandMenu.empty", { query: query.trim() })}</p>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A panel that slides in from the right edge for details that need room. */
export function Sheet({
  open,
  onClose,
  title,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const panel = useModal(open, onClose);
  const id = useId();
  if (!open) return null;
  return createPortal(
    <div
      className="ui-backdrop ui-backdrop-sheet"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        tabIndex={-1}
        className="ui-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
      >
        <div className="ui-dialog-head">
          <h2 id={id} className="ui-dialog-title">
            {title}
          </h2>
          <IconButton
            size="sm"
            label={t("common.close")}
            className="ui-dialog-close"
            onClick={onClose}
          >
            <X size="md" />
          </IconButton>
        </div>
        <div className="ui-sheet-body">{children}</div>
        {footer ? <div className="ui-dialog-footer">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

// ---------- Toast ----------

interface ToastItem {
  id: number;
  title: ReactNode;
  description?: ReactNode;
  tone?: "default" | "info" | "success" | "danger";
  action?: { label: string; onClick: () => void };
  leaving?: boolean;
}
const ToastContext = createContext<(toast: Omit<ToastItem, "id" | "leaving">) => void>(
  () => {},
);

const TOAST_EXIT_MS = 160;
const TOAST_ICONS = {
  success: CircleCheck,
  danger: DangerCircle,
  info: InfoCircle,
} as const;

/** Holds the toast stack; `useToast()` returns the function that shows one. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const next = useRef(0);
  const hovered = useRef(false);
  const focused = useRef(false);
  const timers = useRef(
    new Map<number, { timer?: number; exit?: number; remaining: number; startedAt: number }>(),
  );

  const isPaused = () => hovered.current || focused.current;

  const clearEntry = (id: number) => {
    const entry = timers.current.get(id);
    if (!entry) return;
    if (entry.timer !== undefined) window.clearTimeout(entry.timer);
    if (entry.exit !== undefined) window.clearTimeout(entry.exit);
    timers.current.delete(id);
  };

  const dismiss = useCallback((id: number) => {
    const entry = timers.current.get(id);
    if (entry?.exit !== undefined) return;
    if (entry?.timer !== undefined) window.clearTimeout(entry.timer);
    setToasts((list) =>
      list.map((item) => (item.id === id ? { ...item, leaving: true } : item)),
    );
    const exit = window.setTimeout(() => {
      timers.current.delete(id);
      if (timers.current.size === 0) {
        hovered.current = false;
        focused.current = false;
      }
      setToasts((list) => list.filter((item) => item.id !== id));
    }, TOAST_EXIT_MS);
    timers.current.set(id, { exit, remaining: 0, startedAt: 0 });
  }, []);

  const schedule = useCallback(
    (id: number, remaining: number) => {
      const timer = isPaused()
        ? undefined
        : window.setTimeout(() => dismiss(id), remaining);
      timers.current.set(id, { timer, remaining, startedAt: Date.now() });
    },
    [dismiss],
  );

  const syncPause = useCallback(() => {
    const pause = isPaused();
    const now = Date.now();
    for (const [id, entry] of timers.current) {
      if (entry.exit !== undefined) continue;
      if (pause && entry.timer !== undefined) {
        window.clearTimeout(entry.timer);
        timers.current.set(id, {
          remaining: Math.max(0, entry.remaining - (now - entry.startedAt)),
          startedAt: 0,
        });
      } else if (!pause && entry.timer === undefined) {
        const timer = window.setTimeout(() => dismiss(id), entry.remaining);
        timers.current.set(id, { timer, remaining: entry.remaining, startedAt: now });
      }
    }
  }, [dismiss]);

  useEffect(
    () => () => {
      for (const id of timers.current.keys()) clearEntry(id);
    },
    [],
  );

  const show = useCallback(
    (toast: Omit<ToastItem, "id" | "leaving">) => {
      const id = (next.current += 1);
      const duration = toast.tone === "danger" || toast.action ? 5000 : 4000;
      setToasts((list) => {
        const active = list.filter((item) => !item.leaving);
        const evicted = active.slice(0, Math.max(0, active.length - 2));
        for (const item of evicted) clearEntry(item.id);
        const evictedIds = new Set(evicted.map((item) => item.id));
        return [...list.filter((item) => !evictedIds.has(item.id)), { ...toast, id }];
      });
      schedule(id, duration);
    },
    [schedule],
  );

  return (
    <ToastContext.Provider value={show}>
      {children}
      {createPortal(
        <ol
          className="ui-toasts"
          aria-live="polite"
          onPointerEnter={() => {
            hovered.current = true;
            syncPause();
          }}
          onPointerLeave={() => {
            hovered.current = false;
            syncPause();
          }}
          onFocus={() => {
            focused.current = true;
            syncPause();
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              focused.current = false;
              syncPause();
            }
          }}
        >
          {toasts.map((toast) => {
            const tone = toast.tone ?? "default";
            const Icon = tone === "default" ? undefined : TOAST_ICONS[tone];
            return (
              <li
                key={toast.id}
                className={`ui-toast ui-toast-${tone}${toast.leaving ? " is-leaving" : ""}`}
                role={tone === "danger" ? "alert" : "status"}
                aria-atomic="true"
                onClick={(event) => {
                  if ((event.target as Element).closest("button, a")) return;
                  if (window.getSelection()?.toString()) return;
                  dismiss(toast.id);
                }}
              >
                {Icon ? (
                  <span className="ui-toast-icon" aria-hidden="true">
                    <Icon size="md" />
                  </span>
                ) : null}
                <div className="ui-toast-text">
                  <p className="ui-toast-title">{toast.title}</p>
                  {toast.description ? (
                    <p className="ui-toast-description">{toast.description}</p>
                  ) : null}
                </div>
                {toast.action ? (
                  <button
                    type="button"
                    className="ui-toast-action"
                    onClick={() => {
                      toast.action?.onClick();
                      dismiss(toast.id);
                    }}
                  >
                    {toast.action.label}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ol>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
