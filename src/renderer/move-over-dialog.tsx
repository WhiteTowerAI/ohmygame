import { useCallback, useEffect, useRef, useState } from "react";
import type { MoveOverBackupResult, MoveOverState, MoveOverUiPrefs } from "../shared/move-over.js";
import { exportMoveOverBackup, moveOverData } from "./api.js";
import { readAppearance, readChatFont, readPalette } from "./appearance.js";
import { readGeneralPreferences } from "./general-preferences.js";
import { readLanguagePreference, t } from "./i18n.js";
import { Spinner } from "./icons.js";
import { Alert, Button, Dialog } from "./ui/index.js";

/** Where the new OhMyGame is offered when this app can't install it (Linux, or the installer failed). */
const WEBSITE = "https://ohmygame.ai";

function collectUiPrefs(): MoveOverUiPrefs {
  const general = readGeneralPreferences();
  let appearance: string | undefined;
  try {
    appearance = readAppearance();
  } catch {
    // Storage unavailable.
  }
  return {
    language: readLanguagePreference(),
    ...(appearance ? { appearance } : {}),
    palette: readPalette(),
    chatFont: readChatFont(),
    openTo: general.openTo,
    sendKey: general.sendKey,
    runNotifications: general.runNotifications,
    runSound: general.runSound,
    keepAwake: general.keepAwake,
    autoUpdate: general.autoUpdate,
  };
}

/**
 * beta.5.15: automatically installs the new OhMyGame, migrates projects, chats, keys, settings and official plugins
 * (move-over.ts in the daemon), and opens it. "Later" cancels handoff for this session so this app stays usable.
 */
export function MoveOverDialog() {
  const moveOver = window.ohMyGameDesktop?.moveOver;
  const [state, setState] = useState<MoveOverState>();
  const [open, setOpen] = useState(true);
  // Bringing the data over, then what didn't come; opening waits until it has been read.
  const [moving, setMoving] = useState<"moving" | { failed: string[]; archivePath?: string; pendingSetup?: string[] }>();
  const [backup, setBackup] = useState<"exporting" | MoveOverBackupResult | { error: string }>();
  const cancelledRef = useRef(false);
  const autoStartedRef = useRef(false);
  const runningRef = useRef(false);

  const runPipeline = useCallback(
    async (mode: "install" | "migrate", omgPath?: string) => {
      if (!moveOver || runningRef.current) return;
      runningRef.current = true;
      cancelledRef.current = false;
      try {
        let targetOmgPath = omgPath;
        if (mode === "install") {
          setMoving(undefined);
          await moveOver.install();
          if (cancelledRef.current) return;
          const latest = await moveOver.state().catch(() => undefined);
          if (latest) setState(latest);
          if (cancelledRef.current || latest?.status !== "installed") return;
          targetOmgPath = latest.omgPath;
        }
        setMoving("moving");
        let pendingSetup: string[] | undefined;
        try {
          const report = await moveOverData({ omgPath: targetOmgPath, uiPrefs: collectUiPrefs() });
          pendingSetup = report.pendingSetup;
          if (cancelledRef.current) {
            setMoving(undefined);
            return;
          }
          if (report.failed.length > 0 || report.archivePath) {
            setMoving({
              failed: report.failed,
              archivePath: report.archivePath,
              pendingSetup: report.pendingSetup,
            });
          } else {
            setMoving(undefined);
            await moveOver.open(report.pendingSetup);
          }
        } catch (cause) {
          if (cancelledRef.current) {
            setMoving(undefined);
            return;
          }
          setMoving({
            failed: [cause instanceof Error ? cause.message : String(cause)],
            pendingSetup,
          });
        }
      } finally {
        runningRef.current = false;
      }
    },
    [moveOver],
  );

  useEffect(() => {
    if (!moveOver) return;
    let active = true;
    const unsubscribe = moveOver.onState((next) => {
      if (active) setState(next);
    });
    void moveOver.state().then((initial) => {
      if (!active) return;
      setState(initial);
      if (autoStartedRef.current || cancelledRef.current) return;
      if (initial.status === "ready") {
        autoStartedRef.current = true;
        void runPipeline("install");
      } else if (initial.status === "installed") {
        autoStartedRef.current = true;
        void runPipeline("migrate", initial.omgPath);
      }
    }, () => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, [moveOver, runPipeline]);

  if (!moveOver || !state) return null;

  const defer = () => {
    cancelledRef.current = true;
    setOpen(false);
  };
  const website = () => void window.ohMyGameDesktop?.openExternal(WEBSITE).catch(() => {});
  const handleOpen = async (pendingSetup?: string[]) => {
    try {
      await moveOver.open(pendingSetup);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setMoving((prev) =>
        prev && prev !== "moving"
          ? { ...prev, failed: prev.failed.includes(message) ? prev.failed : [...prev.failed, message] }
          : { failed: [message], pendingSetup },
      );
    }
  };
  const handleExportBackup = async () => {
    if (backup === "exporting") return;
    setBackup("exporting");
    try {
      setBackup(await exportMoveOverBackup());
    } catch (cause) {
      setBackup({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const busy = moving === "moving" || state.status === "installing";
  const migrationResult = moving && moving !== "moving" ? moving : undefined;
  const progressLabel =
    moving === "moving"
      ? t("moveOver.moving")
      : state.status === "installing" && state.phase === "downloading"
        ? t("moveOver.downloading")
        : state.status === "installing" && state.phase === "verifying"
          ? t("moveOver.verifying")
          : t("moveOver.installing");

  const primary = busy ? (
    <Button variant="primary" disabled icon={<Spinner size="sm" />}>
      {progressLabel}
    </Button>
  ) : migrationResult ? (
    <Button variant="primary" onClick={() => void handleOpen(migrationResult.pendingSetup)}>
      {t("moveOver.open")}
    </Button>
  ) : state.status === "installed" ? (
    <Button variant="primary" onClick={() => void runPipeline("migrate", state.omgPath)}>
      {t("moveOver.open")}
    </Button>
  ) : state.status === "failed" ? (
    <Button variant="primary" onClick={() => void runPipeline("install")}>
      {t("moveOver.retry")}
    </Button>
  ) : state.status === "ready" ? (
    <Button variant="primary" onClick={() => void runPipeline("install")}>
      {t("moveOver.install")}
    </Button>
  ) : (
    <Button variant="primary" onClick={website}>
      {t("moveOver.website")}
    </Button>
  );

  const backupResult = backup && backup !== "exporting" ? backup : undefined;
  const hasBody = state.status === "failed" || Boolean(migrationResult) || Boolean(backupResult) || !busy;

  return (
    <Dialog
      open={open}
      onClose={defer}
      size="sm"
      title={t("moveOver.title")}
      description={state.status === "unsupported" ? t("moveOver.linux") : t("moveOver.description")}
      footer={
        <>
          <Button variant="ghost" onClick={defer}>
            {t("moveOver.later")}
          </Button>
          {state.status === "failed" ? (
            <Button variant="secondary" onClick={website}>
              {t("moveOver.website")}
            </Button>
          ) : null}
          {migrationResult && migrationResult.failed.length > 0 ? (
            <Button
              variant="secondary"
              onClick={() => void runPipeline("migrate", state.status === "installed" ? state.omgPath : undefined)}
            >
              {t("moveOver.retry")}
            </Button>
          ) : null}
          {primary}
        </>
      }
    >
      {hasBody ? (
        <>
          {state.status === "failed" ? <Alert tone="danger" title={t("moveOver.failed", { message: state.message })} /> : null}
          {migrationResult && migrationResult.failed.length > 0 ? (
            <Alert tone="danger" title={t("moveOver.leftBehind")}>
              <ul className="move-over-left">
                {migrationResult.failed.map((line, index) => (
                  <li key={`${index}-${line}`}>{line}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
          {migrationResult?.archivePath ? (
            <Alert tone="info" title={t("moveOver.archiveSaved")}>
              {migrationResult.archivePath}
            </Alert>
          ) : null}
          {backupResult ? (
            "error" in backupResult ? (
              <Alert tone="danger" title={t("moveOver.backupFailed", { message: backupResult.error })} />
            ) : (
              <Alert tone="success" title={t("moveOver.backupSaved")}>
                {backupResult.path}
              </Alert>
            )
          ) : null}
          {!busy ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={backup === "exporting"}
              icon={backup === "exporting" ? <Spinner size="sm" /> : undefined}
              style={{ alignSelf: "flex-start" }}
              onClick={() => void handleExportBackup()}
            >
              {t(backup === "exporting" ? "moveOver.exportingBackup" : "moveOver.exportBackup")}
            </Button>
          ) : null}
        </>
      ) : undefined}
    </Dialog>
  );
}
