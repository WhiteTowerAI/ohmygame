// Bringing the OhMyGame app's games and settings over (`omg import`, legacy/import.ts): Home says so once there is
// something the old app has that this one doesn't, until it's done or put off in this browser; Settings › This computer can do
// it again. What it would do comes from the entry's preview, which never runs it.
// compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-03-07. Two series and 90 days after the first release; the date moves to 90 days after it really ships, with legacy/import-app.ts.
import { useCallback, useEffect, useState } from "react";
import { ConfirmRequired } from "@omg/client";
import { engine } from "../engine.ts";
import { t } from "../i18n.ts";
import { Alert, Button, Dialog } from "../ui/index.ts";
import { size } from "./file-history.tsx";

interface Plan {
  count: number;
  copy: { name: string; bytes: number }[];
  add: { name: string }[];
  more: { name: string }[];
  settings: { keys: { title: string }[]; custom: string[]; proxy?: string; left: string[] };
}

const PUT_OFF = "omg.appImport.putOff";

/** What importing would bring now; undefined until asked or when it can't be asked. */
export function useAppImport(): { plan: Plan | undefined; check: () => Promise<void> } {
  const [plan, setPlan] = useState<Plan>();
  const check = useCallback(async () => {
    try {
      await engine.run("app_import", {});
      setPlan(undefined);
    } catch (cause) {
      setPlan(cause instanceof ConfirmRequired ? (cause.confirm.data as Plan) : undefined);
    }
  }, []);
  useEffect(() => void check(), [check]);
  return { plan, check };
}


/** What it would bring, a fact a row; then brings it. */
export function AppImportDialog({ plan, open, onClose, onDone }: { plan: Plan; open: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const { settings } = plan;
  const list = (items: string[]) => items.join(t("appImport.comma"));
  const projects = [
    ...(plan.copy.length ? [t("appImport.copy", { count: plan.copy.length, size: size(plan.copy.reduce((sum, project) => sum + project.bytes, 0)) })] : []),
    ...(plan.add.length ? [t("appImport.add", { count: plan.add.length })] : []),
    ...(plan.more.length ? [t("appImport.more", { count: plan.more.length })] : []),
  ];
  const rows: [string, string][] = [];
  if (projects.length) rows.push([t("appImport.projects"), list(projects)]);
  if (settings.keys.length) rows.push([t("appImport.keys"), list(settings.keys.map((key) => key.title))]);
  if (settings.custom.length) rows.push([t("appImport.custom"), list(settings.custom)]);
  if (settings.proxy) rows.push([t("appImport.proxy"), settings.proxy]);
  const bring = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("app_import", {}, { yes: true });
      await onDone();
      onClose();
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("appImport.title")}
      description={t("appImport.hint")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("appImport.cancel")}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void bring()}>
            {t("appImport.bring")}
          </Button>
        </>
      }
    >
      <dl className="plugin-publish-facts app-import-facts">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className="plugin-publish-note">{t("appImport.left")}</p>
      {failed ? <Alert tone="danger" title={failed} /> : null}
    </Dialog>
  );
}

/** Home's line about it, while there is something to bring and it wasn't put off here. */
export function AppImportNotice() {
  const { plan, check } = useAppImport();
  const [open, setOpen] = useState(false);
  const [putOff, setPutOff] = useState(() => {
    try {
      return localStorage.getItem(PUT_OFF) === "1";
    } catch {
      return false;
    }
  });
  if (!plan?.count || putOff) return null;
  const later = () => {
    setPutOff(true);
    try {
      localStorage.setItem(PUT_OFF, "1");
    } catch {
      // Shown again next time.
    }
  };
  return (
    <div className="app-import-notice">
      <Alert
        title={t("appImport.found")}
        action={
          <>
            <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
              {t("appImport.look")}
            </Button>
            <Button size="sm" variant="ghost" onClick={later}>
              {t("appImport.later")}
            </Button>
          </>
        }
      >
        {t("appImport.foundHint")}
      </Alert>
      <AppImportDialog plan={plan} open={open} onClose={() => setOpen(false)} onDone={check} />
    </div>
  );
}
