// A project's file history, as OhMyGame's (project-file-history.tsx): the turns whose file changes can be undone, how
// much disk they take, and clearing the older part after saying what it takes (`omg file history`,
// `omg file history-clear`). Settings › General's automatic clearing (`files.historyDays`) asks before it starts or
// shortens.
import { useEffect, useState } from "react";
import { type Project, projectClient } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Clock, Spinner } from "../icons.ts";
import { Button, Dialog, Input, SegmentedControl, Select } from "../ui/index.ts";
import { Row, useConfig } from "./settings.tsx";

type Period = "7" | "30" | "90" | "365" | "custom";
const PERIODS: readonly Period[] = ["7", "30", "90", "365", "custom"];
const DAY = 24 * 60 * 60 * 1000;

interface History {
  turns: number;
  bytes: number;
  oldest?: string;
  clearable?: { turns: number; bytes: number };
}

/** In gigabytes from one: a project's file history often takes more than that. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

const periodLabel = (days: string) => t(`fileHistory.period${days}` as "fileHistory.period7");

/** The value a date input takes for a time, on this computer's clock. */
function localDate(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const format = (time: number, clock: boolean) => new Intl.DateTimeFormat(language(), clock ? { dateStyle: "medium", timeStyle: "short" } : { dateStyle: "medium" }).format(time);

export function FileHistoryDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const client = projectClient(project.root);
  const config = useConfig();
  const auto = config.value("files.historyDays");
  const [kept, setKept] = useState<History>();
  const [period, setPeriod] = useState<Period>("30");
  const [date, setDate] = useState(() => localDate(Date.now() - 30 * DAY));
  const before = period === "custom" ? date : period;
  const cutoff = period === "custom" ? new Date(`${date}T00:00:00`).getTime() : Date.now() - Number(period) * DAY;
  /** What clearing before the chosen time takes, for that choice. */
  const [preview, setPreview] = useState<{ before: string; clearable?: History["clearable"]; failed?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [cleared, setCleared] = useState(0);

  useEffect(() => {
    let active = true;
    client.run("file_history").then(
      (result) => active && setKept(result.data as History),
      (cause: unknown) => active && setError(cause instanceof Error ? cause.message : String(cause)),
    );
    return () => {
      active = false;
    };
    // The project's client is the same for its root; read again after a clear.
  }, [project.root, cleared]);

  useEffect(() => {
    let active = true;
    if (!Number.isFinite(cutoff)) return;
    client.run("file_history", { before }).then(
      (result) => active && setPreview({ before, clearable: (result.data as History).clearable }),
      () => active && setPreview({ before, failed: true }),
    );
    return () => {
      active = false;
    };
  }, [project.root, before, cleared]);

  const shown = preview?.before === before ? preview : undefined;
  const clearable = shown?.clearable;
  const nothing = !!clearable && !clearable.turns && !clearable.bytes;

  const clear = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await client.run("file_history_clear", { before }, { yes: true });
      setCleared((count) => count + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      onClose={() => !busy && onClose()}
      title={t("fileHistory.title")}
      description={auto ? t("fileHistory.hintAuto", { period: periodLabel(auto) }) : t("fileHistory.hint")}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            {t("common.close")}
          </Button>
          <Button variant="primary" disabled={busy || !clearable || nothing} onClick={() => void clear()}>
            {busy ? t("fileHistory.clearing") : nothing ? t("fileHistory.nothing") : clearable ? t("fileHistory.clearSize", { size: size(clearable.bytes) }) : t("fileHistory.clear")}
          </Button>
        </>
      }
    >
      <div className="project-file-history-dialog">
        <p className="file-history-kept">
          {kept ? (kept.turns ? t(kept.turns === 1 ? "fileHistory.keptOne" : "fileHistory.kept", { count: kept.turns, size: size(kept.bytes), date: format(Date.parse(kept.oldest!), false) }) : t("fileHistory.none")) : <Spinner size="sm" />}
        </p>
        <div className="project-file-history-period">
          <span className="project-file-history-label">{t("fileHistory.period")}</span>
          <SegmentedControl<Period> size="sm" label={t("fileHistory.period")} value={period} onChange={setPeriod} options={PERIODS.map((value) => ({ value, label: value === "custom" ? t("fileHistory.periodCustom") : periodLabel(value) }))} />
        </div>
        {period === "custom" ? <Input size="sm" type="date" aria-label={t("fileHistory.customDate")} value={date} max={localDate(Date.now())} onChange={(event) => event.target.value && setDate(event.target.value)} /> : null}
        <div className={`project-file-history-summary${!shown ? " is-loading" : ""}${nothing ? " is-empty" : ""}`} aria-live="polite" aria-busy={!shown}>
          <div className="project-file-history-stats">
            <div className="project-file-history-stat">
              <strong>{clearable ? size(clearable.bytes) : "—"}</strong>
              <span>{t("fileHistory.frees")}</span>
            </div>
            <div className="project-file-history-stat">
              <strong>{clearable ? clearable.turns : "—"}</strong>
              <span>{t(clearable?.turns === 1 ? "fileHistory.turnsOne" : "fileHistory.turns")}</span>
            </div>
          </div>
          {shown?.failed || error ? (
            <p className="project-file-history-cutoff is-error" role="alert">
              {error ?? t("fileHistory.unavailable")}
            </p>
          ) : (
            <p className="project-file-history-cutoff">
              <Clock size="sm" aria-hidden="true" />
              <span>{t("fileHistory.before", { date: Number.isFinite(cutoff) ? format(cutoff, period !== "custom") : "—" })}</span>
            </p>
          )}
        </div>
        <p className="file-history-note">{t("fileHistory.note")}</p>
      </div>
    </Dialog>
  );
}

/** Settings › General: clear every project's older file history by itself; turning it on or shortening it asks first. */
export function FileHistoryAutoClear() {
  const config = useConfig();
  const days = config.value("files.historyDays") ?? "0";
  const [asking, setAsking] = useState<string>();
  const save = async (value: string) => {
    await config.change("files.historyDays", value === "0" ? "" : value);
    setAsking(undefined);
  };
  const choose = (value: string) => (value !== "0" && (days === "0" || Number(value) < Number(days)) ? setAsking(value) : void save(value));
  return (
    <>
      <Row title={t("fileHistory.autoClear")} description={t("fileHistory.autoClearHint")}>
        <Select size="sm" label={t("fileHistory.autoClear")} value={days} onChange={choose} options={[{ value: "0", label: t("fileHistory.autoClearOff") }, ...["7", "30", "90", "365"].map((value) => ({ value, label: periodLabel(value) }))]} />
      </Row>
      {asking ? (
        <Dialog
          open
          size="sm"
          title={t("fileHistory.autoClearConfirmTitle", { period: periodLabel(asking) })}
          description={t("fileHistory.autoClearConfirmDescription")}
          onClose={() => setAsking(undefined)}
          footer={
            <>
              <Button onClick={() => setAsking(undefined)}>{t("common.cancel")}</Button>
              <Button variant="primary" onClick={() => void save(asking)}>
                {t("fileHistory.autoClearConfirm")}
              </Button>
            </>
          }
        />
      ) : null}
    </>
  );
}
