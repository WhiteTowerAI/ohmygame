import { useRef, useState, type ReactNode } from "react";
import { Pencil, RefreshCw, type IconComponent } from "./icons.js";
import { t } from "./i18n.js";
import { localizedTemplateText } from "./template-text.js";

export interface CanvasNodeDetails {
  title?: string;
  label: string;
  description?: string;
  edit(): void;
  /** Present while the name is being edited in place. */
  rename?: CanvasNodeRename;
  /** Its output came from inputs that have changed since; the button runs it and what follows again. */
  stale?: { regenerate?: () => void };
}

export interface CanvasNodeRename {
  value: string;
  /** The name the node falls back to when this is left empty. */
  placeholder: string;
  maxLength: number;
  commit(name: string): void;
  cancel(): void;
}

/** Edits a node's name in place: Enter or leaving the field saves, Escape cancels. */
export function CanvasNodeRenameInput({ rename, label }: { rename: CanvasNodeRename; label: string }) {
  const [value, setValue] = useState(rename.value);
  // Escape removes the field, which can also blur it; the blur must not save.
  const cancelled = useRef(false);
  return <input
    className="canvas-node-rename nodrag nopan nokey"
    aria-label={t("canvasNode.renameNode", { label })}
    placeholder={rename.placeholder}
    autoFocus
    maxLength={rename.maxLength}
    value={value}
    onFocus={(event) => event.currentTarget.select()}
    onChange={(event) => setValue(event.target.value)}
    onBlur={() => { if (!cancelled.current) rename.commit(value); }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
      else if (event.key === "Escape") { event.preventDefault(); cancelled.current = true; rename.cancel(); }
    }}
  />;
}

export function CanvasNodeLabel({ icon: Icon, label, details, titleEditor, trailing, className = "" }: {
  icon: IconComponent;
  label: string;
  details?: CanvasNodeDetails;
  titleEditor?: ReactNode;
  trailing?: ReactNode;
  className?: string;
}) {
  const title = localizedTemplateText(details?.title);
  return <header className={`canvas-media-node-label canvas-node-label ${className}`} title={localizedTemplateText(details?.description)}>
    <Icon size={14} />
    {details?.rename ? <CanvasNodeRenameInput rename={details.rename} label={details.label} /> : title ? <span title={title}>{title}</span> : titleEditor ?? <span title={label}>{label}</span>}
    {trailing ? <div className="canvas-node-meta">{trailing}</div> : null}
    {details?.stale ? <button className="canvas-node-stale nodrag" type="button" disabled={!details.stale.regenerate} title={t("assetCanvas.staleHint")} onClick={details.stale.regenerate}><RefreshCw size="xs" /><span>{t("assetCanvas.stale")}</span></button> : null}
    {details && !details.rename ? <button className="canvas-node-details nodrag" type="button" title={t("common.rename")} aria-label={t("canvasNode.renameNode", { label: details.label })} onClick={details.edit}><Pencil size="xs" /></button> : null}
  </header>;
}
