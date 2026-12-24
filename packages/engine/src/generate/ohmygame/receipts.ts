// Persisted receipt store for remote asynchronous OhMyGame generation jobs (e.g. Cloud Hyper3D Rodin 3D, video).
// Stored in `<OMG_HOME>/ohmygame-receipts.json` via `core/stored.ts` so a retry or restart after submission
// polls the existing remote job instead of re-submitting and double-charging credits.
import path from "node:path";
import { readStored, refuseUnreadable, writeStored } from "../../core/stored.ts";

const RECEIPTS_FILE = "ohmygame-receipts.json";

interface GenerationReceipt {
  key: string;
  kind: "3d" | "video";
  /** Missing until the submission was answered. */
  remoteJobId?: string;
  idempotencyKey?: string;
  /** Local confirmation for a video POST that may have reached Relay. */
  submissionId?: string;
  model: string;
  createdAt: number;
}

interface StoredReceipts {
  version: 1;
  receipts: Record<string, GenerationReceipt>;
}

// Only unresolved jobs live here. Age or a busy project cannot prove that a
// reservation was released, so never evict another job to make room.
function readReceipts(home: string): StoredReceipts {
  const stored = readStored<StoredReceipts>(path.join(home, RECEIPTS_FILE), { version: 1, receipts: {} }, (doc) => {
    if (doc.version !== 1 || !doc.receipts || typeof doc.receipts !== "object" || Array.isArray(doc.receipts)) return undefined;
    for (const [key, raw] of Object.entries(doc.receipts)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const value = raw as Partial<GenerationReceipt>;
      if (
        value.key !== key ||
        (value.remoteJobId !== undefined && (typeof value.remoteJobId !== "string" || !value.remoteJobId)) ||
        (value.idempotencyKey !== undefined && (typeof value.idempotencyKey !== "string" || !value.idempotencyKey)) ||
        (value.submissionId !== undefined && (value.kind !== "video" || typeof value.submissionId !== "string" || !value.submissionId)) ||
        (!value.remoteJobId && !(value.kind === "3d" ? value.idempotencyKey : value.submissionId)) ||
        typeof value.model !== "string" ||
        typeof value.createdAt !== "number" ||
        (value.kind !== "3d" && value.kind !== "video")
      ) return undefined;
    }
    return { ...doc, version: 1, receipts: doc.receipts as StoredReceipts["receipts"] };
  });
  refuseUnreadable(stored, RECEIPTS_FILE);
  return stored.value;
}

export function findReceipt(home: string, key: string): GenerationReceipt | undefined {
  return readReceipts(home).receipts[key];
}

export function saveReceipt(home: string, receipt: GenerationReceipt): void {
  const state = readReceipts(home);
  state.receipts[receipt.key] = receipt;
  writeStored(path.join(home, RECEIPTS_FILE), state, 0o600);
}

export function deleteReceipt(home: string, key: string, expectedId: string): void {
  const state = readReceipts(home);
  const receipt = state.receipts[key];
  if ((receipt?.remoteJobId ?? receipt?.submissionId) !== expectedId) return;
  delete state.receipts[key];
  writeStored(path.join(home, RECEIPTS_FILE), state, 0o600);
}
