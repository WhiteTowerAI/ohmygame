import type { PluginHook } from "../shared/plugin-hooks.js";
import { t } from "./i18n.js";

const KEYS = {
  "asset.added": "assetAdded",
  "turn.completed": "turnCompleted",
  "build.started": "buildStarted",
  "build.completed": "buildCompleted",
  "files.changed": "filesChanged",
  "image.beforeGenerate": "imageBeforeGenerate",
  "tool.beforeCall": "toolBeforeCall",
  "tool.afterCall": "toolAfterCall",
} as const satisfies Record<PluginHook, string>;

/** When a plugin's code runs for a hook, in the person's words; an unknown one shows as its name. */
export function hookLabel(hook: string): string {
  const key = (KEYS as Partial<Record<string, (typeof KEYS)[PluginHook]>>)[hook];
  return key ? t(`pluginHooks.${key}`) : hook;
}
