import { Inject, Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { DiscoveryService, MetadataScanner, ModuleRef } from "@nestjs/core";
import { AsyncLocalStorage } from "async_hooks";
import { ObserveAgentSharedBuffer } from "../agent/observe-agent.shared-buffer.js";
import { rawReceiverOf } from "../instrument/raw-receiver.js";
import {
  GraphQLResolveInfoLike,
  RequestSnapshot,
} from "../interfaces/index.js";
import { ObserveModuleOptionsWithDefaults } from "../interfaces/observe-options.interface.js";
import {
  CALLER_METADATA_KEY,
  OBSERVE_OPTIONS,
  TRACE_REGISTRY_KEY,
} from "../observe.constants.js";
import { OperationTraceRegistry } from "../services/operation-trace.registry.js";
import { TraceSamplerService } from "../services/trace-sampler.service.js";
import { KeyOf } from "../types/key-of.type.js";
import { setAgentHook } from "../utils/shared-hook-slot.util.js";
import {
  canLookUpPeers,
  describePeerLoadError,
  hasPassedPackages,
  loadOptionalPeer,
  passedPackage,
} from "../utils/optional-peer.util.js";
import {
  parseGraphQLOperation,
  toResolveInfoLike,
} from "./graphql-operation-parser.js";
import {
  deferTraceCompletion,
  generateTraceIdSafely,
  getUserIdSafely,
  setAttributesSafely,
  shouldIgnoreSafely,
} from "./deferred-trace-completion.js";
import {
  endOperation,
  OPERATION_STATE_KEY,
  OperationState as OperationLifetime,
  openOperation,
} from "../utils/operation-state.util.js";

/**
 * Protocol recorded for a GraphQL operation that arrived over something other
 * than an instrumented HTTP request. A query over HTTP keeps `http` as its
 * protocol, because that is what the request was; the GraphQL layer only
 * sharpens its operation id.
 */
const GRAPHQL_PROTOCOL = "graphql";

const RESOLVERS_EXPLORER_FILE =
  "@nestjs/graphql/dist/services/resolvers-explorer.service";

/**
 * `@nestjs/graphql`'s metadata keys, inlined as strings so the package stays an
 * optional peer. `@Query`/`@Mutation`/`@Subscription` stamp both onto the
 * resolver method: the root type it registers against, and the schema field
 * name when the decorator was given one (the method name serves otherwise).
 */
const RESOLVER_TYPE_METADATA = "graphql:resolver_type";
const RESOLVER_NAME_METADATA = "graphql:resolver_name";
const ROOT_TYPE_NAMES = new Set(["Query", "Mutation", "Subscription"]);

/** The class and method behind a root field, e.g. `OrdersResolver.orders`. */
interface ResolverHandler {
  className: string;
  methodKey: string;
}

/** The `ResolverDecoratorHost` surface this service uses, structurally typed. */
interface RequestHookHost {
  setOnRequestStartHook?: (hook: RequestStartHook) => void;
  getOnRequestStartHook?: () => RequestStartHook | undefined;
  setOnRequestEndHook?: (hook: RequestEndHook) => void;
  getOnRequestEndHook?: () => RequestEndHook | undefined;
}

type RequestStartHook = (ctx: GqlRequestStartContext) => unknown;
type RequestEndHook = (ctx: GqlRequestEndContext) => void;

/**
 * Where the start hook the host is given keeps both sides' state, on what it
 * returns: this service's, and whatever the application's own start hook
 * returned, each handed back to the end hook it belongs to.
 */
const SHARED_STATE = Symbol("nestjs.observe.graphqlRequestState");

interface SharedState {
  observe: OperationState | undefined;
  application: unknown;
}

interface GqlRequestStartContext {
  query?: string;
  operationName?: string;
  variables?: Record<string, unknown>;
  context?: Record<string, unknown>;
}

interface GqlRequestEndContext extends GqlRequestStartContext {
  /** `GraphQLError`s, structurally: the `graphql` package is an optional peer. */
  errors?: readonly GqlError[];
  state?: unknown;
}

/** A `GraphQLError`, as much of it as is read here. */
interface GqlError {
  message?: string;
  originalError?: unknown;
  /** Where in the response it belongs; absent before execution begins. */
  path?: unknown;
  extensions?: { code?: unknown };
}

/**
 * What the start hook hands the end hook. Everything needed to close the
 * operation travels in here rather than in a map keyed by trace id, because an
 * unmatched start must not leave anything behind - see the Mercurius note on
 * `onRequestEnd`.
 */
interface OperationState {
  traceId: string;
  spanId: string;
  className: string;
  methodKey: string;
  /**
   * The caller this operation displaced - for one of a batch, the caller the
   * first of them displaced - restored once the last one open has ended.
   */
  previousCallerId: string | undefined;
  store: Map<string, unknown> | undefined;
  /** Whether this service opened the trace, and therefore has to ship it. */
  ownsTrace: boolean;
  context: unknown;
  /**
   * Closed already: by the end hook, or refused by the application's start
   * hook. See `openOperationsByStore` too.
   */
  ended?: boolean;
}

/**
 * GraphQL operation instrumentation.
 *
 * Nest serves GraphQL as raw middleware mounted on a single path, so from
 * HTTP's point of view every operation a service handles is one `POST /graphql`
 * with no route handler behind it. That is a problem in both directions: the
 * trace has no spans, so `OperationTraceRegistry.endTrace` discards it as a
 * request that never reached a handler, and even if it survived, every query
 * and mutation in the schema would aggregate into a single row.
 *
 * `@nestjs/graphql` exposes `ResolverDecoratorHost`, whose request-lifecycle
 * hooks bracket a single operation: `setOnRequestStartHook` fires before the
 * document is processed, `setOnRequestEndHook` once it has been, right before
 * the response goes out. Whatever the start hook returns is handed back as
 * `state`, which is what lets one span be opened in the first and closed in the
 * second. This service uses both and gives each operation a span, beside any
 * hooks the application sets there - see `composeStartHook`.
 *
 * The span goes into the trace the HTTP agent already opened whenever there is
 * one, which keeps the shape a reader expects: one snapshot per HTTP request,
 * with `Query.orders` as the operation id and the operation - plus every
 * instrumented provider it reached - as the trace tree underneath. Only when no
 * such trace exists does this service open one of its own.
 *
 * Measuring the operation rather than each root field is the point of using
 * these hooks over the resolver decorator they replace. A span now covers
 * parsing, validation and execution together, which is the number a client
 * actually waited for; a document selecting several root fields is one span
 * instead of several competing to name the trace; and a resolver that calls
 * nothing instrumented still produces a trace rather than being discarded for
 * having recorded no spans.
 */
@Injectable()
export class GraphQLObserveAgentService<Store extends Record<string, unknown>>
  implements OnModuleInit
{
  private readonly logger = new Logger(GraphQLObserveAgentService.name);
  private isPatched = false;
  /**
   * `Query.orders` -> the resolver class and method that registered it. Built
   * lazily on the first operation, by which point every provider exists.
   * `undefined` until then; never rebuilt, because resolvers cannot be added
   * after the schema is built.
   */
  private resolverIndex: Map<string, ResolverHandler> | undefined;
  /**
   * The operations each async store has open, in the order they started.
   *
   * Usually one. A batched HTTP request (Apollo's `allowBatchedHttpRequests`)
   * is the exception: its operations run at once in the one store the
   * request has, so the caller a later one found there was the span of the
   * one before it - a sibling, not a caller - and they end in any order.
   * Nested that way, the trace was as deep as the client made the batch
   * long, and a failure behind the first operation was on no root span, so
   * the request was reported as a success.
   *
   * Beside the store rather than in it: a span's store is a copy of its
   * caller's, and an operation started inside the copy really is a callee.
   * Weakly keyed, so an unmatched start - see `onRequestEnd` - leaves
   * nothing behind once the request's store is gone.
   */
  private readonly openOperationsByStore = new WeakMap<
    object,
    OperationState[]
  >();

  constructor(
    private readonly asyncLocalStorage: AsyncLocalStorage<
      Map<KeyOf<Store>, any>
    >,
    @Inject(OBSERVE_OPTIONS)
    private readonly options: ObserveModuleOptionsWithDefaults,
    private readonly operationTraceRegistry: OperationTraceRegistry,
    private readonly observeAgentSharedBuffer: ObserveAgentSharedBuffer,
    private readonly traceSamplerService: TraceSamplerService,
    private readonly moduleRef: ModuleRef,
    private readonly discoveryService: DiscoveryService,
    private readonly metadataScanner: MetadataScanner,
  ) {
    this.patchResolversExplorer();
    // Attempted twice, and idempotent, because `GraphQLModule` may be
    // instantiated on either side of this service. Whichever module Nest
    // reaches first, one of the two attempts lands: if GraphQLModule came
    // first, the host already exists here in the constructor; if it comes
    // after, every provider is nonetheless constructed before any init hook
    // runs, so the `onModuleInit` attempt below finds it. The hooks themselves
    // are read lazily at request time, so registering late is safe either way.
    void this.registerRequestHooksIfPossible();
  }

  async onModuleInit(): Promise<void> {
    await this.registerRequestHooksIfPossible();
  }

  async registerRequestHooksIfPossible(): Promise<void> {
    if (this.isPatched) {
      return;
    }

    let ResolverDecoratorHost: unknown;
    try {
      ({ ResolverDecoratorHost } = (await import("@nestjs/graphql")) as {
        ResolverDecoratorHost?: unknown;
      });
    } catch {
      // The @nestjs/graphql package is an optional peer. A service that does not
      // speak GraphQL has nothing to patch, and that is not a misconfiguration.
      return;
    }
    if (!ResolverDecoratorHost) {
      // Installed, but too old to expose the host. Worth saying out loud: the
      // symptom otherwise is a GraphQL service that silently reports nothing.
      this.logger.warn(
        "The installed version of @nestjs/graphql does not expose 'ResolverDecoratorHost', so GraphQL operations cannot be instrumented. Upgrade @nestjs/graphql to collect per-operation traces.",
      );
      return;
    }

    let host: RequestHookHost | undefined;
    try {
      host = this.moduleRef.get(ResolverDecoratorHost as never, {
        strict: false,
      });
    } catch {
      // GraphQLModule is not registered in this application, or has not been
      // instantiated yet - the second attempt, from onModuleInit, decides.
      return;
    }
    if (!host) {
      return;
    }

    if (
      typeof host.setOnRequestStartHook !== "function" ||
      typeof host.setOnRequestEndHook !== "function"
    ) {
      // The host predates the request-lifecycle hooks. Deliberately not falling
      // back to `setDecorator`: two ways of measuring the same operation, only
      // one of which is exercised, is worse than one that says why it is off.
      this.logger.warn(
        "The installed version of @nestjs/graphql does not expose the GraphQL request lifecycle hooks ('setOnRequestStartHook' / 'setOnRequestEndHook'), so GraphQL operations cannot be instrumented. Upgrade @nestjs/graphql to collect per-operation traces.",
      );
      return;
    }

    if (this.isPatched) {
      // The other attempt landed while this one waited for the import.
      return;
    }
    // The host's hooks are public API, and the application's to set as well:
    // a check that refuses a document by throwing from the start hook, an
    // audit record written in the end hook. Shared, so neither replaces the
    // other, whichever is set first. The getters hand the application its own
    // hooks - Nest calls the hooks through `onRequestStart` and
    // `onRequestEnd`, never through them.
    setAgentHook<RequestStartHook>(
      host,
      "setOnRequestStartHook",
      (ctx) => this.onRequestStart(ctx),
      (application, agent) => this.composeStartHook(application, agent),
      { getter: "getOnRequestStartHook", repointGetter: true },
    );
    setAgentHook<RequestEndHook>(
      host,
      "setOnRequestEndHook",
      (ctx) => this.onRequestEnd(ctx),
      composeEndHook,
      { getter: "getOnRequestEndHook", repointGetter: true },
    );
    this.isPatched = true;
    this.warnWhenExplorerIsMissing();
  }

  /** Passing any package turns off the agent's general warning about bundles. */
  private warnWhenExplorerIsMissing(): void {
    if (
      hasPassedPackages() &&
      !canLookUpPeers() &&
      !passedPackage(RESOLVERS_EXPLORER_FILE)
    ) {
      this.logger.warn(
        `GraphQL resolvers that use private members (#field) will throw, because "${RESOLVERS_EXPLORER_FILE}" is not in the "packages" passed to ObserveModule.`,
      );
    }
  }

  /**
   * Has `@nestjs/graphql` apply a resolver's methods to the instance itself
   * where the instrumentation proxy cannot be their receiver.
   *
   * The explorer reads each `@Query`, `@Mutation`, `@Subscription` and
   * `@ResolveField` method off the class prototype and applies it to the
   * instance the container holds, which is the proxy. For a class with
   * private members (`this.#x`), whose methods only the instance itself can
   * run against, the first such read threw: the proxy only helps the methods
   * read through it. `createContextCallback` is where every one of them is
   * paired with its instance, the field resolvers' fast path included, so
   * that is where the instance behind the proxy is handed over instead -
   * what the explorer would have held without the agent. Only the receiver
   * changes: the method is still the class's own, so `getHandler()`, guards,
   * pipes and interceptors see what they saw before, and no span is added,
   * as none is for any other resolver. A request-scoped resolver reads its
   * method through the instance already, and is left alone.
   *
   * Patched on the prototype from the constructor, which Nest runs before any
   * `onModuleInit`, `GraphQLModule`'s included, where the explorer does its
   * work - synchronously, for the reason given on `loadOptionalPeer`. The
   * original is parked under a symbol, so a second agent replaces the wrapper
   * instead of wrapping it again.
   */
  private patchResolversExplorer(): void {
    const loaded = this.loadResolversExplorer();
    if (!loaded) {
      return;
    }
    const { explorer, loadError } = loaded;
    const prototype = explorer?.prototype;
    const originalCreate = (prototype?.[ORIGINAL_CREATE_CONTEXT_CALLBACK] ??
      prototype?.createContextCallback) as CreateContextCallback | undefined;
    if (!prototype || typeof originalCreate !== "function") {
      // Worth saying out loud: the symptom otherwise is a resolver that
      // fails on its own private members for no visible reason.
      const cause = loadError ? `: ${describePeerLoadError(loadError)}` : "";
      this.logger.warn(
        `The installed version of @nestjs/graphql does not expose 'ResolversExplorerService.createContextCallback', so resolvers that use private members (#field) will throw when instrumented${cause}. Skipping patching.`,
      );
      return;
    }
    prototype[ORIGINAL_CREATE_CONTEXT_CALLBACK] = originalCreate;

    prototype.createContextCallback = function (
      this: unknown,
      instance: object,
      resolverPrototype: unknown,
      wrapper: unknown,
      ...rest: unknown[]
    ) {
      // rest: [moduleRef, resolver, isRequestScoped, transform]
      const receiver =
        rest[2] === true ? instance : resolverReceiverOf(instance, wrapper);
      return originalCreate.call(
        this,
        receiver,
        resolverPrototype,
        wrapper,
        ...rest,
      );
    };
  }

  /** `undefined` without `@nestjs/graphql`, or when it cannot be loaded. */
  private loadResolversExplorer():
    | { explorer?: ResolversExplorerLike; loadError?: unknown }
    | undefined {
    type Explorer = { ResolversExplorerService?: ResolversExplorerLike };
    const passed = passedPackage(RESOLVERS_EXPLORER_FILE) as
      | Explorer
      | undefined;
    if (passed) {
      return { explorer: passed.ResolversExplorerService };
    }
    // The entry point first, although it does not export the explorer: the
    // explorer's file sits on an import cycle that only resolves when the
    // package is entered the way an application enters it. Loaded on its
    // own, it throws "Cannot access 'ResolversExplorerService' before
    // initialization".
    const entryPoint = loadOptionalPeer<Explorer>("@nestjs/graphql");
    if (!entryPoint.installed || !entryPoint.module) {
      // An optional peer; absent, or unable to load, it serves no resolvers.
      return undefined;
    }
    if (entryPoint.module.ResolversExplorerService) {
      return { explorer: entryPoint.module.ResolversExplorerService };
    }
    const deepPath = loadOptionalPeer<Explorer>(
      "@nestjs/graphql",
      `${RESOLVERS_EXPLORER_FILE}.js`,
    );
    return deepPath.installed
      ? {
          explorer: deepPath.module?.ResolversExplorerService,
          loadError: deepPath.error,
        }
      : {};
  }

  /**
   * The start hook the host is given: this service's part first, so the span
   * covers the application's hook, then the application's, whose result is
   * kept for its own end hook.
   *
   * An application's start hook that throws refuses the document: the driver
   * answers with the error and calls no end hook. The span is closed here
   * then, with the application's error, so the refusal is recorded as a
   * failed operation. A start hook that returns a promise gets one back, and
   * only then - a driver that awaits the hook awaits it, and one that does
   * not hands it to the end hook as the state, which is why the pair is also
   * kept on the promise itself. Its rejection closes the span the same way,
   * and travels on in the promise returned, to a driver that awaits it.
   */
  private composeStartHook(
    application: RequestStartHook | undefined,
    agent: RequestStartHook,
  ): RequestStartHook {
    const refuse = (state: OperationState | undefined, error: unknown) =>
      this.closeRefused(state, error);
    return function (this: unknown, ctx) {
      const observe = agent.call(this, ctx) as OperationState | undefined;
      let returned: unknown;
      try {
        returned = application?.call(this, ctx);
      } catch (error) {
        refuse(observe, error);
        throw error;
      }
      if (!isThenable(returned)) {
        return toSharedState({ observe, application: returned });
      }
      const settled = Promise.resolve(returned).then(
        (value) => toSharedState({ observe, application: value }),
        (error: unknown) => {
          refuse(observe, error);
          throw error;
        },
      );
      // Handled here, as a driver that does not await it never does: its
      // rejection would otherwise be one only the agent made, beside the
      // application's own promise, which the application may well handle.
      // A driver that awaits it still sees the rejection.
      settled.catch(() => undefined);
      return Object.defineProperty(settled, SHARED_STATE, {
        value: { observe, application: returned } satisfies SharedState,
      });
    };
  }

  private closeRefused(state: OperationState | undefined, error: unknown) {
    if (!state) {
      return;
    }
    this.endOperation(
      state,
      error ?? new Error("Refused by a GraphQL request start hook"),
    );
  }

  /**
   * Opens a span for the operation about to be processed.
   *
   * Returns the state the end hook needs, or `undefined` for an operation this
   * does not measure - one that was ignored, sampled out, or whose document
   * nothing could be learned from. `undefined` is the end hook's signal to do
   * nothing, so the two stay paired without a second flag.
   *
   * Hook exceptions are not swallowed by the driver, so nothing in here may
   * throw on a caller's behalf: a failure to label a trace must not turn into a
   * failed GraphQL request.
   */
  onRequestStart(ctx: GqlRequestStartContext): OperationState | undefined {
    const parsed = parseGraphQLOperation(ctx.query);
    if (!parsed) {
      return undefined;
    }
    const operationName = parsed.operationName ?? ctx.operationName;
    const info = toResolveInfoLike({
      ...parsed,
      operationName,
    });

    const store = this.asyncLocalStorage.getStore();
    // The registry key, where the transport in front gave the request one
    // of its own; the trace id otherwise, which is then the key as well.
    const traceId =
      store?.get(TRACE_REGISTRY_KEY as KeyOf<Store>) ??
      store?.get(this.options.traceIdKey);

    if (traceId) {
      // Ahead of `ignore`, as every other transport does: what a resolver
      // reads back with `TracerService.getAttribute` must not depend on
      // whether the operation is recorded. `ignore` is asked about the
      // document's first root field, which the client picks, and the
      // resolvers of the fields behind it run all the same. With no
      // transport in front there is no store yet; `startAsOperation` opens
      // one and sets them there.
      this.applyAttributes(info, ctx.context);
    }

    if (
      shouldIgnoreSafely(
        this.options.graphql?.ignore,
        [info],
        this.options.graphql,
        this.logger,
        "graphql",
      )
    ) {
      if (traceId && !this.operationTraceRegistry.hasOperationId(traceId)) {
        // Not opening the operation's span is not enough where a transport
        // in front opened a trace for the request, which it did before the
        // operation was known. Left open, it went on recording every
        // provider, guard and outbound call the operation made, failures
        // with their stacks and headers included, and shipped them as
        // `/graphql`. Dropped, the request goes on as one `http.ignore`
        // excluded: its store keeps the key, and nothing is registered
        // under it. Only while nothing has named the trace, though: a
        // route handler that runs the operation in-process, or a batch an
        // operation that is recorded leads, keeps its trace. The trace is
        // the request's, so a batch an ignored operation leads is not
        // recorded at all.
        this.operationTraceRegistry.abandonTrace(traceId);
      }
      return undefined;
    }

    const operationId = `${info.parentType.name}.${info.fieldName}`;

    // The document replaces the transport's originalUrl. Every operation over
    // HTTP shares one mount path, so `/graphql` says nothing; the document is
    // what tells two requests to the same root field apart, and it lands in
    // the field every reader - detail views, search, the trigram index -
    // already treats as "what was this request". The operation name is not
    // recorded separately: a document that has one carries it inline.
    const attributes: RequestSnapshot["attributes"] = {
      originalUrl: parsed.sanitizedDocument,
    };

    if (traceId) {
      return this.startWithinRequest(
        traceId,
        operationId,
        attributes,
        info,
        ctx,
      );
    }
    return this.startAsOperation(operationId, attributes, info, ctx);
  }

  /**
   * Closes the span, and - when this service opened the trace - ends and ships
   * it.
   *
   * Not guaranteed to run for every start. Mercurius resolves an operation
   * through `onResolution`, which never fires for a document that failed
   * parsing or validation, so a start hook there can go unmatched. Nothing is
   * leaked when it does: the state lives in the hook's return value rather than
   * in this service, and the registry ships a trace without the spans that
   * never closed. A malformed document on Mercurius is therefore reported with
   * its status code and no spans under it.
   */
  onRequestEnd(ctx: GqlRequestEndContext): void {
    const state = ctx.state as OperationState | undefined;
    if (!state) {
      return;
    }
    this.endOperation(state, this.toSpanError(ctx.errors));
  }

  /** Closes the operation's span once, and ships a trace this service opened. */
  private endOperation(
    state: OperationState,
    error: Error | string | object | undefined,
  ): void {
    if (state.ended) {
      return;
    }
    state.ended = true;

    if (state.store) {
      // Handing the request to an operation of its still open, or back to
      // whatever owned it before them. The store is shared by reference
      // across the request, so this is a real restore rather than a scoped
      // one.
      const callerId = this.closeOperation(state, state.store);
      if (callerId === undefined) {
        state.store.delete(CALLER_METADATA_KEY);
      } else {
        state.store.set(CALLER_METADATA_KEY, callerId);
      }
    }

    this.operationTraceRegistry.internalEndTraceStep(
      state.traceId,
      `${state.className}#${state.methodKey}`,
      state.className,
      state.methodKey,
      state.spanId,
      error,
    );

    if (state.ownsTrace) {
      endOperation(
        state.store?.get(OPERATION_STATE_KEY) as OperationLifetime | undefined,
      );
      this.endOperationTrace(state.traceId, state.context);
    }
  }

  /**
   * The common case: the operation arrived over an HTTP request the HTTP agent
   * already opened a trace for. The operation becomes a root span in that trace
   * and lends it its operation id; the HTTP response hook still owns ending and
   * shipping the snapshot.
   */
  private startWithinRequest(
    traceId: string,
    operationId: string,
    attributes: RequestSnapshot["attributes"],
    info: GraphQLResolveInfoLike,
    ctx: GqlRequestStartContext,
  ): OperationState | undefined {
    this.operationTraceRegistry.addGraphQLMetadataToTrace(traceId, {
      operationId,
      tags: this.options.graphql?.tags,
      attributes,
    });
    return this.openSpan(traceId, info, ctx, false);
  }

  /**
   * No enclosing trace - any transport with no agent of its own in front of it.
   * The operation is the whole trace here, so this opens it, samples it, and
   * ships the snapshot itself.
   *
   * The store is installed with `enterWith` rather than `run`, because a hook
   * that returns cannot wrap the work that follows it. That makes this a
   * best-effort path, and the way it can be wrong is worth naming: `enterWith`
   * binds the store to the driver's *current* execution context and everything
   * continuing from it, so where that context is shared between operations -
   * rather than created per request, as an HTTP transport does - one
   * operation's spans can be recorded against another's trace. In a service
   * handling several tenants' operations that is telemetry attributed to the
   * wrong one, not merely a trace with the wrong shape.
   *
   * There is no fix available at this layer, and pretending otherwise would be
   * worse than the risk: the caller has already established that no enclosing
   * trace exists, so there is nothing here to defend against, and the leak is
   * outward rather than inward. Closing it needs the GraphQL driver to offer a
   * hook that *wraps* execution - which `run` could then scope exactly - rather
   * than one that returns into it. Until then, a deployment that cares should
   * put a transport agent in front: the HTTP path never takes this branch.
   */
  private startAsOperation(
    operationId: string,
    attributes: RequestSnapshot["attributes"],
    info: GraphQLResolveInfoLike,
    ctx: GqlRequestStartContext,
  ): OperationState | undefined {
    const shouldCapture = this.traceSamplerService.shouldCapture("graphql", {
      operationId,
    });
    if (!shouldCapture) {
      return undefined;
    }

    const traceId = generateTraceIdSafely(
      this.options.traceIdGenerator,
      info,
      this.options,
      this.logger,
    );
    const store = new Map<KeyOf<Store>, any>();
    store.set(this.options.traceIdKey, traceId);
    // Ended with the operation's trace: see `liveTraceId`.
    openOperation(store);
    this.asyncLocalStorage.enterWith(store);

    this.applyAttributes(info, ctx.context);

    this.operationTraceRegistry.startTrace(traceId, {
      protocol: GRAPHQL_PROTOCOL,
      operationId,
      tags: this.options.graphql?.tags,
      attributes,
    });

    return this.openSpan(traceId, info, ctx, true);
  }

  /**
   * Opens the span and registers it as the caller in the async store, which is
   * what makes everything the operation reaches - instrumented providers,
   * manual spans, forwarded log lines - hang underneath this node rather than
   * beside it.
   */
  private openSpan(
    traceId: string,
    info: GraphQLResolveInfoLike,
    ctx: GqlRequestStartContext,
    ownsTrace: boolean,
  ): OperationState | undefined {
    // The resolver class that registered the field, so the span groups under
    // `OrdersResolver` rather than the schema's `Query`/`Mutation`. The schema
    // type remains the fallback for a field no decorated class claims - a
    // schema-first resolver map, or a field served by a plugin.
    const handler = this.lookupResolverHandler(
      info.parentType.name,
      info.fieldName,
    );
    const className = handler?.className ?? info.parentType.name;
    const methodKey = handler?.methodKey ?? info.fieldName;

    const store = this.asyncLocalStorage.getStore();
    // With another operation open in this store, the caller the store names
    // is that operation: the one before this in a batch. This one takes the
    // caller that one took instead, which makes the operations of a batch
    // siblings - each a root span of the request, reporting its own failure.
    const openOperations = store && this.openOperationsByStore.get(store);
    const sibling = openOperations?.at(-1);
    const previousCallerId = sibling
      ? sibling.previousCallerId
      : (store?.get(CALLER_METADATA_KEY) as string | undefined);

    const spanId = this.operationTraceRegistry.internalStartTraceStep(
      traceId,
      className,
      methodKey,
      previousCallerId,
    );
    if (!spanId) {
      // The trace was sampled out, or never started - an HTTP request that
      // `http.ignore` dropped still carries a trace id in its store. Nothing to
      // close, so the end hook is told to stand down.
      return undefined;
    }

    store?.set(CALLER_METADATA_KEY, spanId);

    const state: OperationState = {
      traceId,
      spanId,
      className,
      methodKey,
      previousCallerId,
      store: store as Map<string, unknown> | undefined,
      ownsTrace,
      context: ctx.context,
    };
    if (openOperations) {
      openOperations.push(state);
    } else if (store) {
      this.openOperationsByStore.set(store, [state]);
    }
    return state;
  }

  /**
   * Takes the operations that have ended off the ones a store has open, and
   * returns the caller the store names from here on.
   *
   * While another operation is open there, that is the one of them that
   * started last, whichever just ended: the work still running in the store
   * belongs to an open operation, and a slot emptied or left naming an ended
   * span put it at the root of the trace, beside the operation, and had
   * `activeSpan()` find nothing. Once the last has ended, it is the caller
   * they displaced.
   */
  private closeOperation(
    state: OperationState,
    store: Map<string, unknown>,
  ): string | undefined {
    const openOperations = this.openOperationsByStore.get(store);
    // Ended ones are dropped once nothing open is left above them, so a batch
    // that ends in the order it started does not search the list every time.
    while (openOperations?.at(-1)?.ended) {
      openOperations.pop();
    }
    const current = openOperations?.at(-1);
    if (current) {
      return current.spanId;
    }
    this.openOperationsByStore.delete(store);
    // The same for every operation of a batch: each later one took it from
    // the one before.
    return state.previousCallerId;
  }

  /**
   * Ends and ships a trace this service opened itself.
   *
   * No status code is passed: GraphQL has none. An operation that errored is
   * classified from its root span instead, which is what keeps a failing
   * operation out of the success bucket.
   */
  private endOperationTrace(traceId: string, context: unknown): void {
    deferTraceCompletion(
      async () => {
        const userId = getUserIdSafely(
          this.options.graphql?.getUserId,
          [context],
          this.options.graphql,
          this.logger,
          "graphql",
        );
        this.operationTraceRegistry.endTrace(traceId, { userId });

        const snapshot =
          await this.operationTraceRegistry.pluckSnapshot(traceId);
        if (!snapshot) {
          return;
        }
        this.observeAgentSharedBuffer.insertRequestSnapshot(
          snapshot as RequestSnapshot,
        );
      },
      this.logger,
      "graphql",
      () => this.operationTraceRegistry.hasOpenSpans(traceId),
    );
  }

  /**
   * Picks the error a failed operation is recorded with.
   *
   * The first one wins - a span carries one error, and a document with several
   * failing fields has to pick. `originalError` is preferred over the
   * `GraphQLError` wrapping it, because that is the error the registry
   * classifies: an `IntrinsicException` a handler raised on purpose reads as
   * handled, and it stops being recognisable once GraphQL has wrapped it.
   *
   * An error graphql refused the request with is recorded by its class and
   * code alone - see `toRefusal`.
   */
  private toSpanError(
    errors: GqlRequestEndContext["errors"],
  ): Error | string | object | undefined {
    const [first] = errors ?? [];
    if (!first) {
      return undefined;
    }
    const original = first.originalError as
      | (Error & { nodes?: unknown })
      | undefined;
    const error = original ?? first;
    // No path: raised by parsing, validation or the coercion of variables,
    // before any resolver ran. A path, and an original error pointing at
    // syntax of its own: an argument refused as its field was executed. A
    // resolver's own error points at none.
    return first.path == null || original?.nodes != null
      ? toRefusal(first, error)
      : error;
  }

  private lookupResolverHandler(
    rootTypeName: string,
    fieldName: string,
  ): ResolverHandler | undefined {
    this.resolverIndex ??= this.buildResolverIndex();
    return this.resolverIndex.get(`${rootTypeName}.${fieldName}`);
  }

  /**
   * Walks every provider for methods `@Query`/`@Mutation`/`@Subscription`
   * decorated, and records which class hosts each root field. Read from the
   * prototypes' decorator metadata rather than the schema, because the schema
   * only knows the field - the class that registered it is exactly what it
   * erases, and what the services page wants back.
   */
  private buildResolverIndex(): Map<string, ResolverHandler> {
    const index = new Map<string, ResolverHandler>();

    for (const wrapper of this.discoveryService.getProviders()) {
      const metatype = wrapper.metatype as
        | (new (...args: never[]) => unknown)
        | undefined;
      const prototype: Record<string, unknown> | undefined = wrapper.instance
        ? Object.getPrototypeOf(wrapper.instance)
        : typeof metatype === "function"
          ? metatype.prototype
          : undefined;
      if (!prototype) {
        continue;
      }

      const className = wrapper.instance?.constructor?.name ?? metatype?.name;
      if (!className) {
        continue;
      }

      for (const methodKey of this.metadataScanner.getAllMethodNames(
        prototype,
      )) {
        const method = prototype[methodKey];
        if (typeof method !== "function") {
          continue;
        }
        const rootTypeName = Reflect.getMetadata(
          RESOLVER_TYPE_METADATA,
          method,
        ) as string | undefined;
        if (!rootTypeName || !ROOT_TYPE_NAMES.has(rootTypeName)) {
          // Not a root-field method. `@ResolveField` methods land here too:
          // they carry a name but no root type, and the operation span never
          // needs them.
          continue;
        }
        const fieldName =
          (Reflect.getMetadata(RESOLVER_NAME_METADATA, method) as
            | string
            | undefined) ?? methodKey;
        index.set(`${rootTypeName}.${fieldName}`, { className, methodKey });
      }
    }

    return index;
  }

  private applyAttributes(
    info: GraphQLResolveInfoLike,
    context: unknown,
  ): void {
    if (!this.options.graphql?.setAttributes) {
      return;
    }
    const store = this.asyncLocalStorage.getStore();
    if (!store) {
      return;
    }
    setAttributesSafely(
      this.options.graphql.setAttributes,
      [info, context],
      this.options.graphql,
      store,
      this.logger,
      "graphql",
      this.options.traceIdKey,
    );
  }
}

/**
 * The end hook the host is given: the application's first, with what its own
 * start hook returned, then this service's, whatever the application's did,
 * so the span covers both and is closed either way.
 */
function composeEndHook(
  application: RequestEndHook | undefined,
  agent: RequestEndHook,
): RequestEndHook {
  return function (this: unknown, ctx) {
    const shared = readSharedState(ctx.state);
    try {
      application?.call(
        this,
        shared ? { ...ctx, state: shared.application } : ctx,
      );
    } finally {
      agent.call(this, { ...ctx, state: shared?.observe });
    }
  };
}

function toSharedState(shared: SharedState): object {
  return { [SHARED_STATE]: shared };
}

/**
 * The pair the start hook kept, from its result as the driver hands it on:
 * the object it returned, the promise it returned to a driver that does not
 * await it, or what that promise resolved to for one that does. Nothing for
 * a state no start hook of ours produced.
 */
function readSharedState(state: unknown): SharedState | undefined {
  return typeof state === "object" && state !== null
    ? (state as { [SHARED_STATE]?: SharedState })[SHARED_STATE]
    : undefined;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * What a request graphql refused is recorded with: the error's class and its
 * code, `GRAPHQL_VALIDATION_FAILED` or `BAD_USER_INPUT`, and nothing graphql
 * worded. graphql words these errors around the value it refused - `String
 * cannot represent a non string value: 489213`, `found String "..."` - which
 * the recorded document shows blanked, and which no rule can blank in prose:
 * a string is printed there unescaped. The stack is the message again, then
 * frames of graphql and the server, not of the application.
 */
function toRefusal(first: GqlError, error: object): Error {
  const code =
    first.extensions?.code ??
    (error as { extensions?: { code?: unknown } }).extensions?.code;
  const message =
    typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)
      ? code
      : "GraphQL request error";
  const refusal: Error =
    error instanceof Error
      ? (Object.create(Object.getPrototypeOf(error) as object) as Error)
      : new Error();
  const name = (error as { constructor?: { name?: unknown } }).constructor
    ?.name;
  // What the registry classifies a failure by: its class, kept above, and
  // the status an `HttpException` thrown by a custom scalar answers with.
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") {
    Object.defineProperty(refusal, "status", { value: status });
  }
  Object.defineProperties(refusal, {
    message: { value: message, configurable: true, writable: true },
    stack: {
      value: `${typeof name === "string" && name ? name : "Error"}: ${message}`,
      configurable: true,
      writable: true,
    },
  });
  return refusal;
}

type CreateContextCallback = (
  instance: object,
  prototype: unknown,
  wrapper: unknown,
  ...rest: unknown[]
) => unknown;

/** The `ResolversExplorerService` surface patched here, structurally typed. */
interface ResolversExplorerLike {
  prototype?: {
    createContextCallback?: CreateContextCallback;
    [key: symbol]: unknown;
  };
}

const ORIGINAL_CREATE_CONTEXT_CALLBACK = Symbol.for(
  "nestjs.observe.graphql.createContextCallback",
);

/**
 * The instance `@nestjs/graphql` applies a resolver's methods to: the one
 * behind the instrumentation proxy for a class whose methods cannot run
 * against the proxy, the container's own for every other.
 *
 * Only for a resolver registered under its own class. Nest finds the module
 * of one registered under another token
 * (`{ provide: "TOKEN", useClass: Resolver }`) by looking for the instance
 * the container holds, and with any other it finds none: the resolver would
 * run with the guards, pipes and interceptors that module provides silently
 * left out. Such a resolver keeps the proxy, and still fails on its private
 * members.
 */
function resolverReceiverOf(instance: object, wrapper: unknown): object {
  const receiver = rawReceiverOf(instance);
  if (receiver === undefined) {
    return instance;
  }
  const token = (wrapper as { token?: unknown } | null | undefined)?.token;
  return typeof token === "function" &&
    token.prototype === Object.getPrototypeOf(receiver)
    ? receiver
    : instance;
}
