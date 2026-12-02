import { open } from "node:fs/promises";
import { sniffImageType } from "./image-format.js";

const EDGE = 320;
const SMALL_ORIGINAL_BYTES = 32 * 1024;

// APNG declares its animation before IDAT. When the prefix ends before either
// chunk, keep the original so an unusually long header cannot hide an animation.
function staticPng(prefix: Buffer): boolean {
  for (let offset = 8; offset + 8 <= prefix.length;) {
    const chunk = prefix.toString("ascii", offset + 4, offset + 8);
    if (chunk === "acTL") return false;
    if (chunk === "IDAT") return true;
    offset += 12 + prefix.readUInt32BE(offset);
  }
  return false;
}

/** Reads only workspace-validated image paths. Other formats retain their original preview. */
export async function workspaceImageThumbnail(
  file: string,
  contentType: string,
  originalBytes: number,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) return;
  const handle = await open(file, "r");
  let prefix: Buffer;
  try {
    const bytes = Buffer.alloc(contentType === "image/png" ? 32 * 1024 : 12);
    const { bytesRead } = await handle.read(bytes);
    prefix = bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  if (
    sniffImageType(prefix) !== contentType ||
    (contentType === "image/png" && !staticPng(prefix))
  )
    return;
  signal.throwIfAborted();
  const { default: sharp } = await import("sharp");
  const image = sharp(file, { limitInputPixels: 64 * 1024 * 1024 });
  try {
    const info = await image.metadata();
    if ((info.pages ?? 1) > 1) return;
    const fitsTile = info.width <= EDGE && info.height <= EDGE;
    if (fitsTile && originalBytes <= SMALL_ORIGINAL_BYTES) return;
    signal.throwIfAborted();
    const thumbnail = await image
      .autoOrient()
      .resize({
        width: EDGE,
        height: EDGE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toBuffer();
    return fitsTile && thumbnail.length >= originalBytes ? undefined : thumbnail;
  } catch {
    // Chromium may still display an image the thumbnail decoder cannot handle.
    signal.throwIfAborted();
    return;
  }
}
