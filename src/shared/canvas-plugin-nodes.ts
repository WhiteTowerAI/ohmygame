import { pluginParamOptionValue, type PluginContributions, type PluginParamDefinition } from "./plugin-manifest.js";
import type { PluginParamView } from "./plugins.js";

// The rules a plugin's canvas node holds its settings and inputs to, shared
// by the node's form and the daemon that runs it. A media model's settings
// follow the same rules.

export type CanvasNodeDefinition = NonNullable<PluginContributions["canvasNodes"]>[number];
export type CanvasNodeParamValue = string | number | boolean;

/** A setting's value as the node shows it: what the person chose, else the plugin's default. */
export function canvasNodeParamValue(
  param: { type: string; default?: CanvasNodeParamValue; options?: ReadonlyArray<string | { value: string }>; minimum?: number },
  value: CanvasNodeParamValue | undefined,
): CanvasNodeParamValue {
  if (value !== undefined) return value;
  if (param.default !== undefined) return param.default;
  const first = param.options?.[0];
  return param.type === "boolean" ? false : param.type === "number" ? (param.minimum ?? 0) : param.type === "select" ? (first === undefined ? "" : pluginParamOptionValue(first)) : "";
}

/**
 * The values a plugin's code gets: every setting it declares, with its
 * default where the person chose none. Throws, naming the setting by
 * `title`, when a value doesn't fit. Values for settings it doesn't
 * declare are left out.
 */
export function pluginParams(
  declared: Record<string, PluginParamDefinition> | undefined,
  values: Record<string, CanvasNodeParamValue>,
  title: (text: string) => string = (text) => text,
): Record<string, CanvasNodeParamValue> {
  const params: Record<string, CanvasNodeParamValue> = {};
  for (const [key, param] of Object.entries(declared ?? {})) {
    const value = canvasNodeParamValue(param, Object.hasOwn(values, key) ? values[key] : undefined);
    const issue = pluginParamIssue(param, value);
    if (issue) throw new Error(`${title(param.title)} ${issue}`);
    params[key] = value;
  }
  return params;
}

/** What's wrong with `value` for a setting, such as "must be between 4 and 8", or nothing when it fits. */
export function pluginParamIssue(
  param: { type: string; options?: ReadonlyArray<string | { value: string }>; minimum?: number; maximum?: number },
  value: CanvasNodeParamValue,
): string | undefined {
  const expected = param.type === "boolean" ? "boolean" : param.type === "number" ? "number" : "string";
  if (typeof value !== expected || (typeof value === "number" && !Number.isFinite(value)))
    return `must be a ${expected === "string" ? "text" : expected}`;
  if (typeof value === "number" && ((param.minimum !== undefined && value < param.minimum) || (param.maximum !== undefined && value > param.maximum)))
    return `must be between ${param.minimum ?? "-∞"} and ${param.maximum ?? "∞"}`;
  const options = param.options?.map(pluginParamOptionValue);
  if (param.type === "select" && !options?.includes(String(value)))
    return `must be one of: ${options?.join(", ")}`;
  return undefined;
}

/** Declared settings as a form shows them, with `text` putting each title in the asked language. */
export function pluginParamViews(
  declared: Record<string, PluginParamDefinition> | undefined,
  text: (value: string) => string,
): PluginParamView[] {
  return Object.entries(declared ?? {}).map(([key, param]) => ({
    key,
    type: param.type,
    title: text(param.title),
    ...(param.description ? { description: text(param.description) } : {}),
    ...(param.default !== undefined ? { default: param.default } : {}),
    ...(param.options ? { options: param.options.map((option) => typeof option === "string" ? { value: option, title: option } : { value: option.value, title: text(option.title) }) } : {}),
    ...(param.minimum !== undefined ? { minimum: param.minimum } : {}),
    ...(param.maximum !== undefined ? { maximum: param.maximum } : {}),
  }));
}

/**
 * Checks the inputs against what the node takes: each required one is
 * connected, one source where it takes one, and of the type it accepts.
 * Inputs the node doesn't declare are left out.
 */
export function canvasNodeInputs<T extends { type: string }>(
  definition: CanvasNodeDefinition,
  inputs: Record<string, T[]>,
  title: (text: string) => string = (text) => text,
): Record<string, T[]> {
  const checked: Record<string, T[]> = {};
  for (const input of definition.inputs ?? []) {
    const sources = Object.hasOwn(inputs, input.id) ? inputs[input.id]! : [];
    const name = title(input.title);
    if (!sources.length && !input.optional) throw new Error(`Connect something to ${name}`);
    if (sources.length > 1 && !input.multiple) throw new Error(`${name} takes one ${input.accepts}`);
    if (sources.some((source) => source.type !== input.accepts)) throw new Error(`${name} takes ${input.accepts === "model" ? "3D model" : input.accepts} only`);
    checked[input.id] = sources;
  }
  return checked;
}
