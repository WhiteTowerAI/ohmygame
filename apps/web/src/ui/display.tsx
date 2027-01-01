import {
  useEffect,
  useId,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Copy,
  InfoCircle,
  Spinner as SpinnerIcon,
  TriangleAlert,
  X,
} from "../icons.js";
import { IconButton } from "./button.js";
import { t } from "../i18n.js";
import "./display.css";

/** The category hues in tokens.css; a category color always means the same kind of thing. */
export type Category =
  "document" | "text" | "image" | "video" | "audio" | "model" | "code" | "data";

export function Badge({
  tone = "neutral",
  category,
  children,
}: {
  tone?: "neutral" | "success" | "warning" | "danger" | "ink" | "outline";
  category?: Category;
  children: ReactNode;
}) {
  return (
    <span
      className={`ui-badge ui-badge-${tone}`}
      style={
        category
          ? ({
              "--ui-badge-color": `var(--category-${category})`,
            } as CSSProperties)
          : undefined
      }
    >
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ui-kbd">{children}</kbd>;
}

/** Initials over a color derived from the name, or an image (falling back to initials if it fails to load). */
export function Avatar({
  name,
  src,
  size = 28,
}: {
  name: string;
  src?: string;
  size?: number;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const showImage = Boolean(src && !broken);
  const hue =
    [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360;
  return (
    <span
      className="ui-avatar"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.4,
        background: showImage ? undefined : `oklch(0.62 0.09 ${hue})`,
      }}
    >
      {showImage ? (
        <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

export function AvatarStack({
  names,
  max = 3,
}: {
  names: readonly string[];
  max?: number;
}) {
  return (
    <span className="ui-avatar-stack">
      {names.slice(0, max).map((name) => (
        <Avatar key={name} name={name} size={22} />
      ))}
      {names.length > max ? (
        <span
          className="ui-avatar ui-avatar-more"
          style={{ width: 22, height: 22 }}
        >
          +{names.length - max}
        </span>
      ) : null}
    </span>
  );
}

export function Card({
  interactive = false,
  className = "",
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & { interactive?: boolean }) {
  return (
    <div
      className={`ui-card${interactive ? " is-interactive" : ""} ${className}`}
      {...props}
    >
      {children}
    </div>
  );
}

/** One row: a leading visual, a title with a description, and trailing content. */
export function Item({
  leading,
  title,
  description,
  trailing,
  onClick,
  selected = false,
}: {
  leading?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  selected?: boolean;
}) {
  const content = (
    <>
      {leading ? <span className="ui-item-leading">{leading}</span> : null}
      <span className="ui-item-text">
        <span className="ui-item-title">{title}</span>
        {description ? (
          <span className="ui-item-description">{description}</span>
        ) : null}
      </span>
      {trailing ? <span className="ui-item-trailing">{trailing}</span> : null}
    </>
  );
  return onClick ? (
    <button
      type="button"
      className={`ui-item is-interactive${selected ? " is-selected" : ""}`}
      aria-current={selected || undefined}
      onClick={onClick}
    >
      {content}
    </button>
  ) : (
    <div className="ui-item">{content}</div>
  );
}

export function Progress({
  value,
  label,
  tone = "ink",
}: {
  value: number;
  label?: string;
  tone?: "ink" | "image" | "success";
}) {
  return (
    <span
      className={`ui-progress ui-progress-${tone}`}
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(value * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <span
        style={{
          transform: `scaleX(${Math.min(1, Math.max(0, value))})`,
        }}
      />
    </span>
  );
}

export function Spinner({
  size = 16,
  label,
}: {
  size?: number;
  label?: string;
}) {
  return <SpinnerIcon className="ui-spinner" size={size} role="status" aria-label={label ?? t("ui.loading")} />;
}

export function Skeleton({
  width = "100%",
  height = 12,
  radius = 6,
}: {
  width?: number | string;
  height?: number | string;
  radius?: number;
}) {
  return (
    <span
      className="ui-skeleton"
      aria-hidden="true"
      style={{ width, height, borderRadius: radius }}
    />
  );
}

/**
 * What a panel or page shows when it has nothing, is loading, or failed: a
 * tile, a title, a line, and its actions in a row. `art` is a tile of its
 * own, a game icon where nothing has been made yet; `icon` is a plain icon
 * the empty state puts in a neutral tile, for status such as loading.
 */
export function Empty({
  icon,
  art,
  title,
  description,
  action,
  details,
  fill = false,
  tone,
}: {
  icon?: ReactNode;
  art?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** An error's full text, folded under the actions. */
  details?: string;
  /** Takes the room its container gives and sits in the middle of it. */
  fill?: boolean;
  tone?: "error";
}) {
  return (
    <div className={`ui-empty${fill ? " is-fill" : ""}${tone ? ` is-${tone}` : ""}`} role={tone === "error" ? "alert" : undefined}>
      {art ?? (icon || tone === "error" ? <span className="ui-empty-icon" aria-hidden="true">{icon ?? <TriangleAlert size="md" />}</span> : null)}
      <strong className="ui-empty-title">{title}</strong>
      {description ? <div className="ui-empty-description">{description}</div> : null}
      {action ? <div className="ui-empty-actions">{action}</div> : null}
      {details ? <ErrorDetails text={details} /> : null}
    </div>
  );
}

/**
 * A panel loading: the same state as an empty or failed one, a spinner in its
 * tile and what is loading. It fades in only if loading takes a moment, so a
 * quick load doesn't flash.
 */
export function Loading({ label }: { label?: string }) {
  return (
    <div className="ui-loading" role="status">
      <Empty fill icon={<Spinner />} title={label ?? t("common.loading")} />
    </div>
  );
}

/**
 * An error's full text, folded, last under a state's actions: opened, the text
 * hangs below, so nothing above it moves.
 */
export function ErrorDetails({ text }: { text: string }) {
  return (
    <Disclosure className="ui-empty-details" summary={t("common.errorDetails")}>
      <pre>{text}</pre>
    </Disclosure>
  );
}

export function Alert({
  tone = "info",
  title,
  children,
  action,
  onDismiss,
}: {
  tone?: "info" | "success" | "danger";
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
}) {
  const Icon =
    tone === "success"
      ? CircleCheck
      : tone === "danger"
        ? TriangleAlert
        : InfoCircle;
  return (
    <div
      className={`ui-alert ui-alert-${tone}`}
      role={tone === "danger" ? "alert" : "status"}
    >
      <Icon size={16} className="ui-alert-icon" />
      <div className="ui-alert-text">
        <strong>{title}</strong>
        {children ? <span>{children}</span> : null}
      </div>
      {action ? <span className="ui-alert-action">{action}</span> : null}
      {onDismiss ? (
        <IconButton size="sm" className="ui-alert-dismiss" label={t("common.close")} onClick={onDismiss}>
          <X size="sm" />
        </IconButton>
      ) : null}
    </div>
  );
}

export function Separator({ label }: { label?: ReactNode }) {
  return label ? (
    <div className="ui-separator ui-separator-label" role="separator">
      <span>{label}</span>
    </div>
  ) : (
    <hr className="ui-separator" />
  );
}

/** Tabs, underlined or as pills (for category filters); the panels are the caller's. */
export function Tabs<T extends string>({
  label,
  value,
  tabs,
  onChange,
  variant = "underline",
}: {
  label: string;
  value: T;
  tabs: readonly {
    value: T;
    label: ReactNode;
    icon?: ReactNode;
    count?: number;
    /** Something waits there, such as an update: a dot, with this for screen readers. */
    attention?: string;
    /** Visual tone of the attention dot (defaults to accent blue). */
    attentionTone?: "accent" | "warning" | "working";
  }[];
  onChange: (value: T) => void;
  variant?: "underline" | "pills";
}) {
  return (
    <div
      className={`ui-tabs ui-tabs-${variant}`}
      role="tablist"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
        const index = tabs.findIndex((tab) => tab.value === value);
        const next =
          tabs[
            (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) %
              tabs.length
          ];
        if (!next) return;
        onChange(next.value);
        const buttons =
          event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]");
        buttons[tabs.indexOf(next)]?.focus();
      }}
    >
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={tab.value === value}
          tabIndex={tab.value === value ? 0 : -1}
          className={`ui-tab${tab.value === value ? " is-selected" : ""}`}
          onClick={() => onChange(tab.value)}
        >
          {tab.icon ? (
            <span className="ui-tab-icon" aria-hidden="true">
              {tab.icon}
            </span>
          ) : null}
          {tab.label}
          {tab.count !== undefined ? (
            <span className="ui-tab-count">{tab.count}</span>
          ) : null}
          {tab.attention ? (
            <span className={`ui-tab-dot${tab.attentionTone && tab.attentionTone !== "accent" ? ` is-${tab.attentionTone}` : ""}`}>
              <span className="visually-hidden">{tab.attention}</span>
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

export function Breadcrumb({
  items,
}: {
  items: readonly { label: ReactNode; onClick?: () => void }[];
}) {
  return (
    <nav className="ui-breadcrumb" aria-label={t("ui.breadcrumb")}>
      {items.map((item, index) => (
        <span key={index} className="ui-breadcrumb-item">
          {index ? (
            <ChevronRight size="xs" className="ui-breadcrumb-separator" />
          ) : null}
          {item.onClick && index < items.length - 1 ? (
            <button type="button" onClick={item.onClick}>
              {item.label}
            </button>
          ) : (
            <span
              aria-current={index === items.length - 1 ? "page" : undefined}
            >
              {item.label}
            </span>
          )}
        </span>
      ))}
    </nav>
  );
}

/** A section that folds open; several can be open at once. */
export function Collapsible({
  title,
  meta,
  defaultOpen = false,
  children,
}: {
  title: ReactNode;
  meta?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={`ui-collapsible${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="ui-collapsible-trigger"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <ChevronDown size="sm" className="ui-collapsible-caret" />
        <span className="ui-collapsible-title">{title}</span>
        {meta ? <span className="ui-collapsible-meta">{meta}</span> : null}
      </button>
      {open ? (
        <div id={id} className="ui-collapsible-body">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Something shown on request, on a native details element so it opens from the
 * keyboard and for find in page: a small text toggle (`inline`), such as an
 * error's details or advanced options, or a titled part of a form (`section`).
 * `lazy` renders the content only while it is open.
 */
export function Disclosure({
  summary,
  icon,
  variant = "inline",
  open,
  defaultOpen,
  onOpenChange,
  lazy = false,
  className,
  children,
}: {
  summary: ReactNode;
  /** Shown before a section's title. */
  icon?: ReactNode;
  variant?: "inline" | "section";
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  lazy?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [shown, setShown] = useState(open ?? defaultOpen ?? false);
  return (
    <details
      className={["ui-disclosure", `is-${variant}`, className].filter(Boolean).join(" ")}
      open={open ?? defaultOpen}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setShown(next);
        if (next !== open) onOpenChange?.(next);
      }}
    >
      <summary className="ui-disclosure-summary">
        {variant === "inline" ? <ChevronRight size="xs" className="ui-disclosure-chevron" aria-hidden="true" /> : icon}
        <span className="ui-disclosure-label">{summary}</span>
        {variant === "section" ? <ChevronDown size="sm" className="ui-disclosure-chevron" aria-hidden="true" /> : null}
      </summary>
      {lazy && !shown ? null : children}
    </details>
  );
}

export interface Column<Row> {
  key: string;
  header: ReactNode;
  cell: (row: Row) => ReactNode;
  width?: string;
  align?: "left" | "right";
}

export function Table<Row>({
  columns,
  rows,
  rowKey,
  onRowClick,
  label,
}: {
  columns: readonly Column<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  onRowClick?: (row: Row) => void;
  label: string;
}) {
  return (
    <div className="ui-table-wrap">
      <table className="ui-table" aria-label={label}>
        <colgroup>
          {columns.map((column) => (
            <col key={column.key} style={{ width: column.width }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} style={{ textAlign: column.align }}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={rowKey(row)}
              className={onRowClick ? "is-interactive" : undefined}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
            >
              {columns.map((column) => (
                <td key={column.key} style={{ textAlign: column.align }}>
                  {column.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A labelled value with an optional change, for summary rows. */
export function Stat({
  label,
  value,
  note,
}: {
  label: ReactNode;
  value: ReactNode;
  note?: ReactNode;
}) {
  return (
    <div className="ui-stat">
      <span className="ui-stat-label">{label}</span>
      <span className="ui-stat-value">{value}</span>
      {note ? <span className="ui-stat-note">{note}</span> : null}
    </div>
  );
}

/** Code to read and copy. Without a title (when a heading above already names it) only the copy button shows, in the corner. */
export function CodeBlock({ code, title }: { code: string; title?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = <IconButton size="sm" className={title ? undefined : "ui-code-block-copy"} label={copied ? t("common.copied") : t("common.copy")} onClick={() => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => undefined);
  }}>{copied ? <Check size="sm" /> : <Copy size="sm" />}</IconButton>;
  return (
    <div className={`ui-code-block${title ? "" : " ui-code-block-bare"}`}>
      {title ? <div className="ui-code-block-head"><span>{title}</span>{copy}</div> : copy}
      <pre><code>{code}</code></pre>
    </div>
  );
}
