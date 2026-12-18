// Top-level React error boundary: reports uncaught render errors when crash reporting is enabled and offers reload.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "./i18n.ts";
import { captureWebException } from "./telemetry.ts";
import { Button, Empty } from "./ui/index.ts";

interface State {
  failed: boolean;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    captureWebException(error, info.componentStack ? { componentStack: info.componentStack } : undefined);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="page-frame">
        <Empty
          title={t("errorBoundary.title")}
          description={t("errorBoundary.description")}
          action={
            <Button variant="primary" onClick={() => location.reload()}>
              {t("errorBoundary.reload")}
            </Button>
          }
        />
      </main>
    );
  }
}
