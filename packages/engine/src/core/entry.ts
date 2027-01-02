import type { CallResult, ConfirmBody, EntryDescriptor, Provides, Risk, Scope, Tool } from "@omg/protocol";
import type { Static, TObject } from "typebox";
import { EngineError } from "./errors.ts";

export const LOCAL_ONLY_MESSAGE = "This action is only available on this computer.";

/** What an entry gets besides its input. */
export interface CallContext {
  /** The caller's working folder, when it sent one. */
  cwd?: string;
  /** Aborted when the job is cancelled. */
  signal: AbortSignal;
  /** Reports progress on the running job; shown live by every frontend. Pass `{ prompt: true }` for user-action prompts. */
  progress(message: string, detail?: number | { fraction?: number; prompt?: true }): void;
  /** The engine's home directory. */
  home: string;
  /** The chat whose agent made this call, when one did. */
  chat?: string;
  /** External MCP client name (`X-OMG-MCP-Client`), when called through `omg mcp` outside a chat. */
  mcpClient?: string;
  /** The job this call runs as; absent in previews. */
  jobId?: string;
  /** True when the call came through the local network listener (a paired phone or tablet). */
  lan?: boolean;
  /** True when the caller asked not to open the host browser (`OMG_NO_BROWSER=1`). */
  noBrowser?: boolean;
  /** Paid-entry cost approved in chat before running, used to prevent model/billing drift before dispatch. */
  approved?: Cost;
  /** Preview review token approved in chat before running, binding execution to the exact previewed candidate. */
  approvedReviewId?: string;
  /** Internal flag set by `provider_key` / `provider_enable` so `plugin_config` never writes a vendor key into an unofficial plugin. */
  officialSeedOnly?: boolean;
  /** Internal recursion depth across nested plugin `host.call` invocations; preserved across context copies. */
  callDepth?: number;
}

/** Refuses a call from a paired LAN device for mutations that must run on this computer. */
export function requireLocal(context: CallContext): void {
  if (context.lan) throw new EngineError("invalid_input", LOCAL_ONLY_MESSAGE);
}

interface EntrySpecBase<S extends TObject> {
  name: string;
  command: string[];
  summary: string;
  description?: string;
  scope: Scope;
  positional?: (keyof Static<S> & string)[];
  input: S;
  experimental?: boolean;
  provides?: Provides;
  /** True when a `provides` entry refreshes its model list dynamically via a declared `modelSource` entry. */
  dynamicModels?: true;
  tool?: Tool;
  /** Only a person does it: left out of agents' MCP tools (see EntryDescriptor). Keys to set are left out anyway. */
  agents?: false;
  /** It has the person's agent answer or work: plugins need their yes first (see EntryDescriptor). */
  ai?: true;
  /** Refused on the LAN listener (paired phones/tablets): only available on this computer. */
  localOnly?: true;
  run(input: Static<S>, context: CallContext): Promise<CallResult>;
}

/** What a paid call would run on, for the person asked to say yes to it. */
export interface Cost {
  /** The model, as people know it. */
  model: string;
  /** True when it costs nothing beyond what the person already pays for (an agent CLI's plan, a free quota): no one is asked. */
  free: boolean;
}

/** Preview outcome for non-public entries: either something to confirm, or a ready result when nothing would change. */
export type PreviewOutcome = ConfirmBody | { unchanged: CallResult };

/** Whether a preview found nothing to change and already produced the call's final result. */
export function isUnchangedPreview(value: PreviewOutcome | undefined): value is { unchanged: CallResult } {
  return Boolean(value && "unchanged" in value);
}

/**
 * A public entry must say what it would do before it does it; a paid one may say what it would cost. Any other may
 * preview too (installing a plugin): without `--yes` (everywhere, including inside a chat) it returns only the
 * preview—or `{ unchanged }` when there is nothing to change—and never runs.
 */
export type EntrySpec<S extends TObject> =
  | (EntrySpecBase<S> & { risk: "paid"; preview?: undefined; cost?(input: Static<S>, context: CallContext): Promise<Cost | undefined> })
  | (EntrySpecBase<S> & { risk: Exclude<Risk, "public" | "paid">; preview?(input: Static<S>, context: CallContext): Promise<PreviewOutcome> })
  | (EntrySpecBase<S> & { risk: "public"; preview(input: Static<S>, context: CallContext): Promise<ConfirmBody> });

export interface Entry {
  descriptor: EntryDescriptor;
  schema: TObject;
  localOnly?: true;
  run(input: unknown, context: CallContext): Promise<CallResult>;
  preview?(input: unknown, context: CallContext): Promise<PreviewOutcome>;
  cost?(input: unknown, context: CallContext): Promise<Cost | undefined>;
}

export function defineEntry<S extends TObject>(spec: EntrySpec<S>): Entry {
  const descriptor: EntryDescriptor = {
    name: spec.name,
    command: spec.command,
    summary: spec.summary,
    ...(spec.description ? { description: spec.description } : {}),
    risk: spec.risk,
    scope: spec.scope,
    ...(spec.positional?.length ? { positional: spec.positional } : {}),
    input: spec.input as unknown as Record<string, unknown>,
    ...(spec.experimental ? { experimental: true } : {}),
    ...(spec.provides ? { provides: spec.provides } : {}),
    ...(spec.dynamicModels ? { dynamicModels: true as const } : {}),
    ...(spec.tool ? { tool: spec.tool } : {}),
    ...(spec.agents === false ? { agents: false as const } : {}),
    ...(spec.ai ? { ai: true as const } : {}),
    ...(spec.preview ? { preview: true as const } : {}),
  };
  return {
    descriptor,
    schema: spec.input,
    ...(spec.localOnly ? { localOnly: true } : {}),
    run: (input, context) => spec.run(input as Static<S>, context),
    ...(spec.preview ? { preview: (input: unknown, context: CallContext) => spec.preview!(input as Static<S>, context) } : {}),
    ...(spec.risk === "paid" && spec.cost ? { cost: (input: unknown, context: CallContext) => spec.cost!(input as Static<S>, context) } : {}),
  };
}
