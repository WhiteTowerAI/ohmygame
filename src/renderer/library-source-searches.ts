import type {
  LibrarySourceItem,
  LibrarySourceResults,
  LibrarySourceSearchRequest,
} from "../shared/contracts.js";
import { searchLibrarySource } from "./api.js";

/** How long a browse of a source is shown again when its manifest doesn't say (`cacheSeconds`). */
export const SOURCE_CACHE_SECONDS = 10 * 60;
/** The browses kept, most recently used last; results may carry sounds, so not many. */
export const SOURCE_BROWSES_KEPT = 20;

/** A browse of a plugin's source, with every page loaded so far. */
export interface SourceBrowse {
  items: LibrarySourceItem[];
  next?: string | undefined;
  /** When it is asked for again. */
  expires: number;
  /** Where the page was scrolled when the tab was left. */
  scrollTop?: number;
}

/** A search of a source, in the project whose Assets shows it. */
type SourceSearch = Omit<LibrarySourceSearchRequest, "cursor"> & { projectId: string };

// For this session of the page, a source's browse (no search words, by kind)
// comes back when its tab does, or the Library page, instead of asking the
// plugin again, which may count requests against a limit or make
// new results. A search with words always asks. Only what was shown is kept,
// never written anywhere.
const browses = new Map<string, SourceBrowse>();
const searching = new Map<string, Promise<LibrarySourceResults>>();

// All three maps start their keys with the owning project and source.
const searchKey = ({ projectId, source, media, collection, query }: SourceSearch) =>
  JSON.stringify([projectId, source, media ?? null, collection ?? null, query]);
const isBrowse = (request: SourceSearch) => request.query === "";

/** A browse shown before and not yet stale; never a search with words. */
export function cachedSourceBrowse(
  request: SourceSearch,
  now = Date.now(),
): SourceBrowse | undefined {
  if (!isBrowse(request)) return undefined;
  const key = searchKey(request);
  const browse = browses.get(key);
  if (!browse) return undefined;
  browses.delete(key);
  if (now >= browse.expires) return undefined;
  browses.set(key, browse);
  return browse;
}

/**
 * The first page of a search, from the plugin; a browse is kept for
 * `cacheSeconds`. A tab left while it runs doesn't stop it, and one that asks
 * the same meanwhile waits for the same request.
 */
export function runSourceSearch(
  request: SourceSearch,
  cacheSeconds = SOURCE_CACHE_SECONDS,
): Promise<LibrarySourceResults> {
  const key = searchKey(request);
  const running = searching.get(key);
  if (running) return running;
  const { projectId, ...asked } = request;
  const search = searchLibrarySource(projectId, asked)
    .then((results) => {
      if (searching.get(key) === search && isBrowse(request) && cacheSeconds > 0)
        keep(key, {
          items: results.items,
          next: results.next,
          expires: Date.now() + cacheSeconds * 1000,
        });
      return results;
    })
    .finally(() => { if (searching.get(key) === search) searching.delete(key); });
  searching.set(key, search);
  return search;
}

/** Adds a later page's results, or the scroll position, to a kept browse. */
export function updateSourceBrowse(
  request: SourceSearch,
  change: Partial<Omit<SourceBrowse, "expires">>,
): void {
  if (!isBrowse(request)) return;
  const key = searchKey(request);
  const browse = browses.get(key);
  if (browse) browses.set(key, { ...browse, ...change });
}

/** Drops this project's browses, pending searches and filters when their source goes away. */
export function forgetSourceSearches(projectId: string, keep: (source: string) => boolean): void {
  for (const map of [browses, searching, sourceMedia]) {
    for (const key of map.keys()) {
      const [project, source] = JSON.parse(key) as [string, string];
      if (project === projectId && !keep(source)) map.delete(key);
    }
  }
}

/** The kind of media or collection last chosen in the project's source tab. */
export const sourceMedia = new Map<string, string>();
export const sourceMediaKey = (projectId: string, source: string) => JSON.stringify([projectId, source]);

function keep(key: string, browse: SourceBrowse): void {
  browses.delete(key);
  browses.set(key, browse);
  for (const oldest of browses.keys()) {
    if (browses.size <= SOURCE_BROWSES_KEPT) break;
    browses.delete(oldest);
  }
}
