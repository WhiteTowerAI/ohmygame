// Settings › External agents (route `/settings/mcpServer`): how outside agents and terminals use OhMyGame via the
// `omg` CLI + Skill (`omg setup claude` / `omg setup codex`), the MCP server toggle (`mcp.server`), collapsible
// manual parameters for other MCP clients, and recent MCP client connections (`omg mcp-clients`).
import { useCallback, useEffect, useState } from "react";
import { ago, engine, isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { Alert, CodeBlock, Collapsible, Switch } from "../ui/index.ts";
import { failure, Group, Row, useConfig } from "./settings.tsx";

interface Clients {
  enabled: boolean;
  connect: { command: string; args: string[]; env: Record<string, string>; skill?: string };
  clients: { name: string; lastUsedAt: string; calls: number }[];
}

/** Known clients by their product name; others as they call themselves. */
function clientLabel(name: string): string {
  const id = name.toLowerCase();
  if (id.includes("claude")) return "Claude Code";
  if (id.includes("codex")) return "Codex";
  return name;
}

export function McpServer() {
  const config = useConfig();
  const [data, setData] = useState<Clients>();
  const [error, setError] = useState<string>();
  const load = useCallback(() => {
    engine.run("mcp_clients", {}).then(
      (result) => setData(result.data as Clients),
      (cause: unknown) => setError(failure(cause)),
    );
  }, []);
  useEffect(load, [load]);
  const enabled = config.value("mcp.server") !== "off";
  const local = isLocal();
  const env = Object.entries(data?.connect.env ?? {}).map(([name, value]) => `${name}=${value}`);

  return (
    <>
      <Group title={t("mcpServer.quickTitle")} description={t("mcpServer.quickDescription")}>
        {!local ? (
          <Row title={t("mcpServer.computerOnly")} />
        ) : (
          <div className="settings-pad settings-form">
            <CodeBlock title={t("mcpServer.setupClaude")} code="omg setup claude" />
            <CodeBlock title={t("mcpServer.setupCodex")} code="omg setup codex" />
            <CodeBlock title={t("mcpServer.cliTitle")} code="omg --help" />
          </div>
        )}
      </Group>
      <Group title={t("mcpServer.mcpTitle")}>
        <Row title={t("mcpServer.title")} description={t("mcpServer.description")}>
          <Switch label={t("mcpServer.title")} checked={enabled} disabled={!local} onChange={(on) => void config.change("mcp.server", on ? "" : "off").then(load)} />
        </Row>
        {enabled && local && !data && !error ? (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("common.loading")}</span>
            </span>
          </div>
        ) : null}
        {enabled && local && data ? (
          <Collapsible title={t("mcpServer.manual")}>
            <div className="settings-pad settings-form">
              <CodeBlock title={t("mcpServer.command")} code={data.connect.command} />
              <CodeBlock title={t("mcpServer.arguments")} code={data.connect.args.join("\n")} />
              {env.length ? <CodeBlock title={t("mcpServer.environment")} code={env.join("\n")} /> : null}
              {data.connect.skill ? <CodeBlock title={t("mcpServer.skill")} code={data.connect.skill} /> : null}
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
