import { createContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentModelRef, AssetCanvasNode, AssetCanvasNodeType, AssetCanvasReference, BackgroundRemovalModel, ImageModel, ImageModelRef, LibraryUploadMediaType, MediaProviderStatus, Model3DModel, ModelRef, ProjectState, TextEffort, ToolJob, VideoModel } from "../shared/contracts.js";
import type { CanvasAssetCatalogEntry } from "../shared/canvas-assets.js";
import type { CanvasNodeVersion } from "../shared/canvas-workspace.js";
import type { ProjectCanvasNode } from "../shared/plugins.js";
import { canvasDiffOps, type CanvasOp } from "../shared/canvas-core/ops.js";
import { MODEL_3D_MAX_REFERENCE_IMAGES } from "../shared/generation-config.js";
import { videoReferenceLimit } from "../shared/video-references.js";
import { AUDIO_KINDS, type AudioKind, type AudioModel, type AudioProviderCatalogStatus } from "../shared/audio.js";
import { sameJson } from "../shared/same-json.js";
import { addCanvasMedia, addCanvasMediaFromProject, getProjectPluginCanvas, listAudioModelCatalog, listImageModelCatalog, listModel3DCatalog, listModel3DOperations, listVideoModelCatalog, MODELS_CHANGED_EVENT } from "./api.js";
import { useTextModels, type AgentModelCatalogState } from "./agent-model-catalog.js";
import { errorMessage, nodeModel3D, type AssetCanvasFlowData } from "./asset-canvas-flow.js";
import type { CanvasBoardStore } from "./canvas-board-store.js";
import type { CanvasContent } from "./canvas-content.js";
import { cancelCanvasJob, generateCanvasMedia, generateCanvasText, getCanvasBoardVersions, listCanvasJobs, regenerateCanvasFrom } from "./canvas-api.js";
import { checkReferenceImage, imageReferenceLimit, nodeGenerationSettings, selectedVideoModel, toAssetCanvasNode, toFlowNode, type RememberedSettings } from "./canvas-node-flow.js";
import { followCanvasChanges } from "./canvas-sync.js";
import { textEffortData } from "./canvas-text-composer.js";
import { canvasMedia, type CanvasMedia } from "./media-assets.js";
import type { ProjectMedia } from "./media-picker.js";
import { prepareVideoReferenceFile } from "./video-reference-files.js";
import { workspaceVersion } from "./workspace-version.js";
import { useProjectPluginsRevision } from "./project-plugin-contributions.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { t } from "./i18n.js";

/** The models each kind of generation node offers, with the project's defaults for new nodes. */
export interface CanvasModelCatalogs {
  image: { models: ImageModel[]; backgroundRemovalModels: BackgroundRemovalModel[]; providers: MediaProviderStatus[]; defaultModel?: ImageModelRef };
  video: { models: VideoModel[]; providers: MediaProviderStatus[]; defaultModel?: ModelRef };
  audio: { models: AudioModel[]; providers: AudioProviderCatalogStatus[]; defaultModels: Partial<Record<AudioKind, ModelRef>> };
  model3D: { models: Model3DModel[]; operationModels: Model3DModel[]; providers: MediaProviderStatus[]; defaultModel?: ModelRef };
}

type Loaded = {
  image: CanvasModelCatalogs["image"];
  video: CanvasModelCatalogs["video"];
  audio: CanvasModelCatalogs["audio"];
  model3D: Omit<CanvasModelCatalogs["model3D"], "operationModels">;
  operationModels: Model3DModel[];
};
const EMPTY: Loaded = {
  image: { models: [], backgroundRemovalModels: [], providers: [] },
  video: { models: [], providers: [] },
  audio: { models: [], providers: [], defaultModels: {} },
  model3D: { models: [], providers: [] },
  operationModels: [],
};

/**
 * The model catalogs, read again when settings change models, and every 30 seconds and when the window returns
 * while a cloud 3D provider's availability can change.
 */
export function useCanvasModelCatalogs(project: Pick<ProjectState, "mediaModelDefaults">): CanvasModelCatalogs {
  const [loaded, setLoaded] = useState(EMPTY);
  const cloud = useRef(false);
  cloud.current = loaded.model3D.providers.some((provider) => provider.cloud && provider.cloud.availability !== "sign_in_required");
  useEffect(() => {
    let active = true;
    const set = <K extends keyof Loaded>(key: K, value: Loaded[K]) => { if (active) setLoaded((current) => sameJson(current[key], value) ? current : { ...current, [key]: value }); };
    const model3D = () => listModel3DCatalog().then((catalog) => set("model3D", { models: catalog.models, providers: catalog.providers, ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}) }), () => undefined);
    const refresh = () => {
      void listImageModelCatalog().then((catalog) => set("image", { models: catalog.models, backgroundRemovalModels: catalog.backgroundRemovalModels ?? [], providers: catalog.providers, ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}) }), () => undefined);
      void listVideoModelCatalog().then((catalog) => set("video", { models: catalog.models, providers: catalog.providers, ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}) }), () => undefined);
      void listAudioModelCatalog().then((catalog) => set("audio", { models: catalog.models, providers: catalog.providers, defaultModels: catalog.defaultModels ?? {} }), () => undefined);
      void listModel3DOperations().then((models) => set("operationModels", models), () => undefined);
      void model3D();
    };
    refresh();
    // A cloud provider's availability is read again while the window shows, one read at a time.
    let polling = false;
    const poll = () => {
      if (polling || !cloud.current || document.visibilityState === "hidden") return;
      polling = true;
      void model3D().finally(() => { polling = false; });
    };
    const timer = setInterval(poll, 30_000);
    window.addEventListener(MODELS_CHANGED_EVENT, refresh);
    document.addEventListener("visibilitychange", poll);
    return () => { active = false; clearInterval(timer); window.removeEventListener(MODELS_CHANGED_EVENT, refresh); document.removeEventListener("visibilitychange", poll); };
  }, []);
  // The project object changes with any of its fields; its defaults rarely do.
  const defaultsKey = JSON.stringify(project.mediaModelDefaults ?? {});
  return useMemo(() => withDefaults(loaded, JSON.parse(defaultsKey) as NonNullable<ProjectState["mediaModelDefaults"]>), [loaded, defaultsKey]);
}

function withDefaults(loaded: Loaded, defaults: NonNullable<ProjectState["mediaModelDefaults"]>): CanvasModelCatalogs {
  const audioDefaults = Object.fromEntries(AUDIO_KINDS.flatMap((kind) => {
    const model = defaults[kind] ?? loaded.audio.defaultModels[kind];
    return model ? [[kind, model]] : [];
  }));
  const image = defaults.image ?? loaded.image.defaultModel, video = defaults.video ?? loaded.video.defaultModel, model3D = defaults["3d"] ?? loaded.model3D.defaultModel;
  return {
    image: { ...loaded.image, ...(image ? { defaultModel: image } : {}) },
    video: { ...loaded.video, ...(video ? { defaultModel: video } : {}) },
    audio: { ...loaded.audio, defaultModels: audioDefaults },
    model3D: { ...loaded.model3D, operationModels: loaded.operationModels, ...(model3D ? { defaultModel: model3D } : {}) },
  };
}

/** What a node is doing: its latest job, and what this window is doing for it before the daemon has a job. */
export interface CanvasNodeRun {
  job?: ToolJob;
  /** What its successful runs made, oldest first. */
  versions?: readonly CanvasNodeVersion[];
  /** The request to run it is on its way, or a text node is writing. */
  starting?: boolean;
  uploading?: boolean;
  /** Why the last thing this window tried for it failed. */
  error?: string;
}
const IDLE: CanvasNodeRun = {};

/**
 * The board's jobs, newest first as the daemon lists them, kept by node so a node's body draws again only
 * when its own run changes. `upstream` is what each node's last finished run read, to tell what is out of date.
 */
export class CanvasJobs {
  readonly #listeners = new Set<() => void>();
  #runs = new Map<string, CanvasNodeRun>();
  #upstream: Record<string, Record<string, string> | undefined> = {};

  readonly subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  readonly run = (nodeId: string): CanvasNodeRun => this.#runs.get(nodeId) ?? IDLE;
  readonly upstream = (): Record<string, Record<string, string> | undefined> => this.#upstream;
  /** Every node's run, a new map whenever one changes. */
  readonly runs = (): ReadonlyMap<string, CanvasNodeRun> => this.#runs;

  /** The daemon's list of this board's jobs, and its nodes' versions. */
  set(jobs: readonly ToolJob[], versions: Readonly<Record<string, readonly CanvasNodeVersion[]>>): void {
    const latest = new Map<string, ToolJob>(), upstream: Record<string, Record<string, string> | undefined> = {};
    for (const job of jobs) {
      const nodeId = job.context?.nodeId;
      if (!nodeId) continue;
      if (!latest.has(nodeId)) latest.set(nodeId, job);
      if (job.status === "succeeded" && !Object.hasOwn(upstream, nodeId)) upstream[nodeId] = job.upstream;
    }
    let changed = !sameJson(upstream, this.#upstream);
    if (changed) this.#upstream = upstream;
    const runs = new Map(this.#runs);
    for (const nodeId of new Set([...runs.keys(), ...latest.keys(), ...Object.keys(versions)])) {
      const run = runs.get(nodeId) ?? IDLE, job = latest.get(nodeId), made = versions[nodeId];
      if (sameJson(run.job, job) && sameJson(run.versions, made)) continue;
      const { job: _job, versions: _versions, ...rest } = run;
      runs.set(nodeId, { ...rest, ...(job ? { job } : {}), ...(made?.length ? { versions: made } : {}) });
      changed = true;
    }
    if (changed) { this.#runs = runs; this.#emit(); }
  }

  /** The node's job once it no longer runs; undefined when it has none. Rejects once `signal` aborts. */
  finished(nodeId: string, signal: AbortSignal): Promise<ToolJob | undefined> {
    return new Promise((resolve, reject) => {
      const done = () => { stop(); signal.removeEventListener("abort", abort); };
      const abort = () => { done(); reject(signal.reason); };
      const check = () => { const job = this.run(nodeId).job; if (job?.status !== "running") { done(); resolve(job); } };
      const stop = this.subscribe(check);
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      check();
    });
  }

  /** A job the daemon just answered with, before its list has it; the list may already say how it ended. */
  put(job: ToolJob): void {
    const nodeId = job.context?.nodeId, known = nodeId ? this.run(nodeId).job : undefined;
    if (nodeId && !(known?.id === job.id && known.status !== "running")) this.update(nodeId, { job });
  }

  /** Changes what this window knows of one node's run. */
  update(nodeId: string, change: Partial<CanvasNodeRun>): void {
    const next: CanvasNodeRun = { ...this.run(nodeId) };
    for (const [key, value] of Object.entries(change) as Array<[keyof CanvasNodeRun, unknown]>) {
      if (value === undefined || value === false) delete next[key];
      else (next as Record<string, unknown>)[key] = value;
    }
    if (sameJson(next, this.run(nodeId))) return;
    this.#runs = new Map(this.#runs).set(nodeId, next);
    this.#emit();
  }

  #emit(): void { for (const listener of [...this.#listeners]) listener(); }
}

export function useCanvasNodeRun(jobs: CanvasJobs, nodeId: string): CanvasNodeRun {
  return useSyncExternalStore(jobs.subscribe, () => jobs.run(nodeId));
}

/** What generation nodes need from the editor: models, runs, and the actions that start or feed them. */
export interface CanvasGeneration {
  projectId: string;
  store: CanvasBoardStore;
  catalogs: CanvasModelCatalogs;
  text: AgentModelCatalogState;
  jobs: CanvasJobs;
  media: CanvasMedia[];
  content: CanvasContent;
  /** The canvas nodes of the project's active plugins. */
  plugins: readonly ProjectCanvasNode[];
  /** Starts a node's job; once it settles, the node's run has the job or the error. */
  generate(nodeId: string): Promise<void>;
  /** Runs a node and the nodes after it in the daemon; their jobs show the progress. */
  regenerate(nodeId: string): void;
  cancel(nodeId: string): void;
  /** Writes a text node; once it settles, the node has the text or its run the error. */
  write(nodeId: string, model: AgentModelRef, effort: TextEffort): Promise<void>;
  upload(nodeId: string, files: File[]): void;
  pick(nodeId: string, file: ProjectMedia): void;
  /** Keeps what a form chose, for the next new node of its type. */
  remember(type: AssetCanvasNodeType, data: AssetCanvasFlowData): void;
  /** What a new node of this type starts with. */
  remembered(): RememberedSettings;
}
export const CanvasGenerationContext = createContext<CanvasGeneration | undefined>(undefined);

/** Fields typed a character at a time, whose changes in a row undo as one. */
const TYPED = new Set(["prompt", "instruction", "text", "lyrics", "negativePrompt", "style"]);

/**
 * The merge patch that makes `node` what the form's `data` describes, and whether it only changes
 * typed text. The forms keep some settings apart from `params`; `toAssetCanvasNode` puts them back.
 */
export function canvasFormPatch(node: AssetCanvasNode, data: AssetCanvasFlowData, catalogs: CanvasModelCatalogs): { patch: Record<string, unknown>; typed: boolean } | undefined {
  const flow = toFlowNode(node, catalogs.image.models, catalogs.video.models);
  const [op] = canvasDiffOps({ nodes: [node], edges: [] }, { nodes: [toAssetCanvasNode({ ...flow, data }, catalogs.model3D.models)], edges: [] });
  if (op?.op !== "update-node") return undefined;
  const keys = Object.keys(op.patch), changed = Object.keys((op.patch.data ?? {}) as object);
  return { patch: op.patch, typed: keys.length === 1 && keys[0] === "data" && changed.length > 0 && changed.every((key) => TYPED.has(key)) };
}

/** The largest file a node takes as a reference. */
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

/**
 * Runs the board's generation nodes through the daemon: starts and cancels their jobs, writes text nodes, and
 * adds reference files. What it changes on the board goes through `apply`, so it shows at once and undoes.
 */
export function useCanvasGeneration({ project, store, content, assets, apply, onAssetsAdded }: {
  project: Pick<ProjectState, "id" | "mediaModelDefaults">;
  store: CanvasBoardStore;
  content: CanvasContent;
  assets: readonly CanvasAssetCatalogEntry[];
  apply: (ops: CanvasOp[]) => void;
  onAssetsAdded?: (entries: CanvasAssetCatalogEntry[]) => void;
}): CanvasGeneration {
  const catalogs = useCanvasModelCatalogs(project), text = useTextModels(), plugins = useCanvasPluginNodes(project.id);
  const [jobs] = useState(() => new CanvasJobs());
  const remembered = useRef<RememberedSettings>({});
  const projectId = project.id, boardId = store.boardId;
  useEffect(() => {
    let active = true;
    const refresh = () => Promise.all([listCanvasJobs(projectId), getCanvasBoardVersions(projectId, boardId)]).then(([list, versions]) => {
      if (active) jobs.set(list.filter((job) => job.context?.boardId === boardId), versions);
    }, () => { /* A node keeps its last run. */ });
    void refresh();
    const stop = followCanvasChanges(projectId, "jobs", refresh);
    return () => { active = false; stop(); };
  }, [projectId, boardId, jobs]);
  const media = useMemo(() => assets.map(canvasMedia), [assets]);
  const added = useRef(onAssetsAdded); added.current = onAssetsAdded;
  return useMemo(() => {
    const version = workspaceVersion(projectId);
    const find = (id: string) => store.state().board.nodes.find((node) => node.id === id);
    const flowOf = (node: AssetCanvasNode) => toFlowNode(node, catalogs.image.models, catalogs.video.models);
    /** Changes a node as its form would, from the board as it is now. */
    const edit = (id: string, update: (data: AssetCanvasFlowData) => AssetCanvasFlowData) => {
      const node = find(id), change = node && canvasFormPatch(node, update(flowOf(node).data), catalogs);
      if (change) apply([{ op: "update-node", id, patch: change.patch }]);
    };
    const fail = (id: string, cause: unknown) => jobs.update(id, { error: errorMessage(cause) });
    const addReferences = (id: string, entries: CanvasAssetCatalogEntry[]) => {
      added.current?.(entries);
      const field = find(id)?.type === "video" ? "references" : "images";
      edit(id, (data) => ({ ...data, [field]: [...(data[field] ?? []), ...entries.map((entry): AssetCanvasReference => ({ type: "library", assetId: entry.id }))] }));
    };
    // What a run reads is on disk before it starts: this board's changes, and the documents and tables it links.
    const saved = () => Promise.all([store.flush(), content.documents.flush()]);
    return {
      projectId, store, catalogs, text, jobs, media, content, plugins,
      generate: async (id) => {
        const run = jobs.run(id);
        if (run.starting || run.job?.status === "running") return;
        jobs.update(id, { starting: true, error: undefined });
        try {
          await saved();
          jobs.put(await generateCanvasMedia(projectId, boardId, id, version));
        } catch (cause) { fail(id, cause); } finally { jobs.update(id, { starting: false }); }
      },
      regenerate: async (id) => {
        const run = jobs.run(id);
        if (run.starting || run.job?.status === "running") return;
        jobs.update(id, { starting: true, error: undefined });
        try {
          await saved();
          jobs.put((await regenerateCanvasFrom(projectId, boardId, id, version)).job);
        } catch (cause) { fail(id, cause); } finally { jobs.update(id, { starting: false }); }
      },
      cancel: async (id) => {
        const job = jobs.run(id).job;
        if (job?.status !== "running") return;
        try { jobs.put(await cancelCanvasJob(projectId, job.id)); } catch (cause) { fail(id, cause); }
      },
      write: async (id, model, effort) => {
        const node = find(id);
        if (node?.type !== "text" || jobs.run(id).starting) return;
        const instruction = node.data.instruction.trim();
        if (!instruction) { jobs.update(id, { error: t("assetCanvas.instructionRequired") }); return; }
        jobs.update(id, { starting: true, error: undefined });
        try {
          await saved();
          const result = await generateCanvasText(projectId, instruction, model, effort, { boardId, nodeId: id }, version);
          edit(id, (data) => ({ ...data, text: result.text, textModel: result.model, ...textEffortData(effort) }));
        } catch (cause) { fail(id, cause); } finally { jobs.update(id, { starting: false }); }
      },
      upload: async (id, files) => {
        const node = find(id);
        if (!node || !files.length || jobs.run(id).uploading) return;
        const flow = flowOf(node), video = node.type === "video";
        const limit = node.type === "image" ? imageReferenceLimit(flow, catalogs.image.models)
          : node.type === "model-3d" ? nodeModel3D(flow, catalogs.model3D.models)?.maxReferenceImages ?? MODEL_3D_MAX_REFERENCE_IMAGES
            : video ? videoReferenceLimit(selectedVideoModel(flow, catalogs.video.models), flow.data.referenceMode) : 0;
        const room = limit - ((video ? flow.data.references : flow.data.images)?.length ?? 0);
        if (files.length > room) {
          jobs.update(id, { error: video ? t("assetCanvas.modeAccepts", { count: Math.max(0, room) }) : room <= 0 ? t("assetCanvas.noMoreReferences") : t("assetCanvas.addUpTo", { count: room }) });
          return;
        }
        jobs.update(id, { uploading: true, error: undefined });
        try {
          const entries: CanvasAssetCatalogEntry[] = [];
          for (const file of files) {
            const upload = video ? prepareVideoReferenceFile(file) : { file: checkReferenceImage(file), mediaType: file.type as LibraryUploadMediaType };
            if (upload.file.size > MAX_UPLOAD_BYTES) throw new Error(t("assetCanvas.uploadSize"));
            entries.push(await addCanvasMedia(projectId, upload.file, upload.mediaType));
          }
          addReferences(id, entries);
        } catch (cause) { fail(id, cause); } finally { jobs.update(id, { uploading: false }); }
      },
      pick: async (id, file) => {
        try { addReferences(id, [await addCanvasMediaFromProject(projectId, { projectId: file.projectId, path: file.path })]); }
        catch (cause) { fail(id, cause); }
      },
      remember: (type, data) => {
        const settings = nodeGenerationSettings({ type, data });
        if (settings) remembered.current = { ...remembered.current, [type]: settings };
      },
      remembered: () => remembered.current,
    } satisfies CanvasGeneration;
  }, [projectId, boardId, store, catalogs, text, jobs, media, content, plugins, apply]);
}

/** The canvas nodes of the project's active plugins, read again when its plugins or the runtime change. A failed read offers none. */
function useCanvasPluginNodes(projectId: string): readonly ProjectCanvasNode[] {
  const [nodes, setNodes] = useState<readonly ProjectCanvasNode[]>([]);
  const runtime = useReadyRuntimeGeneration(), revision = useProjectPluginsRevision();
  useEffect(() => {
    let active = true;
    void getProjectPluginCanvas(projectId).then((canvas) => canvas.nodes, () => []).then((loaded) => { if (active) setNodes(loaded); });
    return () => { active = false; };
  }, [projectId, runtime, revision]);
  return nodes;
}
