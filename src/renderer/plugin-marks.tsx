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

/** The marks after a plugin's name. */
export function PluginMarks({ marks = [] }: { marks?: readonly (PluginMark | false | undefined)[] }): ReactNode {
  const shown = marks.filter((mark): mark is PluginMark => Boolean(mark));
  return <>
    {shown.map((mark) => <Badge key={mark} tone={ALERTS.has(mark) ? "danger" : "outline"}>{t(LABELS[mark])}</Badge>)}
  </>;
}
