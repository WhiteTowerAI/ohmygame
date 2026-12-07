// Settings' Agents and This computer sections: each agent's state, the instructions every chat gets, what this computer
// has, and moving over from the old app.
import { AppImportDialog, useAppImport } from "./app-import.tsx";
import { useCallback, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { CircleCheck, CircleX, ExternalLink, RefreshCw, TriangleAlert } from "../icons.ts";
import { Alert, Badge, Button, IconButton, Textarea } from "../ui/index.ts";
import { CopyCommand } from "./parts.tsx";
import { AgentUsageInline } from "./agent-usage.tsx";
import type { AgentLimit } from "@omg/protocol";
import { failure, Group, Row, SettingsMark, useConfig } from "./settings.tsx";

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
export function checkTitle(name: string): string {
  if (name.startsWith("Plugin ")) return t("settings.check.plugin", { name: name.slice("Plugin ".length) });
  const key = { Engine: "engine", Agents: "agents", Playtests: "playtests", Plugins: "plugins", "Local network": "network", Account: "account", "Old app": "app", Updates: "updates" }[name];
  return key ? t(`settings.check.${key}`) : name;
}

const MARKS = { ok: CircleCheck, warn: TriangleAlert, fail: CircleX };

interface AgentRow {
  name: string;
  title: string;
  installed: boolean;
  default: boolean;
  version?: string;
  install?: { command: string; url: string; signIn: string };
  /** What it needs before its own models answer: its program signed in, or (Pi) a language model's key. */
  needs?: "signIn" | "key";
}

/** "2.1.337 (Claude Code)" or "codex-cli 0.172.0" as OhMyGame shows them: v2.1.337. */
const shortVersion = (version?: string) => {
  const number = version?.match(/\d+(?:\.\d+)+/)?.[0];
  return number ? `v${number}` : version;
};

/** The coding agents chats use (`omg chat agents`): which are here, their versions, and the one new chats start with. */
export function Agents() {
  const [agents, setAgents] = useState<AgentRow[]>();
  const [failed, setFailed] = useState<string>();
  /** Claude Code's and Codex's subscription windows (`omg chat limits`), by agent; shown once known. */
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
    // Installed in a terminal meanwhile: seen when the person comes back.
    addEventListener("focus", load);
    return () => removeEventListener("focus", load);
  }, [load]);
  const choose = async (name: string) => {
    try {
      await engine.run("config_set", { key: "chat.agent", value: name }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  if (!agents && !failed) return null;
  const here = agents?.filter((agent) => agent.installed) ?? [];
  const more = agents?.filter((agent) => !agent.installed) ?? [];
  // As OhMyGame's: each agent's mark, name and state, the default marked; what it still needs under its name. The
  // ones to add after: how to install each, and where other agents come from.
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
      {failed ? <Row title={failed} /> : null}
      {here.map((agent) => (
        <Row
          key={agent.name}
          className="settings-agent-row"
          icon={<SettingsMark id={agent.name} name={agent.title} />}
          title={
            <>
              {agent.title}
              {agent.default ? <Badge tone="outline">{t("settings.agentDefault")}</Badge> : null}
            </>
          }
          description={
            <>
              {[t("settings.agentInstalled"), shortVersion(agent.version), agent.needs === "signIn" ? t("settings.agentSignedOut") : agent.needs === "key" ? t("settings.agentNoKey") : undefined].filter(Boolean).join(" · ")}
              {agent.needs === "signIn" && agent.install ? <CopyCommand command={agent.install.signIn} /> : null}
            </>
          }
        >
          {limits[agent.name]?.length ? <AgentUsageInline limits={limits[agent.name]!} agent={agent.name} compact /> : null}
          {!agent.default ? (
            <Button size="sm" onClick={() => void choose(agent.name)}>
              {t("settings.agentUse")}
            </Button>
          ) : null}
        </Row>
      ))}
    </Group>
    {agents ? (
      <Group title={t("settings.agentsMore")} description={t("settings.agentsMoreHint")}>
        {more.map((agent) => (
          <Row
            key={agent.name}
            className="settings-agent-row"
            icon={<SettingsMark id={agent.name} name={agent.title} />}
            title={agent.title}
            description={
              <>
                {agent.install ? (
                  <a className="settings-agent-guide" href={agent.install.url} target="_blank" rel="noreferrer">
                    {t("chat.installGuide")}
                    <ExternalLink size="sm" />
                  </a>
                ) : (
                  t("settings.agentMissing")
                )}
                {agent.install ? <CopyCommand command={agent.install.command} /> : null}
              </>
            }
          />
        ))}
        <Row title={t("settings.agentsOther")} description={t("settings.agentsOtherHint")}>
          <Button size="sm" onClick={() => navigate("/plugins")}>
            {t("settings.agentsOtherOpen")}
          </Button>
        </Row>
      </Group>
    ) : null}
    <AgentInstructions />
    </>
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

/** This computer: `omg doctor`'s checks, one row each, and its diagnostics zip. */
export function Computer() {
  const local = isLocal();
  const [checks, setChecks] = useState<Check[]>();
  const [checking, setChecking] = useState(false);
  const check = useCallback(async () => {
    setChecking(true);
    try {
      setChecks(((await engine.run("doctor", {})).data as { checks: Check[] }).checks);
    } catch {
      setChecks(undefined);
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => void check(), [check]);
  return (
    <>
      <Group
        description={t(local ? "settings.computerHintLocal" : "settings.computerHint")}
        label={t("settings.nav.computer")}
        actions={
          <>
            <Button size="sm" variant="ghost" disabled={checking} onClick={() => void check()}>
              {t("settings.checkAgain")}
            </Button>
            {local ? (
              <Button size="sm" variant="ghost" onClick={() => (location.href = "/v1/doctor-bundle")}>
                {t("settings.diagnostics")}
              </Button>
            ) : null}
          </>
        }
      >
        {(checks ?? []).map((item) => {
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
      </Group>
      <AppImportGroup />
    </>
  );
}

/** Bringing the OhMyGame app's games and settings over again (app-import.tsx). */
function AppImportGroup() {
  const { plan, check } = useAppImport();
  const [open, setOpen] = useState(false);
  return (
    <Group label={t("appImport.row")}>
      <Row title={t("appImport.row")} description={plan?.count ? t("appImport.rowSome", { count: plan.count }) : t("appImport.rowNone")}>
        <Button size="sm" disabled={!plan?.count} onClick={() => setOpen(true)}>
          {t("appImport.rowButton")}
        </Button>
      </Row>
      {plan ? <AppImportDialog plan={plan} open={open} onClose={() => setOpen(false)} onDone={check} /> : null}
    </Group>
  );
}
