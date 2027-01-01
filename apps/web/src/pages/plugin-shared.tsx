// Shared plugin/modal widgets extracted from plugins.tsx so Skills, Skill Discover, Plugin Studio, and Skill Studio
// never pull the full Plugins store & Providers chunks into their route bundles.
import { type FormEvent, type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EngineClient } from "@omg/client";
import { navigate } from "../app.tsx";
import { engine, isGameProject, onNewEvents, projectDisplayName } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { Check, ChevronLeft, ChevronRight, Code, FolderPlus, Globe2, Sparkles, Spinner, Terminal, TriangleAlert, X } from "../icons.ts";
import { type RunActivityStatus } from "../run-alerts.ts";
import { follow, ProjectCover, projectPath, useProjects } from "../shell.tsx";
import { Alert, Button, Dialog, Field, IconButton, Input, Loading, SearchInput, Switch, useModal } from "../ui/index.ts";
import { startProject } from "./new-game.tsx";
import { EditableRow, Group, Row } from "./settings-shared.tsx";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** Navigates from a Mine tab row to its Installed detail page while preserving `?tab=mine` for browser Back. */
export function followFromMine(href: string, event?: ReactMouseEvent): void {
  if (event && (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)) {
    follow(event, href);
    return;
  }
  event?.preventDefault();
  if (new URLSearchParams(location.search).get("tab") !== "mine") {
    history.replaceState(null, "", `${location.pathname}?tab=mine`);
  }
  navigate(href);
}

/** Inline run activity status shared by Skill Studio and Plugin Studio rows in Mine (matches Projects' `.project-card-activity`). */
export function StudioRunActivity({ status }: { status?: RunActivityStatus }) {
  if (!status) return null;
  if (status === "waiting") {
    return (
      <span className="project-card-activity is-waiting">
        <span className="project-status-dot is-waiting" aria-hidden="true" />
        {t("projectCard.waiting")}
      </span>
    );
  }
  if (status === "working") {
    return (
      <span className="project-card-activity">
        <Spinner size="xs" />
        {t("projectCard.working")}
      </span>
    );
  }
  return (
    <span className="project-card-activity is-unread">
      <span className="project-status-dot is-unread" aria-hidden="true" />
      {t("projectCard.unread")}
    </span>
  );
}

/** An entry a plugin calls: its command, when this engine has it. */
export interface Used {
  name: string;
  command?: string;
  /** It has the person's agent answer or work: the plugin needs their yes once. */
  ai?: true;
}

/** What a plugin's AsksList shows for the entries it calls. */
export const usedCommands = (uses: Used[] | undefined) => (uses ?? []).map((each) => (each.command ? `omg ${each.command}` : each.name));
/** It calls an entry that has the person's agent answer or work. */
export const usesAi = (uses: Used[] | undefined) => (uses ?? []).some((each) => each.ai);

/** What a key is, and the only hosts it is sent to. */
export const keyNote = (plugin: { keyNotes: Record<string, Words>; keyHosts?: Record<string, string[]> }, key: string) =>
  [plugin.keyNotes[key] ? wordsIn(plugin.keyNotes[key]) : "", plugin.keyHosts?.[key]?.length ? t("plugins.keyHosts", { hosts: plugin.keyHosts[key].join(", ") }) : ""].filter(Boolean).join(" · ");

/** One engine-managed background process (`omg plugin processes`). */
interface ManagedProcessRow {
  plugin: string;
  id: string;
  program: string;
  status: "running" | "exited";
  pid?: number;
  startedAt: string;
  exitedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  stopped?: boolean;
  project?: string;
  logs: string[];
}

/** Running and recently exited background processes started by `plugin`, with logs and a stop button. */
export function PluginProcessesSection({ client = engine, plugin, local }: { client?: EngineClient; plugin: string; local: boolean }) {
  const [rows, setRows] = useState<ManagedProcessRow[]>([]);
  const [stopping, setStopping] = useState<string>();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState<string>();

  const load = useCallback(async () => {
    if (!local) return;
    try {
      const result = await client.run("plugin_processes", { plugin });
      setRows(((result.data as { processes?: ManagedProcessRow[] })?.processes ?? []).slice());
      setFailed(undefined);
    } catch {
      setRows([]);
    }
  }, [client, local, plugin]);
  const scheduleLoad = useCoalescedLoader(load);

  useEffect(() => {
    scheduleLoad();
  }, [scheduleLoad]);

  useEffect(() => {
    if (!local) return;
    return onNewEvents((event) => {
      if (event.type === "plugin.changed") scheduleLoad();
      else if (event.type === "plugin.event") {
        const data = event.data as { event?: string; plugin?: string };
        if (data.event === "process.changed" && (!data.plugin || data.plugin === plugin)) scheduleLoad();
      }
    });
  }, [scheduleLoad, local, plugin]);

  if (!local || !rows.length) return null;

  const keyOf = (row: ManagedProcessRow) => `${row.project ?? ""}:${row.id}`;
  const stop = async (row: ManagedProcessRow) => {
    const key = keyOf(row);
    setStopping(key);
    setFailed(undefined);
    try {
      await client.run("plugin_process_stop", { plugin, id: row.id, ...(row.project ? { project: row.project } : { global: true }) });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setStopping(undefined);
    }
  };

  return (
    <section className="plugins-section" aria-label={t("plugins.processes")}>
      <h2>{t("plugins.processes")}</h2>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <ul className="plugin-processes-list">
        {rows.map((row) => {
          const key = keyOf(row);
          const open = Boolean(expanded[key]);
          const crashed = row.status === "exited" && !row.stopped && Boolean(row.signal || (row.exitCode !== null && row.exitCode !== undefined && row.exitCode !== 0));
          const scopeLabel = row.project ? row.project.split(/[\\/]/).filter(Boolean).pop() ?? row.project : t("plugins.processGlobal");
          const stateLabel =
            row.status === "running"
              ? `${t("plugins.processRunning")}${row.pid ? ` · pid ${row.pid}` : ""}`
              : row.stopped
                ? t("plugins.processStopped")
                : t("plugins.processExited", { detail: row.signal ?? String(row.exitCode ?? 0) });
          return (
            <li key={key} className="plugin-process-row">
              <div className="plugin-process-head">
                <span className="plugin-process-meta">
                  <span className={`plugin-process-dot${row.status === "running" ? " is-running" : crashed ? " is-failed" : ""}`} aria-hidden="true" />
                  <strong>{row.id}</strong>
                  <code>{row.program}</code>
                  <span className="plugin-mark-quiet">{stateLabel}</span>
                  <span className="plugin-mark-quiet">{scopeLabel}</span>
                </span>
                <span className="plugin-process-actions">
                  {row.logs.length ? (
                    <Button size="sm" variant="ghost" onClick={() => setExpanded((prev) => ({ ...prev, [key]: !open }))}>
                      {open ? t("plugins.processHideLogs") : t("plugins.processShowLogs")}
                    </Button>
                  ) : null}
                  {row.status === "running" ? (
                    <Button size="sm" variant="danger" disabled={stopping === key} icon={stopping === key ? <Spinner size="sm" /> : <X size="sm" />} onClick={() => void stop(row)}>
                      {t("plugins.processStop")}
                    </Button>
                  ) : null}
                </span>
              </div>
              {open && row.logs.length ? <pre className="plugin-process-logs">{row.logs.join("\n")}</pre> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** What a plugin asks for: code, AI, local programs, agents, catalog calls, and network. */
export function AsksList({ code, programs, agents = [], uses, ai = false, official = false, compact = false }: { code: boolean; programs: string[]; agents?: string[]; uses: string[]; ai?: boolean; official?: boolean; compact?: boolean }) {
  const rows = [
    ...(code ? [{ key: "native", icon: official ? <Code size={14} /> : <TriangleAlert size={14} />, label: t("plugins.capNative"), danger: !official }] : []),
    ...(ai ? [{ key: "ai", icon: <Sparkles size={14} />, label: t("plugins.capAi") }] : []),
    ...(programs.length ? [{ key: "processes", icon: <Terminal size={14} />, label: t("plugins.capProcesses"), items: programs }] : []),
    ...(agents.length ? [{ key: "agents", icon: <Terminal size={14} />, label: t("plugins.capAgents"), items: agents }] : []),
    ...(uses.length ? [{ key: "uses", icon: <Code size={14} />, label: t("plugins.capUses"), items: uses }] : []),
    ...(code ? [{ key: "network", icon: <Globe2 size={14} />, label: t("plugins.capNetwork") }] : []),
  ];
  if (!rows.length) return null;
  return (
    <section className={compact ? "plugin-side-section" : "plugins-section"} aria-label={t("plugins.asksFor")}>
      {compact ? <h3>{t("plugins.asksFor")}</h3> : <h2>{t("plugins.asksFor")}</h2>}
      <ul className={`plugin-capability-list${compact ? " is-compact" : ""}`}>
        {rows.map((row) => (
          <li key={row.key} className={row.danger ? "is-danger" : undefined}>
            <span className="plugin-capability-icon" aria-hidden="true">
              {row.icon}
            </span>
            <span className="plugin-capability-text">
              <span>{row.label}</span>
              {row.items ? (
                <span className="plugin-capability-items">
                  {row.items.map((item) => (
                    <code key={item}>{item}</code>
                  ))}
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Where `plugin_program` finds one of a plugin's programs, and where the person said it is. */
interface ProgramPlace {
  name: string;
  about: Words;
  found: string | null;
  set: string | null;
}

/** What a plugin may do on this computer: use the person's AI, and run its programs from where they are. */
export function PluginOptions({
  client = engine,
  plugin,
  local,
  onChanged,
}: {
  client?: EngineClient;
  plugin: { name: string; uses?: Used[]; ai?: true; programs?: string[] };
  local: boolean;
  onChanged: () => Promise<void>;
}) {
  const [programs, setPrograms] = useState<ProgramPlace[]>();
  const [failed, setFailed] = useState<string>();
  const load = useCallback(
    () =>
      client.run("plugin_program", { plugin: plugin.name }).then(
        (result) => setPrograms((result.data as { programs: ProgramPlace[] }).programs),
        (cause: unknown) => setFailed(failure(cause)),
      ),
    [client, plugin.name],
  );
  useEffect(() => void load(), [load]);
  const change = async (work: () => Promise<unknown>): Promise<boolean> => {
    setFailed(undefined);
    try {
      await work();
      return true;
    } catch (cause) {
      setFailed(failure(cause));
      return false;
    }
  };
  return (
    <>
      {usesAi(plugin.uses) || plugin.ai ? (
        <Group title={t("plugins.ai")}>
          <Row title={t("plugins.aiUse")} description={t("plugins.aiHint")}>
            <Switch checked={Boolean(plugin.ai)} label={t("plugins.aiUse")} disabled={!local} onChange={(on) => void change(async () => (await client.run("plugin_ai", { plugin: plugin.name, allow: on }), await onChanged()))} />
          </Row>
        </Group>
      ) : null}
      {programs?.length ? (
        <Group title={t("plugins.programs")}>
          {programs.map((program) => (
            <EditableRow
              key={program.name}
              title={program.name}
              description={wordsIn(program.about)}
              value={program.set ?? undefined}
              defaultValue={program.found ?? undefined}
              emptyLabel={!program.found ? t("plugins.programNotFound") : undefined}
              editable={local}
              placeholder={`/usr/local/bin/${program.name}`}
              onSave={(next) => change(async () => (await client.run("plugin_program", next ? { plugin: plugin.name, program: program.name, path: next } : { plugin: plugin.name, program: program.name }), await load()))}
            />
          ))}
        </Group>
      ) : null}
      {failed ? <Alert tone="danger" title={failed} /> : null}
    </>
  );
}

/**
 * Where to start a new chat: a project (or a new one). Trying a plugin puts its words in the chat's box
 * (`query.try`); making a Skill starts the chat asking for one (`query.skill`).
 */
export function TryProject({ label, description, words, query: start, exclude, onClose }: { label: string; description: string; words?: string; query: Record<string, string>; exclude?: ReadonlySet<string>; onClose: () => void }) {
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const [starting, setStarting] = useState(false);
  const [failed, setFailed] = useState<string>();
  const wanted = query.trim().toLowerCase();
  const shown = (projects ?? []).filter((project) => !project.missing && isGameProject(project) && !exclude?.has(project.root) && (!wanted || projectDisplayName(project).toLowerCase().includes(wanted) || project.name.toLowerCase().includes(wanted)));
  const fresh = async () => {
    setStarting(true);
    try {
      await startProject("web", projects ?? [], start);
    } catch (cause) {
      setFailed(failure(cause));
      setStarting(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      className="plugin-try"
      title={t("plugins.chooseProject")}
      description={description}
      footer={
        <Button icon={starting ? <Spinner size="sm" /> : <FolderPlus size="sm" />} disabled={starting} onClick={() => void fresh()}>
          {t("plugins.tryNewProject")}
        </Button>
      }
    >
      <div className="plugin-try-body" aria-label={label}>
        {words ? <blockquote className="plugin-try-words">{words}</blockquote> : null}
        <SearchInput value={query} onChange={setQuery} placeholder={t("projects.search")} label={t("projects.search")} />
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <div className="plugin-try-projects">
          {!projects ? <Loading /> : null}
          {shown.map((project) => (
            <button key={project.root} type="button" className="plugin-try-project" onClick={() => navigate(`${projectPath(project)}?${new URLSearchParams(start)}`)}>
              <ProjectCover project={project} className="plugin-try-project-cover" iconSize={14} mark />
              <span>{projectDisplayName(project)}</span>
              <ChevronRight size="sm" />
            </button>
          ))}
          {projects && !shown.length ? <p className="plugins-note">{t("plugins.noMatchingProjects")}</p> : null}
        </div>
      </div>
    </Dialog>
  );
}

/** Shared modal panel over Discover (used by both Plugins and Skills): top bar when `headerLeft` is provided, otherwise floating corner controls. */
export function ModalPanel({
  label,
  headerLeft,
  hasNav = false,
  onPrev,
  onNext,
  onClose,
  children,
}: {
  label: string;
  headerLeft?: ReactNode;
  hasNav?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useModal(true, onClose);
  useEffect(() => {
    if (!hasNav) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (panel.current && dialogs.length && dialogs[dialogs.length - 1] !== panel.current) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          target.closest('[role="tablist"], [role="radiogroup"]'))
      ) {
        return;
      }
      if (event.key === "ArrowLeft" && onPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === "ArrowRight" && onNext) {
        event.preventDefault();
        onNext();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hasNav, onPrev, onNext, panel]);

  const navControls = (
    <>
      {hasNav ? (
        <>
          <IconButton size="sm" className="discover-dialog-nav" label={t("plugins.previous")} disabled={!onPrev} onClick={onPrev}>
            <ChevronLeft size="sm" />
          </IconButton>
          <IconButton size="sm" className="discover-dialog-nav" label={t("plugins.next")} disabled={!onNext} onClick={onNext}>
            <ChevronRight size="sm" />
          </IconButton>
        </>
      ) : null}
      <IconButton size="sm" label={t("common.close")} onClick={onClose}>
        <X size="sm" />
      </IconButton>
    </>
  );

  return createPortal(
    <div className="ui-backdrop discover-dialog-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={panel} className={`discover-dialog${headerLeft ? " has-topbar" : ""}`} role="dialog" aria-modal="true" aria-label={label}>
        {headerLeft ? (
          <div className="discover-dialog-topbar">
            <div className="discover-dialog-topbar-left">{headerLeft}</div>
            <div className="discover-dialog-topbar-right">{navControls}</div>
          </div>
        ) : (
          <div className="discover-dialog-controls">{navControls}</div>
        )}
        <div className="discover-dialog-body" tabIndex={-1} data-modal-initial-focus>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A key: set or not; typed here and kept by the engine, never shown again. */
export function KeyField({ client = engine, plugin, name, title, note, set, local, onChanged }: { client?: EngineClient; plugin: string; name: string; title?: string; note: string; set: boolean; local: boolean; onChanged: () => Promise<void> }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState<string>();
  const savedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);
  const save = async (next: string) => {
    setBusy(true);
    setFailed(undefined);
    if (next) setValue("");
    try {
      await client.run("plugin_config", { plugin, key: name, value: next });
      await onChanged();
      if (next) {
        setSaved(true);
        window.clearTimeout(savedTimer.current);
        savedTimer.current = window.setTimeout(() => setSaved(false), 1800);
      } else setSaved(false);
    } catch (cause) {
      if (next) setValue(next);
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
        <dt className={title ? undefined : "plugins-mono"}>{title ?? name}</dt>
        <dd>{state}</dd>
      </dl>
    );
  return (
    <form className="plugin-key" onSubmit={submit}>
      <Field
        label={
          <span className="plugin-key-label">
            <span className={title ? undefined : "plugins-mono"}>{title ?? name}</span>
            <span className={`plugin-key-badge${set ? " is-set" : ""}`}>{state}</span>
          </span>
        }
        hint={note}
        error={failed}
      >
        {(field) => (
          <div className="plugin-key-row">
            <Input
              {...field}
              type="password"
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                if (saved) setSaved(false);
              }}
              placeholder={set ? t("plugins.keyReplace") : t("plugins.keyPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
            <Button type="submit" disabled={busy || (!value.trim() && !saved)} icon={saved ? <Check size="sm" /> : undefined}>
              {saved ? t("plugins.saved") : t("plugins.save")}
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
