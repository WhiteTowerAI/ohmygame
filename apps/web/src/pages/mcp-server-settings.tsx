// Settings › External agents (route `/settings/mcpServer`): one-sentence copyable prompt for any external agent,
// terminal `omg` CLI status (with one-click macOS `/usr/local/bin` installation), collapsible terminal commands,
// the MCP server toggle (`mcp.server`), collapsible manual parameters, and recent MCP client connections (`omg mcp-clients`).
import { useCallback, useEffect, useState } from "react";
import { inShell, macWindow, shellInvoke } from "../appearance.ts";
import { ago, engine, useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { Alert, Badge, Button, CodeBlock, Collapsible, Skeleton, Switch, Tooltip } from "../ui/index.ts";
import { keep, kept } from "../kept.ts";
import { failure, Group, Row, useConfig } from "./settings-shared.tsx";

interface CliStatus {
  command: string;
  onPath: boolean;
  found?: string;
  shadowed?: boolean;
  stale?: boolean;
  macApp?: boolean;
  transient?: boolean;
}

interface Clients {
  enabled: boolean;
  connect: { command: string; args: string[]; env: Record<string, string>; skill?: string };
  cli?: CliStatus;
  clients: { name: string; lastUsedAt: string; calls: number }[];
}

interface InstallFeedback {
  tone: "info" | "success" | "danger";
  title: string;
  cancelled?: boolean;
}

/** Known clients by their product name; others as they call themselves. */
function clientLabel(name: string): string {
  const id = name.toLowerCase();
  if (id.includes("claude")) return "Claude Code";
  if (id.includes("codex")) return "Codex";
  return name;
}

/** POSIX single-quotes a macOS path only when needed. */
const quotePosix = (value: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);

function parentDir(file: string): string {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return slash > 0 ? file.slice(0, slash) : file;
}

export function McpServer() {
  const config = useConfig();
  const [data, setData] = useState<Clients | undefined>(() => kept<Clients>("mcp-clients"));
  const [error, setError] = useState<string>();
  const [installing, setInstalling] = useState(false);
  const [installFeedback, setInstallFeedback] = useState<InstallFeedback>();
  const load = useCallback(() => {
    engine.run("mcp_clients", {}).then(
      (result) => {
        setData(keep("mcp-clients", result.data as Clients));
        setError(undefined);
      },
      (cause: unknown) => setError(failure(cause)),
    );
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    const onCliChanged = () => load();
    addEventListener("omg-cli-changed", onCliChanged);
    return () => removeEventListener("omg-cli-changed", onCliChanged);
  }, [load]);

  const enabled = config.value("mcp.server") !== "off";
  const local = useCanManageHost();
  const env = Object.entries(data?.connect.env ?? {}).map(([name, value]) => `${name}=${value}`);
  const cli = data?.cli;
  const needsMacInstall = Boolean(cli?.macApp && !cli.onPath && !cli.transient && (!cli.shadowed || cli.stale));
  const canShellInstall = needsMacInstall && inShell() && macWindow();
  const showMacManual = needsMacInstall && (!canShellInstall || Boolean(installFeedback?.cancelled));
  const macManualCode = cli ? `sudo mkdir -p /usr/local/bin && sudo ln -sfn ${quotePosix(cli.command)} /usr/local/bin/omg && sudo ln -sfn ${quotePosix(cli.command)} /usr/local/bin/ohmygame` : "";

  const runInstallCli = async () => {
    setInstalling(true);
    setInstallFeedback(undefined);
    try {
      const result = (await shellInvoke("install_cli")) as {
        status?: "installed" | "partial" | "skipped" | "cancelled" | "transient";
        message?: string;
      };
      if (result?.status === "installed") {
        setInstallFeedback({ tone: "success", title: result.message || t("mcpServer.cliReady") });
        load();
      } else if (result?.status === "partial") {
        setInstallFeedback({ tone: "info", title: result.message || t("mcpServer.cliReady") });
        load();
      } else if (result?.status === "cancelled") {
        setInstallFeedback({ tone: "info", title: result.message || t("mcpServer.installCancelled"), cancelled: true });
      } else if (result?.status === "skipped" || result?.status === "transient") {
        setInstallFeedback({ tone: "info", title: result.message || t("mcpServer.cliRowTitle") });
      }
    } catch (cause) {
      setInstallFeedback({ tone: "danger", title: failure(cause) });
    } finally {
      setInstalling(false);
    }
  };

  return (
    <>
      {!local ? (
        <Group>
          <Row title={t("mcpServer.computerOnly")} compact />
        </Group>
      ) : (
        <>
          <Group title={t("mcpServer.promptTitle")} bare>
            <div className="mcp-prompt">
              <CodeBlock code={t(enabled ? "mcpServer.promptSentence" : "mcpServer.promptSentenceCli")} />
            </div>
          </Group>
          {installFeedback ? <Alert tone={installFeedback.tone} title={installFeedback.title} /> : null}
          <Group>
            {!data || cli ? (
              <Row title={t("mcpServer.cliRowTitle")} compact>
                {!cli ? (
                  <Skeleton width={120} height={14} />
                ) : cli.onPath ? (
                  <Tooltip content={cli.found ?? cli.command}>
                    <Badge tone="success">{t("mcpServer.cliReady")}</Badge>
                  </Tooltip>
                ) : canShellInstall ? (
                  <Button size="sm" variant="primary" disabled={installing} onClick={() => void runInstallCli()}>
                    {installing ? t("mcpServer.installing") : t("mcpServer.installCli")}
                  </Button>
                ) : cli.transient ? (
                  <span className="settings-folder-path is-muted is-sans">{t("mcpServer.cliTransient")}</span>
                ) : cli.shadowed ? (
                  <Tooltip content={cli.found ?? ""}>
                    <span className="settings-folder-path is-muted">{cli.found}</span>
                  </Tooltip>
                ) : (
                  <Tooltip content={parentDir(cli.command)}>
                    <span className="settings-folder-path is-muted is-sans">{t("mcpServer.cliNotOnPath")}</span>
                  </Tooltip>
                )}
              </Row>
            ) : null}
            <Collapsible title={t("mcpServer.terminalCommands")}>
              <div className="settings-pad settings-form">
                {showMacManual ? <CodeBlock title={t("mcpServer.installMacManual")} code={macManualCode} /> : null}
                <CodeBlock title={t("mcpServer.setupClaude")} code="omg setup claude" />
                <CodeBlock title={t("mcpServer.setupCodex")} code="omg setup codex" />
                <CodeBlock title={t("mcpServer.cliTitle")} code="omg --help" />
              </div>
            </Collapsible>
          </Group>
        </>
      )}
      <Group>
        <Row title={t("mcpServer.title")} compact>
          <Switch label={t("mcpServer.title")} checked={enabled} disabled={!local} onChange={(on) => void config.change("mcp.server", on ? "" : "off").then(load)} />
        </Row>
        {enabled && local ? (
          <Collapsible title={t("mcpServer.manual")}>
            <div className="settings-pad settings-form">
              {data ? (
                <>
                  <CodeBlock title={t("mcpServer.command")} code={data.connect.command} />
                  <CodeBlock title={t("mcpServer.arguments")} code={data.connect.args.join("\n")} />
                  {env.length ? <CodeBlock title={t("mcpServer.environment")} code={env.join("\n")} /> : null}
                  {data.connect.skill ? <CodeBlock title={t("mcpServer.skill")} code={data.connect.skill} /> : null}
                </>
              ) : (
                <p className="settings-note">{t("common.loading")}</p>
              )}
            </div>
          </Collapsible>
        ) : null}
      </Group>
      {enabled && data?.clients.length ? (
        <Group title={t("mcpServer.recent")}>
          {data.clients.map((client) => (
            <Row key={client.name} title={clientLabel(client.name)} description={t(client.calls === 1 ? "mcpServer.recentOne" : "mcpServer.recentDetail", { time: ago(client.lastUsedAt), count: client.calls })} />
          ))}
        </Group>
      ) : null}
      {error ? <Alert tone="danger" title={error} /> : null}
    </>
  );
}
