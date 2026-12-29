// Settings' Agents section and About's diagnostics: each agent's state, the instructions every chat gets, and what this
// computer has.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { navigate } from "../app.tsx";
import { inShell, shellInvoke } from "../appearance.ts";
import { copyText } from "../clipboard.ts";
import { engine, onNewEvents, useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { ChevronLeft, ChevronRight, CircleCheck, CircleX, FileText, FolderOpen, Plug, RefreshCw, TriangleAlert } from "../icons.ts";
import { displayModelName } from "../providers/icons.ts";
import { Alert, Badge, Button, Collapsible, Empty, IconButton, Loading, Select, Switch, Textarea } from "../ui/index.ts";
import { AgentInstall, agentSignInCommand, CopyCommand } from "./parts.tsx";
import { AgentUsageInline, AgentUsageRows } from "./agent-usage.tsx";
import type { AgentLimit, ChatModel } from "@omg/protocol";
import { EditableRow, failure, Group, Row, SettingsMark, useConfig } from "./settings-shared.tsx";

export interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
  commands?: { label?: string; command: string }[];
  code?: string;
  values?: Record<string, string>;
}

/** A check's sentence (and its fix) in the page's language, by its code; the engine's English for one this page doesn't know. */
export function checkWords(check: Check): { detail: string; fix?: string } {
  const word = (key: string) => {
    const text = t(key, check.values);
    return text === key ? undefined : text;
  };
  if (!check.code) return { detail: check.detail, ...(check.fix ? { fix: check.fix } : {}) };
  const fix = check.fix ? (word(`settings.checkFix.${check.code}`) ?? check.fix) : undefined;
  return { detail: word(`settings.checkSays.${check.code}`) ?? check.detail, ...(fix ? { fix } : {}) };
}

/** A check's name in the page's language; the engine's own words for one it doesn't know. */
function checkTitle(name: string): string {
  if (name.startsWith("Plugin ")) return t("settings.check.plugin", { name: name.slice("Plugin ".length) });
  const key = { Engine: "engine", Agents: "agents", Playtests: "playtests", Plugins: "plugins", "Local network": "network", Account: "account", Updates: "updates" }[name];
  return key ? t(`settings.check.${key}`) : name;
}

const MARKS = { ok: CircleCheck, warn: TriangleAlert, fail: CircleX };
const SEVERITY: Record<Check["status"], number> = { fail: 0, warn: 1, ok: 2 };

export interface AgentRow {
  name: string;
  title: string;
  plugin?: string;
  pluginInstalled?: boolean;
  icon?: string;
  installed: boolean;
  hidden: boolean;
  version?: string;
  install?: { command: string; url: string; signIn: string };
  /** What it needs before its own models answer: its program signed in, or (Pi) a language model's key. */
  needs?: "signIn" | "key";
  /** Sign-in state and account label when reported by the agent's CLI (or OhMyGame for Pi). */
  signedIn?: boolean;
  account?: string;
  authDetail?: string;
  /** Where its program is (null: not found), the path set in Settings, and whether the environment fixes it; absent for Pi. */
  program?: string | null;
  programSet?: string | null;
  programFixed?: boolean;
  /** Plain terminal command to update the active CLI installation; absent for built-in or desktop-bundled binaries. */
  updateCommand?: string;
  identifyAsOhMyGame?: boolean;
}

/** "2.1.337 (Claude Code)" or "codex-cli 0.172.0" as OhMyGame shows them: v2.1.337. */
const shortVersion = (version?: string) => {
  const number = version?.match(/\d+(?:\.\d+)+/)?.[0];
  return number ? `v${number}` : version;
};

/** Shows or hides an agent in chat/model pickers by updating `chat.hidden`. */
export async function setAgentShown(agents: readonly AgentRow[], name: string, shown: boolean): Promise<void> {
  const hidden = agents.filter((each) => each.hidden && each.name !== name).map((each) => each.name);
  if (!shown) hidden.push(name);
  await (hidden.length ? engine.run("config_set", { key: "chat.hidden", value: hidden.join(",") }, { yes: true }) : engine.run("config_unset", { key: "chat.hidden" }, { yes: true }));
}

/** "v2.1.337 · Signed in · pat@example.com": an agent's version and sign-in/account state. */
export const agentStateOf = (agent: AgentRow) => {
  const auth =
    agent.needs === "signIn"
      ? t("settings.agentSignedOut")
      : agent.needs === "key"
        ? t("settings.agentNoKey")
        : agent.signedIn
          ? [t("settings.agentSignedIn"), agent.account ?? agent.authDetail].filter(Boolean).join(" · ")
          : undefined;
  return [shortVersion(agent.version), auth].filter(Boolean).join(" · ");
};

/** The agents (`omg chat agents`) and their subscription windows (`omg chat limits`), listed again when the page comes back into view. */
function useAgents() {
  const [agents, setAgents] = useState<AgentRow[]>();
  const [failed, setFailed] = useState<string>();
  const [rescanning, setRescanning] = useState(false);
  const [limits, setLimits] = useState<Record<string, AgentLimit[]>>({});
  const seq = useRef(0);
  const load = useCallback(async () => {
    const id = ++seq.current;
    setRescanning(true);
    engine.run("chat_limits", {}).then(
      (result) => {
        if (id !== seq.current) return;
        setLimits(Object.fromEntries((result.data as { agents: { agent: string; limits: AgentLimit[] }[] }).agents.map((each) => [each.agent, each.limits])));
      },
      () => {},
    );
    try {
      const next = ((await engine.run("agents", {})).data as { agents: AgentRow[] }).agents;
      if (id !== seq.current) return;
      setAgents(next);
      setFailed(undefined);
    } catch (cause) {
      if (id !== seq.current) return;
      setFailed(failure(cause));
    } finally {
      if (id === seq.current) setRescanning(false);
    }
  }, []);
  useEffect(() => {
    void load();
    // Installed or signed in in a terminal meanwhile: seen when the person comes back, or when plugins/account change.
    const onFocus = () => void load();
    addEventListener("focus", onFocus);
    const stop = onNewEvents((event) => {
      if (event.type === "plugin.changed" || event.type === "account.changed" || event.type === "providers.changed") void load();
    });
    return () => {
      removeEventListener("focus", onFocus);
      stop();
    };
  }, [load]);
  const run = async (work: () => Promise<unknown>) => {
    try {
      await work();
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  return { agents, failed, rescanning, limits, load, run };
}

/** Settings › Agent: the agents on this computer, each opening its page (`detail`); how chats go; the person's instructions. */
export function Agents({ detail }: { detail?: string }) {
  const state = useAgents();
  const { agents, failed, limits, load, run } = state;
  const [toggling, setToggling] = useState<string>();
  if (detail === "instructions") return <AgentInstructionsPage />;
  // Asking each agent's program for its version and sign-in takes a moment the first time.
  if (!agents) return failed ? <Empty fill tone="error" icon={<CircleX size="md" />} title={t("settings.agentsFailed")} description={failed} action={<Button onClick={() => void load()}>{t("common.retry")}</Button>} /> : <Loading />;
  if (detail) {
    const agent = agents.find((each) => each.name === detail);
    return agent ? <AgentPage agent={agent} agents={agents} limits={limits[agent.name] ?? []} state={state} /> : <Empty title={t("settings.agentMissing")} action={<Button onClick={() => navigate("/settings/agents")}>{t("settings.nav.agents")}</Button>} />;
  }
  const toggleShown = async (name: string, shown: boolean) => {
    setToggling(name);
    try {
      await run(() => setAgentShown(agents, name, shown));
    } finally {
      setToggling(undefined);
    }
  };
  // Show agents on this computer, pointed to in Settings, or explicitly installed as a plugin (so missing CLIs stay discoverable).
  const here = agents.filter((agent) => agent.installed || agent.programSet || agent.pluginInstalled);
  const builtIn = here.filter((agent) => agent.name === "pi");
  const localAgents = here.filter((agent) => agent.name !== "pi");
  const agentRow = (agent: AgentRow) => (
    <Row
      key={agent.name}
      className="settings-agent-row"
      icon={<SettingsMark id={agent.name} name={agent.title} icon={agent.icon} plugin={agent.plugin} />}
      title={
        <>
          {agent.title}
          {agent.hidden ? <Badge tone="outline">{t("settings.agentHidden")}</Badge> : null}
          {agent.installed && agent.needs === "signIn" ? <Badge tone="danger">{t("settings.agentSignedOut")}</Badge> : null}
        </>
      }
      description={
        agent.name === "pi"
          ? agent.needs === "key"
            ? t("settings.agentNoKey")
            : t("settings.agentBuiltInHint")
          : agent.installed
            ? agentStateOf(agent)
            : t("settings.agentNotFound")
      }
      onClick={() => navigate(`/settings/agents/${encodeURIComponent(agent.name)}`)}
    >
      {!agent.hidden && limits[agent.name]?.length ? <AgentUsageInline limits={limits[agent.name]!} agent={agent.name} compact /> : null}
      <Switch
        checked={!agent.hidden}
        disabled={toggling === agent.name}
        label={t("settings.agentShowToggle", { name: agent.title })}
        onChange={(on) => void toggleShown(agent.name, on)}
      />
      <IconButton size="sm" tooltip={false} label={t("settings.agentManage", { name: agent.title })} onClick={() => navigate(`/settings/agents/${encodeURIComponent(agent.name)}`)}>
        <ChevronRight size="md" />
      </IconButton>
    </Row>
  );
  return (
    <>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {builtIn.length ? <Group title={t("settings.agentsBuiltIn")}>{builtIn.map(agentRow)}</Group> : null}
      <Group
        title={t("settings.agentsHere")}
        actions={
          <IconButton size="sm" label={t("settings.agentsRescan")} disabled={state.rescanning} onClick={() => void load()}>
            <RefreshCw size="sm" className={state.rescanning ? "spin" : undefined} />
          </IconButton>
        }
      >
        {localAgents.map(agentRow)}
        <Row
          icon={
            <span className="settings-mark" aria-hidden="true">
              <Plug size={18} />
            </span>
          }
          title={t("settings.agentsOther")}
          description={t("settings.agentsOtherHint")}
        >
          <Button size="sm" variant="ghost" onClick={() => navigate("/plugins")}>
            {t("settings.agentsOtherOpen")}
          </Button>
        </Row>
      </Group>
      <ChatSettings />
      <Group title={t("settings.instructionsGroup")}>
        <Row
          icon={
            <span className="settings-mark" aria-hidden="true">
              <FileText size={18} />
            </span>
          }
          title={t("settings.instructions")}
          description={t("settings.instructionsCardHint")}
          onClick={() => navigate("/settings/agents/instructions")}
        >
          <IconButton size="sm" tooltip={false} label={t("settings.instructions")} onClick={() => navigate("/settings/agents/instructions")}>
            <ChevronRight size="md" />
          </IconButton>
        </Row>
      </Group>
    </>
  );
}

/** How every chat goes: questions answered by themselves (default 5 min), and going on after a usage limit (default on). */
function ChatSettings() {
  const config = useConfig();
  const answerAfter = config.value("chat.answerAfter") ?? "300";
  return (
    <Group label={t("settings.chats")}>
      {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
      <Row title={t("settings.answerAfter")} description={t("settings.answerAfterHint")}>
        <Select
          size="sm"
          label={t("settings.answerAfter")}
          value={answerAfter}
          onChange={(value) => void config.change("chat.answerAfter", value === "300" ? "" : value)}
          options={[{ value: "off", label: t("settings.answerAfterOff") }, ...["60", "180", "300"].map((value) => ({ value, label: t("settings.answerAfterMinutes", { count: Number(value) / 60 }) }))]}
        />
      </Row>
      <Row title={t("settings.autoContinue")} description={t("settings.autoContinueHint")}>
        <Switch checked={config.value("chat.autoContinue") !== "off"} label={t("settings.autoContinue")} onChange={(on) => void config.change("chat.autoContinue", on ? "" : "off")} />
      </Row>
    </Group>
  );
}

/** One agent's page: signing in, its usage windows, whether pickers show it, and where its program is. */
function AgentPage({ agent, agents, limits, state }: { agent: AgentRow; agents: readonly AgentRow[]; limits: AgentLimit[]; state: ReturnType<typeof useAgents> }) {
  const local = useCanManageHost();
  const { failed, run } = state;
  const [toggling, setToggling] = useState(false);
  const [copiedUpdate, setCopiedUpdate] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const copyUpdate = async (command: string) => {
    if (!(await copyText(command))) return;
    setCopiedUpdate(true);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedUpdate(false), 1800);
  };
  const savingClaudeClient = useRef(false);
  const changeClaudeClient = async (enabled: boolean) => {
    if (savingClaudeClient.current) return;
    savingClaudeClient.current = true;
    try {
      await run(() => engine.run("config_set", { key: "chat.claude.identifyAsOhMyGame", value: enabled ? "on" : "off" }, { yes: true }));
    } finally {
      savingClaudeClient.current = false;
    }
  };
  const toggleShown = async (shown: boolean) => {
    setToggling(true);
    try {
      await run(() => setAgentShown(agents, agent.name, shown));
    } finally {
      setToggling(false);
    }
  };
  const signIn = agentSignInCommand(agent);
  const showUpdate = Boolean(agent.installed && agent.updateCommand && local);
  const hasOptions = agent.identifyAsOhMyGame !== undefined || agent.program !== undefined || showUpdate;
  return (
    <div className="settings-agent-detail">
      <header className="settings-detail-head">
        <IconButton label={t("settings.nav.agents")} onClick={() => navigate("/settings/agents")}>
          <ChevronLeft size="md" />
        </IconButton>
        <span className="settings-detail-mark">
          <SettingsMark id={agent.name} name={agent.title} icon={agent.icon} plugin={agent.plugin} size="lg" />
        </span>
        <div className="settings-detail-title">
          <h1>{agent.title}</h1>
          <p>{agent.name === "pi" ? t("settings.agentBuiltInHint") : agent.installed ? shortVersion(agent.version) : t("settings.agentNotFound")}</p>
        </div>
        <div className="settings-detail-actions">
          <Switch checked={!agent.hidden} disabled={toggling} label={t("settings.agentShowToggle", { name: agent.title })} onChange={(on) => void toggleShown(on)} />
        </div>
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {agent.installed && agent.signedIn ? (
        <Group title={t("settings.agentAccount")}>
          <Row title={agent.account ?? agent.authDetail ?? t("settings.agentSignedIn")} description={agent.account && agent.authDetail ? agent.authDetail : undefined}>
            {agent.account || agent.authDetail ? <Badge tone="success">{t("settings.agentSignedIn")}</Badge> : null}
          </Row>
        </Group>
      ) : null}
      {!agent.installed && agent.install ? (
        <Group
          title={t("chat.installGuide")}
          actions={
            <Button size="sm" onClick={() => void state.load()}>
              {t("settings.checkAgain")}
            </Button>
          }
        >
          <div className="settings-agent-command">
            <AgentInstall title={agent.title} install={agent.install} />
          </div>
        </Group>
      ) : null}
      {agent.needs === "signIn" && signIn ? (
        <Group title={t("settings.agentSignIn")}>
          <AgentSignInRows
            title={t("settings.agentSignedOutTitle")}
            command={signIn}
            primary
            onOpenTerminal={(cmd) => void run(() => shellInvoke("open_terminal", { command: cmd }))}
            extra={<Button size="sm" onClick={() => void state.load()}>{t("settings.checkAgain")}</Button>}
          />
        </Group>
      ) : null}
      {agent.name === "pi" || agent.needs === "key" ? (
        <Group title={t("settings.providerModelsTitle")}>
          <Row
            title={agent.needs === "key" ? t("settings.agentNoKey") : t("settings.agentBuiltInModelsTitle")}
            description={agent.needs === "key" ? undefined : t("settings.agentBuiltInModelsHint")}
          >
            <Button size="sm" onClick={() => navigate("/settings/providers")}>
              {t("settings.nav.providers")}
            </Button>
          </Row>
        </Group>
      ) : null}
      {limits.length ? (
        <Group title={t("agentUsage.title")}>
          <AgentUsageRows limits={limits} agent={agent.name} />
        </Group>
      ) : null}
      {agent.name !== "pi" && agent.installed && agent.needs !== "signIn" && agent.needs !== "key" ? (
        <AgentModels key={`${agent.name}:${agent.program ?? ""}`} agent={agent.name} program={agent.program ?? undefined} signIn={signIn} onOpenTerminal={(cmd) => void run(() => shellInvoke("open_terminal", { command: cmd }))} />
      ) : null}
      {hasOptions ? (
        <Group title={t("settings.agentOptions")}>
          {agent.identifyAsOhMyGame !== undefined ? (
            <Row title={t("settings.claudeClient")} description={t("settings.claudeClientHint")}>
              <Switch checked={agent.identifyAsOhMyGame} label={t("settings.claudeClient")} onChange={(on) => void changeClaudeClient(on)} />
            </Row>
          ) : null}
          {agent.program !== undefined ? (
            agent.programFixed ? (
              <Row
                title={t("settings.agentProgram")}
                description={
                  [agent.program, t("settings.agentProgramEnv", { name: `OMG_${agent.name.toUpperCase().replaceAll("-", "_")}` })].filter(Boolean).join(" · ")
                }
              />
            ) : (
              <EditableRow
                title={t("settings.agentProgram")}
                value={agent.programSet ?? undefined}
                defaultValue={agent.program ?? undefined}
                emptyLabel={!agent.program ? t("settings.agentNotFound") : undefined}
                editable={local}
                placeholder={`/usr/local/bin/${agent.name}`}
                onSave={(next) => run(() => engine.run("chat_program", next ? { agent: agent.name, path: next } : { agent: agent.name }, { yes: true }))}
              />
            )
          ) : null}
          {showUpdate ? (
            <Row title={t("settings.agentUpdate")} description={<span className="plugins-mono">{agent.updateCommand}</span>}>
              {inShell() ? (
                <Button size="sm" onClick={() => void run(() => shellInvoke("open_terminal", { command: agent.updateCommand! }))}>
                  {t("settings.agentUpdateRun")}
                </Button>
              ) : (
                <Button size="sm" onClick={() => void copyUpdate(agent.updateCommand!)}>
                  {copiedUpdate ? t("common.copied") : t("common.copy")}
                </Button>
              )}
            </Row>
          ) : null}
        </Group>
      ) : null}
    </div>
  );
}

function AgentSignInRows({
  title,
  command,
  primary,
  onOpenTerminal,
  extra,
}: {
  title: string;
  command: string;
  primary?: boolean;
  onOpenTerminal?: (command: string) => void;
  extra?: ReactNode;
}) {
  return (
    <>
      <Row title={title} description={inShell() ? t("settings.agentSignInShell") : t("settings.agentSignInCopy")}>
        {inShell() && onOpenTerminal ? (
          <Button size="sm" variant={primary ? "primary" : undefined} onClick={() => onOpenTerminal(command)}>
            {t("settings.agentSignInOpen")}
          </Button>
        ) : null}
        {extra}
      </Row>
      <div className="settings-agent-command">
        <CopyCommand command={command} />
      </div>
    </>
  );
}

/** Models offered by an agent (`omg chat models`), with a manual refresh button that bypasses the engine's cache. */
const FEW_AGENT_MODELS = 8;

function AgentModels({
  agent,
  program,
  signIn,
  onOpenTerminal,
}: {
  agent: string;
  program?: string;
  signIn?: string;
  onOpenTerminal?: (command: string) => void;
}) {
  const [models, setModels] = useState<ChatModel[]>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [showAll, setShowAll] = useState(false);
  const seq = useRef(0);
  const controller = useRef<AbortController | undefined>(undefined);

  const load = useCallback(
    async (refresh = false) => {
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      const id = ++seq.current;
      if (refresh) setRefreshing(true);
      else setLoading(true);
      setError(undefined);
      try {
        const data = (await engine.run("chat_models", { agent, ...(refresh ? { refresh: true } : {}) }, { signal: abort.signal })).data as { models: ChatModel[] };
        if (id !== seq.current) return;
        setModels(data.models);
      } catch (cause) {
        if (id !== seq.current || abort.signal.aborted) return;
        setError(failure(cause));
      } finally {
        if (id === seq.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [agent],
  );

  useEffect(() => {
    setShowAll(false);
    setModels(undefined);
    void load(false);
    return () => {
      seq.current += 1;
      controller.current?.abort();
    };
  }, [load]);

  // Returning from signing in or updating the CLI in a terminal recovers an errored probe automatically.
  useEffect(() => {
    if (!error) return;
    const onFocus = () => void load(true);
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [error, load]);

  const list = models ?? [];
  const shown = showAll ? list : list.slice(0, FEW_AGENT_MODELS);
  return (
    <Group
      title={t("settings.providerModelsTitle")}
      actions={
        <IconButton size="sm" label={t("settings.providerRefreshModels")} disabled={loading || refreshing} onClick={() => void load(true)}>
          <RefreshCw size="sm" className={refreshing ? "spin" : undefined} />
        </IconButton>
      }
    >
      {error ? (
        <>
          <Alert
            tone="danger"
            title={error}
            action={
              <Button size="sm" disabled={loading || refreshing} onClick={() => void load(true)}>
                {t("common.retry")}
              </Button>
            }
          >
            {program ? <span className="plugins-mono">{t("settings.agentProgramRunning", { program })}</span> : null}
          </Alert>
          {signIn ? (
            <AgentSignInRows title={t("settings.agentSignIn")} command={signIn} onOpenTerminal={onOpenTerminal} />
          ) : null}
        </>
      ) : null}
      {loading && !models ? (
        <div className="settings-row">
          <span className="settings-row-text">
            <span>{t("common.loading")}</span>
          </span>
        </div>
      ) : !list.length ? (
        error ? null : (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("settings.providerNoModels")}</span>
            </span>
          </div>
        )
      ) : (
        <>
          {shown.map((model) => {
            const title = displayModelName(model.title);
            const detail = [title !== model.id ? model.id : undefined, model.description].filter(Boolean).join(" · ");
            return (
              <Row
                key={model.id}
                compact
                title={
                  <>
                    {title}
                    {model.default ? <Badge tone="outline">{t("settings.agentDefault")}</Badge> : null}
                  </>
                }
                description={detail || undefined}
              />
            );
          })}
          {!showAll && list.length > FEW_AGENT_MODELS ? (
            <div className="settings-credits-more">
              <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
                {t("settings.providerShowAll", { count: list.length })}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Group>
  );
}

/** At most this many characters, as the engine's chat.instructions check. */
const INSTRUCTIONS_MAX = 4000;

/** Settings › Agents › Agent instructions: dedicated editor page for `chat.instructions`. */
function AgentInstructionsPage() {
  const config = useConfig();
  const saved = config.value("chat.instructions") ?? "";
  const [draft, setDraft] = useState<string>();
  const [done, setDone] = useState(false);
  const [saving, setSaving] = useState(false);
  const text = draft ?? saved;
  const length = text.trim().length;
  const changed = text.trim() !== saved.trim();
  const save = async () => {
    setSaving(true);
    const ok = await config.change("chat.instructions", text.trim());
    setSaving(false);
    if (ok) {
      setDraft(undefined);
      setDone(true);
    }
  };
  return (
    <div className="settings-agent-detail">
      <header className="settings-detail-head">
        <IconButton label={t("settings.nav.agents")} onClick={() => navigate("/settings/agents")}>
          <ChevronLeft size="md" />
        </IconButton>
        <div className="settings-detail-title">
          <h1>{t("settings.instructions")}</h1>
          <p>{t("settings.instructionsHint")}</p>
        </div>
      </header>
      <Group label={t("settings.instructions")} bare>
        <div className="agent-instructions-editor">
          {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
          <Textarea
            value={text}
            rows={10}
            disabled={saving}
            placeholder={t("settings.instructionsPlaceholder")}
            aria-label={t("settings.instructions")}
            onChange={(event) => {
              setDraft(event.target.value);
              setDone(false);
            }}
          />
          <div className="agent-instructions-actions">
            <span className={`agent-instructions-count${length > INSTRUCTIONS_MAX ? " is-over" : ""}`}>{t("settings.instructionsCount", { count: length, max: INSTRUCTIONS_MAX })}</span>
            {done && !changed ? (
              <span className="agent-instructions-saved" role="status">
                {t("settings.instructionsSaved")}
              </span>
            ) : null}
            <Button size="sm" variant="primary" disabled={!changed || length > INSTRUCTIONS_MAX || saving} onClick={() => void save()}>
              {t("common.save")}
            </Button>
          </div>
        </div>
      </Group>
    </div>
  );
}

/** What this computer has for OhMyGame (`omg doctor`), checked again on asking, and the bundle for a problem report: in About. */
export function Diagnostics() {
  const local = useCanManageHost();
  const [checks, setChecks] = useState<Check[]>();
  const [failed, setFailed] = useState<string>();
  const [checking, setChecking] = useState(false);
  const openLogs = async () => {
    try {
      await engine.run("doctor_logs", {});
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const check = useCallback(async () => {
    setChecking(true);
    setFailed(undefined);
    try {
      setChecks(((await engine.run("doctor", {})).data as { checks: Check[] }).checks);
    } catch (cause) {
      setChecks(undefined);
      setFailed(failure(cause));
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => void check(), [check]);
  const problems = checks?.filter((item) => item.status !== "ok") ?? [];
  const worst = problems.some((item) => item.status === "fail") ? "fail" : problems.length ? "warn" : "ok";
  const SummaryMark = MARKS[worst];
  const summaryTitle = problems.length ? t(problems.length === 1 ? "settings.checksOneProblem" : "settings.checksProblems", { count: problems.length }) : t("settings.checksAllOk");
  // Surface problems at the top of the expanded list; keep the engine's order within each severity.
  const ordered = checks ? [...checks].sort((a, b) => SEVERITY[a.status] - SEVERITY[b.status]) : [];
  return (
    <Group
      title={t("settings.diagnosticsTitle")}
      description={t(local ? "settings.computerHintLocal" : "settings.computerHint")}
      actions={
        <>
          <IconButton size="sm" label={t("settings.checkAgain")} disabled={checking} onClick={() => void check()}>
            <RefreshCw size="sm" className={checking ? "spin" : undefined} />
          </IconButton>
          {local ? (
            <>
              <IconButton size="sm" label={t("settings.openLogs")} onClick={() => void openLogs()}>
                <FolderOpen size="sm" />
              </IconButton>
              <Button size="sm" variant="secondary" onClick={() => (location.href = "/v1/doctor-bundle")}>
                {t("settings.diagnostics")}
              </Button>
            </>
          ) : null}
        </>
      }
    >
      {failed ? (
        <Alert tone="danger" title={failed} />
      ) : !checks ? (
        <Row className="settings-diagnostics-loading" title={t("common.loading")} />
      ) : (
        <Collapsible
          key={worst === "fail" ? "open" : "closed"}
          defaultOpen={worst === "fail"}
          title={
            <span className={`settings-check is-${worst}`}>
              <SummaryMark size="md" aria-label={t(`settings.status.${worst}`)} />
              {summaryTitle}
            </span>
          }
          meta={t("settings.checksCount", { count: checks.length })}
        >
          <div className="settings-diagnostics-checks">
            {ordered.map((item) => {
              const Mark = MARKS[item.status];
              const words = checkWords(item);
              return (
                <Row
                  key={item.name}
                  title={
                    <span className={`settings-check is-${item.status}`}>
                      <Mark size="md" aria-label={t(`settings.status.${item.status}`)} />
                      {checkTitle(item.name)}
                    </span>
                  }
                  description={
                    <>
                      {words.detail}
                      {words.fix ? <span className="settings-check-fix">{words.fix}</span> : null}
                      {item.commands?.map((each) => (
                        <span key={each.command} className="settings-check-command">
                          {each.label ? <span>{each.label}</span> : null}
                          <CopyCommand command={each.command} />
                        </span>
                      ))}
                    </>
                  }
                />
              );
            })}
          </div>
        </Collapsible>
      )}
    </Group>
  );
}
