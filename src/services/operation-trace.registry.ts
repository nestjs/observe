import { IntrinsicException, Logger, RequestMethod } from "@nestjs/common";
import { AsyncLocalStorage } from "async_hooks";
import { activeSliceRecorder } from "../profiling/span-slice-recorder.js";
import { uuidv7 } from "../utils/uuid-v7.util.js";
import { JobSnapshot } from "../interfaces/index.js";
import { RequestSnapshot } from "../interfaces/request-snapshot.interface.js";
import { CreateObserveModuleOptions } from "../interfaces/observe-options.interface.js";
import {
  CompleteTraceEventNode,
  OngoingTraceEventNode,
} from "../interfaces/trace-events.interfaces.js";
import { TraceSpanDelegate } from "../trace-span.delegate.js";
import { KeyOf } from "../types/key-of.type.js";
import { CodeFrame, collectCodeFrames } from "../utils/source-context.util.js";
import { readStack } from "../utils/error-stack.util.js";
import { fallbackOperationId } from "../utils/fallback-operation-id.util.js";
import { fitToLength } from "../utils/fit-to-length.util.js";
import { LogRedactor } from "../utils/log-redactor.js";
import type { TraceContext } from "../utils/trace-context.util.js";
import { CALLER_METADATA_KEY } from "../observe.constants.js";
import { copyStore } from "../utils/store-copy.util.js";
import {
  collapseRepeatedSpans,
  DEFAULT_SPAN_COLLAPSE,
  SpanCollapseSettings,
} from "./collapse-repeated-spans.util.js";
import { SkipSpansPredicate } from "./skip-spans.util.js";

const SNAPSHOT_COMPLETION_TIMEOUT_MS = 1000;

/**
 * Deepest a span is nested in the tree that is shipped, root span included.
 *
 * Far past any call chain written by hand, and about a ninth of the depth at
 * which the first walk of a tree - building it for shipping, collapsing it,
 * encoding it, serialising the batch it rides in - runs out of stack. Async
 * recursion is traced level by level (the instance decorator only keeps a
 * synchronous call out of the tree), so a method that awaits and then calls
 * itself once per level of a client's JSON body nested its spans as deep as
 * the body was, and the batch's `JSON.stringify` threw away every other
 * operation of the flush window with it.
 */
const MAX_SPAN_DEPTH = 256;

/**
 * A node as the registry keeps it while its trace is open: with its depth,
 * which nothing outside the registry reads and `toShippedNode` leaves out.
 */
type TrackedNode = OngoingTraceEventNode & { depth: number };

/**
 * Tag under which a snapshot records how many spans were left out of its tree
 * because they had not ended when it was shipped - the spans still open and
 * everything recorded under them.
 *
 * A tag for the same reason `SPAN_COLLAPSED_TAG` is one: `tags` is already on
 * every snapshot and already declared by the collector's contract, so no
 * collector release has to come first. Absent on a snapshot shipped whole.
 */
export const UNFINISHED_SPANS_TAG = "observe.unfinishedSpans";

/**
 * Tag under which a snapshot records how many spans were never opened because
 * it had already opened `MAX_SPANS_PER_TRACE`. A tag for the reason
 * `UNFINISHED_SPANS_TAG` is one. Absent on a snapshot that stayed under it.
 */
export const UNRECORDED_SPANS_TAG = "observe.unrecordedSpans";

/**
 * Most spans one operation opens, manual ones included. Past it a traced
 * call runs as it would untraced, and is counted under `UNRECORDED_SPANS_TAG`.
 *
 * Every span is a node, an id and a map entry the registry holds until the
 * operation ends - about 300 bytes - and `spanCollapse` bounds only what is
 * shipped, once it has ended. So a handler that calls a provider once per
 * element of a list it was sent let the sender decide how much the agent
 * held: one 12 MB WebSocket message ran a process out of heap, and an HTTP
 * body within the default limit stalled the event loop for seconds as its
 * spans were collapsed. Ten thousand is far past what a request makes and
 * what the collapsed tree shows, and about 3 MB per open operation.
 */
const MAX_SPANS_PER_TRACE = 10_000;

type TraceId = string;
type SnapshotWithSignal = (RequestSnapshot | JobSnapshot) & {
  /**
   * Internal counter to track references to this snapshot.
   */
  refsCounter: number;
  /**
   * Used to determine when the snapshot is complete.
   * When `refsCounter` equals `refsMarkedAsComplete`, the snapshot is complete.
   */
  refsMarkedAsComplete: number;
  /**
   * Status code stood in for a root span that threw, on protocols that carry no
   * status code of their own (RPC, gRPC). Without one the backend counts the
   * failure as neither handled nor unhandled - its aggregates bucket by status
   * code alone - so a failing message pattern reports zero errors of either
   * kind.
   */
  errorStatusCode?: number;
  /**
   * `errorStatusCode` as an outgoing call's span with no span around it
   * would set it - see `endTrace` for when it counts.
   */
  outgoingErrorStatusCode?: number;
  /**
   * The name `TracerService.setOperationId` gave the operation, put in place
   * on hand-off. Held apart until then so that the transport's own naming -
   * the route hook, which fires after middleware, and the GraphQL root field -
   * cannot overwrite it, and so the name it replaces is still known when it
   * is applied.
   */
  customOperationId?: string;
  /**
   * Set by `keepWithoutSpans`: the operation is reported even if no span was
   * recorded under it, which `endTrace` otherwise takes to mean no handler
   * ran.
   */
  keptWithoutSpans?: true;
  /**
   * How many errors this operation has recorded in full, through
   * `captureError` or on a failed root span - see
   * `MAX_CAPTURED_ERRORS_PER_TRACE`. Absent until the first.
   */
  capturedErrors?: number;
  /**
   * How many spans were not opened because the operation had already opened
   * `MAX_SPANS_PER_TRACE` - shipped as `UNRECORDED_SPANS_TAG`. Absent until
   * the first.
   */
  unrecordedSpans?: number;
};

/**
 * Most errors one operation records in full, as many as repeated siblings it
 * takes to collapse a group (`spanCollapse.threshold`) - through
 * `captureError` and on failed root spans alike, from one budget.
 *
 * Building a payload redacts the message and the stack, which repeats the
 * message, so a handler reporting each rejected row of a client's list paid
 * rows x message length on the request thread - seconds for one 100 kB body -
 * and, captured on a span per row, kept every payload until the flush. A
 * failed root span builds one too, and a trace has as many root spans as
 * calls made outside a live caller: from an Observable a handler returned,
 * from the resolvers of a GraphQL document that opens with a fragment. A
 * call per element of the client's list, each failure caught, held hundreds
 * of megabytes for one request. Past the limit a span is still marked as
 * failed and its tags still merge; it only goes without the details.
 */
const MAX_CAPTURED_ERRORS_PER_TRACE = 20;

/**
 * An error the business logic did not model. `IntrinsicException` is what Nest
 * itself uses to tell a deliberately raised failure from a leaked one.
 */
const UNHANDLED_ERROR_STATUS_CODE = 500;

/**
 * A failure the handler raised on purpose. 4xx is what the backend's aggregates
 * count as handled; the exact code only matters when the exception carries one.
 */
const HANDLED_ERROR_STATUS_CODE = 400;

/** Runs span bookkeeping whose failure must not reach the caller. */
function ignoreFailure(fn: () => unknown): void {
  try {
    fn();
  } catch {
    // The span is a side effect of the call, not part of its outcome.
  }
}

/**
 * The most of an error's message, and of its stack, that is recorded.
 *
 * Both are as long as whoever threw made them, and a message that quotes the
 * request - `No product with sku ${sku}` - is as long as a client made it. V8
 * repeats the message at the head of the stack, and a failed operation carries
 * the error on its root span and on itself, so uncut, each such request held
 * its text four times over until the flush - and the flush, which writes the
 * batch to a 16 MB slot, threw the whole batch away over a few of them.
 */
const MAX_ERROR_MESSAGE_LENGTH = 4 * 1024;
const MAX_ERROR_STACK_LENGTH = 8 * 1024;
/**
 * How much of a cut stack's head is kept - the error's name and the start of
 * its message. The rest of the limit goes to its tail, the frames.
 */
const ERROR_STACK_HEAD_LENGTH = 2 * 1024;
const ERROR_TEXT_CUT = "... [truncated by observe]";
/** How much of a cut stack's tail is kept: what its head leaves. */
const ERROR_STACK_TAIL_LENGTH =
  MAX_ERROR_STACK_LENGTH - ERROR_STACK_HEAD_LENGTH - ERROR_TEXT_CUT.length;

/** The first `length` characters, not ending in half a surrogate pair. */
function headOf(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

/**
 * Its own copy of a cut: a slice keeps the whole of the text it was taken
 * from alive for as long as the slice itself is.
 */
function copyOf(text: string): string {
  return Buffer.from(text, "utf8").toString("utf8");
}

/** An error's message, cut to the most of it that is recorded. */
function fitErrorMessage(message: string): string {
  if (
    typeof message !== "string" ||
    message.length <= MAX_ERROR_MESSAGE_LENGTH
  ) {
    return message;
  }
  return copyOf(
    headOf(message, MAX_ERROR_MESSAGE_LENGTH - ERROR_TEXT_CUT.length) +
      ERROR_TEXT_CUT,
  );
}

/**
 * An error's stack, cut to the most of it that is recorded: its head and its
 * tail, since a stack opens with the message and closes with the frames,
 * which a cut message would otherwise push out of it altogether. The tail
 * starts on a line of its own where it can.
 */
function fitErrorStack(stack: string | undefined): string | undefined {
  if (typeof stack !== "string" || stack.length <= MAX_ERROR_STACK_LENGTH) {
    return stack;
  }
  return copyOf(
    headOf(stack, ERROR_STACK_HEAD_LENGTH) +
      ERROR_TEXT_CUT +
      stack.slice(tailStartOf(stack, stack.length - ERROR_STACK_TAIL_LENGTH)),
  );
}

/**
 * Where the kept tail of a stack starts, at or after `from`: on a line of its
 * own where it can, and never on the second half of a surrogate pair.
 */
function tailStartOf(stack: string, from: number): number {
  const line = stack.indexOf("\n", from);
  if (line !== -1) {
    return line;
  }
  const first = stack.charCodeAt(from);
  return first >= 0xdc00 && first <= 0xdfff ? from + 1 : from;
}

/**
 * How much more of an error's text the redactor is shown than is recorded,
 * on each side of a cut made before it redacts.
 *
 * Redacting a whole message and stack cost as much as they were long - a
 * message quoting a 100 kB request field, and the stack that repeats it -
 * for a payload that keeps 4 kB and 8 kB of them. So text this much longer
 * than what is kept is cut first, and redacted cut. A cut through a secret
 * leaves pieces no rule recognises, though, and masking shortens the text in
 * front of the cut - a long `token=AAAA…` becomes `token=[REDACTED]` - which
 * can bring a piece into what is kept. The piece sits on the edge of the cut,
 * so this much of the redacted text along that edge is dropped as well. A
 * secret longer than this that a cut splits can still leave its start
 * behind, as with the log forwarder's `REDACTION_LOOKAHEAD`.
 */
const ERROR_TEXT_LOOKAHEAD = 4 * 1024;

type Redact = (text: string) => string;

/** An error's message, redacted and cut to the most of it that is recorded. */
function redactErrorMessage(message: string, redact: Redact): string {
  const shown = MAX_ERROR_MESSAGE_LENGTH + ERROR_TEXT_LOOKAHEAD;
  if (message.length <= shown) {
    // Cut once redacted, so no rule is handed half of what it matches.
    return fitErrorMessage(redact(message));
  }
  const redacted = redact(headOf(message, shown));
  const kept = Math.min(
    MAX_ERROR_MESSAGE_LENGTH - ERROR_TEXT_CUT.length,
    redacted.length - ERROR_TEXT_LOOKAHEAD,
  );
  return copyOf(headOf(redacted, Math.max(0, kept)) + ERROR_TEXT_CUT);
}

/**
 * An error's stack, redacted and cut to the most of it that is recorded - as
 * `fitErrorStack` cuts it, from a head and a tail redacted apart when the
 * stack is long enough to cut before redacting.
 */
function redactErrorStack(
  stack: string | undefined,
  redact: Redact,
): string | undefined {
  if (stack === undefined) {
    return undefined;
  }
  if (stack.length <= MAX_ERROR_STACK_LENGTH + 2 * ERROR_TEXT_LOOKAHEAD) {
    return fitErrorStack(redact(stack));
  }
  const head = redact(
    headOf(stack, ERROR_STACK_HEAD_LENGTH + ERROR_TEXT_LOOKAHEAD),
  );
  let tailFrom = stack.length - ERROR_STACK_TAIL_LENGTH - ERROR_TEXT_LOOKAHEAD;
  const first = stack.charCodeAt(tailFrom);
  if (first >= 0xdc00 && first <= 0xdfff) {
    tailFrom += 1;
  }
  const tail = redact(stack.slice(tailFrom));
  const keptHead = Math.min(
    ERROR_STACK_HEAD_LENGTH,
    head.length - ERROR_TEXT_LOOKAHEAD,
  );
  const keptTail = tailStartOf(
    tail,
    Math.max(ERROR_TEXT_LOOKAHEAD, tail.length - ERROR_STACK_TAIL_LENGTH),
  );
  return copyOf(
    headOf(head, Math.max(0, keptHead)) + ERROR_TEXT_CUT + tail.slice(keptTail),
  );
}

/**
 * Longest span name the collector takes - the encoder's own limit, which it
 * cuts every name to on the way out.
 */
const MAX_SPAN_NAME_LENGTH = 255;

/**
 * Longest manual span name that is read to be cut. A name is as long as the
 * code that opened the span made it, often from a string of a client's, and
 * a name built by concatenation is written out whole the first time any of
 * it is read - so a span per row of a client's list, each named after a long
 * string, cost rows x length on the request thread, however little of each
 * name was kept. A longer one is recorded by its length alone.
 */
const MAX_READ_SPAN_NAME_LENGTH = 4 * 1024;

/** A manual span's name, as its node holds it until the trace ships. */
function fitManualSpanName(name: string): string {
  // Typed, but passed from code nothing checks at run time; left as it is.
  if (typeof name !== "string" || name.length <= MAX_SPAN_NAME_LENGTH) {
    return name;
  }
  if (name.length > MAX_READ_SPAN_NAME_LENGTH) {
    return `[span name of ${name.length} characters]`;
  }
  return fitToLength(name, MAX_SPAN_NAME_LENGTH);
}

/**
 * A thrown value, or an error's message, as text - whatever it is.
 *
 * Neither is what its type says for certain. A microservice client rejects
 * with the JSON object the remote service sent as its error, and a driver
 * copies a server reply's fields onto the error it throws; `String()` throws
 * on `{"toString": 1}`, and that was thrown back at the code recording the
 * failure - a handler that reported it and answered with a fallback
 * answered 500 instead.
 */
function toErrorText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    // oxlint-disable-next-line typescript/no-base-to-string -- recorded as `String()` always recorded it
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return "[unprintable value]";
    }
  }
}

/**
 * An error's stack, when it has one that is text - read without fixing the
 * message in it, for an exception filter still to run (`readStack`).
 */
function stackOf(error: Error): string | undefined {
  try {
    const stack: unknown = readStack(error);
    return typeof stack === "string" ? stack : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An error's `name` and `code`, when they can be read and are text - what,
 * with its message, opens its stack (see `collectCodeFrames`). A driver
 * error copies a server reply's fields onto itself, so either may be
 * anything, or a getter that throws.
 */
function stackHeaderOf(error: unknown): { name?: string; code?: string } {
  const header: { name?: string; code?: string } = {};
  try {
    const { name, code } = error as { name?: unknown; code?: unknown };
    if (typeof name === "string") {
      header.name = name;
    }
    if (typeof code === "string") {
      header.code = code;
    }
  } catch {
    // Read as far as it could be; the stack is then unlikely to match.
  }
  return header;
}

/** The name of a thrown value's class, when it can be read. */
function classNameOf(error: unknown): string | undefined {
  try {
    const constructor = (error as { constructor?: unknown } | null | undefined)
      ?.constructor;
    if (typeof constructor !== "function") {
      return undefined;
    }
    const name: unknown = constructor.name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/** An absolute-form request target: `http://api.example.com/graphql?query=`. */
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:\/\//i;

/**
 * The URL of a request that nothing named - no route, no GraphQL resolver -
 * without its query string.
 *
 * Its query string is masked by parameter name only, and nothing says what
 * it holds: over GET, a GraphQL endpoint's is the operation itself, string
 * literals and `variables` included, which the GraphQL agent's request hook
 * blanks - and the hook did not run for a request that is still unnamed: a
 * middleware refused it, it is a persisted query sent by its hash, or the
 * endpoint is one the hook is not registered for. Anything that is not a
 * request target - a GraphQL document - is left as it is.
 */
function withoutQueryString(
  originalUrl: string | undefined,
): string | undefined {
  if (
    typeof originalUrl !== "string" ||
    !(originalUrl.startsWith("/") || ABSOLUTE_URL.test(originalUrl))
  ) {
    return originalUrl;
  }
  const queryAt = originalUrl.indexOf("?");
  return queryAt === -1 ? originalUrl : originalUrl.slice(0, queryAt);
}

/** A node and everything below it. */
function countNodes(node: {
  children?: Array<CompleteTraceEventNode | OngoingTraceEventNode>;
}): number {
  let count = 1;
  for (const child of node.children ?? []) {
    count += countNodes(child);
  }
  return count;
}

/** Whether an object has an own enumerable key, as `Object.keys` counts them. */
function hasOwnKeys(value: object): boolean {
  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      return true;
    }
  }
  return false;
}

/**
 * A span as it is shipped: a new node holding what the encoder reads, and
 * none of the registry's bookkeeping - `type`, `startTime`, `parent` - nor a
 * `tags` or `children` with nothing in them.
 *
 * Built afresh instead of deleting those from the live node, which sent every
 * span into V8's slow dictionary mode. Fields are added in one order, so the
 * shipped nodes share a handful of shapes and stay fast for what reads them
 * next: collapsing, encoding. A node that never ended, which only a trace
 * whose starts and ends were miscounted can still hold here, goes without a
 * duration, as it always did - and without the `parent` that made such a tree
 * impossible to serialise.
 */
function toShippedNode(
  node: CompleteTraceEventNode | OngoingTraceEventNode,
): CompleteTraceEventNode {
  const shipped = {
    origin: node.origin,
    className: node.className,
    methodKey: node.methodKey,
    startOffset: node.startOffset,
  } as CompleteTraceEventNode;
  if (node.name !== undefined) {
    shipped.name = node.name;
  }
  if (node.children && node.children.length > 0) {
    shipped.children = node.children.map(toShippedNode);
  }
  if (node.spanId !== undefined) {
    shipped.spanId = node.spanId;
  }
  if (node.tags && hasOwnKeys(node.tags)) {
    shipped.tags = node.tags;
  }
  if ("duration" in node) {
    shipped.duration = node.duration;
  }
  if (node.error !== undefined) {
    shipped.error = node.error;
  }
  return shipped;
}

export class OperationTraceRegistry {
  private readonly traceSnapshots: Map<TraceId, SnapshotWithSignal> = new Map();
  // Keyed by `string | undefined` because a root span has no caller: entries
  // are only ever stored under a real span id, but the lookup domain includes
  // "no caller", which is a legitimate miss rather than a type error.
  private readonly callerIdsByTraceId: Map<
    TraceId,
    Map<string | undefined, OngoingTraceEventNode>
  > = new Map();
  private readonly logger = new Logger(OperationTraceRegistry.name);
  /**
   * An application started without `instrument` fails this way on *every*
   * request, and the guidance below is long enough that repeating it verbatim
   * would bury everything else in the log. Full text once, one line after.
   */
  private hasReportedMissingInstrumentation = false;
  /**
   * Set by `markInstrumented` the first time the instance decorator of the
   * `instrument` that shares this registry runs. Until then an operation
   * that ends with a name and no spans is a sign that `instrument` never
   * reached NestFactory; after it, it is not - see `endTrace`.
   */
  private instrumented = false;
  /** See `reportSpanDepthLimit`. */
  private hasReportedSpanDepthLimit = false;
  /** See `reportCapturedErrorLimit`. */
  private hasReportedCapturedErrorLimit = false;
  /** See `countUnrecordedSpan`. */
  private hasReportedSpanLimit = false;
  /**
   * Root spans of outgoing calls - a query, an HTTP call - that ended with
   * an error. See `endTrace` for what they decide.
   */
  private readonly failedOutgoingRoots = new WeakSet<object>();
  /**
   * The status code each root span that threw stands for. An operation with
   * several - the operations of a batched GraphQL request, side by side - is
   * reported with the error of the first, and so with its status: the one
   * the last to end set left a 500's error filed as a 401.
   */
  private readonly rootErrorStatusCodes = new WeakMap<object, number>();
  /**
   * Applied to every tree as it is plucked. Defaults are live from
   * construction rather than waiting for `configureSpanCollapse`, so a
   * registry the module has not (yet) configured still bounds what it ships.
   */
  private spanCollapse: SpanCollapseSettings | undefined =
    DEFAULT_SPAN_COLLAPSE;
  /**
   * `skipSpans`, resolved. Undefined - the default - ships every tree.
   */
  private skipSpans: SkipSpansPredicate | undefined;
  /**
   * A `skipSpans` function that throws does so on every request, so the
   * failure is reported once rather than once per request.
   */
  private hasReportedSkipSpansFailure = false;
  /**
   * A slice recorder that fails to close one span is likely to fail on every
   * span, so the failure is reported once rather than once per span.
   */
  private hasReportedSliceExitFailure = false;
  /**
   * Scrubs error messages and stacks before they are attached to a span.
   *
   * On by default, with the same defaults the log forwarder uses, for the
   * same reason: an error is at least as likely a carrier of a secret as a
   * log line - a driver error quoting a DSN with the password in it, a fetch
   * failure quoting a URL with a token in it - and an error payload is shipped
   * whether or not log forwarding is on. Null only when redaction has been
   * switched off explicitly.
   */
  private redactor: LogRedactor | null = new LogRedactor();
  /**
   * The W3C trace context each operation arrived with, by snapshot.
   *
   * Beside the snapshot rather than on it: both encoders map every key a
   * snapshot has onto the wire, and the collector refuses a batch carrying a
   * key it does not know. The snapshot object `startTrace` builds is the one
   * `pluckSnapshot` hands out, so whoever receives it can still look its
   * context up - and the entry goes when the snapshot does.
   */
  private readonly traceContexts = new WeakMap<object, TraceContext>();

  constructor(
    private readonly als: AsyncLocalStorage<
      Map<KeyOf<{ [CALLER_METADATA_KEY]: string }>, unknown>
    >,
    private readonly sourceContext: CreateObserveModuleOptions["sourceContext"] = true,
  ) {}

  /**
   * Sets how repeated siblings are collapsed on the way out, or switches it
   * off with `undefined`. Called by the module once `ObserveOptions` have
   * resolved, which is after this instance exists: the registry is built
   * before the DI container so the instrumentation hook can hold it.
   */
  configureSpanCollapse(settings: SpanCollapseSettings | undefined): void {
    this.spanCollapse = settings;
  }

  /**
   * Sets which finished operations ship without their spans, or none with
   * `undefined`. Called by the module alongside `configureSpanCollapse`, for
   * the same reason.
   */
  configureSkipSpans(predicate: SkipSpansPredicate | undefined): void {
    this.skipSpans = predicate;
  }

  /**
   * Applies the resolved `redaction` options to error payloads, or switches
   * redaction off with `null`. Called by the module alongside
   * `configureSpanCollapse`, for the same reason.
   */
  configureRedaction(redactor: LogRedactor | null): void {
    this.redactor = redactor;
  }

  /**
   * The redactor error payloads go through, for a caller adding to one - so
   * what it adds is held to the same rules as the rest of the payload.
   */
  getRedactor(): LogRedactor | null {
    return this.redactor;
  }

  /**
   * Builds the error payload attached to a span or snapshot, including the source
   * around each in-app frame when source context is enabled.
   */
  private toErrorPayload(error: Error | string | object) {
    const raw =
      error instanceof Error
        ? { message: toErrorText(error.message), stack: stackOf(error) }
        : { message: toErrorText(error), stack: undefined };
    // Redacted here, at the one point every error payload passes through.
    const redactor = this.redactor;
    const redact: Redact = redactor
      ? (text) => redactor.redactMessage(text)
      : (text) => text;
    const payload = {
      message: redactErrorMessage(raw.message, redact),
      stack: redactErrorStack(raw.stack, redact),
    };

    const result: {
      cls?: string;
      message: string;
      stack?: string;
      codeFrames?: CodeFrame[];
      tags?: Record<string, string | number | boolean>;
    } = payload;

    const cls = classNameOf(error);
    if (cls !== undefined) {
      result.cls = cls;
    }

    if (this.sourceContext !== false) {
      const settings = this.sourceContext === true ? {} : this.sourceContext;
      // Read off the raw stack with the raw message, and the error's name and
      // code: together they are the header that marks where the frames
      // start, and it only matches the stack it was written into. Nothing of
      // them is shipped from here - just the file positions. Source is as
      // likely to hold a literal secret as a message is, and goes to the
      // same place.
      const codeFrames = collectCodeFrames(raw.stack, {
        ...settings,
        message: raw.message,
        ...stackHeaderOf(error),
        redactor: this.redactor ?? undefined,
      });
      if (codeFrames) {
        result.codeFrames = codeFrames;
      }
    }

    return result;
  }

  /**
   * Whether a trace is open under this key - for a caller about to open one
   * under an id it adopted rather than minted, which a second operation in
   * this process may already hold.
   */
  hasTrace(traceId: TraceId): boolean {
    return this.traceSnapshots.has(traceId);
  }

  /**
   * Whether a span of the trace has started and not yet ended - what tells a
   * transport whether completing the trace can happen now or should give
   * that span a moment to close. False for a trace that is not open at all.
   */
  hasOpenSpans(traceId: TraceId): boolean {
    const snapshot = this.traceSnapshots.get(traceId);
    return (
      snapshot !== undefined &&
      snapshot.refsCounter > snapshot.refsMarkedAsComplete
    );
  }

  /**
   * Whether the trace's operation has been named yet - by the route the
   * request was routed to, or by a GraphQL operation that labelled it. False
   * for a trace that is not open.
   */
  hasOperationId(traceId: TraceId): boolean {
    const snapshot = this.traceSnapshots.get(traceId) as
      | Partial<RequestSnapshot>
      | undefined;
    return snapshot?.operationId != null;
  }

  startTrace(
    traceId: TraceId,
    data:
      | Omit<
          RequestSnapshot,
          "traces" | "startTimestamp" | "calledAt" | "traceId"
        >
      | Omit<JobSnapshot, "duration">,
    /**
     * The trace id the snapshot reports under, when it is not the registry
     * key - a job inheriting the id of the operation that enqueued it.
     */
    reportedTraceId: string = traceId,
    /** The `traceparent` the operation arrived with, when it had one. */
    traceContext?: TraceContext,
  ): void {
    if (this.traceSnapshots.has(traceId)) {
      this.logger.warn(
        `Trace already started for traceId: "${traceId}". Overwriting existing trace.`,
      );
      this.traceSnapshots.delete(traceId);
      this.callerIdsByTraceId.delete(traceId);
    }

    const snapshot: SnapshotWithSignal = {
      ...data,
      traceId: reportedTraceId,
      calledAt: new Date().toISOString(),
      startTimestamp: performance.now(),
      traces: [],
      refsCounter: 0,
      refsMarkedAsComplete: 0,
    };
    this.traceSnapshots.set(traceId, snapshot);
    if (traceContext) {
      this.traceContexts.set(snapshot, traceContext);
    }
  }

  /**
   * The `traceparent` a snapshot's operation arrived with, if it had one -
   * for the exporter, which puts the operation under the caller's span.
   */
  traceContextOf(snapshot: object): TraceContext | undefined {
    return this.traceContexts.get(snapshot);
  }

  endTrace(traceId: string): void;
  endTrace(
    traceId: string,
    opts?: { statusCode?: number; userId?: string },
  ): void;
  endTrace(traceId: string, opts?: { status?: JobSnapshot["status"] }): void;
  endTrace(
    traceId: string,
    opts:
      | { statusCode?: number; userId?: string }
      | { status?: JobSnapshot["status"] } = {},
  ): void {
    const snapshot = this.traceSnapshots.get(traceId);
    if (!snapshot) {
      return;
    }

    if (snapshot.traces.length === 0) {
      if ("operationId" in snapshot && !this.instrumented) {
        // An operationId means the operation was routed to a handler, and
        // zero traces means nothing recorded a span for it. With the instance
        // decorator never run in this process, both at once has one cause:
        // `instrument` never reached NestFactory.
        //
        // Dropped before the line is written, not after: a logger taken from
        // the container is wrapped like any provider and writes inside this
        // operation's async store, so with the trace still registered every
        // call it makes on itself opened a span here - in a span map nothing
        // would ever free again.
        this.abandonTrace(traceId);
        this.reportMissingInstrumentation(snapshot);
        return;
      }

      // Instrumented, a routed operation can still end before anything that
      // records a span ran: a request-scoped provider whose constructor
      // throws fails the request while Nest resolves the handler's instance,
      // ahead of every guard, interceptor and the handler itself. A transport
      // that reports a failed status code says how it ended, so it is kept -
      // a 404 or a 500 with no spans under it, rather than a request missing
      // from the traces. Any other is dropped as before: one that reports
      // none (WS, RPC, a job) would ship looking successful, and a success
      // with no spans - a handler `skipInstrumentation` left alone - has
      // nothing to show.
      if (
        "operationId" in snapshot &&
        "statusCode" in opts &&
        typeof opts.statusCode === "number" &&
        opts.statusCode >= 400
      ) {
        snapshot.keptWithoutSpans = true;
      }

      // Ignore snapshots that have no traces as that means
      // the request didnt even have a handler in the first place - unless
      // the transport said the operation is complete without one.
      if (!snapshot.keptWithoutSpans) {
        this.abandonTrace(traceId);
        return;
      }
    }
    // Set by `startTrace` and deleted a few lines below, so it is always there
    // for a snapshot still in the registry. The fallback keeps a duration of 0
    // rather than a NaN that would poison every average built over it.
    const startTimestamp = snapshot.startTimestamp ?? performance.now();
    snapshot.duration = performance.now() - startTimestamp;

    const reportedStatusCode =
      "statusCode" in opts && typeof opts.statusCode === "number"
        ? opts.statusCode
        : undefined;
    // An outgoing call's error at the root (see `internalEndTraceStep`) may
    // have been caught and answered: a duplicate key turned into a 409, a
    // failed lookup into a 200 with a fallback. A transport that reports a
    // status code says how the operation ended, so there it does not stand in
    // for one; on one that reports none, it is all there is to go on. Of
    // several root spans that threw, the first gives the operation its error
    // below, and its status here.
    const firstFailure = snapshot.traces.find((trace) =>
      this.rootErrorStatusCodes.has(trace),
    );
    const errorStatusCode =
      "protocol" in snapshot
        ? (firstFailure && this.rootErrorStatusCodes.get(firstFailure)) ??
          snapshot.errorStatusCode ??
          (reportedStatusCode === undefined
            ? snapshot.outgoingErrorStatusCode
            : undefined)
        : undefined;

    // A root span that threw outranks a success status code reported by the
    // transport. Two cases need this. Transports that carry no status code of
    // their own (RPC, gRPC) end their trace without one at all, and the backend
    // buckets errors by status code alone - so a failing message pattern would
    // otherwise report zero handled *and* zero unhandled errors. GraphQL is the
    // sharper case: it answers 200 even when the resolver threw, reporting the
    // error in the body, so trusting the transport would give a service with a
    // failing resolver a flat zero error rate. 500 marks the failure as
    // unhandled, 4xx as deliberate.
    const statusCode =
      errorStatusCode !== undefined &&
      (reportedStatusCode === undefined || reportedStatusCode < 400)
        ? errorStatusCode
        : reportedStatusCode;

    if (typeof statusCode === "number") {
      this.setStatusCode(snapshot, statusCode);
    }

    if ("status" in opts && typeof opts.status === "string") {
      const jobSnapshot = snapshot as JobSnapshot;
      jobSnapshot.status = opts.status;
    }

    if ("userId" in opts && typeof opts.userId !== "undefined") {
      // Typed as a string, but a transport passes on what `getUserId`
      // returned, and `String()` throws on `{"toString": 1}`. Thrown here,
      // between ending the trace and plucking it, it left the trace
      // registered for good; the trace goes without a user id instead.
      let userId: string | undefined;
      try {
        // oxlint-disable-next-line typescript/no-unnecessary-type-conversion -- typed a string, but whatever `getUserId` returned
        userId = String(opts.userId);
      } catch {
        userId = undefined;
      }
      if (userId !== undefined) {
        (snapshot as RequestSnapshot).userId = userId;
      }
    }

    delete snapshot.startTimestamp; // Clean up to avoid confusion

    if (snapshot.traces && snapshot.traces.length > 0) {
      // The first root span that failed gives the operation its error. An
      // outgoing call's counts only where nothing else did and the operation
      // failed by its status - or reported none: otherwise its error was
      // caught and answered, and recording it as the operation's put the
      // driver's message, bound values and all, in place of what the
      // application returned.
      //
      // The first whose details were kept: past `MAX_CAPTURED_ERRORS_PER_TRACE`
      // a root span is marked as failed without them, and root spans are
      // listed in the order they started, not the order they failed. One that
      // failed without them still says the operation did, so an outgoing
      // call's error is not taken in its place.
      let outgoing: (typeof snapshot.traces)[number] | undefined;
      let found = false;
      for (const trace of snapshot.traces) {
        if (!("error" in trace) || !trace.error) {
          continue;
        }
        if (this.failedOutgoingRoots.has(trace)) {
          if (typeof trace.error === "object") {
            outgoing ??= trace;
          }
          continue;
        }
        found = true;
        if (typeof trace.error === "object") {
          snapshot.error = trace.error;
          break;
        }
      }
      if (
        !found &&
        typeof outgoing?.error === "object" &&
        (reportedStatusCode === undefined ||
          (typeof statusCode === "number" && statusCode >= 500))
      ) {
        snapshot.error = outgoing.error;
      }
    }
  }

  /**
   * Reports a handler that ran without instrumentation. The example is spelled
   * out because the fix is never in the file the developer is looking at: the
   * symptom appears in a controller, the cause is in `main.ts`.
   */
  private reportMissingInstrumentation(snapshot: RequestSnapshot): void {
    const method = snapshot.attributes?.method;
    const operation = method
      ? `${method} ${snapshot.operationId}`
      : snapshot.operationId;

    if (this.hasReportedMissingInstrumentation) {
      this.logger.error(
        `Operation "${operation}" produced no spans - the "instrument" option is still missing from NestFactory (traceId: "${snapshot.traceId}").`,
      );
      return;
    }
    this.hasReportedMissingInstrumentation = true;

    this.logger.error(
      [
        `Operation "${operation}" produced no spans, so this request is missing from your traces (traceId: "${snapshot.traceId}").`,
        `The handler ran, but none of its providers were instrumented - which happens when the "instrument" option never reaches NestFactory.`,
        ``,
        `Pass the instrument that createObserveModule() returns next to the module it belongs to:`,
        ``,
        `  // app.module.ts`,
        `  export const { ObserveModule, ObserveInstrument } = createObserveModule();`,
        ``,
        `  // main.ts`,
        `  const app = await NestFactory.create(AppModule, {`,
        `    instrument: ObserveInstrument,`,
        `  });`,
        ``,
        `NestFactory.createMicroservice() accepts the same option. Later occurrences of this error are logged on a single line.`,
      ].join("\n"),
    );
  }

  /**
   * Classifies a failed operation for transports that report no status code.
   *
   * `IntrinsicException` is the line Nest itself draws between a failure the
   * handler raised on purpose and one that leaked out of it, so it is the line
   * used here: intrinsic errors land in the handled bucket, everything else in
   * the unhandled one. An `HttpException` keeps its own code when that code
   * already reads as handled - a 5xx one would otherwise be counted against the
   * handler that deliberately raised it.
   */
  private toErrorStatusCode(error: Error | string | object): number {
    if (!(error instanceof IntrinsicException)) {
      return UNHANDLED_ERROR_STATUS_CODE;
    }

    const status = (error as { getStatus?: () => unknown }).getStatus?.();
    if (typeof status === "number" && status >= 400 && status < 500) {
      return status;
    }
    return HANDLED_ERROR_STATUS_CODE;
  }

  private setStatusCode(
    snapshot: RequestSnapshot | JobSnapshot,
    statusCode: number,
  ): void {
    const requestSnapshot = snapshot as RequestSnapshot;
    if (!requestSnapshot.attributes) {
      requestSnapshot.attributes = {};
    }
    requestSnapshot.attributes.statusCode = statusCode;
  }

  internalStartTraceStep(
    traceId: TraceId,
    className: string,
    methodKey: string,
    callerId: string | undefined,
    /**
     * An id minted ahead of the span - by an outbound call that had to name
     * its span in a `traceparent` before the span could be opened.
     */
    spanId?: string,
  ): string | undefined {
    const snapshot = this.traceSnapshots.get(traceId);
    if (!snapshot) {
      return undefined;
    }
    // No step, as for an operation that is not recorded: every caller then
    // runs the call untraced and closes nothing.
    if (snapshot.refsCounter >= MAX_SPANS_PER_TRACE) {
      this.countUnrecordedSpan(snapshot);
      return undefined;
    }
    snapshot.refsCounter += 1;

    const newNodeId = spanId ?? uuidv7();
    const startTime = performance.now();

    // Records which span owns the thread from here. A no-op unless continuous
    // profiling is on, and the only way profile samples can be attributed to a
    // span: V8 hands back a batch afterwards, so there is nothing to label at
    // the moment a sample fires.
    activeSliceRecorder()?.enter(traceId, newNodeId, startTime);
    const newNode: TrackedNode = {
      origin: "auto",
      type: "start",
      className,
      methodKey,
      startTime,
      startOffset: this.toStartOffset(snapshot, startTime),
      children: [],
      // The caller id doubles as the span id rather than a second identifier
      // being minted for it. That is what lets a log line name the span it was
      // written inside: the forwarder reads this exact value out of the async
      // store (CALLER_METADATA_KEY), so the two sides agree by construction
      // instead of by a timing heuristic. It costs a uuid per span on the wire.
      spanId: newNodeId,
      // Set where the node is attached; in the literal so every node has the
      // same shape from the start.
      depth: 1,
    };

    let refsByCaller = this.callerIdsByTraceId.get(traceId);
    this.attachToCaller(snapshot, refsByCaller, callerId, newNode);

    if (!refsByCaller) {
      refsByCaller = new Map<string, OngoingTraceEventNode>();
      this.callerIdsByTraceId.set(traceId, refsByCaller);
    }
    refsByCaller.set(newNodeId, newNode);

    return newNodeId;
  }

  /**
   * Nests a freshly opened node under its caller when that caller is still
   * live, and at the trace root otherwise.
   *
   * A caller that has already completed - its `type` is `"end"` - takes no
   * more children: its span is closed. That happens whenever a callee
   * outlives its caller - most commonly a handler that Nest bound
   * (`AsyncResource.bind` in its interceptors consumer) to the async context
   * of an interceptor whose `intercept()` returned synchronously. Fall back
   * to the root rather than throw into the request: the mirror case, a step
   * ending after its caller did, is already tolerated in
   * `internalEndTraceStep`. Auto and manual spans both attach through here, so
   * they share the tolerance.
   *
   * A node past `MAX_SPAN_DEPTH` is kept out of its caller's children, and so
   * out of the shipped tree, and everything opened under it goes the same
   * way. Nothing else about it changes: it still has its parent, so an error
   * it ends with is not taken for the operation's own, and it is still
   * registered and counted, so the calls under it find their caller and the
   * trace completes when it would have.
   */
  private attachToCaller(
    snapshot: SnapshotWithSignal,
    refsByCaller: Map<string | undefined, OngoingTraceEventNode> | undefined,
    callerId: string | undefined,
    newNode: TrackedNode,
  ): void {
    // Every node in the map was opened by this registry, with its depth.
    const caller = (callerId ? refsByCaller?.get(callerId) : undefined) as
      | TrackedNode
      | undefined;
    if (caller?.type === "start") {
      newNode.parent = caller;
      newNode.depth = caller.depth + 1;
      if (newNode.depth <= MAX_SPAN_DEPTH) {
        caller.children.push(newNode);
      } else {
        this.reportSpanDepthLimit(snapshot, newNode);
      }
    } else {
      // No (live) caller means insert trace at the root level
      snapshot.traces.push(newNode);
    }
  }

  /**
   * Once for the process: a chain that deep comes from one recursive method,
   * which recurses that deep on every request it is given the same input.
   * Flagged before the line is written, which an instrumented logger records
   * as one more span of the same chain.
   */
  private reportSpanDepthLimit(
    snapshot: SnapshotWithSignal,
    node: TrackedNode,
  ): void {
    if (this.hasReportedSpanDepthLimit) {
      return;
    }
    this.hasReportedSpanDepthLimit = true;
    this.logger.warn(
      `Trace "${snapshot.traceId}" is reported without the spans nested more than ${MAX_SPAN_DEPTH} levels deep, from "${node.className}#${node.methodKey}" down. A method that calls itself once per level of its input traces each level. Later traces this deep are not reported.`,
    );
  }

  internalEndTraceStep(
    traceId: TraceId,
    /**
     * Diagnostic label only - it names the span in the two warnings below and
     * is read nowhere else. Absent for a step that never opened, which is the
     * same condition `callerId` reports.
     */
    spanId: string | undefined,
    className: string,
    methodKey: string,
    // Undefined when `internalStartTraceStep` found no snapshot to open the
    // step against; the lookup below then misses and warns, as it does for any
    // other unknown caller.
    callerId: string | undefined,
    error?: Error | string | object,
    /** The span is an outgoing call's, opened by `OutgoingSpanRecorder`. */
    outgoing = false,
  ): void {
    const snapshot = this.traceSnapshots.get(traceId);
    if (!snapshot) {
      // The trace was handed off while this span was still open -
      // `pluckSnapshot` shipped it without the span (and said so, once for the
      // whole trace) - or dropped because the client aborted. Nothing is left
      // to record it in.
      return;
    }
    snapshot.refsMarkedAsComplete += 1;
    this.exitSlice(callerId);

    const refsByCaller = this.callerIdsByTraceId.get(traceId);
    if (!refsByCaller) {
      this.logger.warn(
        `No ongoing ref map found for the "${spanId}" span. Some of your async operations were not awaited and the outer span ended before the inner one. Check your "${className}#${methodKey}" method. Ignore if this is the desired behavior.`,
      );
      return;
    }
    const cursor: OngoingTraceEventNode | undefined =
      refsByCaller.get(callerId);
    if (!cursor) {
      this.logger.warn(
        `No ongoing trace found for the "${spanId}" span. Some of your async operations were not awaited and the outer span ended before the inner one. Check your "${className}#${methodKey}" method. Ignore if this is the desired behavior.`,
      );
      return;
    }

    const duration = performance.now() - cursor.startTime;
    const parent = cursor.parent;

    // The node has ended. It keeps its fields rather than having `type`,
    // `startTime` and an empty `tags` or `children` deleted: a deleted
    // property sends a V8 object into slow dictionary mode, and every span
    // ended there, slowing everything that read the tree afterwards. `type`
    // tells the live tree the node has ended; `toShippedNode` leaves the rest
    // out when the trace is plucked. Complete nodes carry no parent reference.
    cursor.type = "end";
    cursor.parent = undefined;

    const activeTrace: CompleteTraceEventNode =
      cursor as unknown as CompleteTraceEventNode;

    activeTrace.duration = duration;

    if (error && !activeTrace.error) {
      const isRootSpan = !parent;
      if (isRootSpan && outgoing) {
        // An outgoing call at the root ran outside every traced call of the
        // operation - most often a query in a cold Observable, run when Nest
        // subscribed, after the provider that built it had returned. Whoever
        // handles its error is not traced, so the error says nothing yet of
        // how the operation ended: `endTrace` decides what it counts for.
        snapshot.outgoingErrorStatusCode = this.toErrorStatusCode(error);
        this.failedOutgoingRoots.add(activeTrace);
      } else if (isRootSpan) {
        // Only a root span decides this: an error thrown deeper down may well
        // have been caught and handled by its caller, in which case the
        // operation did not fail at all.
        snapshot.errorStatusCode = this.toErrorStatusCode(error);
        this.rootErrorStatusCodes.set(activeTrace, snapshot.errorStatusCode);
      }
      if (isRootSpan) {
        // A root span keeps the error's details: it may become the
        // operation's own. Out of the budget `captureError` draws on, since
        // a trace can have a root span per call - see
        // `MAX_CAPTURED_ERRORS_PER_TRACE`.
        const captured = snapshot.capturedErrors ?? 0;
        if (typeof error !== "object") {
          activeTrace.error = true;
        } else if (captured >= MAX_CAPTURED_ERRORS_PER_TRACE) {
          activeTrace.error = true;
          this.reportCapturedErrorLimit(snapshot.traceId);
        } else {
          snapshot.capturedErrors = captured + 1;
          activeTrace.error = this.toErrorPayload(error);
        }
      } else {
        activeTrace.error = true;
      }
    }
  }

  /**
   * Closes a span's profiling slice. A recorder that throws here must not stop
   * `internalEndTraceStep` from finishing the node it has already counted as
   * complete, or the span would ship without its duration and error.
   */
  private exitSlice(callerId: string | undefined): void {
    try {
      activeSliceRecorder()?.exit(callerId);
    } catch (error) {
      if (!this.hasReportedSliceExitFailure) {
        this.hasReportedSliceExitFailure = true;
        this.logger.warn(
          `Closing a span's profiling slice failed; the span is still recorded. Later failures are not reported: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  addRouteMetadataToTrace(
    requestId: string,
    requestMethod: RequestMethod,
    path: string,
  ): void {
    const snapshot = this.traceSnapshots.get(requestId) as RequestSnapshot;
    if (!snapshot) {
      return;
    }
    snapshot.operationId = path;
  }

  setOperationId(traceId: TraceId, operationId: string): void {
    const snapshot = this.traceSnapshots.get(traceId);
    if (snapshot && "protocol" in snapshot) {
      snapshot.customOperationId = operationId;
    }
  }

  /**
   * Puts the name `setOperationId` chose in place of the transport's, and
   * keeps the one it replaces beside it as `defaultOperationId`. That one
   * tells the collector what the request would otherwise be grouped under,
   * and tells `@Objective` that the request was renamed.
   *
   * Renaming a request to the name it already had changes nothing, so it is
   * not recorded as a rename.
   */
  private applyCustomOperationId(
    snapshot: RequestSnapshot,
    operationId: string,
  ): void {
    // The same fallback the buffer applies to a request no route matched, so
    // the name kept is the one the request would have been reported under.
    const defaultOperationId =
      snapshot.operationId ??
      fallbackOperationId(snapshot.attributes?.originalUrl);
    if (operationId === defaultOperationId) {
      return;
    }
    snapshot.operationId = operationId;
    if (defaultOperationId !== undefined) {
      snapshot.attributes = { ...snapshot.attributes, defaultOperationId };
    }
  }

  /**
   * Labels a trace with the GraphQL root field being resolved.
   *
   * Only the first root field of a request wins. A document may select several
   * (`{ orders { id } customers { id } }`), and an operation id that changed
   * with the last field to finish would scatter one endpoint's traffic across
   * several rows; first-one-wins is arbitrary but stable. It also means a
   * `/graphql` route label - were one ever set - is not overwritten silently.
   */
  addGraphQLMetadataToTrace(
    traceId: TraceId,
    metadata: {
      operationId: string;
      tags?: Record<string, string | number | boolean>;
      attributes?: RequestSnapshot["attributes"];
    },
  ): void {
    const snapshot = this.traceSnapshots.get(traceId) as RequestSnapshot;
    if (!snapshot) {
      return;
    }
    snapshot.operationId ??= metadata.operationId;
    if (metadata.tags) {
      snapshot.tags = { ...snapshot.tags, ...metadata.tags };
    }
    if (metadata.attributes) {
      // Merged over whatever the transport recorded. Method and status code
      // survive; `originalUrl` is deliberately replaced - the GraphQL document
      // is the informative value, the shared mount path is not.
      snapshot.attributes = { ...snapshot.attributes, ...metadata.attributes };
    }
  }

  /**
   * Offset of a span's start from the start of its trace root, in milliseconds.
   *
   * Captured when the span opens rather than when it closes: `startTimestamp` is
   * deleted once the trace ends, and a span that outlives its trace (an un-awaited
   * async call) would otherwise lose its offset entirely.
   */
  private toStartOffset(
    snapshot: SnapshotWithSignal | undefined,
    startTime: number,
  ): number | undefined {
    if (typeof snapshot?.startTimestamp !== "number") {
      return undefined;
    }
    return startTime - snapshot.startTimestamp;
  }

  captureError(
    traceId: string,
    callerId: string | undefined,
    error: Error | string,
    tags: Record<string, string | number | boolean>,
    /**
     * The trace id the warnings below name, when it is not the registry key:
     * the one the operation's logs carry. The key itself appears nowhere a
     * reader could look it up.
     */
    reportedTraceId: string = traceId,
  ): void {
    const snapshot = this.traceSnapshots.get(traceId);
    if (!snapshot) {
      this.logger.warn(
        `No request snapshot found for traceId: "${reportedTraceId}". Cannot capture error.`,
      );
      return;
    }

    if (!snapshot.traces || snapshot.traces.length === 0) {
      this.logger.warn(
        `No traces found for traceId: "${reportedTraceId}". Cannot capture error.`,
      );
      return;
    }

    const refsByCaller = this.callerIdsByTraceId.get(traceId);
    const targetSpan = refsByCaller?.get(callerId);
    if (!targetSpan) {
      this.logger.warn(
        `No active span found for traceId: "${reportedTraceId}". Cannot capture error.`,
      );
      return;
    }

    if (!targetSpan.tags) {
      targetSpan.tags = {};
    }

    // Merge tags
    Object.assign(targetSpan.tags, tags);

    const captured = snapshot.capturedErrors ?? 0;
    if (captured >= MAX_CAPTURED_ERRORS_PER_TRACE) {
      // A span that already holds the details of one keeps them.
      targetSpan.error ??= true;
      this.reportCapturedErrorLimit(reportedTraceId);
      return;
    }
    snapshot.capturedErrors = captured + 1;
    targetSpan.error = this.toErrorPayload(error);
  }

  /**
   * Once for the process: the operation that gets here does so on every
   * request it is given the same input.
   */
  private reportCapturedErrorLimit(reportedTraceId: string): void {
    if (this.hasReportedCapturedErrorLimit) {
      return;
    }
    this.hasReportedCapturedErrorLimit = true;
    this.logger.warn(
      `Trace "${reportedTraceId}" recorded more than ${MAX_CAPTURED_ERRORS_PER_TRACE} errors; the spans of later ones are marked as failed, without the error's details. Later traces past this limit are not reported.`,
    );
  }

  /**
   * Counts a span left unopened by `MAX_SPANS_PER_TRACE`. Warned once for
   * the process: an operation that gets there does so on every request it is
   * given the same input.
   */
  private countUnrecordedSpan(snapshot: SnapshotWithSignal): void {
    snapshot.unrecordedSpans = (snapshot.unrecordedSpans ?? 0) + 1;
    if (this.hasReportedSpanLimit) {
      return;
    }
    this.hasReportedSpanLimit = true;
    this.logger.warn(
      `Trace "${snapshot.traceId}" opened ${MAX_SPANS_PER_TRACE} spans; the calls it makes after that run untraced, and the snapshot counts them under the "${UNRECORDED_SPANS_TAG}" tag. Later traces past this limit are not reported.`,
    );
  }

  /**
   * Records that the instance decorator ran, so that a routed operation with
   * no spans is no longer taken to mean `instrument` is missing - see
   * `endTrace`.
   */
  markInstrumented(): void {
    this.instrumented = true;
  }

  /**
   * Reports the trace even if it ends with no span recorded under it.
   *
   * `endTrace` drops such a trace, as a request no handler ran for. A CORS
   * preflight that `http.tracePreflights` asked for is the one operation that
   * is complete without a handler: the CORS layer answers it before any
   * route, and - on Fastify from `@nestjs/platform-fastify` 12.1.3 - before
   * any middleware that could record a span for it.
   */
  keepWithoutSpans(traceId: TraceId): void {
    const snapshot = this.traceSnapshots.get(traceId);
    if (snapshot) {
      snapshot.keptWithoutSpans = true;
    }
  }

  /**
   * Drops a trace that will never be plucked, freeing both maps.
   *
   * The HTTP agent calls this when a client aborts: the adapter's response
   * hook rides `finish`, which an aborted response never emits, so without
   * this the snapshot - spans, error payloads, code frames - would stay
   * registered for the life of the process. Nothing is reported; a trace with
   * no response has no status code to file it under.
   */
  abandonTrace(traceId: TraceId): void {
    this.callerIdsByTraceId.delete(traceId);
    this.traceSnapshots.delete(traceId);
  }

  /**
   * Plucks waiting out `SNAPSHOT_COMPLETION_TIMEOUT_MS` for spans that were
   * still open when their operation ended. Their snapshots reach the buffer
   * only once the wait is over, which a final flush has to wait for.
   */
  private awaitingCompletion = 0;

  hasSnapshotsAwaitingCompletion(): boolean {
    return this.awaitingCompletion > 0;
  }

  async pluckSnapshot(
    traceId: string,
    /**
     * Whether to give spans still open a moment to end. False for a request
     * its caller left: the handler is expected to be running still, and the
     * wait would let callers decide how many such traces the process holds.
     */
    { waitForOpenSpans = true }: { waitForOpenSpans?: boolean } = {},
  ): Promise<RequestSnapshot | JobSnapshot | undefined> {
    const snapshot = this.traceSnapshots.get(traceId);
    if (snapshot) {
      const cleanup = () => {
        this.callerIdsByTraceId.delete(traceId);
        this.traceSnapshots.delete(traceId);
      };

      // Cleaned up whatever happens on the way: a trace left registered once
      // its operation has ended is never plucked again, and holds its spans
      // and error payloads for the life of the process - a logger that
      // throws on the warning below was enough.
      try {
        // Ensure snapshot is complete by checking refsCounter vs refsMarkedAsComplete
        if (
          !waitForOpenSpans &&
          snapshot.refsCounter > snapshot.refsMarkedAsComplete
        ) {
          this.leaveOutUnfinishedSpans(snapshot);
        } else if (snapshot.refsCounter > snapshot.refsMarkedAsComplete) {
          this.awaitingCompletion += 1;
          try {
            await new Promise((resolve) =>
              setTimeout(resolve, SNAPSHOT_COMPLETION_TIMEOUT_MS),
            );
          } finally {
            this.awaitingCompletion -= 1;
          }
          if (snapshot.refsCounter > snapshot.refsMarkedAsComplete) {
            // Shipped without the spans still open rather than not at all:
            // the operation itself finished, and dropping it lost its status
            // and error along with every span that did end. Read before
            // cleanup, which takes the span map the warning names them from.
            this.reportUnfinishedSpans(traceId, snapshot);
            this.leaveOutUnfinishedSpans(snapshot);
          }
        }
      } finally {
        cleanup();
      }

      // These are what distinguish the registry's working copy from the
      // snapshot the API receives, so removing them is the hand-off.
      const bookkeeping = snapshot as Partial<SnapshotWithSignal>;
      const customOperationId = bookkeeping.customOperationId;
      const unrecordedSpans = bookkeeping.unrecordedSpans;
      if (unrecordedSpans !== undefined) {
        // A copy: the object `startTrace` was given is the transport's `tags`
        // option, shared by every operation it reports.
        snapshot.tags = {
          ...snapshot.tags,
          [UNRECORDED_SPANS_TAG]: unrecordedSpans,
        };
      }
      delete bookkeeping.unrecordedSpans;
      delete bookkeeping.refsCounter;
      delete bookkeeping.refsMarkedAsComplete;
      delete bookkeeping.errorStatusCode;
      delete bookkeeping.outgoingErrorStatusCode;
      delete bookkeeping.customOperationId;
      delete bookkeeping.keptWithoutSpans;
      delete bookkeeping.capturedErrors;

      // Before a custom name is applied: a request is named after its URL
      // when nothing else named it - by the buffer, or below as the name a
      // custom one replaces - and that URL is then sent without its query
      // string. Here, at the one point every request snapshot is handed on,
      // ahead of the buffer and of the OTLP export that reads it too.
      if (
        "protocol" in snapshot &&
        snapshot.operationId == null &&
        snapshot.attributes?.originalUrl !== undefined
      ) {
        const originalUrl = withoutQueryString(snapshot.attributes.originalUrl);
        if (originalUrl !== snapshot.attributes.originalUrl) {
          // A copy: the transport may share the object it was given.
          snapshot.attributes = { ...snapshot.attributes, originalUrl };
        }
      }

      // Before `skipSpans`, which judges the operation by the name it is
      // reported under.
      if (customOperationId !== undefined && "protocol" in snapshot) {
        this.applyCustomOperationId(snapshot, customOperationId);
      }

      // Emptied rather than removed: the collector requires the field, and an
      // empty tree is what it already stores for a trace it sampled out - the
      // operation keeps its row, its error and every chart it feeds.
      if (this.shouldSkipSpans(snapshot)) {
        snapshot.traces = [];
        return snapshot;
      }

      // Every span has closed, and nothing writes to the tree any more: it is
      // rebuilt once, as it will be shipped.
      snapshot.traces = snapshot.traces.map(toShippedNode);

      // Last, on the finished tree: every span has closed by now, so a group
      // is judged on its complete membership and durations, and nothing that
      // reads the tree afterwards - the encoder, the buffer - sees the
      // uncollapsed one.
      if (this.spanCollapse) {
        snapshot.traces = collapseRepeatedSpans(
          snapshot.traces,
          this.spanCollapse,
        );
      }
      return snapshot;
    }
    return undefined;
  }

  /**
   * Takes every span that is still open out of the tree, together with
   * everything recorded under it, and counts what went on the snapshot.
   *
   * An open node cannot be shipped: it has no duration yet, and a parent's
   * self time is its duration minus its children's, so it would skew the
   * numbers of the span that called it. What finished under it goes too, as
   * there is no truthful place left to hang it. After cleanup nothing writes
   * to the shipped tree again - a late end or start finds no snapshot and
   * returns.
   */
  private leaveOutUnfinishedSpans(snapshot: SnapshotWithSignal): void {
    let leftOut = 0;
    const keepFinished = (
      nodes: Array<CompleteTraceEventNode | OngoingTraceEventNode>,
    ): Array<CompleteTraceEventNode | OngoingTraceEventNode> =>
      nodes.filter((node) => {
        if ("type" in node && node.type === "start") {
          leftOut += countNodes(node);
          return false;
        }
        if (node.children && node.children.length > 0) {
          node.children = keepFinished(node.children);
          if (node.children.length === 0) {
            // Same shape a leaf has when the registry completes it.
            delete (node as Partial<CompleteTraceEventNode>).children;
          }
        }
        return true;
      });

    snapshot.traces = keepFinished(snapshot.traces);
    if (leftOut > 0) {
      // A copy: the object `startTrace` was given is the transport's `tags`
      // option, shared by every operation it reports.
      snapshot.tags = { ...snapshot.tags, [UNFINISHED_SPANS_TAG]: leftOut };
    }
  }

  /**
   * One line per trace `pluckSnapshot` ships without its open spans, naming
   * them. Their late ends are silent: one un-awaited call usually holds a
   * whole chain of spans open, and a line per span said the same thing N times.
   *
   * The line names the trace id the snapshot reports under, which the
   * operation's logs and its trace carry too - not the registry key, which
   * appears nowhere a reader could look it up.
   */
  private reportUnfinishedSpans(
    traceId: TraceId,
    snapshot: SnapshotWithSignal,
  ): void {
    const open: string[] = [];
    for (const node of this.callerIdsByTraceId.get(traceId)?.values() ?? []) {
      if (node.type === "start") {
        open.push(`"${node.className}#${node.methodKey}"`);
      }
    }
    const operation =
      ("operationId" in snapshot && snapshot.operationId) ||
      ("name" in snapshot && snapshot.name) ||
      snapshot.traceId;
    this.logger.warn(
      `Trace "${snapshot.traceId}" (${operation}) was reported without ${open.join(", ") || "a span"}, which had not ended ${SNAPSHOT_COMPLETION_TIMEOUT_MS}ms after the operation did. Some of your async operations were not awaited and outlived the operation that started them. Ignore if this is the desired behavior.`,
    );
  }

  /**
   * Whether `skipSpans` claims a finished operation. Only request snapshots
   * are asked: a job has no status to be judged by.
   *
   * Asked once the snapshot is complete, so the rule sees the status and the
   * error the operation is reported with. A rule that throws keeps the spans:
   * a mistake in it must not cost the application its traces.
   */
  private shouldSkipSpans(snapshot: RequestSnapshot | JobSnapshot): boolean {
    if (!this.skipSpans || !("protocol" in snapshot)) {
      return false;
    }
    try {
      return this.skipSpans({
        protocol: snapshot.protocol,
        operationId: snapshot.operationId,
        method: snapshot.attributes?.method,
        statusCode: snapshot.attributes?.statusCode,
        duration: snapshot.duration ?? 0,
        errorClass: snapshot.error?.cls,
      });
    } catch (error) {
      if (!this.hasReportedSkipSpansFailure) {
        this.hasReportedSkipSpansFailure = true;
        this.logger.warn(
          `"skipSpans" threw for "${snapshot.operationId ?? snapshot.protocol}"; keeping its spans. Later failures are not reported: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return false;
    }
  }

  getActiveSpan(
    traceId: string,
    callerId: string | undefined,
  ): OngoingTraceEventNode | undefined {
    const refsByCaller = this.callerIdsByTraceId.get(traceId);
    if (!refsByCaller) {
      return undefined;
    }
    const activeSpan = refsByCaller.get(callerId);
    return activeSpan;
  }

  async createManualSpan(
    traceId: string,
    callerId: string | undefined,
    name: string,
    spanFunction: (span: TraceSpanDelegate) => any,
  ) {
    // The caller may already have completed (its entry survives completion in
    // `refsByCaller`); it is still the right source for the class and method
    // labels, which outlive completion. Where the new span *attaches* is
    // decided by `attachToCaller`, which nests only under a live caller.
    const activeSpan = this.getActiveSpan(traceId, callerId);
    const snapshot = this.traceSnapshots.get(traceId);
    if (!activeSpan || !snapshot) {
      return spanFunction(new TraceSpanDelegate("", name, {}));
    }
    return this.runManualSpan(
      traceId,
      snapshot,
      callerId,
      { className: activeSpan.className, methodKey: activeSpan.methodKey },
      name,
      spanFunction,
    );
  }

  /**
   * Opens a manual span at the root of the trace, under `labels` in place of
   * a caller's class and method. A trace that ends with no span at all is
   * dropped, so a run no instrumented call opened one for needs this one.
   */
  async createRootSpan<T>(
    traceId: string,
    labels: { className: string; methodKey: string },
    name: string,
    spanFunction: (span: TraceSpanDelegate) => T | Promise<T>,
  ): Promise<Awaited<T>> {
    const snapshot = this.traceSnapshots.get(traceId);
    if (!snapshot) {
      return await spanFunction(new TraceSpanDelegate("", name, {}));
    }
    return this.runManualSpan(
      traceId,
      snapshot,
      undefined,
      labels,
      name,
      spanFunction,
    );
  }

  private runManualSpan(
    traceId: string,
    snapshot: SnapshotWithSignal,
    callerId: string | undefined,
    labels: { className: string; methodKey: string },
    name: string,
    spanFunction: (span: TraceSpanDelegate) => any,
  ) {
    if (snapshot.refsCounter >= MAX_SPANS_PER_TRACE) {
      this.countUnrecordedSpan(snapshot);
      return spanFunction(new TraceSpanDelegate("", name, {}));
    }

    // Book the span in the same ledger auto spans use. Completion goes through
    // internalEndTraceStep, which increments refsMarkedAsComplete - without
    // the matching increment here, every completed manual span pushed the
    // completed count one ahead, and a trace holding one leaked auto span plus
    // one manual span read as complete: pluckSnapshot then shipped a
    // half-built tree whose ongoing node still held its circular `parent`
    // reference, and JSON.stringify threw away the whole flush window.
    snapshot.refsCounter += 1;

    const newNodeId = uuidv7();
    const startTime = performance.now();

    // Same as internalStartTraceStep: without an enter, the exit issued on
    // completion no-ops and the span's execution time is silently attributed
    // to its parent - profile correlation for manual spans found nothing.
    activeSliceRecorder()?.enter(traceId, newNodeId, startTime);
    const manualSpan: TrackedNode = {
      // Same identity rule as auto spans: the span id *is* the caller id it is
      // registered under, so a log line written inside this span carries an id
      // that resolves back to this node.
      spanId: newNodeId,
      // Cut as the span opens, so the tree never holds a long name; the
      // callback's delegate keeps the one it was given.
      name: fitManualSpanName(name),
      origin: "manual",
      type: "start",
      className: labels.className,
      methodKey: labels.methodKey,
      startTime,
      startOffset: this.toStartOffset(snapshot, startTime),
      children: [],
      depth: 1,
    };
    let refsByCaller = this.callerIdsByTraceId.get(traceId);
    this.attachToCaller(snapshot, refsByCaller, callerId, manualSpan);

    if (!refsByCaller) {
      refsByCaller = new Map<string, OngoingTraceEventNode>();
      this.callerIdsByTraceId.set(traceId, refsByCaller);
    }
    refsByCaller.set(newNodeId, manualSpan);

    const onResponse = <R>(res: R) => {
      ignoreFailure(() =>
        this.internalEndTraceStep(
          traceId,
          newNodeId,
          manualSpan.className,
          manualSpan.methodKey,
          newNodeId,
        ),
      );
      return res;
    };
    const onError = (err: unknown) => {
      ignoreFailure(() =>
        this.internalEndTraceStep(
          traceId,
          newNodeId,
          manualSpan.className,
          manualSpan.methodKey,
          newNodeId,
          err as Error | string | object,
        ),
      );
      // Re-throw the error to maintain original behavior
      throw err;
    };

    const tags = {} as Record<string, string | number | boolean>;
    const delegate = new TraceSpanDelegate(newNodeId, name, tags);
    manualSpan.tags = tags;
    const store = this.als.getStore();
    // Copied as for an auto span, so an attribute set in the callback is
    // still there once the span has ended.
    return this.als.run(
      store
        ? copyStore(store, [CALLER_METADATA_KEY, newNodeId])
        : new Map([[CALLER_METADATA_KEY, newNodeId]]),
      () => {
        try {
          const result = spanFunction(delegate);
          if (result instanceof Promise) {
            return result.then(onResponse).catch(onError);
          }
          return onResponse(result);
        } catch (err) {
          onError(err);

          // Re-throw to maintain original behavior
          throw err;
        }
      },
    );
  }
}
