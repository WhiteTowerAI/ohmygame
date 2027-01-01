// Shared native editor for user-configured plugin endpoints (`manifest.endpoints`, `plugin_endpoint_*`).
// Reused by both Plugins › Settings and Settings › Providers › <plugin> so endpoint custody and UX stay identical.
import type { EngineClient } from "@omg/client";
import { isLoopbackHostname } from "@omg/protocol";
import { type FormEvent, useId, useState } from "react";
import { engine } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { Pencil, Plus, Server, Trash2 } from "../icons.ts";
import { Alert, Badge, Button, Checkbox, Dialog, Field, IconButton, Input, Spinner, useConfirm } from "../ui/index.ts";
import { failure, Group, Row } from "./settings-shared.tsx";

export interface PluginEndpointsSpec {
  title?: Words;
  about: Words;
}

export interface PluginEndpointRow {
  id: string;
  label?: string;
  url: string;
  hasSecret: boolean;
}

const slugifyId = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

function parseHttpUrl(raw: string): URL | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const isNonLoopbackHttp = (url: URL | undefined): boolean => Boolean(url && url.protocol === "http:" && !isLoopbackHostname(url.hostname));

function EndpointDialog({
  client = engine,
  plugin,
  existing,
  existingIds,
  onClose,
  onSaved,
}: {
  client?: EngineClient;
  plugin: string;
  existing?: PluginEndpointRow;
  existingIds: ReadonlySet<string>;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const formId = useId();
  const editing = Boolean(existing);
  const [label, setLabel] = useState(existing?.label ?? "");
  const [id, setId] = useState(existing?.id ?? "");
  const [idTouched, setIdTouched] = useState(editing);
  const [url, setUrl] = useState(existing?.url ?? "");
  const [secret, setSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const parsedUrl = parseHttpUrl(url);
  const plainLanHttp = isNonLoopbackHttp(parsedUrl);
  const prevOrigin = existing ? parseHttpUrl(existing.url)?.origin : undefined;
  const originChanged = Boolean(existing && prevOrigin && parsedUrl && parsedUrl.origin !== prevOrigin);
  const effectiveId = id.trim();
  const duplicateId = !editing && Boolean(effectiveId && existingIds.has(effectiveId));
  const ready = Boolean(effectiveId && url.trim() && !duplicateId);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await client.run("plugin_endpoint_set", {
        plugin,
        id: effectiveId,
        url: url.trim(),
        ...(!editing ? { create: true } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(!plainLanHttp && secret.trim() ? { secret: secret.trim() } : {}),
        ...(!plainLanHttp && clearSecret && !secret.trim() ? { clearSecret: true } : {}),
      });
      await onSaved();
      onClose();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="md"
      title={editing ? t("plugins.endpointsEditTitle") : t("plugins.endpointsAddTitle")}
      onClose={() => (busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy || !ready} icon={busy ? <Spinner size={14} /> : undefined}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form id={formId} className="provider-key-form" onSubmit={(event) => void submit(event)}>
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <Field label={t("plugins.endpointsLabelField")}>
          {(props) => (
            <Input
              {...props}
              value={label}
              placeholder={t("plugins.endpointsLabelPlaceholder")}
              onChange={(event) => {
                const next = event.target.value;
                setLabel(next);
                if (!editing && !idTouched) setId(slugifyId(next));
              }}
            />
          )}
        </Field>
        <Field
          label={t("plugins.endpointsIdField")}
          hint={t("plugins.endpointsIdHint")}
          error={duplicateId ? t("plugins.endpointsDuplicateId", { id: effectiveId }) : undefined}
        >
          {(props) => (
            <Input
              {...props}
              value={id}
              disabled={editing}
              placeholder="home-gpu"
              onChange={(event) => {
                setIdTouched(true);
                setId(event.target.value);
              }}
            />
          )}
        </Field>
        <Field label={t("plugins.endpointsUrlField")}>
          {(props) => (
            <Input
              {...props}
              type="url"
              value={url}
              placeholder="https://gpu.example.com"
              onChange={(event) => setUrl(event.target.value)}
            />
          )}
        </Field>
        {plainLanHttp ? (
          <Alert tone="info" title={t("plugins.endpointsHttpNoSecret")} />
        ) : (
          <>
            {originChanged && existing?.hasSecret && !secret.trim() ? (
              <Alert tone="info" title={t("plugins.endpointsOriginClearsSecret")} />
            ) : null}
            <Field label={t("plugins.endpointsSecretField")} hint={t("plugins.endpointsSecretHint")}>
              {(props) => (
                <Input
                  {...props}
                  type="password"
                  autoComplete="new-password"
                  value={secret}
                  placeholder={existing?.hasSecret ? t("plugins.endpointsSecretKeepPlaceholder") : t("plugins.keyPlaceholder")}
                  onChange={(event) => {
                    setSecret(event.target.value);
                    if (event.target.value.trim()) setClearSecret(false);
                  }}
                />
              )}
            </Field>
            {editing && existing?.hasSecret && !secret.trim() ? (
              <Checkbox checked={clearSecret} onChange={(checked) => setClearSecret(checked)} label={t("plugins.endpointsClearSecret")} />
            ) : null}
          </>
        )}
      </form>
    </Dialog>
  );
}

/** Native endpoint configuration section shared across Plugins › Settings, Plugin Builder, and Settings › Providers. */
export function PluginEndpointsSection({
  client = engine,
  plugin,
  spec,
  endpoints,
  local,
  onChanged,
}: {
  client?: EngineClient;
  plugin: string;
  spec: PluginEndpointsSpec;
  endpoints: PluginEndpointRow[];
  local: boolean;
  onChanged: () => Promise<void> | void;
}) {
  const [confirm, confirmDialog] = useConfirm();
  const [dialog, setDialog] = useState<{ existing?: PluginEndpointRow }>();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState<string>();
  const heading = spec.title ? wordsIn(spec.title) : t("plugins.endpointsTitle");
  const existingIds = new Set(endpoints.map((ep) => ep.id));

  const remove = async (endpoint: PluginEndpointRow) => {
    const label = endpoint.label || endpoint.id;
    const ok = await confirm({
      title: t("plugins.endpointsRemoveTitle", { name: label }),
      description: endpoint.url,
      confirmLabel: t("files.delete"),
      danger: true,
    });
    if (!ok) return;
    setBusyIds((prev) => new Set(prev).add(endpoint.id));
    setFailed(undefined);
    try {
      await client.run("plugin_endpoint_remove", { plugin, id: endpoint.id });
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setBusyIds((prev) => {
        if (!prev.has(endpoint.id)) return prev;
        const next = new Set(prev);
        next.delete(endpoint.id);
        return next;
      });
    }
  };

  return (
    <>
      <Group
        title={heading}
        description={wordsIn(spec.about)}
        actions={
          local ? (
            <Button size="sm" variant="secondary" icon={<Plus size="sm" />} onClick={() => setDialog({})}>
              {t("plugins.endpointsAdd")}
            </Button>
          ) : undefined
        }
      >
        {failed ? <Alert tone="danger" title={failed} /> : null}
        {endpoints.length ? (
          endpoints.map((ep) => {
            const name = ep.label || ep.id;
            return (
              <Row
                key={ep.id}
                icon={<Server size="md" />}
                title={
                  <>
                    <span>{name}</span>{" "}
                    {ep.hasSecret ? <Badge tone="success">{t("plugins.endpointsSecretSaved")}</Badge> : null}
                  </>
                }
                description={ep.label ? `${ep.id} · ${ep.url}` : ep.url}
              >
                {local ? (
                  <>
                    <IconButton size="sm" label={t("plugins.endpointsEditOne", { name })} disabled={busyIds.has(ep.id)} onClick={() => setDialog({ existing: ep })}>
                      <Pencil size="sm" />
                    </IconButton>
                    <IconButton size="sm" label={t("plugins.endpointsRemoveOne", { name })} disabled={busyIds.has(ep.id)} onClick={() => void remove(ep)}>
                      {busyIds.has(ep.id) ? <Spinner size={14} /> : <Trash2 size="sm" />}
                    </IconButton>
                  </>
                ) : null}
              </Row>
            );
          })
        ) : (
          <Row title={t("plugins.endpointsEmpty")} description={t("plugins.endpointsEmptyHint")} />
        )}
      </Group>
      {dialog ? <EndpointDialog client={client} plugin={plugin} existing={dialog.existing} existingIds={existingIds} onClose={() => setDialog(undefined)} onSaved={onChanged} /> : null}
      {confirmDialog}
    </>
  );
}
