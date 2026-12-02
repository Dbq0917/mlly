import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearResolveCache,
  createResolveCacheKey,
  getResolveCache,
  invalidateResolveCache,
  resolve,
  resolveSync,
} from "../src";

const { mockedResolve, mockedState } = vi.hoisted(() => ({
  mockedResolve: vi.fn(),
  mockedState: { useMockResult: false, result: "file:///mock/entry.mjs" },
}));

vi.mock("import-meta-resolve", async (importOriginal) => {
  const actual = await importOriginal<typeof import("import-meta-resolve")>();
  return {
    ...actual,
    moduleResolve: (...args: Parameters<typeof actual.moduleResolve>) => {
      mockedResolve(...args);
      if (mockedState.useMockResult) {
        return new URL(mockedState.result);
      }
      return actual.moduleResolve(...args);
    },
  };
});

const fixtureUrl = () => import.meta.url;

describe("resolve cache", () => {
  beforeEach(() => {
    clearResolveCache();
    mockedResolve.mockClear();
    mockedState.useMockResult = false;
  });

  afterEach(() => {
    clearResolveCache();
  });

  it("reuses the cached result for identical arguments", async () => {
    const options = { url: fixtureUrl() };

    const first = resolveSync("./fixture/foo", options);
    const second = resolveSync("./fixture/foo", options);

    expect(second).toBe(first);
    expect(existsSync(new URL(second))).toBe(true);

    const callsAfterSyncResolve = mockedResolve.mock.calls.length;
    expect(callsAfterSyncResolve).toBeGreaterThan(0);

    // One entry, shared by sync and async callers
    expect(getResolveCache().entries.size).toBe(1);

    const third = await resolve("./fixture/foo", options);
    expect(third).toBe(first);
    expect(mockedResolve.mock.calls.length).toBe(callsAfterSyncResolve);
  });

  it("computes separate entries when conditions or extensions differ", () => {
    const baseOptions = { url: fixtureUrl() };

    resolveSync("./fixture/foo", baseOptions);
    resolveSync("./fixture/foo", { ...baseOptions, conditions: ["node"] });
    resolveSync("./fixture/foo", {
      ...baseOptions,
      extensions: [".mjs", ".js"],
    });

    expect(getResolveCache().entries.size).toBe(3);

    const defaultKey = createResolveCacheKey("./fixture/foo", baseOptions);
    const conditionsKey = createResolveCacheKey("./fixture/foo", {
      ...baseOptions,
      conditions: ["node"],
    });
    const extensionsKey = createResolveCacheKey("./fixture/foo", {
      ...baseOptions,
      extensions: [".mjs", ".js"],
    });
    expect(new Set([defaultKey, conditionsKey, extensionsKey]).size).toBe(3);
  });

  it("shares one in-flight result between concurrent async resolutions", async () => {
    const options = { url: fixtureUrl() };

    const [first, second] = await Promise.all([
      resolve("./fixture/foo", options),
      resolve("./fixture/foo", options),
    ]);

    expect(second).toBe(first);
    expect(getResolveCache().entries.size).toBe(1);

    // A later sync call reads the same settled entry without recomputing
    const calls = mockedResolve.mock.calls.length;
    expect(resolveSync("./fixture/foo", options)).toBe(first);
    expect(mockedResolve.mock.calls.length).toBe(calls);
  });

  it("rebuilds the entry after value-based invalidation", () => {
    const options = { url: fixtureUrl() };
    const oldEntry = "file:///project/node_modules/cached-pkg/old.mjs";
    const newEntry = "file:///project/node_modules/cached-pkg/new.mjs";

    // Fully simulate the underlying resolver so the test only exercises the
    // mlly cache layer: it returns the old entry until the simulated change,
    // then the new one.
    mockedState.useMockResult = true;
    mockedState.result = oldEntry;

    const firstResolved = resolveSync("cached-pkg", options);
    expect(firstResolved).toBe(oldEntry);
    expect(getResolveCache().entries.size).toBe(1);

    // A second call keeps serving the stale entry without recomputing
    expect(resolveSync("cached-pkg", options)).toBe(firstResolved);

    // Simulate the file system change
    mockedState.result = newEntry;

    // Invalidating the removed entry drops only the related cache entry
    const removed = invalidateResolveCache([oldEntry]);
    expect(removed).toBe(1);
    expect(getResolveCache().entries.size).toBe(0);

    const rebuilt = resolveSync("cached-pkg", options);
    expect(rebuilt).toBe(newEntry);
    expect(rebuilt).not.toBe(firstResolved);
    expect(getResolveCache().entries.size).toBe(1);

    // Unrelated changes leave surviving entries untouched
    expect(invalidateResolveCache(["file:///project/src/other.js"])).toBe(0);
    expect(getResolveCache().entries.size).toBe(1);

    // Clearing the cache drops every remaining entry
    clearResolveCache();
    expect(getResolveCache().entries.size).toBe(0);
  });
});
