// Local ledger of media generations (`omg gen image|video|3d|audio` and `omg canvas gen`): one JSONL record per
// completed generation in `<home>/media-usage.jsonl`, summarized by day, project, media kind, and model for `omg chat usage`
// and Settings › Usage.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { dayIn } from "../chat/usage.ts";
import { samePath } from "../core/relative.ts";

export const GEN_MEDIA = ["image", "video", "3d", "audio"] as const;
export type GenMedia = (typeof GEN_MEDIA)[number];

export const MEDIA_USAGE_FILE = "media-usage.jsonl";
const MEDIA_SET = new Set<string>(GEN_MEDIA);

export interface MediaUsageEntry {
  at: string;
  project: string;
  media: GenMedia;
  model: string;
  durationMs: number;
}

/** One day's media generations of one model in one project. */
export interface MediaUsageRow {
  /** `YYYY-MM-DD` in the asked time zone. */
  date: string;
  project: string;
  media: GenMedia;
  model: string;
  count: number;
  durationMs: number;
}

/** Appends one completed media generation to `<home>/media-usage.jsonl`; never throws over a completed generation. */
export function recordMediaUsage(home: string, entry: Omit<MediaUsageEntry, "at"> & { at?: string }): void {
  try {
    mkdirSync(home, { recursive: true });
    const record: MediaUsageEntry = {
      at: entry.at ?? new Date().toISOString(),
      project: entry.project,
      media: entry.media,
      model: entry.model,
      durationMs: Math.max(0, Math.round(entry.durationMs)),
    };
    appendFileSync(path.join(home, MEDIA_USAGE_FILE), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    // Best-effort local stats: never fail a completed generation.
  }
}

export interface MediaUsageOptions {
  /** Limit rows to this canonical project root (matched via `samePath` after optional normalization). */
  project?: string;
  /** Normalizes a stored project path (e.g. unwrapping Skill Studio `sandbox/` or matching registered casing). */
  normalizeProject?: (project: string) => string;
}

/** Every recorded media generation in `<home>/media-usage.jsonl`, added up by day, project, media kind, and model. */
export function mediaUsageRows(home: string, timeZone?: string, options?: MediaUsageOptions): MediaUsageRow[] {
  let raw: string;
  try {
    raw = readFileSync(path.join(home, MEDIA_USAGE_FILE), "utf8");
  } catch {
    return [];
  }
  const day = dayIn(timeZone);
  const rows = new Map<string, MediaUsageRow>();
  const targetProject = options?.project;
  const normalize = options?.normalizeProject;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: Partial<MediaUsageEntry>;
    try {
      parsed = JSON.parse(line) as Partial<MediaUsageEntry>;
    } catch {
      continue;
    }
    if (typeof parsed.at !== "string" || typeof parsed.project !== "string" || typeof parsed.model !== "string" || typeof parsed.media !== "string" || !MEDIA_SET.has(parsed.media)) continue;
    const normalizedProject = normalize ? normalize(parsed.project) : parsed.project;
    if (targetProject && !samePath(normalizedProject, targetProject)) continue;
    const at = new Date(parsed.at);
    if (Number.isNaN(at.getTime())) continue;
    const date = day(at);
    const media = parsed.media as GenMedia;
    const durationMs = typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) && parsed.durationMs > 0 ? parsed.durationMs : 0;
    const projectKey = targetProject ?? normalizedProject;
    const key = JSON.stringify([date, projectKey, media, parsed.model]);
    const row = rows.get(key) ?? rows.set(key, { date, project: projectKey, media, model: parsed.model, count: 0, durationMs: 0 }).get(key)!;
    row.count += 1;
    row.durationMs += durationMs;
  }
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
}
