import type { CallResult, ConfirmBody, EntryDescriptor, Risk, Scope } from "@omg/protocol";
import type { Static, TObject } from "typebox";

/** What an entry gets besides its input. */
export interface CallContext {
  /** The caller's working folder, when it sent one. */
  cwd?: string;
  /** Aborted when the job is cancelled. */
  signal: AbortSignal;
  /** Reports progress on the running job; shown live by every frontend. */
  progress(message: string, fraction?: number): void;
  /** The engine's home directory. */
  home: string;
  /** The chat whose agent made this call, when one did. */
  chat?: string;
  /** The job this call runs as; absent in previews. */
  jobId?: string;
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
  run(input: Static<S>, context: CallContext): Promise<CallResult>;
}

/** A public entry must say what it would do before it does it. */
export type EntrySpec<S extends TObject> =
  | (EntrySpecBase<S> & { risk: Exclude<Risk, "public">; preview?: undefined })
  | (EntrySpecBase<S> & { risk: "public"; preview(input: Static<S>, context: CallContext): Promise<ConfirmBody> });

export interface Entry {
  descriptor: EntryDescriptor;
  schema: TObject;
  run(input: unknown, context: CallContext): Promise<CallResult>;
  preview?(input: unknown, context: CallContext): Promise<ConfirmBody>;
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
  };
  return {
    descriptor,
    schema: spec.input,
    run: (input, context) => spec.run(input as Static<S>, context),
    ...(spec.risk === "public"
      ? { preview: (input: unknown, context: CallContext) => spec.preview(input as Static<S>, context) }
      : {}),
  };
}
