import type { CanvasAssetCatalogEntry } from "../shared/canvas-assets.js";
import { followCanvasChanges } from "./canvas-sync.js";
import { workspaceVersion } from "./workspace-version.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { AGENT_REASONING_LEVELS, type AgentModelRef, type AgentReasoningLevel, type AssetCanvasTextGenerationSource, type TextEffort } from "../shared/contracts.js";
import type { CanvasWorkspaceDetail } from "../shared/canvas-workspace.js";
import {
  canvasDocumentPath,
  mergeCanvasDocumentContent,
  type CanvasDocumentDetail,
  type CanvasMarkdownDocument,
} from "../shared/canvas-document.js";
import {
  createCanvasDocument,
  generateCanvasDocument,
  getCanvasWorkspace,
  getCanvasDocument,
  insertCanvasImage,
  saveCanvasDocument,
  setMainCanvasDocument,
} from "./canvas-api.js";
import { isCanvasDocument } from "../shared/canvas-document-schema.js";
import { useDesktopClosing } from "./desktop-close-guard.js";
import { isDesktopClosing } from "./desktop-save.js";
import { t } from "./i18n.js";
import { modelFailureText } from "./agent-error-presentation.js";

export interface DocumentGenerationState {
  instruction: string;
  model?: AgentModelRef;
  reasoningLevel?: AgentReasoningLevel;
  nativeReasoningLevel?: string;
  generating?: boolean;
  applying?: boolean;
  error?: string;
  proposal?: string;
  proposalStatus?: "complete" | "incomplete";
}

const documentContent = ({ id, title, markdown }: CanvasMarkdownDocument): CanvasMarkdownDocument => ({ id, title, markdown });
const equal = (a: CanvasMarkdownDocument, b: CanvasMarkdownDocument) =>
  a.id === b.id && a.title === b.title && a.markdown === b.markdown;
/**
 * A project's canvas documents, kept in sync with disk. Loading creates the
 * project's canvas, so a workspace that shares one between its panels keeps it
 * `enabled` only once one of them has opened.
 */
export function useCanvasDocuments(projectId: string, enabled = true) {
  const closing = useDesktopClosing();
  const [workspace, setWorkspace] = useState<CanvasWorkspaceDetail>();
  const current = useRef<CanvasWorkspaceDetail | undefined>(undefined);
  const bases = useRef(new Map<string, CanvasDocumentDetail>());
  const [error, setError] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [conflict, setConflict] = useState<{
    local: CanvasMarkdownDocument;
    remote: CanvasDocumentDetail;
  }>();
  const conflictRef = useRef<typeof conflict>(undefined);
  const reportConflict = useCallback((value: NonNullable<typeof conflict>) => {
    conflictRef.current = value;
    setConflict(value);
  }, []);
  const [saving, setSaving] = useState(false);
  const chain = useRef(Promise.resolve());
  const mounted = useRef(true);
  const [version] = useState(() => workspaceVersion(projectId));
  const recoveryKey = `canvas-documents:${projectId}${version === "0" ? "" : `:${version}`}`;
  const generationKey = `canvas-document-generations:${projectId}`;
  const [generations, setGenerations] = useState<
    Record<string, DocumentGenerationState>
  >(() => readDocumentGenerations(generationKey));
  const generationStates = useRef(generations);
  const changeGeneration = useCallback(
    (id: string, patch: Partial<DocumentGenerationState>) => {
      generationStates.current = {
        ...generationStates.current,
        [id]: {
          ...(generationStates.current[id] ?? { instruction: "" }),
          ...patch,
        },
      };
      try {
        localStorage.setItem(generationKey, JSON.stringify(generationStates.current));
      } catch {
        /* The in-memory candidate remains editable and can still be copied. */
      }
      if (mounted.current) setGenerations(generationStates.current);
    },
    [generationKey],
  );
  const publish = useCallback(
    (value: CanvasWorkspaceDetail) => {
      // Identical snapshots keep the workspace from re-rendering.
      const unchanged = current.current !== undefined && JSON.stringify(current.current) === JSON.stringify(value);
      current.current = value;
      if (mounted.current && !unchanged) setWorkspace(value);
      const drafts = value.documents.flatMap((document) => {
        const base = bases.current.get(document.id);
        const local = documentContent(document);
        return base && !equal(base.document, local) ? [{ base, local }] : [];
      });
      try {
        drafts.length
          ? localStorage.setItem(recoveryKey, JSON.stringify(drafts))
          : localStorage.removeItem(recoveryKey);
      } catch {
        /* Saving to disk remains available when local storage is full. */
      }
    },
    [recoveryKey],
  );
  const readWorkspace = useCallback(async (conditional: boolean) => {
    if (!mounted.current) return;
    let next: CanvasWorkspaceDetail | undefined;
    try {
      const revision = conditional && current.current?.revision;
      next = revision ? await getCanvasWorkspace(projectId, revision) : await getCanvasWorkspace(projectId);
    }
    catch (cause) {
      if (mounted.current && !isDesktopClosing()) setLoadError(message(cause));
      throw cause;
    }
    if (!mounted.current) return;
    setLoadError(undefined);
    if (!next) return;
    let recovered: Array<{
      base: CanvasDocumentDetail;
      local: CanvasMarkdownDocument;
    }> = [];
    if (!current.current) {
      try {
        const stored = JSON.parse(localStorage.getItem(recoveryKey) ?? "[]");
        if (Array.isArray(stored))
          recovered = stored.filter(
            (draft) =>
              typeof draft?.base?.revision === "string" &&
              isCanvasDocument(draft.base.document) &&
              isCanvasDocument(draft.local),
          );
      } catch {
        /* Invalid recovery data is ignored. */
      }
    }
    next.documents = next.documents.map((remote) => {
      const remoteDetail: CanvasDocumentDetail = {
        document: documentContent(remote),
        revision: remote.revision,
      };
      const old = bases.current.get(remote.id),
        local = current.current?.documents.find((doc) => doc.id === remote.id);
      const recovery = recovered.find((draft) => draft.local?.id === remote.id);
      const before = old ?? recovery?.base;
      const ours = local ? documentContent(local) : recovery?.local;
      const existingConflict = conflictRef.current;
      if (existingConflict?.local.id === remote.id) {
        if (existingConflict.remote.revision !== remote.revision)
          reportConflict({ ...existingConflict, remote: remoteDetail });
        return local ?? { ...remote, ...existingConflict.local };
      }
      const merged =
        before && ours
          ? mergeCanvasDocumentContent(before.document, ours, remote)
          : remote;
      if (!merged) {
        bases.current.set(remote.id, before!);
        if (!conflictRef.current)
          reportConflict({
            local: ours!,
            remote: remoteDetail,
          });
        setError(
          t("canvasDocs.editedElsewhere"),
        );
        return local ?? { ...remote, ...ours };
      }
      bases.current.set(remote.id, remoteDetail);
      return { ...remote, ...merged };
    });
    // Keep unsaved drafts when either their files or index entries disappear.
    for (const local of [...(current.current?.documents ?? []), ...recovered.map((draft) => draft.local)]) {
      if (next.documents.some((doc) => doc.id === local.id)) continue;
      const before = bases.current.get(local.id) ?? recovered.find((draft) => draft.local.id === local.id)?.base;
      if (!before || equal(before.document, local)) continue;
      let issue = next.documentIssues?.find((issue) => issue.id === local.id);
      if (!issue) {
        issue = { id: local.id, title: local.title, source: canvasDocumentPath(local.id), message: t("canvasDocs.removed") };
        (next.documentIssues ??= []).push(issue);
      }
      bases.current.set(local.id, before);
      next.documents.push({ ...local, revision: before.revision, source: issue.source, main: next.mainDocumentId === local.id });
    }
    publish(next);
  }, [projectId, publish, recoveryKey, reportConflict]);
  // Reads and saves both advance the merge base. Apply them in order even when
  // an external change arrives halfway through saving a batch of documents.
  const refresh = useCallback((conditional = false) => {
    const operation = chain.current.catch(() => {}).then(() => readWorkspace(conditional));
    chain.current = operation;
    return operation;
  }, [readWorkspace]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (closing || !enabled) return;
    return followCanvasChanges(projectId, "workspace", () => refresh(true));
  }, [projectId, refresh, closing, enabled]);
  const update = useCallback(
    (
      id: string,
      patch: Partial<Pick<CanvasMarkdownDocument, "title" | "markdown">>,
    ) => {
      if (!current.current) return;
      if (conflictRef.current?.local.id === id)
        reportConflict({
          ...conflictRef.current,
          local: { ...conflictRef.current.local, ...patch },
        });
      publish({
        ...current.current,
        documents: current.current.documents.map((doc) =>
          doc.id === id ? { ...doc, ...patch } : doc,
        ),
      });
    },
    [publish, reportConflict],
  );
  const flush = useCallback(() => {
    const operation = chain.current
      .catch(() => {})
      .then(async () => {
        if (!current.current) return;
        if (conflictRef.current)
          throw new Error("Resolve the document conflict before saving.");
        try {
          while (true) {
            if (conflictRef.current)
              throw new Error("Resolve the document conflict before saving.");
            const entries = current.current.documents.filter((doc) => {
              if (current.current?.documentIssues?.some((issue) => issue.id === doc.id)) return false;
              const base = bases.current.get(doc.id);
              return base && !equal(base.document, doc);
            });
            if (!entries.length) {
              const blocked = current.current.documents.find((doc) => {
                const base = bases.current.get(doc.id);
                return base && !equal(base.document, doc) && current.current?.documentIssues?.some((issue) => issue.id === doc.id);
              });
              if (blocked) throw new Error(t("canvasDocs.saveBlocked", { title: blocked.title }));
              break;
            }
            setSaving(true);
            for (const entry of entries) {
              const local = documentContent(entry);
              let base = bases.current.get(entry.id);
              if (!base || equal(local, base.document)) continue;
              let outgoing = local,
                saved: CanvasDocumentDetail | undefined;
              for (let attempt = 0; attempt < 3; attempt++) {
                try {
                  saved = await saveCanvasDocument(
                    projectId,
                    { document: outgoing, revision: base.revision },
                    entry.id,
                    version,
                  );
                  break;
                } catch (cause) {
                  if ((cause as { status?: number }).status !== 409 || (cause as { code?: string }).code === "workspace_stale")
                    throw cause;
                  const remote = await getCanvasDocument(projectId, entry.id);
                  if (!remote) throw cause;
                  const merged = mergeCanvasDocumentContent(
                    base.document,
                    outgoing,
                    remote.document,
                  );
                  if (!merged) {
                    const latest = current.current.documents.find(
                      (doc) => doc.id === entry.id,
                    );
                    reportConflict({ local: latest ?? outgoing, remote });
                    throw new Error(
                      t("canvasDocs.editedElsewhere"),
                    );
                  }
                  base = remote;
                  outgoing = merged;
                }
              }
              if (!saved)
                throw new Error(
                  t("canvasDocs.keepsChanging"),
                );
              const now = current.current.documents.find(
                (doc) => doc.id === entry.id,
              )!;
              const merged = mergeCanvasDocumentContent(
                local,
                now,
                saved.document,
              );
              if (!merged) {
                reportConflict({ local: now, remote: saved });
                throw new Error("Review the document changes before saving.");
              }
              bases.current.set(entry.id, saved);
              publish({
                ...current.current,
                documents: current.current.documents.map((doc) =>
                  doc.id === entry.id
                    ? { ...doc, ...merged, revision: saved!.revision }
                    : doc,
                ),
              });
            }
          }
          setError(undefined);
        } catch (cause) {
          setError(message(cause));
          throw cause;
        } finally {
          if (mounted.current) setSaving(false);
        }
      });
    chain.current = operation;
    return operation;
  }, [projectId, publish, reportConflict]);
  useEffect(() => {
    if (!workspace || conflict || closing) return;
    const timer = window.setTimeout(() => {
      if (!isDesktopClosing()) void flush().catch(() => {});
    }, 600);
    return () => window.clearTimeout(timer);
  }, [workspace, flush, conflict, closing]);
  // Failed saves retry independently of disk notifications, one at a time.
  useEffect(() => {
    if (!error || !workspace || conflict || closing || !enabled) return;
    let stopped = false;
    let timer: number | undefined;
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (isDesktopClosing() || window.document.hidden) return schedule();
        void flush().catch(() => {}).finally(() => { if (!stopped) schedule(); });
      }, 3000);
    };
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [error, workspace, flush, conflict, closing, enabled]);
  const create = useCallback(async () => {
    await flush();
    const detail = await createCanvasDocument(projectId, t("canvasDocs.untitled"), version);
    await refresh();
    return detail.document.id;
  }, [projectId, flush, refresh]);
  const insertImage = useCallback(
    async (documentId: string, assetId: string) => {
      await flush();
      await insertCanvasImage(projectId, documentId, assetId, version);
      await refresh();
    },
    [projectId, flush, refresh],
  );
  const setMain = useCallback(
    async (documentId: string) => {
      await flush();
      await setMainCanvasDocument(projectId, documentId, version);
      await refresh();
    },
    [projectId, flush, refresh],
  );
  const applyGeneration = useCallback(
    async (id: string) => {
      const state = generationStates.current[id], proposal = state?.proposal;
      if (proposal === undefined || state?.generating || state?.applying) return;
      changeGeneration(id, { applying: true });
      try {
        if (conflictRef.current) throw new Error(t("canvasDocs.resolveFirst"));
        if (!current.current?.documents.some((doc) => doc.id === id) || current.current.documentIssues?.some((issue) => issue.id === id))
          throw new Error(t("canvasDocs.restoreFirst"));
        update(id, { markdown: proposal });
        await flush();
        changeGeneration(id, { proposal: undefined, proposalStatus: undefined, error: undefined });
      } catch (cause) {
        changeGeneration(id, { error: message(cause) });
      } finally {
        changeGeneration(id, { applying: false });
      }
    },
    [update, flush, changeGeneration],
  );
  const generate = useCallback(
    async (id: string, model: AgentModelRef, effort: TextEffort, referenceSource?: AssetCanvasTextGenerationSource, prepare?: () => Promise<void>) => {
      const state = generationStates.current[id],
        instruction = state?.instruction.trim();
      if (!instruction || state?.generating || state?.applying)
        return;
      let autoApply = false;
      changeGeneration(id, { generating: true, model, reasoningLevel: effort.reasoningLevel, nativeReasoningLevel: effort.nativeReasoningLevel, error: undefined });
      try {
        await prepare?.();
        await flush();
        const base = current.current?.documents.find((doc) => doc.id === id);
        if (!base) throw new Error(t("canvas.documentNotFound"));
        const result = await generateCanvasDocument(projectId, id, {
          instruction,
          model,
          ...effort,
          referenceSource,
          revision: base.revision,
        }, version);
        if (result.status === "empty") {
          changeGeneration(id, { error: modelFailureText(result.errorCode) ?? result.error });
          return;
        }
        changeGeneration(id, {
          proposal: result.markdown,
          proposalStatus: result.status,
          model: result.model,
          error: result.status === "incomplete" ? modelFailureText(result.errorCode) ?? result.error : undefined,
        });
        // Incomplete results and retries remain candidates until explicitly adopted.
        if (!mounted.current || result.status !== "complete" || state?.proposal !== undefined) return;
        // Refresh before applying so edits from another board, editor or agent are preserved.
        await refresh();
        const disk = await getCanvasDocument(projectId, id);
        if (!mounted.current) return;
        const now = current.current?.documents.find((doc) => doc.id === id);
        if (
          now &&
          disk &&
          !conflictRef.current &&
          now.markdown === base.markdown &&
          disk.document.markdown === base.markdown &&
          result.revision === base.revision
        ) autoApply = true;
        else
          changeGeneration(id, {
            error:
              t("canvasDocs.changedDuringGeneration"),
          });
      } catch (cause) {
        changeGeneration(id, { error: message(cause) });
      } finally {
        changeGeneration(id, { generating: false });
      }
      if (autoApply) await applyGeneration(id);
    },
    [projectId, changeGeneration, flush, refresh, applyGeneration],
  );
  const resolve = (version: "local" | "remote") => {
    if (!conflict || !current.current) return;
    bases.current.set(conflict.remote.document.id, conflict.remote);
    const selected =
      version === "local" ? conflict.local : conflict.remote.document;
    publish({
      ...current.current,
      documents: current.current.documents.map((doc) =>
        doc.id === selected.id
          ? { ...doc, ...selected, revision: conflict.remote.revision }
          : doc,
      ),
    });
    conflictRef.current = undefined;
    setConflict(undefined);
    setError(undefined);
  };
  /** Shows media just put on the canvas before the workspace is read again. */
  const addAssets = useCallback((assets: readonly CanvasAssetCatalogEntry[]) => setWorkspace((current) => current && {
    ...current,
    assets: [...current.assets.filter((asset) => !assets.some((added) => added.id === asset.id)), ...assets],
  }), []);
  return {
    workspace,
    addAssets,
    update,
    create,
    insertImage,
    setMain,
    refresh,
    flush,
    saving,
    error,
    loadError,
    conflict,
    resolve,
    generations,
    changeGeneration,
    generate,
    applyGeneration,
  };
}
export type CanvasDocumentsState = ReturnType<typeof useCanvasDocuments>;
function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

export function readDocumentGenerations(key: string): Record<string, DocumentGenerationState> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored).flatMap(([id, value]) => {
      if (!value || typeof value !== "object" || typeof value.instruction !== "string") return [];
      const state = value as DocumentGenerationState;
      return [[id, {
        instruction: state.instruction,
        model: typeof state.model?.provider === "string" && typeof state.model?.id === "string" ? { provider: state.model.provider, id: state.model.id } : undefined,
        reasoningLevel: AGENT_REASONING_LEVELS.includes(state.reasoningLevel!) ? state.reasoningLevel : undefined,
        nativeReasoningLevel: typeof state.nativeReasoningLevel === "string" && state.nativeReasoningLevel ? state.nativeReasoningLevel.slice(0, 100) : undefined,
        proposal: typeof state.proposal === "string" ? state.proposal : undefined,
        proposalStatus: state.proposalStatus === "complete" || state.proposalStatus === "incomplete" ? state.proposalStatus : undefined,
        error: state.generating ? t("canvasDocs.generationInterrupted")
          : state.applying ? t("canvasDocs.savingInterrupted")
          : typeof state.error === "string" ? state.error : undefined,
      }]];
    }));
  } catch {
    return {};
  }
}
