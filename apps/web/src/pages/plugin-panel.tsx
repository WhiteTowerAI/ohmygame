// A plugin's page, wherever it shows (a panel, a whole page, a Settings section, a Home card): its HTML in a sandboxed frame with no origin of its own, so it can't reach the engine, the
// page or its cookies. It asks for things with postMessage: `{ omg: "call", id, entry, input }` runs one of this
// plugin's own entries, or one its manifest "uses", in the project and answers `{ omg: "result", id, result }` or
// `{ omg: "error", id, message }`. As with host.call, a used entry may change only the project, and the person says
// yes here first to anything that spends, publishes or asks before it runs.
// The page's colours, fonts and radii go in as the same CSS variables, so a panel can look like the rest.
import { ConfirmRequired, type EngineClient } from "@omg/client";
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n.ts";
import { Spinner } from "../icons.ts";
import { Empty, useConfirm } from "../ui/index.ts";

const TOKENS = [
  "--color-app",
  "--color-surface",
  "--color-surface-raised",
  "--color-fill",
  "--color-hover",
  "--color-selected",
  "--color-border",
  "--color-border-strong",
  "--color-text",
  "--color-text-secondary",
  "--color-text-tertiary",
  "--color-ink",
  "--color-on-ink",
  "--color-accent",
  "--color-focus",
  "--color-success",
  "--color-danger",
  "--font-sans",
  "--font-mono",
  "--text-xs",
  "--text-sm",
  "--text-md",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
];

/** The page's tokens as a stylesheet for the frame, as they are now (light or dark). */
function tokens(): string {
  const style = getComputedStyle(document.documentElement);
  const values = TOKENS.map((name) => `${name}:${style.getPropertyValue(name).trim()};`).join("");
  return `<style>:root{${values}color-scheme:${document.documentElement.dataset.appearance === "dark" ? "dark" : "light"}}</style>`;
}

/** The tokens at the top of the head, so a doctype stays first. */
const withTokens = (html: string) => (/<head(\s[^>]*)?>/i.test(html) ? html.replace(/<head(\s[^>]*)?>/i, (head) => head + tokens()) : tokens() + html);

/** `client`: the project's, for a project panel, whose entries then run in the project; else the engine's. */
export function PluginPanel({ client, plugin, page: pageId }: { client: EngineClient; plugin: string; page?: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [page, setPage] = useState<{ html: string; entries: string[]; uses?: string[] }>();
  const [confirm, confirmDialog] = useConfirm();
  const [failed, setFailed] = useState<string>();
  const [appearance, setAppearance] = useState(document.documentElement.dataset.appearance);

  useEffect(() => {
    client.run("plugin_ui", { plugin, ...(pageId ? { page: pageId } : {}) }).then(
      (result) => setPage(result.data as { html: string; entries: string[]; uses?: string[] }),
      (cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [client, plugin, pageId]);

  // Light or dark changed: the frame starts again with the new colours.
  useEffect(() => {
    const observer = new MutationObserver(() => setAppearance(document.documentElement.dataset.appearance));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!page) return;
    const listen = async (event: MessageEvent) => {
      const window = frame.current?.contentWindow;
      const message = event.data as { omg?: string; id?: unknown; entry?: unknown; input?: unknown };
      if (!window || event.source !== window || message?.omg !== "call") return;
      const answer = (body: Record<string, unknown>) => window.postMessage({ ...body, id: message.id }, "*");
      const entry = message.entry;
      const used = typeof entry === "string" && (page.uses ?? []).includes(entry);
      if (typeof entry !== "string" || (!page.entries.includes(entry) && !used))
        return answer({ omg: "error", message: `The ${plugin} page can only call ${plugin}'s own entries and those its manifest uses` });
      const input = message.input ?? {};
      try {
        if (used) {
          const descriptor = (await client.catalog()).entries.find((each) => each.name === entry);
          if (!descriptor) throw new Error(`There is no entry ${entry} in this engine`);
          if (descriptor.risk === "write" && descriptor.scope !== "project") throw new Error(`${entry} changes things outside a project; a plugin may only change the project it runs in`);
          if (descriptor.risk === "paid" || descriptor.risk === "public") {
            const title = t(descriptor.risk === "paid" ? "pluginPage.spend" : "pluginPage.publish", { plugin });
            if (!(await confirm({ title, description: `omg ${descriptor.command.join(" ")}`, confirmLabel: t("pluginPage.allow") }))) throw new Error("The person said no");
          }
        }
        try {
          answer({ omg: "result", result: await client.run(entry, input) });
        } catch (cause) {
          // It asks first (installing does): the person reads what it would do and says yes here.
          if (!(cause instanceof ConfirmRequired)) throw cause;
          if (!(await confirm({ title: t("pluginPage.allowTitle", { plugin }), description: cause.confirm.text, confirmLabel: t("pluginPage.allow") }))) throw new Error("The person said no");
          answer({ omg: "result", result: await client.run(entry, input, { yes: true }) });
        }
      } catch (cause) {
        answer({ omg: "error", message: cause instanceof Error ? cause.message : String(cause) });
      }
    };
    addEventListener("message", listen);
    return () => removeEventListener("message", listen);
  }, [client, page, plugin, confirm]);

  if (failed) return <Empty title={t("plugins.panelFailed")} description={failed} />;
  if (!page)
    return (
      <div className="plugin-panel-loading">
        <Spinner size="md" />
      </div>
    );
  return (
    <>
      <iframe key={appearance} ref={frame} className="plugin-panel" title={plugin} sandbox="allow-scripts allow-forms" srcDoc={withTokens(page.html)} />
      {confirmDialog}
    </>
  );
}
