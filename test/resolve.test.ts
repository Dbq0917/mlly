import { existsSync } from "node:fs";
import { describe, it, expect, vi, afterEach } from "vitest";
import * as importMetaResolve from "import-meta-resolve";
import { resolve, resolveSync, resolvePathSync, fileURLToPath } from "../src";
import { parseFilename } from "ufo";

const tests = [
  // Resolve to path
  { input: "ufo", action: "resolves" },
  { input: "./fixture/cjs.mjs", action: "resolves" },
  { input: "./fixture/foo", action: "resolves" },
  // Return same input as-is
  { input: "https://foo.com/a/b.js?a=1", action: "same" },
  // Throw error
  { input: 'script:alert("a")', action: "throws" },
  { input: "/non/existent", action: "throws" },
] as const;

describe("resolveSync", () => {
  for (const test of tests) {
    it(`${test.input} should ${test.action}`, () => {
      switch (test.action) {
        case "resolves": {
          const resolved = resolveSync(test.input, { url: import.meta.url });
          expect(existsSync(fileURLToPath(resolved))).toBe(true);
          break;
        }
        case "same": {
          const resolved = resolveSync(test.input, { url: import.meta.url });
          expect(resolved).toBe(test.input);
          break;
        }
        case "throws": {
          expect(() => resolveSync(test.input)).toThrow();
          break;
        }
      }
    });
  }

  it("follows symlinks", () => {
    const resolved = resolveSync("./fixture/hello.link", {
      url: import.meta.url,
    });
    expect(fileURLToPath(resolved)).match(/fixture\/hello\.mjs$/);

    const resolved2 = resolveSync("./fixture/test.link.txt", {
      url: import.meta.url,
    });
    expect(fileURLToPath(resolved2)).match(/fixture\/test.txt$/);
  });

  it("resolves node built-ints", () => {
    expect(resolveSync("node:fs")).toBe("node:fs");
    expect(resolveSync("fs")).toBe("node:fs");
    expect(resolveSync("node:foo")).toBe("node:foo");
  });
});

describe("resolvePathSync", () => {
  for (const test of tests) {
    it(`${test.input} should ${test.action}`, () => {
      switch (test.action) {
        case "resolves": {
          const resolved = resolvePathSync(test.input, {
            url: import.meta.url,
          });
          expect(existsSync(resolved)).toBe(true);
          break;
        }
        case "same": {
          const resolved = resolvePathSync(test.input, {
            url: import.meta.url,
          });
          expect(resolved).toBe(test.input);
          break;
        }
        case "throws": {
          expect(() => resolvePathSync(test.input)).toThrow();
          break;
        }
      }
    });
  }
});

// https://github.com/unjs/mlly/pull/278
describe("tryModuleResolve", async () => {
  const { mockedResolve } = await vi.hoisted(async () => {
    const importMetaResolve = await vi.importActual<
      Record<string, (...args: unknown[]) => unknown>
    >("import-meta-resolve");
    return {
      mockedResolve: vi.fn((id, url, conditions) => {
        return importMetaResolve.moduleResolve(id, url, conditions);
      }),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should create correct url", () => {
    vi.mock("import-meta-resolve", () => {
      return {
        moduleResolve: mockedResolve,
      };
    });
    expect(() =>
      resolvePathSync("tslib/", {
        url: import.meta.url.replace(
          parseFilename(import.meta.url, { strict: false }) || "",
          "",
        ),
      }),
    ).toThrow();
    expect(mockedResolve).toHaveBeenCalled();
    expect(
      mockedResolve.mock.calls.some((call) => call[0].includes("//")),
    ).toBe(false);
  });
});

describe("resolve error attempts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sync failure records every probe on the error (message and code unchanged)", () => {
    const id = "./this-package-does-not-exist";
    let error: any;
    try {
      resolveSync(id, { url: import.meta.url });
    } catch (error_) {
      error = error_;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("ERR_MODULE_NOT_FOUND");
    expect(error.message).toMatch(
      new RegExp(
        `^Cannot find module ${id.replace(/[./]/g, "\\$&")} imported from `,
      ),
    );
    expect(Array.isArray(error.attempts)).toBe(true);
    expect(error.attempts.length).toBeGreaterThan(0);
    for (const attempt of error.attempts) {
      expect(attempt).toHaveProperty("source");
      expect(attempt).toHaveProperty("candidate");
      expect(typeof attempt.source).toBe("string");
      expect(typeof attempt.candidate).toBe("string");
    }
    // Extension and /index candidates probed for the missing module
    expect(
      error.attempts.some((attempt: any) =>
        attempt.candidate.endsWith("/this-package-does-not-exist.mjs"),
      ),
    ).toBe(true);
    expect(
      error.attempts.some((attempt: any) =>
        attempt.candidate.includes("/this-package-does-not-exist/index.js"),
      ),
    ).toBe(true);
  });

  it("async failure rejects with the same attempts detail", async () => {
    const id = "./this-async-package-does-not-exist";
    const error = await resolve(id, { url: import.meta.url }).then(
      () => {
        throw new Error("expected resolve to reject");
      },
      (error_) => error_,
    );

    expect(error.code).toBe("ERR_MODULE_NOT_FOUND");
    expect(error.message).toContain(`Cannot find module ${id} imported from`);
    expect(Array.isArray(error.attempts)).toBe(true);
    expect(error.attempts.length).toBeGreaterThan(0);
  });

  it("successful resolve does not record probes after the hit and caps retained attempts", () => {
    const moduleResolveSpy = vi.spyOn(importMetaResolve, "moduleResolve");
    moduleResolveSpy.mockClear();

    const resolved = resolveSync("./fixture/hello.mjs", {
      url: import.meta.url,
    });
    expect(existsSync(fileURLToPath(resolved))).toBe(true);

    // The first probe (the id itself) hits, so no extension/index probe runs
    expect(moduleResolveSpy).toHaveBeenCalledTimes(1);
    expect(moduleResolveSpy.mock.calls[0][0]).toBe("./fixture/hello.mjs");

    moduleResolveSpy.mockClear();
    let error: any;
    try {
      resolveSync("./missing-package", {
        // 20 base urls x up to 9 probes each > 100 retained attempts
        url: Array.from({ length: 20 }, (_, index) =>
          new URL(`dir-${index}/entry.js`, import.meta.url).toString(),
        ),
      });
    } catch (error_) {
      error = error_;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error.attempts.length).toBeLessThanOrEqual(100);
    // More probes actually ran than are retained
    expect(moduleResolveSpy.mock.calls.length).toBeGreaterThan(
      error.attempts.length,
    );
  });
});
