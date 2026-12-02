import { fileURLToPath } from "./utils";

/**
 * A single cached resolution: the resulting URL together with every file system
 * path that was consulted while producing it. Tracking the consulted paths lets
 * {@link invalidateResolveCache} remove only the entries affected by a change.
 */
export interface ResolveCacheEntry {
  value: string;
  dependencies: string[];
}

export interface ResolveCache {
  /**
   * Maps a fully qualified cache key to the in-flight or settled entry.
   *
   * A promise stored in the map represents an in-flight resolution: concurrent
   * async callers with the same arguments share it instead of recomputing.
   * Settled entries are unwrapped to {@link ResolveCacheEntry} so sync and async
   * callers observe the exact same result.
   */
  readonly entries: Map<string, ResolveCacheEntry | Promise<ResolveCacheEntry>>;
}

/**
 * Shared global resolve cache used by {@link resolveSync} and {@link resolve}.
 * It lives on `globalThis` so multiple copies of mlly share one cache instance.
 */
const globalResolveCache: ResolveCache =
  (globalThis as any)["__MLLY_RESOLVE_CACHE__"] ||
  ((globalThis as any)["__MLLY_RESOLVE_CACHE__"] = {
    entries: new Map(),
  });

/**
 * Returns the shared global resolve cache.
 */
export function getResolveCache(): ResolveCache {
  return globalResolveCache;
}

/**
 * Removes every entry from the resolve cache, including in-flight results.
 *
 * After this call no previously cached entry can be observed again; the next
 * resolution with the same arguments is recomputed from scratch.
 */
export function clearResolveCache(
  cache: ResolveCache = globalResolveCache,
): void {
  cache.entries.clear();
}

/**
 * Drops the cache entries that depend on any of the given file system paths.
 *
 * A changed file only invalidates the resolutions that actually consulted it;
 * unrelated entries stay cached. In-flight results matching a changed path are
 * removed as well, so concurrent callers never observe a stale resolution.
 *
 * @param {(string | URL)[]} paths - The files or directories that changed.
 * @param {ResolveCache} [cache] - The cache to invalidate (defaults to the global one).
 * @returns {number} The number of entries that were removed.
 */
export function invalidateResolveCache(
  paths: (string | URL)[],
  cache: ResolveCache = globalResolveCache,
): number {
  if (paths.length === 0) {
    return 0;
  }
  const changedPaths = paths.map((path) => fileURLToPath(path));
  let removed = 0;
  for (const [key, entry] of cache.entries) {
    if (entry instanceof Promise) {
      // In-flight results are removed when their (already determined)
      // dependencies touch a changed path; the settlement callbacks no-op
      // once the key no longer holds this promise.
      entry.then((settled) => {
        if (
          _dependsOnPaths(settled.dependencies, changedPaths) &&
          cache.entries.get(key) === entry
        ) {
          cache.entries.delete(key);
        }
      });
      continue;
    }
    const { dependencies } = entry;
    if (_dependsOnPaths(dependencies, changedPaths)) {
      cache.entries.delete(key);
      removed++;
    }
  }
  return removed;
}

function _dependsOnPaths(
  dependencies: string[] | undefined,
  changedPaths: string[],
): boolean {
  return (
    dependencies?.some((dependency) =>
      changedPaths.some(
        (changedPath) =>
          dependency === changedPath ||
          dependency.startsWith(changedPath + "/"),
      ),
    ) ?? false
  );
}

/**
 * Builds a collision-free cache key from every argument that can influence a
 * resolution: the id, the base url(s), the conditions and the extensions.
 *
 * Each segment is prefixed with its length so values can never bleed into each
 * other, and arrays are serialised with their length and ordered contents.
 */
export function createResolveCacheKey(
  id: string,
  options: {
    url?: string | URL | (string | URL)[];
    conditions?: string[];
    extensions?: string[];
  } = {},
): string {
  let urlList: (string | URL)[];
  if (Array.isArray(options.url)) {
    urlList = options.url;
  } else if (options.url) {
    urlList = [options.url];
  } else {
    urlList = [];
  }
  const urls = urlList.map((url) => url.toString());
  return (
    _encodeSegment(id) +
    _encodeList(urls) +
    _encodeList(
      options.conditions ? [...options.conditions].sort() : undefined,
    ) +
    _encodeList(options.extensions)
  );
}

/**
 * Reads a settled entry for the given key, or `undefined` on a miss.
 * In-flight promises are only visible to async callers.
 */
export function getResolveCacheEntry(
  key: string,
  cache: ResolveCache = globalResolveCache,
): ResolveCacheEntry | undefined {
  const entry = cache.entries.get(key);
  return entry instanceof Promise ? undefined : entry;
}

/**
 * Reads an in-flight resolution for the given key so concurrent async callers
 * can share the same promise.
 */
export function getResolveCachePromise(
  key: string,
  cache: ResolveCache = globalResolveCache,
): Promise<ResolveCacheEntry> | undefined {
  const entry = cache.entries.get(key);
  return entry instanceof Promise ? entry : undefined;
}

/**
 * Stores an in-flight resolution promise under the given key. When the promise
 * settles it is replaced by its entry, making the result available to both sync
 * and async callers. A rejection deletes the key so the failure is not memoised.
 */
export function setResolveCachePromise(
  key: string,
  promise: Promise<ResolveCacheEntry>,
  cache: ResolveCache = globalResolveCache,
): Promise<ResolveCacheEntry> {
  cache.entries.set(key, promise);
  promise.then(
    (entry) => {
      if (cache.entries.get(key) === promise) {
        cache.entries.set(key, entry);
      }
    },
    (error) => {
      if (cache.entries.get(key) === promise) {
        cache.entries.delete(key);
      }
      throw error;
    },
  );
  return promise;
}

/**
 * Stores a settled resolution entry under the given key.
 */
export function setResolveCacheEntry(
  key: string,
  entry: ResolveCacheEntry,
  cache: ResolveCache = globalResolveCache,
): void {
  cache.entries.set(key, entry);
}

function _encodeSegment(value: string | undefined): string {
  return value === undefined ? "-" : `${value.length}:${value}`;
}

function _encodeList(values: readonly string[] | undefined): string {
  if (!values) {
    return "-";
  }
  return (
    `${values.length}:` + values.map((value) => _encodeSegment(value)).join(",")
  );
}
