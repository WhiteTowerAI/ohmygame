import { useContext, useMemo } from "react";
import type { AssetCanvasNode, AssetCanvasTextReference } from "../shared/contracts.js";
import { canvasNodeSourceIds } from "../shared/canvas-chains.js";
import { canvasNodeTitle } from "../shared/canvas-assets.js";
import { MODEL_3D_MAX_REFERENCE_IMAGES } from "../shared/generation-config.js";
import { videoReferenceLimit } from "../shared/video-references.js";
import { errorMessage, nodeModel3D, type AssetCanvasFlowData, type AssetCanvasFlowNode, type MediaNodeRuntime, type PluginNodeRuntime, type ReferenceMediaNodeRuntime, type TextNodeRuntime } from "./asset-canvas-flow.js";
import { Animate3DNode, AudioNode, ImageNode, Model3DNode, TextNode, VideoNode, mediaAspectRatio } from "./asset-canvas-nodes.js";
import { imageReferenceLimit, imageReferenceViews, model3DViewLabels, modelReferenceViews, resolveLinkedPrompt, selectedVideoModel, toFlowNode, videoReferenceViews } from "./canvas-node-flow.js";
import { CanvasGenerationContext, canvasFormPatch, useCanvasNodeRun, type CanvasGeneration, type CanvasNodeRun } from "./canvas-generation.js";
import type { CanvasBoardStore } from "./canvas-board-store.js";
import type { BodyProps, CanvasNodeActions } from "./canvas-node-registry.js";
import type { CanvasNodeDetails } from "./canvas-node-label.js";
import type { CanvasNodeReferencesRuntime } from "./canvas-node-references.js";
import type { CanvasTextModels } from "./canvas-text-composer.js";
import { PluginNode } from "./canvas-plugin-node.js";
import { CanvasInteractions } from "./canvas-node-interactions.js";
import { useItems, useSourceDocuments, type CanvasDocument } from "./canvas-content.js";
import { t } from "./i18n.js";

export function useGeneration(): CanvasGeneration {
  const generation = useContext(CanvasGenerationContext);
  if (!generation) throw new Error("Generation nodes need CanvasGenerationContext");
  return generation;
}

/** The board nodes `node` reads. */
function useSourceNodes(store: CanvasBoardStore, node: AssetCanvasNode): readonly AssetCanvasNode[] {
  const ids = canvasNodeSourceIds(node);
  return useItems(store.subscribe, () => {
    const nodes = store.state().board.nodes;
    return ids.flatMap((id) => { const source = nodes.find((candidate) => candidate.id === id); return source ? [source] : []; });
  });
}

/** The node as the forms take it, with what it reads beside it and the documents among those. */
export function useFormNodes(generation: CanvasGeneration, node: AssetCanvasNode): { flow: AssetCanvasFlowNode; nodes: AssetCanvasFlowNode[]; sources: readonly AssetCanvasNode[]; documents: readonly CanvasDocument[] } {
  const sources = useSourceNodes(generation.store, node), documents = useSourceDocuments(generation.content, sources), { catalogs } = generation;
  return useMemo(() => {
    const convert = (source: AssetCanvasNode) => toFlowNode(source, catalogs.image.models, catalogs.video.models);
    const flow = convert(node);
    return { flow, nodes: [flow, ...sources.map(convert)], sources, documents };
  }, [node, sources, documents, catalogs]);
}

/** The text models a node writes with, and the defaults it starts from. */
export function textModels({ text }: CanvasGeneration): CanvasTextModels {
  return {
    models: text.models, modelStatus: text.status, defaultReasoningLevel: text.defaultReasoningLevel,
    ...(text.defaultModel ? { defaultModel: text.defaultModel } : {}),
    ...(text.defaultNativeReasoningLevel ? { defaultNativeReasoningLevel: text.defaultNativeReasoningLevel } : {}),
  };
}

/** What a text or document node reads, shown above its form. */
export function nodeReferences(node: AssetCanvasNode, { sources, documents }: { sources: readonly AssetCanvasNode[]; documents: readonly CanvasDocument[] }, actions: CanvasNodeActions): CanvasNodeReferencesRuntime {
  const references: AssetCanvasTextReference[] = node.type === "text" || node.type === "document" ? node.data.references ?? [] : [];
  return {
    references: references.flatMap((reference) => {
      if (reference.type !== "node") return [];
      const source = sources.find((candidate) => candidate.id === reference.nodeId);
      const doc = source?.type === "document" ? documents.find((candidate) => candidate.id === source.data.documentId) : undefined;
      const text = source?.type === "text" ? source.data.text : doc?.markdown;
      return [{
        nodeId: reference.nodeId,
        name: source ? canvasNodeTitle(source, documents, actions.assets) : t("assetCanvas.missingNode"),
        type: source?.type === "text" ? "text" as const : source?.type === "document" ? "document" as const : "image" as const,
        ...(text !== undefined ? { text } : {}),
        ...(source && "assetId" in source.data && source.data.assetId ? { assetId: source.data.assetId } : {}),
      }];
    }),
    onRemoveReference: (index) => actions.change(node.id, { data: { references: references.filter((_, position) => position !== index) } }),
  };
}

/** Sends what a form changed; typing in a row undoes as one change. */
function useFormChange(generation: CanvasGeneration, node: AssetCanvasNode, actions: CanvasNodeActions, run: CanvasNodeRun): (data: AssetCanvasFlowData) => void {
  return (data) => {
    if (run.error) generation.jobs.update(node.id, { error: undefined });
    generation.remember(node.type, data);
    const change = canvasFormPatch(node, data, generation.catalogs);
    if (change) actions.change(node.id, change.patch, change.typed ? `type:${node.id}` : undefined);
  };
}

/** The label row's note on a run: waiting to start, or failed. Running shows on the node itself. */
function runDetails(details: CanvasNodeDetails, run: CanvasNodeRun): CanvasNodeDetails {
  if (run.starting) return { ...details, status: { label: t("assetCanvas.queued") } };
  if (run.job?.status === "failed") return { ...details, status: { label: t("assetCanvas.failed"), tone: "danger", ...(run.job.error ? { detail: errorMessage(run.job.error) } : {}) } };
  return details;
}

/** Which of its versions still in the project the node shows, when it has more than one, and whether the agent made it. */
function versionDetails(details: CanvasNodeDetails, run: CanvasNodeRun, assetId: string | undefined, actions: CanvasNodeActions, nodeId: string): CanvasNodeDetails {
  const versions = (run.versions ?? []).filter((version) => actions.assets.get(version.assetId)), index = versions.findIndex((version) => version.assetId === assetId);
  if (index < 0) return details;
  return {
    ...details,
    ...(versions[index]!.by === "agent" ? { byAgent: true } : {}),
    ...(versions.length > 1 ? { versions: { index, count: versions.length, show: (position: number) => actions.change(nodeId, { data: { assetId: versions[position]!.assetId } }) } } : {}),
  };
}

function runError(run: CanvasNodeRun): string | undefined {
  if (run.error) return run.error;
  return (run.job?.status === "failed" || run.job?.status === "cancelled") && run.job.error ? errorMessage(run.job.error) : undefined;
}

/** Image, video, audio, 3D and animation nodes: the node and its form, run through the daemon. */
export function MediaBody({ node, selected, formOpen, actions }: BodyProps) {
  const generation = useGeneration(), run = useCanvasNodeRun(generation.jobs, node.id);
  const { flow, nodes, documents } = useFormNodes(generation, node), change = useFormChange(generation, node, actions, run);
  const { catalogs, media } = generation;
  const generating = run.job?.status === "running", error = runError(run);
  const linkedPrompt = resolveLinkedPrompt(flow, nodes, (id) => documents.find((doc) => doc.id === id)?.markdown);
  const base: MediaNodeRuntime = {
    generating,
    busy: generating || Boolean(run.starting || run.uploading),
    ...(error ? { error } : {}),
    onCancel: generating ? () => generation.cancel(node.id) : undefined,
    onChange: change,
    onGenerate: () => generation.generate(node.id),
    ...(linkedPrompt !== undefined ? { linkedPrompt } : {}),
    onDisconnectPrompt: () => change({ ...flow.data, promptSource: undefined }),
  };
  const references = (views: ReferenceMediaNodeRuntime["references"], maxReferences: number, field: "images" | "references"): ReferenceMediaNodeRuntime => ({
    ...base, references: views, maxReferences,
    uploading: Boolean(run.uploading), accept: "image/png,image/jpeg,image/webp", addLabel: t("assetCanvas.addReferences"),
    onRemoveReference: (index) => change({ ...flow.data, [field]: (flow.data[field] ?? []).filter((_, position) => position !== index) }),
    onUploadReferences: (files) => generation.upload(node.id, files),
    pickImagesFrom: generation.projectId,
    onAddPickedReference: (file) => generation.pick(node.id, file),
  });
  const asset = flow.data.assetId ? actions.assets.get(flow.data.assetId) : undefined;
  const data: AssetCanvasFlowData = { ...flow.data, panelOpen: formOpen, nodeDetails: runDetails(versionDetails(actions.details(node), run, flow.data.assetId, actions, node.id), run), assetAspectRatio: mediaAspectRatio(asset), audioAsset: asset?.audio };
  if (node.type === "image") return <ImageNode selected={selected} data={{ ...data, imageRuntime: { ...references(imageReferenceViews(flow, nodes, media), imageReferenceLimit(flow, catalogs.image.models), "images"), models: catalogs.image.models, backgroundRemovalModels: catalogs.image.backgroundRemovalModels, providers: catalogs.image.providers } }} />;
  if (node.type === "video") return <VideoNode selected={selected} data={{ ...data, videoRuntime: { ...references(videoReferenceViews(flow, nodes, media), videoReferenceLimit(selectedVideoModel(flow, catalogs.video.models), flow.data.referenceMode), "references"), models: catalogs.video.models, providers: catalogs.video.providers } }} />;
  if (node.type === "audio") return <AudioNode selected={selected} data={{ ...data, audioRuntime: { ...base, models: catalogs.audio.models.filter((model) => model.capabilities.produces.length), defaultModels: catalogs.audio.defaultModels, providers: catalogs.audio.providers } }} />;
  if (node.type === "animate-3d") return <Animate3DNode selected={selected} data={{ ...data, animateRuntime: {
    ...references(modelReferenceViews(flow, nodes, media), 1, "images"), slotLabels: [t("assetCanvas.model")], accept: "", addLabel: t("assetCanvas.connect3d"),
    onUploadReferences: undefined, pickImagesFrom: undefined, onAddPickedReference: undefined,
    models: catalogs.model3D.operationModels.filter((model) => model.operations?.includes("animate")),
  } }} />;
  if (node.type !== "model-3d") return null;
  const operation = flow.data.model3DOperation ?? "image";
  const available = (operation === "image" || operation === "text" ? catalogs.model3D.models : catalogs.model3D.operationModels).filter((model) => (model.operations ?? ["image"]).includes(operation));
  const model = nodeModel3D(flow, available);
  return <Model3DNode selected={selected} data={{ ...data, model3DRuntime: {
    ...references(imageReferenceViews(flow, nodes, media, catalogs.model3D.models), operation === "text" || operation === "remesh" ? 0 : operation === "retexture" ? 1 : model?.maxReferenceImages ?? MODEL_3D_MAX_REFERENCE_IMAGES, "images"),
    slotLabels: operation === "image" ? model3DViewLabels(model) : undefined,
    showEmptySlots: operation === "image" && Boolean(model?.referenceImageLabels),
    models: available, providers: catalogs.model3D.providers,
    sourceRuntime: {
      busy: generating, references: modelReferenceViews(flow, nodes, media), maxReferences: 1, slotLabels: [t("assetCanvas.sourceModel")], uploading: false, accept: "", addLabel: t("assetCanvas.connectGlb"),
      onRemoveReference: () => change({ ...flow.data, model3DSource: undefined }),
    },
  } }} />;
}

/** A text node: its text, and the form below it that writes it with a model from what it reads. */
export function TextBody({ node, selected, formOpen, actions }: BodyProps) {
  const generation = useGeneration(), run = useCanvasNodeRun(generation.jobs, node.id);
  const read = useFormNodes(generation, node), change = useFormChange(generation, node, actions, run);
  if (node.type !== "text") return null;
  const writing = Boolean(run.starting);
  const runtime: TextNodeRuntime = {
    ...nodeReferences(node, read, actions),
    ...textModels(generation),
    generating: writing, busy: writing,
    ...(run.error ? { error: run.error } : {}),
    onChange: change,
    onGenerate: (model, effort) => generation.write(node.id, model, effort),
  };
  return <div onBlur={actions.settle}>
    <TextNode selected={selected} data={{ ...read.flow.data, panelOpen: formOpen, textRuntime: runtime, resizeRuntime: actions.resize(node), nodeDetails: actions.details(node) }} />
  </div>;
}

/** A plugin's node: its settings form, run through the daemon like the others. */
export function PluginBody({ node, selected, formOpen, actions }: BodyProps) {
  const generation = useGeneration(), run = useCanvasNodeRun(generation.jobs, node.id), interactions = useContext(CanvasInteractions);
  const read = useFormNodes(generation, node), change = useFormChange(generation, node, actions, run);
  if (node.type !== "plugin") return null;
  const definitions = generation.plugins, generating = run.job?.status === "running", error = runError(run);
  const asset = node.data.assetId ? actions.assets.get(node.data.assetId) : undefined;
  const runtime: PluginNodeRuntime = {
    definition: definitions.find((candidate) => candidate.id === node.data.node),
    output: asset?.mediaType,
    sources: Object.fromEntries(Object.entries(node.data.inputs ?? {}).map(([input, references]) => [input, references.map((reference) => {
      if (reference.type === "library") return { name: actions.assets.get(reference.assetId)?.name ?? t("assetCanvas.missingAsset") };
      const source = read.sources.find((candidate) => candidate.id === reference.nodeId);
      const name = source?.type === "plugin" ? source.title?.trim() || definitions.find((candidate) => candidate.id === source.data.node)?.title : undefined;
      return { nodeId: reference.nodeId, name: name ?? (source ? canvasNodeTitle(source, read.documents, actions.assets) : t("assetCanvas.missingNode")) };
    })])),
    generating, busy: generating || Boolean(run.starting),
    ...(error ? { error } : {}),
    onCancel: generating ? () => generation.cancel(node.id) : undefined,
    onChange: (params) => change({ ...read.flow.data, params }),
    onRemoveInput: (input, index) => change({ ...read.flow.data, inputs: { ...node.data.inputs, [input]: (node.data.inputs?.[input] ?? []).filter((_, position) => position !== index) } }),
    ...(interactions?.canPickReferences(node.id) ? { onPickInput: (input: string) => interactions.pickReferences(node.id, input) } : {}),
    onGenerate: () => generation.generate(node.id),
  };
  return <PluginNode selected={selected} data={{ ...read.flow.data, panelOpen: formOpen, pluginRuntime: runtime, nodeDetails: runDetails(versionDetails(actions.details(node), run, node.data.assetId, actions, node.id), run), assetAspectRatio: mediaAspectRatio(asset) }} />;
}
