// Browser/WebView wiring for web UI telemetry, driven by the engine's `telemetry.enabled` setting (`status.data.telemetry`).
import type { TelemetryStatus } from "@omg/protocol";
import { version as BUNDLED_VERSION } from "virtual:changelog";
import { inShell } from "./appearance.ts";
import { engine, onNewEvents, onResync } from "./engine.ts";
import { createWebTelemetry } from "./telemetry-core.ts";

const webTelemetry = createWebTelemetry({
  surface: () => (inShell() ? "desktop" : "web"),
  activePath: () => location.pathname,
  defaultVersion: BUNDLED_VERSION || undefined,
});

export const setTelemetryAccount = (id: string | null): void => webTelemetry.setAccount(id);
export const capturePageview = (pathname?: string): void => webTelemetry.capturePageview(pathname);
export const captureEvent = (event: string, properties?: Record<string, string | number | boolean | undefined>): void =>
  webTelemetry.captureEvent(event, properties);
export const captureWebException = (cause: unknown, extra?: { componentStack?: string }): void =>
  webTelemetry.captureException(cause, extra);

/** Keeps web telemetry in sync with engine `status`, `config.changed`, and reconnect resyncs. */
export function watchTelemetry(): () => void {
  let active = true;
  const refresh = () => {
    void engine.run("status", {}).then(
      (result) => {
        if (!active) return;
        const data = result.data as { engineVersion?: string; telemetry?: TelemetryStatus } | undefined;
        if (data?.telemetry) webTelemetry.sync(data.telemetry, data.engineVersion);
      },
      () => {},
    );
  };
  refresh();
  const stopEvents = onNewEvents((event) => {
    if (event.type !== "config.changed") return;
    const key = (event.data as { key?: string } | undefined)?.key;
    if (!key || key.startsWith("telemetry.")) refresh();
  });
  const stopResync = onResync(refresh);
  return () => {
    active = false;
    stopEvents();
    stopResync();
  };
}
