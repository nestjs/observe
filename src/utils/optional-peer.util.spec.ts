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

describe("usePassedPackages", () => {
  const connection = { Connection: class {} };
  let peers: typeof import("./optional-peer.util.js");

  beforeEach(async () => {
    vi.resetModules();
    peers = await import("./optional-peer.util.js");
  });

  it("has a passed package found, with or without the extension", () => {
    const file = "mongodb/lib/cmap/connection";
    peers.usePassedPackages({ [file]: connection });

    for (const specifier of [file, `${file}.js`]) {
      expect(peers.loadOptionalPeer("mongodb", specifier)).toEqual({
        installed: true,
        module: connection,
      });
    }
  });

  it("reads what `import * as` makes of a CommonJS file", () => {
    class Queue {}
    peers.usePassedPackages({ bull: { default: Queue } as object });

    expect(peers.loadOptionalPeer("bull")).toEqual({
      installed: true,
      module: Queue,
    });
  });

  it("names the file that is missing when another of the package was passed", () => {
    peers.usePassedPackages({ "bundled/lib/one": connection } as object);

    expect(peers.loadOptionalPeer("bundled", "bundled/lib/two.js")).toEqual({
      installed: true,
      module: undefined,
      error: new Error(
        '"bundled/lib/two" is not in the "packages" passed to ObserveModule',
      ),
    });
    expect(peers.loadOptionalPeer("bundled-other")).toEqual({
      installed: false,
    });
  });

  it("looks up what was not passed as before", () => {
    peers.usePassedPackages({ pg: undefined });
    peers.usePassedPackages();

    expect(peers.hasPassedPackages()).toBe(false);
    expect(peers.loadOptionalPeer("pg")).toEqual({
      installed: true,
      module: expect.objectContaining({ Client: expect.any(Function) }),
    });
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
