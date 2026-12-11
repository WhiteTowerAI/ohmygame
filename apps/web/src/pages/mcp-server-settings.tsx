// Settings › MCP Server, as OhMyGame's (external-agents-settings.tsx): whether outside agents may use OhMyGame through
// `omg mcp` (`mcp.server`), the commands that connect Claude Code and Codex, what any other MCP client runs and the
// Skill it can copy, and the clients that have called (`omg mcp-clients`).
import { useCallback, useEffect, useState } from "react";
import { ago, engine, isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { Alert, CodeBlock, Switch } from "../ui/index.ts";
import { failure, Group, Row, useConfig } from "./settings.tsx";

interface Clients {
  enabled: boolean;
  connect: { command: string; args: string[]; env: Record<string, string>; skill?: string };
  clients: { name: string; lastUsedAt: string; calls: number }[];
}

/** Quoted for a shell only where it needs it. */
const quote = (part: string) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`);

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
  const env = Object.entries(data?.connect.env ?? {}).map(([name, value]) => `${name}=${value}`);
  const launch = data ? ["--", data.connect.command, ...data.connect.args] : [];
  const other = (part: string) => `${t("mcpServer.otherClients")} · ${part}`;

  return (
    <>
      <Group>
        <Row title={t("mcpServer.title")} description={t("mcpServer.description")}>
          <Switch label={t("mcpServer.title")} checked={enabled} onChange={(on) => void config.change("mcp.server", on ? "" : "off").then(load)} />
        </Row>
      </Group>
      {enabled && !data && !error ? (
        <Group title={t("mcpServer.connect")}>
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("common.loading")}</span>
            </span>
          </div>
        </Group>
      ) : null}
      {/* The commands run on the computer with OhMyGame; from a phone they are of no use. */}
      {enabled && data && !isLocal() ? (
        <Group title={t("mcpServer.connect")}>
          <Row title={t("mcpServer.computerOnly")} />
        </Group>
      ) : null}
      {enabled && data && isLocal() ? (
        <Group title={t("mcpServer.connect")}>
          <div className="settings-pad settings-form">
            <CodeBlock title="Claude Code" code={["claude", "mcp", "add", "--scope", "user", "ohmygame", ...env.flatMap((item) => ["-e", item]), ...launch].map(quote).join(" ")} />
            <CodeBlock title="Codex" code={["codex", "mcp", "add", "ohmygame", ...env.flatMap((item) => ["--env", item]), ...launch].map(quote).join(" ")} />
            <CodeBlock title={other(t("mcpServer.command"))} code={data.connect.command} />
            <CodeBlock title={other(t("mcpServer.arguments"))} code={data.connect.args.join("\n")} />
            {env.length ? <CodeBlock title={other(t("mcpServer.environment"))} code={env.join("\n")} /> : null}
            {data.connect.skill ? <CodeBlock title={t("mcpServer.skill")} code={data.connect.skill} /> : null}
          </div>
        </Group>
      ) : null}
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
