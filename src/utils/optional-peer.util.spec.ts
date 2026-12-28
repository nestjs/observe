import {
  BUNDLED_SPECIFIERS,
  canLookUpPeers,
  loadAsResolvedBy,
  loadBundledPeer,
  loadOptionalPeer,
} from "./optional-peer.util.js";

/**
 * Every specifier a bundled application has to reach, as the integrations ask
 * for it. A bundler can only follow a lookup that spells the name out - see
 * `loadBundledPeer` - so an integration added without an entry there is one
 * that goes unrecorded in a bundle, which is what this list catches.
 *
 * `@nestjs/schedule` is listed by its entry point alone: the deep path the
 * versions before 12.0.1 needed is refused by the `exports` map of the ones
 * that no longer need it, and a refused subpath fails the build.
 */
const INSTRUMENTED: ReadonlyArray<readonly [string, string?]> = [
  ["pg"],
  ["mysql2"],
  ["mongodb", "mongodb/lib/cmap/connection"],
  ["mssql", "mssql/lib/tedious/request"],
  ["mssql", "mssql/lib/utils"],
  ["tedious"],
  ["knex", "knex/lib/dialects/mssql"],
  ["bull"],
  ["@nestjs/bullmq"],
  ["bullmq"],
  ["@taskforcesh/bullmq-pro"],
  ["@nestjs/websockets"],
  ["@nestjs/websockets", "@nestjs/websockets/context/ws-context-creator"],
  ["@nestjs/microservices"],
  ["@nestjs/graphql"],
  [
    "@nestjs/graphql",
    "@nestjs/graphql/dist/services/resolvers-explorer.service.js",
  ],
  ["@nestjs/schedule"],
  ["@opentelemetry/api"],
  ["pino"],
  ["@nestjs/core"],
];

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

describe("loadBundledPeer", () => {
  it("has a written-out lookup for every specifier an integration patches", () => {
    // The integrations ask for these, and a bundle can only follow a lookup
    // whose name is written out: one added without an entry here is one that
    // goes unrecorded in a bundled application, which is what this catches.
    const asked = INSTRUMENTED.map(
      ([packageName, deepPath]) => deepPath ?? packageName,
    );

    expect(BUNDLED_SPECIFIERS).toEqual(expect.arrayContaining(asked));
  });

  it("hands back the copy the variable lookup loads", () => {
    // The integrations patch prototypes, so a copy of their own would be a
    // patch nothing runs on.
    for (const [packageName, deepPath] of [
      ["pino"],
      ["mongodb", "mongodb/lib/cmap/connection"],
    ] as ReadonlyArray<readonly [string, string?]>) {
      const specifier = deepPath ?? packageName;
      const loaded = loadOptionalPeer(packageName, specifier);

      expect(loadBundledPeer(specifier), specifier).toBe(
        loaded.installed ? loaded.module : undefined,
      );
    }
  });

  it("answers nothing for a peer the application does not have", () => {
    // Not installed here, and both forms have to keep saying so - the caller
    // reads it as the ordinary case.
    expect(loadBundledPeer("knex/lib/dialects/mssql")).toBeUndefined();
    expect(loadBundledPeer("@taskforcesh/bullmq-pro")).toBeUndefined();
    expect(loadOptionalPeer("knex").installed).toBe(false);
  });

  it("leaves a specifier it does not list to the variable lookup", () => {
    expect(loadBundledPeer("vitest")).toBeUndefined();
    expect(loadOptionalPeer("vitest").installed).toBe(true);
  });

  it("answers nothing where there is nothing to load it from", async () => {
    // A CommonJS build erases `import.meta.url`, and the lookup has nothing to
    // require from: the caller falls back to the variable form.
    vi.resetModules();
    vi.doMock("module", () => ({
      createRequire: () => {
        throw new Error("no import.meta.url");
      },
    }));
    const bundled = await import("./optional-peer.util.js");

    expect(bundled.loadBundledPeer("pg")).toBeUndefined();
    vi.doUnmock("module");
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
