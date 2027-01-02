import { Logger } from "@nestjs/common";
import { AsyncLocalStorage } from "async_hooks";
import { ObserveAgentSharedBuffer } from "../agent/observe-agent.shared-buffer.js";
import { CustomMetric, JobSnapshot } from "../interfaces/index.js";
import { ObserveModuleOptionsWithDefaults } from "../interfaces/observe-options.interface.js";
import { RequestSnapshot } from "../interfaces/request-snapshot.interface.js";
import {
  CALLER_METADATA_KEY,
  TRACE_REGISTRY_KEY,
} from "../observe.constants.js";
import { setAttributesSafely } from "../protocols/deferred-trace-completion.js";
import { OperationTraceRegistry } from "./operation-trace.registry.js";
import { TracerService } from "./tracer.service.js";
import {
  endOperation,
  OPERATION_GRACE_MS,
  openOperation,
} from "../utils/operation-state.util.js";

/**
 * The public API of the agent - what application code actually calls.
 *
 * Two things matter beyond the obvious. Metrics are registry-backed: calling
 * `counter("orders")` twice must hand back the *same* counter, or every call
 * site accumulates its own total and the reported figure is whichever one
 * flushed last. Trace methods also depend on the async store, and none of them
 * fails for want of one, or of a span in it: whether a handler runs inside an
 * operation the agent traces, and with a span around it, can be down to the
 * transport a client reached it through and how it spelled its request.
 */
describe("TracerService", () => {
  const TRACE_ID_KEY = "traceId";

  let als: AsyncLocalStorage<Map<string, unknown>>;
  let registry: OperationTraceRegistry;
  let upserted: CustomMetric[];
  let jobSnapshots: JobSnapshot[];
  let buffer: ObserveAgentSharedBuffer;
  let tracer: TracerService;

  beforeEach(() => {
    als = new AsyncLocalStorage();
    registry = new OperationTraceRegistry(als as never, false);
    upserted = [];
    jobSnapshots = [];

    buffer = {
      upsertCustomMetric: (metric: CustomMetric) => upserted.push(metric),
      insertJobSnapshot: (snapshot: JobSnapshot) => jobSnapshots.push(snapshot),
    } as unknown as ObserveAgentSharedBuffer;

    tracer = new TracerService(registry, als as never, buffer, {
      traceIdKey: TRACE_ID_KEY,
    } as ObserveModuleOptionsWithDefaults);
  });

  /** Runs `fn` as though inside an instrumented request with one open span. */
  const inTrace = async <T>(
    traceId: string,
    fn: (spanId: string) => Promise<T> | T,
  ): Promise<T> => {
    registry.startTrace(traceId, {
      operationId: "GET /orders",
      protocol: "http",
      attributes: { method: "GET", originalUrl: "/orders" },
      tags: {},
    });
    const spanId = registry.internalStartTraceStep(
      traceId,
      "OrdersController",
      "findAll",
      undefined,
    );
    // The trace was started two lines up, so the step always opens.
    expect(spanId).toBeDefined();

    return als.run(
      new Map<string, unknown>([
        [TRACE_ID_KEY, traceId],
        [CALLER_METADATA_KEY, spanId!],
      ]),
      () => fn(spanId!),
    );
  };

  describe("createSpan", () => {
    it("runs the callback and returns its value", async () => {
      const result = await inTrace("t1", () =>
        tracer.createSpan("work", () => "done"),
      );

      expect(result).toBe("done");
    });

    it("awaits an async callback", async () => {
      const result = await inTrace("t2", () =>
        tracer.createSpan("async work", async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return "eventually";
        }),
      );

      expect(result).toBe("eventually");
    });

    it("records the span on the trace under the caller", async () => {
      await inTrace("t3", async (spanId) => {
        await tracer.createSpan("child work", () => "ok");
        registry.internalEndTraceStep("t3", spanId, "C", "m", spanId);
      });
      registry.endTrace("t3");

      const snapshot = await registry.pluckSnapshot("t3");
      const root = snapshot!.traces[0] as {
        children?: Array<{ name?: string; origin?: string }>;
      };
      expect(root.children?.[0]).toMatchObject({
        name: "child work",
        origin: "manual",
      });
    });

    it("re-throws from the callback", async () => {
      await expect(
        inTrace("t4", () =>
          tracer.createSpan("failing", () => {
            throw new Error("inner boom");
          }),
        ),
      ).rejects.toThrow("inner boom");
    });

    it("hands the callback a delegate that can tag the span", async () => {
      await inTrace("t5", async (spanId) => {
        await tracer.createSpan("tagged", (span) => {
          span.addTags({ orderId: "o-1" });
          return "ok";
        });
        registry.internalEndTraceStep("t5", spanId, "C", "m", spanId);
      });
      registry.endTrace("t5");

      const snapshot = await registry.pluckSnapshot("t5");
      const root = snapshot!.traces[0] as {
        children?: Array<{ tags?: Record<string, unknown> }>;
      };
      expect(root.children?.[0].tags).toMatchObject({ orderId: "o-1" });
    });

    it("still runs the callback outside any async context", async () => {
      // A resolver reached over a transport the agent has no hook on - GraphQL
      // over the subscriptions socket - has no store. The span has nowhere to
      // go; the work inside it must happen all the same.
      const startManualSpan = vi.spyOn(registry, "createManualSpan");

      const result = await tracer.createSpan("orphan", (span) => {
        span.setTag("orderId", "o-1");
        return span.name;
      });

      expect(result).toBe("orphan");
      expect(startManualSpan).not.toHaveBeenCalled();
    });

    it("passes on what the callback throws outside any async context", async () => {
      await expect(
        tracer.createSpan("orphan", () => {
          throw new Error("card declined");
        }),
      ).rejects.toThrow("card declined");
    });
  });

  describe("runJob", () => {
    const job = { queueName: "kafka", name: "orders.created" };

    const nextJobSnapshot = async () => {
      await vi.waitFor(() => expect(jobSnapshots).toHaveLength(1));
      return jobSnapshots[0];
    };

    it("reports the run as a completed job, rooted in a span named after it", async () => {
      const result = await tracer.runJob(job, (span) => {
        span.setTag("partition", 3);
        return "handled";
      });

      expect(result).toBe("handled");
      const snapshot = await nextJobSnapshot();
      expect(snapshot).toMatchObject({
        queueName: "kafka",
        name: "orders.created",
        status: "completed",
        id: expect.any(String),
        traceId: expect.any(String),
      });
      expect(snapshot.traces).toEqual([
        expect.objectContaining({
          name: "orders.created",
          origin: "manual",
          className: "kafka",
          methodKey: "orders.created",
          tags: { partition: 3 },
        }),
      ]);
    });

    it("makes its trace id current inside the callback, a fresh one per run", async () => {
      const first = await tracer.runJob(job, () => tracer.currentTraceId());
      const second = await tracer.runJob(job, () => tracer.currentTraceId());

      expect(first).toEqual(expect.any(String));
      expect(second).not.toBe(first);
      await vi.waitFor(() => expect(jobSnapshots).toHaveLength(2));
      expect(new Set(jobSnapshots.map((s) => s.traceId))).toEqual(
        new Set([first, second]),
      );
    });

    it("reports under the trace id and run id it is given", async () => {
      const current = await tracer.runJob(
        { ...job, id: "offset-42", traceId: "inbound-trace.1" },
        () => tracer.currentTraceId(),
      );

      expect(current).toBe("inbound-trace.1");
      expect(await nextJobSnapshot()).toMatchObject({
        id: "offset-42",
        traceId: "inbound-trace.1",
      });
    });

    it("reports a numeric run id as a string, and mints one in place of a blank id", async () => {
      await tracer.runJob({ ...job, id: 42 }, () => null);
      await tracer.runJob({ ...job, id: "" }, () => null);
      await tracer.runJob({ ...job, id: "  " }, () => null);

      await vi.waitFor(() => expect(jobSnapshots).toHaveLength(3));
      expect(jobSnapshots[0].id).toBe("42");
      for (const blank of jobSnapshots.slice(1)) {
        expect(blank.id).toEqual(expect.any(String));
        expect(blank.id.trim()).not.toBe("");
      }
    });

    it("mints its own trace id in place of a malformed one", async () => {
      await tracer.runJob({ ...job, traceId: "not a trace id" }, () => null);

      const snapshot = await nextJobSnapshot();
      expect(snapshot.traceId).not.toBe("not a trace id");
      expect(snapshot.traceId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    });

    describe("given queue metadata", () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      it("reports when the run was enqueued, how long it waited and its attempts", async () => {
        vi.useFakeTimers({ now: Date.parse("2026-12-04T10:00:05.000Z") });

        await tracer.runJob(
          {
            ...job,
            enqueuedAt: new Date("2026-12-04T10:00:00.000Z"),
            attemptsMade: 2,
            maxAttempts: 3,
          },
          () => null,
        );
        vi.useRealTimers();

        expect(await nextJobSnapshot()).toMatchObject({
          enqueuedAt: "2026-12-04T10:00:00.000Z",
          waitDuration: 5000,
          attemptsMade: 2,
          maxAttempts: 3,
        });
      });

      it("takes enqueuedAt in epoch milliseconds, and never reports a negative wait", async () => {
        const enqueuedAt = Date.now() + 60_000;

        await tracer.runJob({ ...job, enqueuedAt }, () => null);

        expect(await nextJobSnapshot()).toMatchObject({
          enqueuedAt: new Date(enqueuedAt).toISOString(),
          waitDuration: 0,
        });
      });

      it.each([
        ["an invalid date", new Date("not a date"), -1, 0],
        ["a non-finite timestamp", Number.NaN, 1.5, Number.POSITIVE_INFINITY],
        ["a string", "2026-12-04" as never, "1" as never, "3" as never],
      ])(
        "leaves out what does not fit - %s - and still runs",
        async (_, enqueuedAt, attemptsMade, maxAttempts) => {
          await expect(
            tracer.runJob(
              { ...job, enqueuedAt, attemptsMade, maxAttempts },
              () => "ran",
            ),
          ).resolves.toBe("ran");

          const snapshot = await nextJobSnapshot();
          expect(snapshot.status).toBe("completed");
          expect(snapshot).not.toHaveProperty("enqueuedAt");
          expect(snapshot).not.toHaveProperty("waitDuration");
          expect(snapshot).not.toHaveProperty("attemptsMade");
          expect(snapshot).not.toHaveProperty("maxAttempts");
        },
      );

      it("reports a first attempt as 0 attempts made", async () => {
        await tracer.runJob(
          { ...job, attemptsMade: 0, maxAttempts: 1 },
          () => null,
        );

        expect(await nextJobSnapshot()).toMatchObject({
          attemptsMade: 0,
          maxAttempts: 1,
        });
      });
    });

    it("re-throws the callback's error unchanged and reports the run failed", async () => {
      const failure = new Error("consumer boom");

      await expect(
        tracer.runJob(job, async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);

      const snapshot = await nextJobSnapshot();
      expect(snapshot.status).toBe("failed");
      expect(snapshot.error).toMatchObject({ message: "consumer boom" });
    });

    it("re-throws a synchronous throw unchanged and reports the run failed", async () => {
      const failure = new Error("consumer boom");

      await expect(
        tracer.runJob(job, () => {
          throw failure;
        }),
      ).rejects.toBe(failure);

      expect((await nextJobSnapshot()).status).toBe("failed");
    });

    it("leaves a run matched by jobs.ignore unreported, and still runs it", async () => {
      const ignore = vi.fn(() => true);
      const ignoring = new TracerService(registry, als as never, buffer, {
        traceIdKey: TRACE_ID_KEY,
        jobs: { ignore },
      } as unknown as ObserveModuleOptionsWithDefaults);

      await expect(
        ignoring.runJob({ ...job, id: "m-1" }, () => "ran"),
      ).resolves.toBe("ran");

      expect(ignore).toHaveBeenCalledWith({
        queueName: "kafka",
        name: "orders.created",
        id: "m-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(jobSnapshots).toEqual([]);
    });

    it("opens a child span, not a job, inside a recorded operation", async () => {
      await inTrace("nested", async (spanId) => {
        await tracer.runJob(job, () => "ok");
        registry.internalEndTraceStep(
          "nested",
          spanId,
          "OrdersController",
          "findAll",
          spanId,
        );
      });
      registry.endTrace("nested");

      const snapshot = await registry.pluckSnapshot("nested");
      expect(snapshot!.traces[0].children).toEqual([
        expect.objectContaining({ name: "orders.created", origin: "manual" }),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(jobSnapshots).toEqual([]);
    });

    it("records a job of its own, under the old trace id, once that operation has shipped", async () => {
      // A timer set inside a request keeps the request's context after the
      // request's trace has been handed off.
      let fired!: Promise<string>;
      await inTrace("shipped", (spanId) => {
        fired = new Promise((resolve) =>
          setTimeout(() => resolve(tracer.runJob(job, () => "late")), 50),
        );
        registry.internalEndTraceStep(
          "shipped",
          spanId,
          "OrdersController",
          "findAll",
          spanId,
        );
      });
      registry.endTrace("shipped");
      await registry.pluckSnapshot("shipped");
      expect(registry.hasTrace("shipped")).toBe(false);

      await expect(fired).resolves.toBe("late");
      const snapshot = await nextJobSnapshot();
      expect(snapshot.traceId).toBe("shipped");
      expect(snapshot.traces).toEqual([
        expect.objectContaining({ name: "orders.created", className: "kafka" }),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(jobSnapshots).toHaveLength(1);
    });

    it("records a job of its own inside an operation that is not recorded", async () => {
      await als.run(new Map([[TRACE_ID_KEY, "sampled-out"]]), () =>
        tracer.runJob(job, () => null),
      );

      expect(await nextJobSnapshot()).toMatchObject({
        name: "orders.created",
        traceId: "sampled-out",
      });
    });

    it("cuts a long name to 255 characters, counted as the collector counts them", async () => {
      await tracer.runJob({ ...job, name: "😀".repeat(300) }, () => null);

      const snapshot = await nextJobSnapshot();
      expect(Array.from(snapshot.name)).toHaveLength(255);
      expect(Array.from(snapshot.traces[0].methodKey)).toHaveLength(255);
    });

    it("runs the callback with a detached span when the agent is disabled", async () => {
      const disabled = new TracerService(registry, als as never, buffer, {
        traceIdKey: TRACE_ID_KEY,
        enabled: false,
      } as ObserveModuleOptionsWithDefaults);

      const spanId = await disabled.runJob(job, (span) => span.id);

      expect(spanId).toBe("");
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(jobSnapshots).toEqual([]);
    });

    describe("given an unusable queue name or name", () => {
      let warn: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      });

      afterEach(() => {
        warn.mockRestore();
      });

      it.each([
        ["a blank name", { ...job, name: "  " }],
        ["a non-string name", { ...job, name: 42 as never }],
        ["a missing queue name", { name: "orders" } as never],
      ])("runs the callback untraced given %s", async (_, given) => {
        await expect(tracer.runJob(given, () => "ran")).resolves.toBe("ran");

        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(jobSnapshots).toEqual([]);
      });

      it("says so once, not on every run", async () => {
        await tracer.runJob({ ...job, name: 42 as never }, () => null);
        await tracer.runJob({ ...job, queueName: "" }, () => null);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "runJob ran a job untraced, given a value of type number",
          ),
        );
      });

      it("says nothing when the agent is disabled", async () => {
        const disabled = new TracerService(registry, als as never, buffer, {
          traceIdKey: TRACE_ID_KEY,
          enabled: false,
        } as ObserveModuleOptionsWithDefaults);

        await disabled.runJob({ ...job, name: "" }, () => null);

        expect(warn).not.toHaveBeenCalled();
      });
    });
  });

  describe("currentTraceId", () => {
    it("returns the trace id in scope", async () => {
      const traceId = await inTrace("id1", () => tracer.currentTraceId());

      expect(traceId).toBe("id1");
    });

    it("returns null outside any async context", () => {
      // Reading the id to forward downstream is exactly the kind of call that
      // may legitimately happen outside a traced context, so this must not
      // throw the way the other accessors do.
      expect(tracer.currentTraceId()).toBeNull();
    });

    it("returns null when the store exists but carries no trace id", () => {
      expect(als.run(new Map(), () => tracer.currentTraceId())).toBeNull();
    });

    it("returns null in a store whose operation ended past the grace period", () => {
      // A flush interval a request armed lazily, firing long after the
      // request was answered: the id must not label what it does.
      const store = new Map<string, unknown>([["traceId", "finished"]]);
      const operation = openOperation(store);

      expect(als.run(store, () => tracer.currentTraceId())).toBe("finished");
      endOperation(operation);
      expect(als.run(store, () => tracer.currentTraceId())).toBe("finished");
      operation.endedAt = performance.now() - OPERATION_GRACE_MS - 1;
      expect(als.run(store, () => tracer.currentTraceId())).toBeNull();
    });
  });

  describe("setAttribute and getAttribute", () => {
    it("takes any key when the store is not typed", () => {
      als.run(new Map(), () => {
        tracer.setAttribute("userId", "42");
        tracer.setAttribute("flags.betaCheckout", true);

        expect(tracer.getAttribute("userId")).toBe("42");
        expect(tracer.getAttribute("flags.betaCheckout")).toBe(true);
        expectTypeOf(tracer.getAttribute("userId")).toEqualTypeOf<unknown>();
      });
    });

    it("checks keys and values against a store declared as an interface", () => {
      interface RequestStore {
        userId: number;
        flags: { betaCheckout: boolean };
      }
      const typedTracer = new TracerService<RequestStore>(
        registry,
        als as never,
        {} as ObserveAgentSharedBuffer,
        { traceIdKey: TRACE_ID_KEY } as ObserveModuleOptionsWithDefaults,
      );

      als.run(new Map(), () => {
        // @ts-expect-error the store says userId is a number
        typedTracer.setAttribute("userId", "7");
        // @ts-expect-error the store has no such key
        typedTracer.setAttribute("tenantId", "acme");
        typedTracer.setAttribute("userId", 7);
        typedTracer.setAttribute("flags.betaCheckout", true);

        expect(typedTracer.getAttribute("userId")).toBe(7);
        expectTypeOf(typedTracer.getAttribute("userId")).toEqualTypeOf<
          number | undefined
        >();
      });
    });

    // A span runs in a copy of its caller's store. What a guard, a service or
    // a span's callback sets is for the rest of the operation, as it is in
    // one that is not recorded and makes no copy.
    it("keeps an attribute set inside a span once the span has ended", async () => {
      await inTrace("t1", async () => {
        await tracer.createSpan("resolve tenant", () => {
          tracer.setAttribute("tenantId", "acme");
        });

        expect(tracer.getAttribute("tenantId")).toBe("acme");
      });
    });

    it("keeps it when the operation is not recorded", async () => {
      await als.run(new Map([[TRACE_ID_KEY, "sampled-out"]]), async () => {
        await tracer.createSpan("resolve tenant", () => {
          tracer.setAttribute("tenantId", "acme");
        });

        expect(tracer.getAttribute("tenantId")).toBe("acme");
      });
    });

    it("shows a span an attribute set after the span began", async () => {
      await inTrace("t1", async () => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const read = tracer.createSpan("read later", async () => {
          await released;
          return tracer.getAttribute("tenantId");
        });

        tracer.setAttribute("tenantId", "acme");
        release();

        expect(await read).toBe("acme");
      });
    });

    it("reads what the store holds until an attribute is set over it", async () => {
      await inTrace("t1", async () => {
        // Where the `setAttributes` options write, before any span.
        als.getStore()!.set("plan", "free");
        expect(tracer.getAttribute("plan")).toBe("free");
        expect(tracer.getAttribute(TRACE_ID_KEY)).toBe("t1");

        await tracer.createSpan("upgrade", () => {
          tracer.setAttribute("plan", undefined);
        });

        expect(tracer.getAttribute("plan")).toBeUndefined();
      });
    });

    it("returns a `setAttributes` option's value written after the attribute", async () => {
      await inTrace("t1", async () => {
        tracer.setAttribute("tenantId", "acme");

        // As `graphql.setAttributes` runs: once middleware has, and in
        // whatever span the operation starts in.
        await tracer.createSpan("execute", () => {
          setAttributesSafely(
            () => ({ tenantId: "globex" }),
            [],
            null,
            als.getStore()!,
            new Logger(),
            "graphql",
            TRACE_ID_KEY,
          );
        });

        expect(tracer.getAttribute("tenantId")).toBe("globex");
      });
    });

    // The store is the application's to read and write as well.
    it("returns what the application wrote into the store after the attribute", async () => {
      await inTrace("t1", async () => {
        await tracer.createSpan("resolve tenant", () => {
          tracer.setAttribute("tenantId", "acme");
        });
        als.getStore()!.set("tenantId", "globex");

        expect(tracer.getAttribute("tenantId")).toBe("globex");
      });
    });

    it("leaves an attribute set inside a span in the store it was copied from", async () => {
      await inTrace("t1", async () => {
        const store = als.getStore()!;
        const before = [...store.keys()];

        await tracer.createSpan("resolve tenant", () => {
          tracer.setAttribute("tenantId", "acme");
        });

        expect(store.get("tenantId")).toBe("acme");
        // Nothing of the agent's own beside it.
        expect([...store.keys()]).toEqual([...before, "tenantId"]);
      });
    });

    it("sets nothing and reads nothing outside any async context", () => {
      // As for a request context that holds no such attribute: there is
      // none to hold it.
      expect(() => tracer.setAttribute("userId", "42")).not.toThrow();
      expect(tracer.getAttribute("userId")).toBeUndefined();
    });
  });

  describe("setOperationId", () => {
    it("renames the active request using the configured trace id key", async () => {
      const customKeyTracer = new TracerService(
        registry,
        als as never,
        {} as ObserveAgentSharedBuffer,
        { traceIdKey: "requestId" } as ObserveModuleOptionsWithDefaults,
      );
      await inTrace("custom-key", async (spanId) => {
        await als.run(new Map([["requestId", "custom-key"]]), async () => {
          await Promise.resolve();
          customKeyTracer.setOperationId("/rpc/orders.list");
        });
        registry.internalEndTraceStep(
          "custom-key",
          spanId,
          "OrdersController",
          "findAll",
          spanId,
        );
      });
      registry.endTrace("custom-key");

      expect(await registry.pluckSnapshot("custom-key")).toMatchObject({
        operationId: "/rpc/orders.list",
      });
    });

    it("prefers the internal registry key over the reported trace id", async () => {
      await inTrace("reported", async (reportedSpan) => {
        await inTrace("internal", (internalSpan) => {
          als.getStore()!.set(TRACE_REGISTRY_KEY, "internal");
          als.getStore()!.set(TRACE_ID_KEY, "reported");
          tracer.setOperationId("/rpc/orders.list");
          registry.internalEndTraceStep(
            "internal",
            internalSpan,
            "OrdersController",
            "findAll",
            internalSpan,
          );
        });
        registry.internalEndTraceStep(
          "reported",
          reportedSpan,
          "OrdersController",
          "findAll",
          reportedSpan,
        );
      });
      registry.endTrace("internal");
      registry.endTrace("reported");

      expect(await registry.pluckSnapshot("internal")).toMatchObject({
        operationId: "/rpc/orders.list",
      });
      expect(await registry.pluckSnapshot("reported")).toMatchObject({
        operationId: "GET /orders",
      });
    });

    it("is a no-op outside any async context", () => {
      const setOperationId = vi.spyOn(registry, "setOperationId");

      expect(() => tracer.setOperationId("/rpc/orders.list")).not.toThrow();
      expect(setOperationId).not.toHaveBeenCalled();
    });

    it.each([undefined, 42])(
      "is a no-op when the trace id is %s",
      (traceId) => {
        const setOperationId = vi.spyOn(registry, "setOperationId");

        als.run(new Map([[TRACE_ID_KEY, traceId]]), () => {
          expect(() => tracer.setOperationId("/rpc/orders.list")).not.toThrow();
        });
        expect(setOperationId).not.toHaveBeenCalled();
      },
    );

    it("is a no-op for an unsampled request", () => {
      als.run(new Map([[TRACE_ID_KEY, "unsampled"]]), () => {
        expect(() => tracer.setOperationId("/rpc/orders.list")).not.toThrow();
      });

      expect(registry.hasTrace("unsampled")).toBe(false);
    });

    /** The operation id `name` leaves on a request named "GET /orders". */
    const reportedAfter = async (name: unknown) => {
      await inTrace("named", (spanId) => {
        tracer.setOperationId(name as string);
        registry.internalEndTraceStep(
          "named",
          spanId,
          "OrdersController",
          "findAll",
          spanId,
        );
      });
      registry.endTrace("named");
      const snapshot = await registry.pluckSnapshot("named");
      return (snapshot as RequestSnapshot).operationId;
    };

    it("trims the name", async () => {
      expect(await reportedAfter("  /rpc/orders.list\n")).toBe(
        "/rpc/orders.list",
      );
    });

    it("cuts a long name to 255 characters, counted as the collector counts them", async () => {
      const reported = await reportedAfter(`/rpc/${"😀".repeat(300)}`);

      expect(Array.from(reported!)).toHaveLength(255);
      // Cut between characters, never inside a surrogate pair.
      expect(reported!.endsWith("😀")).toBe(true);
    });

    describe("given something other than a non-blank string", () => {
      let warn: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      });

      afterEach(() => {
        warn.mockRestore();
      });

      // Typed as a string, but often read off a request body: a number would
      // have the collector refuse the batch, a blank name would drop the
      // request.
      it.each([
        ["an empty string", ""],
        ["a blank string", "  "],
        ["a number", 42],
        ["an object", { method: "orders.list" }],
        ["null", null],
        ["undefined", undefined],
      ])("ignores %s and keeps the route", async (_, name) => {
        expect(await reportedAfter(name)).toBe("GET /orders");
      });

      it("says so once, not on every request", () => {
        als.run(new Map([[TRACE_ID_KEY, "named"]]), () => {
          tracer.setOperationId(42 as never);
          tracer.setOperationId("");
        });

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "setOperationId ignored a value of type number",
          ),
        );
      });
    });
  });

  describe("activeSpan", () => {
    it("returns a delegate for the span in scope", async () => {
      const span = await inTrace("a1", () => tracer.activeSpan());

      expect(span).toBeDefined();
      expect(() => span.addTags({ any: "thing" })).not.toThrow();
    });

    it("writes tags through onto the real span", async () => {
      await inTrace("a2", async (spanId) => {
        const span = await tracer.activeSpan();
        span.addTags({ tenant: "acme" });
        registry.internalEndTraceStep("a2", spanId, "C", "m", spanId);
      });
      registry.endTrace("a2");

      const snapshot = await registry.pluckSnapshot("a2");
      // The delegate holds a reference to the span's own tag object; a copy
      // would silently discard everything the caller set.
      expect((snapshot!.traces[0] as { tags?: unknown }).tags).toMatchObject({
        tenant: "acme",
      });
    });

    it("hands back a detached delegate when the trace is open but no span is active", async () => {
      // The resolvers of a GraphQL document the agent could not label - one
      // that opens with a fragment: the transport's trace is there, and no
      // span in it is the caller's. How the document is spelled is the
      // client's choice.
      registry.startTrace(
        "registry-key-a3",
        {
          operationId: "GET /orders",
          protocol: "http",
          attributes: { method: "GET", originalUrl: "/orders" },
          tags: {},
        },
        "public-a3",
      );
      const store = new Map<string, unknown>([
        [TRACE_ID_KEY, "public-a3"],
        [TRACE_REGISTRY_KEY, "registry-key-a3"],
      ]);

      const span = await als.run(store, () => tracer.activeSpan());

      expect(span.id).toBe("");
      expect(() => span.setTag("tenant", "acme")).not.toThrow();
    });

    it("hands back a detached delegate when the operation is not recorded", async () => {
      // An ignored or sampled-out operation: the id is in the store for log
      // correlation, but no trace was ever opened under it.
      const span = await als.run(new Map([[TRACE_ID_KEY, "unrecorded"]]), () =>
        tracer.activeSpan(),
      );

      expect(() => span.setTag("tenant", "acme")).not.toThrow();
      expect(registry.hasTrace("unrecorded")).toBe(false);
    });

    it("hands back a detached delegate outside any async context", async () => {
      const span = await tracer.activeSpan();

      expect(span.id).toBe("");
      expect(() => span.setTag("tenant", "acme")).not.toThrow();
    });
  });

  describe("captureError", () => {
    it("attaches the error and tags to the active span", async () => {
      await inTrace("c1", async (spanId) => {
        await tracer.captureError(new Error("captured"), { orderId: "o-2" });
        registry.internalEndTraceStep("c1", spanId, "C", "m", spanId);
      });
      registry.endTrace("c1");

      const snapshot = await registry.pluckSnapshot("c1");
      const root = snapshot!.traces[0] as {
        error?: { message: string };
        tags?: Record<string, unknown>;
      };
      expect(root.error).toMatchObject({ message: "captured" });
      expect(root.tags).toMatchObject({ orderId: "o-2" });
    });

    it("hands nothing to the registry when the agent is disabled", async () => {
      // A disabled agent opens no trace for the request, and the registry
      // warns about every error it is given without one.
      const disabled = new TracerService(
        registry,
        als as never,
        {} as ObserveAgentSharedBuffer,
        {
          traceIdKey: TRACE_ID_KEY,
          enabled: false,
        } as ObserveModuleOptionsWithDefaults,
      );
      const captureError = vi.spyOn(registry, "captureError");

      await als.run(new Map([[TRACE_ID_KEY, "untraced"]]), () =>
        disabled.captureError(new Error("x")),
      );

      expect(captureError).not.toHaveBeenCalled();
    });

    it("names the trace id, not the registry key, when it cannot capture", async () => {
      const warn = vi
        .spyOn((registry as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);
      // An execution kept under a key of its own and not recorded - ignored
      // or sampled out - so nothing is registered under the key.
      const store = new Map<string, unknown>([
        [TRACE_ID_KEY, "public-c2"],
        [TRACE_REGISTRY_KEY, "registry-key-c2"],
      ]);

      await als.run(store, () => tracer.captureError(new Error("x")));

      expect(warn).toHaveBeenCalledWith(
        'No request snapshot found for traceId: "public-c2". Cannot capture error.',
      );
    });

    it("records nothing outside any async context, without failing the caller, and says so once", async () => {
      // A gateway handler behind an interceptor ran without the message's
      // store: one that reported a handled error answered with Nest's
      // exception instead of its fallback, and one that did not await the
      // call ended the process.
      const captureError = vi.spyOn(registry, "captureError");
      const warn = vi
        .spyOn((tracer as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);

      await expect(
        tracer.captureError(new Error("x")),
      ).resolves.toBeUndefined();
      await expect(
        tracer.captureError(new Error("y")),
      ).resolves.toBeUndefined();

      expect(captureError).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("outside an async context"),
      );
    });

    it("does not fail the caller when recording the error fails, and says so once", async () => {
      // Reporting an error must not raise one: a handler that captures a
      // failure and then answers with a fallback answered 500 instead, and
      // one that did not await the call took the process down.
      vi.spyOn(registry, "captureError").mockImplementation(() => {
        throw new TypeError("Cannot convert object to primitive value");
      });
      const warn = vi
        .spyOn((tracer as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);

      await inTrace("c3", async () => {
        await expect(
          tracer.captureError(new Error("x")),
        ).resolves.toBeUndefined();
        await expect(
          tracer.captureError(new Error("y")),
        ).resolves.toBeUndefined();
      });

      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Cannot convert object to primitive value"),
      );
    });
  });

  describe("metric registry", () => {
    it("returns the same counter for the same name", () => {
      const first = tracer.counter("orders");
      first.increment(5);

      const second = tracer.counter("orders");

      // Two instances would each hold their own total and the reported figure
      // would be whichever flushed last.
      expect(second).toBe(first);
      expect(second.getValue()).toBe(5);
    });

    it("returns the same gauge for the same name", () => {
      const first = tracer.gauge("in_flight");
      first.increment(3);

      expect(tracer.gauge("in_flight")).toBe(first);
      expect(tracer.gauge("in_flight").getValue()).toBe(3);
    });

    it("returns the same summary for the same name", () => {
      const first = tracer.summary("latency");
      first.observe(10);

      expect(tracer.summary("latency")).toBe(first);
      expect(tracer.summary("latency").observations.default).toBe(1);
    });

    it("keeps metrics of different names apart", () => {
      tracer.counter("a").increment(1);
      tracer.counter("b").increment(2);

      expect(tracer.counter("a").getValue()).toBe(1);
      expect(tracer.counter("b").getValue()).toBe(2);
    });

    it("does not confuse a counter with a gauge of the same name", () => {
      const counter = tracer.counter("shared_name");
      const gauge = tracer.gauge("shared_name");

      // Separate registries per type: they encode differently and merge
      // differently on the backend.
      expect(gauge).not.toBe(counter);
      expect(counter.type).toBe("counter");
      expect(gauge.type).toBe("gauge");
    });

    it("updates the description of an existing metric", () => {
      tracer.counter("orders");

      const updated = tracer.counter("orders", {
        description: "Orders placed",
      });

      // A later call site adding documentation should not be ignored, nor
      // should it reset the running total.
      expect(updated.description).toBe("Orders placed");
    });

    it("applies an initial value only while the metric is still at zero", () => {
      const counter = tracer.counter("visits");
      counter.increment(7);

      const reused = tracer.counter("visits", { initialValue: 100 });

      // Retroactively seeding a counter that has already counted would discard
      // real measurements.
      expect(reused.getValue()).toBe(7);
    });

    it("seeds a metric still at zero and keeps counting from there", () => {
      tracer.counter("visits");
      tracer.gauge("queued");

      const counter = tracer.counter("visits", { initialValue: 5 });
      const gauge = tracer.gauge("queued", { initialValue: 5 });
      counter.increment();
      gauge.increment();

      expect(counter.getValue()).toBe(6);
      expect(gauge.getValue()).toBe(6);
    });

    it("ignores a seed that is not a finite number, as a new metric does", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      tracer.counter("imported");
      tracer.gauge("pending");
      tracer.gauge("ratio");

      // Computed from the application's data: a division by a zero total, a
      // field of a request body that is text at run time.
      const counter = tracer.counter("imported", { initialValue: Infinity });
      const gauge = tracer.gauge("pending", { initialValue: Number.NaN });
      const typed = tracer.gauge("ratio", {
        initialValue: "5" as unknown as number,
      });
      counter.increment();
      gauge.increment();
      typed.increment();

      expect(counter.getValue()).toBe(1);
      expect(gauge.getValue()).toBe(1);
      expect(typed.getValue()).toBe(1);
      expect(warn).toHaveBeenCalledTimes(3);
    });

    it("returns a labelled metric again when given an initial value", () => {
      const options = { labels: ["route" as const], initialValue: 0 };
      tracer.counter("hits", options).increment({ route: "/a" });
      tracer.gauge("open", options).increment({ route: "/a" });

      tracer.counter("hits", options).increment({ route: "/a" });
      tracer.gauge("open", options).increment({ route: "/a" });

      expect(tracer.counter("hits", options).getValue({ route: "/a" })).toBe(2);
      expect(tracer.gauge("open", options).getValue({ route: "/a" })).toBe(2);
    });

    it("updates a gauge's kind on a later call", () => {
      tracer.gauge("cpu");

      expect(tracer.gauge("cpu", { kind: "peak" }).kind).toBe("peak");
    });
  });

  describe("buffering", () => {
    it("pushes a counter to the buffer when it changes", () => {
      tracer.counter("orders").increment();

      // The flush loop reads the buffer; a metric that never announced itself
      // is a metric that never leaves the process.
      expect(upserted.map((metric) => metric.name)).toContain("orders");
    });

    it("pushes a gauge to the buffer when it changes", () => {
      tracer.gauge("in_flight").increment();
      tracer.gauge("in_flight").decrement();
      tracer.gauge("in_flight").setValue(4);

      expect(
        upserted.filter((metric) => metric.name === "in_flight"),
      ).toHaveLength(3);
    });

    it("pushes a summary to the buffer when it observes", () => {
      tracer.summary("latency").observe(12);

      expect(upserted.map((metric) => metric.name)).toContain("latency");
    });

    it("does not push on mere retrieval", () => {
      tracer.counter("quiet");
      tracer.counter("quiet");

      // Registering a metric is not an event; only a change is.
      expect(upserted).toEqual([]);
    });

    it("reports at most 1,000 metrics, counters, gauges and summaries together", () => {
      const warn = vi
        .spyOn((tracer as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);

      // Named after something a client sent: each new name was kept for the
      // life of the process and put a `custom` entry of its own in the batch,
      // which the collector refuses whole past 5,000.
      for (let index = 0; index < 400; index++) {
        tracer.counter(`imported.${index}`).increment();
        tracer.gauge(`queued.${index}`).increment();
        tracer.summary(`took.${index}`).observe(index);
      }

      const names = new Set(upserted.map((metric) => metric.name));
      expect(names.size).toBe(1_000);
      expect(names.has("imported.333")).toBe(true);
      expect(names.has("took.333")).toBe(false);
      expect(warn).toHaveBeenCalledOnce();

      // One the registry already holds keeps working past the limit.
      tracer.counter("imported.0").increment();
      expect(tracer.counter("imported.0").getValue()).toBe(2);
      // One it refused is still a metric the caller can use, just not one
      // that is reported.
      const refused = tracer.counter("imported.after");
      expect(() => refused.increment()).not.toThrow();
      expect(upserted.map((metric) => metric.name)).not.toContain(
        "imported.after",
      );
    });

    it("keeps pushing after a metric is re-retrieved", () => {
      tracer.counter("orders").increment();
      tracer.counter("orders").increment();

      // The change handler is attached once at creation; re-fetching must not
      // return an instance whose handler was lost.
      expect(
        upserted.filter((metric) => metric.name === "orders"),
      ).toHaveLength(2);
    });
  });
});
