// React hook owning a `CoalescedLoader` per effect setup so StrictMode replay and dependency changes never reuse a disposed loader.
import { useEffect, useMemo } from "react";
import { type CoalescedLoader, createCoalescedLoader } from "./project-refresh.ts";

/**
 * Returns a stable trigger for `run` backed by an effect-owned `CoalescedLoader`.
 * Each effect setup creates a fresh loader and cleanup disposes it, isolating stale in-flight runs across
 * StrictMode replays, dependency changes, and unmount.
 */
export function useCoalescedLoader(run: (active: () => boolean) => Promise<unknown>): () => void {
  const { slot, trigger } = useMemo(() => {
    const slot: { current?: CoalescedLoader } = {};
    return {
      slot,
      trigger: () => {
        void slot.current?.trigger();
      },
    };
  }, [run]);
  useEffect(() => {
    const loader = createCoalescedLoader(run);
    slot.current = loader;
    return () => {
      loader.dispose();
      delete slot.current;
    };
  }, [run, slot]);
  return trigger;
}
