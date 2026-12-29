// Per-Board canvas UI state kept outside React context, so rename, model-catalog, tool,
// main-document and file-list changes notify only the nodes that read them (#2090).
import type { Tool } from "@omg/protocol";
import { mediaModelName } from "../providers/vendor.ts";
import type { Setting } from "./canvas-view.ts";

/** A model as the engine's `models` entry lists it, with how a node names it; the canvas needs its name and sizes. */
export interface MediaModel {
  provider: string;
  id: string;
  /** Canonical catalog name (`<provider>/<id>`), used for presentation and provider marks. */
  catalogName: string;
  name: string;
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

/** Immutable snapshot read by `useSyncExternalStore` selectors; unchanged fields keep their references. */
export interface CanvasUiSnapshot {
  renamingId: string | undefined;
  mediaModels: Readonly<Record<string, MediaModelList>>;
  knownFiles: ReadonlySet<string> | undefined;
  tools: readonly CanvasTool[];
  mainDocument: string | undefined;
}

const INITIAL_STATE: CanvasUiSnapshot = {
  renamingId: undefined,
  mediaModels: {},
  knownFiles: undefined,
  tools: NO_TOOLS,
  mainDocument: undefined,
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
