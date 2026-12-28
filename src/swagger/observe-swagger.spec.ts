import { type INestApplication, Logger } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { ObserveOptions } from "../interfaces/observe-options.interface.js";
import {
  DownloadUrl,
  EndpointNumbersPlugin,
} from "./endpoint-numbers.plugin.js";
import { recordOptionsOfApplication } from "../utils/options-of-application.util.js";
import { observeSwagger } from "./observe-swagger.js";

const CREDENTIALS = { appKey: "key", appSecret: "secret" };
const DOCUMENT = { paths: { "/orders": { get: {} } } };

function createApp(
  observeOptions?: Partial<ObserveOptions>,
  globalPrefix = "",
) {
  const get = vi.fn();
  const reply = vi.fn((_response: unknown, body: unknown) => body);
  const httpAdapterHost = new HttpAdapterHost();
  if (observeOptions) {
    recordOptionsOfApplication(
      httpAdapterHost,
      observeOptions as ObserveOptions,
    );
  }
  const config = { getGlobalPrefix: () => globalPrefix };
  const app = {
    get: (token: unknown) => {
      expect(token).toBe(HttpAdapterHost);
      return httpAdapterHost;
    },
    config,
    getHttpAdapter: () => ({
      get,
      reply,
      setHeader: () => {},
      getRequestUrl: ({ url }: { url: string }) => url,
      isHeadersSent: ({ sent }: { sent?: boolean }) => Boolean(sent),
    }),
  } as unknown as INestApplication;
  return {
    app,
    reply,
    config,
    routes: () => get.mock.calls.map(([route]) => route),
    /** What the last route answers. */
    answer: (url = "/", response = {}) =>
      get.mock.lastCall![1]({ url }, response),
  };
}

/** What `SwaggerModule.setup` does with its options before anything else. */
const setUp = (options: Record<string, unknown>) => options["useGlobalPrefix"];

describe("observeSwagger", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("adds to the options of the page, and takes nothing from them", () => {
    const { app } = createApp(CREDENTIALS);
    const Theirs = () => ({});

    const options = observeSwagger("docs", app, DOCUMENT, {
      customSiteTitle: "Shop",
      customCss: ".topbar { display: none }",
      swaggerOptions: { persistAuthorization: true, plugins: [Theirs] },
    });

    expect(options).toMatchObject({
      customSiteTitle: "Shop",
      swaggerOptions: {
        persistAuthorization: true,
        plugins: [Theirs, EndpointNumbersPlugin],
      },
    });
    expect(options.customCss).toMatch(
      /^\.topbar \{ display: none \}\n\.swagger-ui .*\.observe-numbers/s,
    );
  });

  it("keeps the plugin the page has when no other is named", () => {
    const { app } = createApp(CREDENTIALS);

    expect(observeSwagger("docs", app, DOCUMENT)).toMatchObject({
      swaggerOptions: { plugins: [DownloadUrl, EndpointNumbersPlugin] },
    });
  });

  it("serves nothing until setup() is called, and then once", () => {
    const { app, routes, config } = createApp(CREDENTIALS);

    const options = observeSwagger("docs", app, DOCUMENT, {
      useGlobalPrefix: true,
    });
    expect(routes()).toEqual([]);

    // What the application does in between counts too.
    config.getGlobalPrefix = () => "api";
    expect(setUp(options)).toBe(true);
    expect(routes()).toEqual(["/api/docs/observe-numbers.json"]);

    expect(setUp(options)).toBe(true);
    expect(routes()).toHaveLength(1);
  });

  it.each([
    ["docs", {}, "", "/docs/observe-numbers.json"],
    ["/docs/", {}, "", "/docs/observe-numbers.json"],
    ["/", {}, "", "/observe-numbers.json"],
    ["docs/:tenant", {}, "", "/docs/:tenant/observe-numbers.json"],
    // The page itself is under the prefix only when it asks to be.
    ["docs", {}, "api", "/docs/observe-numbers.json"],
    [
      "docs",
      { useGlobalPrefix: true },
      "/api/",
      "/api/docs/observe-numbers.json",
    ],
    ["docs", { useGlobalPrefix: true }, "", "/docs/observe-numbers.json"],
  ])(
    "serves them beside the page: %s %j %s",
    (path, options, prefix, route) => {
      const { app, routes } = createApp(CREDENTIALS, prefix);

      setUp(observeSwagger(path, app, DOCUMENT, options));

      expect(routes()).toEqual([route]);
    },
  );

  describe("answers", () => {
    const observe = () =>
      vi.stubGlobal("fetch", async () => Response.json({ endpoints: [] }));

    it.each([
      ["docs", {}, ["-json", "-yaml"]],
      ["/", {}, ["/-json", "/-yaml"]],
      [
        "docs",
        { jsonDocumentUrl: "openapi.json" },
        ["/../openapi.json", "-yaml"],
      ],
      [
        "docs/:tenant",
        { jsonDocumentUrl: "/swagger/json", yamlDocumentUrl: "/swagger/yaml" },
        ["/../../swagger/json", "/../../swagger/yaml"],
      ],
      ["/", { yamlDocumentUrl: "openapi.yaml" }, ["/-json", "/openapi.yaml"]],
      [
        "docs",
        { jsonDocumentUrl: "openapi.json", useGlobalPrefix: true },
        ["/../../api/openapi.json", "-yaml"],
      ],
    ])(
      "with where the page's own document is: %s %j",
      async (path, options, documents) => {
        observe();
        const { app, answer } = createApp(CREDENTIALS, "api");

        setUp(observeSwagger(path, app, DOCUMENT, options));

        expect(await answer()).toEqual({ hours: 24, endpoints: {}, documents });
      },
    );

    it("not when something else has already", async () => {
      observe();
      const { app, answer, reply } = createApp(CREDENTIALS);
      setUp(observeSwagger("docs", app, DOCUMENT));

      await answer("/", { sent: true });
      expect(reply).not.toHaveBeenCalled();

      await answer("/");
      expect(reply).toHaveBeenCalledOnce();
    });
  });

  it.each<[string, Partial<ObserveOptions> | undefined]>([
    ["the agent is off", { ...CREDENTIALS, enabled: false }],
    ["there are no credentials", {}],
    ["half of them are missing", { appKey: "key" }],
    [
      "they are the ones of a new project",
      { appKey: "YOUR_APP_KEY", appSecret: "YOUR_APP_SECRET" },
    ],
    ["there is no ObserveModule", undefined],
  ])("hands the options back when %s", (_, observeOptions) => {
    const { app, routes } = createApp(observeOptions);
    const options = { customSiteTitle: "Shop" };

    expect(observeSwagger("docs", app, DOCUMENT, options)).toBe(options);
    setUp(options);
    expect(routes()).toEqual([]);
  });

  it.each([{ ui: false }, { swaggerUiEnabled: false }])(
    "does the same without a page: %j",
    (options) => {
      const { app, routes } = createApp(CREDENTIALS);

      expect(observeSwagger("docs", app, DOCUMENT, options)).toBe(options);
      setUp(options);
      expect(routes()).toEqual([]);
    },
  );

  it.each([
    ["DownloadUrl", DownloadUrl],
    ["EndpointNumbersPlugin", EndpointNumbersPlugin],
  ])(
    "does the same, and says why, when a tool has made %s call what the page has not",
    (_, changed) => {
      const warn = vi
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      const counting = changed
        .toString()
        .replaceAll(/\breturn\b/g, "cov_1x2y3z().s[0]++; return");
      vi.spyOn(changed as { toString(): string }, "toString").mockReturnValue(
        counting,
      );
      const { app, routes } = createApp(CREDENTIALS);
      const options = { customSiteTitle: "Shop" };

      expect(observeSwagger("docs", app, DOCUMENT, options)).toBe(options);

      setUp(options);
      expect(routes()).toEqual([]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("cov_1x2y3z()"),
      );
    },
  );

  describe("for another application", () => {
    it("needs nothing of its own", () => {
      for (const own of [undefined, { ...CREDENTIALS, enabled: false }]) {
        const { app, routes } = createApp(own);

        setUp(
          observeSwagger(
            "docs",
            app,
            DOCUMENT,
            {},
            { ...CREDENTIALS, name: "Production" },
          ),
        );

        expect(routes()).toHaveLength(1);
      }
    });

    it("shows none where its credentials are not set", () => {
      const { app, routes } = createApp(CREDENTIALS);

      setUp(
        observeSwagger(
          "docs",
          app,
          DOCUMENT,
          {},
          { appKey: undefined, appSecret: undefined },
        ),
      );

      expect(routes()).toEqual([]);
    });
  });

  it("is typed for the place it is written in", () => {
    /** `OpenAPIObject` and `SwaggerCustomOptions` of `@nestjs/swagger`. */
    interface OpenAPIObject {
      openapi: string;
      paths: Record<string, { get?: object; post?: object }>;
    }
    interface SwaggerCustomOptions {
      useGlobalPrefix?: boolean;
      raw?: boolean | Array<"json" | "yaml">;
      customSiteTitle?: string;
      swaggerOptions?: Record<string, any>;
      patchDocumentOnRequest?: (
        request: any,
        response: any,
        document: OpenAPIObject,
      ) => OpenAPIObject;
    }
    const setup = (
      _path: string,
      _app: INestApplication,
      _document: OpenAPIObject | (() => OpenAPIObject),
      _options?: SwaggerCustomOptions,
    ): void => {};
    const { app } = createApp();
    const document: OpenAPIObject = { openapi: "3.0.0", ...DOCUMENT };

    setup("docs", app, document, observeSwagger("docs", app, document));
    setup(
      "docs",
      app,
      () => document,
      observeSwagger("docs", app, () => document, { raw: ["json"] }),
    );
    setup(
      "docs",
      app,
      document,
      observeSwagger("docs", app, document, {
        customSiteTitle: "Shop",
        swaggerOptions: { docExpansion: "none" },
        patchDocumentOnRequest: (_request, _response, patched) => patched,
      }),
    );
    const typed: SwaggerCustomOptions = { raw: ["json"] };
    expectTypeOf(
      observeSwagger("docs", app, document, typed),
    ).toEqualTypeOf<SwaggerCustomOptions>();
    // @ts-expect-error - the page has its document in these two alone.
    observeSwagger("docs", app, document, { raw: ["xml"] });
    // @ts-expect-error - the options are the fourth argument, not the third.
    observeSwagger("docs", app, { customSiteTitle: "Shop" });
  });
});
