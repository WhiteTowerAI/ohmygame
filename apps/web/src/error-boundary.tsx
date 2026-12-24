// React error boundary isolating route and Dock panel render failures with a localized recovery card and crash reporting.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { isChunkLoadError, recoverChunkLoad } from "./chunk-recovery.ts";
import { copyText } from "./clipboard.ts";
import { t } from "./i18n.ts";
import { Check, Copy, RefreshCw } from "./icons.ts";
import { captureWebException } from "./telemetry.ts";
import { Button, Empty, Loading } from "./ui/index.ts";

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
  reloading: boolean;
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
  override state: ErrorBoundaryState = { copied: false, reloading: false };
  private copyTimer: ReturnType<typeof setTimeout> | undefined;
  private mounted = false;

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error, componentStack: undefined, copied: false, reloading: false };
  }

  override componentDidMount(): void {
    this.mounted = true;
  }

  private report(error: Error, componentStack?: string): void {
    captureWebException(error, componentStack ? { componentStack } : undefined);
    console.error(this.props.label ? `[ErrorBoundary:${this.props.label}]` : "[ErrorBoundary]", error, componentStack);
  }

  private startRecovery(error: Error, componentStack: string | undefined, force: boolean): boolean {
    const recovering = recoverChunkLoad({
      force,
      onFailed: () => {
        if (!this.mounted || !this.state.reloading) return;
        this.setState({ reloading: false });
        if (!force) this.report(error, componentStack);
      },
    });
    if (!recovering) return false;
    this.setState({ reloading: true, ...(componentStack ? { componentStack } : {}) });
    return true;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const componentStack = info.componentStack ?? undefined;
    if (isChunkLoadError(error) && this.startRecovery(error, componentStack, false)) return;
    if (componentStack) this.setState({ componentStack });
    this.report(error, componentStack);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) this.clear();
  }

  override componentWillUnmount(): void {
    this.mounted = false;
    clearTimeout(this.copyTimer);
  }

  private clear = (): void => {
    clearTimeout(this.copyTimer);
    this.setState({ error: undefined, componentStack: undefined, copied: false, reloading: false });
  };

  private retry = (): void => {
    if (this.state.error && isChunkLoadError(this.state.error)) {
      this.startRecovery(this.state.error, this.state.componentStack, true);
      return;
    }
    this.clear();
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
    const { error, componentStack, copied, reloading } = this.state;
    if (!error) return this.props.children;
    const { label, className } = this.props;
    if (reloading) {
      const loading = (
        <div className="route-fallback">
          <Loading />
        </div>
      );
      return className ? <div className={className}>{loading}</div> : loading;
    }
    const details = formatErrorDetails(error, componentStack, label);
    const card = (
      <Empty
        fill
        tone="error"
        title={label ? t("errorBoundary.panelTitle", { name: label }) : t("errorBoundary.pageTitle")}
        description={error.message || t("errorBoundary.description")}
        action={
          <>
            <Button variant="primary" size="sm" icon={<RefreshCw size="sm" />} onClick={this.retry}>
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
