// Lightweight value-moment counter and module-owned `github_star` action for the inline chat composer cap.
// Dismissal syncs across windows via `/v1/ui` (`omg.starPromptDismissed`); the turn counter and last event id stay
// local-only via `choices.ts` so stale tabs never overwrite dismissal and multiple windows never double-count one turn.
import { useSyncExternalStore } from "react";
import { inShell } from "./appearance.ts";
import { keepChoice, readChoice, useChoice } from "./choices.ts";
import { engine } from "./engine.ts";

export const STAR_REPO_URL = "https://github.com/WhiteTowerAI/ohmygame";
export const STAR_PROMPT_DISMISSED_KEY = "omg.starPromptDismissed";
export const STAR_PROMPT_TURNS_KEY = "omg.starPromptTurns";
const STAR_PROMPT_EVENT_KEY = "omg.starPromptLastEvent";
export const STAR_PROMPT_THRESHOLD = 3;
const DONE_DISPLAY_MS = 1_800;

export type StarActionPhase = "idle" | "busy" | "fallback" | "done";
export interface StarActionState {
  phase: StarActionPhase;
  url: string;
}

let actionState: StarActionState = { phase: "idle", url: STAR_REPO_URL };
let inFlight: Promise<void> | undefined;
let doneTimer: ReturnType<typeof setTimeout> | undefined;
const actionListeners = new Set<() => void>();

function setActionState(next: StarActionState): void {
  if (actionState.phase === next.phase && actionState.url === next.url) return;
  actionState = next;
  for (const listener of actionListeners) listener();
}

function subscribeAction(listener: () => void): () => void {
  actionListeners.add(listener);
  return () => {
    actionListeners.delete(listener);
  };
}

function readTurns(): number {
  const raw = Number(readChoice(STAR_PROMPT_TURNS_KEY));
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** Records one cleanly completed live chat turn, deduplicated across windows by SSE `eventId`. */
export function noteCleanChatTurn(eventId?: number): void {
  if (readChoice(STAR_PROMPT_DISMISSED_KEY) === "1") return;
  if (eventId !== undefined) {
    const token = String(eventId);
    if (readChoice(STAR_PROMPT_EVENT_KEY) === token) return;
    keepChoice(STAR_PROMPT_EVENT_KEY, token);
  }
  const current = readTurns();
  if (current >= STAR_PROMPT_THRESHOLD) return;
  keepChoice(STAR_PROMPT_TURNS_KEY, String(current + 1));
}

/** Permanently hides the Star prompt across pages and windows on this computer. */
export function dismissStarPrompt(): void {
  clearTimeout(doneTimer);
  doneTimer = undefined;
  keepChoice(STAR_PROMPT_DISMISSED_KEY, "1");
  setActionState({ phase: "idle", url: STAR_REPO_URL });
}

/** Runs `github_star` at module scope so navigating away mid-request still records a successful star. */
export function requestGitHubStar(): Promise<void> {
  if (inFlight) return inFlight;
  clearTimeout(doneTimer);
  doneTimer = undefined;
  setActionState({ phase: "busy", url: STAR_REPO_URL });
  inFlight = (async () => {
    let url = STAR_REPO_URL;
    let starred = false;
    try {
      const result = await engine.run("github_star", {}, { yes: true });
      const data = result.data as { starred?: boolean; url?: string } | undefined;
      starred = Boolean(data?.starred);
      if (data?.url) url = data.url;
    } catch {
      starred = false;
    }
    if (starred) {
      keepChoice(STAR_PROMPT_DISMISSED_KEY, "1");
      setActionState({ phase: "done", url });
      doneTimer = setTimeout(() => {
        doneTimer = undefined;
        setActionState({ phase: "idle", url: STAR_REPO_URL });
      }, DONE_DISPLAY_MS);
      return;
    }
    if (inShell()) {
      window.open(url, "_blank", "noopener,noreferrer");
      dismissStarPrompt();
      return;
    }
    // In browsers, `noopener,noreferrer` always returns null and async window.open triggers popup blockers,
    // so switch to a synchronous external link the user opens with one click.
    setActionState({ phase: "fallback", url });
  })().finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

export function useStarPromptEligible(): boolean {
  const dismissed = useChoice(STAR_PROMPT_DISMISSED_KEY);
  const turnsRaw = useChoice(STAR_PROMPT_TURNS_KEY);
  const turns = Number(turnsRaw);
  return dismissed !== "1" && Number.isFinite(turns) && turns >= STAR_PROMPT_THRESHOLD;
}

export function useStarActionState(): StarActionState {
  return useSyncExternalStore(subscribeAction, () => actionState);
}
