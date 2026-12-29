// Settings › Web search, as OhMyGame's (web-search-settings.tsx): on or off, who answers (Auto, Exa, Parallel or a
// custom MCP server), asking the other when one fails, and the keys, which are optional. The settings are `search.*`
// (`omg config`); keys go through `omg search-key` and are never shown. Keys and addresses change on this computer only.
import { useCallback, useEffect, useState } from "react";
import { engine, useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { Alert, RadioGroup, Switch } from "../ui/index.ts";
import { EditableRow, Group, Row, useConfig } from "./settings-shared.tsx";

type Service = "exa" | "parallel" | "custom";
type Provider = "auto" | Service;

export function WebSearch() {
  const config = useConfig();
  const local = useCanManageHost();
  const [keys, setKeys] = useState<Record<Service, boolean>>();
  const [failed, setFailed] = useState<string>();
  const loadKeys = useCallback(async () => {
    try {
      setKeys(((await engine.run("search_key", {})).data as { keys: Record<Service, boolean> }).keys);
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => void loadKeys(), [loadKeys]);
  const setKey = async (service: Service, value: string) => {
    try {
      await engine.run("search_key", { service, value }, { yes: true });
      setFailed(undefined);
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : String(cause));
    }
    await loadKeys();
  };

  const enabled = config.value("search.enabled") !== "off";
  const provider = (config.value("search.provider") ?? "auto") as Provider;
  const fallback = config.value("search.fallback") !== "off";
  const key = (service: Service, title: string) => (
    <EditableRow
      key={service}
      title={title}
      secret
      set={Boolean(keys?.[service])}
      editable={local}
      loading={!keys}
      placeholder={t("settings.search.keyPlaceholder")}
      onSave={(next) => setKey(service, next)}
    />
  );
  const text = (name: "search.customName" | "search.customUrl" | "search.customTool", title: string, placeholder: string) => {
    const value = config.value(name);
    return (
      <EditableRow
        title={title}
        value={value}
        emptyLabel={placeholder}
        mono={name !== "search.customName"}
        editable={local}
        placeholder={placeholder}
        onSave={async (next) => {
          await config.change(name, next);
          if (name === "search.customUrl") await loadKeys();
        }}
      />
    );
  };

  return (
    <>
      {config.failed || failed ? <Alert tone="danger" title={config.failed ?? failed} /> : null}
      <Group>
        <Row title={t("settings.search.toggle")} description={t("settings.search.toggleHint")}>
          <Switch label={t("settings.search.toggle")} checked={enabled} onChange={(on) => void config.change("search.enabled", on ? "" : "off")} />
        </Row>
      </Group>
      {/* With search off, the rest has nothing to act on. */}
      {enabled ? (
        <>
          <Group title={t("settings.search.provider")}>
            <div className="settings-pad">
              <RadioGroup
                label={t("settings.search.provider")}
                value={provider}
                onChange={(next) => void config.change("search.provider", next === "auto" ? "" : next)}
                options={[
                  { value: "auto", label: t("settings.search.auto"), description: t("settings.search.autoHint") },
                  { value: "exa", label: "Exa" },
                  { value: "parallel", label: "Parallel" },
                  { value: "custom", label: t("settings.search.custom"), description: t("settings.search.customHint") },
                ]}
              />
            </div>
            {provider === "auto" ? (
              <Row title={t("settings.search.fallback")} description={t("settings.search.fallbackHint")}>
                <Switch label={t("settings.search.fallback")} checked={fallback} onChange={(on) => void config.change("search.fallback", on ? "" : "off")} />
              </Row>
            ) : null}
          </Group>
          {provider !== "custom" ? (
            <Group title={t("settings.search.keys")} description={t("settings.search.keysHint")}>
              {provider !== "parallel" ? key("exa", t("settings.search.exaKey")) : null}
              {provider !== "exa" ? key("parallel", t("settings.search.parallelKey")) : null}
            </Group>
          ) : (
            <Group title={t("settings.search.custom")} description={t("settings.search.customLong")}>
              {text("search.customName", t("settings.search.name"), t("settings.search.custom"))}
              {text("search.customUrl", t("settings.search.endpoint"), "https://search.example.com/mcp")}
              {text("search.customTool", t("settings.search.tool"), "web_search")}
              {key("custom", t("settings.search.token"))}
            </Group>
          )}
        </>
      ) : null}
    </>
  );
}
