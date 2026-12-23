// compat: since 0.0.0-beta.6.3, remove from 0.0.0-beta.8 and 2027-03-01. Bridges 0.0.0-beta.5.15 move-over apex cloud URLs in share.json and migrated .ohmygame/ WebP covers.
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isInsidePath } from "../core/relative.ts";
import { PRODUCTION_CLOUD } from "./sdk.ts";

const LEGACY_COVER_CANDIDATES = [
  ".ohmygame/cover.webp",
  ".ohmygame/cover-frozen.webp",
  ".ohmygame/local/cover-auto.webp",
] as const;

function normalizeOrigin(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Accepts both the canonical `beta.6` cloud origin and, when connected to OhMyGame's production cloud,
 * the apex / `www.` origin that `0.0.0-beta.5.15`'s `move-over-projects` wrote as its default `cloud` field in `share.json`.
 */
export function matchesSharedCloudUrl(savedCloud: string | undefined, currentCloud: string): boolean {
  if (typeof savedCloud !== "string" || !savedCloud.trim()) return false;
  const saved = normalizeOrigin(savedCloud);
  const current = normalizeOrigin(currentCloud);
  if (saved === current) return true;
  if (current !== normalizeOrigin(PRODUCTION_CLOUD)) return false;
  try {
    const parsed = new URL(current);
    const apexHost = parsed.hostname.replace(/^cloud\./i, "");
    if (!apexHost || apexHost === parsed.hostname) return false;
    return saved === `${parsed.protocol}//${apexHost}` || saved === `${parsed.protocol}//www.${apexHost}`;
  } catch {
    return false;
  }
}

/** Finds a WebP cover carried over inside `.ohmygame/` by `0.0.0-beta.5.15` when no `ohmygame.json` cover or playtest screenshot exists. */
export async function legacyShareCover(workspaceRoot: string): Promise<string | undefined> {
  const rootReal = await realpath(workspaceRoot).catch(() => undefined);
  if (!rootReal) return undefined;
  const metaDir = path.join(rootReal, ".ohmygame");
  const metaInfo = await lstat(metaDir).catch(() => undefined);
  if (!metaInfo || !metaInfo.isDirectory() || metaInfo.isSymbolicLink()) return undefined;
  for (const rel of LEGACY_COVER_CANDIDATES) {
    const candidate = path.join(rootReal, ...rel.split("/"));
    const info = await lstat(candidate).catch(() => undefined);
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
    const candidateReal = await realpath(candidate).catch(() => undefined);
    if (candidateReal && isInsidePath(rootReal, candidateReal)) return candidateReal;
  }
  return undefined;
}
