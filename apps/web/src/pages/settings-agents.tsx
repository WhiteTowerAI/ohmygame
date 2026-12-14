// Settings' Agents section and About's diagnostics: each agent's state, the instructions every chat gets, and what this
// computer has.
import { useCallback, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { inShell, shellInvoke } from "../appearance.ts";
import { engine, isLocal } from "../engine.ts";
import { keepPermissionChoice } from "../preferences.ts";
import { t } from "../i18n.ts";
import { ChevronLeft, ChevronRight, CircleCheck, CircleX, RefreshCw, TriangleAlert } from "../icons.ts";
import { Alert, Badge, Button, Collapsible, Empty, IconButton, Loading, Select, Switch, Textarea } from "../ui/index.ts";
import { CopyCommand } from "./parts.tsx";
import { AgentUsageInline, AgentUsageRows } from "./agent-usage.tsx";
import type { AgentLimit, ChatModel } from "@omg/protocol";
import { failure, Group, Row, SettingsMark, TextControl, useConfig } from "./settings.tsx";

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

export interface ProgramCandidate {
  value: string;
  path: string;
  source: "path" | "desktop";
  version?: string;
}

export interface AgentRow {
  name: string;
  title: string;
  installed: boolean;
  default: boolean;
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
  programCandidates?: ProgramCandidate[];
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
  const [limits, setLimits] = useState<Record<string, AgentLimit[]>>({});
  const load = useCallback(async () => {
    try {
      setAgents(((await engine.run("agents", {})).data as { agents: AgentRow[] }).agents);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
    engine.run("chat_limits", {}).then(
      (result) => setLimits(Object.fromEntries((result.data as { agents: { agent: string; limits: AgentLimit[] }[] }).agents.map((each) => [each.agent, each.limits]))),
      () => {},
    );
  }, []);
  useEffect(() => {
    void load();
    // Installed or signed in in a terminal meanwhile: seen when the person comes back.
    addEventListener("focus", load);
    return () => removeEventListener("focus", load);
  }, [load]);
  const run = async (work: () => Promise<unknown>) => {
    try {
      await work();
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  return { agents, failed, limits, load, run };
}

/** Settings › Agent: the agents on this computer, each opening its page (`detail`); how chats go; the person's instructions. */
export function Agents({ detail }: { detail?: string }) {
  const state = useAgents();
  const { agents, failed, limits, load, run } = state;
  const [toggling, setToggling] = useState<string>();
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
  // Only the agents on this computer (or pointed to in Settings), as OhMyGame's; one not installed is a plugin's or a
  // program to install, which the chat says how to when no agent is here; the last row says where they come from.
  const here = agents.filter((agent) => agent.installed || agent.programSet);
  return (
    <>
      <Group
        title={t("settings.agentsHere")}
        actions={
          <IconButton size="sm" label={t("settings.agentsRescan")} onClick={() => void load()}>
            <RefreshCw size="sm" />
          </IconButton>
        }
      >
        {failed ? <Alert tone="danger" title={failed} /> : null}
        {here.map((agent) => (
          <Row
            key={agent.name}
            className="settings-agent-row"
            icon={<SettingsMark id={agent.name} name={agent.title} />}
            title={
              <>
                {agent.title}
                {agent.default ? <Badge tone="outline">{t("settings.agentDefault")}</Badge> : null}
                {agent.hidden ? <Badge tone="outline">{t("settings.agentHidden")}</Badge> : null}
                {agent.installed && agent.needs === "signIn" ? <Badge tone="danger">{t("settings.agentSignedOut")}</Badge> : null}
              </>
            }
            description={agent.installed ? agentStateOf(agent) : t("settings.agentNotFound")}
            onClick={() => navigate(`/settings/agents/${encodeURIComponent(agent.name)}`)}
          >
            {!agent.hidden && limits[agent.name]?.length ? <AgentUsageInline limits={limits[agent.name]!} agent={agent.name} compact /> : null}
            <Switch
              checked={!agent.hidden}
              disabled={toggling === agent.name}
              label={t("settings.agentShowToggle", { name: agent.title })}
              onChange={(on) => void toggleShown(agent.name, on)}
            />
            <IconButton size="sm" label={t("settings.agentManage", { name: agent.title })} onClick={() => navigate(`/settings/agents/${encodeURIComponent(agent.name)}`)}>
              <ChevronRight size="md" />
            </IconButton>
          </Row>
        ))}
        <Row title={t("settings.agentsOther")} description={t("settings.agentsOtherHint")}>
          <Button size="sm" variant="ghost" onClick={() => navigate("/plugins")}>
            {t("settings.agentsOtherOpen")}
          </Button>
        </Row>
      </Group>
      <ChatSettings />
      <AgentInstructions />
    </>
  );
}

/** How every chat goes: default permission mode, questions answered by themselves, and going on after a usage limit. */
function ChatSettings() {
  const config = useConfig();
  const permissionValue = config.value("chat.permission") ?? (config.value("chat.auto") === "on" ? "auto" : "accept-edits");
  return (
    <Group title={t("settings.chats")}>
      {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
      <Row title={t("settings.defaultPermission")} description={t("settings.defaultPermissionHint")}>
        <Select
          size="sm"
          label={t("settings.defaultPermission")}
          value={permissionValue}
          onChange={(value) => {
            keepPermissionChoice(null);
            void config.change("chat.permission", value);
          }}
          options={[
            { value: "ask", label: t("permissionMode.ask") },
            { value: "accept-edits", label: t("permissionMode.acceptEdits") },
            { value: "auto", label: t("permissionMode.auto") },
            { value: "bypass", label: t("permissionMode.bypass") },
          ]}
        />
      </Row>
      <Row title={t("settings.answerAfter")} description={t("settings.answerAfterHint")}>
        <Select
          size="sm"
          label={t("settings.answerAfter")}
          value={config.value("chat.answerAfter") ?? ""}
          onChange={(value) => void config.change("chat.answerAfter", value)}
          options={[{ value: "", label: t("settings.answerAfterOff") }, ...["60", "180", "300"].map((value) => ({ value, label: t("settings.answerAfterMinutes", { count: Number(value) / 60 }) }))]}
        />
      </Row>
      <Row title={t("settings.autoContinue")} description={t("settings.autoContinueHint")}>
        <Switch checked={config.value("chat.autoContinue") === "on"} label={t("settings.autoContinue")} onChange={(on) => void config.change("chat.autoContinue", on ? "on" : "")} />
      </Row>
    </Group>
  );
}

/** One agent's page: signing in, its usage windows, whether pickers show it, and where its program is. */
function AgentPage({ agent, agents, limits, state }: { agent: AgentRow; agents: readonly AgentRow[]; limits: AgentLimit[]; state: ReturnType<typeof useAgents> }) {
  const { failed, run } = state;
  const [toggling, setToggling] = useState(false);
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
  // A program set in Settings may not be on the PATH: sign in with it.
  const signInTarget = agent.programSet ? (agent.program ?? (agent.programSet === "desktop" ? undefined : agent.programSet)) : undefined;
  const quotedTarget = signInTarget && /\s/.test(signInTarget) ? `"${signInTarget}"` : signInTarget;
  const signIn = quotedTarget ? agent.install?.signIn.replace(/^\S+/, quotedTarget) : agent.install?.signIn;
  const hasOptions = agent.identifyAsOhMyGame !== undefined || agent.program !== undefined;
  return (
    <div className="settings-agent-detail">
      <header className="settings-detail-head">
        <IconButton label={t("settings.nav.agents")} onClick={() => navigate("/settings/agents")}>
          <ChevronLeft size="md" />
        </IconButton>
        <span className="settings-detail-mark">
          <SettingsMark id={agent.name} name={agent.title} />
        </span>
        <div className="settings-detail-title">
          <h1>{agent.title}</h1>
          <p>{agent.installed ? shortVersion(agent.version) : t("settings.agentNotFound")}</p>
        </div>
        <div className="settings-detail-actions">
          {agent.default ? (
            <Badge tone="outline">{t("settings.agentDefault")}</Badge>
          ) : agent.installed && !agent.hidden ? (
            <Button size="sm" onClick={() => void run(() => engine.run("config_set", { key: "chat.agent", value: agent.name }, { yes: true }))}>
              {t("settings.agentUse")}
            </Button>
          ) : null}
          <Switch checked={!agent.hidden} disabled={toggling} label={t("settings.agentShowToggle", { name: agent.title })} onChange={(on) => void toggleShown(on)} />
        </div>
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {agent.installed && agent.signedIn ? (
        <Group title={t("settings.agentAccount")}>
          <Row title={agent.account ?? agent.authDetail ?? t("settings.agentSignedIn")} description={agent.account && agent.authDetail ? agent.authDetail : undefined}>
            <Badge tone="success">{t("settings.agentSignedIn")}</Badge>
          </Row>
        </Group>
      ) : null}
      {agent.needs === "signIn" && signIn ? (
        <Group title={t("settings.agentSignIn")}>
          <Row title={t("settings.agentSignedOutTitle")} description={inShell() ? t("settings.agentSignInShell") : t("settings.agentSignInCopy")}>
            {inShell() ? <Button size="sm" variant="primary" onClick={() => void shellInvoke("open_terminal", { command: signIn }).catch(() => {})}>{t("settings.agentSignInOpen")}</Button> : null}
            <Button size="sm" onClick={() => void state.load()}>{t("settings.checkAgain")}</Button>
          </Row>
          <div className="settings-agent-command">
            <CopyCommand command={signIn} />
          </div>
        </Group>
      ) : null}
      {agent.needs === "key" ? (
        <Group title={t("settings.agentModel")}>
          <Row title={t("settings.agentNoKey")}>
            <Button size="sm" onClick={() => navigate("/settings/providers")}>{t("settings.nav.providers")}</Button>
          </Row>
        </Group>
      ) : null}
      {limits.length ? (
        <Group title={t("agentUsage.title")}>
          <AgentUsageRows limits={limits} agent={agent.name} />
        </Group>
      ) : null}
      {agent.installed && agent.needs !== "signIn" && agent.needs !== "key" ? <AgentModels key={`${agent.name}:${agent.program ?? ""}`} agent={agent.name} /> : null}
      {hasOptions ? (
        <Group title={t("settings.agentOptions")}>
          {agent.identifyAsOhMyGame !== undefined ? (
            <Row title={t("settings.claudeClient")} description={t("settings.claudeClientHint")}>
              <Switch checked={agent.identifyAsOhMyGame} label={t("settings.claudeClient")} onChange={(on) => void changeClaudeClient(on)} />
            </Row>
          ) : null}
          {agent.program !== undefined ? (
            <Row
              title={t("settings.agentProgram")}
              description={agent.programFixed ? t("settings.agentProgramEnv", { name: `OMG_${agent.name.toUpperCase().replaceAll("-", "_")}` }) : (agent.program ?? t("settings.agentNotFound"))}
            >
              {isLocal() && !agent.programFixed ? (
                <ProgramControl
                  agent={agent}
                  onChange={(next) => run(() => engine.run("chat_program", next ? { agent: agent.name, path: next } : { agent: agent.name }, { yes: true }))}
                />
              ) : null}
            </Row>
          ) : null}
        </Group>
      ) : null}
    </div>
  );
}

const CUSTOM_PROGRAM = "__custom__";

/** Labels a discovered candidate by its source and version (e.g. "Desktop app · v0.177.1"). */
function candidateLabel(candidate: ProgramCandidate): string {
  const source = candidate.source === "desktop" ? t("settings.agentProgramDesktop") : t("settings.agentProgramCli");
  const version = shortVersion(candidate.version);
  return version ? `${source} · ${version}` : source;
}

/** Program selector when multiple installations are discovered, or a plain path control otherwise. */
function ProgramControl({ agent, onChange }: { agent: AgentRow; onChange: (next: string) => Promise<void> }) {
  const candidates = agent.programCandidates;
  const [editingCustom, setEditingCustom] = useState(false);
  const [busy, setBusy] = useState(false);
  const placeholder = `/usr/local/bin/${agent.name}`;

  if (!candidates || candidates.length < 2) {
    return <TextControl label={t("settings.agentProgram")} placeholder={placeholder} value={agent.programSet ?? undefined} onChange={onChange} />;
  }

  const matched = agent.programSet
    ? candidates.find((candidate) => candidate.value === agent.programSet || (candidate.source === "path" && agent.program && candidate.path === agent.program))
    : undefined;
  const isCustom = Boolean(agent.programSet && !matched);

  const commit = async (next: string) => {
    setBusy(true);
    try {
      await onChange(next);
    } finally {
      setBusy(false);
    }
  };

  if (editingCustom) {
    return (
      <TextControl
        label={t("settings.agentProgram")}
        placeholder={placeholder}
        value={isCustom ? (agent.programSet ?? undefined) : undefined}
        startEditing
        onDone={() => setEditingCustom(false)}
        onChange={commit}
      />
    );
  }

  const selected = !agent.programSet ? "" : matched ? matched.value : CUSTOM_PROGRAM;
  const options = [
    { value: "", label: t("settings.agentProgramAuto"), description: candidateLabel(candidates[0]!) },
    ...candidates.map((candidate) => ({ value: candidate.value, label: candidateLabel(candidate), description: candidate.path })),
    { value: CUSTOM_PROGRAM, label: t("settings.agentProgramCustom"), ...(isCustom && agent.programSet ? { description: agent.programSet } : {}) },
  ];

  return (
    <>
      <Select
        size="sm"
        label={t("settings.agentProgram")}
        disabled={busy}
        value={selected}
        options={options}
        onChange={(next) => {
          if (next === CUSTOM_PROGRAM) {
            setEditingCustom(true);
            return;
          }
          if (next !== selected) void commit(next);
        }}
      />
      {isCustom ? (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditingCustom(true)}>
          {t("settings.change")}
        </Button>
      ) : null}
    </>
  );
}

/** Models offered by an agent (`omg chat models`), with a manual refresh button that bypasses the engine's cache. */
const FEW_AGENT_MODELS = 8;

function AgentModels({ agent }: { agent: string }) {
  const [models, setModels] = useState<ChatModel[]>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [showAll, setShowAll] = useState(false);
  const seq = useRef(0);

  const load = useCallback(
    async (refresh = false) => {
      const id = ++seq.current;
      if (refresh) setRefreshing(true);
      else setLoading(true);
      setError(undefined);
      try {
        const data = (await engine.run("chat_models", { agent, ...(refresh ? { refresh: true } : {}) })).data as { models: ChatModel[] };
        if (id !== seq.current) return;
        setModels(data.models);
      } catch (cause) {
        if (id !== seq.current) return;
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
  }, [load]);

  const list = models ?? [];
  const shown = showAll ? list : list.slice(0, FEW_AGENT_MODELS);
  return (
    <Group
      title={t("settings.providerModelsTitle")}
      actions={
        <Button size="sm" variant="ghost" icon={<RefreshCw size="sm" className={refreshing ? "spin" : undefined} />} disabled={loading || refreshing} onClick={() => void load(true)}>
          {t("settings.providerRefreshModels")}
        </Button>
      }
    >
      {error ? <Alert tone="danger" title={error} /> : null}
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
            const detail = [model.title !== model.id ? model.id : undefined, model.description].filter(Boolean).join(" · ");
            return (
              <Row
                key={model.id}
                compact
                title={
                  <>
                    {model.title}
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

/** Settings › Agents: the person's own instructions, which every chat's agent gets after OhMyGame's (`chat.instructions`). */
function AgentInstructions() {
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
    await config.change("chat.instructions", text.trim());
    setSaving(false);
    setDraft(undefined);
    setDone(true);
  };
  return (
    <Group title={t("settings.instructions")} description={t("settings.instructionsHint")} bare>
      <div className="agent-instructions-editor">
        {config.failed ? <Alert tone="danger" title={config.failed} /> : null}
        <Textarea
          value={text}
          rows={6}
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
  );
}

/** What this computer has for OhMyGame (`omg doctor`), checked again on asking, and the bundle for a problem report: in About. */
export function Diagnostics() {
  const local = isLocal();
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
          <Button size="sm" variant="ghost" disabled={checking} onClick={() => void check()}>
            {t("settings.checkAgain")}
          </Button>
          {local ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => void openLogs()}>
                {t("settings.openLogs")}
              </Button>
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
        <Row title={t("common.loading")} />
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
