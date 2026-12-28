import { ApolloDriver, ApolloDriverConfig } from "@nestjs/apollo";
import { INestApplication, Injectable, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { GraphQLModule, Query, Resolver } from "@nestjs/graphql";
import * as resolversExplorer from "@nestjs/graphql/dist/services/resolvers-explorer.service.js";
import { ExpressAdapter } from "@nestjs/platform-express";
import * as schedule from "@nestjs/schedule";
import * as pg from "pg";
import request from "supertest";
import { ObservedPackages } from "../interfaces/observe-options.interface.js";
import { createObserveModule } from "../observe.module.js";
import {
  captureOutput,
  collectJobSnapshots,
  testObserveOptions,
} from "../testing/observe-harness.js";

// What rspack leaves of the agent's lookup: a stub that throws for any name.
vi.mock("module", async (importOriginal) => {
  const original =
    await importOriginal<Pick<typeof import("module"), "createRequire">>();
  const stub = (name: string) => {
    throw new Error(`Cannot find module '${name}'`);
  };
  return {
    ...original,
    createRequire: (from: string) =>
      from.includes("optional-peer.util")
        ? Object.assign(stub, { resolve: stub })
        : original.createRequire(from),
  };
});

const SCHEDULE_EXPLORER_FILE = "@nestjs/schedule/dist/schedule.explorer.js";

/** Before 12.0.1 the package does not export what is patched, only its file. */
const passedSchedule: ObservedPackages =
  "ScheduleExplorer" in schedule
    ? { "@nestjs/schedule": schedule }
    : {
        "@nestjs/schedule/dist/schedule.explorer": await import(
          SCHEDULE_EXPLORER_FILE
        ),
      };

@Injectable()
class ReportsService {
  @schedule.Interval("reports", 50)
  build() {}
}

@Resolver()
class GreetingResolver {
  #greeting = "hi";

  @Query(() => String)
  greeting() {
    return this.#greeting;
  }
}

async function startApplication(packages?: ObservedPackages) {
  const { ObserveModule, ObserveInstrument } = createObserveModule();

  @Module({
    imports: [
      ObserveModule.forRootAsync({
        useFactory: () => testObserveOptions({ packages }),
      }),
      schedule.ScheduleModule.forRoot(),
      GraphQLModule.forRoot<ApolloDriverConfig>({
        driver: ApolloDriver,
        autoSchemaFile: true,
      }),
    ],
    providers: [ReportsService, GreetingResolver],
  })
  class AppModule {}

  const output = captureOutput();
  try {
    const app = await NestFactory.create(AppModule, new ExpressAdapter(), {
      instrument: ObserveInstrument,
      logger: ["warn"],
    });
    const jobs = collectJobSnapshots(app);
    await app.init();
    return { app, jobs, warnings: output.lines.join("") };
  } finally {
    output.restore();
  }
}

const askGreeting = async (app: INestApplication) => {
  const response = await request(app.getHttpServer())
    .post("/graphql")
    .send({ query: "{ greeting }" });
  return response.body.data?.greeting;
};

/** In this order: what one application passed stays patched for the next. */
describe("ObserveModule: a bundled application", () => {
  let app: INestApplication;

  afterEach(() => app?.close());

  it("says what is lost when it passes nothing", async () => {
    const started = await startApplication();
    app = started.app;

    expect(started.warnings).toContain("ObserveModule.forRoot({ packages })");
    expect(await askGreeting(app)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(started.jobs.items).toEqual([]);
  });

  it("names the file GraphQL needs when it passes only other packages", async () => {
    const started = await startApplication({ pg });
    app = started.app;

    expect(started.warnings).toContain(
      '"@nestjs/graphql/dist/services/resolvers-explorer.service" is not in the "packages"',
    );
    expect(await askGreeting(app)).toBeUndefined();
  });

  it("instruments the packages it passes", async () => {
    const started = await startApplication({
      ...passedSchedule,
      "@nestjs/graphql/dist/services/resolvers-explorer.service":
        resolversExplorer,
    });
    app = started.app;

    expect(started.warnings).toBe("");
    expect(await askGreeting(app)).toBe("hi");
    await vi.waitFor(() => expect(started.jobs.find("reports")).toBeDefined());
  });

  it("warns, and still starts, when it passes the wrong module", async () => {
    const wrong = {};
    const started = await startApplication({
      "@nestjs/microservices": wrong,
      mysql2: wrong,
    });
    app = started.app;

    expect(started.warnings).toContain(
      "RPC operations will not be instrumented",
    );
    expect(started.warnings).toContain(
      '"packages" passes as "mysql2" could not be instrumented',
    );
  });
});
