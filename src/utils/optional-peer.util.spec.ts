import {
  canLookUpPeers,
  loadAsResolvedBy,
  loadOptionalPeer,
} from "./optional-peer.util.js";

describe("loadOptionalPeer", () => {
  it("reports a package that is not installed", () => {
    const result = loadOptionalPeer("@nestjs/definitely-not-a-real-package");

    expect(result).toEqual({ installed: false });
  });

  it("loads an installed package", () => {
    const result = loadOptionalPeer<typeof import("rxjs")>("rxjs");

    expect(result.installed).toBe(true);
    expect(result.installed && result.module?.Subscription).toEqual(
      expect.any(Function),
    );
  });

  it("loads a subpath an exports map hides", () => {
    // @nestjs/schedule ships an exports map that refuses this subpath, and
    // does not re-export the explorer from its entry point.
    const result = loadOptionalPeer<{ ScheduleExplorer?: unknown }>(
      "@nestjs/schedule",
      "@nestjs/schedule/dist/schedule.explorer.js",
    );

    expect(result.installed).toBe(true);
    expect(result.installed && result.module?.ScheduleExplorer).toEqual(
      expect.any(Function),
    );
  });

  it("keeps 'installed but unloadable' apart from 'not installed'", () => {
    const result = loadOptionalPeer(
      "rxjs",
      "rxjs/dist/no-such-file-anywhere.js",
    );

    expect(result.installed).toBe(true);
    expect(result.installed && result.module).toBeUndefined();
    expect(result.installed && result.error).toBeDefined();
  });
});

describe("canLookUpPeers", () => {
  afterEach(() => {
    vi.doUnmock("module");
    vi.resetModules();
  });

  it("answers true where packages resolve", () => {
    expect(canLookUpPeers()).toBe(true);
  });

  it("answers false where every lookup throws, as in an rspack bundle", async () => {
    // What rspack leaves of `createRequire(import.meta.url)`: a function that
    // throws for any name, and a `resolve` that is the same function.
    const stub = (name: string) => {
      throw Object.assign(new Error(`Cannot find module '${name}'`), {
        code: "MODULE_NOT_FOUND",
      });
    };
    vi.resetModules();
    vi.doMock("module", () => ({
      createRequire: () => Object.assign(stub, { resolve: stub }),
    }));
    const bundled = await import("./optional-peer.util.js");

    expect(bundled.canLookUpPeers()).toBe(false);
    // The answer the integrations get, for a package that is installed here.
    expect(bundled.loadOptionalPeer("rxjs")).toEqual({ installed: false });
  });
});

describe("loadAsResolvedBy", () => {
  it("loads a module the way another installed package resolves it", () => {
    const viaMongoose = loadAsResolvedBy<{ version: string }>(
      "mongoose",
      "mongodb/package.json",
    );

    // Whichever copy Mongoose runs on - here the hoisted one, in an
    // application with an older direct dependency a nested one.
    expect(viaMongoose?.version).toEqual(expect.any(String));
  });

  it("answers undefined for a package that is not installed, or a path it cannot resolve", () => {
    expect(loadAsResolvedBy("not-a-real-orm", "mongodb")).toBeUndefined();
    expect(loadAsResolvedBy("mongoose", "mongodb/nope.js")).toBeUndefined();
  });
});
