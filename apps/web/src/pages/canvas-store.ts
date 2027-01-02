// Per-Board canvas UI state kept outside React context, so rename, model-catalog, tool,
// main-document and file-list changes notify only the nodes that read them (#2090).
import type { CallResponse, CanvasBoardData, JobStatus, Tool } from "@omg/protocol";
import { mediaModelName } from "../providers/vendor.ts";
import type { Setting } from "./canvas-view.ts";

/** A model as the engine's `models` entry lists it, with how a node names it; the canvas needs its name and sizes. */
export interface MediaModel {
  provider: string;
  id: string;
  /** Canonical catalog name (`<provider>/<id>`), used for presentation and provider marks. */
  catalogName: string;
  name: string;
  /** Optional per-model secondary label from `properties.model.anyOf[].description`. */
  detail?: string;
  /** What can be set for it, by input name (aspectRatio, seconds, the model's own). */
  settings: Record<string, Setting>;
  /** Maximum reference images the model accepts (0 when it takes none; undefined when unbounded). */
  maxImages?: number;
  /** Maximum reference videos the model accepts (video models only; 0 when unsupported, undefined when unbounded). */
  maxVideos?: number;
  /** Maximum reference audio clips the model accepts (video models only; 0 when unsupported, undefined when unbounded). */
  maxAudios?: number;
  /** What a node without a model of its own runs with. */
  default?: boolean;
}

/** The models returned for a media kind, including whether default generation is turned off. */
export type MediaModelList = { models: MediaModel[]; off?: boolean } | "loading" | "failed";

/** A media tool entry as `useMediaTools` lists it (kept structural so root Node typecheck pulls no DOM files). */
export interface CanvasTool {
  name: string;
  media: Tool["media"];
  title: string;
}

/** Shared empty list used as a stable snapshot by media nodes that aren't viewing a file. */
export const NO_TOOLS: readonly CanvasTool[] = Object.freeze([]);

/** What a model catalog response lists for one model. */
interface ListedModel {
  name: string;
  label?: string;
  detail?: string;
  node: { provider: string; id: string };
  settings: MediaModel["settings"];
  maxImages?: number;
  maxVideos?: number;
  maxAudios?: number;
  default?: boolean;
}

/** The engine calls the store makes: `models` and model catalog invalidation. */
export interface ModelsClient {
  run(command: string, input?: unknown): Promise<{ data?: unknown }>;
}

/** Quantized canvas zoom tier for media LOD and overview cold-load gating. */
export type CanvasZoomTier = "overview" | "medium" | "normal" | "detail";

/** Viewport-derived media loading policy shared across canvas media stages without per-pixel zoom re-renders. */
export interface CanvasMediaPolicy {
  /** False until the board restores its saved viewport or completes initial fitView. */
  ready: boolean;
  /** True during active pan/zoom gestures and a short settle window afterwards. */
  moving: boolean;
  /** Quantized zoom tier (with hysteresis across tier boundaries). */
  zoomTier: CanvasZoomTier;
}

/** Quantizes canvas zoom into four media LOD tiers with hysteresis so slight wheel jitter never thrashes thumbnails. */
export function nextCanvasZoomTier(zoom: number, current?: CanvasZoomTier): CanvasZoomTier {
  const safe = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  if (current === "overview") {
    if (safe < 0.25) return "overview";
  } else if (safe < 0.22) {
    return "overview";
  }
  if (current === "detail") {
    if (safe >= 1.25) return "detail";
  } else if (safe >= 1.35) {
    return "detail";
  }
  if (current === "medium") {
    return safe < 0.58 ? "medium" : "normal";
  }
  if (current === "normal") {
    return safe < 0.52 ? "medium" : "normal";
  }
  return safe < 0.55 ? "medium" : "normal";
}

/** Immutable snapshot read by `useSyncExternalStore` selectors; unchanged fields keep their references. */
export interface CanvasUiSnapshot {
  renamingId: string | undefined;
  mediaModels: Readonly<Record<string, MediaModelList>>;
  knownFiles: ReadonlySet<string> | undefined;
  tools: readonly CanvasTool[];
  mainDocument: string | undefined;
  mediaPolicy: CanvasMediaPolicy;
}

const INITIAL_MEDIA_POLICY: CanvasMediaPolicy = Object.freeze({
  ready: false,
  moving: false,
  zoomTier: "normal",
});

const INITIAL_STATE: CanvasUiSnapshot = {
  renamingId: undefined,
  mediaModels: {},
  knownFiles: undefined,
  tools: NO_TOOLS,
  mainDocument: undefined,
  mediaPolicy: INITIAL_MEDIA_POLICY,
};

/**
 * Mutable, subscribable canvas UI state for one Board. Components read narrow slices through
 * `useCanvasUi`; the Board's Actions context carries only this stable store and its callbacks,
 * so updating any field here re-renders only subscribers whose selector value changed.
 */
export class CanvasUiStore {
  private state: CanvasUiSnapshot = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private readonly asked = new Set<string>();
  private readonly latestRequest = new Map<string, number>();

  /** The current immutable snapshot for `useSyncExternalStore` selectors. */
  get snapshot(): CanvasUiSnapshot {
    return this.state;
  }

  /** Subscribes to store changes; the returned function unsubscribes. Bound for `useSyncExternalStore`. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Starts editing the inline title of `nodeId`. */
  setRenamingId(renamingId: string | undefined): void {
    this.update({ renamingId });
  }

  /** Ends inline title editing only when `nodeId` is the node being renamed (a late blur can't clear another). */
  clearRenaming(nodeId: string): void {
    if (this.state.renamingId === nodeId) this.setRenamingId(undefined);
  }

  /** Mirrors the Board-owned values nodes read (project files, media tools, main design document) in one update. */
  setBoard({ knownFiles, tools, mainDocument }: Pick<CanvasUiSnapshot, "knownFiles" | "tools" | "mainDocument">): void {
    this.update({ knownFiles, tools, mainDocument });
  }

  /** Marks whether the board's initial viewport restore / fitView has settled. */
  setViewportReady(ready: boolean): void {
    this.updateMediaPolicy({ ready });
  }

  /** Marks whether the viewport is actively panning/zooming (or within its brief settle window). */
  setViewportMoving(moving: boolean): void {
    this.updateMediaPolicy({ moving });
  }

  /** Updates the quantized zoom tier; continuous zoom changes within the same tier do not notify subscribers. */
  setViewportZoom(zoom: number): void {
    const zoomTier = nextCanvasZoomTier(zoom, this.state.mediaPolicy.zoomTier);
    this.updateMediaPolicy({ zoomTier });
  }

  private updateMediaPolicy(patch: Partial<CanvasMediaPolicy>): void {
    const current = this.state.mediaPolicy;
    const next: CanvasMediaPolicy = {
      ready: patch.ready ?? current.ready,
      moving: patch.moving ?? current.moving,
      zoomTier: patch.zoomTier ?? current.zoomTier,
    };
    if (next.ready === current.ready && next.moving === current.moving && next.zoomTier === current.zoomTier) return;
    this.update({ mediaPolicy: next });
  }

  /** The models known for `media`: "loading" before the first answer, "failed", or the stable list object. */
  models(media: string): MediaModelList {
    return this.state.mediaModels[media] ?? "loading";
  }

  /**
   * Asks the engine for a media kind's model list once; a failed answer allows a retry.
   * A response is dropped when a newer request for the same kind was made since.
   */
  async loadModels(client: ModelsClient, media: string): Promise<void> {
    if (this.asked.has(media)) return;
    this.asked.add(media);
    const request = (this.latestRequest.get(media) ?? 0) + 1;
    this.latestRequest.set(media, request);
    try {
      const result = await client.run("models", { media });
      if (this.latestRequest.get(media) !== request) return;
      const entry = (result.data as { media?: { models?: ListedModel[]; off?: boolean }[] } | undefined)?.media?.[0];
      const listed = entry?.models ?? [];
      const shown: MediaModel[] = listed.map((model) => ({
        ...model.node,
        catalogName: model.name,
        name: mediaModelName(model),
        ...(model.detail ? { detail: model.detail } : {}),
        settings: model.settings,
        ...(model.maxImages !== undefined ? { maxImages: model.maxImages } : {}),
        ...(model.maxVideos !== undefined ? { maxVideos: model.maxVideos } : {}),
        ...(model.maxAudios !== undefined ? { maxAudios: model.maxAudios } : {}),
        ...(model.default ? { default: true } : {}),
      }));
      this.setMediaModel(media, { models: shown, ...(entry?.off ? { off: true } : {}) });
    } catch {
      if (this.latestRequest.get(media) !== request) return;
      this.asked.delete(media);
      this.setMediaModel(media, "failed");
    }
  }

  /** Reloads every catalog kind asked for so far (including previously failed kinds) on provider/catalog changes. */
  invalidateModels(client: ModelsClient): void {
    const shown = new Set([...this.asked, ...Object.keys(this.state.mediaModels)]);
    this.asked.clear();
    for (const media of shown) void this.loadModels(client, media);
  }

  private setMediaModel(media: string, list: MediaModelList): void {
    if (Object.is(this.state.mediaModels[media], list)) return;
    this.update({ mediaModels: { ...this.state.mediaModels, [media]: list } });
  }

  private update(patch: Partial<CanvasUiSnapshot>): void {
    if (Object.entries(patch).every(([key, value]) => Object.is(this.state[key as keyof CanvasUiSnapshot], value))) return;
    this.state = { ...this.state, ...patch };
    for (const listener of Array.from(this.listeners)) listener();
  }
}

export type CanvasRuns = CanvasBoardData["runs"];
export type TerminalJobStatus = Exclude<JobStatus, "running">;

/** Minimal job-status lookup client used by `CanvasRunTracker.reconcileJob` (kept structural for Node tests). */
export interface JobStatusClient {
  job(id: string, wait?: number): Promise<CallResponse>;
}

export type ReconcileJobOutcome =
  | { kind: "still-running" }
  | { kind: "retry" }
  | { kind: "ignored" }
  | { kind: "settled"; boardId: string; hadNodes: boolean; status: TerminalJobStatus; errorMessage?: string };

interface PendingSubmission {
  boardId: string;
  startedAt: string;
  startedEpoch: number;
  /** Set once the engine acknowledges the job (`undefined` while still submitting). */
  jobId?: string;
  ackLoadSeq: number;
  /** Reserved node IDs mapped to whether this submission's own `jobId` was observed running on the server. */
  nodes: Map<string, boolean>;
}

const MAX_RECENT_FINISHED = 64;

/**
 * Tracks optimistic board-scoped generation submissions separately from `CanvasBoardData.runs` so rapid clicks,
 * queued upstream dependencies, stale board reloads, foreign runs, SSE resyncs, and fast-finishing jobs never
 * double-submit or get stuck.
 */
export class CanvasRunTracker {
  private nextToken = 0;
  private resyncEpoch = 0;
  private resetEpoch = 0;
  private readonly submissions = new Map<number, PendingSubmission>();
  private readonly byJobId = new Map<string, number>();
  private readonly recentFinished = new Map<string, TerminalJobStatus>();
  private readonly probingJobs = new Set<string>();

  /** Synchronously reserves `nodeIds` on `boardId` before awaiting queued edits or submitting `canvas_gen`. */
  begin(boardId: string, nodeIds: readonly string[], startedAt = new Date().toISOString()): number {
    const token = ++this.nextToken;
    const nodes = new Map<string, boolean>();
    for (const nodeId of nodeIds) {
      if (!nodes.has(nodeId)) nodes.set(nodeId, false);
    }
    this.submissions.set(token, {
      boardId,
      startedAt,
      startedEpoch: this.resyncEpoch,
      ackLoadSeq: 0,
      nodes,
    });
    return token;
  }

  /** Whether `token` is still tracked (false after `release`, `finishJob`, or `reset`). */
  has(token: number): boolean {
    return this.submissions.has(token);
  }

  /** Whether an active submission is currently tracked for `jobId`. */
  hasJob(jobId: string): boolean {
    return this.byJobId.has(jobId);
  }

  /**
   * Transitions a submitting reservation to active once the engine accepts the job, or clears it immediately
   * if `job.finished` already arrived before the HTTP 202 acknowledgement. Reports `crossedResync` when an SSE resync
   * happened while the submission was awaiting acknowledgement so the caller can query authoritative job status.
   */
  accept(
    token: number,
    jobId: string,
    ackLoadSeq: number,
    serverRuns?: CanvasRuns,
  ): { boardId: string; alreadyFinished?: TerminalJobStatus; crossedResync: boolean } | undefined {
    const sub = this.submissions.get(token);
    if (!sub || sub.jobId !== undefined) return undefined;
    const crossedResync = sub.startedEpoch !== this.resyncEpoch;
    const alreadyFinished = this.recentFinished.get(jobId);
    if (alreadyFinished !== undefined) {
      this.recentFinished.delete(jobId);
      this.release(token);
      return { boardId: sub.boardId, alreadyFinished, crossedResync };
    }
    sub.jobId = jobId;
    sub.ackLoadSeq = ackLoadSeq;
    if (serverRuns) {
      for (const nodeId of sub.nodes.keys()) {
        if (serverRuns[nodeId]?.status === "running" && serverRuns[nodeId]?.jobId === jobId) {
          sub.nodes.set(nodeId, true);
        }
      }
    }
    this.byJobId.set(jobId, token);
    return { boardId: sub.boardId, crossedResync };
  }

  /** Synchronously removes a submission (e.g. on error, confirm, sync completion, or thrown network failure). */
  release(token: number): boolean {
    const sub = this.submissions.get(token);
    if (!sub) return false;
    this.submissions.delete(token);
    if (sub.jobId && this.byJobId.get(sub.jobId) === token) this.byJobId.delete(sub.jobId);
    return true;
  }

  /** Handles a terminal `job.finished` event, clearing a tracked submission or remembering fast-finishes before ack. */
  finishJob(
    jobId: string,
    status: TerminalJobStatus,
  ): { tracked: true; boardId: string; hadNodes: boolean } | { tracked: false } {
    const token = this.byJobId.get(jobId);
    if (token !== undefined) {
      this.byJobId.delete(jobId);
      const sub = this.submissions.get(token);
      if (sub) {
        this.submissions.delete(token);
        return { tracked: true, boardId: sub.boardId, hadNodes: sub.nodes.size > 0 };
      }
    }
    this.recentFinished.delete(jobId);
    this.recentFinished.set(jobId, status);
    while (this.recentFinished.size > MAX_RECENT_FINISHED) {
      const oldest = this.recentFinished.keys().next().value;
      if (oldest === undefined) break;
      this.recentFinished.delete(oldest);
    }
    return { tracked: false };
  }

  /**
   * Reconciles active submissions for `boardId` against a post-ack board snapshot (`readSeq > ackLoadSeq`),
   * progressively releasing only nodes whose own `jobId` was observed running before transitioning to a terminal state
   * so foreign completions can never unlock queued nodes early, while preserving `byJobId` until `finishJob` arrives.
   */
  reconcileBoard(boardId: string, serverRuns: CanvasRuns, readSeq: number): void {
    for (const sub of this.submissions.values()) {
      if (sub.boardId !== boardId || sub.jobId === undefined || readSeq <= sub.ackLoadSeq) continue;
      for (const [nodeId, observedRunning] of sub.nodes) {
        const serverRun = serverRuns[nodeId];
        if (serverRun?.status === "running") {
          if (serverRun.jobId === sub.jobId) sub.nodes.set(nodeId, true);
          continue;
        }
        if (serverRun && observedRunning) sub.nodes.delete(nodeId);
      }
    }
  }

  /**
   * Queries authoritative status for a tracked `jobId` (after SSE resync or a resync-crossing ack). Deduplicates
   * overlapping probes, re-probes if another resync lands mid-flight, preserves reservations on still-running jobs
   * and inconclusive lookup/transport failures (`kind: "retry"`), and settles confirmed terminal/missing jobs once.
   */
  async reconcileJob(client: JobStatusClient, jobId: string): Promise<ReconcileJobOutcome> {
    if (!this.byJobId.has(jobId) || this.probingJobs.has(jobId)) return { kind: "ignored" };
    const epoch = this.resetEpoch;
    this.probingJobs.add(jobId);
    try {
      for (;;) {
        const probeResync = this.resyncEpoch;
        let status: TerminalJobStatus;
        let errorMessage: string | undefined;
        try {
          const state = await client.job(jobId, 0);
          if (this.resetEpoch !== epoch || !this.byJobId.has(jobId)) return { kind: "ignored" };
          if ("job" in state) {
            if (state.job.status === "running") {
              if (this.resyncEpoch !== probeResync) continue;
              return { kind: "still-running" };
            }
            status = state.job.status;
            if (status === "failed" && state.job.error) errorMessage = state.job.error.message;
          } else if ("result" in state) {
            status = "succeeded";
          } else if ("error" in state) {
            // Auth or availability failures happen before job lookup and cannot prove the job stopped.
            if (state.error.code === "unauthorized" || state.error.code === "unavailable") {
              return { kind: "retry" };
            }
            if (state.error.code === "cancelled" || state.error.code === "not_found") {
              status = "cancelled";
            } else {
              status = "failed";
              errorMessage = state.error.message;
            }
          } else {
            return { kind: "retry" };
          }
        } catch {
          // Transient transport/network failure: keep the reservation intact so a still-running batch isn't discarded.
          return this.resetEpoch === epoch && this.byJobId.has(jobId) ? { kind: "retry" } : { kind: "ignored" };
        }
        const outcome = this.finishJob(jobId, status);
        if (!outcome.tracked) return { kind: "ignored" };
        return {
          kind: "settled",
          boardId: outcome.boardId,
          hadNodes: outcome.hadNodes,
          status,
          ...(errorMessage ? { errorMessage } : {}),
        };
      }
    } finally {
      if (this.resetEpoch === epoch) this.probingJobs.delete(jobId);
    }
  }

  /**
   * Projects pending reservations over authoritative `serverRuns` without mutating `serverRuns`; returns `serverRuns`
   * unchanged (zero allocations) whenever no node on `boardId` needs an optimistic running overlay.
   */
  overlayRuns(boardId: string, serverRuns: CanvasRuns): CanvasRuns {
    let overlaid: CanvasRuns | undefined;
    for (const sub of this.submissions.values()) {
      if (sub.boardId !== boardId || sub.nodes.size === 0) continue;
      for (const nodeId of sub.nodes.keys()) {
        if (serverRuns[nodeId]?.status === "running") continue;
        overlaid ??= { ...serverRuns };
        overlaid[nodeId] = {
          status: "running",
          at: sub.startedAt,
          ...(sub.jobId ? { jobId: sub.jobId } : {}),
        };
      }
    }
    return overlaid ?? serverRuns;
  }

  /** True when `nodeId` on `boardId` is either running on the server or reserved by a local submission. */
  isBusy(boardId: string, nodeId: string, serverRuns?: CanvasRuns): boolean {
    if (serverRuns?.[nodeId]?.status === "running") return true;
    for (const sub of this.submissions.values()) {
      if (sub.boardId === boardId && sub.nodes.has(nodeId)) return true;
    }
    return false;
  }

  /**
   * Advances the resync epoch on SSE reconnect/replay gap and returns all currently active job IDs so the caller can
   * reconcile them against authoritative job status without discarding still-running batches.
   */
  markResync(): string[] {
    this.resyncEpoch += 1;
    return Array.from(this.byJobId.keys());
  }

  /** Clears all tracked state when switching projects (monotonic tokens keep stale responses ignored). */
  reset(): void {
    this.resetEpoch += 1;
    this.submissions.clear();
    this.byJobId.clear();
    this.recentFinished.clear();
    this.probingJobs.clear();
  }
}
