import {
  createContext,
  createElement,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { ImagePreviews } from "./image-preview.js";

/** One gallery owns its compressed thumbnails. Only visible subscribers hold object URLs. */
export class AssetThumbnailCache {
  readonly previews = new ImagePreviews();
  readonly #blobs = new Map<string, Blob>();
  readonly #waiting = new Set<() => void>();
  #active = 0;
  #bytes = 0;

  async read(
    key: string,
    signal: AbortSignal,
    load: () => Promise<Blob>,
  ): Promise<Blob> {
    signal.throwIfAborted();
    const cached = this.#blobs.get(key);
    if (cached) {
      this.#blobs.delete(key);
      this.#blobs.set(key, cached);
      return cached;
    }

    if (this.#active < 4) this.#active++;
    else {
      await new Promise<void>((resolve, reject) => {
        const enter = () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.#waiting.delete(enter);
          reject(signal.reason);
        };
        this.#waiting.add(enter);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      const blob = await load();
      signal.throwIfAborted();
      // A large original can be returned for an animated/unsupported image.
      if (blob.size > 0 && blob.size <= 256 * 1024 && !this.#blobs.has(key)) {
        this.#blobs.set(key, blob);
        this.#bytes += blob.size;
        while (this.#bytes > 4 * 1024 * 1024 || this.#blobs.size > 96) {
          const oldest = this.#blobs.keys().next().value!;
          this.#bytes -= this.#blobs.get(oldest)!.size;
          this.#blobs.delete(oldest);
        }
      }
      return blob;
    } finally {
      const next = this.#waiting.values().next().value;
      if (next) {
        this.#waiting.delete(next);
        next();
      } else this.#active--;
    }
  }
}

const Thumbnails = createContext<AssetThumbnailCache | undefined>(undefined);
export function AssetThumbnailProvider({ children }: { children: ReactNode }) {
  const [cache] = useState(() => new AssetThumbnailCache());
  return createElement(Thumbnails.Provider, { value: cache }, children);
}
export function useAssetThumbnailCache() {
  const shared = useContext(Thumbnails);
  const [cache] = useState(() => shared ?? new AssetThumbnailCache());
  return shared ?? cache;
}
