import type { AgentRuntimeId } from "../shared/agent-runtimes.js";
import { Terminal } from "./icons.js";
import { usePluginIcon } from "./plugin-mark-icon.js";
import { PROVIDER_ICONS } from "./provider-icons.js";

/**
 * An agent's logo: built in, the plugin's own, or a terminal. `iconRevision` is
 * set when its plugin brings one. Settings draws it as `settings-mark`; setup,
 * which loads before Settings, as `settings-provider-mark`.
 */
export function AgentMark({ id, iconRevision, className = "settings-mark" }: { id: AgentRuntimeId; iconRevision?: string; className?: string }) {
  const pluginIcon = usePluginIcon(iconRevision ? id : undefined, iconRevision);
  const icon = PROVIDER_ICONS[id] ?? (pluginIcon ? { src: pluginIcon, tone: "color" as const } : undefined);
  return (
    <span className={`${className} ${icon ? `is-${icon.tone}` : "is-fallback"}`} aria-hidden="true">
      {/* A plugin's icon loading keeps the space empty, rather than flashing the terminal. */}
      {icon ? <img src={icon.src} alt="" /> : pluginIcon === undefined ? null : <Terminal size="md" />}
    </span>
  );
}
