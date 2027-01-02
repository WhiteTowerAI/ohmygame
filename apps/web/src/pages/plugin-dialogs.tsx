// Dialogs shared by Plugins and Plugin Builder: plugin sources (index URL and download mirror), runtime logs
// (redacted by the engine, with Copy / Clear / Fix with AI), Skill preview (`skill_show`), and uninstall with an
// optional keep-data toggle.
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { ConfirmRequired, type EngineClient } from "@omg/client";
import type { PluginDiagnostic, PluginLogsEvent } from "@omg/protocol";
import { copyText } from "../clipboard.ts";
import { engine, onNewEvents, pluginTitle } from "../engine.ts";
import { language, t, type Words, wordsIn } from "../i18n.ts";
import { Check, Copy, RefreshCw, Sparkles, Spinner, Trash2 } from "../icons.ts";
import { Markdown } from "../markdown.tsx";
import { Alert, Button, Checkbox, Dialog, Empty, Field, IconButton, Input, Loading, SegmentedControl, type useConfirm } from "../ui/index.ts";
import { cleanSkillReadme, stripSkillFrontmatter } from "./skill-docs.ts";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

type DownloadSource = "auto" | "mirror" | "github";
const STANDARD_REFRESH = new Set(["5", "30", "0"]);

/** Plugin index address (`plugins.url`), refresh frequency (`plugins.refresh`), and preferred download mirror (`plugins.download`). */
export function PluginSourcesDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [download, setDownload] = useState<DownloadSource>("auto");
  const [refresh, setRefresh] = useState("5");
  const [customRefresh, setCustomRefresh] = useState<string>();
  const [url, setUrl] = useState("");
  const [initial, setInitial] = useState<{ download: DownloadSource; refresh: string; url: string }>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    let active = true;
    Promise.all([
      engine.run("config_get", { key: "plugins.download" }),
      engine.run("config_get", { key: "plugins.refresh" }),
      engine.run("config_get", { key: "plugins.url" }),
    ]).then(
      ([dl, ref, idx]) => {
        if (!active) return;
        const dlValue = (dl.data as { value?: string }).value;
        const nextDownload: DownloadSource = dlValue === "mirror" || dlValue === "github" ? dlValue : "auto";
        const refValue = (ref.data as { value?: string }).value;
        const parsedRefresh = refValue !== undefined && /^\d+$/.test(refValue) ? Number(refValue) : Number.NaN;
        const nextRefresh = Number.isInteger(parsedRefresh) && parsedRefresh <= 1440 ? String(parsedRefresh) : "5";
        const nextUrl = (idx.data as { value?: string }).value ?? "";
        setDownload(nextDownload);
        setRefresh(nextRefresh);
        if (!STANDARD_REFRESH.has(nextRefresh)) setCustomRefresh(nextRefresh);
        setUrl(nextUrl);
        setInitial({ download: nextDownload, refresh: nextRefresh, url: nextUrl });
        setLoading(false);
      },
      (cause: unknown) => {
        if (!active) return;
        setFailed(failure(cause));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!initial) return;
    setSaving(true);
    setFailed(undefined);
    try {
      let changed = false;
      if (download !== initial.download) {
        if (download === "auto") await engine.run("config_unset", { key: "plugins.download" }, { yes: true });
        else await engine.run("config_set", { key: "plugins.download", value: download }, { yes: true });
        changed = true;
      }
      if (refresh !== initial.refresh) {
        if (refresh === "5") await engine.run("config_unset", { key: "plugins.refresh" }, { yes: true });
        else await engine.run("config_set", { key: "plugins.refresh", value: refresh }, { yes: true });
        changed = true;
      }
      const trimmed = url.trim();
      if (trimmed !== initial.url.trim()) {
        if (!trimmed) await engine.run("config_unset", { key: "plugins.url" }, { yes: true });
        else await engine.run("config_set", { key: "plugins.url", value: trimmed }, { yes: true });
        changed = true;
      }
      if (changed) await onSaved();
      onClose();
    } catch (cause) {
      setFailed(failure(cause));
      setSaving(false);
    }
  };

  const refreshOptions = [
    { value: "5", label: t("plugins.refreshMinutes", { minutes: 5 }) },
    { value: "30", label: t("plugins.refreshMinutes", { minutes: 30 }) },
    { value: "0", label: t("plugins.refreshManual") },
    ...(customRefresh ? [{ value: customRefresh, label: t("plugins.refreshMinutes", { minutes: customRefresh }) }] : []),
  ];

  return (
    <Dialog
      open
      size="sm"
      title={t("plugins.sourcesTitle")}
      description={t("plugins.sourcesDescription")}
      onClose={() => !saving && onClose()}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="plugin-sources-form" variant="primary" disabled={loading || !initial || saving} icon={saving ? <Spinner size="sm" /> : undefined}>
            {t("plugins.save")}
          </Button>
        </>
      }
    >
      {loading ? (
        <Loading />
      ) : !initial ? (
        <Alert tone="danger" title={failed ?? ""} />
      ) : (
        <form id="plugin-sources-form" className="plugin-sources-form" onSubmit={(event) => void save(event)}>
          <Field label={t("plugins.downloadSource")} hint={t("plugins.downloadSourceHint")}>
            {() => (
              <SegmentedControl<DownloadSource>
                label={t("plugins.downloadSource")}
                value={download}
                onChange={setDownload}
                disabled={saving}
                options={[
                  { value: "auto", label: t("plugins.downloadAuto") },
                  { value: "mirror", label: t("plugins.downloadMirror") },
                  { value: "github", label: t("plugins.downloadGithub") },
                ]}
              />
            )}
          </Field>
          <Field label={t("plugins.refreshInterval")} hint={t("plugins.refreshIntervalHint")}>
            {() => <SegmentedControl<string> label={t("plugins.refreshInterval")} value={refresh} onChange={setRefresh} disabled={saving} options={refreshOptions} />}
          </Field>
          <Field label={t("plugins.indexUrl")} hint={t("plugins.indexUrlHint")}>
            {(field) => (
              <div className="plugin-key-row">
                <Input {...field} value={url} onChange={(event) => setUrl(event.target.value)} placeholder={t("plugins.indexUrlPlaceholder")} spellCheck={false} disabled={saving} />
                {url.trim() ? (
                  <Button variant="ghost" disabled={saving} onClick={() => setUrl("")}>
                    {t("plugins.restoreDefault")}
                  </Button>
                ) : null}
              </div>
            )}
          </Field>
          {failed ? <Alert tone="danger" title={failed} /> : null}
        </form>
      )}
    </Dialog>
  );
}

/** Per-plugin runtime logs kept in memory by the engine (`plugin_logs`, with saved keys redacted). */
export function PluginLogsDialog({
  client = engine,
  plugin,
  title,
  targetRoot,
  onClose,
  onFixWithAi,
  onChanged,
}: {
  client?: EngineClient;
  plugin: string;
  title: string;
  targetRoot?: string;
  onClose: () => void;
  onFixWithAi?: (prompt: string) => void;
  onChanged?: () => void;
}) {
  const [logs, setLogs] = useState<PluginDiagnostic[]>();
  const [revision, setRevision] = useState<number>();
  const [busy, setBusy] = useState<"refresh" | "clear">();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState<string>();

  const load = useCallback(async () => {
    setBusy("refresh");
    setFailed(undefined);
    try {
      const result = await client.run("plugin_logs", { name: plugin });
      const data = result.data as { logs: PluginDiagnostic[]; revision?: number };
      setLogs(data.logs);
      setRevision(data.revision);
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(undefined);
  }, [client, plugin]);

  const scheduleLoad = useCoalescedLoader(load);

  useEffect(() => {
    scheduleLoad();
  }, [scheduleLoad]);

  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type === "plugin.logs") {
          const data = event.data as PluginLogsEvent;
          if (data.plugin === plugin) scheduleLoad();
          return;
        }
        if (event.type === "plugin.changed") {
          const data = event.data as { name?: string };
          if (data.name === plugin) scheduleLoad();
        }
      }),
    [plugin, scheduleLoad],
  );

  const clear = async () => {
    setBusy("clear");
    setFailed(undefined);
    try {
      await client.run("plugin_logs", { name: plugin, clear: true });
      setLogs([]);
      onChanged?.();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(undefined);
  };

  const format = (items: PluginDiagnostic[]) =>
    items
      .map(
        (entry) =>
          `[${entry.at}]${entry.revision !== undefined ? ` [r${entry.revision}]` : ""}${entry.source ? ` [${entry.source}]` : ""} ${entry.level}: ${entry.text}${entry.occurrences && entry.occurrences > 1 ? ` (×${entry.occurrences})` : ""}`,
      )
      .join("\n");

  const copy = async () => {
    if (!logs?.length) return;
    await copyText(format(logs));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const fixWithAi = () => {
    if (!onFixWithAi || !logs?.length) return;
    const currentErrors = revision !== undefined ? logs.filter((entry) => entry.level === "error" && entry.revision === revision) : [];
    const selected = (currentErrors.length ? currentErrors : logs.filter((entry) => entry.level === "error")).slice(-12);
    const sample = selected.length ? selected : logs.slice(-12);
    const meta = [
      `Plugin: ${plugin}`,
      ...(revision !== undefined ? [`Revision: r${revision}`] : []),
      ...(targetRoot ? [`Test target: ${targetRoot}`] : []),
    ].join(" · ");
    onFixWithAi(`My plugin logged runtime diagnostics (${meta}):\n\n\`\`\`\n${format(sample)}\n\`\`\`\n\nFind the root cause, fix it, and re-verify with \`omg plugin check\` / \`omg plugin shot\`.`);
    onClose();
  };

  return (
    <Dialog
      open
      size="lg"
      title={t("plugins.logsTitle", { name: title })}
      description={t("plugins.logsRedacted")}
      onClose={onClose}
      footer={
        <div className="plugin-logs-footer">
          <div className="plugin-logs-actions">
            <IconButton size="sm" label={t("plugins.refresh")} disabled={!!busy} onClick={() => void load()}>
              {busy === "refresh" ? <Spinner size="sm" /> : <RefreshCw size="sm" />}
            </IconButton>
            <IconButton size="sm" label={copied ? t("common.copied") : t("common.copy")} disabled={!logs?.length} onClick={() => void copy()}>
              {copied ? <Check size="sm" /> : <Copy size="sm" />}
            </IconButton>
            <IconButton size="sm" label={t("plugins.logsClear")} disabled={!!busy || !logs?.length} onClick={() => void clear()}>
              {busy === "clear" ? <Spinner size="sm" /> : <Trash2 size="sm" />}
            </IconButton>
          </div>
          <div className="plugin-logs-actions">
            {onFixWithAi && logs?.length ? (
              <Button size="sm" variant="primary" icon={<Sparkles size="sm" />} onClick={fixWithAi}>
                {t("plugins.logsFixWithAi")}
              </Button>
            ) : null}
            <Button size="sm" onClick={onClose}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      }
    >
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {logs === undefined ? (
        <Loading />
      ) : logs.length ? (
        <div className="plugin-logs-list" role="log" aria-live="polite">
          {logs.map((entry, index) => {
            const historical = revision !== undefined && entry.revision !== undefined && entry.revision < revision;
            return (
              <div key={`${entry.at}-${index}`} className={`plugin-log-entry${entry.level === "error" ? " is-error" : ""}${historical ? " is-historical" : ""}`}>
                <span className="plugin-log-time">
                  {new Date(entry.at).toLocaleTimeString()}
                  {entry.revision !== undefined ? ` · r${entry.revision}` : ""}
                </span>
                <span className="plugin-log-level">
                  {entry.level}
                  {entry.occurrences && entry.occurrences > 1 ? ` ×${entry.occurrences}` : ""}
                </span>
                <pre className="plugin-log-text">{entry.text}</pre>
              </div>
            );
          })}
        </div>
      ) : (
        <Empty title={t("plugins.logsEmpty")} description={t("plugins.logsEmptyHint")} />
      )}
    </Dialog>
  );
}

/** Preview a Skill bundled by a plugin (`skill_show --scope plugin --plugin <plugin> --locale <lang>`). */
export function PluginSkillDialog({ plugin, skill, onClose }: { plugin: string; skill: string; onClose: () => void }) {
  const [shown, setShown] = useState<{ title: string; markdown: string }>();
  const [failed, setFailed] = useState<string>();
  const locale = language();

  useEffect(() => {
    let active = true;
    setShown(undefined);
    setFailed(undefined);
    engine.run("skill_show", { name: skill, scope: "plugin", plugin, locale }).then(
      (result) => {
        if (!active) return;
        const data = result.data as { skill?: { displayName?: Record<string, string> }; text?: string; readme?: string };
        const title = (data.skill?.displayName ? wordsIn(data.skill.displayName) : "") || skill;
        const readme = data.readme ? cleanSkillReadme(data.readme) : "";
        const markdown = readme || cleanSkillReadme(stripSkillFrontmatter(data.text ?? ""));
        setShown({ title, markdown });
      },
      (cause: unknown) => active && setFailed(failure(cause)),
    );
    return () => {
      active = false;
    };
  }, [plugin, skill, locale]);

  return (
    <Dialog
      open
      size="lg"
      title={shown?.title ?? skill}
      onClose={onClose}
      footer={
        <Button onClick={onClose}>
          {t("common.close")}
        </Button>
      }
    >
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {shown === undefined && !failed ? (
        <Loading />
      ) : shown !== undefined ? (
        shown.markdown ? (
          <div className="plugin-skill-preview">
            <Markdown text={shown.markdown} levels />
          </div>
        ) : (
          <p className="skill-files-none">{t("skills.noPreview")}</p>
        )
      ) : null}
    </Dialog>
  );
}

/** Uninstall confirmation dialog with an opt-in checkbox to preserve saved keys and plugin data (`--keep-data`). */
export function UninstallPluginDialog({
  plugin,
  seeded = false,
  onClose,
  onRemoved,
}: {
  plugin: { name: string; title: string };
  seeded?: boolean;
  onClose: () => void;
  onRemoved: () => Promise<void>;
}) {
  const [keepData, setKeepData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const remove = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("plugin_remove", { name: plugin.name, keepData }, { yes: true });
      await onRemoved();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      title={t(seeded ? "plugins.resetTitle" : "plugins.removeTitle", { name: plugin.title })}
      description={t(seeded ? "plugins.resetDescription" : "plugins.removeDescription")}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void remove()}>
            {t(seeded ? "plugins.resetToBuiltIn" : "plugins.remove")}
          </Button>
        </>
      }
    >
      <div className="plugin-uninstall-body">
        <Checkbox checked={keepData} disabled={busy} label={t("plugins.keepData")} description={t("plugins.keepDataHint")} onChange={setKeepData} />
        {failed ? <Alert tone="danger" title={failed} /> : null}
      </div>
    </Dialog>
  );
}

/** What `omg plugin update` would change, from its preview. */
export interface PluginUpdatePreview {
  name: string;
  from: string;
  to: string;
  secrets: string[];
  /** Keys it had, sent to more hosts: key → the new ones. */
  keyHosts: Record<string, string[]>;
  programs: string[];
  uses: string[];
  agents?: string[];
}

type UpdateTarget = { name: string; displayName?: Words };
export type UpdateOutcome = "updated" | "up-to-date" | "cancelled";

function updatePermissionLines(changes: PluginUpdatePreview): string[] {
  return [
    ...(changes.secrets.length ? [t("plugins.updateKeys", { keys: changes.secrets.join(", ") })] : []),
    ...Object.entries(changes.keyHosts).map(([key, hosts]) => t("plugins.updateKeyHosts", { key, hosts: hosts.join(", ") })),
    ...(changes.programs.length ? [t("plugins.updateRuns", { programs: changes.programs.join(", ") })] : []),
    ...(changes.agents?.length ? [t("plugins.updateAgents", { agents: changes.agents.join(", ") })] : []),
    ...(changes.uses.length ? [t("plugins.updateUses", { entries: changes.uses.join(", ") })] : []),
  ];
}

/** Runs `plugin_update` for one plugin or all updatable plugins, previewing version and permission diffs before confirming. */
export async function runPluginUpdate(target: UpdateTarget | UpdateTarget[], confirm: ReturnType<typeof useConfirm>[0]): Promise<UpdateOutcome> {
  const all = Array.isArray(target);
  const input = all ? {} : { name: target.name };
  let pending: PluginUpdatePreview[] | undefined;
  let reviewId: string | undefined;
  try {
    await engine.run("plugin_update", input);
  } catch (cause) {
    if (!(cause instanceof ConfirmRequired)) throw cause;
    const data = cause.confirm.data as { updates?: PluginUpdatePreview[]; reviewId?: string };
    pending = data.updates;
    reviewId = data.reviewId;
  }
  if (!pending?.length) return "up-to-date";
  const labelOf = (name: string) => {
    const found = all ? target.find((each) => each.name === name) : target;
    return found ? pluginTitle(found) : name;
  };
  const single = pending.length === 1 ? pending[0]! : undefined;
  const lines = single
    ? [...updatePermissionLines(single), t("plugins.updateKeeps")]
    : [
        ...pending.flatMap((changes) => [
          `${labelOf(changes.name)} ${changes.from} → ${changes.to}`,
          ...updatePermissionLines(changes),
        ]),
        t("plugins.updateAllKeeps"),
      ];
  const title = single
    ? t("plugins.updateTitle", { name: labelOf(single.name), from: single.from, to: single.to })
    : t("plugins.updateAllTitle", { count: pending.length });
  const description = lines.map((line, index) => (
    <span key={`${index}:${line}`} className="plugin-update-line">
      {line}
    </span>
  ));
  if (!(await confirm({ title, description, confirmLabel: single ? t("plugins.update") : t("plugins.updateAll") }))) return "cancelled";
  await engine.run("plugin_update", { ...input, ...(reviewId ? { reviewId } : {}) }, { yes: true });
  return "updated";
}
