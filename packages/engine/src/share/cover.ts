// A shared game's picture in the community and in link previews: the project's cover (`ohmygame.json`'s `cover`,
// else the latest playtest's last screenshot), put where the cloud looks for it in the upload. The cloud serves it as
// WebP, so other formats are drawn again as WebP in the headless browser playtests use; no image library is needed.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { imageMime } from "../image/picture.ts";
import { chosenCover } from "../project/paths.ts";
import { latestShot } from "../project/registry.ts";
import { closeBrowser, findBrowser, launchBrowser } from "../preview/browser.ts";
import { legacyShareCover } from "./legacy.ts";
import { stripImageMetadata } from "./media.ts";

/** Where the cloud reads a shared game's cover (its PUBLISH_GAME_COVER_PATH). */
export const COVER_PATH = "__ohmygame/cover.webp";
/** Wider than this is drawn smaller; a card and a link preview need no more. */
const MAX_WIDTH = 1280;
/** The largest cover sent, as the old app's covers. */
const MAX_BYTES = 5 * 1024 * 1024;
const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export interface CoverConversion {
  webp?: Buffer;
  /** Present when the cover could not be converted to WebP and sharing proceeds without it. */
  warning?: string;
}

/** The picture a share of `root` would use, if it has one (falling back to beta.5 `.ohmygame/` WebP covers). */
export async function shareCover(root: string): Promise<string | undefined> {
  return (await chosenCover(root)) ?? (await latestShot(root)) ?? (await legacyShareCover(root));
}

/** Whether a file starts as WebP does. */
const isWebp = (bytes: Buffer) => bytes.length > 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";

function hasChromium(): boolean {
  const found = findBrowser();
  return Boolean(found && existsSync(found.path));
}

function browserRequiredWarning(name: string, preview: boolean): string {
  return preview
    ? `Cover ${name} needs Google Chrome or Microsoft Edge to convert to WebP (or save the cover as .webp); without one, the game will be shared without a cover.`
    : `Cover ${name} was skipped: converting it to WebP requires Google Chrome or Microsoft Edge (or save the cover as .webp).`;
}

/**
 * Checks whether `file` can be packaged as WebP without launching a browser; returns a warning when conversion needs
 * Chrome/Edge that isn't available or the cover can't be read/used.
 */
export async function previewCoverWarning(file: string, label = path.basename(file)): Promise<string | undefined> {
  const bytes = await readFile(file).catch(() => undefined);
  if (!bytes) return `Cover ${label} could not be read; the game will be shared without a cover.`;
  if (isWebp(bytes)) {
    const stripped = stripImageMetadata(bytes, ".webp");
    if (stripped.byteLength <= MAX_BYTES) return undefined;
  }
  const type = imageMime(bytes) ?? MIME_TYPES[path.extname(file).toLowerCase()];
  if (!type) return `Cover ${label} is not a supported image format; save it as .webp, .png, or .jpg.`;
  if (!hasChromium()) return browserRequiredWarning(label, true);
  return undefined;
}

/**
 * Downloads an existing public cover WebP (such as `game.coverUrl` in the assets bucket) so background build
 * reconciliation can preserve the live cover without launching headless Chrome.
 */
export async function fetchExistingCoverWebp(
  url: string | undefined,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  if (!url || signal?.aborted) return undefined;
  try {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetcher(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) return undefined;
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > MAX_BYTES) return undefined;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!isWebp(bytes)) return undefined;
    const stripped = stripImageMetadata(bytes, ".webp");
    const clean = stripped === bytes ? bytes : Buffer.from(stripped.buffer, stripped.byteOffset, stripped.byteLength);
    return clean.length <= MAX_BYTES ? clean : undefined;
  } catch {
    return undefined;
  }
}

/** `file` as WebP for the upload (with metadata stripped); returns a warning when it can't be read or drawn (sharing goes on without it). */
export async function coverWebp(
  file: string,
  signal?: AbortSignal,
  label = path.basename(file),
  options: { allowBrowser?: boolean } = {},
): Promise<CoverConversion> {
  if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
  const bytes = await readFile(file).catch(() => undefined);
  if (!bytes) return { warning: `Cover ${label} could not be read; shared without a cover.` };
  if (isWebp(bytes)) {
    const stripped = stripImageMetadata(bytes, ".webp");
    const clean = stripped === bytes ? bytes : Buffer.from(stripped.buffer, stripped.byteOffset, stripped.byteLength);
    if (clean.length <= MAX_BYTES) return { webp: clean };
  }
  const type = imageMime(bytes) ?? MIME_TYPES[path.extname(file).toLowerCase()];
  if (!type) return { warning: `Cover ${label} is not a supported image format; save it as .webp, .png, or .jpg.` };
  if (options.allowBrowser === false || !hasChromium()) return { warning: browserRequiredWarning(label, false) };
  const browser = await launchBrowser().catch(() => undefined);
  if (signal?.aborted) {
    if (browser) await closeBrowser(browser);
    throw new EngineError("cancelled", "Cancelled.");
  }
  if (!browser) return { warning: browserRequiredWarning(label, false) };
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= closeBrowser(browser));
  const onAbort = () => void stop();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const page = await browser.newPage();
    // Runs in the page (the engine has no DOM types), so it's given as text.
    const args = JSON.stringify({ url: `data:${type};base64,${bytes.toString("base64")}`, width: MAX_WIDTH, max: MAX_BYTES });
    const encoded = (await page.evaluate(`(async ({ url, width, max }) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(1, width / image.naturalWidth);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.86, 0.7, 0.5]) {
        const data = canvas.toDataURL("image/webp", quality);
        if (data.startsWith("data:image/webp") && (data.length * 3) / 4 <= max) return data.slice(data.indexOf(",") + 1);
      }
      return undefined;
    })(${args})`)) as string | undefined;
    const webp = encoded ? Buffer.from(encoded, "base64") : undefined;
    if (webp && isWebp(webp)) {
      const stripped = stripImageMetadata(webp, ".webp");
      return { webp: stripped === webp ? webp : Buffer.from(stripped.buffer, stripped.byteOffset, stripped.byteLength) };
    }
    return { warning: `Cover ${label} could not be converted to WebP; shared without a cover.` };
  } catch {
    if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
    return { warning: `Cover ${label} could not be converted to WebP; shared without a cover.` };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await stop();
  }
}
