import type { KeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "./i18n.js";
import { ChevronLeft, ChevronRight, X } from "./icons.js";
import { IconButton, useModal } from "./ui/index.js";
import "./discover-dialog.css";

/** Where the arrow keys belong to what has focus, not to stepping between cards. */
const OWN_ARROWS = "input, textarea, select, [contenteditable], [role='menu'], [role='listbox'], [role='tablist'], [role='slider'], [role='radiogroup']";

/**
 * What a Discover card opens, over the cards, so they stay where they were: a
 * plugin's page, a Skill's or a collection's. ← and → step to the card before
 * or after it; Esc or a click outside closes it. See docs/design.md.
 */
export function DiscoverDialog({ label, position, total, onStep, onClose, children }: {
  label: string;
  /** Where the open card is among those shown, from 0, and how many there are. */
  position: number;
  total: number;
  onStep: (by: -1 | 1) => void;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const panel = useModal(true, onClose);
  const step = (by: -1 | 1) => {
    const next = position + by;
    if (position >= 0 && next >= 0 && next < total) onStep(by);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.target instanceof Element && event.target.closest(OWN_ARROWS)) return;
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  };
  return createPortal(<div className="ui-backdrop discover-dialog-backdrop" onPointerDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <div ref={panel} className="discover-dialog" role="dialog" aria-modal="true" aria-label={label} onKeyDown={onKeyDown}>
      <div className="discover-dialog-controls">
        <IconButton size="sm" label={t("discoverDialog.previous")} disabled={position <= 0} onClick={() => step(-1)}><ChevronLeft size="sm" /></IconButton>
        <IconButton size="sm" label={t("discoverDialog.next")} disabled={position < 0 || position >= total - 1} onClick={() => step(1)}><ChevronRight size="sm" /></IconButton>
        <IconButton size="sm" label={t("common.close")} onClick={onClose}><X size="sm" /></IconButton>
      </div>
      {/* Focused first, so the arrows step at once and no button shows a ring. */}
      <div className="discover-dialog-body scroll-on-hover" tabIndex={-1} data-modal-initial-focus>{children}</div>
    </div>
  </div>, document.body);
}
