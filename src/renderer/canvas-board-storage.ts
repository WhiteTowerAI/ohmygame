import { assertWorkspaceVersion, workspaceVersion } from "./workspace-version.js";
import type { AssetCanvasDocument, ToolJob } from "../shared/contracts.js";
import { isAssetCanvasDocument, withoutContentNodeSizes } from "../shared/asset-canvas.js";
import { normalizeLegacyCharacterModes } from "../shared/canvas-character-tools.js";
import { migrateLegacyAudioNodes } from "../shared/audio-legacy.js";
import { migrateNodeParams } from "../shared/canvas-node-params.js";
import { mergeCanvasDocument, type CanvasBoardDetail } from "../shared/canvas-workspace.js";
import { sameJson } from "../shared/same-json.js";
import { cancelCanvasJob, generateCanvasMedia, regenerateCanvasFrom, getCanvasBoard, listCanvasJobs, saveCanvasBoard } from "./canvas-api.js";
import { t } from "./i18n.js";

export interface CanvasBoardStorage {
  key: string;
  boardId: string;
  load(): Promise<AssetCanvasDocument>;
  save(canvas: AssetCanvasDocument): Promise<AssetCanvasDocument>;
  refresh(canvas: AssetCanvasDocument): Promise<AssetCanvasDocument | undefined>;
  reconcile(submitted: AssetCanvasDocument, current: AssetCanvasDocument, saved: AssetCanvasDocument): AssetCanvasDocument;
  resolveConflict(version: "local" | "remote", canvas: AssetCanvasDocument): Promise<AssetCanvasDocument>;
  jobs(): Promise<ToolJob[]>;
  generate(nodeId: string): Promise<ToolJob>;
  /** Runs a node and the nodes after it; storage without it can't. */
  regenerate?(nodeId: string): Promise<{ nodes: string[]; job: ToolJob }>;
  cancel(jobId: string): Promise<ToolJob>;
}
export interface CanvasBoardConflict { local: AssetCanvasDocument; remote: CanvasBoardDetail }

const canvasOnly = ({ id: _id, ...canvas }: CanvasBoardDetail["board"]): AssetCanvasDocument => normalizeLegacyCharacterModes(canvas);
/** A draft kept in this browser may predate the current node types. */
// compat: since beta.5.13, remove from beta.7 and 2027-01-05. Drafts saved as version 1 hold the same board.
const storedDraft = (canvas: AssetCanvasDocument): AssetCanvasDocument => withoutContentNodeSizes(normalizeLegacyCharacterModes(migrateNodeParams(migrateLegacyAudioNodes({ ...canvas, version: 2 as const }).value).value));
const conflictMessage = t("canvas.boardEditedElsewhere");

export function createCanvasBoardStorage({ projectId, boardId, onConflict, flushDocuments }: {
  projectId: string;
  boardId: string;
  onConflict(conflict: CanvasBoardConflict): void;
  flushDocuments(): Promise<void>;
}): CanvasBoardStorage {
  let base: CanvasBoardDetail | undefined;
  let loading: Promise<AssetCanvasDocument> | undefined;
  let operations = Promise.resolve<unknown>(undefined);
  let conflicting: (CanvasBoardConflict & { base: AssetCanvasDocument }) | undefined;
  const version = workspaceVersion(projectId);
  const recoveryKey = `canvas-board:${projectId}:${boardId}${version === "0" ? "" : `:${version}`}`;
  const assertWritable = (local?: AssetCanvasDocument) => {
    assertWorkspaceVersion(projectId, version);
    if (!conflicting) return;
    if (local && !sameJson(local, canvasOnly(conflicting.remote.board)) && !sameJson(local, conflicting.local)) {
      remember(local, conflicting.base);
      conflicting = { ...conflicting, local };
      onConflict({ local, remote: conflicting.remote });
    }
    throw new Error(conflictMessage);
  };
  const remember = (local: AssetCanvasDocument, recoveryBase = canvasOnly(base!.board)) => {
    try { localStorage.setItem(recoveryKey, JSON.stringify({ base: recoveryBase, local })); } catch { /* Disk autosave remains available. */ }
  };
  const conflict = (local: AssetCanvasDocument, remote: CanvasBoardDetail, recoveryBase?: AssetCanvasDocument) => {
    conflicting = { local, remote, base: recoveryBase ?? canvasOnly(base!.board) };
    remember(local, conflicting.base);
    onConflict({ local, remote });
  };
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    // Revision updates stay serialized even when callers request different operations together.
    const result = operations.catch(() => {}).then(operation);
    operations = result;
    return result;
  };
  const ready = async () => {
    if (loading) await loading;
    if (!base) throw new Error(t("canvas.reloadBeforeSaving"));
  };
  return {
    key: `${projectId}:${boardId}`,
    boardId,
    load: () => {
      // Strict Mode and repeated renders must share one initialized storage session.
      loading ??= (async () => {
        base = await getCanvasBoard(projectId, boardId);
        let canvas = canvasOnly(base.board);
        try {
          const stored = JSON.parse(localStorage.getItem(recoveryKey) ?? "null") as { base: AssetCanvasDocument; local: AssetCanvasDocument } | null;
          const draft = stored && { base: storedDraft(stored.base), local: storedDraft(stored.local) };
          if (draft && isAssetCanvasDocument(draft.base) && isAssetCanvasDocument(draft.local)) {
            const merged = mergeCanvasDocument(draft.base, draft.local, canvas);
            if (merged) canvas = merged;
            else { conflict(draft.local, base, draft.base); canvas = draft.local; }
          }
        } catch { /* Malformed recovery data does not replace the saved board. */ }
        return canvas;
      })();
      const request = loading;
      void request.catch(() => { if (loading === request) loading = undefined; });
      return request;
    },
    save: (local) => enqueue(async () => {
      await ready();
      assertWritable(local);
      // The board as loaded, its keys perhaps in another order, is not an edit.
      if (sameJson(local, canvasOnly(base!.board))) {
        try { localStorage.removeItem(recoveryKey); } catch { /* The disk version is already saved. */ }
        return local;
      }
      let outgoing = local;
      for (let attempt = 0; attempt < 3; attempt++) {
        remember(outgoing);
        try {
          const saved = await saveCanvasBoard(projectId, { board: { ...outgoing, id: boardId }, revision: base!.revision }, version);
          base = saved;
          loading = Promise.resolve(canvasOnly(saved.board));
          try { localStorage.removeItem(recoveryKey); } catch { /* A saved board remains usable without storage. */ }
          return canvasOnly(base.board);
        } catch (cause) {
          if ((cause as { status?: number }).status !== 409 || (cause as { code?: string }).code === "workspace_stale") throw cause;
          const remote = await getCanvasBoard(projectId, boardId);
          const merged = mergeCanvasDocument(canvasOnly(base!.board), outgoing, canvasOnly(remote.board));
          if (!merged) { conflict(outgoing, remote); throw new Error(conflictMessage); }
          base = remote; outgoing = merged;
        }
      }
      throw new Error("The board keeps changing. Try saving again.");
    }),
    refresh: (local) => enqueue(async () => {
      await ready();
      assertWritable(local);
      const remote = await getCanvasBoard(projectId, boardId, base!.revision);
      if (!remote || remote.revision === base!.revision) return;
      const merged = mergeCanvasDocument(canvasOnly(base!.board), local, canvasOnly(remote.board));
      if (!merged) { conflict(local, remote); throw new Error(conflictMessage); }
      base = remote;
      if (!sameJson(merged, canvasOnly(remote.board))) remember(merged);
      loading = Promise.resolve(merged);
      return merged;
    }),
    reconcile: (submitted, current, saved) => {
      const merged = mergeCanvasDocument(submitted, current, saved);
      if (merged) return merged;
      conflict(current, base!, submitted);
      throw new Error(conflictMessage);
    },
    resolveConflict: (choice, local) => enqueue(async () => {
      await ready();
      assertWorkspaceVersion(projectId, version);
      const remote = await getCanvasBoard(projectId, boardId);
      if (choice === "local") {
        const outgoing = conflicting ? mergeCanvasDocument(canvasOnly(conflicting.remote.board), local, canvasOnly(remote.board)) : local;
        if (!outgoing) {
          conflict(local, remote);
          throw new Error("The board changed again. Review the latest version before choosing.");
        }
        remember(outgoing);
        const saved = await saveCanvasBoard(projectId, { board: { ...outgoing, id: boardId }, revision: remote.revision }, version);
        base = saved;
      } else base = remote;
      conflicting = undefined;
      loading = Promise.resolve(canvasOnly(base!.board));
      try { localStorage.removeItem(recoveryKey); } catch { /* The selected version is saved on disk. */ }
      return canvasOnly(base!.board);
    }),
    jobs: async () => (await listCanvasJobs(projectId)).filter((job) => job.context?.boardId === boardId),
    generate: async (nodeId) => {
      assertWritable();
      await flushDocuments();
      assertWritable();
      return generateCanvasMedia(projectId, boardId, nodeId, version);
    },
    regenerate: async (nodeId) => {
      assertWritable();
      await flushDocuments();
      assertWritable();
      return regenerateCanvasFrom(projectId, boardId, nodeId, version);
    },
    cancel: (jobId) => cancelCanvasJob(projectId, jobId),
  };
}
