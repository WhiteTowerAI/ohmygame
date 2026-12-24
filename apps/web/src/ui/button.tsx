import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import "./button.css";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  /** `danger`: a destructive action, as danger text on the quiet fill. */
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  icon?: ReactNode;
}

/** Wraps bare text children in `<span>` so external DOM translators mutating text nodes cannot break React reconciliation. */
function wrapButtonText(children: ReactNode): ReactNode {
  if (typeof children === "string" || typeof children === "number") return <span>{children}</span>;
  if (Array.isArray(children)) {
    return children.map((child, index) => (typeof child === "string" || typeof child === "number" ? <span key={index}>{child}</span> : child));
  }
  return children;
}

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  className = "",
  children,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`ui-button ui-button-${variant} ui-button-${size} ${className}`}
      {...props}
    >
      {icon ? <span className="ui-button-icon">{icon}</span> : null}
      {wrapButtonText(children)}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  active?: boolean;
  size?: "sm" | "md";
  /** Whether hovering shows `label` as a tooltip; set false for decorative row-end chevrons where the row itself is the link. */
  tooltip?: boolean;
  children: ReactNode;
}

export function IconButton({
  label,
  active = false,
  size = "md",
  tooltip = true,
  className = "",
  children,
  type = "button",
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={tooltip ? label : undefined}
      aria-pressed={active || undefined}
      className={`ui-icon-button ui-icon-button-${size}${active ? " is-active" : ""} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}
