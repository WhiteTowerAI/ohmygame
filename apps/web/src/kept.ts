// What a page read last, kept while the app is open: coming back to the page shows it at once while it is read again,
// instead of a skeleton (stale while revalidate). Keys name what was read and, where the answer depends on who is
// signed in (likes, one's own games), the account.
const values = new Map<string, unknown>();

export function kept<T>(key: string): T | undefined {
  return values.get(key) as T | undefined;
}

/** Keeps the value and gives it back, so a load can keep and show it in one step: `setList(keep(key, list))`. */
export function keep<T>(key: string, value: T): T {
  values.set(key, value);
  return value;
}
