/**
 * Reading token usage out of a model provider's response - a JSON body, or
 * the events of a server-sent stream - without ever keeping its text.
 */
import { topLevelModel } from "./llm-providers.js";

/** What one call consumed, as far as the response said. */
export interface LlmUsage {
  /** The model that answered - more precise than the one asked for. */
  model?: string;
  /** Every input token, cached ones included. */
  inputTokens?: number;
  outputTokens?: number;
  /** The part of `inputTokens` served from the provider's prompt cache. */
  cachedInputTokens?: number;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;

const sum = (...values: Array<number | undefined>): number | undefined =>
  values.some((value) => value !== undefined)
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
    : undefined;

/**
 * One usage object, in whichever provider's spelling, as input, output and
 * cached input.
 *
 * Input means every input token. OpenAI already counts cached tokens inside
 * `prompt_tokens`; Anthropic and Bedrock's Converse API report cache reads
 * and writes beside the input, so they are added in - otherwise their cached
 * calls would look nearly free of input.
 */
export function normalizeUsage(usage: unknown): LlmUsage {
  if (!isObject(usage)) {
    return {};
  }
  const input = inputTokens(usage);
  const output = outputTokens(usage);
  const cached = cachedInputTokens(usage);
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
}

function inputTokens(usage: Json): number | undefined {
  return (
    count(usage.prompt_tokens) ??
    count(usage.promptTokenCount) ??
    count(usage.total_input_tokens) ??
    bedrockInputTokens(usage) ??
    anthropicInputTokens(usage) ??
    count(cohereBilledUnits(usage)?.input_tokens)
  );
}

function outputTokens(usage: Json): number | undefined {
  return (
    completionTokens(usage) ??
    count(usage.output_tokens) ??
    count(usage.outputTokens) ??
    sum(count(usage.candidatesTokenCount), count(usage.thoughtsTokenCount)) ??
    sum(count(usage.total_output_tokens), count(usage.total_thought_tokens)) ??
    count(cohereBilledUnits(usage)?.output_tokens)
  );
}

/**
 * `completion_tokens`, plus the reasoning tokens xAI leaves out of it. Its
 * total counts them, which tells its usage from OpenAI's.
 */
function completionTokens(usage: Json): number | undefined {
  const completion = count(usage.completion_tokens);
  const details = usage.completion_tokens_details;
  const reasoning = isObject(details)
    ? count(details.reasoning_tokens)
    : undefined;
  const all = sum(count(usage.prompt_tokens), completion, reasoning);
  return completion !== undefined && all === count(usage.total_tokens)
    ? sum(completion, reasoning)
    : completion;
}

function cachedInputTokens(usage: Json): number | undefined {
  return (
    count(openAiTokenDetails(usage)?.cached_tokens) ??
    count(usage.cache_read_input_tokens) ??
    count(usage.cachedContentTokenCount) ??
    count(usage.total_cached_tokens) ??
    count(usage.prompt_cache_hit_tokens) ??
    count(usage.cacheReadInputTokens)
  );
}

/**
 * Bedrock Converse's `inputTokens`, plus the cache reads and writes it
 * leaves out.
 */
function bedrockInputTokens(usage: Json): number | undefined {
  const input = count(usage.inputTokens);
  return input !== undefined
    ? sum(
        input,
        count(usage.cacheReadInputTokens),
        count(usage.cacheWriteInputTokens),
      )
    : undefined;
}

/**
 * `input_tokens` (Anthropic, OpenAI Responses), plus the cache reads and
 * writes Anthropic reports beside it.
 */
function anthropicInputTokens(usage: Json): number | undefined {
  return sum(
    count(usage.input_tokens),
    count(usage.cache_read_input_tokens),
    count(usage.cache_creation_input_tokens),
  );
}

/** Cohere v2 nests its counts. */
function cohereBilledUnits(usage: Json): Json | undefined {
  return isObject(usage.billed_units) ? usage.billed_units : undefined;
}

/**
 * OpenAI's token details: `prompt_tokens_details` in Chat Completions,
 * `input_tokens_details` in Responses.
 */
function openAiTokenDetails(usage: Json): Json | undefined {
  if (isObject(usage.prompt_tokens_details)) {
    return usage.prompt_tokens_details;
  }
  return isObject(usage.input_tokens_details)
    ? usage.input_tokens_details
    : undefined;
}

/** Later readings win, field by field - a stream reports in pieces. */
export function mergeUsage(into: LlmUsage, next: LlmUsage): LlmUsage {
  return {
    model: next.model ?? into.model,
    inputTokens: next.inputTokens ?? into.inputTokens,
    outputTokens: next.outputTokens ?? into.outputTokens,
    cachedInputTokens: next.cachedInputTokens ?? into.cachedInputTokens,
  };
}

const modelOf = (value: Json): string | undefined =>
  typeof value.model === "string"
    ? value.model.slice(0, 128)
    : typeof value.modelVersion === "string"
      ? value.modelVersion.slice(0, 128)
      : undefined;

/**
 * The usage in one parsed JSON document: a whole response body, or one event
 * of a stream.
 */
export function usageFromDocument(document: unknown): LlmUsage {
  if (!isObject(document)) {
    return {};
  }
  // OpenAI's Responses API streams `response.*` events around a nested
  // response object; Anthropic opens its stream with `message_start` around
  // a nested message; Gemini's Interactions API opens and closes its own with
  // events around the interaction.
  const nested = [
    document.response,
    document.message,
    document.interaction,
  ].find(isObject);
  const source = nested ?? document;
  const usage = normalizeUsage(
    source.usage ??
      source.usageMetadata ??
      document.usage ??
      document.usageMetadata ??
      // Cohere's v2 stream ends with a `message-end` event whose usage is
      // inside its delta.
      (isObject(document.delta) ? document.delta.usage : undefined) ??
      (isObject(document.meta) ? document.meta.billed_units : undefined),
  );
  const model = modelOf(source) ?? modelOf(document);
  return { ...usage, ...(model ? { model } : {}) };
}

/** Largest JSON body parsed whole. Past it only the head and tail are read. */
const MAX_JSON_BYTES = 2 * 1024 * 1024;
/** What is kept of an oversized body: usage sits at its end, model at its start. */
const EDGE_BYTES = 32 * 1024;

/**
 * Reads a JSON response as it passes through, keeping at most 2 MB.
 *
 * A larger body - a long completion, a batch of embeddings - is not kept: its
 * first and last 32 KB are, and the usage is matched out of those. Every
 * provider writes `usage` after the content and `model` before it, except
 * Gemini's Interactions API, which does the opposite.
 *
 * The bytes are copied, not the chunks kept: a chunk object costs a few
 * hundred bytes of heap whatever it holds, and the sender decides how the
 * body is cut - one byte at a time, a 2 MB body would be held a hundred
 * times over.
 */
export class JsonUsageReader {
  private body = new Bytes(MAX_JSON_BYTES);
  private head: Uint8Array | undefined;
  private tail: Uint8Array | undefined;

  push(chunk: Uint8Array): void {
    if (this.head) {
      this.tail = keepTail(this.tail, chunk, EDGE_BYTES);
      return;
    }
    if (this.body.size + chunk.byteLength <= MAX_JSON_BYTES) {
      this.body.append(chunk);
      return;
    }
    const kept = this.body.view();
    this.head =
      kept.byteLength >= EDGE_BYTES
        ? kept.slice(0, EDGE_BYTES)
        : concat(
            [kept, chunk.subarray(0, EDGE_BYTES - kept.byteLength)],
            Math.min(EDGE_BYTES, kept.byteLength + chunk.byteLength),
          );
    this.tail = keepTail(kept, chunk, EDGE_BYTES);
    this.body = new Bytes(0);
  }

  finish(): LlmUsage {
    const decoder = new TextDecoder();
    if (!this.head) {
      try {
        return usageFromDocument(JSON.parse(decoder.decode(this.body.view())));
      } catch {
        return {};
      }
    }
    return usageFromEdges(
      decoder.decode(this.head),
      decoder.decode(this.tail ?? new Uint8Array()),
    );
  }
}

/** Usage matched out of the two ends of a body too large to parse. */
function usageFromEdges(head: string, tail: string): LlmUsage {
  const number = (name: string, text = tail) => {
    const match = new RegExp(`"${name}"\\s*:\\s*(\\d+)`).exec(text);
    return match ? { [name]: Number(match[1]) } : {};
  };
  const usage = normalizeUsage({
    ...number("prompt_tokens"),
    ...number("completion_tokens"),
    ...number("input_tokens"),
    ...number("output_tokens"),
    ...number("cached_tokens"),
    ...number("cache_read_input_tokens"),
    ...number("cache_creation_input_tokens"),
    ...number("promptTokenCount"),
    ...number("candidatesTokenCount"),
    ...number("total_input_tokens", head),
    ...number("total_output_tokens", head),
    ...number("total_thought_tokens", head),
    ...number("total_cached_tokens", head),
  });
  const cached = /"cached_tokens"\s*:\s*(\d+)/.exec(tail);
  if (cached && usage.cachedInputTokens === undefined) {
    usage.cachedInputTokens = Number(cached[1]);
  }
  const model = topLevelModel(head);
  return { ...usage, ...(model ? { model } : {}) };
}

/** Longest stream line examined, in bytes. Longer lines carry content, not usage. */
const MAX_SSE_LINE = 1024 * 1024;

/**
 * Reads a server-sent event stream as it passes through, one line at a time.
 *
 * Only `data:` lines that can carry usage or a model are parsed - the first
 * event, and any that mention `usage` - so a long stream of text deltas costs
 * a substring search per line rather than a parse.
 *
 * A line still arriving is held as bytes, copied, and decoded once it is
 * whole: grown a chunk at a time as a string, a line sent a byte at a time
 * would be a million string objects. A line feed is never part of another
 * UTF-8 character, so the bytes split into lines as the text does.
 */
export class SseUsageReader {
  private readonly decoder = new TextDecoder();
  private pending = new Bytes(MAX_SSE_LINE);
  private skipping = false;
  private usage: LlmUsage = {};
  private sawEvent = false;
  /** When the first content event arrived, for time to first token. */
  firstEventAt: number | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {}

  push(chunk: Uint8Array): void {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) {
        break;
      }
      if (this.skipping) {
        // The oversized line ends here, unread.
        this.skipping = false;
      } else if (this.pending.size === 0) {
        this.line(this.decoder.decode(chunk.subarray(start, newline)));
      } else {
        this.pending.append(chunk.subarray(start, newline));
        this.line(this.decoder.decode(this.pending.view()));
      }
      this.pending.clear();
      start = newline + 1;
    }
    if (this.skipping || start === chunk.byteLength) {
      return;
    }
    if (this.pending.size + chunk.byteLength - start > MAX_SSE_LINE) {
      // An oversized line is content; drop it until its end comes past.
      this.pending.clear();
      this.skipping = true;
      return;
    }
    this.pending.append(chunk.subarray(start));
  }

  finish(): LlmUsage {
    if (this.pending.size > 0 && !this.skipping) {
      this.line(this.decoder.decode(this.pending.view()));
    }
    this.pending.clear();
    return this.usage;
  }

  private line(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.startsWith("data:")) {
      return;
    }
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") {
      return;
    }
    this.firstEventAt ??= this.now();
    const first = !this.sawEvent;
    this.sawEvent = true;
    if (!first && !data.includes("sage")) {
      return;
    }
    try {
      this.usage = mergeUsage(this.usage, usageFromDocument(JSON.parse(data)));
    } catch {
      /* not JSON, or not ours to read */
    }
  }
}

/** Largest event-stream message examined. Bedrock's usage event is a few hundred bytes. */
const MAX_EVENT_MESSAGE = 1024 * 1024;

/**
 * The model's own event in a chunk of Bedrock's InvokeModelWithResponseStream
 * reply, which carries it in base64. Any other payload is returned as it is.
 */
function unwrapChunk(payload: string): string {
  const chunk = /"bytes"\s*:\s*"([^"]*)"/.exec(payload);
  return chunk ? Buffer.from(chunk[1], "base64").toString() : payload;
}

/**
 * Reads an AWS event stream - Bedrock's ConverseStream reply, or a Claude
 * model's InvokeModelWithResponseStream one - as it passes through, one
 * message at a time.
 *
 * Each message is a 12-byte prelude (its total length, its headers' length,
 * a checksum), the headers, a JSON payload and a closing checksum. Only
 * payloads that mention `usage` are parsed: Bedrock reports it once, in the
 * closing `metadata` event, beside the input as in its Converse reply. Claude
 * reports it as in Anthropic's own stream, in the events the chunks hold.
 */
export class EventStreamUsageReader {
  private readonly decoder = new TextDecoder();
  private pending = new Bytes(MAX_EVENT_MESSAGE);
  /** Bytes of an oversized message still to let pass unread. */
  private skip = 0;
  private usage: LlmUsage = {};
  /** When the first event arrived, for time to first token. */
  firstEventAt: number | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {}

  push(chunk: Uint8Array): void {
    if (this.skip >= chunk.byteLength) {
      this.skip -= chunk.byteLength;
      return;
    }
    this.pending.append(chunk.subarray(this.skip));
    this.skip = 0;
    const view = this.pending.view();
    let offset = 0;
    while (view.byteLength - offset >= 4) {
      const total = new DataView(
        view.buffer,
        view.byteOffset + offset,
      ).getUint32(0);
      if (total < 16) {
        // Not an event stream after all: nothing more of it is read.
        this.skip = Infinity;
        offset = view.byteLength;
        break;
      }
      const available = view.byteLength - offset;
      if (total > MAX_EVENT_MESSAGE && available < total) {
        this.skip = total - available;
        offset = view.byteLength;
        break;
      }
      if (available < total) {
        break;
      }
      if (total <= MAX_EVENT_MESSAGE) {
        this.message(view.subarray(offset, offset + total));
      }
      offset += total;
    }
    if (offset > 0) {
      const rest = view.slice(offset);
      this.pending.clear();
      this.pending.append(rest);
    }
  }

  finish(): LlmUsage {
    this.pending.clear();
    return this.usage;
  }

  private message(message: Uint8Array): void {
    this.firstEventAt ??= this.now();
    const headersLength = new DataView(
      message.buffer,
      message.byteOffset,
    ).getUint32(4);
    const payload = unwrapChunk(
      this.decoder.decode(
        message.subarray(12 + headersLength, message.byteLength - 4),
      ),
    );
    if (!payload.includes("sage")) {
      return;
    }
    try {
      this.usage = mergeUsage(
        this.usage,
        usageFromDocument(JSON.parse(payload)),
      );
    } catch {
      /* not JSON, or not ours to read */
    }
  }
}

/**
 * Bytes copied in as they arrive, into one buffer that doubles as it fills -
 * up to `expected`, past it only as far as is needed.
 */
class Bytes {
  private buffer = new Uint8Array(0);
  size = 0;

  constructor(private readonly expected: number) {}

  append(chunk: Uint8Array): void {
    const needed = this.size + chunk.byteLength;
    if (needed > this.buffer.byteLength) {
      const grown = new Uint8Array(
        Math.max(
          needed,
          Math.min(Math.max(this.buffer.byteLength * 2, 1024), this.expected),
        ),
      );
      grown.set(this.view());
      this.buffer = grown;
    }
    this.buffer.set(chunk, this.size);
    this.size = needed;
  }

  view(): Uint8Array {
    return this.buffer.subarray(0, this.size);
  }

  /** Empties it, and lets a large buffer go rather than keep it for later. */
  clear(): void {
    this.size = 0;
    if (this.buffer.byteLength > 64 * 1024) {
      this.buffer = new Uint8Array(0);
    }
  }
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const whole = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    whole.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return whole;
}

function keepTail(
  tail: Uint8Array | undefined,
  chunk: Uint8Array,
  limit: number,
): Uint8Array {
  if (chunk.byteLength >= limit) {
    return chunk.slice(chunk.byteLength - limit);
  }
  const previous = tail ?? new Uint8Array();
  const keep = Math.min(previous.byteLength, limit - chunk.byteLength);
  const next = new Uint8Array(keep + chunk.byteLength);
  next.set(previous.subarray(previous.byteLength - keep), 0);
  next.set(chunk, keep);
  return next;
}
