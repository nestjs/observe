import { Inject, Injectable, Logger } from "@nestjs/common";
import { AsyncLocalStorage } from "async_hooks";
import { ObserveAgentSharedBuffer } from "../agent/observe-agent.shared-buffer.js";
import { Gauge, GaugeKind, Summary } from "../custom-metrics/index.js";
import { Counter } from "../custom-metrics/counter.js";
import { admitsFinite } from "../custom-metrics/finite-value.util.js";
import {
  JobSnapshot,
  ObserveModuleOptionsWithDefaults,
  RunJobOptions,
} from "../interfaces/index.js";
import {
  JobTraceRunner,
  readJobTimes,
} from "../protocols/job-trace-runner.js";
import { TraceSpanDelegate } from "../trace-span.delegate.js";
import { Path, PathValue } from "../types/path-value.type.js";
import {
  CALLER_METADATA_KEY,
  JOB_TRACE_OPTION_KEY,
  OBSERVE_OPTIONS,
  TRACE_REGISTRY_KEY,
} from "../observe.constants.js";
import { uuidv7 } from "../utils/uuid-v7.util.js";
import { OperationTraceRegistry } from "./operation-trace.registry.js";
import { liveTraceId } from "../utils/operation-state.util.js";
import {
  getThroughCopies,
  setThroughCopies,
} from "../utils/store-copy.util.js";

/**
 * Longest operation id the collector stores, and span label a job's names
 * become, counted by code point as it counts. A longer one is cut there
 * anyway; cut here, a name built from a request body cannot grow the batch it
 * rides in without bound.
 */
const MAX_NAME_LENGTH = 255;

function toBoundedName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  return name.length > MAX_NAME_LENGTH
    ? Array.from(name).slice(0, MAX_NAME_LENGTH).join("")
    : name;
}

function describeUnusableName(value: unknown): string {
  return value === null || value === undefined
    ? String(value)
    : typeof value === "string"
      ? "a blank string"
      : `a value of type ${typeof value}`;
}

/**
 * What a caller told `runJob` of the queue a run came off, as the queue agents
 * read it off a job. Typed, but often read off a message, which nothing checks
 * at runtime: a value that does not fit is left out rather than failing a run
 * over its telemetry. The queue wait is measured to now, as the run starts.
 */
function readRunJobMetadata(job: RunJobOptions): Partial<JobSnapshot> {
  const { enqueuedAt } = job;
  const metadata = readJobTimes({
    timestamp: enqueuedAt instanceof Date ? enqueuedAt.getTime() : enqueuedAt,
  });
  if (isCount(job.attemptsMade, 0)) {
    metadata.attemptsMade = job.attemptsMade;
  }
  if (isCount(job.maxAttempts, 1)) {
    metadata.maxAttempts = job.maxAttempts;
  }
  return metadata;
}

function isCount(value: unknown, min: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

/**
 * Most metrics reported, counters, gauges and summaries together.
 *
 * A metric is kept for the life of the process and puts an entry of its own
 * in every batch it changes in, and the collector refuses a batch whose
 * `custom` section holds more than 5,000 - every request, error, job and log
 * of the window with it. A name built from what a client sent made one per
 * request. A fixed set of names is far below this; what varies belongs in a
 * label, whose series each metric already bounds.
 */
const MAX_METRICS = 1_000;

@Injectable()
export class TracerService<
  Store extends object = Record<string | symbol, unknown>,
  TraceKey extends string = "traceId",
> {
  // Each entry has its own label union, so the maps hold the label-agnostic
  // form: pinning them to `Counter<"default">` only forced a cast back out on
  // every read and another one on every write.
  private readonly counters = new Map<string, Counter<any>>();
  private readonly gauges = new Map<string, Gauge<any>>();
  private readonly summaries = new Map<string, Summary<any>>();
  private readonly logger = new Logger(TracerService.name);
  private hasReportedUnusableOperationId = false;
  private hasReportedUnusableJobName = false;
  private readonly runner: JobTraceRunner<Record<string | symbol, unknown>>;
  private hasReportedMetricLimit = false;
  private hasReportedUncapturedError = false;
  private hasReportedErrorOutsideContext = false;

  constructor(
    private readonly operationTraceRegistry: OperationTraceRegistry,
    private readonly als: AsyncLocalStorage<
      Map<string | symbol | TraceKey, any>
    >,
    private readonly observeAgentSharedBuffer: ObserveAgentSharedBuffer,
    @Inject(OBSERVE_OPTIONS)
    private readonly options: ObserveModuleOptionsWithDefaults,
  ) {
    this.runner = new JobTraceRunner(
      observeAgentSharedBuffer,
      options,
      operationTraceRegistry,
      als,
      this.logger,
    );
  }

  /**
   * Creates a new trace span with the given name and executes the provided callback within that span.
   * The callback can be synchronous or asynchronous.
   * Outside any operation the agent traces, the callback still runs, with a
   * detached delegate whose tags go nowhere, as in an operation that is not
   * recorded.
   */
  async createSpan(
    name: string,
    callback: (span: TraceSpanDelegate) => unknown | Promise<unknown>,
  ) {
    const store = this.als.getStore();
    if (!store) {
      // No operation of the agent's is in flight: a transport it has no hook
      // on - a GraphQL operation sent over the subscriptions socket -, a
      // lifecycle hook, a timer armed at bootstrap, or an agent switched off.
      // Which of these a handler runs in is often the client's choice, and
      // there being nowhere to record the span is no reason for the work in
      // it not to happen.
      return callback(new TraceSpanDelegate("", name, {}));
    }
    const traceId = this.requireTraceId(store, "createSpan");
    const callerId = store.get(CALLER_METADATA_KEY) as string | undefined;
    return this.operationTraceRegistry.createManualSpan(
      traceId,
      callerId,
      name,
      callback,
    );
  }

  /**
   * Runs `callback` under a trace of its own, reported as a job - for work that
   * arrives through no hook the agent patches: a Kafka consumer, a cron added
   * at runtime, a script on a standalone application context. Providers it
   * calls nest under a root span named after the run. Its result is returned
   * and its error re-thrown unchanged; an error also marks the run failed.
   *
   * Every call outside a recorded trace is a job of its own, so use stable,
   * bounded names, not per-run values. Both are trimmed and cut to 255
   * characters, and a blank or non-string one runs the callback untraced.
   * Inside a recorded operation, it opens a child span there instead, as
   * `createSpan` does, and the queue metadata it is given is not reported.
   */
  async runJob<T>(
    job: RunJobOptions,
    callback: (span: TraceSpanDelegate) => T | Promise<T>,
  ): Promise<Awaited<T>> {
    if (this.options.enabled === false) {
      return await callback(new TraceSpanDelegate("", undefined, {}));
    }
    const queueName = toBoundedName(job?.queueName);
    const name = toBoundedName(job?.name);
    if (!queueName || !name) {
      this.reportUnusableJobName(queueName ? job?.name : job?.queueName);
      return await callback(new TraceSpanDelegate("", undefined, {}));
    }

    const store = this.als.getStore();
    const outerTraceId =
      store?.get(TRACE_REGISTRY_KEY) ?? store?.get(this.options.traceIdKey);
    if (
      typeof outerTraceId === "string" &&
      this.operationTraceRegistry.hasTrace(outerTraceId)
    ) {
      return await this.createSpan(name, callback);
    }

    // A context whose trace is no longer open - a timer or consumer set up
    // inside a request that has since been shipped - is left behind, or the
    // runner would read its trace id as an outer operation and record nothing.
    // Its trace id is still inherited, so the run correlates with it.
    const traceId = job.traceId ?? this.currentTraceId();
    const metadata = readRunJobMetadata(job);
    return await this.als.exit(() =>
      this.runner.run(
        {
          queueName,
          name,
          id:
            typeof job.id === "number" ||
            (typeof job.id === "string" && job.id.trim())
              ? job.id
              : uuidv7(),
          opts: { [JOB_TRACE_OPTION_KEY]: traceId },
          metadata,
        },
        () => {
          const registryKey = this.als.getStore()?.get(TRACE_REGISTRY_KEY);
          if (typeof registryKey !== "string") {
            return callback(new TraceSpanDelegate("", name, {}));
          }
          return this.operationTraceRegistry.createRootSpan(
            registryKey,
            { className: queueName, methodKey: name },
            name,
            callback,
          );
        },
      ),
    );
  }

  /**
   * Retrieves the active span for the current request.
   * Where there is none - the operation is not being recorded (ignored or
   * sampled out), nothing opened a span around the caller, or the call is
   * outside any operation the agent traces - the delegate is a detached one
   * whose tags go nowhere, as `createSpan`'s is then.
   * @returns {Promise<TraceSpanDelegate>} A promise that resolves to the active span delegate.
   */
  async activeSpan(): Promise<TraceSpanDelegate> {
    const store = this.als.getStore();
    if (!store) {
      // Outside any operation: see `createSpan`.
      return new TraceSpanDelegate("", undefined, {});
    }
    const traceId = this.requireTraceId(store, "activeSpan");
    const callerId = store.get(CALLER_METADATA_KEY) as string | undefined;
    const activeOngoingEvent = this.operationTraceRegistry.getActiveSpan(
      traceId,
      callerId,
    );
    if (!activeOngoingEvent) {
      // Either the store carries the id for log correlation and no trace was
      // opened under it - `http.ignore`, `jobs.ignore`, or the sampler said
      // no - or one was, and nothing opened a span around the caller: the
      // resolvers of a GraphQL document the agent cannot label, one that
      // opens with a fragment or is sent as a persisted-query hash alone.
      // Which operations get recorded is configuration, and how a document
      // is spelled is the client's choice; a handler tagging its span must
      // not start failing over either.
      return new TraceSpanDelegate("", undefined, {});
    }

    let tags = activeOngoingEvent.tags;
    if (!tags) {
      tags = {};
      activeOngoingEvent.tags = tags;
    }

    const traceSpanDelegate = new TraceSpanDelegate(
      // Optional on the shared `TraceSpan` interface, always set on the nodes
      // the registry builds - and `getActiveSpan` only ever returns one of
      // those.
      activeOngoingEvent.spanId ?? "",
      activeOngoingEvent.name,
      tags,
    );

    return traceSpanDelegate;
  }

  /**
   * Captures an error and associates it with the current trace.
   * This method should be called within an async context where the AsyncLocalStorage is active.
   *
   * The details of at most 20 errors are recorded per trace, counting the
   * root spans that fail as well as captured errors; the span an error is
   * captured on after that is marked as failed, and its tags are still
   * recorded.
   *
   * Called outside any async context, it records nothing and says so once.
   */
  async captureError(
    error: Error,
    tags?: Record<string, string | number | boolean>,
  ) {
    const store = this.als.getStore();
    if (!store) {
      // Reporting an error must not raise one. A handler that reports a
      // failure from a `catch` and answers with a fallback failed over the
      // report instead, and one that did not await it ended the process -
      // wherever the context was lost, by the agent or by the application.
      this.reportErrorOutsideContext();
      return;
    }

    const traceId =
      store.get(TRACE_REGISTRY_KEY) ?? store.get(this.options.traceIdKey);
    if (typeof traceId !== "string") {
      // Reporting an error must not raise one. The registry warned and gave up
      // in this case anyway, so the outcome is unchanged.
      return;
    }
    if (this.options.enabled === false) {
      // A disabled agent opens no traces, and the registry warns about every
      // error it is handed without one.
      return;
    }
    const callerId = store.get(CALLER_METADATA_KEY) as string | undefined;
    try {
      this.operationTraceRegistry.captureError(
        traceId,
        callerId,
        error,
        tags ?? {},
        this.reportedTraceId(store, traceId),
      );
    } catch (failure) {
      // For the same reason: a handler that reports a failure and answers
      // with a fallback must not answer 500 over the report, nor - when it
      // does not await this call - take the process down with it.
      this.reportUncapturedError(failure);
    }
  }

  /** Said once: a call site outside any context is outside it every time. */
  private reportErrorOutsideContext(): void {
    if (this.hasReportedErrorOutsideContext) {
      return;
    }
    this.hasReportedErrorOutsideContext = true;
    this.logger.warn(
      'captureError was called outside an async context, so the error is not recorded. Ensure that you are using the "captureError" method within an async context. Later calls outside one are not reported.',
    );
  }

  /**
   * A failure to record an error comes from the same call site on every
   * request, so it is reported once rather than once per request.
   */
  private reportUncapturedError(failure: unknown): void {
    if (this.hasReportedUncapturedError) {
      return;
    }
    this.hasReportedUncapturedError = true;
    let reason: string;
    try {
      reason = failure instanceof Error ? failure.message : String(failure);
    } catch {
      reason = "an unprintable error";
    }
    this.logger.warn(
      `captureError could not record an error, and the operation goes on without it. Later failures are not reported: ${reason}`,
    );
  }

  /**
   * Creates or retrieves a counter metric with the specified name.
   * If a counter with the same name already exists, it returns the existing counter.
   * Otherwise, it creates a new counter with the provided parameters.
   * @param name The name of the counter.
   * @returns A Counter instance with the specified name.
   */
  counter<TLabel extends string = "default">(name: string): Counter<TLabel>;
  /**
   * Creates or retrieves a counter metric with the specified name, description, and initial value.
   * If a counter with the same name already exists, it returns the existing counter.
   * Otherwise, it creates a new counter with the provided parameters.
   * @param name The name of the counter.
   * @param attributes An object containing optional description, initialValue, and labels for the counter.
   * @returns A Counter instance with the specified name, description, and initial value.
   */
  counter<TLabel extends string = "default">(
    name: string,
    attributes: {
      description?: string;
      initialValue?: number;
      labels?: TLabel[];
    },
  ): Counter<TLabel>;
  counter<TLabel extends string = "default">(
    name: string,
    attributes?: {
      description?: string;
      initialValue?: number;
      labels?: TLabel[];
    },
  ): Counter<TLabel> {
    const existingRef = this.counters.get(name) as Counter<TLabel> | undefined;
    if (existingRef) {
      const overridableRef = existingRef as any;
      if (attributes?.description) {
        overridableRef.description = attributes.description;
      }
      if (attributes?.labels) {
        overridableRef.labels = attributes.labels;
      }
      // `value` holds one reading per label, so the seed goes to the default
      // one; a labelled metric has no unlabelled reading to seed. A seed that
      // is not a finite number is ignored, as the constructor ignores one.
      if (
        attributes?.initialValue !== undefined &&
        !existingRef.labels &&
        existingRef.getValue() === 0 &&
        admitsFinite(name, attributes.initialValue, overridableRef.nonFinite)
      ) {
        overridableRef.value.default = attributes.initialValue;
      }
      return existingRef;
    }
    const counter = new Counter<TLabel>(
      name,
      attributes?.description,
      attributes?.initialValue,
      attributes?.labels,
    );
    if (!this.admitsMetric(name)) {
      return counter;
    }
    this.registerCounterChangeHandler(counter);
    this.counters.set(name, counter);
    return counter;
  }

  /**
   * Creates or retrieves a gauge metric with the specified name.
   * If a gauge with the same name already exists, it returns the existing gauge.
   * Otherwise, it creates a new gauge with the provided parameters.
   * The default gauge's kind is "ratio".
   * @param name The name of the gauge.
   * @returns A Gauge instance with the specified name.
   */
  gauge<TLabel extends string = "default">(name: string): Gauge<TLabel>;

  /**
   * Creates or retrieves a gauge metric with the specified name, description, and initial value.
   * If a gauge with the same name already exists, it returns the existing gauge.
   * Otherwise, it creates a new gauge with the provided parameters.
   * @param name The name of the gauge.
   * @param attributes An object containing optional description, initialValue, and labels for the gauge. Can also include kind (e.g., "additive" or "ratio").
   * @returns A Gauge instance with the specified name, description, kind, and initial value.
   */
  gauge<TLabel extends string = "default">(
    name: string,
    attributes: {
      description?: string;
      initialValue?: number;
      labels?: TLabel[];
      kind?: GaugeKind;
    },
  ): Gauge<TLabel>;
  gauge<TLabel extends string = "default">(
    name: string,
    attributes?: {
      description?: string;
      initialValue?: number;
      labels?: TLabel[];
      kind?: GaugeKind;
    },
  ): Gauge<TLabel> {
    const existingRef = this.gauges.get(name) as Gauge<TLabel> | undefined;
    if (existingRef) {
      const overridableRef = existingRef as any;
      if (attributes?.description) {
        overridableRef.description = attributes.description;
      }
      if (attributes?.labels) {
        overridableRef.labels = attributes.labels;
      }
      // `value` holds one reading per label, so the seed goes to the default
      // one; a labelled metric has no unlabelled reading to seed. A seed that
      // is not a finite number is ignored, as the constructor ignores one.
      if (
        attributes?.initialValue !== undefined &&
        !existingRef.labels &&
        existingRef.getValue() === 0 &&
        admitsFinite(name, attributes.initialValue, overridableRef.nonFinite)
      ) {
        overridableRef.value.default = attributes.initialValue;
      }
      if (attributes?.kind) {
        overridableRef.kind = attributes.kind;
      }

      return existingRef;
    }
    const gauge = new Gauge<TLabel>(name, attributes ?? {});
    if (!this.admitsMetric(name)) {
      return gauge;
    }
    this.registerGaugeChangeHandler(gauge);
    this.gauges.set(name, gauge);
    return gauge;
  }

  /**
   * Creates or retrieves a summary metric with the specified name.
   * If a summary with the same name already exists, it returns the existing summary.
   * Otherwise, it creates a new summary with the provided parameters.
   * @param name The name of the summary.
   * @returns A Summary instance with the specified name.
   */
  summary<TLabel extends string = "default">(name: string): Summary<TLabel>;
  /**
   * Creates or retrieves a summary metric with the specified name and description.
   * If a summary with the same name already exists, it returns the existing summary.
   * Otherwise, it creates a new summary with the provided parameters.
   * @param name The name of the summary.
   * @param attributes An object containing optional description and labels for the
   * summary, plus `sampleSize` - how many observations per label are retained to
   * compute quantiles from, which bounds the summary's memory under load.
   * @returns A Summary instance with the specified name and description.
   */
  summary<TLabel extends string = "default">(
    name: string,
    attributes: {
      description?: string;
      labels?: TLabel[];
      sampleSize?: number;
    },
  ): Summary<TLabel>;
  summary<TLabel extends string = "default">(
    name: string,
    attributes?: {
      description?: string;
      labels?: TLabel[];
      sampleSize?: number;
    },
  ): Summary<TLabel> {
    const existingRef = this.summaries.get(name) as Summary<TLabel> | undefined;
    if (existingRef) {
      const overridableRef = existingRef as any;
      if (attributes?.description) {
        overridableRef.description = attributes.description;
      }
      if (attributes?.labels) {
        overridableRef.labels = attributes.labels;
      }
      return existingRef;
    }
    const summary = new Summary<TLabel>(name, attributes ?? {});
    if (!this.admitsMetric(name)) {
      return summary;
    }
    this.registerSummaryChangeHandler(summary);
    this.summaries.set(name, summary);
    return summary;
  }

  /**
   * The id of the trace currently in flight, or `null` outside one.
   *
   * Like the rest of this service, this does not throw when there is no
   * active store - reading the trace id to forward it downstream (an outgoing
   * HTTP header, gRPC metadata, a queued job payload) is exactly the kind of
   * call that may legitimately happen outside a traced context, and a thrown
   * error there would force every caller to wrap it in a try/catch just to
   * propagate an id that simply isn't there yet.
   */
  currentTraceId(): string | null {
    // Null once the operation is over, past a grace period: a timer the
    // operation left armed is outside any trace in flight.
    return liveTraceId(this.als.getStore(), this.options.traceIdKey) ?? null;
  }

  /**
   * Sets the operation id reported for the current request trace, in place of
   * its route path, GraphQL root field or message pattern. Works from anywhere
   * in the request - middleware, guard, interceptor or handler - and a later
   * call replaces an earlier one.
   *
   * Use a stable, bounded name, not a per-request value, so requests aggregate
   * together. The name is trimmed and cut to 255 characters, and anything but
   * a non-blank string is ignored. Does nothing when there is no active trace
   * or the request is not recorded.
   */
  setOperationId(operationId: string): void {
    // Typed, but often read off a request body, which nothing checks at
    // runtime: a number would have the collector refuse the batch it rides in,
    // and a blank name would have the agent drop the request, error and all.
    const name = toBoundedName(operationId);
    if (!name) {
      this.reportUnusableOperationId(operationId);
      return;
    }
    const store = this.als.getStore();
    const traceId =
      store?.get(TRACE_REGISTRY_KEY) ?? store?.get(this.options.traceIdKey);
    if (typeof traceId === "string") {
      this.operationTraceRegistry.setOperationId(traceId, name);
    }
  }

  /**
   * An unusable name comes from the same call site on every request, so it is
   * reported once rather than once per request.
   */
  private reportUnusableOperationId(value: unknown): void {
    if (this.hasReportedUnusableOperationId) {
      return;
    }
    this.hasReportedUnusableOperationId = true;
    this.logger.warn(
      `setOperationId ignored ${describeUnusableName(value)}: an operation id is a non-blank string. Later ones are not reported.`,
    );
  }

  /** Reported once, for the same reason as an unusable operation id. */
  private reportUnusableJobName(value: unknown): void {
    if (this.hasReportedUnusableJobName) {
      return;
    }
    this.hasReportedUnusableJobName = true;
    this.logger.warn(
      `runJob ran a job untraced, given ${describeUnusableName(value)}: a job's queueName and name are non-blank strings. Later ones are not reported.`,
    );
  }

  /**
   * Sets an attribute on the current trace.
   * For example, you can use this to add metadata to the current request trace for later use and retrieval.
   * Does nothing outside any operation the agent traces, where there is no
   * request context to keep the attribute in.
   * @param key The attribute key.
   * @param value The attribute value.
   */
  setAttribute<P extends Path<Store>>(key: P, value: PathValue<Store, P>) {
    const store = this.als.getStore();
    if (!store) {
      return;
    }
    // The store may be a span's own copy, gone once the span returns, so the
    // stores it was copied from get the attribute too - see `copyStore`.
    setThroughCopies(store, key, value);
  }

  /**
   * Retrieves an attribute from the current trace (request context).
   * This allows you to access metadata that was set earlier in the request lifecycle.
   * @param key The attribute key.
   * @returns The attribute value, or undefined if not found or when called
   * outside any operation the agent traces.
   */
  getAttribute<P extends Path<Store>>(key: P): PathValue<Store, P> | undefined {
    const store = this.als.getStore();
    // The store first, so what the application wrote into it directly wins;
    // then the stores it was copied from, for an attribute set by a span
    // running beside this one.
    return store
      ? (getThroughCopies(store, key) as PathValue<Store, P> | undefined)
      : undefined;
  }

  /**
   * Reads the trace id the request was opened under. A store that carries none
   * is reported as a mistake. No store at all is not one - it is code running
   * outside any operation - and never gets here.
   */
  private requireTraceId(
    store: Map<string | symbol, unknown>,
    method: string,
  ): string {
    const traceId =
      store.get(TRACE_REGISTRY_KEY) ?? store.get(this.options.traceIdKey);
    if (typeof traceId !== "string") {
      throw new Error(
        `No trace id found in the current context. Ensure that you are using the "${method}" method within a traced operation.`,
      );
    }
    return traceId;
  }

  /**
   * The trace id a message names: the one the operation's logs and
   * `currentTraceId()` carry, rather than the registry key its trace is kept
   * under, which a reader has no way to look up.
   */
  private reportedTraceId(
    store: Map<string | symbol, unknown>,
    registryKey: string,
  ): string {
    const traceId = store.get(this.options.traceIdKey);
    return typeof traceId === "string" ? traceId : registryKey;
  }

  /**
   * Whether a metric not yet registered is, under `MAX_METRICS`. One that is
   * not is still handed to the caller, so the code around it runs as it
   * would, but it is neither reported nor kept: each call gets a new one.
   * Reported once, as it comes from the same call site every time.
   */
  private admitsMetric(name: string): boolean {
    if (
      this.counters.size + this.gauges.size + this.summaries.size <
      MAX_METRICS
    ) {
      return true;
    }
    if (!this.hasReportedMetricLimit) {
      this.hasReportedMetricLimit = true;
      this.logger.warn(
        `Metric "${name.slice(0, 100)}" is not reported: at most ${MAX_METRICS} metrics are. Name metrics from a fixed set, and put a value that varies - an id, a client's input - in a label. Later metrics past this limit are not reported either, nor logged.`,
      );
    }
    return false;
  }

  private registerCounterChangeHandler<TLabel extends string>(
    counter: Counter<TLabel>,
  ): void {
    counter["_onChange"] = (self: Counter<TLabel>) => {
      this.observeAgentSharedBuffer.upsertCustomMetric(self);
    };
  }

  private registerGaugeChangeHandler<TLabel extends string>(
    gauge: Gauge<TLabel>,
  ): void {
    gauge["_onChange"] = (self: Gauge<TLabel>) => {
      this.observeAgentSharedBuffer.upsertCustomMetric(self);
    };
  }

  private registerSummaryChangeHandler<TLabel extends string>(
    summary: Summary<TLabel>,
  ): void {
    summary["_onChange"] = (self: Summary<TLabel>) => {
      this.observeAgentSharedBuffer.upsertCustomMetric(self);
    };
  }
}
