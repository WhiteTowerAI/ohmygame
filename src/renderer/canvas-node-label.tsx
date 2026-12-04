import { useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Pencil, RefreshCw, type IconComponent } from "./icons.js";
import { t } from "./i18n.js";

export interface CanvasNodeDetails {
  title?: string;
  description?: string;
  edit(): void;
  /** Present while the name is being edited in place. */
  rename?: (name?: string) => void;
  /** Its output came from inputs that have changed since; the button runs it and what follows again. */
  stale?: { regenerate?: () => void };
  /** Where its run is, when that isn't shown on the node itself: waiting to start, or failed and why. */
  status?: { label: string; detail?: string; tone?: "danger" };
  /** Its versions, when it has more than one: which one it shows, and how to show another. */
  versions?: { index: number; count: number; show(index: number): void };
  /** The agent made the version it shows. */
  byAgent?: boolean;
}

/** A missing result leaves the stored title, including an automatic or localized one, untouched. */
export function CanvasNodeRenameInput({ name, placeholder, maxLength = 200, onFinish }: {
  name: string;
  placeholder: string;
  maxLength?: number;
  onFinish(name?: string): void;
}) {
  // Compare against what the person opened. An agent or a new document title can update the header while typing.
  const [initialName] = useState(name);
  return <input
    className="canvas-node-rename nodrag nopan nokey"
    aria-label={t("canvasNode.renameNode", { label: initialName })}
    placeholder={placeholder}
    autoFocus
    maxLength={maxLength}
    defaultValue={initialName}
    onFocus={(event) => event.currentTarget.select()}
    onBlur={(event) => {
      const value = event.currentTarget.value.trim();
      // A file name used as the initial label can already exceed the input limit.
      onFinish(value === initialName.trim() ? undefined : [...value].slice(0, maxLength).join(""));
    }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      const input = event.currentTarget;
      if (event.key === "Escape") input.value = initialName;
      const node = input.closest<HTMLElement>(".react-flow__node");
      input.blur();
      node?.focus({ preventScroll: true });
    }}
  />;
}

export function CanvasNodeLabel({ icon: Icon, label, details, titleEditor, trailing, maxLength, className = "" }: {
  icon: IconComponent;
  label: string;
  details?: CanvasNodeDetails;
  titleEditor?: ReactNode;
  trailing?: ReactNode;
  /** The longest name the node's type stores, when it is shorter than the usual limit. */
  maxLength?: number;
  className?: string;
}) {
  const title = details?.title;
  return <header className={`canvas-media-node-label canvas-node-label ${className}`} title={details?.description}>
    <Icon size={14} />
    {details?.rename ? <CanvasNodeRenameInput name={title || label} placeholder={label} {...(maxLength ? { maxLength } : {})} onFinish={details.rename} /> : title ? <span title={title}>{title}</span> : titleEditor ?? <span title={label}>{label}</span>}
    {trailing ? <div className="canvas-node-meta">{trailing}</div> : null}
    {details?.byAgent ? <small className="canvas-node-status is-accent" title={t("canvasNode.byAgentHint")}>{t("canvasNode.byAgent")}</small> : null}
    {details?.versions ? <CanvasNodeVersions {...details.versions} /> : null}
    {details?.status ? <small className={`canvas-node-status${details.status.tone ? ` is-${details.status.tone}` : ""}`} role="status" title={details.status.detail}>{details.status.label}</small> : null}
    {details?.stale ? <button className="canvas-node-stale nodrag" type="button" disabled={!details.stale.regenerate} title={t("assetCanvas.staleHint")} onClick={details.stale.regenerate}><RefreshCw size="xs" /><span>{t("assetCanvas.stale")}</span></button> : null}
    {details && !details.rename ? <button className="canvas-node-details nodrag" type="button" title={t("common.rename")} aria-label={t("canvasNode.renameNode", { label: title || label })} onClick={details.edit}><Pencil size="xs" /></button> : null}
  </header>;
}

/** Steps through a node's versions; showing one changes only which file the node points at. */
function CanvasNodeVersions({ index, count, show }: NonNullable<CanvasNodeDetails["versions"]>) {
  return <div className="canvas-node-versions nodrag" role="group" aria-label={t("canvasNode.versions")}>
    <button type="button" aria-label={t("canvasNode.previousVersion")} title={t("canvasNode.previousVersion")} disabled={index === 0} onClick={() => show(index - 1)}><ChevronLeft size="xs" /></button>
    <small title={t("canvasNode.versionOf", { index: index + 1, count })}>{index + 1}/{count}</small>
    <button type="button" aria-label={t("canvasNode.nextVersion")} title={t("canvasNode.nextVersion")} disabled={index === count - 1} onClick={() => show(index + 1)}><ChevronRight size="xs" /></button>
  </div>;
}
