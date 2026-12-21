// Zero-dependency multi-token & fuzzy matcher, ranker, and highlight range builder for CommandMenu.

export interface SearchableCommand {
  id: string;
  label: string;
  group: string;
  subtitle?: string;
  keywords?: string;
  /** Shown only when the user types a query (e.g. full project file lists), keeping the empty menu scannable. */
  searchOnly?: boolean;
}

export interface TextRange {
  start: number;
  end: number;
}

export interface RankedCommand<T extends SearchableCommand> {
  command: T;
  /** Group heading to render under (may be `recentGroup` when query is empty). */
  group: string;
  score: number;
  labelRanges: TextRange[];
  subtitleRanges: TextRange[];
}

const BOUNDARY = /[\s/\\._:-]/;
const MAX_RESULTS = 60;

/** Merges overlapping or adjacent highlight ranges in ascending order. */
export function mergeRanges(ranges: readonly TextRange[]): TextRange[] {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.start <= prev.end) {
      if (next.end > prev.end) merged[merged.length - 1] = { start: prev.start, end: next.end };
    } else {
      merged.push(next);
    }
  }
  return merged;
}

/** Matches one lowercase token against `text`, returning a score (0..100) and highlight ranges. */
export function matchField(text: string, token: string): { score: number; ranges: TextRange[] } | undefined {
  if (!text || !token) return undefined;
  const lower = text.toLowerCase();
  if (lower === token) return { score: 100, ranges: [{ start: 0, end: text.length }] };
  if (lower.startsWith(token)) return { score: 86, ranges: [{ start: 0, end: token.length }] };

  const idx = lower.indexOf(token);
  if (idx >= 0) {
    // Prefer matches right after a word or path separator (e.g. "main" in "src/main.ts").
    let bestIdx = idx;
    let searchFrom = idx;
    while (searchFrom >= 0) {
      if (searchFrom === 0 || BOUNDARY.test(lower[searchFrom - 1]!)) {
        bestIdx = searchFrom;
        break;
      }
      searchFrom = lower.indexOf(token, searchFrom + 1);
    }
    const atBoundary = bestIdx === 0 || BOUNDARY.test(lower[bestIdx - 1]!);
    return {
      score: atBoundary ? 72 : 56,
      ranges: [{ start: bestIdx, end: bestIdx + token.length }],
    };
  }

  // Ordered subsequence fuzzy match (only for tokens >= 2 chars; reject overly scattered noise).
  if (token.length < 2) return undefined;
  const positions: number[] = [];
  let cursor = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!;
    const found = lower.indexOf(ch, cursor);
    if (found < 0) return undefined;
    positions.push(found);
    cursor = found + 1;
  }
  const span = positions[positions.length - 1]! - positions[0]! + 1;
  if (span > Math.max(token.length * 4, 16)) return undefined;

  let boundaryHits = 0;
  let contiguousHits = 0;
  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i]!;
    if (pos === 0 || BOUNDARY.test(lower[pos - 1]!)) boundaryHits++;
    if (i > 0 && pos === positions[i - 1]! + 1) contiguousHits++;
  }
  const density = token.length / span;
  const score = Math.min(48, Math.round(20 + density * 12 + boundaryHits * 4 + contiguousHits * 3));
  const ranges = mergeRanges(positions.map((pos) => ({ start: pos, end: pos + 1 })));
  return { score, ranges };
}

/**
 * Filters, scores, and groups commands for `CommandMenu`.
 * - Empty query: shows up to `maxRecent` valid recent items first, then remaining non-`searchOnly` commands in group order.
 * - Non-empty query: multi-token AND matching across label, subtitle, keywords, and group; orders groups by their top score
 *   and items within each group by descending score so exact/prefix matches always surface at index 0.
 */
export function rankCommands<T extends SearchableCommand>(
  commands: readonly T[],
  query: string,
  options: { recentIds?: readonly string[]; recentGroup?: string; maxRecent?: number; maxResults?: number } = {},
): RankedCommand<T>[] {
  const { recentIds = [], recentGroup, maxRecent = 5, maxResults = MAX_RESULTS } = options;
  const trimmed = query.trim().toLowerCase();

  if (!trimmed) {
    const byId = new Map(commands.map((command) => [command.id, command]));
    const pickedRecent = new Set<string>();
    const recentItems: RankedCommand<T>[] = [];
    if (recentGroup && recentIds.length) {
      for (const id of recentIds) {
        if (recentItems.length >= maxRecent) break;
        const found = byId.get(id);
        if (!found || pickedRecent.has(found.id)) continue;
        pickedRecent.add(found.id);
        recentItems.push({ command: found, group: recentGroup, score: 0, labelRanges: [], subtitleRanges: [] });
      }
    }
    const byGroup = new Map<string, RankedCommand<T>[]>();
    for (const command of commands) {
      if (command.searchOnly || pickedRecent.has(command.id)) continue;
      let bucket = byGroup.get(command.group);
      if (!bucket) {
        bucket = [];
        byGroup.set(command.group, bucket);
      }
      bucket.push({ command, group: command.group, score: 0, labelRanges: [], subtitleRanges: [] });
    }
    const grouped: RankedCommand<T>[] = [...recentItems];
    for (const bucket of byGroup.values()) grouped.push(...bucket);
    return grouped;
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const recentSet = new Set(recentIds);
  const scored: { item: RankedCommand<T>; order: number }[] = [];

  for (let order = 0; order < commands.length; order++) {
    const command = commands[order]!;
    let total = 0;
    let allInLabel = true;
    let matchedAll = true;
    const labelRanges: TextRange[] = [];
    const subtitleRanges: TextRange[] = [];

    for (const token of tokens) {
      const labelHit = matchField(command.label, token);
      const subtitleHit = command.subtitle ? matchField(command.subtitle, token) : undefined;
      const keywordsHit = command.keywords ? matchField(command.keywords, token) : undefined;
      const groupHit = matchField(command.group, token);

      const best = Math.max(
        labelHit ? labelHit.score : 0,
        subtitleHit ? subtitleHit.score * 0.72 : 0,
        keywordsHit ? keywordsHit.score * 0.62 : 0,
        groupHit ? groupHit.score * 0.45 : 0,
      );
      if (best === 0) {
        matchedAll = false;
        break;
      }
      total += best;
      if (labelHit) labelRanges.push(...labelHit.ranges);
      else allInLabel = false;
      if (subtitleHit) subtitleRanges.push(...subtitleHit.ranges);
    }

    if (!matchedAll) continue;
    if (allInLabel) total += 10;
    if (recentSet.has(command.id)) total += 4;
    scored.push({
      item: {
        command,
        group: command.group,
        score: total,
        labelRanges: mergeRanges(labelRanges),
        subtitleRanges: mergeRanges(subtitleRanges),
      },
      order,
    });
  }

  if (!scored.length) return [];

  // Rank groups by their strongest match so the best hit is always first, while keeping results grouped cleanly.
  const byGroup = new Map<string, { bestScore: number; bestOrder: number; items: { item: RankedCommand<T>; order: number }[] }>();
  for (const entry of scored) {
    const bucket = byGroup.get(entry.item.group);
    if (!bucket) {
      byGroup.set(entry.item.group, { bestScore: entry.item.score, bestOrder: entry.order, items: [entry] });
    } else {
      bucket.items.push(entry);
      if (entry.item.score > bucket.bestScore || (entry.item.score === bucket.bestScore && entry.order < bucket.bestOrder)) {
        bucket.bestScore = entry.item.score;
        bucket.bestOrder = entry.order;
      }
    }
  }

  const orderedBuckets = [...byGroup.values()].sort((a, b) => b.bestScore - a.bestScore || a.bestOrder - b.bestOrder);
  const result: RankedCommand<T>[] = [];
  for (const bucket of orderedBuckets) {
    bucket.items.sort((a, b) => b.item.score - a.item.score || a.order - b.order);
    for (const entry of bucket.items) {
      result.push(entry.item);
      if (result.length >= maxResults) return result;
    }
  }
  return result;
}
