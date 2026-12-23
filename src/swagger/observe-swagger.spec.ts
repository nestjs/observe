import type { INestApplication } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ObserveOptions } from "../interfaces/observe-options.interface.js";
import {
  DownloadUrl,
  EndpointNumbersPlugin,
} from "./endpoint-numbers.plugin.js";
import { recordOptionsOfApplication } from "../utils/options-of-application.util.js";
import { observeSwagger } from "./observe-swagger.js";

const CREDENTIALS = { appKey: "key", appSecret: "secret" };

function createApp(
  observeOptions?: Partial<ObserveOptions>,
  globalPrefix = "",
) {
  const get = vi.fn();
  const httpAdapterHost = new HttpAdapterHost();
  if (observeOptions) {
    recordOptionsOfApplication(
      httpAdapterHost,
      observeOptions as ObserveOptions,
    );
  }
  const app = {
    get: (token: unknown) => {
      expect(token).toBe(HttpAdapterHost);
      return httpAdapterHost;
    },
    config: { getGlobalPrefix: () => globalPrefix },
    getHttpAdapter: () => ({ get }),
  } as unknown as INestApplication;
  return { app, routes: () => get.mock.calls.map(([route]) => route) };
}

describe("observeSwagger", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("adds to the options of the page, and takes nothing from them", () => {
    const { app, routes } = createApp(CREDENTIALS);
    const Theirs = () => ({});

    const options = observeSwagger("docs", app, {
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
    expect(routes()).toEqual(["/docs/observe-numbers.json"]);
  });

  it("keeps the plugin the page has when no other is named", () => {
    const { app } = createApp(CREDENTIALS);

    expect(observeSwagger("docs", app)).toMatchObject({
      swaggerOptions: { plugins: [DownloadUrl, EndpointNumbersPlugin] },
    });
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

      observeSwagger(path, app, options);

      expect(routes()).toEqual([route]);
    },
  );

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

    expect(observeSwagger("docs", app, options)).toBe(options);
    expect(routes()).toEqual([]);
  });

  it.each([{ ui: false }, { swaggerUiEnabled: false }])(
    "does the same without a page: %j",
    (options) => {
      const { app, routes } = createApp(CREDENTIALS);

      expect(observeSwagger("docs", app, options)).toBe(options);
      expect(routes()).toEqual([]);
    },
  );

  describe("for another application", () => {
    it("needs nothing of its own", () => {
      for (const own of [undefined, { ...CREDENTIALS, enabled: false }]) {
        const { app, routes } = createApp(own);

        observeSwagger("docs", app, {}, { ...CREDENTIALS, name: "Production" });

        expect(routes()).toHaveLength(1);
      }
    });

    it("shows none where its credentials are not set", () => {
      const { app, routes } = createApp(CREDENTIALS);

      observeSwagger(
        "docs",
        app,
        {},
        {
          appKey: undefined,
          appSecret: undefined,
        },
      );

      expect(routes()).toEqual([]);
    });
  });
});
