// Dialogs shared by Plugins and Plugin Builder: plugin sources (index URL and download mirror), runtime logs
// (redacted by the engine, with Copy / Clear / Fix with AI), Skill preview (`skill_show`), and uninstall with an
// optional keep-data toggle.
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { copyText } from "../clipboard.ts";
import { engine } from "../engine.ts";
import { t } from "../i18n.ts";
import { Check, Copy, RefreshCw, Sparkles, Spinner, Trash2 } from "../icons.ts";
import { Markdown } from "../markdown.tsx";
import { Alert, Button, Checkbox, Dialog, Empty, Field, Input, Loading, SegmentedControl } from "../ui/index.ts";

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const stripFrontmatter = (text: string) => text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");

type DownloadSource = "auto" | "mirror" | "github";

/** Plugin index address (`plugins.url`) and preferred download mirror (`plugins.download`). */
export function PluginSourcesDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [download, setDownload] = useState<DownloadSource>("auto");
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    let active = true;
    Promise.all([engine.run("config_get", { key: "plugins.download" }), engine.run("config_get", { key: "plugins.url" })]).then(
      ([dl, idx]) => {
        if (!active) return;
        const dlValue = (dl.data as { value?: string }).value;
        setDownload(dlValue === "mirror" || dlValue === "github" ? dlValue : "auto");
        setUrl((idx.data as { value?: string }).value ?? "");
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
    setSaving(true);
    setFailed(undefined);
    try {
      if (download === "auto") await engine.run("config_unset", { key: "plugins.download" }, { yes: true });
      else await engine.run("config_set", { key: "plugins.download", value: download }, { yes: true });
      const trimmed = url.trim();
      if (!trimmed) await engine.run("config_unset", { key: "plugins.url" }, { yes: true });
      else await engine.run("config_set", { key: "plugins.url", value: trimmed }, { yes: true });
      await onSaved();
      onClose();
    } catch (cause) {
      setFailed(failure(cause));
      setSaving(false);
    }
  };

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
          <Button type="submit" form="plugin-sources-form" variant="primary" disabled={loading || saving} icon={saving ? <Spinner size="sm" /> : undefined}>
            {t("plugins.save")}
          </Button>
        </>
      }
    >
      {loading ? (
        <Loading />
      ) : (
        <form id="plugin-sources-form" className="plugin-sources-form" onSubmit={(event) => void save(event)}>
          <Field label={t("plugins.downloadSource")} hint={t("plugins.downloadSourceHint")}>
            {() => (
              <SegmentedControl<DownloadSource>
                label={t("plugins.downloadSource")}
                value={download}
                onChange={setDownload}
                options={[
                  { value: "auto", label: t("plugins.downloadAuto") },
                  { value: "mirror", label: t("plugins.downloadMirror") },
                  { value: "github", label: t("plugins.downloadGithub") },
                ]}
              />
            )}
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

interface LogEntry {
  at: string;
  level: "info" | "error";
  text: string;
}

/** Per-plugin runtime logs kept in memory by the engine (`plugin_logs`, with saved keys redacted). */
export function PluginLogsDialog({
  plugin,
  title,
  onClose,
  onFixWithAi,
  onChanged,
}: {
  plugin: string;
  title: string;
  onClose: () => void;
  onFixWithAi?: (prompt: string) => void;
  onChanged?: () => void;
}) {
  const [logs, setLogs] = useState<LogEntry[]>();
  const [busy, setBusy] = useState<"refresh" | "clear">();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState<string>();

  const load = useCallback(async () => {
    setBusy("refresh");
    setFailed(undefined);
    try {
      const result = await engine.run("plugin_logs", { name: plugin });
      setLogs((result.data as { logs: LogEntry[] }).logs);
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(undefined);
  }, [plugin]);

  useEffect(() => {
    void load();
  }, [load]);

  const clear = async () => {
    setBusy("clear");
    setFailed(undefined);
    try {
      await engine.run("plugin_logs", { name: plugin, clear: true });
      setLogs([]);
      onChanged?.();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(undefined);
  };

  const format = (items: LogEntry[]) => items.map((entry) => `[${entry.at}] ${entry.level}: ${entry.text}`).join("\n");

  const copy = async () => {
    if (!logs?.length) return;
    await copyText(format(logs));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const fixWithAi = () => {
    if (!onFixWithAi || !logs?.length) return;
    const recent = logs.slice(-20);
    onFixWithAi(`My plugin "${plugin}" logged these runtime errors:\n\n\`\`\`\n${format(recent)}\n\`\`\`\n\nFind the root cause and fix it.`);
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
            <Button size="sm" variant="ghost" icon={busy === "refresh" ? <Spinner size="sm" /> : <RefreshCw size="sm" />} disabled={!!busy} onClick={() => void load()}>
              {t("plugins.refresh")}
            </Button>
            <Button size="sm" variant="ghost" icon={copied ? <Check size="sm" /> : <Copy size="sm" />} disabled={!logs?.length} onClick={() => void copy()}>
              {copied ? t("common.copied") : t("common.copy")}
            </Button>
            <Button size="sm" variant="ghost" icon={busy === "clear" ? <Spinner size="sm" /> : <Trash2 size="sm" />} disabled={!!busy || !logs?.length} onClick={() => void clear()}>
              {t("plugins.logsClear")}
            </Button>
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
        <div className="plugin-logs-list scroll-on-hover" role="log" aria-live="polite">
          {logs.map((entry, index) => (
            <div key={`${entry.at}-${index}`} className={`plugin-log-entry${entry.level === "error" ? " is-error" : ""}`}>
              <span className="plugin-log-time">{new Date(entry.at).toLocaleTimeString()}</span>
              <span className="plugin-log-level">{entry.level}</span>
              <pre className="plugin-log-text">{entry.text}</pre>
            </div>
          ))}
        </div>
      ) : (
        <Empty title={t("plugins.logsEmpty")} description={t("plugins.logsEmptyHint")} />
      )}
    </Dialog>
  );
}

/** Preview a Skill bundled by a plugin (`skill_show --scope plugin --plugin <plugin>`). */
export function PluginSkillDialog({ plugin, skill, onClose }: { plugin: string; skill: string; onClose: () => void }) {
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    let active = true;
    engine.run("skill_show", { name: skill, scope: "plugin", plugin }).then(
      (result) => active && setText((result.data as { text: string }).text),
      (cause: unknown) => active && setFailed(failure(cause)),
    );
    return () => {
      active = false;
    };
  }, [plugin, skill]);

  return (
    <Dialog
      open
      size="lg"
      title={skill}
      onClose={onClose}
      footer={
        <Button onClick={onClose}>
          {t("common.close")}
        </Button>
      }
    >
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {text === undefined && !failed ? (
        <Loading />
      ) : text !== undefined ? (
        <div className="plugin-skill-preview scroll-on-hover">
          <Markdown text={stripFrontmatter(text)} levels />
        </div>
      ) : null}
    </Dialog>
  );
}

/** Uninstall confirmation dialog with an opt-in checkbox to preserve saved keys and plugin data (`--keep-data`). */
export function UninstallPluginDialog({
  plugin,
  onClose,
  onRemoved,
}: {
  plugin: { name: string; title: string };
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
      title={t("plugins.removeTitle", { name: plugin.title })}
      description={t("plugins.removeDescription")}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void remove()}>
            {t("plugins.remove")}
          </Button>
        </>
      }
    >
      <div className="plugin-uninstall-body">
        <Checkbox checked={keepData} label={t("plugins.keepData")} description={t("plugins.keepDataHint")} onChange={setKeepData} />
        {failed ? <Alert tone="danger" title={failed} /> : null}
      </div>
    </Dialog>
  );
}
