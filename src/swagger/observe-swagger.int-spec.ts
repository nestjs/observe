import { createServer, type Server } from "node:http";
import {
  Controller,
  Get,
  type INestApplication,
  Logger,
  Module,
  VersioningType,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import request from "supertest";
import { createObserveModule } from "../observe.module.js";
import { createNodeAdapter, onPlatforms } from "../testing/nest-version.js";
import {
  type CollectedSnapshots,
  collectSnapshots,
  listenOnLoopback,
  testObserveOptions,
  waitForSnapshot,
} from "../testing/observe-harness.js";
import { EndpointNumbers } from "./endpoint-numbers.js";
import { observeSwagger } from "./observe-swagger.js";

/** NestJS Observe, as far as this reads it. */
let observe: Server;
let observeUrl: string;
let refusing = false;
/** Made where the application starts, as `observeSwagger` makes its own. */
let numbers: EndpointNumbers;
const asked: Array<{ url?: string; key?: unknown; secret?: unknown }> = [];

const LIST = {
  hours: 24,
  endpoints: [
    {
      method: "GET",
      path: "/api/v1/orders/:id",
      calls: 9,
      failed: 1,
      average: 4,
      p95: 8,
    },
  ],
};
const DETAILS = {
  url: "https://observe.example/orders",
  series: [{ calls: 9, failed: 1 }],
  statuses: { 200: 8, 500: 1 },
  counted: 9,
};

const { ObserveModule, ObserveInstrument } = createObserveModule({
  attachTraceIdToLogs: false,
});

@Controller({ path: "orders", version: "1" })
class OrdersController {
  @Get(":id")
  order() {
    return { ok: true };
  }

  /** What a guarded page would do: ask from inside of a request's trace. */
  @Get(":id/numbers")
  async numbers() {
    await numbers.list();
    await fetch(`${observeUrl}/the-applications-own`);
    return { ok: true };
  }
}

type Platform = "express" | "node" | "fastify";

beforeAll(async () => {
  observe = createServer((req, res) => {
    asked.push({
      url: req.url,
      key: req.headers["x-api-key"],
      secret: req.headers["x-api-secret"],
    });
    res.writeHead(refusing ? 403 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url?.includes("/details?") ? DETAILS : LIST));
  });
  observeUrl = await listenOnLoopback(observe);
});

afterAll(() => new Promise((resolve) => observe.close(resolve)));

describe.each<Platform>(onPlatforms(["express", "node", "fastify"]))(
  "observeSwagger beside a page on %s",
  (platform) => {
    let app: INestApplication;
    let snapshots: CollectedSnapshots;

    beforeAll(async () => {
      asked.length = 0;
      numbers = new EndpointNumbers({
        appKey: "k",
        appSecret: "s",
        endpoint: observeUrl,
      });

      @Module({
        imports: [
          ObserveModule.forRoot(testObserveOptions({ endpoint: observeUrl })),
        ],
        controllers: [OrdersController],
      })
      class AppModule {}

      app = await NestFactory.create(
        AppModule,
        platform === "node"
          ? await createNodeAdapter()
          : platform === "fastify"
            ? new FastifyAdapter()
            : new ExpressAdapter(),
        { instrument: ObserveInstrument, logger: false },
      );
      app.setGlobalPrefix("api");
      app.enableVersioning({ type: VersioningType.URI });
      observeSwagger("docs", app, { useGlobalPrefix: true });
      snapshots = collectSnapshots(app);
      await app.listen(0, "127.0.0.1");
    });

    afterAll(() => app?.close());

    const read = (search = "") =>
      request(app.getHttpServer()).get(
        `/api/docs/observe-numbers.json${search}`,
      );

    it("serves the application's numbers, asked for with its key", async () => {
      const { body, headers } = await read().expect(200);

      expect(body).toEqual({
        hours: 24,
        prefix: "/api",
        endpoints: {
          "GET /api/v1/orders/{}": { calls: 9, failed: 1, average: 4, p95: 8 },
        },
      });
      expect(headers["cache-control"]).toBe("no-store");
      expect(asked).toEqual([
        {
          url: "/applications/endpoints",
          key: "test-app-key",
          secret: "test-app-secret",
        },
      ]);
    });

    it("serves the rest of one that is in them, and of no other", async () => {
      const { body } = await read(
        `?endpoint=${encodeURIComponent("GET /api/v1/orders/{}")}`,
      ).expect(200);
      expect(body).toEqual(DETAILS);

      await read("?endpoint=GET%20%2Fadmin").expect(200, {});
      expect(asked.at(-1)?.url).toBe(
        "/applications/endpoints/details?method=GET&path=%2Fapi%2Fv1%2Forders%2F%3Aid",
      );
    });

    it("is no part of what the application reports", async () => {
      await read().expect(200);
      await request(app.getHttpServer())
        .get("/api/v1/orders/1/numbers")
        .expect(200);

      const snapshot = await waitForSnapshot(snapshots, ({ operationId }) =>
        Boolean(operationId?.endsWith("/numbers")),
      );

      expect(snapshots.items).toHaveLength(1);
      const calls = JSON.stringify(snapshot.traces);
      expect(calls).toContain("the-applications-own");
      expect(calls).not.toContain("applications/endpoints");
    });
  },
);

it("a key that may not read them is said once, and the page gets nothing", async () => {
  const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
  // Which Nest does for a provider it is asked for and does not have.
  const exit = vi.spyOn(process, "exit");
  refusing = true;

  @Module({})
  class DocsModule {}

  const app = await NestFactory.create(DocsModule, { logger: false });
  try {
    // Of another application, on one without ObserveModule.
    observeSwagger(
      "docs",
      app,
      {},
      { appKey: "p", appSecret: "s", endpoint: observeUrl, name: "Production" },
    );
    await app.listen(0, "127.0.0.1");

    for (const search of ["", "?endpoint=GET%20%2Forders"]) {
      const { body } = await request(app.getHttpServer())
        .get(`/docs/observe-numbers.json${search}`)
        .expect(200);
      expect(body.endpoints).toBeUndefined();
    }

    expect(exit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("the API key may not read them"),
    );
  } finally {
    refusing = false;
    warn.mockRestore();
    exit.mockRestore();
    await app.close();
  }
});
