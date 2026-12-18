// React error boundary isolating route and Dock panel render failures with a localized recovery card and crash reporting.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { copyText } from "./clipboard.ts";
import { t } from "./i18n.ts";
import { Check, Copy, RefreshCw } from "./icons.ts";
import { captureWebException } from "./telemetry.ts";
import { Button, Empty } from "./ui/index.ts";

export interface ErrorBoundaryProps {
  /** Resets the caught error automatically when the route, project, or panel changes. */
  resetKey?: string | number;
  /** Optional subject shown in the fallback title (e.g. a panel's name such as "Canvas"). */
  label?: string;
  /** Optional wrapper class (e.g. full-viewport route surface). */
  className?: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error?: Error;
  componentStack?: string;
  copied: boolean;
}

/** Formats non-sensitive error details for disclosure and clipboard copy (omits query/hash which may carry auth codes). */
export function formatErrorDetails(error: Error, componentStack?: string, label?: string, pathname?: string): string {
  const parts: string[] = [];
  if (label) parts.push(`View: ${label}`);
  const route = pathname ?? (typeof location !== "undefined" ? location.pathname : undefined);
  if (route) parts.push(`Path: ${route}`);
  parts.push(error.stack || `${error.name}: ${error.message}`);
  if (componentStack?.trim()) parts.push(`Component stack:\n${componentStack.trim()}`);
  return parts.join("\n\n");
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { copied: false };
  private copyTimer: ReturnType<typeof setTimeout> | undefined;
  private mounted = false;

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error, componentStack: undefined, copied: false };
  }

  override componentDidMount(): void {
    this.mounted = true;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const componentStack = info.componentStack ?? undefined;
    if (componentStack) this.setState({ componentStack });
    captureWebException(error, componentStack ? { componentStack } : undefined);
    console.error(this.props.label ? `[ErrorBoundary:${this.props.label}]` : "[ErrorBoundary]", error, info.componentStack);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) this.reset();
  }

  override componentWillUnmount(): void {
    this.mounted = false;
    clearTimeout(this.copyTimer);
  }

  private reset = (): void => {
    clearTimeout(this.copyTimer);
    this.setState({ error: undefined, componentStack: undefined, copied: false });
  };

  private copyDetails = async (details: string): Promise<void> => {
    if (!(await copyText(details))) return;
    if (!this.mounted || !this.state.error) return;
    clearTimeout(this.copyTimer);
    this.setState({ copied: true });
    this.copyTimer = setTimeout(() => {
      if (this.mounted) this.setState({ copied: false });
    }, 1500);
  };

  override render(): ReactNode {
    const { error, componentStack, copied } = this.state;
    if (!error) return this.props.children;
    const { label, className } = this.props;
    const details = formatErrorDetails(error, componentStack, label);
    const card = (
      <Empty
        fill
        tone="error"
        title={label ? t("errorBoundary.panelTitle", { name: label }) : t("errorBoundary.pageTitle")}
        description={error.message || t("errorBoundary.description")}
        action={
          <>
            <Button variant="primary" size="sm" icon={<RefreshCw size="sm" />} onClick={this.reset}>
              {t("common.retry")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={copied ? <Check size="sm" /> : <Copy size="sm" />}
              onClick={() => void this.copyDetails(details)}
            >
              {t(copied ? "common.copied" : "errorBoundary.copyDetails")}
            </Button>
          </>
        }
        details={details}
      />
    );
    return className ? <div className={className}>{card}</div> : card;
  }
}
