import type { LogLevel } from "@nestjs/common";

/**
 * The levels the collector accepts, which are Nest's own. It refuses a batch
 * carrying any other value whole - every trace and metric in it lost over one
 * log line - so nothing else is ever put in `level`.
 */
const LOG_LEVELS: ReadonlySet<string> = new Set<LogLevel>([
  "fatal",
  "error",
  "warn",
  "log",
  "debug",
  "verbose",
]);

/** Other loggers' names for a level the collector models. */
const LEVEL_ALIASES = new Map<string, LogLevel>([
  ["info", "log"],
  ["warning", "warn"],
  ["trace", "verbose"],
]);

/** pino's numbers for its levels. */
const PINO_LEVELS = new Map<unknown, LogLevel>([
  [10, "verbose"],
  [20, "debug"],
  [30, "log"],
  [40, "warn"],
  [50, "error"],
  [60, "fatal"],
]);

export function toLogLevel(value: unknown): LogLevel | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const lower = value.toLowerCase();
  return LOG_LEVELS.has(lower) ? (lower as LogLevel) : LEVEL_ALIASES.get(lower);
}

/** A level as pino writes it: a number, or a name when it is told to. */
export function toPinoLevel(value: unknown): LogLevel | undefined {
  return PINO_LEVELS.get(value) ?? toLogLevel(value);
}

// `JSON.stringify` gives up on a message nested deeper than `JSON.parse`
// accepts; such a line is left to the text path.
export function stringifyMessage(message: unknown): string | undefined {
  try {
    return JSON.stringify(message);
  } catch {
    return undefined;
  }
}
