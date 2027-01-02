// When a call waits for the person to say yes, and what they are asked: the rules, apart from how calls arrive (an
// agent through the engine's address, a plugin through `host.call`).
import type { CallResult, ConfirmBody, EntryDescriptor } from "@omg/protocol";
import { isUnchangedPreview, type CallContext, type Cost, type Entry } from "./entry.ts";
import { EngineError } from "./errors.ts";

/**
 * The rules for a call from a plugin's page (PAGE_HEADER), which the plugins module keeps: the input it runs with (a
 * page's chats are its own) and what the person is asked first, if anything; `confirmed` runs once they said yes.
 * Throws for a call the page may not make.
 */
export type PageCalls = (page: string, entry: Entry, input: unknown, cwd?: string) => Promise<{ input: unknown; confirm?: ConfirmBody; confirmed?: () => Promise<void> }>;

/** Asks the person in the chat a call came from; true when they said yes. */
export type AskInChat = (request: { chat: string; cwd: string | undefined; entry: EntryDescriptor; title: string; detail?: string; signal: AbortSignal }) => Promise<boolean>;

/**
 * Inside a chat, `--yes` / `yes: true` requests execution rather than bypassing the person: spending, publishing, and
 * previewed write entries still go through the chat's approval rules before running.
 */
export const asksInChat = (entry: Entry): boolean => entry.descriptor.risk === "paid" || entry.descriptor.risk === "public" || entry.preview !== undefined;

export interface AskFirst {
  ask: AskInChat;
  /** Whether the call needs a yes even when its preview has nothing to say. */
  always: boolean;
  /** What the call is about (its first argument), shown on the card. */
  subject?: string;
  /** Who wants it, when it isn't the chat's agent (a plugin). */
  asker?: string;
  progress(message: string): void;
}

export interface AskFirstResult {
  unchanged?: CallResult;
  approved?: Cost;
  reviewId?: string;
}

/**
 * Asks the person in `chat` before `entry` runs, and throws when they say no. What it runs on goes on the card when the
 * entry can tell; a call that can't run (a model that isn't there) fails here, as nobody should say yes to it.
 * Returns `unchanged` when `entry.preview` found nothing to change and no extra approval is needed, or `approved` with
 * the resolved `Cost` so the entry can verify nothing drifted before spending.
 */
export async function askFirst(entry: Entry, input: unknown, context: CallContext & { chat: string }, options: AskFirst): Promise<AskFirstResult | undefined> {
  const quiet = { ...context, progress: () => {} };
  const outcome = entry.preview ? await entry.preview(input, quiet) : undefined;
  if (isUnchangedPreview(outcome) && !options.always) return { unchanged: outcome.unchanged };
  const preview = outcome && !isUnchangedPreview(outcome) ? outcome : undefined;
  if (!preview && !options.always) return undefined;
  const cost = entry.cost
    ? await entry.cost(input, quiet).catch((cause: unknown) => {
        if (cause instanceof EngineError && (cause.code === "not_found" || cause.code === "invalid_input")) throw cause;
        return undefined;
      })
    : undefined;
  // Nothing to spend and nothing to show: it just runs, still carrying the free cost so run() catches free->paid drift.
  if (cost?.free && !preview) return { approved: cost };
  const { risk, command } = entry.descriptor;
  const verb = risk === "public" ? "Make public" : risk !== "paid" ? "Allow" : "Spend credits";
  const shown = `omg ${command.join(" ")}`;
  const subject = options.subject ? ` "${options.subject.length > 80 ? `${options.subject.slice(0, 79)}…` : options.subject}"` : "";
  const detail = preview?.text ?? (cost ? `Model: ${cost.model}` : undefined);
  options.progress("Waiting for the person to answer in the chat");
  const yes = await options.ask({
    chat: context.chat,
    cwd: context.cwd,
    entry: entry.descriptor,
    title: `${verb}: ${shown}${subject}${options.asker ? ` (for ${options.asker})` : ""}`,
    ...(detail ? { detail } : {}),
    signal: context.signal,
  });
  if (!yes) throw new EngineError("failed", `The person said no to ${shown} in the chat. Don't try this again unless they ask for it.`);
  const previewData = preview?.data as { reviewId?: unknown } | undefined;
  const reviewId = typeof previewData?.reviewId === "string" ? previewData.reviewId : undefined;
  return cost || reviewId ? { ...(cost ? { approved: cost } : {}), ...(reviewId ? { reviewId } : {}) } : undefined;
}
