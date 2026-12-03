import { parentPort } from "node:worker_threads";
import { fixPixelGrid } from "./pixel-art-grid.js";
import { measurePixelArt } from "./pixel-art-measure.js";
import type { PixelArtJob, PixelArtReply } from "./pixel-art-thread.js";

/** Worker thread entry for `pixel-art-thread.ts`. */

const port = parentPort!;

port.on("message", ({ id, job }: { id: number; job: PixelArtJob }) => {
  let reply: PixelArtReply;
  const transfer: ArrayBuffer[] = [];
  try {
    if (job.kind === "fix") {
      const result = fixPixelGrid(job.image);
      // A result that owns its whole buffer moves back without a copy.
      if (result && result.data.byteOffset === 0 && result.data.byteLength === result.data.buffer.byteLength)
        transfer.push(result.data.buffer as ArrayBuffer);
      reply = { id, result };
    } else reply = { id, result: measurePixelArt(job.images, job.expected) };
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) };
  }
  port.postMessage(reply, transfer);
});
