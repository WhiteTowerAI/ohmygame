import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { isComposing } from "../keys.ts";
import { isKeyboardFocusModality } from "./focus-modality.js";
import { scrollAffects } from "./overlay.js";

/** How long the pointer rests on a control before its tip shows. */
const SHOW_DELAY_MS = 550;
/** After a tip hides, another control in the same group shows at once, as when running along a toolbar. */
const WARM_MS = 400;
const GAP = 6;
const EDGE = 8;
/**
 * Where a claimed `title` waits while its tip shows. The `title` itself is left
 * empty rather than removed, which keeps the browser's own tooltip away and
 * lets a page that removes the title meanwhile be seen doing so.
 */
const HELD_TITLE = "data-ui-title";
/** Marks an `aria-label` lent from the title to a control the title alone names. */
const LENT_LABEL = "data-ui-title-label";
const SOURCES = `[title], [${HELD_TITLE}], [data-tooltip]`;
/** What gets a tip from its title: controls. Anything else asks for one with `data-tooltip`. */
const CONTROLS = "button, a[href], input, select, textarea, summary, [role=button], [role=tab], [role=link], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], [role=radio], [role=checkbox], [role=switch], [data-tooltip]";
/** Tips of controls inside it show above them, where a native view below (the desktop's game) can't cover them. */
const ABOVE = "[data-tips-above]";
/** Tips of controls inside it show to the right, as in a collapsed vertical rail so hovering down never covers the next icon. */
const RIGHT = "[data-tips-right]";

/**
 * Shows every control's `title` (and `data-tooltip`) as the app's own tip, in
 * place of the browser's: the same look as `Tooltip`, sooner, and on keyboard
 * focus too. Mount it once. The `title` is held aside only while its tip shows,
 * then put back, so it still names the control for assistive technology; a
 * control named by its title alone keeps that name as its `aria-label`
 * meanwhile. A frame's `title` names the frame and shows no tip, and neither
 * does a title that only repeats the control's text when none of it is cut off.
 * Only controls get tips: a date or a description in a tip is a block of text
 * over the page, so other titles show only text that is cut off.
 */
export function TooltipLayer() {
  const [tip, setTip] = useState<{ text: string; anchor: Element }>();
  useEffect(() => {
    let current: Element | undefined;
    // A control clicked while its tip showed keeps it hidden until the pointer leaves it.
    let quiet: Element | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let warmUntil = 0;
    let warmParent: Element | null = null;
    let shown = false;
    let watch: ReturnType<typeof setInterval> | undefined;
    // The page changed the control's title, or opened what it controls.
    const changes = new MutationObserver(() => {
      if (!current) return;
      if (current.getAttribute("aria-expanded") === "true" || (current.hasAttribute(HELD_TITLE) && current.getAttribute("title") === null) || !textOf(current)) return hide();
      hold(current);
      if (shown) setTip({ text: textOf(current), anchor: current });
    });

    function hold(element: Element) {
      const title = element.getAttribute("title");
      if (!title) return;
      element.setAttribute(HELD_TITLE, title);
      element.setAttribute("title", "");
      // A control the title alone names keeps that name while it is held.
      const named = element.hasAttribute("aria-label") || element.hasAttribute("aria-labelledby") || element.textContent?.trim();
      if (element.hasAttribute(LENT_LABEL) || !named) {
        element.setAttribute("aria-label", title);
        element.setAttribute(LENT_LABEL, "");
      }
    }
    function release(element: Element) {
      const title = element.getAttribute(HELD_TITLE);
      if (title === null) return;
      element.removeAttribute(HELD_TITLE);
      if (element.hasAttribute(LENT_LABEL)) {
        element.removeAttribute(LENT_LABEL);
        element.removeAttribute("aria-label");
      }
      // Put back only into the title left empty; one the page removed stays removed.
      if (element.getAttribute("title") === "") element.setAttribute("title", title);
    }
    function textOf(element: Element): string {
      return (element.getAttribute("title") || element.getAttribute(HELD_TITLE) || element.getAttribute("data-tooltip") || "").trim();
    }
    function sourceOf(node: EventTarget | null): Element | undefined {
      // A frame's title names the frame; it is not a tip.
      if (!(node instanceof Element) || node instanceof HTMLIFrameElement) return undefined;
      // An open menu covers what its button's tip would say.
      const element = node.closest(SOURCES);
      return element && element.getAttribute("aria-expanded") !== "true" ? element : undefined;
    }
    function hide() {
      clearTimeout(timer);
      clearInterval(watch);
      changes.disconnect();
      if (current) release(current);
      if (shown) {
        warmUntil = Date.now() + WARM_MS;
        warmParent = current?.parentElement ?? null;
      }
      current = undefined;
      shown = false;
      setTip(undefined);
    }
    function start(element: Element, delay: number) {
      if (element === current) return;
      hide();
      if (element === quiet || !textOf(element)) return;
      current = element;
      hold(element);
      changes.observe(element, { attributes: true, attributeFilter: ["title", "data-tooltip", "aria-expanded"] });
      timer = setTimeout(() => {
        if (current !== element) return;
        if (!element.isConnected) return hide();
        // The title stays held, so the browser's tip can't show it either.
        const text = textOf(element);
        if (element.matches(CONTROLS) ? repeatsText(element, text) && !cutOff(element) : !(repeatsText(element, text) && cutOff(element))) return;
        shown = true;
        setTip({ text: textOf(element), anchor: element });
        // A control that goes away, or is no longer pointed at or focused, takes its tip with it.
        watch = setInterval(() => {
          if (!element.isConnected || !(element.matches(":hover") || element === document.activeElement)) hide();
        }, 250);
      }, Date.now() < warmUntil && warmParent !== null && element.parentElement === warmParent ? 0 : delay);
    }

    const over = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const element = sourceOf(event.target);
      if (element) start(element, SHOW_DELAY_MS);
      else if (current) hide();
    };
    const out = (event: PointerEvent) => {
      const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (quiet && !(next && quiet.contains(next))) quiet = undefined;
      if (current && !(next && current.contains(next))) hide();
    };
    const focus = (event: FocusEvent) => {
      const element = sourceOf(event.target);
      if (!element || element !== event.target) return;
      let keyboard = false;
      if (isKeyboardFocusModality()) {
        try { keyboard = element.matches(":focus-visible"); } catch { keyboard = false; }
      }
      if (keyboard) start(element, 0);
    };
    const blur = (event: FocusEvent) => {
      if (current && event.target === current && !current.matches(":hover")) hide();
    };
    const press = () => {
      if (!current) return;
      quiet = current;
      hide();
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && !isComposing(event) && current) hide(); };
    const away = () => { if (current) hide(); };

    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointerout", out, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", blur, true);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("wheel", away, { capture: true, passive: true });
    window.addEventListener("blur", away);
    return () => {
      hide();
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", blur, true);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("wheel", away, true);
      window.removeEventListener("blur", away);
    };
  }, []);
  return tip ? createPortal(<Tip text={tip.text} anchor={tip.anchor} />, document.body) : null;
}

/** A title that says just what the element visibly shows, as a name in the sidebar: there for when the name is cut off. */
function repeatsText(element: Element, text: string): boolean {
  const flat = (value: string | null) => (value ?? "").replace(/\s+/g, " ").trim();
  const shown = element instanceof HTMLElement ? element.innerText : element.textContent;
  return flat(shown) === flat(text);
}

/** Text overflows its box only where the box clips it (an ellipsis or a line clamp). */
function cutOff(element: Element): boolean {
  return [element, ...element.querySelectorAll("*")].some((node) => {
    if (node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1) return false;
    const style = getComputedStyle(node);
    return style.overflowX !== "visible" || style.overflowY !== "visible";
  });
}

/** Below its control, centred; to the right inside `data-tips-right`; or above when there is no room below or inside `data-tips-above`. */
function Tip({ text, anchor }: { text: string; anchor: Element }) {
  const panel = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ opacity: 0 });
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const element = panel.current;
      if (!element) return;
      const { width, height } = element.getBoundingClientRect();
      if (anchor.closest(RIGHT) && a.right + GAP + width <= innerWidth - EDGE) {
        const left = a.right + GAP;
        const nextTop = Math.min(Math.max(EDGE, a.top + a.height / 2 - height / 2), innerHeight - height - EDGE);
        setStyle((prev) => (prev.opacity === undefined && prev.top === nextTop && prev.left === left ? prev : { top: nextTop, left }));
        return;
      }
      const above = a.top - GAP - height;
      let top = anchor.closest(ABOVE) && above > EDGE ? above : a.bottom + GAP;
      if (top + height > innerHeight - EDGE && above > EDGE) top = above;
      const left = Math.min(Math.max(EDGE, a.left + a.width / 2 - width / 2), innerWidth - width - EDGE);
      const nextTop = Math.max(EDGE, top);
      setStyle((prev) => (prev.opacity === undefined && prev.top === nextTop && prev.left === left ? prev : { top: nextTop, left }));
    };
    const onScroll = (event: Event) => {
      if (scrollAffects(event.target, anchor)) place();
    };
    place();
    addEventListener("resize", place);
    addEventListener("scroll", onScroll, true);
    return () => {
      removeEventListener("resize", place);
      removeEventListener("scroll", onScroll, true);
    };
  }, [anchor, text]);
  return (
    <div ref={panel} role="tooltip" className="ui-tooltip ui-tooltip-text" style={style}>
      {text}
    </div>
  );
}
