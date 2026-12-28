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
let slowMs = 0;
/** Made where the application starts, as `observeSwagger` makes its own. */
let numbers: EndpointNumbers;
const asked: Array<{ url?: string; key?: unknown; secret?: unknown }> = [];

const NUMBERS = { calls: 9, failed: 1, average: 4, p95: 8 };
const LIST = {
  hours: 24,
  endpoints: [
    { method: "GET", path: "/api/v1/orders/:id", ...NUMBERS },
    { method: "GET", path: "/api/v1/orders/:id/numbers", ...NUMBERS },
    { method: "GET", path: "/api/v1/files/*path", ...NUMBERS },
    { method: "GET", path: "/reset-password/s3cr3t", ...NUMBERS },
  ],
};
const DETAILS = {
  url: "https://observe.example/orders",
  from: "2026-12-22T12:00:00.000Z",
  series: [{ calls: 9, failed: 1 }],
  statuses: { 200: 8, 500: 1 },
  counted: 9,
};
/**
 * Without the routes that are to be hidden from it, and with one nobody called
 * where a hidden one was.
 */
const DOCUMENT = {
  paths: {
    "/api/v1/orders/{id}": { get: {} },
    "/api/v1/files/{id}": { get: {} },
  },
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

const PLATFORMS = onPlatforms<Platform>(["express", "node", "fastify"]);

const adapterOf = async (platform: Platform) =>
  platform === "node"
    ? createNodeAdapter()
    : platform === "fastify"
      ? new FastifyAdapter()
      : new ExpressAdapter();

/** What `SwaggerModule.setup` does with its options before anything else. */
const setUp = (options: Record<string, unknown>) => options["useGlobalPrefix"];

beforeAll(async () => {
  observe = createServer((req, res) => {
    asked.push({
      url: req.url,
      key: req.headers["x-api-key"],
      secret: req.headers["x-api-secret"],
    });
    setTimeout(() => {
      res.writeHead(refusing ? 403 : 200, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(req.url?.includes("/details?") ? DETAILS : LIST));
    }, slowMs);
  });
  observeUrl = await listenOnLoopback(observe);
});

afterAll(() => new Promise((resolve) => observe.close(resolve)));

describe.each(PLATFORMS)("observeSwagger beside a page on %s", (platform) => {
  let app: INestApplication;
  let snapshots: CollectedSnapshots;

  beforeAll(async () => {
    asked.length = 0;
    numbers = new EndpointNumbers(
      { appKey: "k", appSecret: "s", endpoint: observeUrl },
      DOCUMENT,
    );

    @Module({
      imports: [
        ObserveModule.forRoot(testObserveOptions({ endpoint: observeUrl })),
      ],
      controllers: [OrdersController],
    })
    class AppModule {}

    app = await NestFactory.create(AppModule, await adapterOf(platform), {
      instrument: ObserveInstrument,
      logger: false,
    });
    app.setGlobalPrefix("api");
    app.enableVersioning({ type: VersioningType.URI });
    setUp(
      observeSwagger("docs", app, () => DOCUMENT, { useGlobalPrefix: true }),
    );
    snapshots = collectSnapshots(app);
    await app.listen(0, "127.0.0.1");
  });

  afterAll(() => app?.close());

  const read = (search = "") =>
    request(app.getHttpServer()).get(`/api/docs/observe-numbers.json${search}`);
  const readEndpoint = (key: string) =>
    read(`?endpoint=${encodeURIComponent(key)}`);

  it("serves the numbers of what is documented, asked for with the application's key", async () => {
    const { body, headers } = await read().expect(200);

    expect(body).toEqual({
      hours: 24,
      documents: ["-json", "-yaml"],
      endpoints: { "GET /api/v1/orders/{id}": NUMBERS },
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
    const { body } = await readEndpoint("GET /api/v1/orders/{id}").expect(200);
    expect(body).toEqual(DETAILS);

    for (const undocumented of [
      "GET /admin",
      "GET /api/v1/orders/:id/numbers",
      "GET /api/v1/orders/{id}/numbers",
      "GET /api/v1/files/{id}",
      "GET /api/v1/files/{path}",
      "GET /reset-password/s3cr3t",
    ]) {
      await readEndpoint(undocumented).expect(200, {});
    }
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
});

describe.each(PLATFORMS)(
  "observeSwagger in an application of its own on %s",
  (platform) => {
    let app: INestApplication;
    const source = { appKey: "p", appSecret: "s", name: "Production" };
    const read = () =>
      request(app.getHttpServer()).get("/docs/observe-numbers.json");

    beforeEach(async () => {
      @Module({})
      class DocsModule {}

      app = await NestFactory.create(DocsModule, await adapterOf(platform), {
        logger: false,
      });
    });

    afterEach(async () => {
      slowMs = 0;
      await app.close();
    });

    it("is behind what guards the page, made before that or not", async () => {
      const options = observeSwagger("docs", app, DOCUMENT, undefined, {
        ...source,
        endpoint: observeUrl,
      });
      app.use("/docs", (_: unknown, response: any) => {
        response.statusCode = 401;
        response.end();
      });
      setUp(options);
      await app.listen(0, "127.0.0.1");

      await read().expect(401);
    });

    it("is not there without a page", async () => {
      observeSwagger("docs", app, DOCUMENT, undefined, {
        ...source,
        endpoint: observeUrl,
      });
      await app.listen(0, "127.0.0.1");

      await read().expect(404);
    });

    it("keeps quiet when a request was answered before the numbers were there", async () => {
      slowMs = 300;
      const error = vi.fn();
      app.useLogger({ log() {}, warn() {}, error });
      app.use((_: unknown, response: any, next: () => void) => {
        setTimeout(() => {
          response.statusCode = 503;
          response.end();
        }, 100);
        next();
      });
      setUp(
        observeSwagger("docs", app, DOCUMENT, undefined, {
          ...source,
          endpoint: observeUrl,
        }),
      );
      await app.listen(0, "127.0.0.1");

      await read().expect(503);
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect(error).not.toHaveBeenCalled();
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
    setUp(
      observeSwagger(
        "docs",
        app,
        DOCUMENT,
        {},
        {
          appKey: "p",
          appSecret: "s",
          endpoint: observeUrl,
          name: "Production",
        },
      ),
    );
    await app.listen(0, "127.0.0.1");

    for (const search of ["", "?endpoint=GET%20%2Forders"]) {
      await request(app.getHttpServer())
        .get(`/docs/observe-numbers.json${search}`)
        .expect(200, {});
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
