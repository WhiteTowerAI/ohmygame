import { Worker } from "node:worker_threads";
import type { PixelArtCheckBatch, PixelArtCheckExpectations } from "../shared/pixel-art-check.js";
import type { PixelImage } from "./pixel-art-grid.js";

/**
 * Runs the pixel art fixer's grid work and the pixel art check's measurements
 * on one worker thread. On a 1024-pixel image they take about 100 ms of plain
 * JavaScript, which on the daemon's main thread would hold up every other
 * request. Decoding and encoding stay on the main thread with sharp, which
 * already works off it. Images and results move between the threads without
 * a second copy.
 *
 * The worker starts on first use, does not keep the daemon alive while it has
 * nothing to do, and stops after a minute without work. If it fails, its
 * pending jobs fail and the next job starts a new one.
 */

export type PixelArtJob =
  | { kind: "fix"; image: PixelImage }
  | { kind: "measure"; images: PixelImage[]; expected: PixelArtCheckExpectations };

export type PixelArtReply =
  | { id: number; result: unknown }
  | { id: number; error: string };

const IDLE_MS = 60_000;

interface Thread {
  worker: Worker;
  /** This worker's jobs: a worker that fails rejects only its own. */
  pending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  idle?: NodeJS.Timeout;
}

let current: Thread | undefined;
let nextId = 0;

/**
 * A copy of a decoded image in a buffer of its own, which a job then moves to
 * the worker without copying it again. sharp's buffers cannot be moved, and
 * copying each image as it is decoded lets sharp's buffer go at once.
 */
export function movable(image: PixelImage): PixelImage {
  return { data: new Uint8Array(image.data), width: image.width, height: image.height };
}

/** `fixPixelGrid` on the worker thread. The image, from `movable`, is moved there. */
export function fixPixelGridInWorker(image: PixelImage): Promise<PixelImage | undefined> {
  return run({ kind: "fix", image }, [image.data.buffer as ArrayBuffer]) as Promise<PixelImage | undefined>;
}

/** `measurePixelArt` on the worker thread. The images, from `movable`, are moved there. */
export function measurePixelArtInWorker(images: PixelImage[], expected: PixelArtCheckExpectations): Promise<PixelArtCheckBatch> {
  return run({ kind: "measure", images, expected }, images.map((image) => image.data.buffer as ArrayBuffer)) as Promise<PixelArtCheckBatch>;
}

/** Stops the worker at once; its pending jobs fail and the next job starts a new one. */
export async function stopPixelArtWorker(): Promise<void> {
  const thread = current;
  current = undefined;
  await thread?.worker.terminate();
}

function run(job: PixelArtJob, transfer: ArrayBuffer[]): Promise<unknown> {
  const thread = (current ??= startThread());
  clearTimeout(thread.idle);
  thread.worker.ref();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    thread.pending.set(id, { resolve, reject });
    try {
      thread.worker.postMessage({ id, job }, transfer);
    } catch (error) {
      thread.pending.delete(id);
      settled(thread);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function startThread(): Thread {
  const thread: Thread = { worker: createWorker(), pending: new Map() };
  thread.worker.unref();
  thread.worker.on("message", (reply: PixelArtReply) => {
    const job = thread.pending.get(reply.id);
    if (!job) return;
    thread.pending.delete(reply.id);
    if ("error" in reply) job.reject(new Error(reply.error));
    else job.resolve(reply.result);
    settled(thread);
  });
  const fail = (error: Error) => {
    if (current === thread) current = undefined;
    clearTimeout(thread.idle);
    const jobs = [...thread.pending.values()];
    thread.pending.clear();
    for (const job of jobs) job.reject(error);
  };
  thread.worker.on("error", fail);
  thread.worker.on("messageerror", fail);
  thread.worker.on("exit", (code) => fail(new Error(`Pixel art worker stopped (exit code ${code})`)));
  return thread;
}

/** After a job ends: let the daemon exit while the worker is idle, and stop it once idle for a while. */
function settled(thread: Thread): void {
  if (thread.pending.size || current !== thread) return;
  thread.worker.unref();
  clearTimeout(thread.idle);
  thread.idle = setTimeout(() => {
    if (current !== thread || thread.pending.size) return;
    current = undefined;
    void thread.worker.terminate();
  }, IDLE_MS);
  thread.idle.unref();
}

function createWorker(): Worker {
  if (!import.meta.url.endsWith(".ts")) return new Worker(new URL("./pixel-art-worker.js", import.meta.url));
  // From the TypeScript sources: the development daemon under tsx, or tests under Bun.
  const entry = new URL("./pixel-art-worker.ts", import.meta.url);
  if (process.versions.bun) return new Worker(entry);
  // On Node 22, tsx's hooks from `--import tsx` do not reach worker threads,
  // so the worker registers them before loading its entry.
  const tsx = import.meta.resolve("tsx/esm/api");
  return new Worker(
    `import(${JSON.stringify(tsx)}).then(({ register }) => { register(); return import(${JSON.stringify(entry.href)}); });`,
    { eval: true },
  );
}
