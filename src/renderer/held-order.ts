import { useRef } from "react";

/**
 * Keeps a list in the order it had when `held` began, as while it is open
 * under the pointer, so a row doesn't move out from under it when, say, a
 * conversation changes. Rows that arrive meanwhile go at the end and rows
 * that go drop out; once let go, the list shows its own order again.
 */
export function useHeldOrder<T extends { id: string }>(items: readonly T[], held: boolean): readonly T[] {
  const order = useRef<readonly string[]>([]);
  if (!held) {
    order.current = [];
    return items;
  }
  // A list that loads after it opens is held from when it arrives.
  if (!order.current.length) order.current = items.map((item) => item.id);
  // Arrivals join the held order at its end, and stay there.
  const known = new Set(order.current);
  const arrived = items.filter((item) => !known.has(item.id));
  if (arrived.length) order.current = [...order.current, ...arrived.map((item) => item.id)];
  const byId = new Map(items.map((item) => [item.id, item]));
  return order.current.flatMap((id) => byId.get(id) ?? []);
}
