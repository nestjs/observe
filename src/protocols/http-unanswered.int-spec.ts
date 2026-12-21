import {
  Controller,
  Get,
  INestApplication,
  Logger,
  Module,
  Res,
  Sse,
  Type,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import type { ServerResponse } from "http";
import { connect } from "net";
import { NEVER, startWith } from "rxjs";
import { createObserveModule } from "../observe.module.js";
import { OperationTraceRegistry } from "../services/operation-trace.registry.js";
import { createNodeAdapter, onPlatforms } from "../testing/nest-version.js";
import {
  CollectedSnapshots,
  collectSnapshots,
  listenOnLoopback,
  testObserveOptions,
  waitFor,
  waitForSnapshot,
} from "../testing/observe-harness.js";

/** Lets a test hold a handler open, and learn that it was entered. */
const held = { entered: () => {}, release: () => {} };

const hold = () =>
  new Promise<void>((resolve) => {
    held.release = resolve;
    held.entered();
  });

@Controller("reports")
class ReportsController {
  @Get("export")
  async export() {
    await hold();
    return { ok: true };
  }

  @Get("fails-late")
  async failsLate() {
    await hold();
    throw new Error("too late for anyone to see");
  }

  @Get("download")
  async download(@Res() res: ServerResponse) {
    res.writeHead(200, { "content-type": "text/csv" });
    res.write("id\n");
    await hold();
    res.end();
  }

  @Sse("live")
  live() {
    setImmediate(() => held.entered());
    return NEVER.pipe(startWith({ data: "hello" }));
  }
}

type Platform = "express" | "node";

describe.each<Platform>(onPlatforms(["express", "node"]))(
  "ObserveModule: HTTP requests closed before an answer (%s)",
  (platform) => {
    let app: INestApplication;
    let collected: CollectedSnapshots;
    let port: number;

    beforeAll(async () => {
      const { ObserveModule, ObserveInstrument } = createObserveModule();

      @Module({
        imports: [
          ObserveModule.forRoot({
            ...testObserveOptions(),
            http: { getUserId: (req: any) => req.headers["x-user"] },
          }),
        ],
        controllers: [ReportsController],
      })
      class ReportsModule {}

      app = await NestFactory.create(
        ReportsModule as Type<unknown>,
        platform === "node" ? await createNodeAdapter() : new ExpressAdapter(),
        { instrument: ObserveInstrument, logger: false },
      );
      collected = collectSnapshots(app);
      port = Number(new URL(await listenOnLoopback(app)).port);
    });

    afterAll(async () => {
      await app?.close();
    });

    beforeEach(() => {
      collected.clear();
    });

    const openTraces = () =>
      (
        app.get(OperationTraceRegistry) as unknown as {
          traceSnapshots: Map<string, unknown>;
        }
      ).traceSnapshots.size;

    /** Sends a request, hangs up once its handler runs, then lets it end. */
    async function leave(path: string) {
      const entered = new Promise<void>((resolve) => {
        held.entered = resolve;
      });
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: localhost\r\nX-User: u-1\r\n\r\n`,
      );
      await entered;
      await new Promise((resolve) => setTimeout(resolve, 50));
      socket.destroy();
      await waitFor(
        () => openTraces() === 0,
        2000,
        "the trace to leave the registry",
      );
      held.release();
    }

    it("reports one that was still being worked on as a 499", async () => {
      const warnings = vi.spyOn(Logger.prototype, "warn");

      await leave("/reports/export");

      const snapshot = await waitForSnapshot(
        collected,
        (item) => item.operationId === "/reports/export",
      );
      expect(snapshot.attributes?.statusCode).toBe(499);
      expect(snapshot.attributes?.method).toBe("GET");
      expect(snapshot.userId).toBe("u-1");
      expect(snapshot.duration).toBeGreaterThanOrEqual(45);
      expect(snapshot.error).toBeUndefined();
      // A handler that outlives its caller is expected here, not something
      // the developer forgot to await.
      expect(warnings).not.toHaveBeenCalled();
      warnings.mockRestore();
    });

    it("reports it once, however the handler ends afterwards", async () => {
      await leave("/reports/fails-late");
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(collected.items).toHaveLength(1);
      expect((collected.items[0] as any).attributes?.statusCode).toBe(499);
    });

    it.each(["/reports/download", "/reports/live"])(
      "leaves out %s, whose response had started",
      async (path) => {
        await leave(path);
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(collected.items).toHaveLength(0);
      },
    );

    it("leaves out one that closed before it reached a route", async () => {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.write(
        "POST /reports/export HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{",
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      socket.destroy();
      await waitFor(() => openTraces() === 0, 2000, "the trace to be dropped");
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(collected.items).toHaveLength(0);
    });
  },
);
