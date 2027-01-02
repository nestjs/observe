import type { OutgoingHttpOptions } from "../outgoing/http.integration.js";
import type { OutgoingLlmOptions } from "../outgoing/llm/llm-fetch.integration.js";
import type { OtlpExportOptions } from "../otlp/otlp-options.interface.js";
import type { HttpCaptureOptions } from "../utils/capture-request.util.js";
import {
  FactoryProvider,
  ModuleMetadata,
  Provider,
  Type,
} from "@nestjs/common";
import { BaseRpcContext, Transport } from "@nestjs/microservices";
import { GraphQLResolveInfoLike } from "./graphql.interfaces.js";

export interface RedactionOptions {
  /**
   * Whether to scrub log lines at all.
   * @default true
   */
  enabled?: boolean;

  /**
   * Extra patterns to mask, for credentials shaped in a way only your codebase
   * knows about - internal token prefixes, customer identifiers, and so on.
   *
   * Patterns are applied with the global flag whether or not you set it, so a
   * pattern cannot silently mask just the first occurrence in a line. Each is
   * applied as a copy, so the `lastIndex` of a pattern your own code steps
   * through with `exec()` is never moved.
   */
  patterns?: RegExp[];

  /**
   * Extra keys whose values are masked outright, on top of the built-in
   * rules - wherever masking is by key: log attributes, captured headers and
   * bodies, and the query string of a recorded URL. Compared
   * case-insensitively, ignoring `-` and `_`, so "apiKey", "api_key" and
   * "API-KEY" are one entry.
   *
   * The built-in rules already match a name by what it ends in (`resetToken`,
   * `client_secret`, `X-Amz-Signature`), so this is for names that do not say
   * what they hold.
   */
  keys?: string[];

  /**
   * Text substituted for anything redacted.
   * @default '[REDACTED]'
   */
  replacement?: string;

  /**
   * Whether to apply the built-in patterns - bearer tokens, JWTs, AWS key ids,
   * PEM private keys, `key=value` secrets, the password in a URL
   * (`scheme://user:password@host`), the secret in the path of a Slack, Discord,
   * Microsoft Teams or Telegram bot address, and Luhn-valid card numbers.
   *
   * Disable only if you are replacing them wholesale with `patterns`; there is
   * no supported configuration in which forwarding logs unredacted is a good
   * idea, and this switch exists for tuning, not for opting out.
   * @default true
   */
  useDefaultPatterns?: boolean;
}

export interface CreateObserveModuleOptions {
  /**
   * The trace ID key used to identify the trace in the context.
   * This key is used to store the trace ID in the context for later retrieval.
   * If not provided, the default key 'traceId' will be used. An attribute of
   * the same name returned by a `setAttributes` callback is ignored, with a
   * warning, so a sender cannot choose the trace id.
   * @default 'traceId'
   */
  traceIdKey?: string;

  /**
   * A function to generate a trace ID for each request.
   * This function should return a unique string that will be used as the trace ID.
   * If not provided, a default trace ID generator will be used.
   * For HTTP protocols, the request object is passed to the function.
   * For non-HTTP protocols, the request object will be contextual and may not be available.
   * The default implementation uses the 'x-request-id' header if available
   * (for a microservice message, the 'x-request-id' in its packet metadata),
   * or mints a time-ordered UUID (version 7) if not - an id the collector can
   * locate in time without a scan.
   *
   * With `openTelemetry` on, the default names a request in a W3C trace after
   * that trace instead: the trace id of its `traceparent`, written as a UUID,
   * or of the span an OpenTelemetry SDK in the same process opened for it.
   * An 'x-request-id' that names the same trace is kept. Whatever this
   * returns, the W3C trace is then still read alongside it: outbound calls
   * carry it on, so the request stays in the OpenTelemetry trace its caller
   * is in.
   * @default (req) => req.headers['x-request-id'] || uuidv7()
   */
  traceIdGenerator?: (req: unknown) => string;

  /**
   * Whether to augment the ConsoleLogger to include the trace ID in log messages.
   * If true, the trace ID will be included in the log messages by default.
   * This is useful for correlating logs with traces.
   * @default true
   */
  attachTraceIdToLogs?: boolean;

  /**
   * Excludes providers from instrumentation. Return true for an instance that
   * should stay untouched - no proxy is placed around it and none of its
   * methods produce spans.
   *
   * Nest's own `Reflector` is never instrumented, whatever this returns: its
   * metadata lookups run several times a request and say nothing a
   * waterfall is for. Nor are the `mongodb` driver's `MongoClient` and
   * `Db`: their command spans come from the mongodb integration, and a
   * proxied client fails the driver's session identity checks.
   *
   * Runs before the built-in checks, so it also shields providers that
   * cannot even be inspected safely: some libraries (nestjs-cls proxy
   * providers, for instance) register proxies that throw on any property
   * access outside their own context. Those are skipped automatically when
   * inspection throws, but this hook lets you exclude them - or anything
   * else - explicitly.
   * @example (instance) => instance instanceof MyUninstrumentableService
   * @default () => false
   */
  skipInstrumentation?: (instance: unknown) => boolean;

  /**
   * Attaches the source around each in-app stack frame to captured errors, so the
   * throw site can be shown with its code rather than just a file and line.
   *
   * Only the machine running the code can read its own files, which is why this is
   * captured here rather than resolved server-side.
   *
   * Note that enabling this ships fragments of your source to the Observe server,
   * where they are stored alongside the error. Frames inside `node_modules` and
   * Node internals are never read, but application source is - turn this off if
   * that is not acceptable for your codebase.
   *
   * @default true
   */
  sourceContext?:
    | boolean
    | {
        /**
         * Lines to read either side of the frame's line.
         * @default 5
         */
        linesOfContext?: number;
        /**
         * How many in-app frames to attach source for, counted from the top of
         * the stack. Bounds the payload on deep stacks.
         * @default 5
         */
        maxFrames?: number;
        /**
         * Resolves compiled frames back through source maps before reading source.
         *
         * Only needed when the process runs compiled output without Node's own
         * source map support - without it, frames point at `dist/*.js` and the
         * captured source would be compiled JavaScript. With Node started under
         * `--enable-source-maps` (or `process.setSourceMapsEnabled(true)`) stack
         * frames already carry original positions and this is redundant work.
         *
         * Costs a map parse per compiled file on first touch, cached thereafter.
         *
         * @default false
         */
        sourceMaps?: boolean;
      };
}

/** What the agent patches, by the name to import it under. */
export type ObservedPackageName =
  | "@nestjs/bullmq"
  | "@nestjs/graphql/dist/services/resolvers-explorer.service"
  | "@nestjs/microservices"
  | "@nestjs/schedule"
  | "@nestjs/schedule/dist/schedule.explorer"
  | "@nestjs/websockets/context/ws-context-creator"
  | "@opentelemetry/api"
  | "@taskforcesh/bullmq-pro"
  | "bull"
  | "bullmq"
  | "knex/lib/dialects/mssql"
  | "mongodb/lib/cmap/connection"
  | "mssql/lib/tedious/request"
  | "mssql/lib/utils"
  | "mysql2"
  | "pg"
  | "pino"
  | "tedious"
  | "undici/lib/dispatcher/dispatcher-base"
  | "undici/lib/handler/unwrap-handler";

/** Not a promise: a forgotten `await` before `import()` does not compile. */
type ImportedModule = object & { then?: never };

export type ObservedPackages = {
  [Name in ObservedPackageName]?: ImportedModule;
};

export interface ObserveOptions {
  /**
   * Whether the agent runs at all. `false` keeps the module in place - its
   * providers, `TracerService` among them, still resolve - but records and
   * sends nothing: no traces, runtime metrics or forwarded logs, no worker
   * thread, and no request to any collector. It logs one line at startup
   * saying so, and no warning about credentials, which it does not need.
   *
   * For environments that should not report, such as local development:
   * `enabled: process.env.NODE_ENV === "production"`.
   * @default true
   */
  enabled?: boolean;

  /**
   * Application key identifying this service to the collector.
   *
   * `npx @nestjs/observe link` issues the key and secret together and writes
   * them into `.env`; so does the dashboard at https://observe.nestjs.com.
   * Left out - or still holding the `nest new` placeholder - it is read from
   * `OBSERVE_APP_KEY` when the options resolve.
   *
   * Sent as `x-api-key` on every ingest request, alongside `appSecret`.
   * Without valid credentials the collector answers 401 and the batch is
   * dropped; the agent then backs off, to one attempt an hour, until a
   * restart picks up fixed credentials. With this or `appSecret` unset, and
   * nothing in the environment either, nothing is sent to the hosted
   * collector at all - a warning at startup says so - while a collector of
   * your own still receives the batches.
   */
  appKey?: string;

  /**
   * Secret paired with `appKey`, issued with it. Left out - or still holding
   * the `nest new` placeholder - it is read from `OBSERVE_APP_SECRET` when the
   * options resolve.
   *
   * Sent as `x-api-secret`. Shown once when the key is issued and not
   * retrievable afterwards, so treat it as you would a password: supply it from
   * the environment rather than committing it alongside the rest of this config.
   * If it is lost, issue a new pair from the dashboard.
   */
  appSecret?: string;

  /**
   * Base URL of the collector, without a trailing path.
   *
   * One setting for telemetry and profiles both, so the two can never point at
   * different places. Defaults to the hosted collector; set `OBSERVE_ENDPOINT`
   * in the environment to override that without touching this config, which is
   * how a proxy or gateway that forwards to NestJS Observe is usually pointed
   * at.
   *
   * @default 'https://observe-api.nestjs.com'
   */
  endpoint?: string;

  /**
   * Exports traces as OpenTelemetry spans, over OTLP/HTTP, to a receiver of
   * your own - an OpenTelemetry Collector, Jaeger, Grafana Tempo, Honeycomb,
   * or any vendor that takes OTLP - beside what is sent to Observe.
   *
   * Every operation becomes a SERVER span (CONSUMER for a queue job) with its
   * provider method calls as INTERNAL spans and its queries and outbound
   * calls as CLIENT spans, on the same trace ids the W3C `traceparent`
   * headers carry - so services instrumented with OpenTelemetry land in the
   * same traces, the operation's span under the caller's. What is exported
   * is what is recorded, after `tracesSampleRate`, `skipSpans`,
   * `spanCollapse` and redaction; a request whose caller sampled its trace
   * out (`traceparent` flags 00) is not exported.
   *
   * Part of OpenTelemetry interop, so it takes `openTelemetry: true` too,
   * which reads the `traceparent` the spans nest under. Without it, `otlp`
   * stays off and says so at start-up.
   *
   * What the app's plan includes is the collector's to say, in its reply to
   * the agent's batches: every plan exports, a paid one every trace it
   * records - whatever the collector then keeps of its own copy - and Free
   * what NestJS Observe keeps: past Free's daily pacing or its monthly
   * allowance, an operation it keeps without spans is exported without them
   * too - and nothing a few minutes into an outage, when no reply says what
   * that is. Export starts with the first batch the collector accepts, and a
   * collector that grants nothing - one released before export was - leaves
   * it off, with a line in the log.
   *
   * `true` takes everything from the standard `OTEL_EXPORTER_OTLP_*`,
   * `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` variables, as an
   * OpenTelemetry SDK would; an object sets any of it in code. Those
   * variables never turn export on by themselves - an application that also
   * runs an OpenTelemetry SDK has them set for that SDK, and would send
   * every trace twice.
   *
   * Runs beside reporting to NestJS Observe, never instead of it, and only
   * while `openTelemetry` interop is on: off with `enabled: false`, and off
   * without the credentials the hosted collector needs - a proxy at
   * `endpoint` that adds them on the way still counts. Traces only: metrics
   * and logs are not exported.
   * @default false
   */
  otlp?: boolean | OtlpExportOptions;

  /**
   * Unique identifier for the service.
   * If you anticipate running multiple instances of the same service,
   * consider using a unique identifier such as a hostname or container ID.
   * This helps in distinguishing between different instances of the service in the APM.
   *
   * At most 100 characters, the longest the collector accepts. A longer one is
   * cut to fit, with a warning when the application starts: its first 91 and a
   * hash of the whole, so two ids that differ only past the cut stay apart.
   */
  serviceId: string;

  /**
   * The release this process is running - what Releases, regressions and fix
   * verification attribute a change to. A semantic version, a commit hash,
   * anything that changes with each deploy.
   *
   * Leave it unset and the SDK infers one: `OBSERVE_SERVICE_VERSION` if the
   * environment sets it, else the commit a hosting platform or CI job exposes
   * (`VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `GITHUB_SHA`, ...), else the
   * commit checked out where the process runs, else a container platform's
   * revision name. `false` reports no release at all.
   *
   * At most 50 characters, the longest the collector accepts. A longer one is
   * cut to fit, with a warning when the application starts: a commit keeps its
   * first 50, anything else its first 41 and a hash of the whole, so two
   * releases that differ only past the cut stay apart.
   */
  serviceVersion?: string | false;

  /**
   * Interval in milliseconds at which the tracer submits traces to the Agent.
   * The default value is 5000 milliseconds (5 seconds).
   * @default 5000
   */
  flushInterval?: number;

  /**
   * How long, in milliseconds, closing the application waits for buffered
   * telemetry to reach the collector before stopping the agent anyway. Runs
   * on `app.close()`, and on a shutdown signal when the application called
   * `app.enableShutdownHooks()`.
   *
   * `0` skips the final send - for test suites that boot the application
   * with real credentials and should neither send their requests to the
   * project nor wait on the collector at every `close()`.
   * @default 2000
   */
  shutdownFlushTimeout?: number;

  /**
   * Whether to collect runtime metrics: memory, CPU load, GC and event loop
   * latency, sampled on an interval and drawn as gauges.
   *
   * Answers *whether* a process was struggling. `profiling` below answers
   * *which code* it was running - a different signal with a different cost.
   * @default true
   */
  runtimeMetrics?: boolean;

  /**
   * Interval in milliseconds at which runtime metrics are collected and sent to
   * the Agent. Only applicable when `runtimeMetrics` is enabled.
   * @default 60000
   */
  runtimeMetricsInterval?: number;

  /**
   * Continuous profiling: a sampling CPU profiler whose stacks are tagged with
   * the span that was executing, so a slow span can be opened as a flame graph.
   *
   * SHELVED - setting this currently does nothing. The agent does not start the
   * sampler and the collector's /profiles endpoints are unregistered. Kept,
   * along with its implementation and tests, for a later return.
   *
   * Off unless a block is supplied, and off by default inside it. Profiling
   * samples on the profiled thread - V8 profiles the isolate the session is
   * attached to, so it cannot be moved onto the agent's worker - and no agent
   * should start doing that to a customer's process because they upgraded.
   *
   * Built on `node:inspector` rather than a native profiler: a native addon
   * would land in the install of every service using this agent, including the
   * overwhelming majority that never switch this on.
   */
  // profiling?: {
  //   /** @default false */
  //   enabled?: boolean;

  //   /**
  //    * Samples per second. 99 rather than 100 to avoid lockstep with the 10ms
  //    * timers `setInterval` lands on.
  //    * @default 99
  //    */
  //   sampleRateHz?: number;

  //   /**
  //    * Wall clock one upload window covers.
  //    * @default 60000
  //    */
  //   windowMs?: number;

  //   /**
  //    * How much of each window is actually sampled. Duty cycling is what makes
  //    * continuous profiling affordable; the backend records the rate and the
  //    * coverage per window, so a sparsely sampled window is a complete answer
  //    * rather than a gap.
  //    * @default 10000
  //    */
  //   dutyMs?: number;

  //   /**
  //    * Share of one core the profiler may cost before it stops sampling for the
  //    * life of the process.
  //    * @default 3
  //    */
  //   maxCpuPercent?: number;
  // };

  /**
   * The sample rate for traces, which determines the percentage of traces that are sent to the Agent.
   * A value of 1.0 means all traces are sent, while a value of 0.1 means 10% of traces are sent.
   * A value of 0 reads as unset, so it sends every trace rather than none - pass
   * `() => false` to send none.
   * @default 1.0
   */
  tracesSampleRate?:
    | number
    | ((
        protocol: "http" | "rpc" | "grpc" | "graphql" | "ws",
        attributes: any,
      ) => boolean);

  /**
   * Maximum number of traces per batch that can be sent to the Agent.
   * This is useful for controlling the volume of traces sent, especially in high-traffic applications.
   * At most 5000, the most the collector accepts in one batch - a larger value
   * is read as 5000.
   * @default 1000
   */
  maxTracesPerBatch?: number;

  /**
   * Collapses repeated sibling spans before a trace is shipped.
   *
   * A provider the framework calls in a loop - the canonical case is a
   * `ValidationPipe` registered through `APP_PIPE`, which runs once per
   * argument of every GraphQL field resolver - produces thousands of
   * near-identical spans under one parent for a single list query. Every one
   * of them is a metered event, and together they say nothing a count would
   * not.
   *
   * When more than `threshold` siblings under the same parent share a class
   * and method, the slowest `keepSlowest` of them and any that errored stay
   * as ordinary spans, and the rest are replaced by a single node carrying
   * their count (as the `observe.collapsed` tag) and their *summed*
   * duration. That sum is what keeps the parent's self time exact, and the
   * children of the collapsed calls are carried across so class attribution
   * beneath them survives too. The collapsed node is metered as one event.
   *
   * Nothing is skipped and no duration threshold is involved, deliberately:
   * what validation costs is application-specific, and the outliers that
   * explain a slow request are exactly the instances kept whole. What is lost
   * is the relative ordering of the collapsed calls among themselves - the
   * node takes the earliest call's `startOffset` - which is acceptable for
   * calls that are identical by construction.
   *
   * On by default. Set to `false` to ship every span.
   *
   * @default { threshold: 20, keepSlowest: 3 }
   */
  spanCollapse?:
    | false
    | {
        /**
         * Number of siblings sharing a class and method that a parent may
         * hold before the surplus is collapsed. Collapsing starts at
         * `threshold + 1`.
         * @default 20
         */
        threshold?: number;
        /**
         * How many of the slowest instances to keep as individual spans when
         * a group collapses. Errored instances are kept in addition to these.
         * @default 3
         */
        keepSlowest?: number;
      };

  /**
   * Reports an operation without its spans when it ends with one of these
   * status codes - or, given a function, whenever that function returns true.
   *
   * Meant for outcomes that are part of an application's ordinary control
   * flow: a `NotFoundException` for a record that does not exist, a 401 for an
   * expired token, a 400 from a `ValidationPipe`. Every span is a metered
   * event, and the waterfall behind a request that was turned away on purpose
   * is rarely one anybody opens.
   *
   * The operation itself is still reported - its route, status code, duration,
   * user and error - so it stays in every chart and on the Errors page, stack
   * included. What is left behind is the span tree underneath it, manual spans
   * too: the waterfall shows the operation with nothing inside it, and the
   * calls it made are missing from the per-method numbers. That tree is the
   * saving - each of its nodes is an event, so a skipped operation costs its
   * own event (plus its error's, when it failed with one) and nothing more.
   *
   * The status code is the one the operation is reported with. Transports
   * without one of their own - microservices, gRPC, WebSocket gateways -
   * carry a status only when the handler threw: a Nest exception's own 4xx,
   * 500 for anything else. So `[404]` also skips the spans of a message
   * handler that threw `NotFoundException`. Jobs always keep their spans.
   *
   * Decided once the operation has finished, since the outcome is not known
   * before: spans are still recorded while it runs, and dropped before
   * anything is serialized or sent. A function that throws is reported once
   * and read as "keep the spans".
   *
   * @example [400, 401, 403, 404]
   * @example ({ statusCode, duration }) => statusCode === 404 && duration < 1000
   * @default undefined - every operation ships its spans
   */
  skipSpans?: number[] | ((operation: SkipSpansContext) => boolean);

  /**
   * Whether to forward logs to the Observe APM.
   * If true, logs will be forwarded to the Agent for correlation with traces.
   *
   * That is what `ConsoleLogger`, pino and `console` write to stdout and
   * stderr. What a pino `transport` or `pino-pretty` writes is not read.
   * @default false
   */
  forwardLogs?: boolean;

  /**
   * How log lines and error payloads are scrubbed before leaving the process.
   *
   * Applies to forwarded log lines (when `forwardLogs` is enabled) and to the
   * message and stack of every error attached to a trace - a database error
   * quoting its connection string, a failed request quoting a URL with a token
   * in it. Both move text onto someone else's disk, and secrets reach them by
   * accident far more often than by design, so the safe behaviour is the one
   * you get without asking. Set `enabled: false` to turn it off deliberately.
   */
  redaction?: RedactionOptions;

  /**
   * The packages to instrument, for an application whose dependencies are
   * bundled (`nest build --bundle-dependencies`). The agent cannot look them
   * up there, so the application imports them and passes them in. One that is
   * not passed is not recorded.
   *
   * Not needed otherwise: the agent then finds the packages by itself.
   * @example { "@nestjs/schedule": schedule, pg }
   * @default undefined
   */
  packages?: ObservedPackages;

  /**
   * Whether to enable debug mode for the Observe APM.
   * If true, additional debug information will be logged to the console.
   * This is useful for development and troubleshooting purposes.
   * @default false
   */
  debug?: boolean;

  /**
   * HTTP configuration options for the Observe APM.
   */
  http?: {
    /**
     * A list of HTTP endpoints to ignore for tracing.
     */
    ignore?:
      | Array<string | { method: string; path: string | RegExp } | RegExp>
      | ((req: any) => boolean);
    /**
     * Whether to trace CORS preflight requests - the `OPTIONS` request,
     * carrying an `Access-Control-Request-Method` header, that a browser
     * sends ahead of a cross-origin call.
     *
     * Off by default. A preflight is answered by the CORS middleware before
     * any route matches, so it has no route to be grouped under: on, each one
     * is reported under its URL - one "route" per distinct URL, ids included,
     * for every call a browser client makes. That holds whether or not
     * middleware registered ahead of CORS (helmet, compression) ran for it,
     * and on Fastify from `@nestjs/platform-fastify` 12.1.3 none does: Nest
     * answers a preflight there before its middleware. An `OPTIONS` request
     * without that header is traced either way.
     * @default false
     */
    tracePreflights?: boolean;
    /**
     * Tags to be added to all HTTP requests.
     * These tags can be used to provide additional context for the requests.
     * @example { 'environment': 'production', 'version': '1.0.0' }
     * @default {}
     */
    tags?: Record<string, string>;
    /**
     * A function to generate additional attributes for HTTP requests.
     * This function receives the request object and should return an object containing key-value pairs.
     * These attributes can be retrieved later within the trace.
     * @example (req) => ({ 'user-agent': req.headers['user-agent'], 'client-ip': req.ip })
     * @default (req) => ({})
     */
    setAttributes?: (req: any) => {
      [key: string]: string | number | boolean;
    };
    /**
     * A regular expression to obfuscate query parameters in HTTP requests.
     * This is useful for masking sensitive information in query strings.
     *
     * Applied *in addition to* the built-in redaction, which always masks the
     * values of well-known sensitive parameters (`token`, `password`, `code`,
     * `signature`, ...) and the secret in the path of a Slack, Discord,
     * Microsoft Teams or Telegram bot address, whether or not this is set. Use
     * it for what only your application knows is sensitive. It is matched
     * against every URL the agent records, path and query: the request's own,
     * a URL in a captured request header (`referer`, ...) and the URL of an
     * outgoing HTTP call.
     * @default undefined
     */
    queryParamsObfuscateRegex?: RegExp;
    /**
     * What to record of the request itself - the inputs that tell a
     * reproducible problem from a one-off - for a request that **failed**, or
     * one slower than `slowerThanMs` when that is set. Never recorded for an
     * ordinary request.
     *
     * By default a short allow-list of headers that neither authenticate nor
     * identify the caller (`user-agent`, `content-type`, `referer`, ...) and
     * no body. Everything recorded passes through `redaction` first. Set to
     * `false` to record nothing.
     * @example { headers: ['user-agent', 'x-tenant-id'], body: { maxBytes: 4096 }, slowerThanMs: 2000 }
     */
    capture?: HttpCaptureOptions | false;
    /**
     * A function to associate a user identifier with the HTTP request.
     * This function receives the request object and should return a string representing the user ID.
     * If not provided, no user ID will be associated with the request.
     * @example (req) => req.user?.id || 'anonymous'
     * @default undefined
     */
    getUserId?: (req: any) => string;
  };
  /**
   * RPC configuration options for the Observe APM.
   */
  rpc?: {
    /**
     * A function that determines whether to ignore a given RPC request.
     * This function receives the request context and should return true if the request should be ignored.
     */
    ignore?: (transportId: Transport | symbol, ctx: BaseRpcContext) => boolean;
    /**
     * Tags to be added to all RPC requests.
     * These tags can be used to provide additional context for the requests.
     * @example { 'environment': 'production', 'version': '1.0.0' }
     * @default {}
     */
    tags?: Record<string, string>;
    /**
     * A function to generate additional attributes for RPC requests.
     * This function receives the transport and the message context - the
     * transport's own subclass, such as `NatsContext` or `KafkaContext` - and
     * should return an object containing key-value pairs.
     * These attributes can be retrieved later within the trace.
     * @example (transportId, ctx) => (ctx instanceof NatsContext ? { subject: ctx.getSubject() } : {})
     * @default (transportId, ctx) => ({})
     */
    setAttributes?: (
      transportId: Transport | symbol,
      ctx: BaseRpcContext,
    ) => {
      [key: string]: string | number | boolean;
    };
    /**
     * A function to associate a user identifier with the RPC message.
     * This function receives the transport and the message context and should return a string representing the user ID.
     * If not provided, no user ID will be associated with the message.
     * @example (transportId, ctx) => (ctx instanceof NatsContext && ctx.getHeaders()?.get("user-id")) || 'anonymous'
     * @default undefined
     */
    getUserId?: (
      transportId: Transport | symbol,
      ctx: BaseRpcContext,
    ) => string;
  };
  /**
   * GraphQL configuration options for the Observe APM.
   *
   * A GraphQL server is usually an HTTP endpoint, so its requests are already
   * subject to the `http` options above - `http.ignore` drops the request
   * before the GraphQL layer sees it. These options tune what happens *inside*
   * a request that was let through: which operations get a span, and what that
   * span's trace is labelled with.
   *
   * The unit here is one GraphQL operation, not one resolver. Every hook below
   * is called once per operation, with an info object describing it: the
   * operation type as `parentType.name`, and the document's first root field as
   * `fieldName` - the same pair the operation id is built from.
   */
  graphql?: {
    /**
     * A function that determines whether to skip tracing a given operation.
     * Receives the GraphQL resolve info, so it can match on the operation type
     * ("Query", "Mutation", "Subscription") and the field name.
     *
     * Matching on a field name skips the whole operation the field leads, not
     * just that field: an operation is measured end to end, so it is traced or
     * it is not. Over HTTP the request's trace is dropped with it, provider and
     * outgoing spans included, unless the request already names an operation
     * of its own; in a batch, the first operation decides for the request.
     * `setAttributes` still runs for an ignored operation.
     * @example (info) => info.fieldName === 'healthcheck'
     */
    ignore?: (info: GraphQLResolveInfoLike) => boolean;
    /**
     * Tags to be added to traces started by, or labelled from, a GraphQL
     * operation.
     * @example { 'environment': 'production', 'version': '1.0.0' }
     * @default {}
     */
    tags?: Record<string, string>;
    /**
     * A function to generate additional attributes for GraphQL operations.
     * Receives the resolve info and the GraphQL context, and should return an
     * object containing key-value pairs. These attributes can be retrieved
     * later within the trace. Called once, before the operation is processed.
     * @example (info) => ({ 'operation': info.operation?.operation })
     * @default undefined
     */
    setAttributes?: (
      info: GraphQLResolveInfoLike,
      context: any,
    ) => {
      [key: string]: string | number | boolean;
    };
    /**
     * A function to associate a user identifier with the operation.
     *
     * Only consulted for operations that are *not* already inside an HTTP
     * trace - a query over HTTP takes its user id from `http.getUserId`, which
     * sees the whole request. This covers the transports that have no such
     * hook. Operations Apollo runs over `graphql-ws` are not traced yet, so
     * it is not consulted for those.
     * @example (context) => context.req?.user?.id
     * @default undefined
     */
    getUserId?: (context: any) => string;
  };
  /**
   * gRPC configuration options for the Observe APM.
   * This is used to configure the gRPC protocol tracing.
   */
  grpc?: {
    /**
     * A function that determines whether to ignore a given gRPC request.
     * This function receives the gRPC call object and should return true if the request should be ignored.
     */
    ignore?: (call: any) => boolean;
    /**
     * Tags to be added to all gRPC requests.
     * These tags can be used to provide additional context for the requests.
     * @example { 'environment': 'production', 'version': '1.0.0' }
     * @default {}
     */
    tags?: Record<string, string>;
    /**
     * A function to generate additional attributes for gRPC requests.
     * This function receives the gRPC call - its `request`, `metadata` and
     * `operationId` - and should return an object containing key-value pairs.
     * These attributes can be retrieved later within the trace.
     * @example (call) => ({ operation: call.operationId })
     * @default (call) => ({})
     * */
    setAttributes?: (call: any) => {
      [key: string]: string | number | boolean;
    };
    /**
     * A function to associate a user identifier with the gRPC call.
     * This function receives the call and should return a string representing the user ID.
     * If not provided, no user ID will be associated with the call.
     * @example (call) => String(call.metadata.get('user-id')[0] ?? 'anonymous')
     * @default undefined
     */
    getUserId?: (call: any) => string;
  };
  /**
   * Interoperates with OpenTelemetry. Off by default, and off, the agent
   * reads and sends `x-request-id` alone, as it always has. To export the
   * agent's spans over OTLP as well, set `otlp` beside it.
   *
   * On:
   * - A request that arrives in a W3C trace (`traceparent`) is reported under
   *   that trace's id, written as a UUID, so it has the id the rest of the
   *   trace has in the caller's OpenTelemetry backend. An `x-request-id` is
   *   kept when it names the same trace, which is what another service
   *   running the agent sends.
   * - Outbound `fetch` and `node:http` calls carry a `traceparent` beside
   *   `x-request-id` - see `outgoing.http.traceContext`.
   * - With an OpenTelemetry SDK running in the same process - or an SDK
   *   built on it, as Sentry's Node SDK is from version 8 - a request is
   *   reported under the trace of the server span the SDK opened for it, the
   *   request that starts a trace included, and `traceparent` on outbound
   *   calls is left to the SDK.
   * - A BullMQ or Bull job, and a message over a built-in transport - TCP and
   *   Redis on `@nestjs/microservices` 12.0.4 and later, NATS, Kafka,
   *   RabbitMQ, MQTT 5 and gRPC on 12.3.3 and later - carry a W3C
   *   `traceparent` beside their trace id, for whatever runs them to
   *   continue: an OpenTelemetry SDK in the Nest process that runs one does,
   *   in the span an instrumentation such as `bullmq-otel` opens for the
   *   work, else in the trace handed on - so its spans there, and the calls
   *   they make, stay in the trace that handed the work on.
   *
   * A `traceIdGenerator` passed to `createObserveModule()` still names the
   * trace; the W3C one is carried on beside it.
   *
   * It works only beside reporting to NestJS Observe. It is on from
   * start-up, and stays on through collector outages and rate limits, so
   * traces through the services around this one stay whole from an
   * instance's first request, and while NestJS Observe is down. It pauses -
   * each time with a line in the log - only while the collector refuses the
   * app's credentials or the agent's worker is down, and resumes with the
   * next batch the collector accepts. With `enabled: false`, or without
   * credentials for the hosted collector, it never turns on.
   * @default false
   */
  openTelemetry?: boolean;
  /**
   * Spans for what leaves the process: database queries (`pg`, `mysql2`, `mssql`,
   * `tedious`, `mongodb` - and so every ORM built on them) and outbound HTTP requests
   * (`fetch`/undici and `node:http`, so axios too). On by default; `false`
   * switches all of it off.
   *
   * A query span is named after its verb and table (`SELECT users`) and
   * carries the statement with every literal removed; bound parameters are
   * never read. An HTTP span is named after the method and host, and carries
   * the URL with sensitive query parameters masked, and with the secret in
   * the path of a Slack, Discord, Microsoft Teams or Telegram bot address.
   */
  outgoing?:
    | false
    | {
        /** @default true */
        database?: boolean;
        /** @default true */
        http?: boolean | OutgoingHttpOptions;
        /**
         * Model calls: for a `fetch` to a model provider (OpenAI, Anthropic,
         * Gemini, Bedrock, Mistral and others), the model and the tokens its
         * response reports, read as the response passes through to the
         * caller. Prompts and completions are never read into the report.
         * Needs `http`; calls made through `node:http` (axios) keep their
         * plain span. Off, the global `fetch` is left as it was: `forRoot`
         * puts the original back, and `forRootAsync` does when the agent
         * starts.
         * @default true
         */
        llm?: boolean | OutgoingLlmOptions;
      };
  /**
   * WebSocket gateway configuration options for the Observe APM.
   *
   * The unit is one inbound message handled by a `@SubscribeMessage()`
   * method, reported as a request whose operation id is
   * `GatewayClass:pattern`. Connection and disconnection are not operations
   * and are not reported. A message has no carrier for a trace id, so each one
   * opens a trace of its own.
   */
  ws?: {
    /**
     * A function that determines whether to skip tracing a given message.
     * @example (message) => message.pattern === 'ping'
     * @default () => false
     */
    ignore?: (message: WsMessageContext) => boolean;
    /**
     * Tags to be added to every gateway message trace.
     * @default {}
     */
    tags?: Record<string, string | number | boolean>;
    /**
     * A function to generate additional attributes for a message. These can be
     * retrieved later within the trace.
     * @default () => ({})
     */
    setAttributes?: (message: WsMessageContext) => {
      [key: string]: string | number | boolean;
    };
    /**
     * A function to associate a user identifier with the message - typically
     * read from whatever the connection handler attached to the client.
     * @example (message) => message.client.data?.userId
     * @default undefined
     */
    getUserId?: (message: WsMessageContext) => string | undefined;
  };
  /**
   * Jobs configuration options for the Observe APM.
   *
   * Covers every handler reported as a job: BullMQ processors, and the
   * `@Cron`, `@Interval` and `@Timeout` handlers of `@nestjs/schedule`. For a
   * scheduled handler the scheduler type (`cron`, `interval`, `timeout`)
   * stands in for `queueName`, the decorator's `name` option - or
   * `ClassName.methodName` when none was given - for `name`, and every firing
   * gets a fresh `id`.
   */
  jobs?: {
    /**
     * A function that determines whether to skip tracing a given job run.
     * Receives the same descriptor as `setAttributes`, so it can match on the
     * queue (or scheduler type) and the job name.
     *
     * An ignored run still executes under a trace id of its own - log lines
     * stay correlated, and jobs it enqueues inherit that id - but no trace is
     * opened for it, so none of its spans are recorded and nothing is shipped.
     * @example (job) => job.queueName === 'interval' && job.name === 'heartbeat'
     * @default () => false
     */
    ignore?: (job: JobContext) => boolean;
    /**
     * Tags to be added to all job requests.
     * These tags can be used to provide additional context for the requests.
     * @example { 'environment': 'production', 'version': '1.0.0' }
     * @default {}
     */
    tags?: Record<string, string>;
    /**
     * A function to generate additional attributes for job processing.
     * This function receives the job object and should return an object containing key-value pairs.
     * These attributes can be retrieved later within the trace.
     * @example (job) => ({ 'queueName': job.queueName, 'jobName': job.name })
     * @default (job) => ({})
     */
    setAttributes?: (job: JobContext) => {
      [key: string]: string | number | boolean;
    };
  };
}

export type ObserveModuleOptionsWithDefaults =
  Required<CreateObserveModuleOptions> & ObserveOptions;

/**
 * Implemented by the class passed to `ObserveModule.forRootAsync()` as
 * `useClass` or `useExisting`.
 */
export interface ObserveOptionsFactory {
  createObserveOptions(): Promise<ObserveOptions> | ObserveOptions;
}

export interface ObserveModuleAsyncOptions
  extends Pick<ModuleMetadata, "imports"> {
  useExisting?: Type<ObserveOptionsFactory>;
  useClass?: Type<ObserveOptionsFactory>;
  useFactory?: (...args: any[]) => Promise<ObserveOptions> | ObserveOptions;
  inject?: FactoryProvider["inject"];
  /**
   * Extra providers to be registered
   */
  extraProviders?: Provider[];
  /**
   * Set to true to register ObserveModule as a global module
   */
  global?: boolean;
}

/** What a `jobs` option hook is told about the run being started. */
export interface JobContext {
  /** The BullMQ queue, or the scheduler type for a scheduled handler. */
  queueName: string;
  name: string;
  /**
   * Absent until the queue driver has assigned one. Always present for a
   * scheduled handler, where it identifies this particular firing.
   */
  id: string | undefined;
}

/** What `TracerService.runJob` is told about the run it traces. */
export interface RunJobOptions {
  /**
   * Groups runs the way a queue does - `kafka`, `cron`. Reaches the `jobs`
   * hooks as `queueName`.
   */
  queueName: string;
  /**
   * A topic or a cron name, never a per-run value: runs aggregate under it.
   * Cut to 255 characters.
   */
  name: string;
  /** Identifies this particular run. A fresh one is minted when absent. */
  id?: string | number;
  /**
   * The trace id to report under, as read off an inbound message. Held to the
   * shape of an inbound `x-request-id`; anything else is ignored and the run
   * mints its own.
   */
  traceId?: string;
  /**
   * When the message was enqueued, as read off the queue that delivered it.
   * Reported with the run's queue wait, measured to the moment `runJob` is
   * called. A value a `Date` cannot hold is ignored.
   */
  enqueuedAt?: Date | number;
  /**
   * Attempts already made when this run started - 0 on the first. A value
   * that is not a whole number of 0 or more is ignored.
   */
  attemptsMade?: number;
  /**
   * Attempts the queue allows the message in all. A value that is not a whole
   * number of 1 or more is ignored.
   */
  maxAttempts?: number;
}

/** What a `skipSpans` function is told about the operation that finished. */
export interface SkipSpansContext {
  /**
   * The transport, as reported: `http` or `https`, `graphql` for an operation
   * that arrived without an HTTP request, `ws` for a gateway message, or the
   * microservice transport's name (`TCP`, `GRPC`, ...).
   */
  protocol: string;
  /**
   * The route, message pattern, gateway pattern or GraphQL root field.
   * Absent when none was resolved.
   */
  operationId: string | undefined;
  /** The HTTP method. Absent off HTTP. */
  method: string | undefined;
  /**
   * The status the operation is reported with. See `skipSpans` for where it
   * comes from on transports that have none of their own.
   */
  statusCode: number | undefined;
  /** How long the operation took, in milliseconds. */
  duration: number;
  /**
   * Class name of the exception the operation failed with, e.g.
   * `NotFoundException`. Absent when it did not fail with one.
   */
  errorClass: string | undefined;
}

/** What a `ws` option hook is told about the message being handled. */
export interface WsMessageContext {
  /** Class name of the gateway handling the message. */
  gateway: string;
  /** The `@SubscribeMessage()` pattern. */
  pattern: string;
  /** The client socket, as the platform adapter hands it to the gateway. */
  client: any;
  /** The message payload. Never recorded - it is here for the hooks only. */
  data: unknown;
}
