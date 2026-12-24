// Scroll state transitions for the chat timeline: decouples auto-follow locking from "Back to latest" visibility,
// adds hysteresis so near-bottom nudges never flicker the button, and protects in-flight smooth jumps.

export interface ChatScrollState {
  /** Auto-scroll to the bottom when thread content or layout grows. */
  following: boolean;
  /** Programmatic smooth scroll toward the bottom (from clicking "Back to latest") is in flight. */
  jumping: boolean;
  /** Whether the floating "Back to latest" control should be shown. */
  behind: boolean;
  /** Last observed `scrollTop` (high-water mark across sub-pixel upward ticks) for direction detection. */
  prevScrollTop: number;
}

export interface ChatScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  inputHeight: number;
}

/** Upward scroll distance past the bottom that immediately disengages auto-follow so streaming never fights the reader. */
const UNPIN_GAP = 8;
/** Distance from the bottom within which auto-follow re-engages (aligned with `.timeline`'s 24 px bottom clearance). */
export const CHAT_SCROLL_REPIN_GAP = 28;
/** Distance below which a visible "Back to latest" button hides again (lower edge of the hysteresis band). */
const HIDE_GAP = 64;
/** Scroll-up threshold bounds before showing "Back to latest" (30% of the readable area above the composer). */
const SHOW_MIN_GAP = 160;
const SHOW_MAX_GAP = 240;
const SHOW_RATIO = 0.3;

export function initialChatScrollState(scrollTop = 0): ChatScrollState {
  return { following: true, jumping: false, behind: false, prevScrollTop: scrollTop };
}

export function gapFromBottom(metrics: Pick<ChatScrollMetrics, "scrollTop" | "scrollHeight" | "clientHeight">): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

/** Distance from the bottom at which "Back to latest" appears, scaled to the readable area above the composer. */
export function showLatestThreshold(clientHeight: number, inputHeight: number): number {
  const visibleHeight = Math.max(0, clientHeight - inputHeight);
  return Math.max(SHOW_MIN_GAP, Math.min(SHOW_MAX_GAP, Math.round(visibleHeight * SHOW_RATIO)));
}

function nextBehind(wasBehind: boolean, gap: number, showThreshold: number): boolean {
  if (gap <= HIDE_GAP) return false;
  if (gap >= showThreshold) return true;
  return wasBehind;
}

function settleFromGap(metrics: ChatScrollMetrics, wasBehind: boolean): ChatScrollState {
  const gap = gapFromBottom(metrics);
  if (gap <= CHAT_SCROLL_REPIN_GAP) return initialChatScrollState(metrics.scrollTop);
  return {
    following: false,
    jumping: false,
    behind: nextBehind(wasBehind, gap, showLatestThreshold(metrics.clientHeight, metrics.inputHeight)),
    prevScrollTop: metrics.scrollTop,
  };
}

/** Transitions scroll state on a `scroll` event from `.agent-body`. */
export function onChatScroll(state: ChatScrollState, metrics: ChatScrollMetrics): ChatScrollState {
  if (metrics.clientHeight <= 0) return state;
  const gap = gapFromBottom(metrics);
  const scrollingUp = metrics.scrollTop < state.prevScrollTop - 0.5;
  // Preserve the high-water mark across sub-pixel upward ticks so slow high-DPI trackpad scrolls still cross the threshold.
  const prevScrollTop = !scrollingUp && metrics.scrollTop < state.prevScrollTop ? state.prevScrollTop : metrics.scrollTop;

  // Any deliberate upward scroll past bottom jitter immediately yields control to the reader.
  if (scrollingUp && gap > UNPIN_GAP) {
    return {
      following: false,
      jumping: false,
      behind: nextBehind(state.behind, gap, showLatestThreshold(metrics.clientHeight, metrics.inputHeight)),
      prevScrollTop,
    };
  }

  // Reaching the bottom always finishes any in-flight jump and re-engages auto-follow.
  if (gap <= CHAT_SCROLL_REPIN_GAP) return initialChatScrollState(prevScrollTop);

  // Ignore intermediate downward scroll frames while a smooth "Back to latest" glide is in flight.
  if (state.jumping) return { following: true, jumping: true, behind: false, prevScrollTop };

  // Stay pinned when scrollTop did not move upward (e.g. an image grew scrollHeight before ResizeObserver re-pinned).
  if (state.following) return initialChatScrollState(prevScrollTop);

  return {
    following: false,
    jumping: false,
    behind: nextBehind(state.behind, gap, showLatestThreshold(metrics.clientHeight, metrics.inputHeight)),
    prevScrollTop,
  };
}

/** Re-evaluates unpinned scroll state when timeline content, composer height, or viewport size changes without a `scroll` event. */
export function onChatResize(state: ChatScrollState, metrics: ChatScrollMetrics): ChatScrollState {
  if (state.following || metrics.clientHeight <= 0) return state;
  const gap = gapFromBottom(metrics);
  // Only re-pin on layout resize when content no longer overflows past the bottom (gap <= 1 px);
  // otherwise keep `following: false` so a deliberate 10–25 px upward scroll is never snapped back to bottom by streaming deltas.
  if (gap <= 1) return initialChatScrollState(metrics.scrollTop);
  return {
    following: false,
    jumping: false,
    behind: nextBehind(state.behind, gap, showLatestThreshold(metrics.clientHeight, metrics.inputHeight)),
    prevScrollTop: metrics.scrollTop,
  };
}

/** Cancels an in-flight smooth jump when the user takes manual control (upward wheel or pointer interaction). */
export function interruptChatJump(state: ChatScrollState, metrics: ChatScrollMetrics): ChatScrollState {
  if (!state.jumping) return state;
  if (metrics.clientHeight <= 0) return { ...state, following: false, jumping: false };
  return settleFromGap(metrics, false);
}
