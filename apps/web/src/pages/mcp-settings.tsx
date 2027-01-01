// Settings › MCP connections, as OhMyGame's: MCP servers every project's agents get (`omg mcp-server`), each an
// address or a command, on or off. Added by address, by command, or by pasting another app's `mcpServers`. Values of
// headers and variables are secrets: they're never shown again, and a name alone keeps the saved value. The
// commands run on this computer, so a paired phone sees the list, but doesn't add, change, or toggle them.
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { engine, useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { ExternalLink, Pencil, Trash2 } from "../icons.ts";
import { Alert, Badge, Button, Dialog, Field, IconButton, Input, SegmentedControl, Switch, Textarea, useConfirm, useToast } from "../ui/index.ts";
import { failure, Group, Row } from "./settings-shared.tsx";

interface McpServer {
  name: string;
  enabled: boolean;
  command?: string;
  args?: string[];
  url?: string;
  env: string[];
  headers: string[];
}

/** A command line as words: quotes keep spaces in one. */
export function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]!);
}
const quoted = (parts: string[]) => parts.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ");
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

interface TestState {
  status: "testing" | "connected" | "needs_auth" | "failed";
  toolCount?: number;
  error?: string;
}

interface AuthState {
  authorizationUrl: string;
  callback: string;
  busy?: boolean;
  error?: string;
}

export function McpConnections() {
  const [servers, setServers] = useState<McpServer[]>();
  const [failed, setFailed] = useState<string>();
  const [editing, setEditing] = useState<McpServer | "new">();
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [auths, setAuths] = useState<Record<string, AuthState>>({});
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const local = useCanManageHost();
  const load = useCallback(async () => {
    try {
      setServers(((await engine.run("mcp_list", {})).data as { servers: McpServer[] }).servers);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => void load(), [load]);
  const run = async (entry: string, input: Record<string, unknown>) => {
    try {
      await engine.run(entry, input, { yes: true });
    } catch (cause) {
      toast({ title: t("settings.mcp.failed"), description: failure(cause), tone: "danger" });
    }
    await load();
  };
  const testServer = async (name: string) => {
    setTests((prev) => ({ ...prev, [name]: { status: "testing" } }));
    try {
      const data = (await engine.run("mcp_test", { name })).data as { status: "connected" | "needs_auth" | "failed"; toolCount: number; error?: string };
      setTests((prev) => ({ ...prev, [name]: data }));
    } catch (cause) {
      setTests((prev) => ({ ...prev, [name]: { status: "failed", error: failure(cause) } }));
    }
  };
  const startAuth = async (name: string) => {
    setTests((prev) => ({ ...prev, [name]: { status: "testing" } }));
    try {
      const data = (await engine.run("mcp_auth_start", { name }, { yes: true })).data as { authorizationUrl: string };
      setAuths((prev) => ({ ...prev, [name]: { authorizationUrl: data.authorizationUrl, callback: "" } }));
      setTests((prev) => ({ ...prev, [name]: { status: "needs_auth" } }));
    } catch (cause) {
      setTests((prev) => ({ ...prev, [name]: { status: "failed", error: failure(cause) } }));
    }
  };
  const authsRef = useRef(auths);
  authsRef.current = auths;
  const checkingAuthRef = useRef(new Set<string>());
  const completeAuth = useCallback(
    async (name: string, auto = false) => {
      const current = authsRef.current[name];
      if (!current || current.busy || (auto && checkingAuthRef.current.has(name))) return;
      if (auto) checkingAuthRef.current.add(name);
      const callback = auto ? "" : current.callback.trim();
      if (!auto) {
        setAuths((prev) => {
          const entry = prev[name];
          return entry ? { ...prev, [name]: { ...entry, busy: true, error: undefined } } : prev;
        });
      }
      try {
        const data = (await engine.run("mcp_auth_complete", { name, ...(callback ? { callback } : {}) }, { yes: true })).data as {
          status: "connected" | "needs_auth" | "failed";
          toolCount: number;
          error?: string;
        };
        setAuths((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        setTests((prev) => ({ ...prev, [name]: data }));
        await load();
      } catch (cause) {
        const code = (cause as { body?: { code?: string } }).body?.code;
        if (auto && code === "invalid_input") return;
        setAuths((prev) => {
          const entry = prev[name];
          if (!entry || (auto && entry.busy)) return prev;
          return { ...prev, [name]: { ...entry, ...(auto ? {} : { busy: false }), error: failure(cause) } };
        });
      } finally {
        if (auto) checkingAuthRef.current.delete(name);
      }
    },
    [load],
  );
  const hasPendingAuth = Object.keys(auths).length > 0;
  useEffect(() => {
    if (!hasPendingAuth) return;
    const onFocus = () => {
      for (const name of Object.keys(authsRef.current)) void completeAuth(name, true);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [hasPendingAuth, completeAuth]);
  return (
    <>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <Group
        description={t("settings.mcp.description")}
        label={t("settings.nav.mcp")}
        actions={
          local ? (
            <Button size="sm" onClick={() => setEditing("new")}>
              {t("settings.mcp.add")}
            </Button>
          ) : null
        }
      >
        {!servers && !failed ? (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("common.loading")}</span>
            </span>
          </div>
        ) : null}
        {servers && !servers.length ? (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("settings.mcp.empty")}</span>
            </span>
          </div>
        ) : null}
        {servers?.map((server) => {
          const test = tests[server.name];
          const auth = auths[server.name];
          return (
            <Fragment key={server.name}>
              <Row
                title={server.name}
                description={[server.command ? quoted([server.command, ...(server.args ?? [])]) : server.url, ...(server.env.length || server.headers.length ? [t("settings.mcp.secrets", { names: [...server.env, ...server.headers].join(", ") })] : [])].join(" · ")}
              >
                {local ? (
                  <Button size="sm" variant="ghost" disabled={test?.status === "testing"} onClick={() => void testServer(server.name)}>
                    {test?.status === "testing" ? t("settings.mcp.testing") : t("settings.mcp.test")}
                  </Button>
                ) : null}
                <Switch checked={server.enabled} disabled={!local} label={t("settings.mcp.enable", { name: server.name })} onChange={(checked) => void run("mcp_update", { name: server.name, enabled: checked })} />
                {local ? (
                  <>
                    <IconButton size="sm" label={t("settings.mcp.edit", { name: server.name })} onClick={() => setEditing(server)}>
                      <Pencil size="sm" />
                    </IconButton>
                    <IconButton
                      size="sm"
                      label={t("settings.mcp.delete", { name: server.name })}
                      onClick={async () => {
                        if (await confirm({ title: t("settings.mcp.deleteTitle"), description: t("settings.mcp.deleteNote", { name: server.name }), confirmLabel: t("files.delete"), danger: true })) await run("mcp_remove", { name: server.name });
                      }}
                    >
                      <Trash2 size="sm" />
                    </IconButton>
                  </>
                ) : null}
              </Row>
              {test && test.status !== "testing" ? (
                <div className="mcp-status-row">
                  <Badge tone={test.status === "connected" ? "success" : test.status === "needs_auth" ? "outline" : "danger"}>
                    {test.status === "connected"
                      ? t("settings.mcp.connectedTools", { count: test.toolCount ?? 0 })
                      : test.status === "needs_auth"
                        ? t("settings.mcp.needsAuth")
                        : t("settings.mcp.testFailed")}
                  </Badge>
                  {test.status === "failed" && test.error ? <span className="settings-meta">{test.error}</span> : null}
                  {test.status === "needs_auth" && server.url && !auth ? (
                    <Button size="sm" variant="ghost" onClick={() => void startAuth(server.name)}>
                      {t("settings.mcp.authorize")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {auth ? (
                <div className="mcp-auth-box">
                  <div className="mcp-auth-links">
                    <a className="ui-button ui-button-secondary ui-button-sm" href={auth.authorizationUrl} target="_blank" rel="noreferrer">
                      {t("settings.mcp.openAuth")} <ExternalLink size="sm" />
                    </a>
                    <span className="settings-meta">{t("settings.mcp.authHint")}</span>
                  </div>
                  <div className="mcp-auth-complete">
                    <Input
                      size="sm"
                      value={auth.callback}
                      placeholder={t("settings.mcp.callbackPlaceholder")}
                      spellCheck={false}
                      disabled={auth.busy}
                      onChange={(event) => setAuths((prev) => ({ ...prev, [server.name]: { ...auth, callback: event.target.value } }))}
                    />
                    <Button size="sm" variant="primary" disabled={auth.busy} onClick={() => void completeAuth(server.name)}>
                      {t("settings.mcp.completeAuth")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={auth.busy}
                      onClick={() => {
                        void engine.run("mcp_auth_complete", { name: server.name, cancel: true }).catch(() => {});
                        setAuths((prev) => {
                          const next = { ...prev };
                          delete next[server.name];
                          return next;
                        });
                      }}
                    >
                      {t("common.cancel")}
                    </Button>
                  </div>
                  {auth.error ? <Alert tone="danger" title={auth.error} /> : null}
                </div>
              ) : null}
            </Fragment>
          );
        })}
      </Group>
      {editing ? (
        <McpDialog
          server={editing === "new" ? undefined : editing}
          onClose={() => setEditing(undefined)}
          onSaved={async () => {
            setEditing(undefined);
            await load();
          }}
        />
      ) : null}
      {confirmDialog}
    </>
  );
}

type Way = "url" | "command" | "paste";

function McpDialog({ server, onClose, onSaved }: { server?: McpServer; onClose: () => void; onSaved: () => Promise<void> }) {
  const [way, setWay] = useState<Way>(server?.command ? "command" : "url");
  const [name, setName] = useState(server?.name ?? "");
  const [url, setUrl] = useState(server?.url ?? "");
  const [command, setCommand] = useState(server?.command ? quoted([server.command, ...(server.args ?? [])]) : "");
  // Saved values aren't shown again: a name alone keeps its value.
  const [headers, setHeaders] = useState(server?.headers.join("\n") ?? "");
  const [env, setEnv] = useState(server?.env.join("\n") ?? "");
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (way === "paste") {
        let servers: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }>;
        try {
          const value = JSON.parse(pasted) as unknown;
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("bad");
          const candidate = "mcpServers" in value ? (value as { mcpServers?: unknown }).mcpServers : value;
          if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new Error("bad");
          servers = candidate as typeof servers;
        } catch {
          throw new Error(t("settings.mcp.badJson"));
        }
        if (!Object.keys(servers).length) throw new Error(t("settings.mcp.noServers"));
        for (const [key, each] of Object.entries(servers))
          await engine.run(
            "mcp_add",
            {
              name: key,
              ...(each.url ? { url: each.url, header: Object.entries(each.headers ?? {}).map(([header, value]) => `${header}: ${value}`) } : { command: [each.command ?? "", ...(each.args ?? [])], env: Object.entries(each.env ?? {}).map(([variable, value]) => `${variable}=${value}`) }),
            },
            { yes: true },
          );
      } else {
        const input = way === "url" ? { url: url.trim(), header: lines(headers) } : { command: words(command), env: lines(env) };
        await engine.run(server ? "mcp_update" : "mcp_add", { name: server?.name ?? name.trim(), ...input }, { yes: true });
      }
      await onSaved();
    } catch (cause) {
      setError(failure(cause));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="md"
      title={server ? t("settings.mcp.editTitle", { name: server.name }) : t("settings.mcp.add")}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" type="submit" form="mcp-server" disabled={busy}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        id="mcp-server"
        className="mcp-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {error ? <Alert tone="danger" title={error} /> : null}
        <SegmentedControl
          label={t("settings.mcp.way")}
          value={way}
          onChange={setWay}
          disabled={busy}
          options={[
            { value: "url", label: t("settings.mcp.byUrl") },
            { value: "command", label: t("settings.mcp.byCommand") },
            ...(server ? [] : [{ value: "paste" as const, label: t("settings.mcp.byPaste") }]),
          ]}
        />
        {way !== "paste" && !server ? (
          <Field label={t("settings.mcp.name")} hint={t("settings.mcp.nameHint")}>
            {(props) => <Input {...props} value={name} onChange={(event) => setName(event.target.value)} placeholder="files" spellCheck={false} disabled={busy} />}
          </Field>
        ) : null}
        {way === "url" ? (
          <>
            <Field label={t("settings.mcp.url")}>
              {(props) => <Input {...props} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/mcp" spellCheck={false} disabled={busy} />}
            </Field>
            <Field label={t("settings.mcp.headers")} hint={server ? t("settings.mcp.keepHint") : t("settings.mcp.secretHint")}>
              {(props) => <Textarea {...props} value={headers} onChange={(event) => setHeaders(event.target.value)} placeholder="Authorization: Bearer …" rows={3} spellCheck={false} disabled={busy} />}
            </Field>
          </>
        ) : null}
        {way === "command" ? (
          <>
            <Field label={t("settings.mcp.command")}>
              {(props) => <Input {...props} value={command} onChange={(event) => setCommand(event.target.value)} placeholder="npx -y @modelcontextprotocol/server-filesystem ." spellCheck={false} disabled={busy} />}
            </Field>
            <Field label={t("settings.mcp.env")} hint={server ? t("settings.mcp.keepHint") : t("settings.mcp.secretHint")}>
              {(props) => <Textarea {...props} value={env} onChange={(event) => setEnv(event.target.value)} placeholder="API_KEY=…" rows={3} spellCheck={false} disabled={busy} />}
            </Field>
          </>
        ) : null}
        {way === "paste" ? (
          <Field label={t("settings.mcp.json")} hint={t("settings.mcp.pasteHint")}>
            {(props) => <Textarea {...props} value={pasted} onChange={(event) => setPasted(event.target.value)} placeholder={'{ "mcpServers": { "files": { "command": "npx", "args": ["-y", "…"] } } }'} rows={8} spellCheck={false} disabled={busy} />}
          </Field>
        ) : null}
      </form>
    </Dialog>
  );
}
