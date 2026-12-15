import { useCallback, useEffect, useRef, useState } from "react";
import type { MoveOverBackupResult, MoveOverGuideResult, MoveOverReport, MoveOverState, MoveOverUiPrefs } from "../shared/move-over.js";
import { exportMoveOverBackup, exportMoveOverGuide, moveOverData } from "./api.js";
import { readAppearance, readChatFont, readPalette } from "./appearance.js";
import { BrandLogo } from "./brand-logo.js";
import { readGeneralPreferences } from "./general-preferences.js";
import {
  applyLanguagePreference,
  language,
  readLanguagePreference,
  t,
  type UiLanguage,
} from "./i18n.js";
import { Spinner } from "./icons.js";
import { Alert, Button, SegmentedControl } from "./ui/index.js";
import { WindowDragRegion } from "./window-drag-region.js";
import "./move-over-dialog.css";

/** Where the new OhMyGame is offered when this app can't install it (Linux, or the installer failed). */
const WEBSITE = "https://ohmygame.ai";
const TIP_KEYS = ["engine", "plugins", "skills", "agents", "lan"] as const;
const TIP_INTERVAL_MS = 4_500;

type MovingState = "moving" | "opening" | { report?: MoveOverReport; failed: string[] };

function collectUiPrefs(): MoveOverUiPrefs {
  const general = readGeneralPreferences();
  return {
    language: readLanguagePreference(),
    appearance: readAppearance(),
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

function shortPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? fullPath : parts.slice(-2).join("/");
}

function readySummary(report: MoveOverReport | undefined): string {
  if (!report) return t("moveOver.readyFallback");
  const parts: string[] = [];
  if (report.projects.length > 0) parts.push(t("moveOver.summaryProjects", { count: report.projects.length }));
  if (report.chats > 0) parts.push(t("moveOver.summaryChats", { count: report.chats }));
  const extras = report.keys.length + report.providers.length + report.plugins.length + report.skills.length + report.mcpServers.length;
  if (extras > 0) parts.push(t("moveOver.summarySettings"));
  return parts.length > 0 ? t("moveOver.readySummary", { items: parts.join(t("moveOver.summaryJoin")) }) : t("moveOver.readyFallback");
}

/**
 * beta.5.15: serene full-window one-time upgrade takeover screen. Automatically downloads/verifies Beta 6,
 * losslessly migrates projects, docs, chats, keys, plugins and settings, and launches Beta 6.
 */
export function MoveOverDialog() {
  const moveOver = window.ohMyGameDesktop?.moveOver;
  const [state, setState] = useState<MoveOverState>();
  const [uiLang, setUiLang] = useState<UiLanguage>(() => language);
  const [moving, setMoving] = useState<MovingState>();
  const [backup, setBackup] = useState<"exporting" | MoveOverBackupResult | { error: string }>();
  const [guide, setGuide] = useState<"exporting" | MoveOverGuideResult | { error: string }>();
  const [tipIndex, setTipIndex] = useState(0);

  const autoStartedRef = useRef(false);
  const runningRef = useRef(false);

  const runUpgrade = useCallback(
    async (initialState: MoveOverState) => {
      if (!moveOver || runningRef.current) return;
      runningRef.current = true;
      try {
        let current = initialState;
        if (current.status === "ready" || current.status === "failed") {
          await moveOver.install();
          current = await moveOver.state();
          setState(current);
        }
        if (current.status !== "installed") return;

        setMoving("moving");
        let report: MoveOverReport;
        try {
          report = await moveOverData({ omgPath: current.omgPath, uiPrefs: collectUiPrefs() });
        } catch (cause) {
          setMoving({ failed: [cause instanceof Error ? cause.message : String(cause)] });
          return;
        }

        if (report.failed.length > 0 || report.archivePath || (report.keptInPlace && report.keptInPlace.length > 0)) {
          setMoving({ report, failed: report.failed });
          return;
        }

        setMoving("opening");
        try {
          await moveOver.open(report.pendingSetup);
        } catch (cause) {
          setMoving({ report, failed: [cause instanceof Error ? cause.message : String(cause)] });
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
    void moveOver.state().then((initial) => {
      if (!active) return;
      setState(initial);
      if (
        !autoStartedRef.current &&
        (initial.status === "ready" || initial.status === "installed")
      ) {
        autoStartedRef.current = true;
        void runUpgrade(initial);
      }
    }, () => {});
    const unsubscribe = moveOver.onState((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [moveOver, runUpgrade]);

  const isInstalling = state?.status === "installing";
  const isMoving = moving === "moving";
  const isOpening = moving === "opening";
  const isBusy = isInstalling || isMoving || isOpening;

  useEffect(() => {
    if (!isBusy) return;
    const timer = window.setInterval(() => {
      setTipIndex((index) => (index + 1) % TIP_KEYS.length);
    }, TIP_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isBusy]);

  if (!moveOver || !state) return null;

  const website = () => void window.ohMyGameDesktop?.openExternal(WEBSITE).catch(() => {});

  const handleLanguage = (next: UiLanguage) => {
    setUiLang(applyLanguagePreference(next));
  };

  const handleRetry = () => {
    setMoving(undefined);
    void runUpgrade(state);
  };

  const migrationResult = typeof moving === "object" ? moving : undefined;

  const handleOpen = async () => {
    setMoving("opening");
    try {
      await moveOver.open(migrationResult?.report?.pendingSetup);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setMoving({
        ...(migrationResult?.report ? { report: migrationResult.report } : {}),
        failed: [...(migrationResult?.failed ?? []), message],
      });
    }
  };

  const handleBackup = async () => {
    if (backup === "exporting") return;
    setBackup("exporting");
    try {
      const result = await exportMoveOverBackup();
      setBackup(result);
    } catch (cause) {
      setBackup({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const handleGuide = async () => {
    if (guide === "exporting") return;
    setGuide("exporting");
    try {
      const result = await exportMoveOverGuide();
      setGuide(result);
    } catch (cause) {
      setGuide({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const openDataFolder = () => void moveOver.openDataFolder?.().catch(() => {});
  const revealPath = (targetPath: string) => void moveOver.revealPath?.(targetPath).catch(() => {});

  const hasInstallFailure = state.status === "failed";
  const hasMigrationErrors = Boolean(migrationResult && migrationResult.failed.length > 0);
  const isReadyToOpen = Boolean(migrationResult && !hasMigrationErrors);
  const isUnsupported = state.status === "unsupported";

  let barPercent = 12;
  let indeterminate = false;
  let barState: "active" | "done" = "active";
  let caption = t("moveOver.preparing");

  if (isUnsupported) {
    caption = t("moveOver.linux");
  } else if (hasInstallFailure) {
    caption = t("moveOver.failed", { message: state.message });
  } else if (isInstalling) {
    if (state.phase === "verifying") {
      barPercent = 62;
      caption = t("moveOver.verifying");
    } else if (state.phase === "installing") {
      barPercent = 72;
      caption = t("moveOver.installing");
    } else if (state.totalBytes && state.totalBytes > 0 && state.receivedBytes !== undefined) {
      const fraction = Math.min(1, state.receivedBytes / state.totalBytes);
      barPercent = Math.max(5, Math.round(fraction * 58));
      caption = t("moveOver.downloadingPercent", { percent: Math.round(fraction * 100) });
    } else {
      indeterminate = true;
      caption = t("moveOver.downloading");
    }
  } else if (isMoving) {
    indeterminate = true;
    caption = t("moveOver.moving");
  } else if (isOpening) {
    barState = "done";
    barPercent = 100;
    caption = t("moveOver.opening");
  } else if (migrationResult) {
    caption = readySummary(migrationResult.report);
  }

  const title = isUnsupported
    ? t("moveOver.title")
    : hasInstallFailure || hasMigrationErrors
      ? t("moveOver.titlePaused")
      : isReadyToOpen || isOpening
        ? t("moveOver.titleReady")
        : t("moveOver.titleUpgrading");

  const showDataTools = !isBusy;
  const archivePath = migrationResult?.report?.archivePath;
  const reportGuidePath = migrationResult?.report?.guidePath;
  const keptInPlace = migrationResult?.report?.keptInPlace ?? [];
  const activeTip = TIP_KEYS[tipIndex]!;

  return (
    <div className="move-over-screen" role="dialog" aria-modal="true" aria-labelledby="move-over-title" data-lang={uiLang}>
      <header className="move-over-topbar">
        <WindowDragRegion />
        <div className="move-over-lang">
          <SegmentedControl<UiLanguage>
            size="sm"
            label={t("moveOver.languageLabel")}
            value={uiLang}
            onChange={handleLanguage}
            options={[
              { value: "en", label: "English" },
              { value: "zh-CN", label: "中文" },
            ]}
          />
        </div>
      </header>

      <main className="move-over-stage">
        <div className="move-over-logo">
          <BrandLogo size={56} />
        </div>

        <div className="move-over-heading">
          <h1 id="move-over-title" className="move-over-title">
            {title}
          </h1>
          <p className="move-over-caption">{caption}</p>
        </div>

        {isBusy ? (
          <div
            className="move-over-track"
            role="progressbar"
            aria-label={t("moveOver.progressLabel")}
            aria-valuenow={indeterminate ? undefined : barPercent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="move-over-bar"
              data-state={barState}
              data-indeterminate={indeterminate ? "true" : "false"}
              style={indeterminate ? undefined : { width: `${barPercent}%` }}
            />
          </div>
        ) : null}

        {hasMigrationErrors ? (
          <div className="move-over-error">
            <Alert tone="danger" title={t("moveOver.leftBehind")}>
              <ul className="move-over-left">
                {migrationResult!.failed.map((line, index) => (
                  <li key={`${index}:${line}`}>{line}</li>
                ))}
              </ul>
            </Alert>
          </div>
        ) : null}

        {keptInPlace.length > 0 ? (
          <p className="move-over-footnote">
            {t("moveOver.keptInPlaceNotice", { projects: keptInPlace.join(t("moveOver.summaryJoin")) })}
          </p>
        ) : null}

        {(hasInstallFailure || hasMigrationErrors || isUnsupported) && !isBusy ? (
          <p className="move-over-footnote">{t("moveOver.dataSafeHint")}</p>
        ) : null}

        {!isBusy ? (
          <div className="move-over-actions">
            {isUnsupported ? (
              <Button variant="primary" size="md" onClick={website}>
                {t("moveOver.website")}
              </Button>
            ) : migrationResult ? (
              <>
                {hasMigrationErrors ? (
                  <Button variant="secondary" size="md" onClick={handleRetry}>
                    {t("moveOver.retry")}
                  </Button>
                ) : null}
                <Button variant="primary" size="md" onClick={() => void handleOpen()}>
                  {t("moveOver.open")}
                </Button>
              </>
            ) : hasInstallFailure ? (
              <Button variant="primary" size="md" onClick={handleRetry}>
                {t("moveOver.retry")}
              </Button>
            ) : (
              <Button variant="primary" size="md" onClick={handleRetry}>
                {state.status === "installed" ? t("moveOver.open") : t("moveOver.install")}
              </Button>
            )}
          </div>
        ) : null}

        {archivePath ? (
          <p className="move-over-footnote" title={archivePath}>
            {t("moveOver.archiveFootnote")}{" "}
            <button type="button" className="move-over-path-btn" onClick={() => revealPath(archivePath)}>
              <code>{shortPath(archivePath)}</code>
            </button>
          </p>
        ) : null}

        {reportGuidePath && !(guide && guide !== "exporting" && "path" in guide) ? (
          <p className="move-over-footnote" title={reportGuidePath}>
            {t("moveOver.guideFootnote")}{" "}
            <button type="button" className="move-over-path-btn" onClick={() => revealPath(reportGuidePath)}>
              <code>{shortPath(reportGuidePath)}</code>
            </button>
          </p>
        ) : null}

        {guide && guide !== "exporting" && "path" in guide ? (
          <p className="move-over-footnote" data-tone="success" title={guide.path}>
            {t("moveOver.guideSavedFootnote")}{" "}
            <button type="button" className="move-over-path-btn" onClick={() => revealPath(guide.path)}>
              <code>{shortPath(guide.path)}</code>
            </button>
          </p>
        ) : null}

        {guide && guide !== "exporting" && "error" in guide ? (
          <div className="move-over-error">
            <Alert tone="danger" title={t("moveOver.guideFailed", { message: guide.error })} />
          </div>
        ) : null}

        {backup && backup !== "exporting" && "path" in backup ? (
          <p className="move-over-footnote" data-tone="success" title={backup.path}>
            {t("moveOver.backupFootnote")}{" "}
            <button type="button" className="move-over-path-btn" onClick={() => revealPath(backup.path)}>
              <code>{shortPath(backup.path)}</code>
            </button>
          </p>
        ) : null}

        {backup && backup !== "exporting" && "error" in backup ? (
          <div className="move-over-error">
            <Alert tone="danger" title={t("moveOver.backupFailed", { message: backup.error })} />
          </div>
        ) : null}
      </main>

      {isBusy ? (
        <p className="move-over-tip" key={`${uiLang}:${activeTip}`} aria-live="polite">
          {t(`moveOver.tips.${activeTip}`)}
        </p>
      ) : null}

      <footer className="move-over-footer">
        {showDataTools ? (
          <>
            {/* The move-over writes the guide itself; this one is for when it couldn't run (no new app yet). */}
            {reportGuidePath ? null : (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={guide === "exporting"}
                  icon={guide === "exporting" ? <Spinner size="sm" /> : undefined}
                  onClick={() => void handleGuide()}
                >
                  {t(guide === "exporting" ? "moveOver.exportingGuide" : "moveOver.exportGuide")}
                </Button>
                <span className="move-over-dot" aria-hidden="true">
                  ·
                </span>
              </>
            )}
            {moveOver.openDataFolder ? (
              <>
                <Button variant="ghost" size="sm" onClick={openDataFolder}>
                  {t("moveOver.openDataFolder")}
                </Button>
                <span className="move-over-dot" aria-hidden="true">
                  ·
                </span>
              </>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              disabled={backup === "exporting"}
              icon={backup === "exporting" ? <Spinner size="sm" /> : undefined}
              onClick={() => void handleBackup()}
            >
              {t(backup === "exporting" ? "moveOver.exportingBackup" : "moveOver.exportBackup")}
            </Button>
          </>
        ) : null}
        {!isUnsupported ? (
          <>
            {showDataTools ? (
              <span className="move-over-dot" aria-hidden="true">
                ·
              </span>
            ) : null}
            <Button variant="ghost" size="sm" onClick={website}>
              {t("moveOver.manualDownload")}
            </Button>
          </>
        ) : null}
      </footer>
    </div>
  );
}
