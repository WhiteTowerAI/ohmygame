import type { ReactNode } from "react";
import { t } from "./i18n.js";
import { Badge } from "./ui/index.js";

// The marks beside a plugin's name, the same on every card, dialog and page:
// quiet text labels, red only for what needs the person (stopped, blocked, a
// failed development build). Whose a plugin is and whether its source is
// verified are not marks: they are in its information.

export type PluginMark = "beta" | "installed" | "every-project" | "development" | "development-error" | "off" | "update" | "stopped" | "blocked";

const LABELS = {
  beta: "plugins.beta",
  installed: "plugins.installed",
  "every-project": "plugins.scopeEveryProjectShort",
  development: "plugins.inDevelopment",
  "development-error": "plugins.inDevelopment",
  off: "common.disabled",
  update: "pluginStore.updateAvailable",
  stopped: "pluginLog.stoppedBadge",
  blocked: "pluginStore.blockedBadge",
} as const satisfies Record<PluginMark, string>;
const ALERTS: ReadonlySet<PluginMark> = new Set(["development-error", "stopped", "blocked"]);

/**
 * The marks after a plugin's name. In a list (`quiet`) only the alerts are
 * badges; the rest are plain text at the end of the name's line.
 */
export function PluginMarks({ marks = [], quiet = false }: { marks?: readonly (PluginMark | false | undefined)[]; quiet?: boolean }): ReactNode {
  const shown = marks.filter((mark): mark is PluginMark => Boolean(mark));
  return <>
    {shown.map((mark) => ALERTS.has(mark)
      ? <Badge key={mark} tone="danger">{t(LABELS[mark])}</Badge>
      : quiet
        ? <span key={mark} className="plugin-mark-quiet">{t(LABELS[mark])}</span>
        : <Badge key={mark} tone="outline">{t(LABELS[mark])}</Badge>)}
  </>;
}
