// Persisted receipt store for remote asynchronous OhMyGame generation jobs (e.g. Cloud Hyper3D Rodin 3D, video).
// Stored in `<OMG_HOME>/ohmygame-receipts.json` via `core/stored.ts` so a retry or restart after submission
// polls the existing remote job instead of re-submitting and double-charging credits.
import path from "node:path";
import { readStored, writeStored } from "../../core/stored.ts";

const RECEIPTS_FILE = "ohmygame-receipts.json";
const MAX_RECEIPTS = 128;
const RECEIPT_TTL_MS = 24 * 60 * 60_000;

interface GenerationReceipt {
  key: string;
  kind: "3d" | "video";
  /** Missing until the submission was answered. */
  remoteJobId?: string;
  idempotencyKey?: string;
  model: string;
  createdAt: number;
}

interface StoredReceipts {
  version: 1;
  receipts: Record<string, GenerationReceipt>;
}

const EMPTY: StoredReceipts = { version: 1, receipts: {} };

function readReceipts(home: string): StoredReceipts {
  return readStored<StoredReceipts>(path.join(home, RECEIPTS_FILE), EMPTY, (doc) => {
    if (doc.version !== 1 || !doc.receipts || typeof doc.receipts !== "object" || Array.isArray(doc.receipts)) {
      return undefined;
    }
    const now = Date.now();
    const cleaned: Record<string, GenerationReceipt> = {};
    for (const [key, raw] of Object.entries(doc.receipts as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const value = raw as Partial<GenerationReceipt>;
      if (
        (typeof value.remoteJobId === "string" || typeof value.idempotencyKey === "string") &&
        typeof value.model === "string" &&
        typeof value.createdAt === "number" &&
        (value.kind === "3d" || value.kind === "video") &&
        now - value.createdAt < RECEIPT_TTL_MS
      ) {
        cleaned[key] = {
          key,
          kind: value.kind,
          ...(typeof value.remoteJobId === "string" ? { remoteJobId: value.remoteJobId } : {}),
          ...(typeof value.idempotencyKey === "string" ? { idempotencyKey: value.idempotencyKey } : {}),
          model: value.model,
          createdAt: value.createdAt,
        };
      }
    }
    return { version: 1, receipts: cleaned };
  }).value;
}

function writeReceipts(home: string, state: StoredReceipts): void {
  const entries = Object.entries(state.receipts)
    .sort(([, a], [, b]) => b.createdAt - a.createdAt)
    .slice(0, MAX_RECEIPTS);
  writeStored(path.join(home, RECEIPTS_FILE), { version: 1, receipts: Object.fromEntries(entries) }, 0o600);
}

export function findReceipt(home: string, key: string): GenerationReceipt | undefined {
  return readReceipts(home).receipts[key];
}

export function saveReceipt(home: string, receipt: GenerationReceipt): void {
  const state = readReceipts(home);
  state.receipts[receipt.key] = receipt;
  writeReceipts(home, state);
}

export function deleteReceipt(home: string, key: string): void {
  const state = readReceipts(home);
  if (!(key in state.receipts)) return;
  delete state.receipts[key];
  writeReceipts(home, state);
}
