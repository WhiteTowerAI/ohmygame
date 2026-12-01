import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { CanvasPort } from "./canvas-node-interactions.js";
import type { CanvasWorkspaceDetail } from "../shared/canvas-workspace.js";
import type { AgentModelRef, AssetCanvasTextGenerationSource, TextEffort } from "../shared/contracts.js";
import type { CanvasMarkdownDocument } from "../shared/canvas-document.js";
import { Check, Columns2, Copy, Download, Eye, FileText, Image as ImageIcon, Maximize, MoreHorizontal, Pencil, X } from "./icons.js";
import { CanvasTextarea, CanvasTextInput, CanvasTextComposer, textEffortData, type CanvasTextModels } from "./canvas-text-composer.js";
import { CanvasContextMenu } from "./editor-canvas.js";
import { CanvasNodeLabel, type CanvasNodeDetails } from "./canvas-node-label.js";
import { useTextModels } from "./model-selector.js";
import type { DocumentGenerationState } from "./use-canvas-documents.js";
import { MarkdownContent } from "./markdown-content.js";
import { useWorkspaceImagePreview } from "./use-workspace-asset-url.js";
import { CanvasNodeResizer, CanvasNodeSizeActions, type CanvasNodeResizeRuntime } from "./canvas-node-resizer.js";
import { CanvasNodeReferenceStrip, type CanvasNodeReferencesRuntime } from "./canvas-node-references.js";
import { t } from "./i18n.js";

export interface CanvasDocuments {
  projectId: string;
  documents: CanvasWorkspaceDetail["documents"];
  documentIssues?: CanvasWorkspaceDetail["documentIssues"];
  add(): Promise<string | undefined>;
  update(id: string, patch: Partial<Pick<CanvasMarkdownDocument, "title" | "markdown">>): void;
  open(id: string, nodeId?: string): void;
  flush(): Promise<void>;
  setMain?: (id: string) => void;
  insertImage(id: string, assetId: string): void;
  pickImage(id: string): void;
  appendImage(assetId: string): void;
  appendText(text: string): void;
  generations: Record<string, DocumentGenerationState>;
  changeGeneration(id: string, patch: Partial<DocumentGenerationState>): void;
  generate(id: string, model: AgentModelRef, effort: TextEffort, referenceSource?: AssetCanvasTextGenerationSource): void;
  applyGeneration(id: string): void;
}
export interface DocumentNodeRuntime extends CanvasTextModels, CanvasNodeReferencesRuntime { design: CanvasDocuments; document?: CanvasWorkspaceDetail["documents"][number]; referenceSource: AssetCanvasTextGenerationSource }
export function CanvasDocumentNode({ data, selected }: { data: { documentId?: string; documentRuntime?: DocumentNodeRuntime; nodeDetails?: CanvasNodeDetails; resizeRuntime?: CanvasNodeResizeRuntime; panelOpen?: boolean }; selected?: boolean }) {
  const [editing, setEditing] = useState(() => !data.documentRuntime?.document?.markdown);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollProgress = useRef(0);
  const isEditing = !!selected && editing;
  const runtime = data.documentRuntime, doc = runtime?.document;
  const issue = runtime?.design.documentIssues?.find((issue) => issue.id === data.documentId);
  useLayoutEffect(() => {
    const pane = bodyRef.current?.querySelector<HTMLElement>(isEditing ? "textarea" : ".design-document-node-preview");
    if (pane) pane.scrollTop = scrollProgress.current * Math.max(0, pane.scrollHeight - pane.clientHeight);
  }, [isEditing]);
  return <div className={`canvas-node canvas-text-node design-document-node${selected ? " is-selected" : ""}`}>
    <CanvasNodeResizer selected={selected} runtime={data.resizeRuntime} />
    <CanvasNodeLabel icon={FileText} label={doc?.title ?? issue?.title ?? t("canvasDoc.missing")} details={data.nodeDetails} className="design-document-node-header is-document"
      titleEditor={isEditing && doc ? <CanvasTextInput className="nodrag" aria-label={t("canvasDoc.title")} value={doc.title} maxLength={200} onChange={(title) => runtime?.design.update(doc.id, { title })} /> : undefined} />
    <div data-alignment-frame className="canvas-text-output">
      <div className="design-document-node-content">
        {issue ? <div className="design-document-issue" role="status">{t(doc ? "canvasDoc.unavailableDraftKept" : "canvasDoc.unavailableRestore", { source: issue.source })}</div> : null}
        {doc ? <div ref={bodyRef} className={`design-document-node-body${selected ? " nowheel" : ""}${isEditing ? " nodrag" : " is-preview"}`} onScrollCapture={(event) => {
          const pane = event.target as HTMLElement;
          if (pane.parentElement !== bodyRef.current || pane.hidden) return;
          const range = pane.scrollHeight - pane.clientHeight;
          scrollProgress.current = range > 0 ? pane.scrollTop / range : 0;
        }} onMouseDown={(event) => {
          if ((event.target as HTMLElement).closest("a, button, input")) event.stopPropagation();
        }} onTouchStart={(event) => {
          if ((event.target as HTMLElement).closest("a, button, input")) event.stopPropagation();
        }}>
          <CanvasTextarea hidden={!isEditing} spellCheck={false} aria-label={t("canvasDoc.markdown")} value={doc.markdown} onChange={(markdown) => runtime?.design.update(doc.id, { markdown })} />
          <div hidden={isEditing} className="design-document-node-preview"><CanvasMarkdown projectId={runtime!.design.projectId} document={doc} /></div>
        </div> : <div className="design-document-node-body">{t("canvas.documentNotFound")}</div>}
        <CanvasPort type="target" id="references" />
        <CanvasPort type="source" id="out" />
      </div>
      {doc ? <footer className={`design-document-node-footer nodrag nowheel${selected ? "" : " is-hidden"}`}>
        <div className="design-mode-control" role="group" aria-label={t("canvasDoc.view")}>
          <button type="button" title={t("canvasDoc.editMarkdown")} aria-label={t("canvasDoc.editMarkdown")} aria-pressed={editing} onClick={() => setEditing(true)}><Pencil size="sm" /></button>
          <button type="button" title={t("canvasDoc.preview")} aria-label={t("canvasDoc.preview")} aria-pressed={!editing} onClick={() => setEditing(false)}><Eye size="sm" /></button>
        </div>
        <div className="design-document-node-actions">
          <CanvasNodeSizeActions runtime={data.resizeRuntime} />
          <button type="button" title={t("canvasDoc.insertImage")} aria-label={t("canvasDoc.insertImage")} onClick={() => runtime?.design.pickImage(doc.id)}><ImageIcon size="sm" /></button>
          <button type="button" title={t("canvasDoc.expand")} aria-label={t("canvasDoc.expand")} onClick={() => runtime?.design.open(doc.id, runtime.referenceSource.nodeId)}><Maximize size="sm" /></button>
        </div>
      </footer> : null}
    </div>
    {data.panelOpen && doc && runtime ? <div className="canvas-node-auxiliary"><CanvasDocumentAI design={runtime.design} document={doc} textModels={runtime} references={runtime} referenceSource={runtime.referenceSource} /></div> : null}
  </div>;
}
export function CanvasMarkdown({
  projectId,
  document,
}: {
  projectId: string;
  document: CanvasMarkdownDocument;
}) {
  const renderImage = useCallback(
    (src: string | undefined, alt: string | undefined) => (
      <CanvasImage
        projectId={projectId}
        documentId={document.id}
        src={src}
        alt={alt}
      />
    ),
    [projectId, document.id],
  );
  return <MarkdownContent text={document.markdown} renderImage={renderImage} />;
}
export function canvasImagePath(documentId: string, src?: string): string | undefined {
  if (!src || /^[a-z][a-z\d+.-]*:|^\/\//i.test(src)) return undefined;
  try {
    const url = new URL(src, `https://workspace/canvas/documents/${documentId}.md`);
    const pathname = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (pathname.split("/").some((part) => part === "..") || pathname.includes("\\")) return undefined;
    return pathname;
  } catch { return undefined; }
}
function CanvasImage({ projectId, documentId, src, alt }: { projectId: string; documentId: string; src?: string; alt?: string }) {
  const file = canvasImagePath(documentId, src);
  const { url, error, loading, retry } = useWorkspaceImagePreview(file ? projectId : undefined, file ?? "");
  const remote = src && /^https?:\/\//i.test(src) ? src : undefined;
  return url || remote ? <img src={url ?? remote} alt={alt ?? ""} loading="lazy" draggable={false} /> : <span className="design-image-placeholder" title={error}>{error ? t("canvasDoc.imageUnavailable", { file }) : alt || t("canvasDoc.image")}{error ? <button className="nodrag" type="button" disabled={loading} onClick={retry}>{t("canvasDoc.checkAgain")}</button> : null}</span>;
}
export function CanvasDocumentAI({ design, document, textModels, references, referenceSource }: { design: CanvasDocuments; document: CanvasMarkdownDocument; textModels: CanvasTextModels; references?: CanvasNodeReferencesRuntime; referenceSource?: AssetCanvasTextGenerationSource }) {
  const state = design.generations[document.id];
  const [preview, setPreview] = useState(false);
  const [copyResult, setCopyResult] = useState<{ draft: string; message: string }>();
  const busy = state?.generating || state?.applying;
  return <>
    <CanvasTextComposer {...textModels} instruction={state?.instruction ?? ""} model={state?.model} effort={{ reasoningLevel: state?.reasoningLevel, nativeReasoningLevel: state?.nativeReasoningLevel }} generating={state?.generating}
      references={references ? <CanvasNodeReferenceStrip {...references} busy={!!busy} /> : null}
      busy={busy} error={state?.error} label={t("canvasDoc.instruction")} placeholder={t("canvasDoc.instructionPlaceholder")} generateLabel={state?.error || state?.proposal !== undefined ? t("canvasDoc.retryGeneration") : t("canvasDoc.generate")}
      onInstruction={(instruction) => design.changeGeneration(document.id, { instruction, error: undefined })}
      onModel={(model, effort) => design.changeGeneration(document.id, { model, ...textEffortData(effort), error: undefined })}
      onEffort={(effort) => design.changeGeneration(document.id, { model: state?.model ?? textModels.defaultModel, ...textEffortData(effort), error: undefined })}
      onGenerate={(model, effort) => design.generate(document.id, model, effort, referenceSource)} />
    {state?.proposal !== undefined ? <section className="design-ai-result nodrag nowheel" aria-label={t("canvasDoc.candidate")}>
      <p className="design-ai-result-status" role="status">{state.proposalStatus === "incomplete" ? t("canvasDoc.incomplete") : t("canvasDoc.candidateReview")}</p>
      <div className="design-mode-control" role="group" aria-label={t("canvasDoc.candidateView")}>
        <button type="button" title={t("canvasDoc.editCandidate")} aria-label={t("canvasDoc.editCandidate")} aria-pressed={!preview} onClick={() => setPreview(false)}><Pencil size="sm" /></button>
        <button type="button" title={t("canvasDoc.previewCandidate")} aria-label={t("canvasDoc.previewCandidate")} aria-pressed={preview} onClick={() => setPreview(true)}><Eye size="sm" /></button>
      </div>
      {preview ? <div className="design-ai-result-preview"><CanvasMarkdown projectId={design.projectId} document={{ ...document, markdown: state.proposal }} /></div>
        : <CanvasTextarea aria-label={t("canvasDoc.candidateMarkdown")} spellCheck={false} rows={7} value={state.proposal} disabled={busy} onChange={(proposal) => design.changeGeneration(document.id, { proposal })} />}
      {copyResult?.draft === state.proposal ? <p role="status">{copyResult.message}</p> : null}
      <footer>
        <button type="button" title={t("canvasDoc.copyCandidate")} aria-label={t("canvasDoc.copyCandidate")} onClick={async () => {
          const draft = state.proposal!;
          try { await navigator.clipboard.writeText(draft); setCopyResult({ draft, message: t("canvasDoc.copied") }); }
          catch { setCopyResult({ draft, message: t("canvasDoc.copyFailed") }); }
        }}><Copy size="sm" /><span>{t("common.copy")}</span></button>
        <button type="button" title={t("canvasDoc.discardCandidate")} aria-label={t("canvasDoc.discardCandidate")} disabled={busy} onClick={() => design.changeGeneration(document.id, { proposal: undefined, proposalStatus: undefined, error: undefined })}><X size="sm" /><span>{t("common.discard")}</span></button>
        <button type="button" title={t("canvasDoc.replace")} aria-label={t("canvasDoc.replace")} disabled={busy || !state.proposal.trim()} onClick={() => design.applyGeneration(document.id)}><Check size="sm" /><span>{state.applying ? t("common.saving") : t("canvasDoc.useDraft")}</span></button>
      </footer>
    </section> : null}
  </>;
}
export function ExpandedCanvasDocument({ design, document, references, referenceSource }: { design: CanvasDocuments; document: CanvasWorkspaceDetail["documents"][number]; references?: CanvasNodeReferencesRuntime; referenceSource?: AssetCanvasTextGenerationSource }) {
  const [mode, setMode] = useState<"edit" | "split" | "preview">("split");
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const catalog = useTextModels();
  return <>
    <header className="design-expanded-toolbar">
      <FileText size="md" />
      <CanvasTextInput aria-label={t("canvasDoc.expandedTitle")} value={document.title} maxLength={200} onChange={(title) => design.update(document.id, { title })} />
      <div className="design-mode-control" role="group" aria-label={t("canvasDoc.view")}>
        {([ ["edit", Pencil, t("canvasDoc.editMarkdown")], ["split", Columns2, t("canvasDoc.split")], ["preview", Eye, t("canvasDoc.preview")] ] as const).map(([value, Icon, label]) => <button key={value} type="button" title={label} aria-label={label} aria-pressed={mode === value} onClick={() => setMode(value)}><Icon size={15} /></button>)}
      </div>
      <button type="button" title={t("canvasDoc.insertImage")} aria-label={t("canvasDoc.insertImage")} onClick={() => design.pickImage(document.id)}><ImageIcon size="sm" /></button>
      <button type="button" title={t("canvasDoc.download")} aria-label={t("canvasDoc.download")} onClick={() => {
        const url = URL.createObjectURL(new Blob([document.markdown], { type: "text/markdown" })), link = window.document.createElement("a");
        link.href = url; link.download = `${document.title || "document"}.md`; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }}><Download size="sm" /></button>
      {design.setMain ? <button type="button" title={t("canvasDoc.options")} aria-label={t("canvasDoc.options")} onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setMenu({ x: rect.left, y: rect.bottom + 5 }); }}><MoreHorizontal size="sm" /></button> : null}
    </header>
    <div className={`design-expanded-body is-${mode}`}>
      {mode !== "preview" ? <CanvasTextarea spellCheck={false} aria-label={t("canvasDoc.expandedMarkdown")} value={document.markdown} onChange={(markdown) => design.update(document.id, { markdown })} /> : null}
      <div className="design-expanded-preview" hidden={mode === "edit"}><CanvasMarkdown projectId={design.projectId} document={document} /></div>
    </div>
    <div className="design-expanded-ai"><CanvasDocumentAI design={design} document={document} references={references} referenceSource={referenceSource} textModels={{ models: catalog.models, modelStatus: catalog.status, defaultModel: catalog.defaultModel, defaultReasoningLevel: catalog.defaultReasoningLevel, defaultNativeReasoningLevel: catalog.defaultNativeReasoningLevel }} /></div>
    {menu ? <CanvasContextMenu screenPosition={menu} label={t("canvasDoc.options")} onClose={() => setMenu(undefined)}>
      <button type="button" role="menuitem" disabled={document.main} onClick={() => { design.setMain?.(document.id); setMenu(undefined); }}><Check size="sm" /><span>{document.main ? t("canvasDoc.main") : t("canvasDoc.setMain")}</span></button>
    </CanvasContextMenu> : null}
  </>;
}
