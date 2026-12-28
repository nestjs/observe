import { createRequire } from "module";
import { dirname, join } from "path";

/**
 * What loading an optional peer produced.
 *
 * `installed: false` is the normal case for a service that does not use the
 * feature - not a misconfiguration, and callers should stay silent about it.
 * `installed: true` with no `module` means the package is present but the
 * requested entry could not be loaded; `error` carries the cause so the
 * caller can say something truthful instead of guessing.
 */
export type OptionalPeerResult<T> =
  | { installed: false }
  | { installed: true; module: T | undefined; error?: unknown };

/**
 * Loads an optional peer dependency without a static import, so a service
 * that does not use the feature need not install the package.
 *
 * Synchronous on purpose: every caller patches or subscribes during provider
 * instantiation or `onModuleInit`, strictly before the peer's own lifecycle
 * runs, and a dynamic `import()` would resolve too late. All current peers
 * ship CommonJS, so `require` can load them.
 *
 * The package's presence is probed with `require.resolve(packageName)` before
 * `specifier` (which may be a deep path into the package) is required, so
 * "not installed" is kept apart from "installed but broken or reshaped".
 * `createRequire` itself failing - a CJS bundle that erased `import.meta.url`,
 * say - is treated as "not installed": with no resolver there is nothing to
 * load, and crashing the constructor would defeat the point of the peer being
 * optional.
 *
 * Before any of that, the specifier is looked for under its own written-out
 * name in `loadBundledPeer`, which is the only form a bundler can follow and
 * the only way to reach the copy a bundled application runs on.
 *
 * A deep specifier that an `exports` map refuses (Nest v12 added one to
 * several packages) is retried as an absolute path built from the package's
 * own `package.json` - always exported, and an absolute path is not subject
 * to the map. The file still has to be there, so a genuinely moved or removed
 * entry keeps reporting its own failure.
 */
/** Names a load failure for a log line: the message for an `Error`, `String` otherwise. */
export function describePeerLoadError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The packages this agent patches, each looked up from a name written out in
 * the source rather than handed in as a variable.
 *
 * A bundler can only follow a lookup it can see. rspack replaces a call whose
 * name comes from a variable - the one in `loadOptionalPeer` below - with an
 * empty context that throws for every name, and resolves a name written out in
 * the source to the module in the application's own bundle. An application
 * built with `nest build --bundle-dependencies` therefore read every peer as
 * missing, the ones it runs on included, and its queries, jobs, gateway
 * messages and RPC calls went unrecorded (nestjs/nest#19045).
 *
 * Reading the copy out of the bundle is also what makes the patch work: this
 * agent patches prototypes, so it has to reach the instance the application
 * itself runs. A filesystem lookup, which is all the variable form can do
 * there, would load a second copy of the package and patch nothing. Outside a
 * bundle the same written-out name is resolved by Node, which answers with
 * the copy already in the require cache - again the one the application runs.
 * webpack leaves the call to run time too, so it answers with the copy on
 * disk: an app it bundles keeps the behaviour it had before this list, the
 * startup warning in `canLookUpPeers` included.
 *
 * The `try` is what keeps an optional peer optional: webpack and rspack treat
 * a lookup that sits inside one as a dependency that may be absent, so a
 * package the application does not use neither fails the build nor has to be
 * installed. A specifier missing from this list falls through to the variable
 * lookup, which is all a non-bundled application needs.
 *
 * Only specifiers the package's own `exports` map lets through belong here: a
 * refused subpath is a build error, not an absent package, which `try` cannot
 * soften. That is why `@nestjs/schedule` is here by its entry point alone -
 * `ScheduleExplorer` is exported from it since 12.0.1, and the deep path the
 * older versions needed is refused by the map those versions do not have.
 */
const BUNDLED_LOOKUPS: Readonly<Record<string, () => unknown>> =
  writtenOutLookups();

/**
 * The specifiers `loadBundledPeer` answers: what the integrations ask for, and
 * what the spec holds this list to.
 */
export const BUNDLED_SPECIFIERS: readonly string[] =
  Object.keys(BUNDLED_LOOKUPS);

function writtenOutLookups(): Readonly<Record<string, () => unknown>> {
  try {
    return {
      pg: () => createRequire(import.meta.url)("pg"),
      mysql2: () => createRequire(import.meta.url)("mysql2"),
      "mongodb/lib/cmap/connection": () =>
        createRequire(import.meta.url)("mongodb/lib/cmap/connection"),
      "mssql/lib/tedious/request": () =>
        createRequire(import.meta.url)("mssql/lib/tedious/request"),
      "mssql/lib/utils": () =>
        createRequire(import.meta.url)("mssql/lib/utils"),
      tedious: () => createRequire(import.meta.url)("tedious"),
      "knex/lib/dialects/mssql": () =>
        createRequire(import.meta.url)("knex/lib/dialects/mssql"),
      bull: () => createRequire(import.meta.url)("bull"),
      "@nestjs/bullmq": () => createRequire(import.meta.url)("@nestjs/bullmq"),
      bullmq: () => createRequire(import.meta.url)("bullmq"),
      "@taskforcesh/bullmq-pro": () =>
        createRequire(import.meta.url)("@taskforcesh/bullmq-pro"),
      "@nestjs/websockets": () =>
        createRequire(import.meta.url)("@nestjs/websockets"),
      "@nestjs/websockets/context/ws-context-creator": () =>
        createRequire(import.meta.url)(
          "@nestjs/websockets/context/ws-context-creator",
        ),
      "@nestjs/microservices": () =>
        createRequire(import.meta.url)("@nestjs/microservices"),
      "@nestjs/graphql": () =>
        createRequire(import.meta.url)("@nestjs/graphql"),
      "@nestjs/graphql/dist/services/resolvers-explorer.service.js": () =>
        createRequire(import.meta.url)(
          "@nestjs/graphql/dist/services/resolvers-explorer.service.js",
        ),
      "@nestjs/schedule": () =>
        createRequire(import.meta.url)("@nestjs/schedule"),
      "@opentelemetry/api": () =>
        createRequire(import.meta.url)("@opentelemetry/api"),
      pino: () => createRequire(import.meta.url)("pino"),
      // A required peer, so it is in every application's bundle: what
      // `canLookUpPeers` asks for, to tell a bundle that reaches its own
      // packages from one whose lookups are all broken.
      "@nestjs/core": () => createRequire(import.meta.url)("@nestjs/core"),
    };
  } catch {
    // No `import.meta.url` to require from: a CommonJS build erased it, and
    // every integration falls back to the variable lookup.
    return {};
  }
}

/**
 * The specifier under the name written out in the source, or `undefined` when
 * it is not one of them, is absent, or cannot be loaded here - see
 * `BUNDLED_LOOKUPS`.
 */
export function loadBundledPeer<T>(specifier: string): T | undefined {
  const load = BUNDLED_LOOKUPS[specifier];
  if (load === undefined) {
    return undefined;
  }
  try {
    return load() as T;
  } catch {
    // Not in the bundle, not installed, or shaped differently from what this
    // release expects. `loadOptionalPeer` falls back and decides.
    return undefined;
  }
}

export function loadOptionalPeer<T>(
  packageName: string,
  specifier: string = packageName,
): OptionalPeerResult<T> {
  // The copy the application runs, first: in a bundle that is the only one a
  // patch can reach, and outside one it is the copy Node would hand back
  // anyway - see `loadBundledPeer`.
  const bundled = loadBundledPeer<T>(specifier);
  if (bundled !== undefined) {
    return { installed: true, module: bundled };
  }

  let require: ReturnType<typeof createRequire>;
  try {
    require = createRequire(import.meta.url);
    require.resolve(packageName);
  } catch {
    return { installed: false };
  }
  try {
    return { installed: true, module: require(specifier) as T };
  } catch (error) {
    const withinPackage = resolveWithinPackage(require, packageName, specifier);
    if (withinPackage) {
      try {
        return { installed: true, module: require(withinPackage) as T };
      } catch {
        // Fall through and report the original failure: it names the
        // specifier the caller actually asked for.
      }
    }
    return { installed: true, module: undefined, error };
  }
}

/**
 * Whether `loadOptionalPeer` can find packages at all in this process.
 *
 * `@nestjs/core` is a required peer, so it is always there: not finding it
 * means the lookup is broken, not that the package is missing. A bundle used
 * to be exactly that - rspack replaced the `createRequire` in
 * `loadOptionalPeer` with a stub that throws for every name, whether or not
 * `node_modules` is deployed, and every optional peer read as "not installed",
 * the ones in the bundle too. The written-out lookup in `loadBundledPeer`
 * answers for those, so this asks through `loadOptionalPeer` and answers true
 * wherever either form works.
 *
 * Asked through `loadOptionalPeer` rather than with a `require.resolve` of its
 * own: a bundler can answer one that spells the name out at build time, which
 * would say nothing about the lookups that pass it in a variable.
 */
export function canLookUpPeers(): boolean {
  return loadOptionalPeer("@nestjs/core").installed;
}

/**
 * Turns a deep specifier such as `@nestjs/schedule/dist/schedule.explorer.js`
 * into an absolute path inside the installed package, so an `exports` map
 * that hides the subpath is bypassed. Returns `undefined` when the specifier
 * is not a subpath of `packageName` or the package cannot be located.
 */
function resolveWithinPackage(
  require: ReturnType<typeof createRequire>,
  packageName: string,
  specifier: string,
): string | undefined {
  const prefix = `${packageName}/`;
  if (!specifier.startsWith(prefix)) {
    return undefined;
  }
  try {
    const manifest = require.resolve(`${packageName}/package.json`);
    return join(dirname(manifest), specifier.slice(prefix.length));
  } catch {
    return undefined;
  }
}

/**
 * Loads `specifier` the way another installed package would resolve it, or
 * `undefined` when that package is absent or resolves nothing of its own.
 *
 * For a driver that an ORM depends on directly. npm gives the ORM a nested
 * copy whenever the application's own version of the driver is outside the
 * range the ORM asks for - `mongodb@6` beside a Mongoose that wants 7 - and a
 * patch applied to the copy *this* package resolves never touches the one the
 * ORM runs on. Queries through the ORM would then go unrecorded with nothing
 * to say why. When both resolve to the same file the caller patches one
 * prototype twice, which `patchMethod` is built to shrug off.
 */
export function loadAsResolvedBy<T>(
  dependentPackage: string,
  specifier: string,
): T | undefined {
  try {
    const require = createRequire(import.meta.url);
    let anchor: string;
    try {
      anchor = require.resolve(`${dependentPackage}/package.json`);
    } catch {
      // An `exports` map that does not list its own package.json. Any file
      // inside the package anchors resolution equally well.
      anchor = require.resolve(dependentPackage);
    }
    return createRequire(anchor)(specifier) as T;
  } catch {
    return undefined;
  }
}
