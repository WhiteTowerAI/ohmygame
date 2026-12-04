// Plugins (/plugins, /plugins/<name>): OhMyGame's installed list beside the open plugin's page (plugins.tsx,
// plugin-store.tsx), over `omg plugin list`, `add`, `remove` and `config`. Adding shows what the plugin reaches and
// keeps before it installs, as `omg plugin add` does without --yes. Keys are typed here instead of in a shell, so
// they stay out of its history; on a paired phone the page only shows, since a key shouldn't cross the network.
// Next has no plugin market, so there is no Discover tab: a plugin comes from a folder or a GitHub repository.
import { type FormEvent, Fragment, useCallback, useEffect, useState } from "react";
import { ConfirmRequired } from "@omg/client";
import { navigate } from "../app.tsx";
import { engine, isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { ChevronLeft, Plus, Spinner, Trash2 } from "../icons.ts";
import { PageFrame, PageHeader, useSidebarLayout } from "../shell.tsx";
import { Alert, Button, Dialog, Empty, Field, Input, useConfirm } from "../ui/index.ts";

interface Entry {
  name: string;
  command: string[];
  summary: string;
  risk: string;
}

interface Installed {
  name: string;
  version: string;
  source: string;
  description?: string;
  network?: string[];
  /** Programs on this computer it starts (Godot). */
  programs?: string[];
  ui?: boolean;
  /** Entry names; their commands come from the catalog. */
  entries: string[];
  templates?: { name: string; title: string }[];
  keys: Record<string, boolean>;
  keyNotes: Record<string, string>;
  problems: string[];
}

interface Preview {
  name: string;
  version: string;
  description: string;
  source: string;
  replaces?: string;
  network: string[];
  programs?: string[];
  keyNotes: Record<string, string>;
  code: boolean;
  templates?: { name: string; title: string }[];
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const needsKey = (plugin: Installed) => Object.values(plugin.keys).some((set) => !set);

export function Plugins({ selected }: { selected?: string }) {
  const [plugins, setPlugins] = useState<Installed[]>();
  const [entries, setEntries] = useState<Map<string, Entry>>(new Map());
  const [failed, setFailed] = useState<string>();
  const [adding, setAdding] = useState(false);
  const { narrow } = useSidebarLayout();
  const local = isLocal();

  const load = useCallback(async () => {
    try {
      const [listed, catalog] = await Promise.all([engine.run("plugin_list", {}), engine.catalog()]);
      setEntries(new Map((catalog.entries as Entry[]).map((entry) => [entry.name, entry])));
      setPlugins((listed.data as { plugins: Installed[] }).plugins);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => void load(), [load]);

  // Wide, the first plugin is open; narrow, the list shows until one is picked.
  const open = plugins?.find((plugin) => plugin.name === selected) ?? (narrow ? undefined : plugins?.[0]);
  const list = plugins?.length ? (
    <aside className="installed-plugin-inventory" aria-label={t("plugins.title")} hidden={narrow && !!open}>
      <ul className="installed-plugin-list">
        {plugins.map((plugin) => (
          <li key={plugin.name} className="installed-plugin-row">
            <button type="button" className="installed-plugin-open" aria-current={plugin === open ? "true" : undefined} onClick={() => navigate(`/plugins/${encodeURIComponent(plugin.name)}`)}>
              <span className="installed-plugin-label">
                <span className="installed-plugin-title">
                  <span className="installed-plugin-identity">
                    <span className="installed-plugin-name">{plugin.name}</span>
                  </span>
                  <span className="plugin-mark-quiet">{plugin.problems.length ? t("plugins.problem") : needsKey(plugin) ? t("plugins.needsKey") : plugin.version}</span>
                </span>
                {plugin.description ? (
                  <span className="installed-plugin-meta">
                    <span className="discover-row-text">{plugin.description}</span>
                  </span>
                ) : null}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  ) : null;

  return (
    <PageFrame active="plugins">
      <section className={`plugins-page page-wide${plugins?.length ? " is-split" : ""}`}>
        <PageHeader
          title={t("plugins.title")}
          actions={
            local ? (
              <Button variant="primary" icon={<Plus size="sm" />} onClick={() => setAdding(true)}>
                {t("plugins.add")}
              </Button>
            ) : undefined
          }
        />
        {failed ? <Alert tone="danger" title={t("plugins.loadFailed")}>{failed}</Alert> : null}
        {!local ? <p className="plugins-note">{t("plugins.onComputer")}</p> : null}
        {plugins && !plugins.length ? (
          <Empty title={t("plugins.noneTitle")} description={t("plugins.noneHint")} />
        ) : null}
        {plugins?.length ? (
          <div className="plugins-panel">
            <div className="installed-plugins" data-compact={narrow || undefined}>
              {list}
              <section className="installed-plugin-editor" aria-label={open?.name} hidden={!open}>
                {narrow && open ? (
                  <Button size="sm" variant="ghost" icon={<ChevronLeft size="sm" />} onClick={() => navigate("/plugins")}>
                    {t("plugins.title")}
                  </Button>
                ) : null}
                {open ? (
                  <div className="installed-plugin-document">
                    <PluginPage key={open.name} plugin={open} entries={open.entries.flatMap((name) => entries.get(name) ?? [])} local={local} onChanged={load} />
                  </div>
                ) : null}
              </section>
            </div>
          </div>
        ) : null}
      </section>
      {adding ? (
        <AddPlugin
          onClose={() => setAdding(false)}
          onAdded={async (name) => {
            setAdding(false);
            await load();
            navigate(`/plugins/${encodeURIComponent(name)}`);
          }}
        />
      ) : null}
    </PageFrame>
  );
}

/** One installed plugin: what it is, its keys, its commands, and removing it. */
function PluginPage({ plugin, entries, local, onChanged }: { plugin: Installed; entries: Entry[]; local: boolean; onChanged: () => Promise<void> }) {
  const [confirm, confirmDialog] = useConfirm();
  const [failed, setFailed] = useState<string>();
  const remove = async () => {
    if (!(await confirm({ title: t("plugins.removeTitle", { name: plugin.name }), description: t("plugins.removeDescription"), confirmLabel: t("plugins.remove"), danger: true }))) return;
    try {
      await engine.run("plugin_remove", { name: plugin.name }, { yes: true });
      navigate("/plugins");
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const keys = Object.keys(plugin.keys);
  return (
    <div className="plugin-page">
      <header className="plugin-head">
        <div>
          <h1>{plugin.name}</h1>
          {plugin.description ? <p>{plugin.description}</p> : null}
        </div>
        {local ? (
          <div className="plugin-head-actions">
            <Button variant="ghost" icon={<Trash2 size="sm" />} onClick={() => void remove()}>
              {t("plugins.remove")}
            </Button>
          </div>
        ) : null}
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {plugin.problems.length ? (
        <Alert tone="danger" title={t("plugins.problems")}>
          {plugin.problems.map((problem) => (
            <div key={problem}>{problem}</div>
          ))}
        </Alert>
      ) : null}
      <div className="plugin-layout">
        <div className="plugin-main">
          {keys.length ? (
            <section className="plugins-section">
              <h2>{t("plugins.keys")}</h2>
              {keys.map((key) => (
                <KeyField key={key} plugin={plugin.name} name={key} note={plugin.keyNotes[key] ?? ""} set={plugin.keys[key]!} local={local} onChanged={onChanged} />
              ))}
              <p className="plugins-note">{t("plugins.keyKept")}</p>
            </section>
          ) : null}
          {entries.length ? (
            <section className="plugins-section">
              <h2>{t("plugins.commands")}</h2>
              <dl className="plugin-props">
                {entries.map((entry) => (
                  <Fragment key={entry.name}>
                    <dt className="plugins-mono">omg {entry.command.join(" ")}</dt>
                    <dd>
                      {entry.summary}
                      {entry.risk === "paid" ? <span className="plugin-mark-quiet"> · {t("plugins.paid")}</span> : null}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </section>
          ) : null}
        </div>
        <aside className="plugin-side">
          <dl className="plugin-props">
            <dt>{t("plugins.version")}</dt>
            <dd>{plugin.version}</dd>
            <dt>{t("plugins.source")}</dt>
            <dd>{plugin.source}</dd>
            <dt>{t("plugins.reaches")}</dt>
            <dd>{plugin.network?.length ? plugin.network.join(", ") : t("plugins.noHosts")}</dd>
            {plugin.programs?.length ? (
              <>
                <dt>{t("plugins.runs")}</dt>
                <dd>{plugin.programs.join(", ")}</dd>
              </>
            ) : null}
            {plugin.ui ? (
              <>
                <dt>{t("plugins.panel")}</dt>
                <dd>{t("plugins.panelHint")}</dd>
              </>
            ) : null}
            {plugin.templates?.length ? (
              <>
                <dt>{t("plugins.templates")}</dt>
                <dd>{plugin.templates.map((template) => template.title).join(", ")}</dd>
              </>
            ) : null}
          </dl>
        </aside>
      </div>
      {confirmDialog}
    </div>
  );
}

/** A key: set or not; typed here and kept by the engine, never shown again. */
function KeyField({ plugin, name, note, set, local, onChanged }: { plugin: string; name: string; note: string; set: boolean; local: boolean; onChanged: () => Promise<void> }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const save = async (next: string) => {
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("plugin_config", { plugin, key: name, value: next });
      setValue("");
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(false);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) void save(value.trim());
  };
  const state = set ? t("plugins.keySet") : t("plugins.keyNotSet");
  if (!local)
    return (
      <dl className="plugin-props">
        <dt className="plugins-mono">{name}</dt>
        <dd>{state}</dd>
      </dl>
    );
  return (
    <form className="plugin-key" onSubmit={submit}>
      <Field label={`${name} · ${state}`} hint={note} error={failed}>
        {(field) => (
          <div className="plugin-key-row">
            <Input
              {...field}
              type="password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={set ? t("plugins.keyReplace") : t("plugins.keyPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
            <Button type="submit" disabled={busy || !value.trim()}>
              {t("plugins.save")}
            </Button>
            {set ? (
              <Button variant="ghost" disabled={busy} onClick={() => void save("")}>
                {t("plugins.clearKey")}
              </Button>
            ) : null}
          </div>
        )}
      </Field>
    </form>
  );
}

/** Add a plugin: where it comes from, then what it would reach and keep, then install. */
function AddPlugin({ onClose, onAdded }: { onClose: () => void; onAdded: (name: string) => Promise<void> }) {
  const [source, setSource] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const review = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("plugin_add", { source: source.trim() });
    } catch (cause) {
      if (cause instanceof ConfirmRequired) setPreview(cause.confirm.data as Preview);
      else setFailed(failure(cause));
    }
    setBusy(false);
  };
  const install = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      const added = (await engine.run("plugin_add", { source: source.trim() }, { yes: true })).data as { name: string };
      await onAdded(added.name);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  const spinner = busy ? <Spinner size="md" aria-hidden="true" /> : undefined;
  const keys = Object.entries(preview?.keyNotes ?? {});
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={preview ? `${preview.name} ${preview.version}` : t("plugins.addTitle")}
      description={preview ? preview.description : t("plugins.addDescription")}
      footer={
        <>
          <Button variant="ghost" onClick={preview ? () => (setPreview(undefined), setFailed(undefined)) : onClose}>
            {preview ? t("plugins.back") : t("common.cancel")}
          </Button>
          {preview ? (
            <Button variant="primary" disabled={busy} icon={spinner} onClick={() => void install()}>
              {preview.replaces ? t("plugins.replace", { version: preview.replaces }) : t("plugins.install")}
            </Button>
          ) : (
            <Button variant="primary" type="submit" form="add-plugin" disabled={busy || !source.trim()} icon={spinner}>
              {t("plugins.review")}
            </Button>
          )}
        </>
      }
    >
      {preview ? (
        <div className="plugin-add-review">
          <dl className="plugin-props">
            <dt>{t("plugins.source")}</dt>
            <dd>{preview.source}</dd>
            <dt>{t("plugins.reaches")}</dt>
            <dd>{preview.network.length ? preview.network.join(", ") : t("plugins.noHosts")}</dd>
            {preview.programs?.length ? (
              <>
                <dt>{t("plugins.runs")}</dt>
                <dd>{preview.programs.join(", ")}</dd>
              </>
            ) : null}
            <dt>{t("plugins.keys")}</dt>
            <dd>{keys.length ? keys.map(([key, about]) => <div key={key}><span className="plugins-mono">{key}</span> · {about}</div>) : t("plugins.noKeys")}</dd>
            {preview.templates?.length ? (
              <>
                <dt>{t("plugins.templates")}</dt>
                <dd>{preview.templates.map((template) => template.title).join(", ")}</dd>
              </>
            ) : null}
          </dl>
          <p className="plugins-note">{preview.code ? t("plugins.codeWarning") : t("plugins.noCode")}</p>
          {failed ? <Alert tone="danger" title={failed} /> : null}
        </div>
      ) : (
        <form id="add-plugin" onSubmit={(event) => void review(event)}>
          <Field label={t("plugins.sourceLabel")} error={failed}>
            {(field) => <Input {...field} autoFocus value={source} onChange={(event) => setSource(event.target.value)} placeholder={t("plugins.sourcePlaceholder")} spellCheck={false} />}
          </Field>
        </form>
      )}
    </Dialog>
  );
}
