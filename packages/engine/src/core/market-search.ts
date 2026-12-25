// Shared keyword matching and relevance ranking for signed plugin and Skill market indexes.

/** Splits a user or agent search string into normalized lowercase tokens (capped to avoid pathological inputs). */
export function queryTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 16);
}

/** Flattens a plain string or locale map across every locale so queries match in any language. */
export function flattenWords(value: string | Record<string, string> | undefined): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : Object.values(value).join(" ");
}

export interface SearchableItem {
  id: string;
  name: string;
  /** High-signal terms: localized display names, categories, programs, Skills, templates. */
  primary?: readonly (string | undefined)[];
  /** Supporting terms: descriptions, summaries, about text, publisher, repository. */
  secondary?: readonly (string | undefined)[];
  /** Small tie-break bonus (for example, official or featured entries). */
  boost?: number;
}

/**
 * Filters `items` to entries matching every whitespace-separated token in `query` across all locales and fields,
 * ranked by match specificity (exact id/name -> prefix -> primary metadata -> supporting text).
 */
export function rankMarketMatches<T>(items: readonly T[], query: string | undefined, describe: (item: T) => SearchableItem): T[] {
  const tokens = queryTokens(query);
  if (!tokens.length) return [...items];
  const full = tokens.join(" ");
  const scored: { item: T; score: number; index: number }[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    const meta = describe(item);
    const id = meta.id.toLowerCase();
    const name = meta.name.toLowerCase();
    const primary = (meta.primary ?? []).filter(Boolean).join(" ").toLowerCase();
    const secondary = (meta.secondary ?? []).filter(Boolean).join(" ").toLowerCase();
    const all = `${id} ${name} ${primary} ${secondary}`;
    if (!tokens.every((token) => all.includes(token))) continue;
    let score = meta.boost ?? 0;
    if (id === full || name === full) score += 100;
    else if (name.startsWith(full) || id.endsWith(`/${full}`)) score += 60;
    for (const token of tokens) {
      if (name === token || id === token) score += 40;
      else if (id.includes(token) || name.includes(token)) score += 25;
      else if (primary.includes(token)) score += 15;
      else if (secondary.includes(token)) score += 5;
    }
    scored.push({ item, score, index });
  }
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return scored.map((entry) => entry.item);
}
