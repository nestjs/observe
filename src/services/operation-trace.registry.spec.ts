import {
  BadRequestException,
  InternalServerErrorException,
  IntrinsicException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { AsyncLocalStorage } from "async_hooks";
import { fileURLToPath } from "url";
import { RequestSnapshot } from "../interfaces/request-snapshot.interface.js";
import { CALLER_METADATA_KEY } from "../observe.constants.js";
import { LogRedactor } from "../utils/log-redactor.js";
import {
  setActiveSliceRecorder,
  SpanSliceRecorder,
} from "../profiling/span-slice-recorder.js";
import { SPAN_COLLAPSED_TAG } from "./collapse-repeated-spans.util.js";
import {
  OperationTraceRegistry,
  UNFINISHED_SPANS_TAG,
  UNRECORDED_SPANS_TAG,
} from "./operation-trace.registry.js";
import { resolveSkipSpans } from "./skip-spans.util.js";

/**
 * The registry holds one in-flight snapshot per trace and assembles the span
 * tree underneath it. Two properties matter most and neither is visible from a
 * type: a span's id doubles as the caller id it is registered under (which is
 * what lets a log line resolve back to the span it was written inside), and a
 * shipped snapshot only ever holds spans that have closed - a span still open
 * a second after its operation ended is left out rather than shipped open.
 */
describe("OperationTraceRegistry", () => {
  let als: AsyncLocalStorage<Map<string, unknown>>;
  let registry: OperationTraceRegistry;

  beforeEach(() => {
    als = new AsyncLocalStorage();
    // Source context reads files off disk to build code frames; off here so the
    // tests describe the registry rather than the filesystem.
    registry = new OperationTraceRegistry(als as never, false);
  });

  const startRequest = (traceId: string, reportedTraceId?: string) =>
    registry.startTrace(
      traceId,
      {
        operationId: "GET /orders",
        protocol: "http",
        attributes: { method: "GET", originalUrl: "/orders" },
        tags: {},
      },
      reportedTraceId,
    );

  describe("abandoning a trace", () => {
    it("frees an abandoned trace entirely - spans and snapshot both", async () => {
      startRequest("t-abort");
      const spanId = registry.internalStartTraceStep(
        "t-abort",
        "Svc",
        "handle",
        undefined,
      );

      registry.abandonTrace("t-abort");

      // Both maps must be cleared: the snapshot is what pluck reads, and the
      // span map is where an aborted request's tree would otherwise keep
      // accumulating references for the life of the process.
      expect(registry.getActiveSpan("t-abort", spanId)).toBeUndefined();
      await expect(registry.pluckSnapshot("t-abort")).resolves.toBeUndefined();
    });

    it("is a no-op for a trace that was never started", () => {
      expect(() => registry.abandonTrace("never-started")).not.toThrow();
    });
  });

  describe("trace lifecycle", () => {
    it("returns nothing for a trace that was never started", async () => {
      await expect(
        registry.pluckSnapshot("no-such-trace"),
      ).resolves.toBeUndefined();
    });

    it("tells whether a span of the trace is still open", () => {
      expect(registry.hasOpenSpans("t-open")).toBe(false);

      startRequest("t-open");
      const spanId = registry.internalStartTraceStep(
        "t-open",
        "Svc",
        "handle",
        undefined,
      );
      expect(registry.hasOpenSpans("t-open")).toBe(true);

      registry.internalEndTraceStep("t-open", spanId, "Svc", "handle", spanId);
      expect(registry.hasOpenSpans("t-open")).toBe(false);
    });

    it("plucks a completed snapshot exactly once", async () => {
      startRequest("t1");
      const spanId = registry.internalStartTraceStep(
        "t1",
        "Svc",
        "handle",
        undefined,
      );
      registry.internalEndTraceStep("t1", spanId, "Svc", "handle", spanId);
      registry.endTrace("t1");

      const snapshot = await registry.pluckSnapshot("t1");
      expect(snapshot).toBeDefined();

      // Plucking removes it: a snapshot shipped twice is a duplicate row.
      await expect(registry.pluckSnapshot("t1")).resolves.toBeUndefined();
    });

    it("discards a trace that recorded no spans", async () => {
      startRequest("t2");
      registry.endTrace("t2");

      // No spans, and the instance decorator never ran: nothing was
      // instrumented, so there is nothing worth shipping.
      await expect(registry.pluckSnapshot("t2")).resolves.toBeUndefined();
    });

    describe("a routed operation that recorded no spans", () => {
      const missingInstrument = /"instrument" option/;

      it("reports the missing instrument while the decorator never ran", async () => {
        const error = vi
          .spyOn((registry as unknown as { logger: Logger }).logger, "error")
          .mockImplementation(() => undefined);

        startRequest("t2n");
        registry.endTrace("t2n", { statusCode: 200 });

        expect(error).toHaveBeenCalledTimes(1);
        expect(String(error.mock.calls[0][0])).toMatch(missingInstrument);
        await expect(registry.pluckSnapshot("t2n")).resolves.toBeUndefined();
      });

      it("keeps it as a failed request, unreported, once the decorator ran", async () => {
        // A durable request-scoped provider whose constructor throws a 404:
        // Nest fails the request while it resolves the handler's instance,
        // before any guard or handler could record a span.
        const error = vi
          .spyOn((registry as unknown as { logger: Logger }).logger, "error")
          .mockImplementation(() => undefined);
        registry.markInstrumented();

        startRequest("t2i");
        registry.endTrace("t2i", { statusCode: 404 });

        expect(error).not.toHaveBeenCalled();
        const snapshot = (await registry.pluckSnapshot(
          "t2i",
        )) as RequestSnapshot;
        expect(snapshot).toMatchObject({
          operationId: "GET /orders",
          traces: [],
          attributes: { statusCode: 404 },
        });
        expect(snapshot).not.toHaveProperty("keptWithoutSpans");
      });

      it("drops a successful one, unreported, once the decorator ran", async () => {
        // A handler `skipInstrumentation` left alone: nothing failed, and
        // there is nothing to show.
        const error = vi
          .spyOn((registry as unknown as { logger: Logger }).logger, "error")
          .mockImplementation(() => undefined);
        registry.markInstrumented();

        startRequest("t2s");
        registry.endTrace("t2s", { statusCode: 200 });

        expect(error).not.toHaveBeenCalled();
        await expect(registry.pluckSnapshot("t2s")).resolves.toBeUndefined();
      });

      it("drops it, unreported, on a transport with no status code", async () => {
        // A gateway event or a message pattern: kept, it would ship looking
        // successful.
        const error = vi
          .spyOn((registry as unknown as { logger: Logger }).logger, "error")
          .mockImplementation(() => undefined);
        registry.markInstrumented();

        startRequest("t2w");
        registry.endTrace("t2w");

        expect(error).not.toHaveBeenCalled();
        await expect(registry.pluckSnapshot("t2w")).resolves.toBeUndefined();
        expect(registry.hasTrace("t2w")).toBe(false);
      });
    });

    it("holds nothing of a span-less trace it discards, whatever its logger records", async () => {
      // A logger taken from the container is wrapped like any provider, and
      // it writes the missing-instrumentation line inside the request's async
      // store - so writing it opens spans in the very trace being dropped.
      const opened: Array<string | undefined> = [];
      const error = vi
        .spyOn((registry as unknown as { logger: Logger }).logger, "error")
        .mockImplementation(() => {
          const spanId = registry.internalStartTraceStep(
            "t2a",
            "AppLogger",
            "error",
            undefined,
          );
          opened.push(spanId);
          registry.internalEndTraceStep(
            "t2a",
            spanId,
            "AppLogger",
            "error",
            spanId,
          );
        });

      startRequest("t2a");
      registry.endTrace("t2a", { statusCode: 400 });

      expect(error).toHaveBeenCalledTimes(1);
      expect(opened).toEqual([undefined]);
      expect(
        (registry as unknown as { callerIdsByTraceId: Map<string, unknown> })
          .callerIdsByTraceId.size,
      ).toBe(0);
      await expect(registry.pluckSnapshot("t2a")).resolves.toBeUndefined();
    });

    it("completes a trace whose user id cannot be made a string, without one", async () => {
      startRequest("t2u");
      const spanId = registry.internalStartTraceStep(
        "t2u",
        "Svc",
        "handle",
        undefined,
      );
      registry.internalEndTraceStep("t2u", spanId, "Svc", "handle", spanId);
      // Thrown here, between ending the trace and plucking it, this left the
      // trace registered for the life of the process.
      const userId = JSON.parse('{"toString": 1}') as string;

      expect(() =>
        registry.endTrace("t2u", { statusCode: 200, userId }),
      ).not.toThrow();
      const snapshot = (await registry.pluckSnapshot("t2u")) as RequestSnapshot;
      expect(snapshot).toBeDefined();
      expect(snapshot).not.toHaveProperty("userId");
      expect(registry.hasTrace("t2u")).toBe(false);
    });

    /** A CORS preflight as the HTTP agent starts it: no route matched it. */
    const startPreflight = (traceId: string) =>
      registry.startTrace(traceId, {
        protocol: "http",
        attributes: { method: "OPTIONS", originalUrl: "/orders/7" },
        tags: {},
      });

    it("keeps a trace marked as complete without spans, and ships it unmarked", async () => {
      // A traced CORS preflight: the CORS layer answered it before any
      // handler, or any middleware, could record a span.
      startPreflight("t2b");
      registry.keepWithoutSpans("t2b");
      registry.endTrace("t2b", { statusCode: 204 });

      const snapshot = await registry.pluckSnapshot("t2b");
      expect(snapshot).toBeDefined();
      expect(snapshot?.traces).toEqual([]);
      expect(snapshot).not.toHaveProperty("keptWithoutSpans");
    });

    it("still discards an unmarked trace beside a marked one", async () => {
      startPreflight("t2c");
      startPreflight("t2d");
      registry.keepWithoutSpans("t2c");
      registry.endTrace("t2c", { statusCode: 204 });
      registry.endTrace("t2d", { statusCode: 204 });

      await expect(registry.pluckSnapshot("t2c")).resolves.toBeDefined();
      await expect(registry.pluckSnapshot("t2d")).resolves.toBeUndefined();
    });

    it("replaces a trace started twice under the same id", async () => {
      startRequest("t3");
      const first = registry.internalStartTraceStep(
        "t3",
        "Svc",
        "first",
        undefined,
      );
      registry.internalEndTraceStep("t3", first, "Svc", "first", first);

      startRequest("t3");
      const second = registry.internalStartTraceStep(
        "t3",
        "Svc",
        "second",
        undefined,
      );
      registry.internalEndTraceStep("t3", second, "Svc", "second", second);
      registry.endTrace("t3");

      const snapshot = await registry.pluckSnapshot("t3");
      expect(JSON.stringify(snapshot)).toContain("second");
      expect(JSON.stringify(snapshot)).not.toContain("first");
    });

    it("ignores an end for a trace that does not exist", () => {
      expect(() => registry.endTrace("never-started")).not.toThrow();
    });

    it("records the duration on the snapshot", async () => {
      startRequest("t4");
      const spanId = registry.internalStartTraceStep(
        "t4",
        "Svc",
        "handle",
        undefined,
      );
      registry.internalEndTraceStep("t4", spanId, "Svc", "handle", spanId);
      registry.endTrace("t4");

      const snapshot = await registry.pluckSnapshot("t4");
      expect(snapshot!.duration).toEqual(expect.any(Number));
      // `startTimestamp` is scratch state and must not travel on the wire.
      expect(snapshot).not.toHaveProperty("startTimestamp");
      expect(snapshot).not.toHaveProperty("refsCounter");
      expect(snapshot).not.toHaveProperty("refsMarkedAsComplete");
    });
  });

  describe("span tree", () => {
    /** Levels from the root to the deepest leaf, walked without recursion. */
    const depthOf = (nodes: Array<{ children?: unknown[] }>): number => {
      let deepest = 0;
      const stack = nodes.map((node) => ({ node, depth: 1 }));
      while (stack.length > 0) {
        const { node, depth } = stack.pop()!;
        deepest = Math.max(deepest, depth);
        for (const child of (node.children ?? []) as typeof nodes) {
          stack.push({ node: child, depth: depth + 1 });
        }
      }
      return deepest;
    };

    /**
     * A method that awaits and then calls itself once per level of what it
     * was given - a tree import over a client's JSON body - `levels` deep.
     */
    const recurse = (traceId: string, levels: number) => {
      const opened: string[] = [];
      for (let level = 0; level < levels; level++) {
        opened.push(
          registry.internalStartTraceStep(
            traceId,
            "CategoriesService",
            "importTree",
            opened.at(-1),
          )!,
        );
      }
      return opened;
    };

    it("ships a chain of spans nested no deeper than the limit, whatever the recursion", async () => {
      startRequest("t-deep");
      const opened = recurse("t-deep", 10_000);
      for (const spanId of opened.toReversed()) {
        registry.internalEndTraceStep(
          "t-deep",
          spanId,
          "CategoriesService",
          "importTree",
          spanId,
        );
      }
      expect(registry.hasOpenSpans("t-deep")).toBe(false);
      registry.endTrace("t-deep", { statusCode: 201 });

      // What the flush does to the whole batch: a tree a few thousand levels
      // deep overflowed the stack here, and took every other operation of the
      // flush window down with it.
      const snapshot = await registry.pluckSnapshot("t-deep");
      expect(() => JSON.stringify(snapshot)).not.toThrow();
      expect(depthOf(snapshot!.traces)).toBe(256);
      // The registry's own bookkeeping, not part of what is shipped.
      expect(snapshot!.traces[0]).not.toHaveProperty("depth");
    });

    it("keeps a chain exactly as deep as the limit whole", async () => {
      startRequest("t-at-limit");
      const opened = recurse("t-at-limit", 256);
      for (const spanId of opened.toReversed()) {
        registry.internalEndTraceStep(
          "t-at-limit",
          spanId,
          "CategoriesService",
          "importTree",
          spanId,
        );
      }
      registry.endTrace("t-at-limit");

      const snapshot = await registry.pluckSnapshot("t-at-limit");
      expect(depthOf(snapshot!.traces)).toBe(256);
    });

    it("does not take an error past the limit for the operation's own", async () => {
      startRequest("t-deep-error");
      const opened = recurse("t-deep-error", 300);
      const [deepest, ...callers] = opened.toReversed();
      // Caught by its caller: the operation itself did not fail.
      registry.internalEndTraceStep(
        "t-deep-error",
        deepest,
        "CategoriesService",
        "importTree",
        deepest,
        new Error("duplicate category"),
      );
      for (const spanId of callers) {
        registry.internalEndTraceStep(
          "t-deep-error",
          spanId,
          "CategoriesService",
          "importTree",
          spanId,
        );
      }
      registry.endTrace("t-deep-error", { statusCode: 201 });

      const snapshot = (await registry.pluckSnapshot(
        "t-deep-error",
      )) as RequestSnapshot;
      expect(snapshot.error).toBeUndefined();
      expect(snapshot.attributes?.statusCode).toBe(201);
    });

    it("puts a span with no caller at the root", async () => {
      startRequest("t5");
      const spanId = registry.internalStartTraceStep(
        "t5",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep("t5", spanId, "Svc", "root", spanId);
      registry.endTrace("t5");

      const snapshot = await registry.pluckSnapshot("t5");
      expect(snapshot!.traces).toHaveLength(1);
      expect(snapshot!.traces[0]).toMatchObject({ methodKey: "root" });
    });

    it("nests a span under its caller", async () => {
      startRequest("t6");
      const parent = registry.internalStartTraceStep(
        "t6",
        "Svc",
        "parent",
        undefined,
      );
      const child = registry.internalStartTraceStep(
        "t6",
        "Repo",
        "child",
        parent,
      );
      registry.internalEndTraceStep("t6", child, "Repo", "child", child);
      registry.internalEndTraceStep("t6", parent, "Svc", "parent", parent);
      registry.endTrace("t6");

      const snapshot = await registry.pluckSnapshot("t6");
      const root = snapshot!.traces[0] as {
        children?: Array<{ methodKey: string }>;
      };
      expect(root.children?.map((node) => node.methodKey)).toEqual(["child"]);
    });

    it("puts a span whose caller already completed at the root instead of throwing", async () => {
      startRequest("t6b");
      const caller = registry.internalStartTraceStep(
        "t6b",
        "Interceptor",
        "intercept",
        undefined,
      );
      // An interceptor's `intercept()` returns its Observable synchronously, so
      // its span closes - and, having no children yet, loses its `children`
      // array - before the handler that Nest bound to its async context runs.
      registry.internalEndTraceStep(
        "t6b",
        caller,
        "Interceptor",
        "intercept",
        caller,
      );

      let late: string | undefined;
      expect(() => {
        late = registry.internalStartTraceStep("t6b", "Ctrl", "handle", caller);
      }).not.toThrow();
      registry.internalEndTraceStep("t6b", late, "Ctrl", "handle", late);
      registry.endTrace("t6b");

      const snapshot = await registry.pluckSnapshot("t6b");
      expect(snapshot!.traces.map((node) => node.methodKey)).toEqual([
        "intercept",
        "handle",
      ]);
    });

    it("puts a manual span whose caller already completed at the root instead of throwing", async () => {
      startRequest("t6c");
      const caller = registry.internalStartTraceStep(
        "t6c",
        "Interceptor",
        "intercept",
        undefined,
      );
      // Same shape as the auto-span case above, reached through the public
      // TracerService API instead: the manual span opens under a caller whose
      // `children` array is already gone.
      registry.internalEndTraceStep(
        "t6c",
        caller,
        "Interceptor",
        "intercept",
        caller,
      );

      await expect(
        registry.createManualSpan("t6c", caller, "manual-step", () => "ok"),
      ).resolves.toBe("ok");
      registry.endTrace("t6c");

      const snapshot = await registry.pluckSnapshot("t6c");
      expect(
        snapshot!.traces.map((node) =>
          "name" in node ? node.name : node.methodKey,
        ),
      ).toEqual(["intercept", "manual-step"]);
    });

    it("uses the span id as the caller id it registers under", async () => {
      startRequest("t7");
      const spanId = registry.internalStartTraceStep(
        "t7",
        "Svc",
        "root",
        undefined,
      );

      // This identity is what lets a forwarded log line name its span: the
      // forwarder reads the caller id out of the async store and expects it to
      // be the span id.
      expect(registry.getActiveSpan("t7", spanId)?.spanId).toBe(spanId);
    });

    it("strips scratch fields from a completed span", async () => {
      startRequest("t8");
      const spanId = registry.internalStartTraceStep(
        "t8",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep("t8", spanId, "Svc", "root", spanId);
      registry.endTrace("t8");

      const snapshot = await registry.pluckSnapshot("t8");
      const root = snapshot!.traces[0] as unknown as Record<string, unknown>;

      expect(root).not.toHaveProperty("type");
      expect(root).not.toHaveProperty("startTime");
      // A parent back-reference would make the tree cyclic and unserialisable.
      expect(root).not.toHaveProperty("parent");
      expect(root.duration).toEqual(expect.any(Number));
    });

    it("ships nested spans with only the fields the encoder reads", async () => {
      startRequest("t8n");
      const rootId = registry.internalStartTraceStep(
        "t8n",
        "Svc",
        "root",
        undefined,
      );
      const leafId = registry.internalStartTraceStep(
        "t8n",
        "Repo",
        "find",
        rootId,
      );
      registry.internalEndTraceStep("t8n", leafId, "Repo", "find", leafId);
      registry.internalEndTraceStep("t8n", rootId, "Svc", "root", rootId);
      registry.endTrace("t8n");

      const snapshot = await registry.pluckSnapshot("t8n");
      const root = snapshot!.traces[0];
      const leaf = root.children[0];

      expect(new Set(Object.keys(root))).toEqual(
        new Set([
          "origin",
          "className",
          "methodKey",
          "startOffset",
          "children",
          "spanId",
          "duration",
        ]),
      );
      // An empty `children` or `tags` is left out rather than shipped empty.
      expect(new Set(Object.keys(leaf))).toEqual(
        new Set([
          "origin",
          "className",
          "methodKey",
          "startOffset",
          "spanId",
          "duration",
        ]),
      );
    });

    it("records how far into the trace each span started", async () => {
      startRequest("t9");
      const spanId = registry.internalStartTraceStep(
        "t9",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep("t9", spanId, "Svc", "root", spanId);
      registry.endTrace("t9");

      const snapshot = await registry.pluckSnapshot("t9");
      const root = snapshot!.traces[0] as { startOffset?: number };

      // Captured when the span opens, because `startTimestamp` is gone once the
      // trace ends.
      expect(root.startOffset).toEqual(expect.any(Number));
      expect(root.startOffset).toBeGreaterThanOrEqual(0);
    });

    it("ignores a span started against an unknown trace", () => {
      expect(
        registry.internalStartTraceStep("unknown", "Svc", "m", undefined),
      ).toBeUndefined();
    });

    it("ignores an end for a span that was never opened", () => {
      startRequest("t10");
      registry.internalStartTraceStep("t10", "Svc", "root", undefined);

      // Happens when an async call is not awaited and the outer span closes
      // first; it must warn rather than throw.
      expect(() =>
        registry.internalEndTraceStep("t10", "ghost", "Svc", "ghost", "ghost"),
      ).not.toThrow();
    });
  });

  describe("errors", () => {
    /** A root span per call, as calls made outside a live caller are. */
    const failRootSpan = (traceId: string, error: Error | string) => {
      const spanId = registry.internalStartTraceStep(
        traceId,
        "PriceService",
        "find",
        undefined,
      );
      registry.internalEndTraceStep(
        traceId,
        spanId,
        "PriceService",
        "find",
        spanId,
        error,
      );
    };

    it("attaches an error payload to the root span", async () => {
      startRequest("e1");
      const spanId = registry.internalStartTraceStep(
        "e1",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep(
        "e1",
        spanId,
        "Svc",
        "root",
        spanId,
        new Error("boom"),
      );
      registry.endTrace("e1");

      const snapshot = await registry.pluckSnapshot("e1");
      const root = snapshot!.traces[0] as {
        error?: { message: string; cls?: string };
      };

      expect(root.error).toMatchObject({ message: "boom", cls: "Error" });
    });

    it("redacts secrets out of the message and stack by default", async () => {
      startRequest("e-redact");
      const spanId = registry.internalStartTraceStep(
        "e-redact",
        "Svc",
        "root",
        undefined,
      );
      const error = new Error(
        "connect failed: postgres://app:hunter2@db/orders",
      );
      error.stack = `Error: ${error.message}\n    at Svc.root (/app/svc.ts:1:1)\n    at token=eyJhbGciOi.eyJzdWIiOi.sig`;
      registry.internalEndTraceStep(
        "e-redact",
        spanId,
        "Svc",
        "root",
        spanId,
        error,
      );
      registry.endTrace("e-redact");

      const snapshot = await registry.pluckSnapshot("e-redact");
      const root = snapshot!.traces[0] as {
        error?: { message: string; stack?: string };
      };

      expect(root.error!.message).toBe(
        "connect failed: postgres://app:[REDACTED]@db/orders",
      );
      expect(root.error!.stack).not.toContain("hunter2");
      expect(root.error!.stack).not.toContain("eyJhbGciOi");
      // The frames themselves survive: they are what the stack is for.
      expect(root.error!.stack).toContain("at Svc.root (/app/svc.ts:1:1)");
    });

    it("redacts a list of cookies quoted in an error", async () => {
      startRequest("e-cookies");
      const spanId = registry.internalStartTraceStep(
        "e-cookies",
        "Svc",
        "root",
        undefined,
      );
      const headers = { "set-cookie": ["sid=s3cr3t; Path=/", "theme=s3cr3t"] };
      registry.internalEndTraceStep(
        "e-cookies",
        spanId,
        "Svc",
        "root",
        spanId,
        new Error(`upstream refused: ${JSON.stringify(headers)}`),
      );
      registry.endTrace("e-cookies");

      const snapshot = await registry.pluckSnapshot("e-cookies");
      const root = snapshot!.traces[0] as {
        error?: { message: string; stack?: string };
      };

      expect(root.error!.message).toBe(
        'upstream refused: {"set-cookie":[REDACTED]}',
      );
      expect(root.error!.stack).toContain("\n    at ");
      expect(JSON.stringify(snapshot)).not.toContain("s3cr3t");
    });

    it("ships the stack without fixing the message in it", async () => {
      startRequest("e-live");
      const spanId = registry.internalStartTraceStep(
        "e-live",
        "Svc",
        "root",
        undefined,
      );
      const error = new Error("no person with national id 19850101-7731");
      registry.internalEndTraceStep(
        "e-live",
        spanId,
        "Svc",
        "root",
        spanId,
        error,
      );
      registry.endTrace("e-live");

      // What an exception filter does, after the root span has recorded the
      // error: the stack it then logs must show the message it left.
      error.message = "no person with national id <masked>";

      expect(error.stack!.split("\n")[0]).toBe(
        "Error: no person with national id <masked>",
      );
      const snapshot = await registry.pluckSnapshot("e-live");
      const root = snapshot!.traces[0] as { error?: { stack?: string } };
      expect(root.error!.stack).toContain("\n    at ");
    });

    it("ships the error verbatim once redaction is switched off", async () => {
      registry.configureRedaction(null);
      startRequest("e-raw");
      const spanId = registry.internalStartTraceStep(
        "e-raw",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep(
        "e-raw",
        spanId,
        "Svc",
        "root",
        spanId,
        new Error("password=hunter2"),
      );
      registry.endTrace("e-raw");

      const snapshot = await registry.pluckSnapshot("e-raw");
      const root = snapshot!.traces[0] as { error?: { message: string } };

      expect(root.error!.message).toBe("password=hunter2");
    });

    describe("code frames", () => {
      beforeEach(() => {
        registry = new OperationTraceRegistry(als as never, true);
      });

      const codeFramesOf = async (traceId: string, error: Error) => {
        startRequest(traceId);
        failRootSpan(traceId, error);
        registry.endTrace(traceId);
        const snapshot = await registry.pluckSnapshot(traceId);
        return (
          snapshot!.traces[0].error as { codeFrames?: { file: string }[] }
        ).codeFrames;
      };

      it("are read off a stack that opens with the error's own name", async () => {
        // `NotFoundException: No such order`: the name is as much a part of
        // the header the frames are found by as the message is.
        const frames = await codeFramesOf(
          "e-frames",
          new NotFoundException("No such order"),
        );

        expect(frames?.[0].file).toContain("operation-trace.registry.spec");
      });

      it("are not read off a stack another error wrote", async () => {
        // A wrapper - `GraphQLError` with an `originalError` - whose message
        // ends the first line of the stack it took over, written from a
        // message that quoted the request.
        const cause = new Error(
          `No order with id Lookup failed\n    at run (${fileURLToPath(import.meta.url)}:1:1)`,
        );
        const error = new Error("Lookup failed");
        error.name = "GraphQLError";
        error.stack = cause.stack;

        expect(await codeFramesOf("e-taken-over", error)).toBeUndefined();
      });
    });

    it("marks a nested span as failed without repeating the payload", async () => {
      startRequest("e2");
      const parent = registry.internalStartTraceStep(
        "e2",
        "Svc",
        "parent",
        undefined,
      );
      const child = registry.internalStartTraceStep(
        "e2",
        "Repo",
        "child",
        parent,
      );
      registry.internalEndTraceStep(
        "e2",
        child,
        "Repo",
        "child",
        child,
        new Error("inner"),
      );
      registry.internalEndTraceStep("e2", parent, "Svc", "parent", parent);
      registry.endTrace("e2");

      const snapshot = await registry.pluckSnapshot("e2");
      const root = snapshot!.traces[0] as {
        children?: Array<{ error?: unknown }>;
      };

      // The full payload lives on the root; a nested failure is a flag, keeping
      // one stack per snapshot rather than one per span.
      expect(root.children?.[0].error).toBe(true);
    });

    it("promotes a root span error onto the snapshot", async () => {
      startRequest("e3");
      const spanId = registry.internalStartTraceStep(
        "e3",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep(
        "e3",
        spanId,
        "Svc",
        "root",
        spanId,
        new Error("surfaced"),
      );
      registry.endTrace("e3");

      const snapshot = await registry.pluckSnapshot("e3");
      expect(snapshot!.error).toMatchObject({ message: "surfaced" });
    });

    it("captures an error against the active span with tags", async () => {
      startRequest("e4");
      const spanId = registry.internalStartTraceStep(
        "e4",
        "Svc",
        "root",
        undefined,
      );

      registry.captureError("e4", spanId, new Error("captured"), {
        orderId: "o-1",
      });
      registry.internalEndTraceStep("e4", spanId, "Svc", "root", spanId);
      registry.endTrace("e4");

      const snapshot = await registry.pluckSnapshot("e4");
      const root = snapshot!.traces[0] as {
        error?: { message: string };
        tags?: Record<string, unknown>;
      };
      expect(root.error).toMatchObject({ message: "captured" });
      expect(root.tags).toMatchObject({ orderId: "o-1" });
    });

    it("records at most 4 kB of an error's message and 8 kB of its stack, frames included", async () => {
      startRequest("e-long");
      const spanId = registry.internalStartTraceStep(
        "e-long",
        "OrdersService",
        "place",
        undefined,
      );
      // A message quoting a field of the request body.
      const error = new Error(`No product with sku ${"x".repeat(100_000)}`);
      registry.internalEndTraceStep(
        "e-long",
        spanId,
        "OrdersService",
        "place",
        spanId,
        error,
      );
      registry.endTrace("e-long", { statusCode: 404 });

      const snapshot = await registry.pluckSnapshot("e-long");
      const recorded = snapshot!.error as { message: string; stack: string };
      expect(recorded.message.length).toBeLessThanOrEqual(4 * 1024);
      expect(recorded.message.startsWith("No product with sku xxx")).toBe(true);
      expect(recorded.message.endsWith("... [truncated by observe]")).toBe(
        true,
      );
      expect(recorded.stack.length).toBeLessThanOrEqual(8 * 1024);
      expect(recorded.stack.startsWith("Error: No product with sku xxx")).toBe(
        true,
      );
      // The frames follow the message, and are what the stack is kept for.
      expect(recorded.stack).toContain(
        error.stack!.slice(error.stack!.indexOf("\n    at ")),
      );
    });

    it("redacts no more of a long message and stack than it records, and a little past", async () => {
      const redactor = new LogRedactor();
      const redact = vi.spyOn(redactor, "redactMessage");
      registry.configureRedaction(redactor);
      startRequest("e-long-redacted");

      failRootSpan(
        "e-long-redacted",
        new Error(`No product with sku ${"x".repeat(100_000)}`),
      );
      registry.endTrace("e-long-redacted", { statusCode: 404 });

      const lengths = redact.mock.calls.map(([text]) => text.length);
      expect(lengths.length).toBeGreaterThan(0);
      expect(Math.max(...lengths)).toBeLessThanOrEqual(16 * 1024);
      const snapshot = await registry.pluckSnapshot("e-long-redacted");
      const recorded = snapshot!.error as { message: string; stack: string };
      expect(recorded.message.length).toBeLessThanOrEqual(4 * 1024);
      expect(recorded.message.startsWith("No product with sku xxx")).toBe(true);
      expect(recorded.stack.length).toBeLessThanOrEqual(8 * 1024);
      expect(recorded.stack).toContain("\n    at ");
    });

    describe("a secret that a cut before redacting splits", () => {
      // Masking the long token in front shortens the text by more than is
      // kept of it, which would bring the piece of the split secret - one no
      // rule recognises - into what is recorded.
      const secret = "SECRET-12345678";
      const masked = `MASK_${"A".repeat(6_000)}`;
      const textSplittingAt = (cut: number) => {
        const prefix = `${masked} `;
        const head = `${prefix}${"x".repeat(cut - prefix.length - 11)}`;
        return `${head}${secret}${"y".repeat(50_000)}`;
      };

      beforeEach(() => {
        registry.configureRedaction(
          new LogRedactor({
            useDefaultPatterns: false,
            patterns: [/MASK_A+/, /SECRET-\d{8}/],
          }),
        );
      });

      it("records none of it from the message", async () => {
        startRequest("e-split-message");
        // Cut 8 kB in, before redacting.
        failRootSpan("e-split-message", new Error(textSplittingAt(8 * 1024)));
        registry.endTrace("e-split-message");

        const snapshot = await registry.pluckSnapshot("e-split-message");
        const recorded = snapshot!.error as { message: string; stack: string };
        expect(recorded.message).not.toContain("SECRET-");
        expect(recorded.message).not.toContain("MASK_");
        expect(recorded.message.endsWith("... [truncated by observe]")).toBe(
          true,
        );
        expect(recorded.stack).not.toContain("SECRET-");
      });

      it("records none of it from the stack", async () => {
        startRequest("e-split-stack");
        const error = new Error("Import failed");
        // Cut 6 kB in, before redacting.
        error.stack = `${textSplittingAt(6 * 1024)}\n    at ImportService.run (/app/import.service.ts:4:11)`;
        failRootSpan("e-split-stack", error);
        registry.endTrace("e-split-stack");

        const snapshot = await registry.pluckSnapshot("e-split-stack");
        const recorded = snapshot!.error as { stack: string };
        expect(recorded.stack).not.toContain("SECRET-");
        expect(recorded.stack).not.toContain("MASK_");
        expect(recorded.stack).toContain(
          "\n    at ImportService.run (/app/import.service.ts:4:11)",
        );
      });
    });

    describe("an error that cannot be read as text", () => {
      it("is captured rather than thrown back at the caller", async () => {
        startRequest("e-reply");
        const spanId = registry.internalStartTraceStep(
          "e-reply",
          "OrdersService",
          "place",
          undefined,
        );
        // What a microservice client rejects with: the JSON object the remote
        // service sent as its error, on which `String()` throws.
        const reply = JSON.parse('{"status":"error","toString":1}') as Error;

        expect(() =>
          registry.captureError("e-reply", spanId, reply, {}),
        ).not.toThrow();
        registry.internalEndTraceStep(
          "e-reply",
          spanId,
          "OrdersService",
          "place",
          spanId,
        );
        registry.endTrace("e-reply");

        const snapshot = await registry.pluckSnapshot("e-reply");
        expect(snapshot!.traces[0].error).toMatchObject({
          message: "[object Object]",
        });
      });

      it("is recorded without a stack that is not a string", async () => {
        startRequest("e-stack");
        const spanId = registry.internalStartTraceStep(
          "e-stack",
          "OrdersRepository",
          "insert",
          undefined,
        );
        // A driver error that copied a server reply's fields onto itself.
        const error = Object.assign(new Error("insert failed"), { stack: 1 });

        expect(() =>
          registry.internalEndTraceStep(
            "e-stack",
            spanId,
            "OrdersRepository",
            "insert",
            spanId,
            error,
          ),
        ).not.toThrow();
        registry.endTrace("e-stack");

        const snapshot = await registry.pluckSnapshot("e-stack");
        expect(snapshot!.error).toMatchObject({ message: "insert failed" });
        expect(snapshot!.error?.stack).toBeUndefined();
      });

      it("is recorded with a message that is not a string as text", async () => {
        startRequest("e-message");
        const spanId = registry.internalStartTraceStep(
          "e-message",
          "OrdersService",
          "place",
          undefined,
        );
        const error = Object.assign(new Error(), { message: { code: 7 } });

        registry.captureError("e-message", spanId, error, {});
        registry.internalEndTraceStep(
          "e-message",
          spanId,
          "OrdersService",
          "place",
          spanId,
        );
        registry.endTrace("e-message");

        const snapshot = await registry.pluckSnapshot("e-message");
        expect(snapshot!.traces[0].error).toMatchObject({
          message: "[object Object]",
        });
      });
    });

    describe("captured errors past the per-trace limit", () => {
      /** A redactor that counts what it is handed - the payload's cost. */
      const countRedactions = () => {
        const redactor = new LogRedactor();
        const redact = vi.spyOn(redactor, "redactMessage");
        registry.configureRedaction(redactor);
        return redact;
      };

      it("builds the details of at most 20 errors captured on one span", async () => {
        const redact = countRedactions();
        vi.spyOn(
          (registry as unknown as { logger: Logger }).logger,
          "warn",
        ).mockImplementation(() => undefined);
        startRequest("e-many");
        const spanId = registry.internalStartTraceStep(
          "e-many",
          "ImportService",
          "import",
          undefined,
        );

        // A handler reporting each rejected row of a client's list: every
        // payload redacted the whole message and stack, and all but the last
        // were thrown away by the next.
        for (let row = 0; row < 1_000; row++) {
          registry.captureError(
            "e-many",
            spanId,
            new Error(`row ${row} rejected`),
            { row },
          );
        }
        registry.internalEndTraceStep(
          "e-many",
          spanId,
          "ImportService",
          "import",
          spanId,
        );
        registry.endTrace("e-many");

        // Message and stack, for 20 errors.
        expect(redact).toHaveBeenCalledTimes(40);
        const snapshot = await registry.pluckSnapshot("e-many");
        const root = snapshot!.traces[0] as {
          error?: { message: string };
          tags?: Record<string, unknown>;
        };
        expect(root.error).toMatchObject({ message: "row 19 rejected" });
        // Tags still merge past the limit.
        expect(root.tags).toMatchObject({ row: 999 });
        expect(snapshot).not.toHaveProperty("capturedErrors");
      });

      it("marks a span captured past the limit as failed, without its details", async () => {
        const redact = countRedactions();
        const warn = vi
          .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
          .mockImplementation(() => undefined);
        startRequest("e-spans");
        const root = registry.internalStartTraceStep(
          "e-spans",
          "ImportService",
          "import",
          undefined,
        );
        for (let row = 0; row < 25; row++) {
          const spanId = registry.internalStartTraceStep(
            "e-spans",
            "ImportService",
            "importRow",
            root,
          );
          registry.captureError(
            "e-spans",
            spanId,
            new Error(`row ${row} rejected`),
            {},
          );
          registry.internalEndTraceStep(
            "e-spans",
            spanId,
            "ImportService",
            "importRow",
            spanId,
          );
        }
        registry.internalEndTraceStep(
          "e-spans",
          root,
          "ImportService",
          "import",
          root,
        );
        registry.endTrace("e-spans");

        expect(redact).toHaveBeenCalledTimes(40);
        expect(warn).toHaveBeenCalledOnce();
        const snapshot = await registry.pluckSnapshot("e-spans");
        const rows = (
          snapshot!.traces[0] as { children: Array<{ error?: unknown }> }
        ).children;
        expect(rows).toHaveLength(25);
        expect(rows[19].error).toMatchObject({ message: "row 19 rejected" });
        expect(rows[20].error).toBe(true);
        expect(rows[24].error).toBe(true);
      });

      it("builds the details of at most 20 failed root spans", async () => {
        const redact = countRedactions();
        const warn = vi
          .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
          .mockImplementation(() => undefined);
        startRequest("e-roots");

        // A resolver selected through a fragment opens no span of its own,
        // so each provider call it makes - one per element of the client's
        // list, each failure caught - is a root span.
        for (let call = 0; call < 1_000; call++) {
          failRootSpan("e-roots", new Error(`No price ${call}`));
        }
        registry.endTrace("e-roots", { statusCode: 200 });

        expect(redact).toHaveBeenCalledTimes(40);
        expect(warn).toHaveBeenCalledOnce();
        const snapshot = await registry.pluckSnapshot("e-roots");
        const errors = snapshot!.traces.map((span) => span.error);
        expect(errors).toHaveLength(1_000);
        expect(
          errors.filter((error) => typeof error === "object"),
        ).toHaveLength(20);
        expect(errors.slice(20).every((error) => error === true)).toBe(true);
        expect(snapshot!.error).toMatchObject({ message: "No price 0" });
        expect(snapshot).not.toHaveProperty("capturedErrors");
      });

      it("draws on the budget captureError spent", async () => {
        vi.spyOn(
          (registry as unknown as { logger: Logger }).logger,
          "warn",
        ).mockImplementation(() => undefined);
        startRequest("e-shared");
        const root = registry.internalStartTraceStep(
          "e-shared",
          "ImportService",
          "import",
          undefined,
        );
        for (let row = 0; row < 20; row++) {
          registry.captureError(
            "e-shared",
            root,
            new Error(`row ${row} rejected`),
            {},
          );
        }
        // The root span already holds the details of one, and keeps them.
        registry.internalEndTraceStep(
          "e-shared",
          root,
          "ImportService",
          "import",
          root,
          new Error("import failed"),
        );
        failRootSpan("e-shared", new Error("No price"));
        registry.endTrace("e-shared");

        const snapshot = await registry.pluckSnapshot("e-shared");
        expect(snapshot!.traces[0].error).toMatchObject({
          message: "row 19 rejected",
        });
        expect(snapshot!.traces[1].error).toBe(true);
      });

      it("reports the operation without details once the budget is spent on nested spans", async () => {
        vi.spyOn(
          (registry as unknown as { logger: Logger }).logger,
          "warn",
        ).mockImplementation(() => undefined);
        startRequest("e-spent");
        const root = registry.internalStartTraceStep(
          "e-spent",
          "ImportService",
          "import",
          undefined,
        );
        for (let row = 0; row < 20; row++) {
          const spanId = registry.internalStartTraceStep(
            "e-spent",
            "ImportService",
            "importRow",
            root,
          );
          registry.captureError(
            "e-spent",
            spanId,
            new Error(`row ${row} rejected`),
            {},
          );
          registry.internalEndTraceStep(
            "e-spent",
            spanId,
            "ImportService",
            "importRow",
            spanId,
          );
        }
        registry.internalEndTraceStep(
          "e-spent",
          root,
          "ImportService",
          "import",
          root,
          new Error("import failed"),
        );
        registry.endTrace("e-spent");

        const snapshot = (await registry.pluckSnapshot(
          "e-spent",
        )) as RequestSnapshot;
        expect(snapshot.traces[0].error).toBe(true);
        // Still a failure, by the status the root span's error gives it.
        expect(snapshot.attributes?.statusCode).toBe(500);
        expect(snapshot).not.toHaveProperty("error");
      });

      it("reports a root span's details when the first to start failed past the limit", async () => {
        vi.spyOn(
          (registry as unknown as { logger: Logger }).logger,
          "warn",
        ).mockImplementation(() => undefined);
        startRequest("e-late");
        // Started first and failed last, as concurrent calls may.
        const first = registry.internalStartTraceStep(
          "e-late",
          "PriceService",
          "find",
          undefined,
        );
        for (let call = 0; call < 20; call++) {
          failRootSpan("e-late", new Error(`No price ${call}`));
        }
        registry.internalEndTraceStep(
          "e-late",
          first,
          "PriceService",
          "find",
          first,
          new Error("No price, late"),
        );
        registry.endTrace("e-late");

        const snapshot = await registry.pluckSnapshot("e-late");
        expect(snapshot!.traces[0].error).toBe(true);
        expect(snapshot!.error).toMatchObject({ message: "No price 0" });
      });
    });

    it("reports the details of a root span after one that threw a primitive", async () => {
      startRequest("e-primitive");
      failRootSpan("e-primitive", "just a string");
      failRootSpan("e-primitive", new Error("No price"));
      registry.endTrace("e-primitive");

      const snapshot = await registry.pluckSnapshot("e-primitive");
      expect(snapshot!.traces[0].error).toBe(true);
      expect(snapshot!.error).toMatchObject({ message: "No price" });
    });

    it("ignores a capture against an unknown trace", () => {
      expect(() =>
        registry.captureError("nope", "span", new Error("x"), {}),
      ).not.toThrow();
    });

    it("names the reported trace id in each warning, not the registry key", () => {
      const warn = vi
        .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);

      // Nothing registered under the key.
      registry.captureError("key-e6", "span", new Error("x"), {}, "public-e6");
      // A trace with no span yet.
      startRequest("key-e7", "public-e7");
      registry.captureError("key-e7", "span", new Error("x"), {}, "public-e7");
      // A trace the caller is not a span of.
      startRequest("key-e8", "public-e8");
      registry.internalStartTraceStep("key-e8", "Svc", "root", undefined);
      registry.captureError("key-e8", "other", new Error("x"), {}, "public-e8");

      expect(warn.mock.calls.map(([message]) => message)).toEqual([
        'No request snapshot found for traceId: "public-e6". Cannot capture error.',
        'No traces found for traceId: "public-e7". Cannot capture error.',
        'No active span found for traceId: "public-e8". Cannot capture error.',
      ]);
    });

    it("records a thrown non-Error", async () => {
      startRequest("e5");
      const spanId = registry.internalStartTraceStep(
        "e5",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep(
        "e5",
        spanId,
        "Svc",
        "root",
        spanId,
        "just a string",
      );
      registry.endTrace("e5");

      const snapshot = await registry.pluckSnapshot("e5");
      const root = snapshot!.traces[0] as { error?: unknown };
      // A string throw carries no stack, so the root records only that it failed.
      expect(root.error).toBe(true);
    });
  });

  describe("spans past the per-trace limit", () => {
    const quietWarnings = () =>
      vi
        .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);

    /** Opens and closes `count` sibling spans under `parent`. */
    const openAndClose = (traceId: string, parent: string, count: number) => {
      const opened: Array<string | undefined> = [];
      for (let i = 0; i < count; i++) {
        const spanId = registry.internalStartTraceStep(
          traceId,
          "InboxService",
          "markRead",
          parent,
        );
        opened.push(spanId);
        if (spanId !== undefined) {
          registry.internalEndTraceStep(
            traceId,
            spanId,
            "InboxService",
            "markRead",
            spanId,
          );
        }
      }
      return opened;
    };

    it("opens at most 10,000 spans in one operation and counts the rest", async () => {
      const warn = quietWarnings();
      startRequest("cap-1");
      const root = registry.internalStartTraceStep(
        "cap-1",
        "InboxGateway",
        "markRead",
        undefined,
      )!;

      // A handler calling a provider once per element of the list it was
      // sent: every span is held until the operation ends.
      const opened = openAndClose("cap-1", root, 12_000);
      registry.internalEndTraceStep(
        "cap-1",
        root,
        "InboxGateway",
        "markRead",
        root,
      );
      registry.endTrace("cap-1", { statusCode: 200 });
      const snapshot = (await registry.pluckSnapshot(
        "cap-1",
      )) as RequestSnapshot;

      expect(opened.filter((id) => id !== undefined)).toHaveLength(9_999);
      expect(opened.slice(9_999).every((id) => id === undefined)).toBe(true);
      expect(snapshot.tags).toEqual({ [UNRECORDED_SPANS_TAG]: 2_001 });
      expect(snapshot.attributes?.statusCode).toBe(200);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("runs a manual span past the limit without recording it", async () => {
      quietWarnings();
      startRequest("cap-2");
      const root = registry.internalStartTraceStep(
        "cap-2",
        "ReportService",
        "build",
        undefined,
      )!;
      openAndClose("cap-2", root, 9_999);

      const result = await registry.createManualSpan(
        "cap-2",
        root,
        "render page",
        (span) => {
          span.setTag("page", 1);
          return "rendered";
        },
      );
      registry.internalEndTraceStep(
        "cap-2",
        root,
        "ReportService",
        "build",
        root,
      );
      registry.endTrace("cap-2");
      const snapshot = (await registry.pluckSnapshot(
        "cap-2",
      )) as RequestSnapshot;

      expect(result).toBe("rendered");
      expect(snapshot.tags).toEqual({ [UNRECORDED_SPANS_TAG]: 1 });
      expect(JSON.stringify(snapshot.traces)).not.toContain("render page");
    });

    it("runs a root span past the limit without recording it", async () => {
      quietWarnings();
      const labels = { className: "kafka", methodKey: "orders.created" };
      registry.startTrace("cap-job", {
        id: "run-1",
        traceId: "cap-job",
        queueName: "kafka",
        name: "orders.created",
        traces: [],
      });
      await registry.createRootSpan("cap-job", labels, "first", () => {
        const callerId = als.getStore()?.get(CALLER_METADATA_KEY) as string;
        openAndClose("cap-job", callerId, 9_999);
      });

      const result = await registry.createRootSpan(
        "cap-job",
        labels,
        "second",
        () => "handled",
      );
      registry.endTrace("cap-job", { status: "completed" });
      const snapshot = await registry.pluckSnapshot("cap-job");

      expect(result).toBe("handled");
      expect(registry.hasOpenSpans("cap-job")).toBe(false);
      expect(snapshot!.tags).toEqual({ [UNRECORDED_SPANS_TAG]: 1 });
      expect(snapshot!.traces.map((node) => node.name)).toEqual(["first"]);
    });

    it("counts each operation against the limit on its own", async () => {
      quietWarnings();
      startRequest("cap-3");
      startRequest("cap-4");
      openAndClose("cap-3", undefined as never, 10_000);

      expect(
        registry.internalStartTraceStep("cap-4", "Svc", "m", undefined),
      ).toBeDefined();
      expect(
        registry.internalStartTraceStep("cap-3", "Svc", "m", undefined),
      ).toBeUndefined();
    });
  });

  describe("route metadata", () => {
    it("records the matched route as the operation id", async () => {
      startRequest("r1");
      const spanId = registry.internalStartTraceStep(
        "r1",
        "Svc",
        "root",
        undefined,
      );
      registry.addRouteMetadataToTrace("r1", 0, "/orders/:id");
      registry.internalEndTraceStep("r1", spanId, "Svc", "root", spanId);
      registry.endTrace("r1");

      const snapshot = (await registry.pluckSnapshot("r1")) as RequestSnapshot;
      // The parameterised path, not the concrete URL - otherwise every id is a
      // separate operation.
      expect(snapshot.operationId).toBe("/orders/:id");
    });

    it("ignores metadata for an unknown trace", () => {
      expect(() =>
        registry.addRouteMetadataToTrace("nope", 0, "/x"),
      ).not.toThrow();
    });

    describe("a request nothing named", () => {
      // A GraphQL query over GET that the GraphQL agent's request hook never
      // labelled - refused by a middleware, sent as a persisted query's hash,
      // or on an endpoint the hook is not registered for. Its query string is
      // the operation itself, which the hook would have blanked.
      const graphqlGet =
        '/graphql?query=query($name:String!){patient(name:$name){id}}&variables={"name":"John Doe","diagnosis":"G40.9"}';

      const unnamed = async (
        traceId: string,
        originalUrl: string,
        rename?: string,
      ) => {
        registry.startTrace(traceId, {
          protocol: "http",
          attributes: { method: "GET", originalUrl },
          tags: {},
        });
        const spanId = registry.internalStartTraceStep(
          traceId,
          "SessionMiddleware",
          "use",
          undefined,
        );
        if (rename) {
          registry.setOperationId(traceId, rename);
        }
        registry.internalEndTraceStep(
          traceId,
          spanId,
          "SessionMiddleware",
          "use",
          spanId,
        );
        registry.endTrace(traceId, { statusCode: 401 });
        return (await registry.pluckSnapshot(traceId)) as RequestSnapshot;
      };

      it("is handed on without its query string", async () => {
        const snapshot = await unnamed("r-unnamed", graphqlGet);

        expect(snapshot.attributes?.originalUrl).toBe("/graphql");
        expect(JSON.stringify(snapshot)).not.toContain("John Doe");
      });

      it("is handed on without it in absolute form too", async () => {
        const snapshot = await unnamed(
          "r-absolute",
          `http://api.example.com${graphqlGet}`,
        );

        expect(snapshot.attributes?.originalUrl).toBe(
          "http://api.example.com/graphql",
        );
      });

      it("is handed on without it when renamed", async () => {
        const snapshot = await unnamed("r-renamed", graphqlGet, "patients");

        expect(snapshot.operationId).toBe("patients");
        expect(snapshot.attributes?.originalUrl).toBe("/graphql");
        expect(snapshot.attributes?.defaultOperationId).toBe("/graphql");
      });

      it("keeps the query string of a request a route named", async () => {
        registry.startTrace("r-named", {
          operationId: "/orders",
          protocol: "http",
          attributes: { method: "GET", originalUrl: "/orders?page=2" },
          tags: {},
        });
        const spanId = registry.internalStartTraceStep(
          "r-named",
          "OrdersController",
          "list",
          undefined,
        );
        registry.internalEndTraceStep(
          "r-named",
          spanId,
          "OrdersController",
          "list",
          spanId,
        );
        registry.endTrace("r-named", { statusCode: 200 });

        const snapshot = (await registry.pluckSnapshot(
          "r-named",
        )) as RequestSnapshot;
        expect(snapshot.attributes?.originalUrl).toBe("/orders?page=2");
      });
    });
  });

  describe("setOperationId", () => {
    it("replaces the route name without changing request metadata or spans", async () => {
      registry.startTrace("custom", {
        protocol: "http",
        attributes: { method: "POST", originalUrl: "/rpc" },
        tags: { tenant: "acme" },
      });
      registry.addRouteMetadataToTrace("custom", 1, "/rpc");
      const spanId = registry.internalStartTraceStep(
        "custom",
        "RpcController",
        "handle",
        undefined,
      );

      registry.setOperationId("custom", "/rpc/orders.get");
      registry.setOperationId("custom", "/rpc/orders.list");
      registry.internalEndTraceStep(
        "custom",
        spanId,
        "RpcController",
        "handle",
        spanId,
      );
      registry.endTrace("custom", { statusCode: 201, userId: "u-1" });

      const snapshot = await registry.pluckSnapshot("custom");
      expect(snapshot).toMatchObject({
        traceId: "custom",
        protocol: "http",
        operationId: "/rpc/orders.list",
        attributes: {
          method: "POST",
          originalUrl: "/rpc",
          statusCode: 201,
          defaultOperationId: "/rpc",
        },
        tags: { tenant: "acme" },
        userId: "u-1",
        traces: [{ spanId, className: "RpcController", methodKey: "handle" }],
      });
      expect(snapshot!.traces).toHaveLength(1);
    });

    /** Runs the handler's span, then ends the request and plucks it. */
    const finishRequest = async (traceId: string) => {
      const spanId = registry.internalStartTraceStep(
        traceId,
        "RpcController",
        "handle",
        undefined,
      );
      registry.internalEndTraceStep(
        traceId,
        spanId,
        "RpcController",
        "handle",
        spanId,
      );
      registry.endTrace(traceId, { statusCode: 201 });
      return (await registry.pluckSnapshot(traceId)) as RequestSnapshot;
    };

    it("keeps a name set before the route is known, as middleware sets it", async () => {
      // Nest fires the route hook after middleware has run, and the hook names
      // the trace after its route: the name set first must still win.
      registry.startTrace("early", {
        protocol: "http",
        attributes: { method: "POST", originalUrl: "/rpc" },
      });
      registry.setOperationId("early", "/rpc/orders.list");
      registry.addRouteMetadataToTrace("early", 1, "/rpc");

      expect(await finishRequest("early")).toMatchObject({
        operationId: "/rpc/orders.list",
        attributes: { defaultOperationId: "/rpc" },
      });
    });

    it("keeps the path a request that matched no route is grouped under", async () => {
      registry.startTrace("unrouted", {
        protocol: "http",
        attributes: { method: "POST", originalUrl: "/rpc?trace=1" },
      });
      registry.setOperationId("unrouted", "/rpc/orders.list");

      expect(await finishRequest("unrouted")).toMatchObject({
        operationId: "/rpc/orders.list",
        attributes: { defaultOperationId: "/rpc" },
      });
    });

    it("records no rename for the name a request already had", async () => {
      registry.startTrace("same", {
        protocol: "http",
        attributes: { method: "POST", originalUrl: "/rpc" },
      });
      registry.addRouteMetadataToTrace("same", 1, "/rpc");
      registry.setOperationId("same", "/rpc");

      const snapshot = await finishRequest("same");
      expect(snapshot.operationId).toBe("/rpc");
      expect(snapshot.attributes).not.toHaveProperty("defaultOperationId");
    });

    it("has skipSpans judge the request by its new name", async () => {
      registry.configureSkipSpans(
        ({ operationId }) => operationId === "/rpc/health.check",
      );
      registry.startTrace("skipped", {
        protocol: "http",
        attributes: { method: "POST", originalUrl: "/rpc" },
      });
      registry.addRouteMetadataToTrace("skipped", 1, "/rpc");
      registry.setOperationId("skipped", "/rpc/health.check");

      expect((await finishRequest("skipped")).traces).toEqual([]);
    });

    it("overrides a GraphQL name and survives subsequent root field metadata", async () => {
      registry.startTrace("graphql", { protocol: "graphql", tags: {} });
      registry.addGraphQLMetadataToTrace("graphql", {
        operationId: "Query.orders",
      });
      const spanId = registry.internalStartTraceStep(
        "graphql",
        "OrdersResolver",
        "orders",
        undefined,
      );

      registry.setOperationId("graphql", "OrdersOverview");
      registry.addGraphQLMetadataToTrace("graphql", {
        operationId: "Query.customers",
      });
      registry.internalEndTraceStep(
        "graphql",
        spanId,
        "OrdersResolver",
        "orders",
        spanId,
      );
      registry.endTrace("graphql");

      expect(await registry.pluckSnapshot("graphql")).toMatchObject({
        operationId: "OrdersOverview",
        attributes: { defaultOperationId: "Query.orders" },
      });
    });

    it("does not create a snapshot for an unknown or unsampled trace", async () => {
      expect(() =>
        registry.setOperationId("unsampled", "/rpc/orders.list"),
      ).not.toThrow();
      expect(registry.hasTrace("unsampled")).toBe(false);
      await expect(
        registry.pluckSnapshot("unsampled"),
      ).resolves.toBeUndefined();
    });

    it("leaves queue job names and metadata unchanged", async () => {
      registry.startTrace("job", {
        id: "job-1",
        traceId: "job",
        name: "sendEmail",
        queueName: "mail",
        traces: [],
      });
      const spanId = registry.internalStartTraceStep(
        "job",
        "MailProcessor",
        "process",
        undefined,
      );

      registry.setOperationId("job", "/rpc/orders.list");
      registry.internalEndTraceStep(
        "job",
        spanId,
        "MailProcessor",
        "process",
        spanId,
      );
      registry.endTrace("job", { status: "completed" });

      const snapshot = await registry.pluckSnapshot("job");
      expect(snapshot).toMatchObject({
        id: "job-1",
        name: "sendEmail",
        queueName: "mail",
        status: "completed",
      });
      expect(snapshot).not.toHaveProperty("operationId");
    });
  });

  describe("request outcome", () => {
    it("records the status code and user", async () => {
      startRequest("o1");
      const spanId = registry.internalStartTraceStep(
        "o1",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep("o1", spanId, "Svc", "root", spanId);
      registry.endTrace("o1", { statusCode: 201, userId: "u-9" });

      const snapshot = (await registry.pluckSnapshot("o1")) as RequestSnapshot;
      expect(snapshot.attributes?.statusCode).toBe(201);
      expect(snapshot.userId).toBe("u-9");
    });

    it("coerces a numeric user id to a string", async () => {
      startRequest("o2");
      const spanId = registry.internalStartTraceStep(
        "o2",
        "Svc",
        "root",
        undefined,
      );
      registry.internalEndTraceStep("o2", spanId, "Svc", "root", spanId);
      registry.endTrace("o2", { userId: 42 as never });

      const snapshot = (await registry.pluckSnapshot("o2")) as RequestSnapshot;
      // The column is text; a number here would be a type error at insert.
      expect(snapshot.userId).toBe("42");
    });
  });

  /**
   * RPC and gRPC have no response object to read a status code off, and the
   * backend buckets errors by status code alone - 5xx unhandled, 4xx handled.
   * A failing message pattern that reported no status code at all would show up
   * as zero errors of either kind, which is the bug these cases pin down.
   */
  describe("an outgoing call's error with no span around it", () => {
    // A query in a cold Observable runs when Nest subscribes, after the
    // provider that built it has returned: its span sits at the root, and
    // whoever handles its error is not traced.
    const duplicateKey = () =>
      Object.assign(
        new Error(
          "Duplicate entry 'LK528c1f' for key 'activations.licence_key'",
        ),
        { code: "ER_DUP_ENTRY" },
      );

    const queryFails = (traceId: string, error: Error) => {
      const spanId = registry.internalStartTraceStep(
        traceId,
        "mysql2",
        "INSERT activations",
        undefined,
      );
      registry.internalEndTraceStep(
        traceId,
        spanId,
        "mysql2",
        "INSERT activations",
        spanId,
        error,
        true,
      );
    };

    it("is not the error of a request that answered it with a 4xx", async () => {
      startRequest("o1");
      queryFails("o1", duplicateKey());
      registry.endTrace("o1", { statusCode: 409 });
      const snapshot = (await registry.pluckSnapshot("o1")) as RequestSnapshot;

      expect(snapshot.attributes?.statusCode).toBe(409);
      expect(snapshot.error).toBeUndefined();
      // The call's own span still says what failed.
      expect(snapshot.traces?.[0].error).toEqual(
        expect.objectContaining({
          message: expect.stringContaining("Duplicate"),
        }),
      );
    });

    it("does not turn a request answered with a fallback into a failure", async () => {
      startRequest("o2");
      queryFails("o2", duplicateKey());
      registry.endTrace("o2", { statusCode: 200 });
      const snapshot = (await registry.pluckSnapshot("o2")) as RequestSnapshot;

      expect(snapshot.attributes?.statusCode).toBe(200);
      expect(snapshot.error).toBeUndefined();
    });

    it("is the error of a request that failed with a 5xx and recorded no other", async () => {
      startRequest("o3");
      queryFails("o3", duplicateKey());
      registry.endTrace("o3", { statusCode: 500 });
      const snapshot = (await registry.pluckSnapshot("o3")) as RequestSnapshot;

      expect(snapshot.attributes?.statusCode).toBe(500);
      expect(snapshot.error).toEqual(
        expect.objectContaining({
          message: expect.stringContaining("Duplicate"),
        }),
      );
    });

    it("gives way to the error of a traced call", async () => {
      startRequest("o4");
      queryFails("o4", duplicateKey());
      const spanId = registry.internalStartTraceStep(
        "o4",
        "LicencesService",
        "activate",
        undefined,
      );
      registry.internalEndTraceStep(
        "o4",
        spanId,
        "LicencesService",
        "activate",
        spanId,
        new Error("activation failed"),
      );
      registry.endTrace("o4", { statusCode: 500 });
      const snapshot = (await registry.pluckSnapshot("o4")) as RequestSnapshot;

      expect(snapshot.error).toEqual(
        expect.objectContaining({ message: "activation failed" }),
      );
    });

    it("still fails an operation whose transport reports no status", async () => {
      registry.startTrace("o5", {
        operationId: "licences.activate",
        protocol: "TCP",
        tags: {},
      });
      queryFails("o5", duplicateKey());
      registry.endTrace("o5", {});
      const snapshot = (await registry.pluckSnapshot("o5")) as RequestSnapshot;

      expect(snapshot.attributes?.statusCode).toBe(500);
      expect(snapshot.error).toEqual(
        expect.objectContaining({
          message: expect.stringContaining("Duplicate"),
        }),
      );
    });
  });

  describe("errors on transports without a status code", () => {
    const startRpc = (traceId: string) =>
      registry.startTrace(traceId, {
        operationId: "orders.find",
        protocol: "TCP",
        tags: {},
      });

    const failWith = (traceId: string, error: unknown) => {
      const spanId = registry.internalStartTraceStep(
        traceId,
        "Svc",
        "handle",
        undefined,
      );
      registry.internalEndTraceStep(
        traceId,
        spanId,
        "Svc",
        "handle",
        spanId,
        error as never,
      );
      registry.endTrace(traceId, { userId: "u-1" });
      return registry.pluckSnapshot(traceId) as Promise<RequestSnapshot>;
    };

    it("reports 500 for a non-intrinsic error", async () => {
      startRpc("u1");
      const snapshot = await failWith("u1", new Error("deliberate"));

      // The snapshot carries no `attributes` at all on this path, so the 500
      // has to create them rather than assume they exist.
      expect(snapshot.attributes?.statusCode).toBe(500);
    });

    it("reports an intrinsic error in the handled range", async () => {
      startRpc("u2");
      const snapshot = await failWith("u2", new BadRequestException("nope"));

      // `HttpException` extends `IntrinsicException`: the handler raised this
      // deliberately, and it carries a 4xx of its own worth keeping.
      expect(snapshot.attributes?.statusCode).toBe(400);
    });

    it("keeps an intrinsic error out of the unhandled bucket", async () => {
      startRpc("u2b");
      const snapshot = await failWith(
        "u2b",
        new InternalServerErrorException("nope"),
      );

      // Its own code is 5xx, which the backend would count as unhandled - but
      // the handler chose to throw it, so it belongs in the handled bucket.
      expect(snapshot.attributes?.statusCode).toBe(400);
    });

    it("reports a non-HttpException intrinsic error as handled", async () => {
      class DomainException extends IntrinsicException {}

      startRpc("u2c");
      const snapshot = await failWith("u2c", new DomainException("nope"));

      // No `getStatus` to read: intrinsic is the whole signal.
      expect(snapshot.attributes?.statusCode).toBe(400);
    });

    it("ignores an error thrown below the root span", async () => {
      startRpc("u3");
      const rootId = registry.internalStartTraceStep(
        "u3",
        "Svc",
        "handle",
        undefined,
      );
      const childId = registry.internalStartTraceStep(
        "u3",
        "Repo",
        "find",
        rootId,
      );
      registry.internalEndTraceStep(
        "u3",
        childId,
        "Repo",
        "find",
        childId,
        new Error("caught upstream"),
      );
      registry.internalEndTraceStep("u3", rootId, "Svc", "handle", rootId);
      registry.endTrace("u3");

      const snapshot = (await registry.pluckSnapshot("u3")) as RequestSnapshot;
      // The caller swallowed it and returned normally - the call did not fail.
      expect(snapshot.attributes?.statusCode).toBeUndefined();
    });

    it("does not override a status code the transport supplied", async () => {
      startRequest("u4");
      const spanId = registry.internalStartTraceStep(
        "u4",
        "Svc",
        "handle",
        undefined,
      );
      registry.internalEndTraceStep(
        "u4",
        spanId,
        "Svc",
        "handle",
        spanId,
        new Error("deliberate"),
      );
      registry.endTrace("u4", { statusCode: 503 });

      const snapshot = (await registry.pluckSnapshot("u4")) as RequestSnapshot;
      // HTTP reads the real response; the fallback must not clobber it.
      expect(snapshot.attributes?.statusCode).toBe(503);
    });

    it("outranks a success status code the transport supplied", async () => {
      // GraphQL is why this rule exists: a resolver that threw is still
      // answered with a 200 and its error reported in the body, so trusting the
      // transport would give a broken operation a clean bill of health.
      startRequest("u4b");
      const spanId = registry.internalStartTraceStep(
        "u4b",
        "Query",
        "brokenOrder",
        undefined,
      );
      registry.internalEndTraceStep(
        "u4b",
        spanId,
        "Query",
        "brokenOrder",
        spanId,
        new Error("deliberate"),
      );
      registry.endTrace("u4b", { statusCode: 200 });

      const snapshot = (await registry.pluckSnapshot("u4b")) as RequestSnapshot;
      expect(snapshot.attributes?.statusCode).toBe(500);
    });

    it("keeps the internal marker off the shipped snapshot", async () => {
      startRpc("u5");
      const snapshot = await failWith("u5", new Error("deliberate"));

      expect("errorStatusCode" in snapshot).toBe(false);
    });
  });

  describe("manual spans", () => {
    it("runs the callback and returns its value", async () => {
      startRequest("m1");
      const parent = registry.internalStartTraceStep(
        "m1",
        "Svc",
        "root",
        undefined,
      );

      const result = await als.run(
        new Map([[CALLER_METADATA_KEY, parent]]),
        () => registry.createManualSpan("m1", parent, "work", () => "done"),
      );

      expect(result).toBe("done");
    });

    it("nests the manual span under the active one", async () => {
      startRequest("m2");
      const parent = registry.internalStartTraceStep(
        "m2",
        "Svc",
        "root",
        undefined,
      );

      await als.run(new Map([[CALLER_METADATA_KEY, parent]]), () =>
        registry.createManualSpan("m2", parent, "inner-work", async () => "ok"),
      );
      registry.internalEndTraceStep("m2", parent, "Svc", "root", parent);
      registry.endTrace("m2");

      const snapshot = await registry.pluckSnapshot("m2");
      const root = snapshot!.traces[0] as {
        children?: Array<{ name?: string; origin?: string }>;
      };
      expect(root.children?.[0]).toMatchObject({
        name: "inner-work",
        origin: "manual",
      });
    });

    it("holds a name no longer than the collector takes", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(
        (registry as unknown as { logger: Logger }).logger,
        "warn",
      ).mockImplementation(() => undefined);
      startRequest("m-names");
      const parent = registry.internalStartTraceStep(
        "m-names",
        "ImportService",
        "import",
        undefined,
      );
      // A span per row, named after a string of the client's: the tree held
      // every name whole until the flush, which then read each in full.
      const source = "s".repeat(70_000);
      const names = [
        "row 1",
        `row 2 from ${"t".repeat(2_000)}`,
        `row 3 from ${source}`,
      ];
      const delegates: Array<string | undefined> = [];
      for (const name of names) {
        await als.run(new Map([[CALLER_METADATA_KEY, parent]]), () =>
          registry.createManualSpan("m-names", parent, name, (span) => {
            delegates.push(span.name);
            return registry.getActiveSpan(
              "m-names",
              als.getStore()!.get(CALLER_METADATA_KEY) as string,
            )?.name;
          }),
        );
      }
      registry.internalEndTraceStep(
        "m-names",
        parent,
        "ImportService",
        "import",
        parent,
      );
      registry.endTrace("m-names");

      const snapshot = await registry.pluckSnapshot("m-names");
      const recorded = (
        snapshot!.traces[0] as { children: Array<{ name: string }> }
      ).children.map((child) => child.name);
      expect(recorded[0]).toBe("row 1");
      expect(recorded[1]).toHaveLength(255);
      expect(recorded[1].startsWith("row 2 from ttt")).toBe(true);
      expect(recorded[2]).toBe("[span name of 70011 characters]");
      // The callback still sees the name it gave.
      expect(delegates).toEqual(names);
    });

    it("re-throws from the callback and records the failure", async () => {
      startRequest("m3");
      const parent = registry.internalStartTraceStep(
        "m3",
        "Svc",
        "root",
        undefined,
      );

      await expect(
        als.run(new Map([[CALLER_METADATA_KEY, parent]]), () =>
          registry.createManualSpan("m3", parent, "failing", async () => {
            throw new Error("inner boom");
          }),
        ),
      ).rejects.toThrow("inner boom");

      registry.internalEndTraceStep("m3", parent, "Svc", "root", parent);
      registry.endTrace("m3");

      const snapshot = await registry.pluckSnapshot("m3");
      const root = snapshot!.traces[0] as {
        children?: Array<{ error?: unknown }>;
      };
      expect(root.children?.[0].error).toBe(true);
    });

    it("still runs the callback outside any active span", async () => {
      // Instrumentation must never be the reason business logic does not run.
      await expect(
        registry.createManualSpan("unknown", "nobody", "orphan", () => "ran"),
      ).resolves.toBe("ran");
    });

    it("does not let a completed manual span mask a leaked auto span", async () => {
      startRequest("m5");
      const parent = registry.internalStartTraceStep(
        "m5",
        "Svc",
        "root",
        undefined,
      );
      // An un-awaited auto span that never completes.
      registry.internalStartTraceStep("m5", "Svc", "leaked", parent);

      // A manual span completes through internalEndTraceStep, which counts it
      // as done - without a matching start count, the two increments cancelled
      // and the half-built tree (with its circular parent reference) shipped.
      await als.run(new Map([[CALLER_METADATA_KEY, parent]]), () =>
        registry.createManualSpan("m5", parent, "quick", () => "ok"),
      );
      registry.internalEndTraceStep("m5", parent, "Svc", "root", parent);
      registry.endTrace("m5");

      // Waited out and shipped without the leaked span, never with it.
      const snapshot = await registry.pluckSnapshot("m5");
      expect(snapshot!.traces).toEqual([
        expect.objectContaining({
          methodKey: "root",
          children: [expect.objectContaining({ name: "quick" })],
        }),
      ]);
      expect(() => JSON.stringify(snapshot)).not.toThrow();
    }, 10_000);

    it("records an execution slice under the manual span's own id", async () => {
      // Without an enter() at span start, the exit() on completion no-ops and
      // the span's execution time is attributed to its parent - so profile
      // correlation for manual spans silently found nothing.
      const recorder = new SpanSliceRecorder();
      setActiveSliceRecorder(recorder);
      try {
        startRequest("m6");
        const parent = registry.internalStartTraceStep(
          "m6",
          "Svc",
          "root",
          undefined,
        );

        await als.run(new Map([[CALLER_METADATA_KEY, parent]]), () =>
          registry.createManualSpan("m6", parent, "profiled", () => "ok"),
        );

        const spanIds = recorder.drain().map((slice) => slice.spanId);
        const snapshot = registry.getActiveSpan("m6", parent);
        const manualId = (
          snapshot?.children?.[0] as { spanId?: string } | undefined
        )?.spanId;
        expect(manualId).toBeDefined();
        expect(spanIds).toContain(manualId);
      } finally {
        setActiveSliceRecorder(null);
      }
    });
  });

  describe("root spans", () => {
    const labels = { className: "kafka", methodKey: "orders.created" };

    const startJob = (traceId: string) =>
      registry.startTrace(traceId, {
        id: "run-1",
        traceId,
        queueName: "kafka",
        name: "orders.created",
        traces: [],
      });

    it("opens the span at the trace root, labelled with the job", async () => {
      startJob("r1");

      const result = await registry.createRootSpan(
        "r1",
        labels,
        "orders.created",
        (span) => {
          span.setTag("partition", 3);
          return "handled";
        },
      );
      registry.endTrace("r1", { status: "completed" });

      expect(result).toBe("handled");
      const snapshot = await registry.pluckSnapshot("r1");
      expect(snapshot!.traces).toEqual([
        expect.objectContaining({
          name: "orders.created",
          origin: "manual",
          className: "kafka",
          methodKey: "orders.created",
          tags: { partition: 3 },
        }),
      ]);
    });

    it("nests the spans opened inside it", async () => {
      startJob("r2");

      await registry.createRootSpan("r2", labels, "orders.created", () => {
        const callerId = als.getStore()?.get(CALLER_METADATA_KEY) as string;
        const stepId = registry.internalStartTraceStep(
          "r2",
          "OrdersService",
          "save",
          callerId,
        );
        registry.internalEndTraceStep(
          "r2",
          stepId,
          "OrdersService",
          "save",
          stepId,
        );
        return registry.createManualSpan("r2", callerId, "publish", () => 1);
      });
      registry.endTrace("r2", { status: "completed" });

      const snapshot = await registry.pluckSnapshot("r2");
      expect(snapshot!.traces).toHaveLength(1);
      expect(snapshot!.traces[0].children).toEqual([
        expect.objectContaining({
          className: "OrdersService",
          methodKey: "save",
        }),
        expect.objectContaining({ name: "publish", origin: "manual" }),
      ]);
    });

    it("balances the span ledger whether the callback returns or throws", async () => {
      startJob("r3");
      await registry.createRootSpan("r3", labels, "ok", async () => "done");
      expect(registry.hasOpenSpans("r3")).toBe(false);

      startJob("r4");
      const failure = new Error("consumer boom");
      await expect(
        registry.createRootSpan("r4", labels, "failing", async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(registry.hasOpenSpans("r4")).toBe(false);

      registry.endTrace("r4", { status: "failed" });
      const snapshot = await registry.pluckSnapshot("r4");
      expect(snapshot!.error).toMatchObject({ message: "consumer boom" });
    });

    it("runs the callback with a detached span when the trace is not open", async () => {
      const result = await registry.createRootSpan(
        "never-started",
        labels,
        "orders.created",
        (span) => span.id,
      );

      expect(result).toBe("");
    });

    it("keeps a failure to close the span from replacing the callback's outcome", async () => {
      const recorder = new SpanSliceRecorder();
      vi.spyOn(recorder, "exit").mockImplementation(() => {
        throw new Error("bookkeeping");
      });
      setActiveSliceRecorder(recorder);
      const warn = vi
        .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => {});
      try {
        startJob("r5");
        await expect(
          registry.createRootSpan("r5", labels, "ok", () => "value"),
        ).resolves.toBe("value");
        expect(registry.hasOpenSpans("r5")).toBe(false);

        startJob("r6");
        const failure = new Error("consumer boom");
        await expect(
          registry.createRootSpan("r6", labels, "failing", () => {
            throw failure;
          }),
        ).rejects.toBe(failure);
        expect(registry.hasOpenSpans("r6")).toBe(false);

        // The span is still finished in full, not just counted as complete.
        registry.endTrace("r5", { status: "completed" });
        const completed = await registry.pluckSnapshot("r5");
        expect(completed!.traces[0]).toMatchObject({
          name: "ok",
          duration: expect.any(Number),
        });
        expect(completed!.tags?.[UNFINISHED_SPANS_TAG]).toBeUndefined();

        registry.endTrace("r6", { status: "failed" });
        const failed = await registry.pluckSnapshot("r6");
        expect(failed!.traces[0]).toMatchObject({
          name: "failing",
          duration: expect.any(Number),
        });
        expect(failed!.error).toMatchObject({ message: "consumer boom" });

        // A recorder that fails once fails on every span: reported once.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain("bookkeeping");
      } finally {
        warn.mockRestore();
        setActiveSliceRecorder(null);
      }
    });
  });

  describe("repeated siblings", () => {
    /** Opens and closes `count` calls of one frame under `callerId`. */
    const repeat = (
      traceId: string,
      callerId: string | undefined,
      className: string,
      methodKey: string,
      count: number,
    ) => {
      for (let i = 0; i < count; i++) {
        const id = registry.internalStartTraceStep(
          traceId,
          className,
          methodKey,
          callerId,
        );
        registry.internalEndTraceStep(traceId, id, className, methodKey, id);
      }
    };

    type Pipe = {
      duration: number;
      tags?: Record<string, unknown>;
      error?: unknown;
      spanId?: string;
    };
    const pipesUnder = (node: { children?: unknown[] }) =>
      (node.children ?? []).filter(
        (child) =>
          (child as { className: string }).className === "ValidationPipe",
      ) as Pipe[];
    const countOf = (pipe: Pipe) => pipe.tags?.[SPAN_COLLAPSED_TAG];

    it("collapses repeated siblings on the way out, with the defaults in force", async () => {
      startRequest("c1");
      const root = registry.internalStartTraceStep(
        "c1",
        "OrdersResolver",
        "orders",
        undefined,
      );
      // Interleaved, as a pipe run per argument is with the resolver calls
      // it validates for.
      for (let i = 0; i < 30; i++) {
        repeat("c1", root, "ValidationPipe", "transform", 1);
        repeat("c1", root, "PricingService", "quote", 1);
      }
      registry.internalEndTraceStep(
        "c1",
        root,
        "OrdersResolver",
        "orders",
        root,
      );
      registry.endTrace("c1");

      const snapshot = await registry.pluckSnapshot("c1");
      const [operation] = snapshot!.traces as Array<{ children?: unknown[] }>;

      // Three kept whole plus one aggregate, out of thirty.
      const pipes = pipesUnder(operation);
      expect(pipes).toHaveLength(4);
      const collapsed = pipes.filter((pipe) => countOf(pipe) !== undefined);
      expect(collapsed).toHaveLength(1);
      expect(countOf(collapsed[0])).toBe(27);
      expect(collapsed[0]).toMatchObject({
        name: "ValidationPipe.transform ×27",
        origin: "auto",
        startOffset: expect.any(Number),
        spanId: expect.any(String),
      });
      // The kept ones are the slowest, so each outlasts the average of the rest.
      const mean = collapsed[0].duration / 27;
      for (const kept of pipes.filter((pipe) => countOf(pipe) === undefined)) {
        expect(kept.duration).toBeGreaterThanOrEqual(mean);
      }
    });

    it("ships every span when collapsing is switched off", async () => {
      registry.configureSpanCollapse(undefined);
      startRequest("c2");
      const root = registry.internalStartTraceStep(
        "c2",
        "OrdersResolver",
        "orders",
        undefined,
      );
      repeat("c2", root, "ValidationPipe", "transform", 30);
      registry.internalEndTraceStep(
        "c2",
        root,
        "OrdersResolver",
        "orders",
        root,
      );
      registry.endTrace("c2");

      const snapshot = await registry.pluckSnapshot("c2");
      const [operation] = snapshot!.traces as Array<{ children?: unknown[] }>;

      expect(pipesUnder(operation)).toHaveLength(30);
    });

    it("applies configured settings", async () => {
      registry.configureSpanCollapse({ threshold: 5, keepSlowest: 1 });
      startRequest("c3");
      const root = registry.internalStartTraceStep(
        "c3",
        "OrdersResolver",
        "orders",
        undefined,
      );
      repeat("c3", root, "ValidationPipe", "transform", 10);
      registry.internalEndTraceStep(
        "c3",
        root,
        "OrdersResolver",
        "orders",
        root,
      );
      registry.endTrace("c3");

      const snapshot = await registry.pluckSnapshot("c3");
      const [operation] = snapshot!.traces as Array<{ children?: unknown[] }>;

      const pipes = pipesUnder(operation);
      expect(pipes).toHaveLength(2);
      expect(countOf(pipes.find((pipe) => countOf(pipe) !== undefined)!)).toBe(
        9,
      );
    });

    it("keeps a failed instance whole", async () => {
      startRequest("c4");
      const root = registry.internalStartTraceStep(
        "c4",
        "OrdersResolver",
        "orders",
        undefined,
      );
      repeat("c4", root, "ValidationPipe", "transform", 25);
      const failing = registry.internalStartTraceStep(
        "c4",
        "ValidationPipe",
        "transform",
        root,
      );
      registry.internalEndTraceStep(
        "c4",
        failing,
        "ValidationPipe",
        "transform",
        failing,
        new BadRequestException("factor must be positive"),
      );
      registry.internalEndTraceStep(
        "c4",
        root,
        "OrdersResolver",
        "orders",
        root,
      );
      registry.endTrace("c4");

      const snapshot = await registry.pluckSnapshot("c4");
      const [operation] = snapshot!.traces as Array<{ children?: unknown[] }>;

      const pipes = pipesUnder(operation);
      expect(pipes.find((pipe) => pipe.spanId === failing)).toMatchObject({
        error: true,
      });
      expect(countOf(pipes.find((pipe) => countOf(pipe) !== undefined)!)).toBe(
        22,
      );
    });
  });

  /**
   * `skipSpans` exists to stop billing for the spans of requests turned away
   * on purpose - a 404 for a record that does not exist. What must hold is
   * that only the tree goes: the operation's row, status and error are what
   * the charts and the Errors page are built from.
   */
  describe("skipped spans", () => {
    /** A root span with one child under it, the root failing with `error`. */
    const failWith = (traceId: string, error?: unknown) => {
      const rootId = registry.internalStartTraceStep(
        traceId,
        "ContactsController",
        "findOne",
        undefined,
      );
      const childId = registry.internalStartTraceStep(
        traceId,
        "ContactsService",
        "findOne",
        rootId,
      );
      registry.internalEndTraceStep(
        traceId,
        childId,
        "ContactsService",
        "findOne",
        childId,
        error as never,
      );
      registry.internalEndTraceStep(
        traceId,
        rootId,
        "ContactsController",
        "findOne",
        rootId,
        error as never,
      );
    };

    it("ships a request that ended with a listed status without its spans, but with its error", async () => {
      registry.configureSkipSpans(resolveSkipSpans([404]));
      startRequest("s1");
      failWith("s1", new NotFoundException("Contact not found"));
      registry.endTrace("s1", { statusCode: 404, userId: "u-1" });

      const snapshot = (await registry.pluckSnapshot("s1")) as RequestSnapshot;

      expect(snapshot.traces).toEqual([]);
      expect(snapshot.attributes?.statusCode).toBe(404);
      expect(snapshot.userId).toBe("u-1");
      expect(snapshot.duration).toEqual(expect.any(Number));
      expect(snapshot.error).toMatchObject({
        cls: "NotFoundException",
        message: "Contact not found",
      });
    });

    it("keeps the spans of a status the list does not name", async () => {
      registry.configureSkipSpans(resolveSkipSpans([404]));
      startRequest("s2");
      failWith("s2");
      registry.endTrace("s2", { statusCode: 200 });

      const snapshot = await registry.pluckSnapshot("s2");

      expect(snapshot!.traces).toHaveLength(1);
    });

    it("tells a function what the operation finished as, and follows its answer", async () => {
      const rule = vi.fn(() => false);
      registry.configureSkipSpans(rule);
      startRequest("s3");
      failWith("s3", new NotFoundException());
      registry.endTrace("s3", { statusCode: 404 });

      const snapshot = await registry.pluckSnapshot("s3");

      expect(rule).toHaveBeenCalledWith({
        protocol: "http",
        operationId: "GET /orders",
        method: "GET",
        statusCode: 404,
        duration: expect.any(Number),
        errorClass: "NotFoundException",
      });
      expect(snapshot!.traces).toHaveLength(1);
    });

    it("judges a transport without a status of its own by the status its exception earned", async () => {
      registry.configureSkipSpans(resolveSkipSpans([404]));
      const startRpc = (traceId: string) =>
        registry.startTrace(traceId, {
          operationId: "contacts.find",
          protocol: "TCP",
          tags: {},
        });

      startRpc("s4");
      failWith("s4", new NotFoundException());
      registry.endTrace("s4");
      const failed = (await registry.pluckSnapshot("s4")) as RequestSnapshot;

      startRpc("s5");
      failWith("s5");
      registry.endTrace("s5");
      const succeeded = await registry.pluckSnapshot("s5");

      expect(failed.traces).toEqual([]);
      expect(failed.attributes?.statusCode).toBe(404);
      // No status at all: nothing for a list of status codes to match.
      expect(succeeded!.traces).toHaveLength(1);
    });

    it("never asks about a job", async () => {
      const rule = vi.fn(() => true);
      registry.configureSkipSpans(rule);
      registry.startTrace("s6", {
        id: "job-1",
        traceId: "s6",
        name: "send-mail",
        queueName: "mail",
      } as never);
      failWith("s6", new NotFoundException());
      registry.endTrace("s6", { status: "failed" });

      const snapshot = await registry.pluckSnapshot("s6");

      expect(rule).not.toHaveBeenCalled();
      expect(snapshot!.traces).toHaveLength(1);
    });

    it("keeps the spans when the function throws, and says so once", async () => {
      const warn = vi
        .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);
      registry.configureSkipSpans(() => {
        throw new Error("bad rule");
      });

      for (const traceId of ["s7", "s8"]) {
        startRequest(traceId);
        failWith(traceId, new NotFoundException());
        registry.endTrace(traceId, { statusCode: 404 });
        const snapshot = await registry.pluckSnapshot(traceId);
        expect(snapshot!.traces).toHaveLength(1);
      }
      // Once, not per request: a rule that throws throws on every request.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("bad rule"));
    });
  });

  describe("incomplete snapshots", () => {
    // Any node that is still ongoing anywhere in a shipped tree.
    const ongoingNodes = (nodes: unknown[] = []): unknown[] =>
      nodes.flatMap((node) => {
        const { type, children } = node as {
          type?: string;
          children?: unknown[];
        };
        return type === "start"
          ? [node, ...ongoingNodes(children)]
          : ongoingNodes(children);
      });

    it("keeps the operation when every span it opened is still open", async () => {
      vi.spyOn(
        (registry as unknown as { logger: Logger }).logger,
        "warn",
      ).mockImplementation(() => {});

      startRequest("i1");
      registry.internalStartTraceStep("i1", "Svc", "leaked", undefined);
      registry.endTrace("i1", { statusCode: 201 });

      // An un-awaited async call leaves a span open; rather than shipping a
      // half-built tree, the snapshot waits and then ships without it. The
      // request keeps its row - status, duration - with an empty tree, the
      // same shape a trace `skipSpans` claims ships with.
      const snapshot = (await registry.pluckSnapshot("i1")) as RequestSnapshot;
      expect(snapshot.traces).toEqual([]);
      expect(snapshot.attributes?.statusCode).toBe(201);
      expect(snapshot.tags).toEqual({ [UNFINISHED_SPANS_TAG]: 1 });
    }, 10_000);

    it("does not leak the trace after shipping it without its open spans", async () => {
      startRequest("i2");
      registry.internalStartTraceStep("i2", "Svc", "leaked", undefined);
      registry.endTrace("i2");
      await registry.pluckSnapshot("i2");

      // Cleanup runs on this path too, or a busy process accumulates a
      // snapshot per un-awaited call for the lifetime of the process.
      expect(registry.getActiveSpan("i2", "anything")).toBeUndefined();
    }, 10_000);

    it("does not leak the trace when shipping it without its open spans throws", async () => {
      // A logger of the application's that throws on the warning.
      vi.spyOn(
        (registry as unknown as { logger: Logger }).logger,
        "warn",
      ).mockImplementation(() => {
        throw new Error("log transport down");
      });
      startRequest("i-throws");
      registry.internalStartTraceStep("i-throws", "Svc", "leaked", undefined);
      registry.endTrace("i-throws");

      await expect(registry.pluckSnapshot("i-throws")).rejects.toThrow(
        "log transport down",
      );
      expect(registry.hasTrace("i-throws")).toBe(false);
    }, 10_000);

    it("warns once, not per span, when a trace ships without a span that outlived it", async () => {
      const logger = (registry as unknown as { logger: Logger }).logger;
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const error = vi.spyOn(logger, "error").mockImplementation(() => {});

      startRequest("i3");
      const handler = registry.internalStartTraceStep(
        "i3",
        "OrdersController",
        "create",
        undefined,
      );
      // Started by the handler and not awaited - an email sent in the
      // background - so it is still running when the handler returns.
      const mail = registry.internalStartTraceStep(
        "i3",
        "MailService",
        "send",
        handler,
      );
      registry.internalEndTraceStep(
        "i3",
        handler,
        "OrdersController",
        "create",
        handler,
      );
      registry.endTrace("i3");
      await expect(registry.pluckSnapshot("i3")).resolves.toBeDefined();

      // Once, when the trace ships, naming the span it ships without.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('"MailService#send"'),
      );

      // Its late end adds nothing.
      registry.internalEndTraceStep("i3", mail, "MailService", "send", mail);

      expect(error).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    }, 10_000);

    it("names the trace id the snapshot reports under, not its registry key", async () => {
      const warn = vi
        .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => {});

      // Kept under a key of its own, as every HTTP, RPC and queued execution
      // is, while its logs carry the id it reports under.
      startRequest("key-i9", "public-i9");
      registry.internalStartTraceStep("key-i9", "Svc", "leaked", undefined);
      registry.endTrace("key-i9");
      await registry.pluckSnapshot("key-i9");

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Trace "public-i9" (GET /orders) was reported without "Svc#leaked"',
        ),
      );
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("key-i9"));
    }, 10_000);

    it("ships what finished when a span outlives its trace, without the spans still open", async () => {
      const logger = (registry as unknown as { logger: Logger }).logger;
      vi.spyOn(logger, "warn").mockImplementation(() => {});

      const requestTags = { region: "eu" };
      registry.startTrace("p1", {
        operationId: "POST /orders",
        protocol: "http",
        attributes: { method: "POST", originalUrl: "/orders" },
        tags: requestTags,
      });
      const handler = registry.internalStartTraceStep(
        "p1",
        "OrdersController",
        "create",
        undefined,
      );
      const create = registry.internalStartTraceStep(
        "p1",
        "OrdersService",
        "create",
        handler,
      );
      registry.internalEndTraceStep(
        "p1",
        create,
        "OrdersService",
        "create",
        create,
      );
      // Fired by the handler and not awaited: still running when it returns,
      // with a call of its own that already finished.
      const mail = registry.internalStartTraceStep(
        "p1",
        "MailService",
        "send",
        handler,
      );
      const render = registry.internalStartTraceStep(
        "p1",
        "TemplateService",
        "render",
        mail,
      );
      registry.internalEndTraceStep(
        "p1",
        render,
        "TemplateService",
        "render",
        render,
      );
      registry.internalEndTraceStep(
        "p1",
        handler,
        "OrdersController",
        "create",
        handler,
      );
      registry.endTrace("p1", { statusCode: 201 });

      const snapshot = (await registry.pluckSnapshot("p1")) as RequestSnapshot;

      expect(snapshot).toBeDefined();
      expect(snapshot.attributes?.statusCode).toBe(201);
      expect(snapshot.traces).toEqual([
        expect.objectContaining({
          className: "OrdersController",
          methodKey: "create",
          children: [
            expect.objectContaining({
              className: "OrdersService",
              methodKey: "create",
            }),
          ],
        }),
      ]);
      // Only complete nodes reach the wire, and none of them still points
      // back at a parent.
      expect(ongoingNodes(snapshot.traces)).toEqual([]);
      expect(() => JSON.stringify(snapshot)).not.toThrow();
      // The open span and the finished call under it are both left out.
      expect(snapshot.tags).toEqual({
        region: "eu",
        [UNFINISHED_SPANS_TAG]: 2,
      });
      // The tags object the options handed in is shared by every request.
      expect(requestTags).toEqual({ region: "eu" });

      // Its late end changes nothing in what was shipped.
      const shipped = JSON.stringify(snapshot);
      registry.internalEndTraceStep("p1", mail, "MailService", "send", mail);
      expect(JSON.stringify(snapshot)).toBe(shipped);
    }, 10_000);

    it("reports the failure of an operation whose background work outlived it", async () => {
      vi.spyOn(
        (registry as unknown as { logger: Logger }).logger,
        "warn",
      ).mockImplementation(() => {});

      startRequest("p2");
      const handler = registry.internalStartTraceStep(
        "p2",
        "OrdersController",
        "create",
        undefined,
      );
      // The email goes out in the background, then the handler throws.
      registry.internalStartTraceStep("p2", "MailService", "send", handler);
      registry.internalEndTraceStep(
        "p2",
        handler,
        "OrdersController",
        "create",
        handler,
        new Error("payment provider down"),
      );
      registry.endTrace("p2", { statusCode: 500 });

      // The failed request is what the waiting used to cost: its status and
      // its error ride on the snapshot, so they went with it.
      const snapshot = (await registry.pluckSnapshot("p2")) as RequestSnapshot;
      expect(snapshot.attributes?.statusCode).toBe(500);
      expect(snapshot.traces).toEqual([
        expect.objectContaining({
          methodKey: "create",
          error: expect.objectContaining({ message: "payment provider down" }),
        }),
      ]);
      expect(ongoingNodes(snapshot.traces)).toEqual([]);
      expect(snapshot.tags).toEqual({ [UNFINISHED_SPANS_TAG]: 1 });
    }, 10_000);
  });
});
