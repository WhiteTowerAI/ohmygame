// What a page read last, kept while the app is open: coming back to the page shows it at once while it is read again,
// instead of a skeleton (stale while revalidate). Keys name what was read and, where the answer depends on who is
// signed in (likes, one's own games), the account.
const MAX_KEPT = 200;
const values = new Map<string, unknown>();

export function kept<T>(key: string): T | undefined {
  if (!values.has(key)) return undefined;
  const value = values.get(key) as T;
  values.delete(key);
  values.set(key, value);
  return value;
}

/** Keeps the value and gives it back, so a load can keep and show it in one step: `setList(keep(key, list))`. */
export function keep<T>(key: string, value: T): T {
  values.delete(key);
  if (value !== undefined) {
    values.set(key, value);
    while (values.size > MAX_KEPT) {
      const oldest = values.keys().next().value;
      if (oldest === undefined) break;
      values.delete(oldest);
    }
  }
  return value;
}

const LOCAL_PREFIX = "ohmygame:";

/** Like `kept`, also hydrating once from localStorage across cold reloads so the first paint holds the last shape. */
export function keptLocal<T>(key: string, parse?: (raw: unknown) => T | undefined): T | undefined {
  const hit = kept<T>(key);
  if (hit !== undefined) return hit;
  try {
    const raw = localStorage.getItem(`${LOCAL_PREFIX}${key}`);
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    const value = parse ? parse(parsed) : (parsed as T);
    return value === undefined ? undefined : keep(key, value);
  } catch {
    return undefined;
  }
}

/** Like `keep`, also persisting to localStorage for cold reloads (storage failures fall back to in-memory SWR). */
export function keepLocal<T>(key: string, value: T): T {
  keep(key, value);
  try {
    localStorage.setItem(`${LOCAL_PREFIX}${key}`, JSON.stringify(value));
  } catch {
    // Storage may be unavailable; in-memory SWR cache still applies.
  }
  return value;
}
