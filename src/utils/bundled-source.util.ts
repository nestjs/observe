import { readFileSync } from "fs";
import { join, resolve } from "path";

/** What opens the name webpack and rspack give a source: `webpack://<package>/./src/main.ts`. */
export const BUNDLED_SOURCE_PREFIX = "webpack://";

const NAME_IN_SOURCE_MAP = /^webpack:\/\/(?:@[^/]+\/)?[^/]*\/([^?]+)/;

/** The path, from the project root, of a source as a bundler's source map names it. */
export function bundledSourcePath(source: string): string | undefined {
  return NAME_IN_SOURCE_MAP.exec(source)?.[1];
}

/**
 * The file of a frame Node read off a bundler's source map, when it is the
 * application's own: a dependency can ship as a bundle too, with its own name.
 */
export function ownBundledFile(
  frameFile: string,
  root: string = process.cwd(),
): string | undefined {
  const prefix = ownFramePrefix(root);
  if (prefix === undefined || !frameFile.startsWith(prefix)) {
    return undefined;
  }
  const [path] = frameFile.slice(prefix.length).split("?");
  return resolve(root, decodeURIComponent(path));
}

/** Prefixes by project root, so that `package.json` is read once. */
const framePrefixes = new Map<string, string | undefined>();

function ownFramePrefix(root: string): string | undefined {
  if (!framePrefixes.has(root)) {
    const name = packageNameIn(root);
    // Node drops the `@` of a scoped name when it writes the frame.
    framePrefixes.set(
      root,
      name && `${BUNDLED_SOURCE_PREFIX}${name.replace(/^@/, "")}/`,
    );
  }
  return framePrefixes.get(root);
}

function packageNameIn(directory: string): string | undefined {
  try {
    const manifest = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8"),
    ) as { name?: unknown };
    return typeof manifest.name === "string" ? manifest.name : undefined;
  } catch {
    return undefined;
  }
}
