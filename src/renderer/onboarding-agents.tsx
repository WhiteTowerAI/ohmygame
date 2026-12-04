import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AgentModel } from "../shared/contracts.js";
import type {
  AgentRuntimeId,
  AgentRuntimeStatus,
} from "../shared/agent-runtimes.js";
import {
  listAgentRuntimes,
  loginAgentRuntime,
  notifyAgentModelsChanged,
  recheckAgentRuntime,
  updateAgentRuntime,
} from "./api.js";
import {
  Check,
  ChevronRight,
  LogIn,
  RefreshCw,
  Spinner,
  Terminal,
} from "./icons.js";
import { PROVIDER_ICONS } from "./provider-icons.js";
import { usePluginIcon } from "./plugin-mark-icon.js";
import { useExternalLink } from "./external-link.js";
import { t } from "./i18n.js";
import { Button } from "./ui/index.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { FluidList } from "./onboarding-list.js";

/**
 * Coding agent CLIs organized as iOS-style grouped lists:
 * - Installed CLIs sit at the very top for one-click activation.
 * - Uninstalled CLIs stay tucked in a quiet disclosure below Model Providers
 *   so newcomers aren't distracted by "Not installed" badges.
 * Discovery stays independent of provider loading and never enables a CLI automatically.
 */
export function OnboardingAgents({
  busy,
  models,
  selectedAgent,
  onSelectAgent,
  loadingRuntimes,
  onBusyChange,
  children,
}: {
  busy: boolean;
  models: readonly AgentModel[];
  selectedAgent: "pi" | AgentRuntimeId;
  onSelectAgent: (id: "pi" | AgentRuntimeId) => void;
  loadingRuntimes?: AgentRuntimeId[];
  onBusyChange: (busy: boolean) => void;
  children: ReactNode;
}) {
  const generation = useReadyRuntimeGeneration();
  const describedBy = useId();
  const [agents, setAgents] = useState<AgentRuntimeStatus[]>();
  const [error, setError] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [pending, setPending] = useState<AgentRuntimeId | "scan">();
  const [uninstalledOpen, setUninstalledOpen] = useState(false);
  const [login, setLogin] = useState<{
    id: AgentRuntimeId;
    url?: string;
    command?: string;
  }>();
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const link = useExternalLink();
  const loginId = useRef<AgentRuntimeId | undefined>(undefined);
  const revision = useRef(0);

  useEffect(() => {
    let active = true;
    const load = () => {
      const current = ++revision.current;
      void (async () => {
        if (loginId.current) await recheckAgentRuntime(loginId.current);
        return listAgentRuntimes();
      })()
        .then((loaded) => {
          if (!active || current !== revision.current) return;
          setAgents(loaded);
          setLoadError(undefined);
          if (
            loaded.some(
              (agent) =>
                agent.id === loginId.current &&
                agent.auth.status === "signed-in",
            )
          ) {
            loginId.current = undefined;
            setLogin(undefined);
            notifyAgentModelsChanged();
          }
        })
        .catch((cause) => {
          if (active && current === revision.current)
            setLoadError(errorMessage(cause));
        });
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      active = false;
      ++revision.current;
      window.removeEventListener("focus", load);
    };
  }, [generation]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!linkCopied) return;
    const timer = setTimeout(() => setLinkCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [linkCopied]);

  async function run(id: AgentRuntimeId | "scan", action: () => Promise<void>) {
    if (busy || pending) return;
    ++revision.current;
    setPending(id);
    onBusyChange(true);
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(undefined);
      onBusyChange(false);
    }
  }

  function remember(status: AgentRuntimeStatus) {
    setAgents((current) =>
      current?.map((agent) => (agent.id === status.id ? status : agent)),
    );
    if (status.auth.status === "signed-in" && loginId.current === status.id) {
      loginId.current = undefined;
      setLogin(undefined);
    }
  }

  async function recheck(id: AgentRuntimeId) {
    const agent = await recheckAgentRuntime(id);
    remember(agent);
    if (agent.installed) onSelectAgent(id);
    if (agent.installed && !agent.enabled) await useAgent(agent);
    else notifyAgentModelsChanged();
    if (
      agent.installed &&
      agent.auth.status === "signed-out" &&
      loginId.current !== id
    )
      await signIn(id);
  }

  async function useAgent(agent: AgentRuntimeStatus) {
    // A plugin's agent is turned on in Settings, which shows what it runs first.
    if (!agent.enabled && !agent.plugin) {
      remember(await updateAgentRuntime(agent.id, { enabled: true }));
      notifyAgentModelsChanged();
    }
  }

  async function signIn(id: AgentRuntimeId) {
    const started = await loginAgentRuntime(id);
    loginId.current = id;
    setCopied(false);
    setLogin({ id, ...started });
    if (started.url) await link.open(started.url);
  }

  function chooseInstalledAgent(agent: AgentRuntimeStatus) {
    setError(undefined);
    onSelectAgent(agent.id);
    const signedOut = agent.auth.status === "signed-out";
    const problem = hasDiagnosticProblem(agent);
    void run(agent.id, async () => {
      if (signedOut) {
        await useAgent(agent);
        await signIn(agent.id);
      } else if (problem) {
        await recheck(agent.id);
      } else {
        await useAgent(agent);
      }
    });
  }

  const installedAgents = (agents ?? []).filter((agent) => agent.installed);
  const uninstalledAgents = (agents ?? []).filter((agent) => !agent.installed);
  const selectedUninstalled = uninstalledAgents.some(
    (agent) => agent.id === selectedAgent,
  );
  const showUninstalled = uninstalledOpen || selectedUninstalled;
  const displayedError = error ?? loadError;
  const locked = busy || Boolean(pending);

  function renderAgentTray(agentId: AgentRuntimeId) {
    const showLogin = login && login.id === agentId;
    const showFailedLink = Boolean(link.failedUrl && selectedAgent === agentId);
    if (!showLogin && !showFailedLink) return null;
    return (
      <div className="onboarding-agent-tray">
        {showLogin ? (
          <div className="onboarding-agent-login" role="status">
            {login.url ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void run(login.id, () => link.open(login.url!))}
              >
                {t("codingAgents.openAgain")}
              </Button>
            ) : login.command ? (
              <div className="onboarding-agent-command">
                <span>{t("codingAgents.loginCommand")}</span>
                <code>{login.command}</code>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    void navigator.clipboard.writeText(login.command!).then(
                      () => setCopied(true),
                      (cause) => setError(errorMessage(cause)),
                    )
                  }
                >
                  {copied
                    ? t("codingAgents.copied")
                    : t("codingAgents.copyCommand")}
                </Button>
              </div>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={locked}
              onClick={() => void run(login.id, () => recheck(login.id))}
            >
              {t("codingAgents.recheck")}
            </Button>
          </div>
        ) : null}
        {showFailedLink ? (
          <div className="onboarding-agent-login" role="alert">
            <span>{t("common.openLinkFailed")}</span>
            <code>{link.failedUrl}</code>
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                void navigator.clipboard.writeText(link.failedUrl!).then(
                  () => setLinkCopied(true),
                  (cause) => setError(errorMessage(cause)),
                )
              }
            >
              {linkCopied ? t("common.copied") : t("common.copyLink")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="onboarding-connect-stack">
      {installedAgents.length > 0 ? (
        <section
          className="onboarding-section"
          aria-label={t("onboarding.detectedAgents")}
        >
          <div className="onboarding-section-head">
            <span className="onboarding-section-title">
              {t("onboarding.detectedAgents")}
            </span>
          </div>
          <div className="onboarding-card">
            <FluidList>
              {installedAgents.map((agent) => {
                const ready =
                  agent.enabled &&
                  models.some((model) => model.provider === agent.id);
                const checking =
                  pending === agent.id || loadingRuntimes?.includes(agent.id);
                const problem = hasDiagnosticProblem(agent);
                const signedOut = agent.auth.status === "signed-out";
                const isSelected = selectedAgent === agent.id;
                const statusId = `${describedBy}-${agent.id}-status`;
                const statusLabel = signedOut
                  ? t("onboarding.agentSignedOut")
                  : problem
                    ? t("codingAgents.recheck")
                    : ready
                      ? t("onboarding.agentReady")
                      : undefined;
                return (
                  <div
                    key={agent.id}
                    className="onboarding-list-item"
                    data-fluid-row
                  >
                    <div
                      className={`onboarding-row${isSelected ? " is-selected" : ""}`}
                      role="group"
                      aria-label={agent.name}
                    >
                      <button
                        type="button"
                        className="onboarding-row-main"
                        aria-label={agent.name}
                        aria-describedby={
                          checking || statusLabel ? statusId : undefined
                        }
                        aria-pressed={isSelected}
                        disabled={locked || Boolean(checking)}
                        onClick={() => chooseInstalledAgent(agent)}
                      >
                        <OnboardingAgentMark agent={agent} />
                        <span className="onboarding-row-copy">
                          <strong className="onboarding-row-title">
                            {agent.name}
                          </strong>
                          {/* Under "Detected on this device", "installed" goes without saying. */}
                          {checking || statusLabel ? (
                            <small
                              id={statusId}
                              className={`onboarding-row-meta${ready ? " is-ready" : ""}`}
                            >
                              {checking ? (
                                <>
                                  <Spinner size="xs" aria-hidden="true" />
                                  {t("common.loading")}
                                </>
                              ) : (
                                statusLabel
                              )}
                            </small>
                          ) : null}
                        </span>
                      </button>
                      <div className="onboarding-row-actions">
                        {checking ? (
                          <Spinner size="sm" aria-label={t("common.loading")} />
                        ) : signedOut ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={<LogIn size="sm" />}
                            disabled={locked}
                            onClick={() => chooseInstalledAgent(agent)}
                          >
                            {t("common.signIn")}
                          </Button>
                        ) : problem ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={locked}
                            onClick={() =>
                              void run(agent.id, () => recheck(agent.id))
                            }
                          >
                            {t("codingAgents.recheck")}
                          </Button>
                        ) : ready && isSelected ? (
                          <span
                            className="onboarding-selected-check"
                            aria-label={t("onboarding.selected")}
                          >
                            <Check size="md" aria-hidden="true" />
                          </span>
                        ) : (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={locked}
                            onClick={() => chooseInstalledAgent(agent)}
                          >
                            {t("onboarding.useAgent")}
                          </Button>
                        )}
                      </div>
                    </div>
                    {renderAgentTray(agent.id)}
                  </div>
                );
              })}
            </FluidList>
          </div>
        </section>
      ) : null}

      {children}

      {uninstalledAgents.length > 0 ? (
        <section
          className="onboarding-section onboarding-uninstalled-section"
          aria-label={t("onboarding.localAgents")}
        >
          <button
            type="button"
            className="onboarding-disclosure"
            aria-expanded={showUninstalled}
            disabled={locked}
            onClick={() => setUninstalledOpen((open) => !open)}
          >
            <Terminal size="sm" aria-hidden="true" />
            <span>
              {t("onboarding.otherAgents", {
                names: uninstalledAgents.map((agent) => agent.name).join(" · "),
              })}
            </span>
            <ChevronRight
              size="sm"
              className={`onboarding-disclosure-caret${showUninstalled ? " is-open" : ""}`}
              aria-hidden="true"
            />
          </button>
          {showUninstalled ? (
            <div className="onboarding-card onboarding-uninstalled-card">
              <FluidList>
                {uninstalledAgents.map((agent) => {
                  const installUrl = agent.diagnostics.find(
                    (diagnostic) => diagnostic.code === "not-installed",
                  )?.command;
                  const statusId = `${describedBy}-${agent.id}-status`;
                  const checking = pending === agent.id;
                  return (
                    <div
                      key={agent.id}
                      className="onboarding-list-item"
                      data-fluid-row
                    >
                      <div
                        className="onboarding-row"
                        role="group"
                        aria-label={agent.name}
                      >
                        <div className="onboarding-row-info">
                          <OnboardingAgentMark agent={agent} />
                          <span className="onboarding-row-copy">
                            <strong className="onboarding-row-title">
                              {agent.name}
                            </strong>
                            <small
                              id={statusId}
                              className="onboarding-row-meta is-muted"
                            >
                              {t("codingAgents.notInstalled")}
                            </small>
                          </span>
                        </div>
                        <div className="onboarding-row-actions">
                          {installUrl ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={locked}
                              onClick={() => {
                                onSelectAgent(agent.id);
                                void run(agent.id, () => link.open(installUrl));
                              }}
                            >
                              {t("codingAgents.installGuide")}
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={locked || checking}
                            onClick={() => {
                              onSelectAgent(agent.id);
                              void run(agent.id, () => recheck(agent.id));
                            }}
                          >
                            {checking ? (
                              <Spinner size="xs" aria-hidden="true" />
                            ) : null}
                            {t("codingAgents.recheck")}
                          </Button>
                        </div>
                      </div>
                      {renderAgentTray(agent.id)}
                    </div>
                  );
                })}
              </FluidList>
            </div>
          ) : null}
        </section>
      ) : null}

      {!agents && !displayedError ? (
        <p className="onboarding-subtle-status" role="status">
          <Spinner size="xs" aria-hidden="true" />
          {t("codingAgents.checking")}
        </p>
      ) : null}

      {displayedError ? (
        <div className="onboarding-agent-error-row" role="alert">
          <span className="onboarding-error">{displayedError}</span>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("agents.rescan")}
            disabled={locked}
            icon={
              <RefreshCw
                size="sm"
                className={pending === "scan" ? "spin" : undefined}
              />
            }
            onClick={() =>
              void run("scan", async () => {
                setAgents(await listAgentRuntimes(true));
                setLoadError(undefined);
                notifyAgentModelsChanged();
              })
            }
          >
            {t("agents.rescan")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function hasDiagnosticProblem(agent: AgentRuntimeStatus): boolean {
  return agent.diagnostics.some(
    (diagnostic) =>
      diagnostic.code === "runtime-incompatible" ||
      diagnostic.code === "probe-failed" ||
      diagnostic.code === "models-unavailable",
  );
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** An agent's logo: built in, else its plugin's own icon, else a terminal. */
function OnboardingAgentMark({ agent }: { agent: AgentRuntimeStatus }) {
  const pluginIcon = usePluginIcon(agent.iconRevision ? agent.id : undefined, agent.iconRevision);
  const icon = PROVIDER_ICONS[agent.id] ?? (pluginIcon ? { src: pluginIcon, tone: "color" as const } : undefined);
  return (
    <span className={`settings-provider-mark${icon ? ` is-${icon.tone}` : " is-fallback"}`} aria-hidden="true">
      {/* A plugin's icon loading keeps the space empty, rather than flashing the terminal. */}
      {icon ? <img src={icon.src} alt="" /> : pluginIcon === undefined && agent.iconRevision ? null : <Terminal size="md" />}
    </span>
  );
}
