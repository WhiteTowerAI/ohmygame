/** How many automatic reloads a crashing main renderer gets before asking the user instead of looping. */
export const RENDERER_RELOAD_LIMIT = 2;
/** Crashes further apart than this start a fresh count. */
export const RENDERER_CRASH_WINDOW_MS = 60_000;

export type RendererCrashAction = "ignore" | "reload" | "prompt";

/**
 * Decides how the desktop host responds when the main window's renderer process
 * exits unexpectedly: reload automatically for isolated crashes/OOMs, and fall
 * back to prompting if it keeps crashing in a short window.
 */
export class RendererCrashRecovery {
  #crashes: number[] = [];

  constructor(
    private readonly limit = RENDERER_RELOAD_LIMIT,
    private readonly windowMs = RENDERER_CRASH_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  record(reason: string): RendererCrashAction {
    if (reason === "clean-exit") return "ignore";
    const now = this.now();
    this.#crashes = this.#crashes.filter((at) => now - at <= this.windowMs);
    this.#crashes.push(now);
    return this.#crashes.length <= this.limit ? "reload" : "prompt";
  }

  reset(): void {
    this.#crashes = [];
  }
}
