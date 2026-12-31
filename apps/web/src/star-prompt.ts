// Lightweight value-moment eligibility, snooze/dismiss lifecycle, and module-owned `github_star` action shared by
// the inline chat composer cap, publish success prompts, and Settings › About.
// Permanent dismissal (`omg.starPromptDismissed`), qualification (`omg.starPromptEligible`), and external-visit
// cooldown (`omg.starPromptSnoozeUntil`) sync across local windows/ports via `/v1/ui`, while raw turn counts and the
// boot-qualified event dedup window stay origin-local in `localStorage`.
import { useSyncExternalStore } from "react";
import { inShell } from "./appearance.ts";
import { keepChoice, readChoice, useChoice, useChoicesSyncState } from "./choices.ts";
import { engine, useCanManageHost } from "./engine.ts";
import { captureEvent } from "./telemetry.ts";

export const STAR_REPO_URL = "https://github.com/WhiteTowerAI/ohmygame";
const STAR_PROMPT_DISMISSED_KEY = "omg.starPromptDismissed";
const STAR_PROMPT_ELIGIBLE_KEY = "omg.starPromptEligible";
const STAR_PROMPT_SNOOZE_KEY = "omg.starPromptSnoozeUntil";
const STAR_PROMPT_TURNS_KEY = "omg.starPromptTurns";
const STAR_PROMPT_EVENTS_KEY = "omg.starPromptEvents";
const MAX_SEEN_EVENTS = 16;
const STAR_PROMPT_THRESHOLD = 3;
const STAR_PROMPT_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const DONE_DISPLAY_MS = 1_800;

export type StarPromptSurface = "chat" | "game_publish" | "skill_publish" | "plugin_publish";
type StarActionPhase = "idle" | "busy" | "fallback" | "done";
export interface StarActionState {
  phase: StarActionPhase;
  url: string;
  surface?: StarPromptSurface;
}

let actionState: StarActionState = { phase: "idle", url: STAR_REPO_URL };
let actionSeq = 0;
let inFlight: Promise<void> | undefined;
let doneTimer: ReturnType<typeof setTimeout> | undefined;
const actionListeners = new Set<() => void>();

function setActionState(next: StarActionState): void {
  if (actionState.phase === next.phase && actionState.url === next.url && actionState.surface === next.surface) return;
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

function readSeenEvents(): string[] {
  const raw = readChoice(STAR_PROMPT_EVENTS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function isSnoozedRaw(raw: string | null, now = Date.now()): boolean {
  const until = Number(raw);
  return Number.isFinite(until) && until > now;
}

/** Records one cleanly completed live chat turn, deduplicated across windows and engine boots by `(boot, eventId)`. */
export function noteCleanChatTurn(eventId?: number, boot = ""): void {
  if (readChoice(STAR_PROMPT_DISMISSED_KEY) === "1" || readChoice(STAR_PROMPT_ELIGIBLE_KEY) === "1") return;
  if (eventId !== undefined) {
    const token = `${boot}:${eventId}`;
    const seen = readSeenEvents();
    if (seen.includes(token)) return;
    const nextSeen = [...seen, token].slice(-MAX_SEEN_EVENTS);
    keepChoice(STAR_PROMPT_EVENTS_KEY, JSON.stringify(nextSeen));
  }
  const next = Math.min(STAR_PROMPT_THRESHOLD, readTurns() + 1);
  keepChoice(STAR_PROMPT_TURNS_KEY, String(next));
  if (next >= STAR_PROMPT_THRESHOLD) keepChoice(STAR_PROMPT_ELIGIBLE_KEY, "1");
}

/** Marks the user eligible for the Star prompt after a high-value milestone (e.g., publishing a game, Skill, or plugin). */
export function markStarPromptEligible(): void {
  if (readChoice(STAR_PROMPT_DISMISSED_KEY) === "1" || readChoice(STAR_PROMPT_ELIGIBLE_KEY) === "1") return;
  keepChoice(STAR_PROMPT_ELIGIBLE_KEY, "1");
}

function resetAction(): void {
  actionSeq++;
  clearTimeout(doneTimer);
  doneTimer = undefined;
  setActionState({ phase: "idle", url: STAR_REPO_URL });
}

/** Permanently hides the Star prompt across pages and windows on this computer (explicit `×` or confirmed star). */
export function dismissStarPrompt(surface?: StarPromptSurface): void {
  resetAction();
  keepChoice(STAR_PROMPT_DISMISSED_KEY, "1");
  if (surface) captureEvent("star_prompt_dismissed", { surface });
}

/**
 * Records an unverified external GitHub visit: snoozes prompts for 7 days on the first visit so a failed browser
 * launch or unauthenticated tab never permanently burns the prompt, and permanently dismisses on a second visit.
 */
function recordExternalVisit(): void {
  resetAction();
  if (readChoice(STAR_PROMPT_DISMISSED_KEY) === "1") return;
  if (readChoice(STAR_PROMPT_SNOOZE_KEY)) {
    keepChoice(STAR_PROMPT_DISMISSED_KEY, "1");
  } else {
    keepChoice(STAR_PROMPT_SNOOZE_KEY, String(Date.now() + STAR_PROMPT_SNOOZE_MS));
  }
}

/** Called when the user clicks an explicit external GitHub Star link (browser fallback, LAN device, or Settings › About). */
export function noteExternalStarVisit(surface: StarPromptSurface | "about", mode: "link" | "fallback_link" = "link"): void {
  captureEvent("star_prompt_clicked", { surface, mode });
  recordExternalVisit();
}

/** Runs `github_star` at module scope so navigating away mid-request still records a confirmed star. */
export function requestGitHubStar(surface: StarPromptSurface = "chat"): Promise<void> {
  if (inFlight) return inFlight;
  const seq = ++actionSeq;
  clearTimeout(doneTimer);
  doneTimer = undefined;
  setActionState({ phase: "busy", url: STAR_REPO_URL, surface });
  captureEvent("star_prompt_clicked", { surface, mode: "auto" });
  inFlight = (async () => {
    let url = STAR_REPO_URL;
    let starred = false;
    let via: string | undefined;
    try {
      const result = await engine.run("github_star", {}, { yes: true });
      const data = result.data as { starred?: boolean; via?: string; url?: string } | undefined;
      starred = Boolean(data?.starred);
      if (typeof data?.via === "string" && data.via) via = data.via;
      if (data?.url) url = data.url;
    } catch {
      starred = false;
    }
    if (starred) {
      keepChoice(STAR_PROMPT_DISMISSED_KEY, "1");
      captureEvent("star_prompt_result", { surface, outcome: "starred", ...(via ? { via } : {}) });
      if (seq === actionSeq) {
        setActionState({ phase: "done", url, surface });
        doneTimer = setTimeout(() => {
          doneTimer = undefined;
          if (seq === actionSeq) setActionState({ phase: "idle", url: STAR_REPO_URL });
        }, DONE_DISPLAY_MS);
      }
      return;
    }
    // If this or another window dismissed or snoozed while `github_star` was running, clear busy state and drop the fallback quietly.
    if (seq !== actionSeq || readChoice(STAR_PROMPT_DISMISSED_KEY) === "1" || isSnoozedRaw(readChoice(STAR_PROMPT_SNOOZE_KEY))) {
      if (seq === actionSeq) setActionState({ phase: "idle", url: STAR_REPO_URL });
      return;
    }
    if (inShell()) {
      window.open(url, "_blank", "noopener,noreferrer");
      captureEvent("star_prompt_result", { surface, outcome: "browser" });
      recordExternalVisit();
      return;
    }
    // In browsers, `noopener,noreferrer` always returns null and async window.open triggers popup blockers,
    // so switch to a synchronous external link the user opens with one click.
    captureEvent("star_prompt_result", { surface, outcome: "fallback_link" });
    setActionState({ phase: "fallback", url, surface });
  })().finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

/** True when authoritative choices have settled (on local hosts) and the user has neither dismissed nor snoozed. */
export function useStarPromptCanOffer(): boolean {
  const canManageHost = useCanManageHost();
  const syncState = useChoicesSyncState();
  const dismissed = useChoice(STAR_PROMPT_DISMISSED_KEY);
  const snoozeRaw = useChoice(STAR_PROMPT_SNOOZE_KEY);
  if (canManageHost && syncState !== "synced") return false;
  return dismissed !== "1" && !isSnoozedRaw(snoozeRaw);
}

/** True when the chat composer Star cap is eligible to appear (synced, not dismissed/snoozed, and milestone reached). */
export function useStarPromptEligible(): boolean {
  const canOffer = useStarPromptCanOffer();
  const eligibleFlag = useChoice(STAR_PROMPT_ELIGIBLE_KEY);
  const turnsRaw = useChoice(STAR_PROMPT_TURNS_KEY);
  const turns = Number(turnsRaw);
  return canOffer && (eligibleFlag === "1" || (Number.isFinite(turns) && turns >= STAR_PROMPT_THRESHOLD));
}

export function useStarActionState(): StarActionState {
  return useSyncExternalStore(subscribeAction, () => actionState);
}
