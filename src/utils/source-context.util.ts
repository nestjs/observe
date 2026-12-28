import { readFileSync, realpathSync } from "fs";
import { resolve, sep } from "path";
import { fileURLToPath } from "url";
import {
  BUNDLED_SOURCE_PREFIX,
  ownBundledFile,
} from "./bundled-source.util.js";
import { resolveOriginalPosition } from "./source-map-resolver.util.js";

/**
 * A slice of source around a stack frame, for rendering the throw site.
 */
export interface CodeFrame {
  /** Absolute path of the file the frame points at. */
  file: string;
  /** 1-based line the frame points at - the line to highlight. */
  line: number;
  /** 1-based line number that `lines[0]` corresponds to. */
  firstLine: number;
  /** Source lines, `firstLine` through `firstLine + lines.length - 1`. */
  lines: string[];
}

const DEFAULT_LINES_OF_CONTEXT = 5;

/**
 * Frames worth reading source for. Everything below the app - dependencies and
 * the Node internals - is noise on a stack view and would balloon the payload.
 */
const IGNORED_FRAME_PATTERNS = [
  /[\\/]node_modules[\\/]/,
  /^node:/,
  /^internal[\\/]/,
  /^\s*$/,
];

/**
 * Cap on distinct files held in memory. Source files do not change while the
 * process runs, so entries never need invalidating; this only bounds a pathological
 * process that throws from thousands of distinct files.
 */
const MAX_CACHED_FILES = 200;

const MAX_LINES_OF_CONTEXT = 50;
const MAX_FRAMES = 20;

/**
 * Files already read, including ones that failed (cached as null) so a bundled or
 * deleted file is not retried on every single throw.
 */
const sourceCache = new Map<string, string[] | null>();

export interface SourceRedactor {
  redactSource(lines: string[]): string[];
}

/** Each redactor's copy of a cached source, held as long as the source is. */
const redactedSources = new WeakMap<
  SourceRedactor,
  WeakMap<string[], string[]>
>();

/**
 * The whole file redacted, rather than the frame cut from it. A rule that
 * knows a secret by both its ends - a PEM key's BEGIN and END lines - finds
 * neither in a frame whose edge falls inside the key, and the lines between
 * would ship as they are. Cached against the source's own array, which the
 * file and source-map caches keep stable, so each file is redacted once.
 */
function redactedSource(
  source: string[],
  redactor: SourceRedactor | undefined,
): string[] {
  if (!redactor) {
    return source;
  }
  let byRedactor = redactedSources.get(redactor);
  if (!byRedactor) {
    byRedactor = new WeakMap();
    redactedSources.set(redactor, byRedactor);
  }
  let redacted = byRedactor.get(source);
  if (!redacted) {
    redacted = redactor.redactSource(source);
    byRedactor.set(source, redacted);
  }
  return redacted;
}

/** What opens every V8 frame line. */
const FRAME_PREFIX = /^\s*at\s+/;

/**
 * Longest line read as a frame, and most frame lines read from one stack. A
 * real frame is a function name and a path; a real stack is `stackTraceLimit`
 * of them. Anything past either is not something V8 wrote.
 */
const MAX_FRAME_LINE_LENGTH = 1024;
const MAX_FRAME_LINES = 100;

interface ParsedFrame {
  /** As the frame spelt it, which is what a code frame reports. */
  file: string;
  /**
   * The same file, resolved, which is what it is looked up by. A frame's path
   * is copied off a stack that a driver can take from a server's reply, and
   * `/app/dist/./main.js`, `/app/dist/././main.js`, ... each held a copy of
   * the whole file - and of its parsed source map - in caches keyed by spelling.
   */
  path: string;
  line: number;
  column: number;
}

function isIgnored(file: string): boolean {
  return IGNORED_FRAME_PATTERNS.some((pattern) => pattern.test(file));
}

/**
 * Extensions a stack frame can legitimately point at. An allowlist rather than
 * a denylist, because the set of files that must never be read (`.env`, key
 * material, arbitrary system files) is open-ended and the set of files V8 can
 * actually be executing is not.
 */
const READABLE_EXTENSIONS = /\.(?:js|cjs|mjs|jsx|ts|cts|mts|tsx)$/;

/**
 * Whether a frame's path is one this module is willing to read and ship.
 *
 * A stack string is not a trusted input: `Error#stack` is message plus frames,
 * the message routinely interpolates user data, and a multi-line value there
 * puts attacker-chosen text on its own line where it parses exactly like a
 * frame. An unrestricted reader would turn that into "log a crafted string,
 * receive any file on the host in the telemetry store". So only files under
 * the application's own root, with an extension the runtime can execute, are
 * eligible - which is also precisely the set of files worth rendering.
 */
function isReadableSourcePath(
  file: string,
  root: string = resolve(process.cwd()),
): boolean {
  if (!READABLE_EXTENSIONS.test(file)) {
    return false;
  }
  const resolved = resolve(file);
  return resolved === root || resolved.startsWith(root + sep);
}

/**
 * The lines of a stack that V8 wrote, as opposed to the ones the message did.
 *
 * `Error#stack` is `${name}: ${message}` followed by the frames, and nothing in
 * the string marks where one ends and the other starts: a message carrying
 * `"\n    at f (/app/dist/config.js:1:1)"` - a request parameter interpolated
 * into a validation or driver error is enough - reads as a frame, and sits
 * above the real ones. So the boundary is taken from the error itself: the
 * stack has to open with exactly the header its name, code and message make,
 * and only the unbroken run of frame lines directly after it counts. That run
 * also ends before anything appended later (`Caused by: ...`), which is one
 * more message.
 *
 * The whole header, not the message wherever it ends the first line: a first
 * line written from some other message can end with this one, and the lines
 * after it are then that message's - a `GraphQLError` carries the stack of
 * the error it wraps, whose message may quote the request and end with the
 * wrapper's own.
 *
 * Fails closed. An error whose message was reassigned after its stack was
 * written, or that took over another error's stack, no longer matches it and
 * gets no code frames, which costs a nicety; guessing the boundary instead is
 * what the paragraphs above are about.
 *
 * With `message` undefined the whole string is treated as frames - only for a
 * stack the caller wrote itself.
 */
function frameLines(
  stack: string,
  message: string | undefined,
  name = "Error",
  code?: string,
): string[] {
  if (message === undefined) {
    return stack.split("\n", MAX_FRAME_LINES);
  }

  const headerEnd = headerEndOf(stack, message, name, code);
  if (headerEnd === -1) {
    return [];
  }

  const lines: string[] = [];
  for (const line of stack.slice(headerEnd + 1).split("\n", MAX_FRAME_LINES)) {
    if (!FRAME_PREFIX.test(line)) {
      break;
    }
    lines.push(line);
  }
  return lines;
}

/**
 * Where the header a stack opens with ends, when it is the one V8 writes for
 * an error of this name, code and message - at the line break after it - or
 * -1. V8 writes what `Error.prototype.toString` returns: `name: message`, or
 * either alone when the other is empty. Node's own errors put their code in
 * it too, `TypeError [ERR_INVALID_ARG_TYPE]: ...`, and `source-map-support`
 * writes `name: ` for an empty message as well.
 *
 * Compared in place rather than built and compared: neither the message nor
 * the stack is bounded here.
 */
function headerEndOf(
  stack: string,
  message: string,
  name: string,
  code: string | undefined,
): number {
  const endsAt = (at: number) => (stack[at] === "\n" ? at : -1);
  if (message === "" && stack.startsWith(name)) {
    const end = endsAt(name.length);
    if (end !== -1) {
      return end;
    }
  }
  if (name === "" && stack.startsWith(message)) {
    const end = endsAt(message.length);
    if (end !== -1) {
      return end;
    }
  }
  const prefixes =
    code === undefined ? [`${name}: `] : [`${name}: `, `${name} [${code}]: `];
  for (const prefix of prefixes) {
    if (stack.startsWith(prefix) && stack.startsWith(message, prefix.length)) {
      const end = endsAt(prefix.length + message.length);
      if (end !== -1) {
        return end;
      }
    }
  }
  return -1;
}

/**
 * Reads one V8 frame line, in either shape:
 *   at fn (/abs/path/file.ts:42:31)
 *   at /abs/path/file.ts:42:31
 *
 * Taken apart by index rather than by one pattern. The pattern this replaces
 * had two lazy groups that could each claim the same text, which made a line
 * with no position quadratic to reject - seconds of event loop for a 100KB
 * line, and the line came from whoever wrote the error message.
 */
function parseFrameLine(raw: string): Omit<ParsedFrame, "path"> | undefined {
  if (raw.length > MAX_FRAME_LINE_LENGTH) {
    return undefined;
  }
  const prefix = FRAME_PREFIX.exec(raw);
  if (!prefix) {
    return undefined;
  }

  let location = raw.slice(prefix[0].length).trimEnd();
  if (location.endsWith(")")) {
    const open = location.indexOf(" (");
    if (open !== -1) {
      location = location.slice(open + 2, -1);
    }
  }

  const columnAt = location.lastIndexOf(":");
  const lineAt = location.lastIndexOf(":", columnAt - 1);
  if (lineAt <= 0) {
    return undefined;
  }
  const line = location.slice(lineAt + 1, columnAt);
  const column = location.slice(columnAt + 1);
  if (!/^\d+$/.test(line) || !/^\d+$/.test(column)) {
    return undefined;
  }

  return {
    file: ownCopy(location.slice(0, lineAt)),
    line: Number(line),
    column: Number(column),
  };
}

/**
 * Its own copy of a frame's path. V8 keeps a substring as a slice of the
 * string it was cut from, and the path is cut from the stack, which repeats
 * a message as long as whoever threw made it: a code frame's `file`, kept on
 * an error payload until the flush, held the whole stack alive for a path of
 * a few dozen characters. UTF-16 both ways, so a path with a lone surrogate
 * is copied as it is.
 */
function ownCopy(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

/**
 * A frame's file as a path. V8 names an ES module's file by its URL -
 * `at run (file:///app/dist/main.js:3:9)` - which is the same file as the
 * path a CommonJS frame carries. A bundled build's frames name the source by
 * a URL too. `undefined` for a URL that names no local file.
 */
function toFilePath(file: string): string | undefined {
  try {
    if (file.startsWith(BUNDLED_SOURCE_PREFIX)) {
      return ownBundledFile(file);
    }
    return file.startsWith("file://") ? fileURLToPath(file) : file;
  } catch {
    return undefined;
  }
}

function parseFrames(
  stack: string,
  header: { message?: string; name?: string; code?: string },
): ParsedFrame[] {
  const frames: ParsedFrame[] = [];

  for (const raw of frameLines(
    stack,
    header.message,
    header.name,
    header.code,
  )) {
    const parsed = parseFrameLine(raw);
    if (!parsed) {
      continue;
    }

    const { line, column } = parsed;
    const file = toFilePath(parsed.file);
    if (file === undefined || isIgnored(file)) {
      continue;
    }

    // Only absolute paths can be read back off disk. Anything else (an eval
    // frame, a bundler's runtime) has no file to open.
    if (!file.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(file)) {
      continue;
    }

    if (!isReadableSourcePath(file)) {
      continue;
    }

    frames.push({ file, path: resolve(file), line, column });
  }

  return frames;
}

function rememberSource(file: string, lines: string[] | null): void {
  if (sourceCache.size >= MAX_CACHED_FILES) {
    const oldest = sourceCache.keys().next().value;
    if (oldest !== undefined) {
      sourceCache.delete(oldest);
    }
  }
  sourceCache.set(file, lines);
}

/** The lines of `file`, a resolved path. */
function readSource(file: string): string[] | null {
  if (sourceCache.has(file)) {
    return sourceCache.get(file)!;
  }

  let lines: string[] | null = null;
  try {
    // The path was checked as written; what gets opened is where it leads. A
    // symlink under the root - `current -> /releases/42`, or something less
    // innocent - passes a lexical check while pointing anywhere, so the
    // resolved path has to clear the same gate. The root is resolved too: a
    // working directory reached through a link is otherwise outside itself.
    const real = realpathSync(file);
    if (real !== file && sourceCache.has(real)) {
      // Another name for a file already read - a directory link inside the
      // application, which can even lead back to where it sits and so spell
      // one file endlessly. It shares that file's lines rather than holding
      // a copy of its own.
      lines = sourceCache.get(real)!;
    } else if (isReadableSourcePath(real, realpathSync(process.cwd()))) {
      lines = readFileSync(real, "utf8").split("\n");
      if (real !== file) {
        rememberSource(real, lines);
      }
    }
  } catch {
    // Unreadable for any reason - bundled away, permissions, deleted since
    // build. Cached as a miss so it is not retried on the next throw.
    lines = null;
  }

  rememberSource(file, lines);
  return lines;
}

/**
 * Reads source around each in-app frame of a stack trace.
 *
 * Only the machine running the code can read its own files, so this has to happen
 * agent-side at throw time - the position in a frame is already exact (the app
 * runs with source-map support, so frames resolve to TypeScript), but the file
 * contents are not something the server can recover.
 *
 * Deliberately bounded: in-app frames only, a handful of lines either side, and a
 * cap on how many frames are attached, because whatever this returns is shipped to
 * the server and stored in the telemetry database.
 *
 * Never throws - source context is a nicety and must not be able to break the
 * request that was already failing.
 */
export function collectCodeFrames(
  stack: string | undefined,
  options: {
    linesOfContext?: number;
    maxFrames?: number;
    sourceMaps?: boolean;
    /**
     * The error's own `message`, which is how the frames are told apart from
     * message text that looks like one - see `frameLines`. Always pass it for
     * a stack that came off an error.
     */
    message?: string;
    /**
     * The error's `name`, and its `code` when it has one that is text: with
     * the message, the header the stack opens with. `Error` when absent.
     */
    name?: string;
    code?: string;
    /**
     * Redacts the source before a frame is cut from it - see
     * `redactedSource`.
     */
    redactor?: SourceRedactor;
  } = {},
): CodeFrame[] | undefined {
  if (!stack) {
    return undefined;
  }

  const linesOfContext = options.linesOfContext ?? DEFAULT_LINES_OF_CONTEXT;
  if (linesOfContext < 0) {
    throw new Error("linesOfContext must be non-negative");
  }
  if (options.maxFrames !== undefined && options.maxFrames < 0) {
    throw new Error("maxFrames must be non-negative");
  }
  if (
    options.sourceMaps !== undefined &&
    typeof options.sourceMaps !== "boolean"
  ) {
    throw new Error("sourceMaps must be a boolean");
  }
  if (linesOfContext > MAX_LINES_OF_CONTEXT) {
    throw new Error(`linesOfContext must not exceed ${MAX_LINES_OF_CONTEXT}`);
  }
  if (options.maxFrames !== undefined && options.maxFrames > MAX_FRAMES) {
    throw new Error(`maxFrames must not exceed ${MAX_FRAMES}`);
  }
  const maxFrames = options.maxFrames ?? 5;

  try {
    const frames = parseFrames(stack, options).slice(0, maxFrames);
    const codeFrames: CodeFrame[] = [];

    for (const frame of frames) {
      let file = frame.file;
      let path = frame.path;
      let line = frame.line;
      let source: string[] | null = null;

      if (options.sourceMaps) {
        const original = resolveOriginalPosition(
          frame.path,
          frame.line,
          frame.column,
        );
        if (original) {
          // Re-apply the in-app filter to the mapped path: a frame in
          // dist/main.js can map back into node_modules, and that is still noise.
          if (isIgnored(original.file)) {
            continue;
          }
          // And the containment check, when the map's `sources` entry is about
          // to be read from disk rather than taken from `sourcesContent`. The
          // compiled frame passed it; the path the map resolved it to is a
          // different string from a different input, and a map is one more
          // thing on disk that can say `../../../etc/passwd`.
          if (!original.content && !isReadableSourcePath(original.file)) {
            continue;
          }
          file = original.file;
          path = resolve(original.file);
          line = original.line;
          // Prefer the map's embedded copy - it is the source this build was
          // compiled from, and it works when the source tree is not deployed.
          source = original.content ?? null;
        }
      }

      source ??= readSource(path);
      if (!source) {
        continue;
      }

      if (line > source.length) {
        // Position does not fit the file - stale build against changed source.
        continue;
      }

      // Frame lines are 1-based; array indices are 0-based.
      const firstLine = Math.max(1, line - linesOfContext);
      const lastLine = Math.min(source.length, line + linesOfContext);

      codeFrames.push({
        file,
        line,
        firstLine,
        lines: redactedSource(source, options.redactor).slice(
          firstLine - 1,
          lastLine,
        ),
      });
    }

    return codeFrames.length ? codeFrames : undefined;
  } catch {
    return undefined;
  }
}
