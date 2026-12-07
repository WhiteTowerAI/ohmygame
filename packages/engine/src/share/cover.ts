// A shared game's picture in the community and in link previews: the project's cover (`ohmygame.json`'s `cover`,
// else the latest playtest's last screenshot), put where the cloud looks for it in the upload. The cloud serves it as
// WebP, so other formats are drawn again as WebP in the headless browser playtests use; no image library is needed.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { chosenCover } from "../project/paths.ts";
import { latestShot } from "../project/registry.ts";
import { launchBrowser } from "../preview/browser.ts";

/** Where the cloud reads a shared game's cover (its PUBLISH_GAME_COVER_PATH). */
export const COVER_PATH = "__ohmygame/cover.webp";
/** Wider than this is drawn smaller; a card and a link preview need no more. */
const MAX_WIDTH = 1280;
/** The largest cover sent, as the old app's covers. */
const MAX_BYTES = 5 * 1024 * 1024;

/** The picture a share of `root` would use, if it has one. */
export async function shareCover(root: string): Promise<string | undefined> {
  return (await chosenCover(root)) ?? (await latestShot(root));
}

/** Whether a file starts as WebP does. */
const isWebp = (bytes: Buffer) => bytes.length > 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";

/** `file` as WebP for the upload; undefined when it can't be read or drawn (sharing goes on without it). */
export async function coverWebp(file: string, signal?: AbortSignal): Promise<Buffer | undefined> {
  const bytes = await readFile(file).catch(() => undefined);
  if (!bytes) return undefined;
  if (isWebp(bytes) && bytes.length <= MAX_BYTES) return bytes;
  const type = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }[path.extname(file).toLowerCase()];
  if (!type) return undefined;
  const browser = await launchBrowser().catch(() => undefined);
  if (!browser) return undefined;
  const close = () => void browser.close().catch(() => {});
  signal?.addEventListener("abort", close, { once: true });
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
    return webp && isWebp(webp) ? webp : undefined;
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", close);
    close();
  }
}
