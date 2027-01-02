// A plugin project's Plugin panel, as OhMyGame's Plugin Builder overview (plugin-builder.tsx): the plugin its agent
// writes in plugin/, with Check (`omg plugin check`), Use (`omg plugin dev`: linked, it loads again on every save)
// and Publish (`omg plugin publish`, from the person's GitHub). Once in use its commands can be tried with a form made
// from their input schema, and its pages show as they will in the app. What it asks for is listed beside them.
import { MAX_PLUGIN_CATEGORIES, PLUGIN_CATEGORIES, PLUGIN_CATEGORY_IDS, pluginCategoryName, toggleCategoryChip, type EntryDescriptor, type PluginLabTarget } from "@omg/protocol";
import { Fragment, useEffect, useState } from "react";
import { copyText } from "../clipboard.ts";
import { isGameProject, pluginTitle, type projectClient, projectDisplayName, useCanManageHost } from "../engine.ts";
import { t, wordsIn } from "../i18n.ts";
import { ChevronDown, CircleCheck, ExternalLink, MoreHorizontal, Play, RefreshCw, Sparkles, Spinner, Terminal, Upload, X } from "../icons.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { useProjects } from "../shell.tsx";
import { Alert, Avatar, Button, Checkbox, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SegmentedControl, Select, Textarea, useConfirm, type MenuEntry } from "../ui/index.ts";
import { PluginLogsDialog } from "./plugin-dialogs.tsx";
import { PluginEndpointsSection } from "./plugin-endpoints.tsx";
import { AsksList, KeyField, keyNote, PluginOptions, PluginProcessesSection, TryProject, usedCommands, usesAi } from "./plugin-shared.tsx";
import { StarPromptInline } from "./star-cap.tsx";
import { type ProjectPluginState, type ValidProjectPlugin } from "./studio-hooks.ts";

type Client = ReturnType<typeof projectClient>;

const STARTERS = ["panel", "globalPanel", "command", "skill", "template"] as const;

type Schema = { type?: string | string[]; enum?: unknown[]; description?: string; default?: unknown; properties?: Record<string, Schema>; required?: string[] };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

const KNOWN_PLUGIN_CATEGORY_IDS = new Set<string>(PLUGIN_CATEGORY_IDS);

/** Resolves Discover category chips and publish override for a Plugin Studio project (1–3 canonical categories, primary first). */
export function resolvePluginPublishCategories({
  manifestCategories,
  customCategories,
}: {
  manifestCategories?: readonly string[];
  /** Explicit user selection after clicking category chips; undefined inherits from omg-plugin.json. */
  customCategories?: readonly string[];
}): {
  selected: string[];
  /** Categories to pass to `plugin_publish` when customized or when manifest categories need canonical sanitization. */
  override?: string[];
  /** True when 1–3 valid Discover categories are selected. */
  valid: boolean;
} {
  const raw = manifestCategories ?? [];
  const selected: string[] = [];
  for (const id of customCategories ?? raw) {
    if (KNOWN_PLUGIN_CATEGORY_IDS.has(id) && !selected.includes(id) && selected.length < MAX_PLUGIN_CATEGORIES) selected.push(id);
  }
  const valid = selected.length > 0;
  const manifestDirty = raw.length !== selected.length || raw.some((id, idx) => id !== selected[idx]);
  const override = valid && (customCategories !== undefined || manifestDirty) ? selected : undefined;
  return { selected, override, valid };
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
  const { plugin, target, commands, linking, failed: loadFailed, reload: load, link } = state;
  const local = useCanManageHost();
  const [busy, setBusy] = useState<"check" | "stop" | "lab">();
  const [checked, setChecked] = useState<{ ok: boolean; text: string }>();
  const [actionFailed, setFailed] = useState<string>();
  const [publishing, setPublishing] = useState(false);
  const [trying, setTrying] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [copyProjectOpen, setCopyProjectOpen] = useState(false);
  const projects = useProjects();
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
  if (plugin.problem !== undefined)
    return (
      <Empty
        fill
        tone="error"
        title={t("pluginBuilder.broken", { folder: plugin.relative })}
        description={plugin.problem}
        action={
          onPrompt ? (
            <Button variant="primary" icon={<Sparkles size="sm" />} onClick={() => onPrompt(t("pluginBuilder.fixPrompt", { folder: plugin.relative, details: plugin.problem }))}>
              {t("pluginBuilder.fixWithAi")}
            </Button>
          ) : undefined
        }
      />
    );

  const title = pluginTitle(plugin);
  const pages = plugin.pages;
  const categoryLabels = (plugin.categories ?? []).map((id) => {
    const name = pluginCategoryName(id);
    return name ? wordsIn(name) : id;
  });
  const warnings = plugin.warnings ?? [];
  const askAiToFix = (details: string) => onPrompt?.(t("pluginBuilder.fixPrompt", { folder: plugin.relative, details }));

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
  const keys = Object.keys(plugin.keys ?? plugin.keyNotes);
  const hasEndpoints = Boolean(plugin.endpointsSpec);
  const hasOptions = usesAi(plugin.uses) || Boolean(plugin.ai) || plugin.programs.length > 0;
  const refreshState = async () => {
    await load();
  };
  const runLab = async (input: { action: "reset"; fixture: "sample" | "empty" } | { action: "copy"; project: string }) => {
    setBusy("lab");
    setFailed(undefined);
    try {
      await client.run("plugin_lab", input, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setBusy(undefined);
    }
  };
  const targetLabel = (lab: PluginLabTarget | undefined) => {
    if (!lab || lab.mode === "fixture") return t("pluginBuilder.labSample");
    if (lab.mode === "empty") return t("pluginBuilder.labEmpty");
    const folderName = lab.source?.split(/[\\/]/).filter(Boolean).pop() ?? "project";
    return t("pluginBuilder.labCopyOf", { name: folderName });
  };
  const gameProjects = (projects ?? []).filter((project) => !project.missing && isGameProject(project));
  const labItems: MenuEntry[] = [
    {
      label: t("pluginBuilder.labSample"),
      checked: !target || target.mode === "fixture",
      radio: true,
      onSelect: () => void runLab({ action: "reset", fixture: "sample" }),
    },
    {
      label: t("pluginBuilder.labEmpty"),
      checked: target?.mode === "empty",
      radio: true,
      onSelect: () => void runLab({ action: "reset", fixture: "empty" }),
    },
    ...(gameProjects.length
      ? [
          {
            label: t("pluginBuilder.labCopyFrom"),
            onSelect: () => setCopyProjectOpen(true),
          },
        ]
      : []),
  ];

  const pluginScope: "studio" | "global" | "off" = globallyEnabled ? "global" : studioOnly ? "studio" : "off";
  const moreItems: MenuEntry[] = [
    ...(plugin.linked ? [{ label: t("plugins.viewLogs"), icon: <Terminal size="sm" />, onSelect: () => setLogsOpen(true) }] : []),
    ...(globallyEnabled ? [{ label: t("pluginBuilder.tryInProject"), icon: <Play size="sm" />, onSelect: () => setTrying(true) }] : []),
  ];

  return (
    <div className="plugin-builder">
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
              <>
                {!checked.ok && onPrompt ? (
                  <Button size="sm" variant="secondary" onClick={() => askAiToFix(checked.text)}>
                    {t("pluginBuilder.fixWithAi")}
                  </Button>
                ) : null}
                <IconButton size="sm" label={t("common.close")} onClick={() => setChecked(undefined)}>
                  <X size="xs" />
                </IconButton>
              </>
            }
          >
            <pre className="plugin-builder-output">{checked.text}</pre>
          </Alert>
        ) : null}
        {plugin.problems.length ? (
          <Alert
            tone="danger"
            title={t("pluginBuilder.problems")}
            action={
              onPrompt ? (
                <Button size="sm" variant="secondary" onClick={() => askAiToFix(plugin.problems.join("\n"))}>
                  {t("pluginBuilder.fixWithAi")}
                </Button>
              ) : undefined
            }
          >
            {plugin.problems.join("\n")}
          </Alert>
        ) : null}
        {warnings.length ? (
          <Alert
            tone="info"
            title={t("pluginBuilder.warningsFound")}
            action={
              onPrompt ? (
                <Button size="sm" variant="secondary" onClick={() => askAiToFix(warnings.join("\n"))}>
                  {t("pluginBuilder.fixWithAi")}
                </Button>
              ) : undefined
            }
          >
            {warnings.join("\n")}
          </Alert>
        ) : null}
        {!plugin.linked && plugin.installedFrom ? (
          <Alert tone="info" title={t("pluginBuilder.replaces", { name: plugin.name, source: plugin.installedFrom })} />
        ) : null}

        <div className="plugin-layout">
          <div className="plugin-main">
            {plugin.linked ? <PluginProcessesSection client={client} plugin={plugin.name} local={local} /> : null}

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

            {plugin.linked && (keys.length > 0 || hasEndpoints || hasOptions) ? (
              <div className="plugin-settings">
                {keys.length ? (
                  <section className="plugins-section" aria-label={t("plugins.keys")}>
                    <h2>{t("plugins.keys")}</h2>
                    {keys.map((key) => (
                      <KeyField key={key} client={client} plugin={plugin.name} name={key} title={plugin.keyTitles?.[key] ? wordsIn(plugin.keyTitles[key]) : undefined} note={keyNote(plugin, key)} set={Boolean(plugin.keys?.[key])} local={local} onChanged={refreshState} />
                    ))}
                    <p className="plugins-note">{t("plugins.keyKept")}</p>
                  </section>
                ) : null}
                {hasEndpoints && plugin.endpointsSpec ? (
                  <PluginEndpointsSection client={client} plugin={plugin.name} spec={plugin.endpointsSpec} endpoints={plugin.endpoints ?? []} local={local} onChanged={refreshState} />
                ) : null}
                {hasOptions ? <PluginOptions client={client} plugin={plugin} local={local} onChanged={refreshState} /> : null}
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
            {local ? (
              <div className="skill-mode-field">
                <span className="skill-mode-label">{t("pluginBuilder.labLabel")}</span>
                <div className="plugin-lab-row">
                  <DropdownMenu
                    placement="bottom-start"
                    items={labItems}
                    trigger={(props) => (
                      <Button {...props} size="sm" variant="secondary" disabled={working}>
                        {targetLabel(target)}
                        <ChevronDown size="xs" />
                      </Button>
                    )}
                  />
                  <IconButton
                    size="sm"
                    label={t("pluginBuilder.labReset")}
                    disabled={working}
                    onClick={() => void runLab({ action: "reset", fixture: target?.mode === "empty" ? "empty" : "sample" })}
                  >
                    {busy === "lab" ? <Spinner size="xs" /> : <RefreshCw size="sm" />}
                  </IconButton>
                </div>
                <span className="skill-mode-hint">
                  {t("pluginBuilder.labHint", { files: target?.files ?? 0 })}
                </span>
              </div>
            ) : null}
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
              <dt>{t("plugins.categoriesLabel")}</dt>
              <dd>{categoryLabels.length ? categoryLabels.join("\u00a0· ") : t("pluginBuilder.noCategories")}</dd>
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
          client={client}
          plugin={plugin.name}
          title={title}
          targetRoot={target?.root}
          onClose={() => setLogsOpen(false)}
          onFixWithAi={onPrompt}
          onChanged={() => void load()}
        />
      ) : null}
      {copyProjectOpen ? (
        <Dialog
          open
          size="sm"
          title={t("pluginBuilder.labCopyFrom")}
          description={t("pluginBuilder.labCopyHint")}
          onClose={() => setCopyProjectOpen(false)}
          footer={
            <Button variant="ghost" onClick={() => setCopyProjectOpen(false)}>
              {t("common.cancel")}
            </Button>
          }
        >
          <div className="plugin-try-projects">
            {gameProjects.map((project) => (
              <button
                key={project.root}
                type="button"
                className="plugin-try-project"
                onClick={() => {
                  setCopyProjectOpen(false);
                  void runLab({ action: "copy", project: project.root });
                }}
              >
                <span>{projectDisplayName(project)}</span>
              </button>
            ))}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

/** A command, and a form made from its input schema to run it with; what it answers shows under it. */
function TryCommand({ client, entry }: { client: Client; entry: EntryDescriptor }) {
  const schema = entry.input as Schema;
  const schemaKey = `${entry.name}\0${JSON.stringify(entry.input)}`;
  const fields = Object.entries(schema.properties ?? {});
  const defaults = () =>
    Object.fromEntries(fields.map(([key, field]) => [key, field.default ?? (kindOf(field) === "json" ? "" : kindOf(field) === "boolean" ? false : "")]));
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, unknown>>(defaults);
  const [running, setRunning] = useState(false);
  const [answer, setAnswer] = useState<{ ok: boolean; text: string }>();
  const [confirm, confirmDialog] = useConfirm();
  const command = entry.command.join(" ");

  useEffect(() => {
    setValues(defaults());
    setAnswer(undefined);
  }, [schemaKey]);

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
  const [customCategories, setCustomCategories] = useState<string[]>();
  const waiting = Boolean(account?.signIn);
  const resolvedCategories = resolvePluginPublishCategories({
    manifestCategories: plugin.categories,
    customCategories,
  });
  const selectedCategories = resolvedCategories.selected;
  const primaryCategory = selectedCategories[0] ? pluginCategoryName(selectedCategories[0]) : undefined;
  const toggleCategory = (id: string) => setCustomCategories(toggleCategoryChip(selectedCategories, id, MAX_PLUGIN_CATEGORIES));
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
        <Button
          variant="primary"
          disabled={busy || !resolvedCategories.valid}
          icon={busy ? <Spinner size="sm" /> : undefined}
          onClick={() =>
            void act(async () =>
              setPublished(
                (
                  await client.run(
                    "plugin_publish",
                    {
                      folder: plugin.folder,
                      ...(resolvedCategories.override ? { categories: resolvedCategories.override } : {}),
                    },
                    { yes: true },
                  )
                ).data as { id: string; release: string },
              ),
            )
          }
        >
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
            <StarPromptInline surface="plugin_publish" />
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
            <fieldset className="skill-publish-skills">
              <legend>
                {t("plugins.categoriesLabel")} ·{" "}
                {primaryCategory
                  ? t("pluginBuilder.primaryCategory", { name: wordsIn(primaryCategory), count: selectedCategories.length, max: MAX_PLUGIN_CATEGORIES })
                  : t("pluginBuilder.categoriesHint")}
              </legend>
              <div className="skills-chips" role="group" aria-label={t("plugins.categoriesLabel")}>
                {PLUGIN_CATEGORIES.map((each) => (
                  <button
                    key={each.id}
                    type="button"
                    className="skills-chip"
                    aria-pressed={selectedCategories.includes(each.id)}
                    disabled={busy || (!selectedCategories.includes(each.id) && selectedCategories.length >= MAX_PLUGIN_CATEGORIES)}
                    onClick={() => toggleCategory(each.id)}
                  >
                    {wordsIn(each.name)}
                  </button>
                ))}
              </div>
            </fieldset>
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
