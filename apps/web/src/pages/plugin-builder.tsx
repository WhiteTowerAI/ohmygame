// A plugin project's Plugin panel, as OhMyGame's Plugin Builder overview (plugin-builder.tsx): the plugin its agent
// writes in plugin/, with Check (`omg plugin check`), Use (`omg plugin dev`: linked, it loads again on every save)
// and Publish (`omg plugin publish`, from the person's GitHub). Once in use its commands can be tried with a form made
// from their input schema, and its pages show as they will in the app. What it asks for is listed beside them.
import type { EntryDescriptor } from "@omg/protocol";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../clipboard.ts";
import { isLocal, onNewEvents, onResync, pluginTitle, type projectClient } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { CircleCheck, ExternalLink, MoreHorizontal, Play, Spinner, Terminal, Upload, X } from "../icons.ts";
import type { PagePlace } from "../plugin-pages.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { refreshProjects } from "../shell.tsx";
import { Alert, Avatar, Button, Checkbox, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SegmentedControl, Select, Textarea, useConfirm, type MenuEntry } from "../ui/index.ts";
import { PluginLogsDialog } from "./plugin-dialogs.tsx";
import { AsksList, KeyField, keyNote, PluginOptions, PluginProcessesSection, TryProject, type Used, usedCommands, usesAi } from "./plugins.tsx";
import { createCoalescedLoader, shouldReloadPluginBuilder } from "./project-refresh.ts";

type Client = ReturnType<typeof projectClient>;

export interface ValidProjectPlugin {
  folder: string;
  relative: string;
  problem?: undefined;
  name: string;
  displayName?: Words;
  version: string;
  description: Words;
  icon?: string;
  keys?: Record<string, boolean>;
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
  keyHosts: Record<string, string[]>;
  uses: Used[];
  programs: string[];
  pages: { id: string; place: PagePlace; title?: Words }[];
  linked: boolean;
  scope?: "studio" | "global";
  ai?: true;
  installedFrom?: string;
  entries: string[];
  problems: string[];
  errorCount?: number;
}

/** What `project_plugin` says about the project's plugin. */
export type ProjectPlugin = { folder: string; relative: string; problem: string } | ValidProjectPlugin;

export interface ProjectPluginState {
  plugin: ProjectPlugin | null | undefined;
  commands: EntryDescriptor[];
  lastKnownName?: string;
  linking: boolean;
  failed?: string;
  reload: () => Promise<ProjectPlugin | null | undefined>;
  link: (scope?: "studio" | "global") => Promise<void>;
}

const STARTERS = ["panel", "globalPanel", "command", "skill", "template"] as const;

type Schema = { type?: string | string[]; enum?: unknown[]; description?: string; default?: unknown; properties?: Record<string, Schema>; required?: string[] };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** Live `project_plugin` + own catalog commands state shared across the project workspace Dock and PluginBuilder. */
export function useProjectPlugin(client: Client, root: string, initialName?: string): ProjectPluginState {
  const [plugin, setPlugin] = useState<ProjectPlugin | null>();
  const [commands, setCommands] = useState<EntryDescriptor[]>([]);
  const [lastKnownName, setLastKnownName] = useState<string | undefined>(initialName);
  const [linking, setLinking] = useState(false);
  const [failed, setFailed] = useState<string>();
  const loadSeq = useRef(0);
  const lastSignature = useRef<string | undefined>(undefined);
  const pluginRef = useRef<ProjectPlugin | null | undefined>(undefined);
  pluginRef.current = plugin;
  const lastKnownNameRef = useRef<string | undefined>(initialName);
  lastKnownNameRef.current = lastKnownName;

  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const found = ((await client.run("project_plugin", {})).data as { plugin: ProjectPlugin | null }).plugin;
      const nextCommands =
        found && found.problem === undefined && found.linked
          ? (await client.catalog()).entries.filter((entry) => found.entries.includes(entry.name))
          : [];
      if (seq !== loadSeq.current) return undefined;
      setPlugin(found);
      setCommands(nextCommands);
      setFailed(undefined);
      if (found && found.problem === undefined) {
        setLastKnownName(found.name);
        const signature = `${found.name}\0${JSON.stringify(found.displayName ?? "")}\0${JSON.stringify(found.description)}\0${found.icon ?? ""}`;
        if (lastSignature.current !== undefined && lastSignature.current !== signature) {
          void refreshProjects();
        }
        lastSignature.current = signature;
      }
      return found;
    } catch (cause) {
      if (seq === loadSeq.current) setFailed(failure(cause));
      return undefined;
    }
  }, [client]);

  const coalescedReload = useMemo(
    () =>
      createCoalescedLoader(async () => {
        await reload();
      }),
    [reload],
  );
  useEffect(() => () => coalescedReload.dispose(), [coalescedReload]);

  useEffect(() => {
    lastSignature.current = undefined;
    setPlugin(undefined);
    setCommands([]);
    setLastKnownName(initialName);
    setFailed(undefined);
    void coalescedReload.trigger();
  }, [coalescedReload, root]);

  const noPlugin = plugin === null;
  useEffect(() => {
    if (noPlugin) return;
    const stopEvents = onNewEvents((event) => {
      if (event.type === "plugin.changed") {
        const current = pluginRef.current;
        const data = event.data as { name?: string; startup?: boolean; installed?: boolean };
        const currentName = current && current.problem === undefined ? current.name : undefined;
        if (shouldReloadPluginBuilder(data, currentName, lastKnownNameRef.current, !current || current.problem !== undefined)) {
          void coalescedReload.trigger();
        }
      } else if (event.type === "chat.status") {
        const data = event.data as { project?: string; status?: string };
        if (data.project === root && data.status === "idle") void coalescedReload.trigger();
      }
    });
    const stopResync = onResync(() => {
      void coalescedReload.trigger();
    });
    return () => {
      stopEvents();
      stopResync();
    };
  }, [noPlugin, coalescedReload, root]);

  useEffect(() => {
    if (!plugin || plugin.problem !== undefined) return;
    const onLog = (event: Event) => {
      const detail = (event as CustomEvent<{ plugin?: string }>).detail;
      if (!detail?.plugin || detail.plugin === plugin.name) void coalescedReload.trigger();
    };
    addEventListener("omg-plugin-logs", onLog);
    return () => removeEventListener("omg-plugin-logs", onLog);
  }, [plugin, coalescedReload]);

  const link = useCallback(
    async (scope: "studio" | "global" = "studio") => {
      if (!plugin || plugin.problem !== undefined || linking) return;
      setLinking(true);
      setFailed(undefined);
      try {
        await client.run("plugin_dev", { folder: plugin.folder, ...(scope === "studio" ? { studio: true } : {}) }, { yes: true });
        await reload();
      } catch (cause) {
        const message = failure(cause);
        setFailed(message);
        throw new Error(message);
      } finally {
        setLinking(false);
      }
    },
    [client, linking, plugin, reload],
  );

  return { plugin, commands, lastKnownName, linking, failed, reload, link };
}

export function PluginBuilder({
  client,
  state,
  onOpenPage,
  onPrompt,
}: {
  client: Client;
  state: ProjectPluginState;
  onOpenPage?: (pageId: string) => void;
  onPrompt?: (prompt: string) => void;
}) {
  const { plugin, commands, linking, failed: loadFailed, reload: load, link } = state;
  const [busy, setBusy] = useState<"check" | "stop">();
  const [checked, setChecked] = useState<{ ok: boolean; text: string }>();
  const [actionFailed, setFailed] = useState<string>();
  const [publishing, setPublishing] = useState(false);
  const [trying, setTrying] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const failed = actionFailed ?? loadFailed;
  const working = Boolean(busy) || linking;

  if (plugin === undefined) return failed ? <Empty fill tone="error" title={t("pluginBuilder.noPlugin")} description={failed} /> : <Loading />;
  if (plugin === null)
    return (
      <Empty
        fill
        title={t("pluginBuilder.noPlugin")}
        description={t("pluginBuilder.noPluginHint")}
        action={
          onPrompt ? (
            <div className="plugin-builder-starters">
              {STARTERS.map((kind) => (
                <Button key={kind} size="sm" variant="secondary" onClick={() => onPrompt(t(`pluginBuilder.starters.${kind}.prompt`))}>
                  {t(`pluginBuilder.starters.${kind}.label`)}
                </Button>
              ))}
            </div>
          ) : undefined
        }
      />
    );
  if (plugin.problem !== undefined) return <Empty fill tone="error" title={t("pluginBuilder.broken", { folder: plugin.relative })} description={plugin.problem} />;

  const title = pluginTitle(plugin);
  const pages = plugin.pages;

  const check = async () => {
    setBusy("check");
    setFailed(undefined);
    try {
      const result = await client.run("plugin_check", { folder: plugin.folder });
      // What to run next is what this panel's buttons do.
      setChecked({ ok: true, text: result.text.split("\n").filter((line) => !line.startsWith("Next:")).join("\n") });
    } catch (cause) {
      setChecked({ ok: false, text: failure(cause).split("\n").filter((line) => !line.startsWith("Next:")).join("\n") });
    }
    setBusy(undefined);
  };
  const useScope = async (scope: "studio" | "global") => {
    setFailed(undefined);
    await link(scope).catch(() => {});
  };
  const studioOnly = plugin.linked && plugin.scope === "studio";
  const globallyEnabled = plugin.linked && plugin.scope !== "studio";
  const stopUsing = async () => {
    setBusy("stop");
    setFailed(undefined);
    try {
      // Unlink the dev symlink while preserving saved keys and plugin data.
      await client.run("plugin_remove", { name: plugin.name, keepData: true }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setBusy(undefined);
  };
  const errorCount = plugin.errorCount ?? 0;
  const local = isLocal();
  const keys = Object.keys(plugin.keys ?? plugin.keyNotes);
  const hasOptions = usesAi(plugin.uses) || Boolean(plugin.ai) || plugin.programs.length > 0;
  const refreshState = async () => {
    await load();
  };

  const pluginScope: "studio" | "global" | "off" = globallyEnabled ? "global" : studioOnly ? "studio" : "off";
  const moreItems: MenuEntry[] = [
    ...(plugin.linked ? [{ label: t("plugins.viewLogs"), icon: <Terminal size="sm" />, onSelect: () => setLogsOpen(true) }] : []),
    ...(globallyEnabled ? [{ label: t("pluginBuilder.tryInProject"), icon: <Play size="sm" />, onSelect: () => setTrying(true) }] : []),
  ];

  return (
    <div className="plugin-builder scroll-on-hover">
      <div className="plugin-page">
        <header className="plugin-head">
          <PluginTile slug={plugin.name} name={title} icon={plugin.icon} size="lg" />
          <div>
            <h1>
              <span>{title}</span>
              <span className="plugins-mono plugin-builder-version">v{plugin.version}</span>
            </h1>
            <p>{wordsIn(plugin.description)}</p>
          </div>
          <div className="plugin-head-actions">
            <Button icon={busy === "check" ? <Spinner size="sm" /> : <CircleCheck size="sm" />} disabled={working} onClick={() => void check()}>
              {t("pluginBuilder.check")}
            </Button>
            <Button variant="primary" icon={<Upload size="sm" />} disabled={working} onClick={() => setPublishing(true)}>
              {t("pluginBuilder.publish")}
            </Button>
            {plugin.linked && errorCount > 0 ? (
              <Button size="sm" variant="ghost" className="plugin-error-button" icon={<Terminal size="sm" />} disabled={working} onClick={() => setLogsOpen(true)}>
                {t("plugins.logsCount", { count: errorCount })}
              </Button>
            ) : null}
            {moreItems.length ? (
              <DropdownMenu
                placement="bottom-end"
                items={moreItems}
                trigger={(props) => (
                  <IconButton {...props} label={t("pluginBuilder.more")} disabled={working}>
                    <MoreHorizontal size="md" />
                  </IconButton>
                )}
              />
            ) : null}
          </div>
        </header>

        {failed ? <Alert tone="danger" title={failed} /> : null}
        {checked ? (
          <Alert
            tone={checked.ok ? "success" : "danger"}
            title={checked.ok ? t("pluginBuilder.checkPassed") : t("pluginBuilder.checkFailed")}
            action={
              <IconButton size="sm" label={t("common.close")} onClick={() => setChecked(undefined)}>
                <X size="xs" />
              </IconButton>
            }
          >
            <pre className="plugin-builder-output">{checked.text}</pre>
          </Alert>
        ) : null}
        {plugin.problems.length ? (
          <Alert tone="danger" title={t("pluginBuilder.problems")}>
            {plugin.problems.join("\n")}
          </Alert>
        ) : null}
        {!plugin.linked && plugin.installedFrom ? (
          <Alert tone="info" title={t("pluginBuilder.replaces", { name: plugin.name, source: plugin.installedFrom })} />
        ) : null}

        <div className="plugin-layout">
          <div className="plugin-main">
            {plugin.linked ? <PluginProcessesSection plugin={plugin.name} local={local} /> : null}

            {plugin.linked && (commands.length || !pages.length) ? (
              <section className="plugins-section" aria-label={t("pluginBuilder.commands")}>
                <h2>{t("pluginBuilder.commands")}</h2>
                {commands.length ? (
                  <ul className="plugin-builder-commands">
                    {commands.map((entry) => (
                      <TryCommand key={entry.name} client={client} entry={entry} />
                    ))}
                  </ul>
                ) : (
                  <p className="plugins-note">{t("pluginBuilder.noCommands")}</p>
                )}
              </section>
            ) : null}

            {pages.length ? (
              <section className="plugins-section" aria-label={t("pluginBuilder.pages")}>
                <h2>{t("pluginBuilder.pages")}</h2>
                <ul className="plugin-builder-commands plugin-builder-pages">
                  {pages.map((each) => {
                    const pageLabel = each.title ? wordsIn(each.title) : title;
                    return (
                      <li key={each.id} className="plugin-builder-command">
                        <div className="plugin-builder-command-head">
                          <span className="plugin-builder-command-text">
                            <span className="plugin-builder-page-title">
                              <strong>{pageLabel}</strong>
                              <span className="plugin-mark-quiet">{t(`plugins.place.${each.place}`)}</span>
                            </span>
                            <code>{each.id}</code>
                          </span>
                          {onOpenPage ? (
                            <Button size="sm" variant="ghost" icon={<ExternalLink size="sm" />} onClick={() => onOpenPage(each.id)}>
                              {t("pluginBuilder.openPreview")}
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            {plugin.linked && (keys.length > 0 || hasOptions) ? (
              <div className="plugin-settings">
                {keys.length ? (
                  <section className="plugins-section" aria-label={t("plugins.keys")}>
                    <h2>{t("plugins.keys")}</h2>
                    {keys.map((key) => (
                      <KeyField key={key} plugin={plugin.name} name={key} title={plugin.keyTitles?.[key] ? wordsIn(plugin.keyTitles[key]) : undefined} note={keyNote(plugin, key)} set={Boolean(plugin.keys?.[key])} local={local} onChanged={refreshState} />
                    ))}
                    <p className="plugins-note">{t("plugins.keyKept")}</p>
                  </section>
                ) : null}
                {hasOptions ? <PluginOptions plugin={plugin} local={local} onChanged={refreshState} /> : null}
              </div>
            ) : null}
          </div>

          <aside className="plugin-side" aria-label={t("plugins.information")}>
            <div className="skill-mode-field">
              <span className="skill-mode-label">{t("pluginBuilder.scopeLabel")}</span>
              <SegmentedControl<"studio" | "global" | "off">
                size="sm"
                label={t("pluginBuilder.scopeLabel")}
                value={pluginScope}
                onChange={(next) => {
                  if (working || next === pluginScope) return;
                  if (next === "off") void stopUsing();
                  else void useScope(next);
                }}
                options={[
                  { value: "studio", label: t("pluginBuilder.scopeStudio"), disabled: working },
                  { value: "global", label: t("pluginBuilder.scopeGlobal"), disabled: working },
                  { value: "off", label: t("pluginBuilder.scopeOff"), disabled: working },
                ]}
              />
              <span className="skill-mode-hint">
                {t(pluginScope === "global" ? "pluginBuilder.scopeGlobalHint" : pluginScope === "studio" ? "pluginBuilder.scopeStudioHint" : "pluginBuilder.scopeOffHint")}
              </span>
            </div>
            <AsksList code={plugin.entries.length > 0} programs={plugin.programs} uses={usedCommands(plugin.uses)} ai={usesAi(plugin.uses)} />
            {!plugin.linked && Object.keys(plugin.keyNotes).length ? (
              <section className="plugins-section" aria-label={t("plugins.keys")}>
                <h2>{t("plugins.keys")}</h2>
                <dl className="plugin-props">
                  {Object.keys(plugin.keyNotes).map((key) => (
                    <Fragment key={key}>
                      <dt className="plugins-mono">{key}</dt>
                      <dd>{keyNote(plugin, key)}</dd>
                    </Fragment>
                  ))}
                </dl>
              </section>
            ) : null}
            <dl className="plugin-props">
              <dt>{t("plugins.source")}</dt>
              <dd className="plugins-mono">{plugin.relative}/</dd>
            </dl>
          </aside>
        </div>
      </div>
      {publishing ? <PublishPlugin client={client} plugin={plugin} onClose={() => setPublishing(false)} /> : null}
      {trying ? (
        <TryProject
          label={t("plugins.tryName", { name: title })}
          description={t("plugins.promptAdded")}
          words={t("pluginBuilder.tryPrompt", { name: title })}
          query={{ try: t("pluginBuilder.tryPrompt", { name: title }) }}
          onClose={() => setTrying(false)}
        />
      ) : null}
      {logsOpen ? (
        <PluginLogsDialog
          plugin={plugin.name}
          title={title}
          onClose={() => setLogsOpen(false)}
          onFixWithAi={onPrompt}
          onChanged={() => void load()}
        />
      ) : null}
    </div>
  );
}

/** A command, and a form made from its input schema to run it with; what it answers shows under it. */
function TryCommand({ client, entry }: { client: Client; entry: EntryDescriptor }) {
  const schema = entry.input as Schema;
  const fields = Object.entries(schema.properties ?? {});
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(fields.map(([key, field]) => [key, field.default ?? (kindOf(field) === "json" ? "" : kindOf(field) === "boolean" ? false : "")])));
  const [running, setRunning] = useState(false);
  const [answer, setAnswer] = useState<{ ok: boolean; text: string }>();
  const [confirm, confirmDialog] = useConfirm();
  const command = entry.command.join(" ");

  const run = async () => {
    const input: Record<string, unknown> = {};
    for (const [key, field] of fields) {
      const value = values[key];
      if (value === "" || value === undefined) continue;
      const kind = kindOf(field);
      if (kind === "json") {
        try {
          input[key] = JSON.parse(String(value));
        } catch {
          return setAnswer({ ok: false, text: t("pluginBuilder.notJson", { name: key }) });
        }
      } else input[key] = kind === "number" ? Number(value) : value;
    }
    if (entry.risk !== "read" && !(await confirm({ title: t("pluginBuilder.runTitle", { command }), description: entry.risk === "write" ? t("pluginBuilder.runWrites") : t("pluginBuilder.runSpends"), confirmLabel: t("pluginBuilder.run") }))) return;
    setRunning(true);
    try {
      setAnswer({ ok: true, text: (await client.run(entry.name, input, { yes: true })).text });
    } catch (cause) {
      setAnswer({ ok: false, text: failure(cause) });
    }
    setRunning(false);
  };

  return (
    <li className="plugin-builder-command">
      <div className="plugin-builder-command-head">
        <span className="plugin-builder-command-text">
          <code>omg {command}</code>
          <span>{entry.summary}</span>
        </span>
        <Button size="sm" variant="ghost" icon={<Play size="sm" />} aria-expanded={open} onClick={() => setOpen((now) => !now)}>
          {t("pluginBuilder.tryIt")}
        </Button>
      </div>
      {open ? (
        <form
          className="plugin-builder-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          {fields.map(([key, field]) => {
            const kind = kindOf(field);
            const set = (value: unknown) => setValues((now) => ({ ...now, [key]: value }));
            if (kind === "boolean") return <Checkbox key={key} checked={values[key] === true} label={key} description={field.description} onChange={set} />;
            if (kind === "enum")
              return (
                <Field key={key} label={key} hint={field.description}>
                  {(props) => <Select id={props.id} label={key} value={String(values[key] ?? "") || undefined} options={(field.enum ?? []).map((option) => ({ value: String(option), label: String(option) }))} onChange={set} />}
                </Field>
              );
            return (
              <Field key={key} label={kind === "json" ? t("pluginBuilder.json", { name: key }) : key} hint={field.description}>
                {(props) =>
                  kind === "json" ? (
                    <Textarea {...props} rows={3} value={String(values[key] ?? "")} onChange={(event) => set(event.target.value)} />
                  ) : (
                    <Input {...props} type={kind === "number" ? "number" : "text"} required={schema.required?.includes(key)} value={String(values[key] ?? "")} onChange={(event) => set(event.target.value)} />
                  )
                }
              </Field>
            );
          })}
          <div className="plugin-builder-form-actions">
            <Button type="submit" variant="primary" size="sm" disabled={running} icon={running ? <Spinner size="sm" /> : undefined}>
              {t("pluginBuilder.run")}
            </Button>
          </div>
          {answer ? (
            <div className={`plugin-builder-answer${answer.ok ? "" : " is-failed"}`} role="status">
              <span>{t("pluginBuilder.result")}</span>
              <pre className="plugin-builder-output">{answer.text}</pre>
            </div>
          ) : null}
        </form>
      ) : null}
      {confirmDialog}
    </li>
  );
}

/** How a property is filled in: text, a number, a switch, one of its values, or JSON for the rest. */
function kindOf(field: Schema): "text" | "number" | "boolean" | "enum" | "json" {
  if (Array.isArray(field.enum) && field.enum.length) return "enum";
  const type = Array.isArray(field.type) ? field.type.find((each) => each !== "null") : field.type;
  if (type === "string") return "text";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  return "json";
}

interface Account {
  login?: string;
  signIn?: { code: string; url: string };
  problem?: string;
}

/** Publishing to GitHub, as Skills publish: sign in with a code, then the repository and the release. */
function PublishPlugin({ client, plugin, onClose }: { client: Client; plugin: ValidProjectPlugin; onClose: () => void }) {
  const [account, setAccount] = useState<Account>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [published, setPublished] = useState<{ id: string; release: string }>();
  const waiting = Boolean(account?.signIn);
  const read = () =>
    client.run("github_status", {}).then((result) => {
      const next = result.data as Account;
      setAccount(next);
      if (next.login) setFailed(undefined);
      return next;
    });
  useEffect(() => {
    read().catch((cause: unknown) => setFailed(failure(cause)));
  }, []);
  // The engine hears from GitHub when the code is entered; until then, ask it again.
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => void read().catch((cause: unknown) => setFailed(failure(cause))), 2000);
    return () => window.clearInterval(timer);
  }, [waiting]);
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailed(undefined);
    try {
      await action();
    } catch (cause) {
      setFailed(failure(cause));
      if ((cause as { body?: { code?: string } }).body?.code === "auth_required") await read().catch(() => {});
    }
    setBusy(false);
  };
  const openGitHub = (signIn: NonNullable<Account["signIn"]>) => {
    void copyText(signIn.code);
    window.open(signIn.url, "_blank", "noopener");
  };
  const signOut = () =>
    act(async () => {
      await client.run("github_logout", {});
      await read();
    });
  const login = account?.login;
  const footer = published ? (
    <>
      <Button icon={<ExternalLink size="sm" />} onClick={() => window.open(published.release, "_blank", "noopener")}>
        {t("skillPublish.openRelease")}
      </Button>
      <Button variant="primary" onClick={onClose}>
        {t("skillPublish.done")}
      </Button>
    </>
  ) : (
    <>
      <Button variant="ghost" disabled={busy} onClick={onClose}>
        {t("common.cancel")}
      </Button>
      {login ? (
        <Button variant="primary" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void act(async () => setPublished((await client.run("plugin_publish", { folder: plugin.folder }, { yes: true })).data as { id: string; release: string }))}>
          {busy ? t("skillPublish.publishing") : t("skillPublish.publish")}
        </Button>
      ) : account?.signIn ? (
        <Button variant="primary" icon={<ExternalLink size="sm" />} onClick={() => openGitHub(account.signIn!)}>
          {t("skillPublish.openGitHub")}
        </Button>
      ) : account ? (
        <Button
          variant="primary"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              const next = (await client.run("github_login", { background: true })).data as Account;
              setAccount(next);
              if (next.signIn) openGitHub(next.signIn);
            })
          }
        >
          {t("skillPublish.signIn")}
        </Button>
      ) : null}
    </>
  );
  return (
    <Dialog open size="sm" title={t("pluginBuilder.publishTitle")} onClose={() => !busy && onClose()} footer={footer}>
      <div className="plugin-publish">
        {published ? (
          <div className="plugin-publish-done">
            <CircleCheck size="lg" className="skill-publish-done-icon" />
            <strong>{t("pluginBuilder.published", { name: pluginTitle(plugin), version: plugin.version })}</strong>
            <p>{t("pluginBuilder.publishedHint", { id: published.id })}</p>
          </div>
        ) : !account ? (
          failed ? null : (
            <p role="status" className="plugin-publish-note">
              <Spinner size="sm" />
            </p>
          )
        ) : account.signIn ? (
          <div className="plugin-publish-code">
            <p>{t("skillPublish.enterCode")}</p>
            <div className="settings-device-code">{account.signIn.code}</div>
            <p role="status" className="plugin-publish-note">
              <Spinner size="sm" /> {t("skillPublish.waiting")}
            </p>
          </div>
        ) : login ? (
          <>
            <div className="plugin-publish-account">
              <Avatar name={login} size={28} />
              <span className="plugin-publish-login">{login}</span>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void signOut()}>
                {t("skillPublish.signOut")}
              </Button>
            </div>
            <dl className="plugin-publish-facts">
              <div>
                <dt>{t("skillPublish.repository")}</dt>
                <dd>
                  github.com/{login}/{plugin.name}
                </dd>
              </div>
            </dl>
            <p className="plugin-publish-note">{t("pluginBuilder.summary", { version: plugin.version })}</p>
          </>
        ) : (
          <div className="plugin-publish-intro">
            <p>{t("pluginBuilder.signInHint")}</p>
            <p className="plugin-publish-note">{t("skillPublish.signInNote")}</p>
          </div>
        )}
        {(failed ?? account?.problem) ? <Alert tone="danger" title={failed ?? account?.problem} /> : null}
      </div>
    </Dialog>
  );
}
