import type { AgentModelRef } from "../shared/contracts.js";

/** A model as last used: its thinking level, if it has one, and whether fast mode was on. */
export interface RecentModel extends AgentModelRef {
  level?: string;
  fastMode?: true;
}

const RECENT_MODELS_KEY = "ohmygame:recent-models";
const RECENT_MODELS_LIMIT = 8;

/** Models the picker chose most recently, newest first, with the level each was last used at. */
export function loadRecentModels(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): RecentModel[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(RECENT_MODELS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): RecentModel[] => {
      if (!item || typeof item.provider !== "string" || typeof item.id !== "string") return [];
      return [{ provider: item.provider, id: item.id, ...(typeof item.level === "string" ? { level: item.level } : {}), ...(item.fastMode === true ? { fastMode: true as const } : {}) }];
    }).slice(0, RECENT_MODELS_LIMIT);
  } catch {
    return [];
  }
}

/** Moves each model to the front in turn, so the last one given ends up first. */
export function rememberModels(
  entries: RecentModel[],
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = globalThis.localStorage,
): void {
  let recents = loadRecentModels(storage);
  for (const entry of entries) {
    recents = [entry, ...recents.filter((item) => item.provider !== entry.provider || item.id !== entry.id)].slice(0, RECENT_MODELS_LIMIT);
  }
  try { storage?.setItem(RECENT_MODELS_KEY, JSON.stringify(recents)); } catch { /* Storage full or blocked: recents are a convenience. */ }
}
