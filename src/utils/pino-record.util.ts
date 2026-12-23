import { hostname } from "node:os";
import type { ParsedLogLine } from "./log-line.parser.js";
import { stringifyMessage, toPinoLevel } from "./log-record.util.js";

type Fields = Record<string, unknown>;
type RedactUrl = (url: string) => string;

/** What pino writes on every record, and the collector has already. */
const BOOKKEEPING_KEYS = ["time", "pid"];

/** A record of pino's, or of Bunyan's, which has the same fields. */
export function isPinoRecord(record: Fields): boolean {
  if (record.level === undefined) {
    return false;
  }
  // A logger that names its levels may have a `msg` beside its own message.
  if (typeof record.msg === "string") {
    return typeof record.level === "number" || record.message === undefined;
  }
  return (
    (typeof record.pid === "number" && typeof record.hostname === "string") ||
    (typeof record.level === "number" &&
      toPinoLevel(record.level) !== undefined &&
      Number.isInteger(record.time))
  );
}

/**
 * Reads a record of pino's. Logged without a message, an object is the
 * message, as it is on a record of Nest's JSON logger.
 */
export function parsePinoRecord(
  record: Fields,
  redactUrl: RedactUrl,
): ParsedLogLine | null {
  const level = toPinoLevel(record.level);
  const context =
    typeof record.context === "string" ? record.context : undefined;
  const messageKey = typeof record.msg === "string" ? "msg" : "message";
  const message = record[messageKey];

  const fields = maskRequests(
    withoutKeys(record, [
      ...BOOKKEEPING_KEYS,
      ...(level === undefined ? [] : ["level"]),
      ...(context === undefined ? [] : ["context"]),
      ...(record.hostname === hostname() ? ["hostname"] : []),
      ...(typeof message === "string" ? [messageKey] : []),
    ]),
    redactUrl,
  );
  if (typeof message !== "string") {
    const text = stringifyMessage(fields);
    return text === undefined
      ? null
      : {
          level,
          context,
          message: text,
          messageFields: fields,
          format: "json",
        };
  }
  return {
    level,
    context,
    message,
    attributes: Object.keys(fields).length > 0 ? fields : undefined,
    format: "json",
  };
}

function withoutKeys(record: Fields, keys: string[]): Fields {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => !keys.includes(key)),
  );
}

function maskRequests(fields: Fields, redactUrl: RedactUrl): Fields {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      maskRequest(value, redactUrl),
    ]),
  );
}

/**
 * pino-http logs a request's URL and the same query parsed, where nothing
 * says that `code` or `key` came from a URL. So only the masked URL is kept.
 */
function maskRequest(value: unknown, redactUrl: RedactUrl): unknown {
  if (!isObject(value) || typeof value.url !== "string") {
    return value;
  }
  const { query, ...request } = value;
  const masked: Fields = { ...request, url: redactUrl(value.url) };
  if (query !== undefined && !isObject(query)) {
    masked.query = query;
  }
  if (isObject(value.headers) && typeof value.headers.referer === "string") {
    const referer = redactUrl(value.headers.referer);
    masked.headers = { ...value.headers, referer };
  }
  return masked;
}

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
