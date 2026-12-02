import { useEffect, useState } from "react";
import type { ProjectType } from "../shared/contracts.js";
import { PLUGIN_PROJECT_KINDS } from "../shared/project-runtime.js";
import { listProjectTypes, type AvailableProjectType } from "./api.js";
import { Package } from "./icons.js";
import { isAppProjectType, projectTypeDescription, projectTypeLabel, ProjectTypeMark } from "./project-types.js";
import type { SelectOption } from "./ui/index.js";

/** New-project choices built into the app, followed by available plugin types. */
export const CORE_CREATION_TYPES = ["web-game", "general", "asset-canvas"] as const satisfies readonly ProjectType[];

/**
 * The types installed and enabled plugins add. `types` is undefined until they load, and stays so when loading
 * failed, so a plugin's type is never swapped for another one unseen.
 */
export function usePluginProjectTypes(enabled = true): { types?: AvailableProjectType[]; failed: boolean; retry: () => void } {
  const [types, setTypes] = useState<AvailableProjectType[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    if (!enabled) { setTypes(undefined); return; }
    void listProjectTypes()
      .then((all) => { if (active) setTypes(all.filter((type) => type.plugin)); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [enabled, attempt]);
  return { types, failed, retry: () => setAttempt((value) => value + 1) };
}

/** The daemon accepts a built-in kind or the name of a plugin type. */
export function projectCreationType(type: string): { type: ProjectType } | { projectType: string } {
  return isAppProjectType(type) ? { type } : { projectType: type };
}

/** Match the kind the daemon assigns when checking plugins' `appliesTo`. */
export function newProjectKind(type: string): { type: ProjectType; pluginType?: { id: string } } {
  if (isAppProjectType(type)) {
    const kinds: Record<string, string> = PLUGIN_PROJECT_KINDS;
    return kinds[type] ? { type, pluginType: { id: kinds[type] } } : { type };
  }
  const alias = Object.entries(PLUGIN_PROJECT_KINDS).find(([, id]) => id === type)?.[0] as ProjectType | undefined;
  return { type: alias ?? "general", pluginType: { id: type } };
}

/** The type menu's options: the app's types, plugins' types. */
export function projectTypeOptions(appTypes: readonly ProjectType[], pluginTypes: readonly AvailableProjectType[]): SelectOption<string>[] {
  return [
    ...appTypes.map((type) => ({ value: type, label: projectTypeLabel(type), description: projectTypeDescription(type), icon: <ProjectTypeMark type={type} /> })),
    ...pluginTypes.map((type) => ({ value: type.id, label: type.title, ...(type.description ? { description: type.description } : {}), icon: <PluginTypeMark /> })),
  ];
}

/** The label of a chosen type, for a button that shows it. */
export function projectTypeChoiceLabel(value: string, pluginTypes: readonly AvailableProjectType[]): string {
  return isAppProjectType(value) ? projectTypeLabel(value) : pluginTypes.find((type) => type.id === value)?.title ?? value;
}

function PluginTypeMark({ size = 20 }: { size?: number }) {
  return <span className="project-type-mark is-plugin" style={{ width: size, height: size }} aria-hidden="true">
    <Package size={Math.round(size * 0.65)} />
  </span>;
}
