import type { EntryCatalog } from "./catalog.ts";
import type { Config } from "./config.ts";

/** What a module gets from the engine it extends. */
export interface ModuleContext {
  home: string;
  catalog: EntryCatalog;
  config: Config;
  /** Goes to the engine's log. */
  log(message: string): void;
  /** Marks entries still loading; `GET /v1/catalog?settle=ms` waits for them. */
  loading(work: Promise<unknown>): void;
  /** Counts as use, so the engine doesn't stop for being idle (e.g. a preview being played). */
  activity(): void;
}

/** A part of the engine that adds entries and may own processes, such as the legacy bridge. */
export type EngineModule = (context: ModuleContext) => { stop(): Promise<void> };
