// Schema-backed dynamic model discovery for `provides` plugin entries.
// A `provides` entry declares `modelSource: "<readEntry>"`, pointing to a global read-only entry in the same plugin
// whose `data.models` returns `{ id, title?, properties? }[]`. The engine validates and caps the returned definitions,
// compiles them into standard JSON Schema (`properties.model` + `allOf` constraints) so CLI, `omg gen`, `omg models`,
// Settings › Providers, and Canvas share one authoritative contract, and caches the validated overlay separately from
// code-hash entry specs so cold boot stays zero-spawn.
import { Default, Errors } from "typebox/value";
import { schemaPatternProblem } from "../core/catalog.ts";
import type { EntrySpec, MediaKind } from "./manifest.ts";

export const MAX_DYNAMIC_MODELS = 200;
export const MAX_MODEL_ID_LENGTH = 160;
export const MAX_MODEL_TITLE_LENGTH = 120;
export const MAX_MODEL_DESCRIPTION_LENGTH = 160;
export const MAX_COMPILED_SCHEMA_BYTES = 256 * 1024;
const ALLOWED_OVERRIDE_KEYS = new Set(["enum", "anyOf", "const", "default", "minimum", "maximum", "minItems", "maxItems", "description"]);
const CONSTRAINT_KEYS = ["enum", "anyOf", "const", "minimum", "maximum", "minItems", "maxItems"] as const;
const NARROWING_KEYS = [...CONSTRAINT_KEYS, "default"] as const;

function hasBadModelIdChars(id: string): boolean {
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(id);
}

export interface DynamicModelSpec {
  id: string;
  title?: string;
  /** Short secondary detail shown under the model title (for example an endpoint label or variant note). */
  description?: string;
  /** Per-model JSON Schema overrides for optional base properties (excluding `prompt` and `model`), or `false` to disable a property. */
  properties?: Record<string, Record<string, unknown> | false>;
}

export interface DynamicModelOverlay {
  refreshedAt: string;
  models: DynamicModelSpec[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isPrimitive = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean";

function sanitizePropertyOverride(
  propName: string,
  raw: unknown,
  requiredBase: ReadonlySet<string>,
): { value: Record<string, unknown> | false } | { error: string } {
  if (raw === false) {
    if (requiredBase.has(propName)) return { error: `cannot disable required property "${propName}"` };
    return { value: false };
  }
  if (!isPlainObject(raw)) return { error: `property "${propName}" override must be an object or false` };
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_OVERRIDE_KEYS.has(key)) return { error: `property "${propName}" uses unsupported override key "${key}"` };
    if (value === undefined) continue;
    if (key === "enum") {
      if (!Array.isArray(value) || !value.length || value.length > 64 || !value.every(isPrimitive)) {
        return { error: `property "${propName}.enum" must be a non-empty array of up to 64 primitives` };
      }
      clean.enum = [...value];
    } else if (key === "anyOf") {
      if (!Array.isArray(value) || !value.length || value.length > 64) {
        return { error: `property "${propName}.anyOf" must be a non-empty array of up to 64 { const, title? } items` };
      }
      const items: { const: string | number | boolean; title?: string }[] = [];
      for (const item of value) {
        if (!isPlainObject(item) || !isPrimitive(item.const)) {
          return { error: `property "${propName}.anyOf" items must have a primitive "const"` };
        }
        if (item.title !== undefined && (typeof item.title !== "string" || !item.title.trim() || item.title.length > MAX_MODEL_TITLE_LENGTH)) {
          return { error: `property "${propName}.anyOf[].title" must be a short string` };
        }
        items.push({ const: item.const, ...(typeof item.title === "string" ? { title: item.title.trim() } : {}) });
      }
      clean.anyOf = items;
    } else if (key === "const" || key === "default") {
      if (!isPrimitive(value)) return { error: `property "${propName}.${key}" must be a primitive` };
      clean[key] = value;
    } else if (key === "minimum" || key === "maximum") {
      if (typeof value !== "number" || !Number.isFinite(value)) return { error: `property "${propName}.${key}" must be a finite number` };
      clean[key] = value;
    } else if (key === "minItems" || key === "maxItems") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
        return { error: `property "${propName}.${key}" must be an integer between 0 and 100` };
      }
      clean[key] = value;
    } else if (key === "description") {
      if (typeof value !== "string" || value.length > 300) return { error: `property "${propName}.description" must be a string up to 300 characters` };
      clean.description = value;
    }
  }
  return { value: clean };
}

/** Validates and normalizes `data.models` returned by a plugin's `modelSource` entry against the target generator's base input schema. */
export function parseDynamicModels(
  raw: unknown,
  baseInput: Record<string, unknown>,
): { models: DynamicModelSpec[]; truncated: boolean } | { error: string } {
  if (!Array.isArray(raw)) return { error: "modelSource entry must return data.models as an array" };
  const baseProps = isPlainObject(baseInput.properties) ? baseInput.properties : {};
  const requiredBase = new Set(Array.isArray(baseInput.required) ? baseInput.required.filter((item): item is string => typeof item === "string") : []);
  const seen = new Set<string>();
  const models: DynamicModelSpec[] = [];
  let truncated = false;
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (!isPlainObject(item)) return { error: `data.models[${index}] must be an object` };
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || id.length > MAX_MODEL_ID_LENGTH || hasBadModelIdChars(id) || id.startsWith("/") || id.endsWith("/")) {
      return { error: `data.models[${index}].id must be a non-empty model id without whitespace (up to ${MAX_MODEL_ID_LENGTH} characters)` };
    }
    if (seen.has(id)) continue;
    if (models.length >= MAX_DYNAMIC_MODELS) {
      truncated = true;
      break;
    }
    seen.add(id);
    let title: string | undefined;
    if (item.title !== undefined) {
      if (typeof item.title !== "string") return { error: `data.models[${index}].title must be a string` };
      const trimmed = item.title.trim();
      if (trimmed) title = trimmed.slice(0, MAX_MODEL_TITLE_LENGTH);
    }
    let description: string | undefined;
    if (item.description !== undefined) {
      if (typeof item.description !== "string") return { error: `data.models[${index}].description must be a string` };
      const trimmed = item.description.trim();
      if (trimmed) description = trimmed.slice(0, MAX_MODEL_DESCRIPTION_LENGTH);
    }
    let properties: Record<string, Record<string, unknown> | false> | undefined;
    if (item.properties !== undefined) {
      if (!isPlainObject(item.properties)) return { error: `data.models[${index}].properties must be an object` };
      const nextProps: Record<string, Record<string, unknown> | false> = {};
      for (const [propName, propVal] of Object.entries(item.properties)) {
        if (propVal === undefined) continue;
        if (propName === "prompt" || propName === "model") {
          return { error: `data.models[${index}].properties cannot override "${propName}"` };
        }
        if (!Object.hasOwn(baseProps, propName)) {
          return { error: `data.models[${index}].properties references unknown property "${propName}"` };
        }
        const checked = sanitizePropertyOverride(propName, propVal, requiredBase);
        if ("error" in checked) return { error: `data.models[${index}]: ${checked.error}` };
        if (checked.value === false || Object.keys(checked.value).length) nextProps[propName] = checked.value;
      }
      if (Object.keys(nextProps).length) properties = nextProps;
    }
    models.push({ id, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(properties ? { properties } : {}) });
  }
  return { models, truncated };
}

/** True when an `allOf` clause conditions strictly on `properties.model`. */
function isModelConditionClause(part: unknown): boolean {
  if (!isPlainObject(part) || !isPlainObject(part.if) || !isPlainObject(part.if.properties)) return false;
  const keys = Object.keys(part.if.properties);
  return keys.length === 1 && keys[0] === "model";
}

/**
 * Compiles a validated dynamic model overlay onto a `provides` entry's base JSON Schema without mutating `spec`.
 * Returns an error string if the resulting schema exceeds bounds or has an invalid pattern.
 */
export function applyDynamicModels(spec: EntrySpec, overlay: DynamicModelOverlay): { spec: EntrySpec } | { error: string } {
  const baseInput = spec.input;
  const baseProps = isPlainObject(baseInput.properties) ? { ...baseInput.properties } : {};
  const baseModel = isPlainObject(baseProps.model) ? { ...baseProps.model } : {};
  delete baseModel.enum;
  delete baseModel.anyOf;
  delete baseModel.const;

  const baseDefault = typeof baseModel.default === "string" ? baseModel.default : undefined;
  delete baseModel.default;

  const baseRequired = Array.isArray(baseInput.required) ? baseInput.required.filter((item): item is string => typeof item === "string") : [];
  let defaultId: string | undefined;
  let nextRequired = baseRequired;
  if (overlay.models.length === 0) {
    baseProps.model = { ...baseModel, enum: [] };
    // Require `model` when the dynamic list is explicitly empty so omitting `model` cannot bypass `enum: []`.
    nextRequired = baseRequired.includes("model") ? baseRequired : [...baseRequired, "model"];
  } else {
    const ids = new Set(overlay.models.map((item) => item.id));
    defaultId = baseDefault && ids.has(baseDefault) ? baseDefault : overlay.models[0]!.id;
    baseProps.model = {
      ...baseModel,
      anyOf: overlay.models.map((item) => ({
        const: item.id,
        ...(item.title ? { title: item.title } : {}),
        ...(item.description ? { description: item.description } : {}),
      })),
      default: defaultId,
    };
  }

  // Lift narrowing constraints out of base properties that any dynamic model overrides, so JSON Schema `allOf`
  // intersection agrees with `generate/module.ts` replacement semantics while preserving base constraints on non-overriding models.
  const overriddenProps = new Set<string>();
  for (const model of overlay.models) {
    if (!model.properties) continue;
    for (const [key, value] of Object.entries(model.properties)) {
      if (value !== false || (isPlainObject(baseProps[key]) && "default" in baseProps[key])) {
        overriddenProps.add(key);
      }
    }
  }
  const baseNarrowing: Record<string, Record<string, unknown>> = {};
  for (const propName of overriddenProps) {
    const rawProp = baseProps[propName];
    if (!isPlainObject(rawProp)) continue;
    const lifted: Record<string, unknown> = {};
    const nextBaseProp = { ...rawProp };
    for (const key of NARROWING_KEYS) {
      if (key in nextBaseProp) {
        lifted[key] = nextBaseProp[key];
        delete nextBaseProp[key];
      }
    }
    baseProps[propName] = nextBaseProp;
    if (Object.keys(lifted).length) baseNarrowing[propName] = lifted;
  }

  // Strip static model-conditioned `allOf` clauses when replacing `properties.model` so stale static model names are not left behind.
  const baseAllOf = Array.isArray(baseInput.allOf) ? baseInput.allOf.filter((part) => !isModelConditionClause(part)) : [];
  const modelAllOf: Record<string, unknown>[] = [];
  for (const model of overlay.models) {
    const overrides: Record<string, unknown> = {};
    const forbidden: string[] = [];
    for (const propName of overriddenProps) {
      const value = model.properties?.[propName];
      if (value === false) {
        forbidden.push(propName);
      } else if (value) {
        const merged: Record<string, unknown> = { ...baseNarrowing[propName] };
        if ("enum" in value) {
          delete merged.anyOf;
          delete merged.const;
        }
        if ("anyOf" in value) {
          delete merged.enum;
          delete merged.const;
        }
        if ("const" in value) {
          delete merged.enum;
          delete merged.anyOf;
        }
        if (CONSTRAINT_KEYS.some((key) => key in value) && !("default" in value)) {
          delete merged.default;
        }
        overrides[propName] = { ...merged, ...value };
      } else if (baseNarrowing[propName]) {
        overrides[propName] = baseNarrowing[propName];
      }
    }
    if (model.properties) {
      for (const [key, value] of Object.entries(model.properties)) {
        if (value === false && !overriddenProps.has(key)) forbidden.push(key);
      }
    }
    if (!Object.keys(overrides).length && !forbidden.length) continue;
    const when =
      model.id === defaultId
        ? { properties: { model: { const: model.id } } }
        : { properties: { model: { const: model.id } }, required: ["model"] };
    if (Object.keys(overrides).length) {
      modelAllOf.push({
        if: when,
        // oxlint-disable-next-line unicorn/no-thenable
        then: { properties: overrides },
      });
    }
    for (const key of forbidden) {
      modelAllOf.push({
        if: when,
        // oxlint-disable-next-line unicorn/no-thenable
        then: { not: { required: [key] } },
      });
    }
  }

  const nextAllOf = [...baseAllOf, ...modelAllOf];
  const nextInput: Record<string, unknown> = {
    ...baseInput,
    properties: baseProps,
    ...(nextRequired.length ? { required: nextRequired } : {}),
  };
  if (nextAllOf.length) nextInput.allOf = nextAllOf;
  else delete nextInput.allOf;

  const patternIssue = schemaPatternProblem(nextInput);
  if (patternIssue) return { error: `Entry ${spec.name} dynamic model schema ${patternIssue}` };
  if (Buffer.byteLength(JSON.stringify(nextInput)) > MAX_COMPILED_SCHEMA_BYTES) {
    return { error: `Entry ${spec.name} dynamic model schema exceeds ${MAX_COMPILED_SCHEMA_BYTES / 1024} KB limit` };
  }
  return { spec: { ...spec, input: nextInput } };
}

/** Input passed to a plugin's `modelSource` entry for a generator providing `media`. */
export function modelSourceInput(sourceSpec: EntrySpec, media: MediaKind): Record<string, unknown> {
  const props = isPlainObject(sourceSpec.input.properties) ? sourceSpec.input.properties : {};
  return Object.hasOwn(props, "kind") ? { kind: media } : {};
}

/** Validates every `modelSource` reference among a plugin's exported entry specs. */
export function modelSourceProblems(specs: readonly EntrySpec[]): string[] {
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const problems: string[] = [];
  for (const spec of specs) {
    if (!spec.modelSource) continue;
    if (!spec.provides) {
      problems.push(`Entry ${spec.name} sets modelSource, which is only valid on entries with provides`);
      continue;
    }
    const target = byName.get(spec.modelSource);
    if (!target) {
      problems.push(`Entry ${spec.name} names modelSource "${spec.modelSource}", which isn't one of its entries`);
      continue;
    }
    if (target.risk !== "read" || target.scope !== "global" || target.provides) {
      problems.push(`Entry ${spec.name} modelSource "${spec.modelSource}" must be a global read-only non-provides entry`);
      continue;
    }
    const sourceInput = Default(target.input as never, modelSourceInput(target, spec.provides));
    const issues = [...Errors(target.input as never, sourceInput)];
    if (issues.length) {
      problems.push(
        `Entry ${spec.name} modelSource "${spec.modelSource}" rejects its discovery input: ${issues.map((issue) => `${issue.instancePath || "/"} ${issue.message}`).join("; ")}`,
      );
    }
  }
  return problems;
}

/** Validates a persisted `DynamicModelOverlay` read from `plugins-models-cache.json` against a base entry spec. */
export function validateCachedOverlay(raw: unknown, baseInput: Record<string, unknown>): DynamicModelOverlay | undefined {
  if (!isPlainObject(raw) || typeof raw.refreshedAt !== "string") return undefined;
  const parsed = parseDynamicModels(raw.models, baseInput);
  if ("error" in parsed) return undefined;
  return { refreshedAt: raw.refreshedAt, models: parsed.models };
}
