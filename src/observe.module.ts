import {
  DynamicModule,
  Inject,
  Logger,
  Module,
  NestApplicationOptions,
  Provider,
} from "@nestjs/common";
import {
  DiscoveryModule,
  DiscoveryService,
  HttpAdapterHost,
  MetadataScanner,
  ModulesContainer,
} from "@nestjs/core";
import { AsyncLocalStorage } from "async_hooks";
import { isObservable, Observable } from "rxjs";
import { ObserveAgentSharedBuffer } from "./agent/observe-agent.shared-buffer.js";
import { ObserveAgentWorker } from "./agent/observe-agent.worker.js";
import { ObjectivesRegistry } from "./objectives/objectives.registry.js";
import { createInstanceDecorator } from "./instrument/create-instance-decorator.instrument.js";
import {
  CreateObserveModuleOptions,
  ObserveModuleAsyncOptions,
  ObserveModuleOptionsWithDefaults,
  ObserveOptionsFactory,
  ObserveOptions,
} from "./interfaces/observe-options.interface.js";
import { CALLER_METADATA_KEY, OBSERVE_OPTIONS } from "./observe.constants.js";
import { GraphQLObserveAgentService } from "./protocols/graphql-observe-agent.service.js";
import {
  HttpObserveAgentService,
  shareHttpAdapterHooks,
} from "./protocols/http-observe-agent.service.js";
import { OutgoingObserveAgentService } from "./outgoing/outgoing-observe-agent.service.js";
import { OtlpTraceExporter } from "./otlp/otlp-trace-exporter.service.js";
import {
  installLlmFetchObserver,
  llmCallsOff,
  uninstallLlmFetchObserver,
} from "./outgoing/llm/llm-fetch.integration.js";
import { BullObserveAgentService } from "./protocols/bull-observe-agent.service.js";
import { QueueObserveAgentService } from "./protocols/queue-observe-agent.service.js";
import { RpcObserveAgentService } from "./protocols/rpc-observe-agent.service.js";
import { ScheduleObserveAgentService } from "./protocols/schedule-observe-agent.service.js";
import { WsObserveAgentService } from "./protocols/ws-observe-agent.service.js";
import { LoggerPatcherService } from "./services/logger-patcher.service.js";
import { NodeRuntimeMetricsService } from "./services/node-runtime-metrics.service.js";
import { resolveSpanCollapseSettings } from "./services/collapse-repeated-spans.util.js";
import { OperationTraceRegistry } from "./services/operation-trace.registry.js";
import { resolveSkipSpans } from "./services/skip-spans.util.js";
import { StdoutForwarderService } from "./services/stdout-forwarder.service.js";
import { TraceSamplerService } from "./services/trace-sampler.service.js";
import { TracerService } from "./services/tracer.service.js";
import { KeyOf } from "./types/key-of.type.js";
import { assertModuleOptions } from "./utils/assert-module-options.util.js";
import { setAgentHook } from "./utils/shared-hook-slot.util.js";
import { defaultTraceIdGenerator } from "./utils/default-trace-id-generator.util.js";
import { recordTraceIdGeneratorOrigin } from "./utils/trace-id-generator-origin.util.js";
import {
  OpenTelemetryInteropGate,
  traceparentToHandOn,
} from "./utils/trace-handoff.util.js";
import {
  fitServiceVersion,
  MAX_SERVICE_VERSION_LENGTH,
} from "./utils/fit-service-version.util.js";
import { fitToLength } from "./utils/fit-to-length.util.js";
import { inferServiceVersion } from "./utils/infer-service-version.util.js";
import { LogRedactor } from "./utils/log-redactor.js";
import { liveTraceId } from "./utils/operation-state.util.js";
import { recordOptionsOfApplication } from "./utils/options-of-application.util.js";

/**
 * All three async providers are optional on the options type, but one of them
 * has to be there. Stating that here beats the `undefined` token Nest would
 * otherwise try to resolve, which fails much later with no mention of why.
 */
const MISSING_ASYNC_OPTIONS_PROVIDER =
  'ObserveModule.forRootAsync() requires one of "useFactory", "useClass" or "useExisting".';

/**
 * The longest `serviceId` the collector accepts. It rides on every batch, and
 * a longer one is not cut there: every batch would be refused.
 */
const MAX_SERVICE_ID_LENGTH = 100;

/**
 * `serviceId`, cut to what the collector accepts the way a named release is,
 * with a warning when the application starts.
 */
function withServiceId<Options extends Pick<ObserveOptions, "serviceId">>(
  options: Options,
): Options {
  const named = options.serviceId;
  if (typeof named !== "string" || named.length <= MAX_SERVICE_ID_LENGTH) {
    return options;
  }
  const sent = fitToLength(named, MAX_SERVICE_ID_LENGTH);
  new Logger("ObserveModule").warn(
    `serviceId "${named}" is sent as "${sent}": the collector takes at most ${MAX_SERVICE_ID_LENGTH} characters.`,
  );
  return { ...options, serviceId: sent };
}

/** The credentials `nest new` writes before an account exists. */
const SCAFFOLD_CREDENTIALS = {
  appKey: "YOUR_APP_KEY",
  appSecret: "YOUR_APP_SECRET",
} as const;

/**
 * `appKey` and `appSecret` from `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET`
 * when the options leave them out - or still hold the `nest new`
 * placeholders, which is what a project linked with
 * `npx @nestjs/observe link` keeps in its AppModule while the real pair sits
 * in its `.env`. A value the application passes explicitly always wins.
 *
 * Read when the options resolve, which for `forRoot()` is when AppModule is
 * imported: early enough for `node --env-file` and `nest start --env-file`,
 * which load the file before any module runs.
 */
function credentialFromEnv(
  value: string | undefined,
  placeholder: string,
  variable: string,
): string | undefined {
  return (!value || value === placeholder) && process.env[variable]
    ? process.env[variable]
    : value;
}

function withCredentialsFromEnv<
  Options extends Pick<ObserveOptions, "appKey" | "appSecret">,
>(options: Options): Options {
  return {
    ...options,
    appKey: credentialFromEnv(
      options.appKey,
      SCAFFOLD_CREDENTIALS.appKey,
      "OBSERVE_APP_KEY",
    ),
    appSecret: credentialFromEnv(
      options.appSecret,
      SCAFFOLD_CREDENTIALS.appSecret,
      "OBSERVE_APP_SECRET",
    ),
  };
}

/**
 * Names the release when the application did not, so Releases, regressions
 * and fix verification work without anyone threading a version through the
 * build. Resolved once, with the rest of the options: the answer cannot change
 * while the process runs. `serviceVersion: false` opts out.
 *
 * A release the application names is cut to what the collector accepts, as
 * an inferred one is - sent whole, it would cost every batch it rides in.
 */
function withServiceVersion<
  Options extends Pick<ObserveOptions, "serviceVersion" | "debug">,
>(options: Options): Options {
  const named = options.serviceVersion;
  if (typeof named === "string" && named.length > MAX_SERVICE_VERSION_LENGTH) {
    const sent = fitServiceVersion(named);
    new Logger("ObserveModule").warn(
      `serviceVersion "${named}" is sent as "${sent}": the collector takes at most ${MAX_SERVICE_VERSION_LENGTH} characters.`,
    );
    return { ...options, serviceVersion: sent };
  }
  if (named || named === false) {
    return options;
  }
  const inferred = inferServiceVersion();
  if (options.debug) {
    new Logger("ObserveModule").debug(
      inferred
        ? `serviceVersion "${inferred.version}" inferred from ${inferred.source}.`
        : "serviceVersion is not set and none could be inferred, so telemetry will carry no release.",
    );
  }
  return inferred ? { ...options, serviceVersion: inferred.version } : options;
}

export function createObserveModule<Store extends Record<string, unknown>>(
  options: CreateObserveModuleOptions = {},
) {
  options.traceIdKey ??= "traceId";
  options.attachTraceIdToLogs ??= true;
  options.traceIdGenerator ??= defaultTraceIdGenerator;
  // While the options are a plain object - see the function.
  recordTraceIdGeneratorOrigin(options);
  options.skipInstrumentation ??= () => false;

  // Inert until the agent starts with `outgoing.llm` on - see the function.
  // `forRoot` puts the original back if its options turn model calls off.
  installLlmFetchObserver();

  const asyncLocalStorage = new AsyncLocalStorage<Map<KeyOf<Store>, unknown>>();
  const operationTraceRegistry = new OperationTraceRegistry(
    asyncLocalStorage as AsyncLocalStorage<
      Map<
        KeyOf<{
          [CALLER_METADATA_KEY]: string;
        }>,
        any
      >
    >,
    options.sourceContext,
  );
  // Read by the microservice dispatch hook, which a client is handed as it is
  // instantiated - before the module's options resolve. Configured below.
  const openTelemetryInterop = new OpenTelemetryInteropGate();

  @Module({
    imports: [DiscoveryModule],
    providers: [
      {
        provide: "ASSERT_MODULE_OPTIONS",
        useFactory: assertModuleOptions,
        inject: [{ token: OBSERVE_OPTIONS, optional: true }],
      },
      {
        provide: OpenTelemetryInteropGate,
        useFactory: (
          observeOptions?: ObserveModuleOptionsWithDefaults,
          observeAgentSharedBuffer?: ObserveAgentSharedBuffer,
        ) =>
          openTelemetryInterop.configure(
            observeOptions,
            observeAgentSharedBuffer,
          ),
        inject: [
          { token: OBSERVE_OPTIONS, optional: true },
          ObserveAgentSharedBuffer,
        ],
      },
      {
        provide: AsyncLocalStorage,
        useValue: asyncLocalStorage,
      },
      {
        provide: OperationTraceRegistry,
        // The instance already exists (the instrumentation hook below holds
        // it), so this is the one moment the resolved `ObserveOptions` and the
        // registry meet: `spanCollapse`, `skipSpans` and `redaction` are
        // applied here.
        // Optional because `ASSERT_MODULE_OPTIONS` owns the missing-options
        // error.
        useFactory: (observeOptions?: ObserveModuleOptionsWithDefaults) => {
          operationTraceRegistry.configureSpanCollapse(
            resolveSpanCollapseSettings(observeOptions?.spanCollapse),
          );
          operationTraceRegistry.configureSkipSpans(
            resolveSkipSpans(observeOptions?.skipSpans),
          );
          operationTraceRegistry.configureRedaction(
            observeOptions?.redaction?.enabled === false
              ? null
              : new LogRedactor(observeOptions?.redaction),
          );
          return operationTraceRegistry;
        },
        inject: [{ token: OBSERVE_OPTIONS, optional: true }],
      },
      TracerService,
      LoggerPatcherService,
      HttpObserveAgentService,
      RpcObserveAgentService,
      // A no-op unless @nestjs/graphql is installed and registered; it claims
      // the request lifecycle hooks only when it finds them.
      GraphQLObserveAgentService,
      ObserveAgentWorker,
      ObserveAgentSharedBuffer,
      // Reads `@Objective` off the controllers at boot, for the buffer to
      // pair with the routes their handlers serve.
      ObjectivesRegistry,
      TraceSamplerService,
      NodeRuntimeMetricsService,
      // Registered unconditionally; the service itself is a no-op unless
      // `forwardLogs` is enabled, and it redacts before anything is buffered.
      StdoutForwarderService,
      QueueObserveAgentService,
      // A no-op unless bull - the driver behind @nestjs/bull - is installed.
      BullObserveAgentService,
      // A no-op unless @nestjs/schedule is installed; it patches the explorer
      // from its constructor so the patch lands before any handler is found.
      ScheduleObserveAgentService,
      // A no-op unless @nestjs/websockets is installed.
      WsObserveAgentService,
      OutgoingObserveAgentService,
      // A no-op unless `otlp` asks for export.
      OtlpTraceExporter,
    ],
    exports: [AsyncLocalStorage, TracerService],
  })
  class ObserveModule {
    readonly logger = new Logger(ObserveModule.name);

    constructor(
      readonly httpAdapterHost: HttpAdapterHost,
      readonly asyncLocalStorage: AsyncLocalStorage<Map<KeyOf<Store>, any>>,
      @Inject(OBSERVE_OPTIONS)
      readonly options: ObserveModuleOptionsWithDefaults,
    ) {
      recordOptionsOfApplication(httpAdapterHost, options);
    }

    static forRoot(observeOpts: ObserveOptions): DynamicModule {
      // Options that turn model calls off give `fetch` back now, before the
      // application's clients are constructed around the wrapper.
      if (llmCallsOff(observeOpts.outgoing)) {
        uninstallLlmFetchObserver();
      } else {
        installLlmFetchObserver();
      }
      return {
        global: true,
        module: ObserveModule,
        providers: [
          {
            provide: OBSERVE_OPTIONS,
            useValue: withServiceVersion(
              withServiceId(
                withCredentialsFromEnv({
                  ...options,
                  ...observeOpts,
                }),
              ),
            ),
          },
        ],
      };
    }

    static forRootAsync(options: ObserveModuleAsyncOptions): DynamicModule {
      return {
        module: ObserveModule,
        global: options.global ?? true,
        imports: options.imports,
        providers: [
          ...this.createAsyncProviders(options),
          ...(options.extraProviders || []),
        ],
      };
    }

    static createAsyncProviders(
      asyncOptions: ObserveModuleAsyncOptions,
    ): Provider[] {
      if (asyncOptions.useExisting || asyncOptions.useFactory) {
        return [this.createAsyncOptionsProvider(asyncOptions)];
      }
      const useClass = asyncOptions.useClass;
      if (!useClass) {
        throw new Error(MISSING_ASYNC_OPTIONS_PROVIDER);
      }
      return [
        this.createAsyncOptionsProvider(asyncOptions),
        {
          provide: useClass,
          useClass,
        },
      ];
    }

    static createAsyncOptionsProvider(
      asyncOptions: ObserveModuleAsyncOptions,
    ): Provider {
      const useFactory = asyncOptions.useFactory;
      if (useFactory) {
        return {
          provide: OBSERVE_OPTIONS,
          useFactory: async (...args: any[]) => {
            const opts = await useFactory(...args);
            return withServiceVersion(
              withServiceId(
                withCredentialsFromEnv({
                  ...options,
                  ...opts,
                }),
              ),
            );
          },
          inject: asyncOptions.inject || [],
        };
      }
      const optionsFactoryToken =
        asyncOptions.useExisting ?? asyncOptions.useClass;
      if (!optionsFactoryToken) {
        throw new Error(MISSING_ASYNC_OPTIONS_PROVIDER);
      }
      return {
        provide: OBSERVE_OPTIONS,
        useFactory: async (optionsFactory: ObserveOptionsFactory) =>
          withServiceVersion(
            withServiceId(
              withCredentialsFromEnv({
                ...options,
                ...(await optionsFactory.createObserveOptions()),
              }),
            ),
          ),
        inject: [optionsFactoryToken],
      };
    }
  }

  const skipInstrumentation = (instance: unknown): boolean => {
    try {
      return (
        // The user hook runs first so it can exclude providers whose mere
        // inspection throws before the structural checks below ever touch
        // them.
        options.skipInstrumentation!(instance) ||
        [
          asyncLocalStorage,
          operationTraceRegistry,
          openTelemetryInterop,
        ].includes(
          instance as
            | AsyncLocalStorage<any>
            | OperationTraceRegistry
            | OpenTelemetryInteropGate,
        ) ||
        instance instanceof TraceSamplerService ||
        instance instanceof TracerService ||
        instance instanceof ObserveAgentSharedBuffer ||
        // Consulted as each request's snapshot is buffered: agent bookkeeping,
        // not application code.
        instance instanceof ObjectivesRegistry ||
        // Its methods run *inside* the traces it opens, so instrumenting it
        // would put a span for the agent itself at the root of every GraphQL
        // operation it records.
        instance instanceof GraphQLObserveAgentService ||
        // Same reason: its wrapper runs inside the job traces it opens.
        instance instanceof ScheduleObserveAgentService ||
        instance instanceof WsObserveAgentService ||
        instance instanceof OutgoingObserveAgentService ||
        // Handed every finished operation from inside its completion: agent
        // bookkeeping, like the buffer that hands them over.
        instance instanceof OtlpTraceExporter ||
        // Nest's discovery machinery, which the GraphQL agent walks to map
        // root fields back to their resolver classes. It has to stay
        // unproxied: ModulesContainer extends Map, and a Map method invoked
        // with the instrumentation proxy as its receiver throws "called on
        // incompatible receiver" - Map's internal slots live on the target,
        // and a proxy does not forward them.
        instance instanceof ModulesContainer ||
        instance instanceof DiscoveryService ||
        instance instanceof MetadataScanner ||
        // `@nestjs/graphql`'s ResolverDecoratorHost, matched structurally
        // because the package is an optional peer. Its `onRequestStart` /
        // `onRequestEnd` methods invoke the hooks this module registers, so
        // instrumenting it would wrap the agent's own bookkeeping in spans
        // inside every operation it measures.
        isResolverDecoratorHost(instance)
      );
    } catch {
      // An instance that throws on inspection - `instanceof` runs its
      // prototype trap, `isResolverDecoratorHost` reads properties - cannot
      // be instrumented either way. nestjs-cls proxy providers are the
      // canonical case: any access outside a CLS context throws
      // ProxyProviderNotResolvedException, and instrumentation runs at
      // bootstrap, where no such context exists. Leaving the provider alone
      // is the only answer that lets the app start.
      return true;
    }
  };

  return {
    ObserveInstrument: {
      // Exclusions live entirely in the decorator: the framework's contract
      // is `instanceDecorator` alone (nestjs/nest#17559 dropped a separate
      // skip hook to avoid duplicating APIs). Newer cores additionally wrap
      // this in a safety net that falls back to the undecorated instance,
      // with a warning, should it ever throw.
      instanceDecorator: (() => {
        const decorate = createInstanceDecorator<Store>(
          asyncLocalStorage,
          operationTraceRegistry,
          {
            traceIdKey: options.traceIdKey,
            skipInstrumentation,
          },
        );
        return (instance: unknown) => {
          // Proof that `instrument` reached NestFactory: the registry then
          // stops reading an operation with no spans as its absence.
          operationTraceRegistry.markInstrumented();
          shareHooksOfHttpAdapter(instance);
          deliverRepliesToTheirCaller(instance, asyncLocalStorage);
          propagateTraceIdThrough(
            instance,
            // Not a finished operation's, past its grace period: a message a
            // timer it left armed sends is no part of its trace.
            () =>
              liveTraceId(
                asyncLocalStorage.getStore() as Map<unknown, unknown>,
                options.traceIdKey!,
              ),
            (traceId) =>
              openTelemetryInterop.isOn()
                ? traceparentToHandOn(asyncLocalStorage.getStore(), traceId)
                : undefined,
          );
          return decorate(instance as never);
        };
      })(),
    } as NestApplicationOptions["instrument"],
    ObserveModule,
  };
}

/**
 * Shares the HTTP adapter's request and response hooks with the application
 * from the moment Nest creates the `HttpAdapterHost`, ahead of every provider
 * of the application's, so a hook it sets on the adapter runs beside the
 * agent's - see `shareHttpAdapterHooks`.
 */
function shareHooksOfHttpAdapter(instance: unknown): void {
  try {
    if (instance instanceof HttpAdapterHost) {
      shareHttpAdapterHooks(instance);
    }
  } catch {
    // `instanceof` runs a proxy's prototype trap, which may throw, and Nest
    // 11 does not guard the instance decorator.
  }
}

/**
 * Makes a microservice client send the current trace id with every packet.
 *
 * TCP and Redis clients carry it from `@nestjs/microservices` 12.0.4, and
 * the NATS, Kafka, RabbitMQ, MQTT 5 and gRPC clients - as a header - from
 * 12.3.3 (nestjs/nest#18386). Every client has had the method since 12.0.4,
 * but those others call the hook only from 12.3.3, so on the versions
 * between, registering it there changes nothing.
 *
 * `setOnDispatchHook` is the client-side counterpart of the server's
 * processing hooks, and only exists on `@nestjs/microservices` versions that
 * carry packet metadata - so this is a feature test, and a no-op on every
 * version before. The id goes out under the same name an HTTP hop uses, and
 * `defaultTraceIdGenerator` reads it back from the receiving context.
 *
 * With OpenTelemetry interop on, `traceparentFor` names a W3C `traceparent`
 * to send beside it, which the receiving agent hands to an OpenTelemetry SDK
 * in its process - see `traceparentToHandOn`.
 *
 * The hook is the application's to set too - Nest names a tenant and a
 * locale as packet metadata - so the agent's part is set beside it: a
 * dispatch hook the application sets on the client from here on runs first,
 * and the agent's after it, adding the id beside what it wrote and never
 * over an id it chose. Nest hands the same client over again for an alias,
 * which replaces the agent's part rather than nesting it. A hook set in the
 * client's own factory is already in place, and cannot be read.
 */
function propagateTraceIdThrough(
  instance: unknown,
  currentTraceId: () => unknown,
  traceparentFor: (traceId: string) => string | undefined,
): void {
  const client = instance as { setOnDispatchHook?: unknown };
  try {
    if (typeof client?.setOnDispatchHook !== "function") {
      return;
    }
  } catch {
    // A provider whose mere inspection throws - the decorator's own
    // exclusions deal with it; it is certainly not a microservice client.
    return;
  }
  setAgentHook<DispatchHook>(
    client,
    "setOnDispatchHook",
    (packet) => {
      const traceId = currentTraceId();
      if (typeof traceId !== "string") {
        return;
      }
      if (!packet.metadata?.["x-request-id"]) {
        packet.metadata = { ...packet.metadata, "x-request-id": traceId };
      }
      // Only beside the id this operation sends: an id the application chose
      // names a trace of its own, and the packet is left as it made it.
      if (
        packet.metadata?.["x-request-id"] === traceId &&
        !packet.metadata["traceparent"]
      ) {
        const traceparent = traceparentFor(traceId);
        if (traceparent) {
          packet.metadata = { ...packet.metadata, traceparent };
        }
      }
    },
    composeDispatchHook,
  );
}

type DispatchHook = (packet: { metadata?: Record<string, string> }) => void;

/** The dispatch hook the client is given: the application's, then the agent's. */
function composeDispatchHook(
  application: DispatchHook | undefined,
  agent: DispatchHook,
): DispatchHook {
  if (!application) {
    return agent;
  }
  return function (this: unknown, packet) {
    application.call(this, packet);
    agent.call(this, packet);
  };
}

/**
 * Makes what a microservice client's call emits arrive in the async context
 * of the caller that subscribed to it.
 *
 * A client's replies come from events of its connection, and Node runs those
 * in the async context the connection was opened in: a `ClientProxy`
 * connects on first use, in the request that used it first, and grpc-js
 * starts the calls made while its channel connects from the first one's
 * attempt. Whatever a later caller chained onto its reply - a log line, a
 * span, the next call's packet - read that request's store, and carried its
 * trace id, for as long as the connection lived.
 *
 * Only what the client hands out is wrapped: the `Observable` of
 * `ClientProxy#send`, and of each method a `ClientGrpc#getService` service
 * has. Matched by shape, as the optional peer is never imported here; an
 * instance that cannot be inspected or written to is left as it is.
 */
function deliverRepliesToTheirCaller(
  instance: unknown,
  asyncLocalStorage: AsyncLocalStorage<unknown>,
): void {
  const client = instance as {
    send?: (...args: unknown[]) => unknown;
    emit?: unknown;
    connect?: unknown;
    close?: unknown;
    dispatchEvent?: unknown;
    getService?: (...args: unknown[]) => unknown;
    getClientByServiceName?: unknown;
  };
  const inCaller = (replies: unknown) =>
    isObservable(replies)
      ? inSubscriberContext(replies, asyncLocalStorage)
      : replies;
  try {
    const { send, getService } = client ?? {};
    if (
      typeof getService === "function" &&
      typeof client.getClientByServiceName === "function"
    ) {
      client.getService = function (this: unknown, ...args: unknown[]) {
        const service = getService.apply(this, args);
        if (typeof service === "object" && service !== null) {
          const methods = service as Record<string, unknown>;
          for (const name of Object.keys(methods)) {
            const method = methods[name];
            if (typeof method === "function") {
              methods[name] = function (this: unknown, ...callArgs: unknown[]) {
                return inCaller(method.apply(this, callArgs));
              };
            }
          }
        }
        return service;
      };
    } else if (
      typeof send === "function" &&
      typeof client.emit === "function" &&
      typeof client.connect === "function" &&
      typeof client.close === "function" &&
      typeof client.dispatchEvent === "function"
    ) {
      client.send = function (this: unknown, ...args: unknown[]) {
        return inCaller(send.apply(this, args));
      };
    }
  } catch {
    // A provider that throws on inspection, or cannot be written to, is not
    // a client this can help - the decorator's own exclusions deal with it.
  }
}

/**
 * `source`, with each value, error and completion delivered in the store the
 * subscriber subscribed in. The store is re-entered rather than every async
 * context with it: the agent's own is what its trace id is read from, and a
 * reply whose context is already that store pays nothing more.
 */
function inSubscriberContext<T>(
  source: Observable<T>,
  asyncLocalStorage: AsyncLocalStorage<unknown>,
): Observable<T> {
  return new Observable<T>((subscriber) => {
    const store = asyncLocalStorage.getStore();
    return source.subscribe({
      next: (value) =>
        asyncLocalStorage.run(store, () => subscriber.next(value)),
      error: (error: unknown) =>
        asyncLocalStorage.run(store, () => subscriber.error(error)),
      complete: () => asyncLocalStorage.run(store, () => subscriber.complete()),
    });
  });
}

/**
 * Identifies `@nestjs/graphql`'s `ResolverDecoratorHost` without importing the
 * package, which is an optional peer. `decorate`/`setDecorator` plus the
 * request-hook accessors are its public surface and unlikely to appear together
 * on anything else.
 */
function isResolverDecoratorHost(instance: unknown): boolean {
  const candidate = instance as {
    decorate?: unknown;
    setDecorator?: unknown;
    setOnRequestStartHook?: unknown;
  };
  return (
    typeof candidate?.decorate === "function" &&
    typeof candidate.setDecorator === "function" &&
    typeof candidate.setOnRequestStartHook === "function"
  );
}
