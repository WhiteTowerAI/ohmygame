// Text picked in a document or a chat offers itself to the chat's box, as a button by the selection.
import { type MouseEvent, type RefObject, useEffect, useRef, useState } from "react";
import { MessageCircle } from "../icons.ts";
import { isComposing } from "../keys.ts";

/** Room the button takes beside the selection. */
const PICK_ROOM = 40;

/**
 * Text picked in `frame` (a positioned element): `onMouseUp` goes on the frame, and `button` is put inside it, where it
 * shows above the selection (or below it at the frame's top) until used or the selection goes.
 */
export function useTextPick(frame: RefObject<HTMLElement | null>, label: string, onQuote: (text: string) => void) {
  const [pick, setPick] = useState<{ text: string; x: number; y: number; below: boolean }>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!pick) return;
    const clear = () => setPick(undefined);
    const onPointerDown = (event: PointerEvent) => {
      if (!buttonRef.current?.contains(event.target as Node)) clear();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isComposing(event)) {
        event.preventDefault();
        clear();
      }
    };
    const onSelection = () => {
      if (!getSelection()?.toString().trim()) clear();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("selectionchange", onSelection);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("selectionchange", onSelection);
    };
  }, [Boolean(pick)]);
  const onMouseUp = (event: MouseEvent) => {
    const selection = getSelection();
    const picked = selection?.toString().trim();
    const element = frame.current;
    if (!picked || !selection?.rangeCount || !element || !element.contains(selection.anchorNode)) return setPick(undefined);
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const visibleTop = Math.max(box.top, element.parentElement?.getBoundingClientRect().top ?? box.top);
    const below = rect.top - visibleTop < PICK_ROOM;
    const y = Math.min(Math.max(below ? rect.bottom - box.top : rect.top - box.top, below ? 0 : PICK_ROOM), box.height - (below ? PICK_ROOM : 0));
    const x = Math.min(Math.max(rect.left - box.left + rect.width / 2, PICK_ROOM * 2), box.width - PICK_ROOM * 2);
    setPick({ text: picked, x, y: y + element.scrollTop, below });
    event.stopPropagation();
  };
  const button = pick ? (
    <button
      ref={buttonRef}
      type="button"
      className={`text-pick${pick.below ? " is-below" : ""}`}
      style={{ left: pick.x, top: pick.y }}
      onMouseUp={(event) => event.stopPropagation()}
      onClick={() => {
        onQuote(pick.text);
        setPick(undefined);
        getSelection()?.removeAllRanges();
      }}
    >
      <MessageCircle size="sm" />
      {label}
    </button>
  ) : null;
  return { onMouseUp, button, open: Boolean(pick), clear: () => setPick(undefined) };
}
