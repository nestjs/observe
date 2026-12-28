/**
 * `@jridgewell/trace-mapping` is imported statically rather than pulled in on
 * first use through `createRequire(import.meta.url)`. The shim was valid only
 * under ESM: consumers whose test runner transpiles this package down to
 * CommonJS got `const require = ...` on top of the module-scope `require`,
 * which is a redeclaration - the package failed to load at all under Jest.
 * It is a hard dependency with no import-time side effects, so binding it
 * eagerly costs one module parse and keeps this file loadable either way.
 */
import {
  originalPositionFor,
  sourceContentFor,
  TraceMap,
} from "@jridgewell/trace-mapping";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { bundledSourcePath } from "./bundled-source.util.js";

/**
 * A stack frame position mapped back to the source it was compiled from.
 */
export interface OriginalPosition {
  /** Absolute path of the original file, or the map-relative path if it cannot be resolved. */
  file: string;
  /** 1-based line in the original file. */
  line: number;
  /** Original source text, when the map carries `sourcesContent`. */
  content?: string[];
}

const SOURCE_MAPPING_URL_PATTERN = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/gm;

const INLINE_MAP_PREFIX = "data:application/json";

interface LoadedMap {
  /** @jridgewell/trace-mapping TraceMap instance. */
  tracer: TraceMap;
  /** Directory the map lives in, for resolving relative `sources` entries. */
  mapDir: string;
  /**
   * `sourcesContent` entries already split into lines, by source. Kept so a
   * file's lines are one array for as long as its map is cached: the
   * redacted copy of a source is cached against that array.
   */
  contentLines: Map<string, string[] | undefined>;
}

/**
 * Cap on distinct compiled files held. A parsed map is the largest thing this
 * package keeps, and the key is a path off a stack trace - so the cache is
 * bounded like the source cache beside it rather than trusted to stay small.
 */
const MAX_CACHED_MAPS = 200;

/** Parsed maps by compiled-file path; null marks "looked, found none". */
const mapCache = new Map<string, LoadedMap | null>();

/**
 * Reads a file that is inside the working directory once links are resolved.
 *
 * Neither file read here is named by this package: the compiled file comes
 * off a stack frame that was checked only as written, and its map is
 * wherever a comment in that file says. What a map embeds ships as the code
 * frame, so both are held to the gate `readSource` holds a source file to -
 * the resolved path under the resolved root. Without it a link under the
 * root, or a `sourceMappingURL` leading out of it, shipped source the
 * application does not own.
 *
 * Throws for a path that leads anywhere else, which the caller reads as "no
 * map".
 */
function readFileUnderRoot(path: string): string {
  const real = realpathSync(path);
  if (!real.startsWith(realpathSync(process.cwd()) + sep)) {
    throw new Error(`${path} is outside the working directory`);
  }
  return readFileSync(real, "utf8");
}

function readMapFor(file: string): LoadedMap | null {
  let compiled: string;
  try {
    compiled = readFileUnderRoot(file);
  } catch {
    return null;
  }

  // Last occurrence wins: a bundle can contain the string in its own payload.
  let url: string | undefined;
  for (const match of compiled.matchAll(SOURCE_MAPPING_URL_PATTERN)) {
    url = match[1];
  }
  if (!url) {
    return null;
  }

  let rawMap: string;
  let mapDir = dirname(file);
  try {
    if (url.startsWith(INLINE_MAP_PREFIX)) {
      const base64Marker = "base64,";
      const index = url.indexOf(base64Marker);
      rawMap =
        index === -1
          ? decodeURIComponent(url.slice(url.indexOf(",") + 1))
          : Buffer.from(
              url.slice(index + base64Marker.length),
              "base64",
            ).toString("utf8");
    } else {
      const mapPath = resolve(dirname(file), url);
      mapDir = dirname(mapPath);
      rawMap = readFileUnderRoot(mapPath);
    }
  } catch {
    return null;
  }

  try {
    return {
      tracer: new TraceMap(JSON.parse(rawMap)),
      mapDir,
      contentLines: new Map(),
    };
  } catch {
    return null;
  }
}

function getMap(file: string): LoadedMap | null {
  if (mapCache.has(file)) {
    return mapCache.get(file)!;
  }
  const loaded = readMapFor(file);
  if (mapCache.size >= MAX_CACHED_MAPS) {
    const oldest = mapCache.keys().next().value;
    if (oldest !== undefined) {
      mapCache.delete(oldest);
    }
  }
  mapCache.set(file, loaded);
  return loaded;
}

/** The file behind a source of the map: bundlers name theirs from the project root. */
function originalFile({ tracer, mapDir }: LoadedMap, source: string): string {
  const asWritten = tracer.sources[tracer.resolvedSources.indexOf(source)];
  const bundled = bundledSourcePath(asWritten ?? source);
  return bundled ? resolve(bundled) : resolve(mapDir, source);
}

/**
 * Maps a compiled frame position back to the original source.
 *
 * Returns undefined when there is no usable map, leaving the caller to fall back
 * to the compiled file - a degraded but still truthful result.
 */
export function resolveOriginalPosition(
  file: string,
  line: number,
  column: number,
): OriginalPosition | undefined {
  const map = getMap(file);
  if (!map) {
    return undefined;
  }

  const position = originalPositionFor(map.tracer, {
    line,
    // Stack columns are 1-based, source map columns are 0-based.
    column: Math.max(0, column - 1),
  });

  if (!position.source || position.line === null) {
    return undefined;
  }

  // `sourcesContent` is the reliable path: the original text is embedded in the
  // map, so it works even when the source tree is absent at runtime (a container
  // shipping only dist, for instance).
  let content = map.contentLines.get(position.source);
  if (!map.contentLines.has(position.source)) {
    const embedded = sourceContentFor(map.tracer, position.source);
    content = embedded ? embedded.split("\n") : undefined;
    map.contentLines.set(position.source, content);
  }

  return {
    file: originalFile(map, position.source),
    line: position.line,
    content,
  };
}

/** Testing seam - the caches are process-lifetime otherwise. */
export function resetSourceMapCache(): void {
  mapCache.clear();
}
