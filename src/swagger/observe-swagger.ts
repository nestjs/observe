import { type INestApplication, Logger } from "@nestjs/common";
import {
  collectorEndpointOf,
  sendsToObserve,
} from "../agent/observe-reporting.util.js";
import type { ObserveOptions } from "../interfaces/observe-options.interface.js";
import { optionsOfApplication } from "../utils/options-of-application.util.js";
import type { SwaggerDocument } from "./documented-endpoints.util.js";
import { ENDPOINT_NUMBERS_CSS } from "./endpoint-numbers.css.js";
import {
  DownloadUrl,
  EndpointNumbersPlugin,
} from "./endpoint-numbers.plugin.js";
import {
  EndpointNumbers,
  type EndpointNumbersSource,
} from "./endpoint-numbers.js";
import { forPage, helperMissingFor } from "./page-function.util.js";

/**
 * What is read of the options `SwaggerModule.setup` takes, `@nestjs/swagger`'s
 * `SwaggerCustomOptions`. Spelled out here, and not asked of the caller's:
 * the agent does not depend on the package.
 *
 * `raw` and `patchDocumentOnRequest` are not read: they give options that are
 * written in place their types. `["json"]` is a `string[]` otherwise, which
 * `setup` does not take, and a function's parameters have none.
 *
 * A type and not an interface: an application that emits declarations has to
 * spell out what it got, and cannot name what is not exported.
 */
type SwaggerPageOptions = {
  useGlobalPrefix?: boolean;
  ui?: boolean;
  swaggerUiEnabled?: boolean;
  raw?: boolean | Array<"json" | "yaml">;
  jsonDocumentUrl?: string;
  yamlDocumentUrl?: string;
  customCss?: string;
  swaggerOptions?: Record<string, any>;
  patchDocumentOnRequest?: (request: any, response: any, document: any) => any;
  [option: string]: any;
};

/** An application other than the one that serves the page. */
export interface ObserveSwaggerSource {
  /** Its API key. Without both, the page is left without numbers. */
  appKey: string | undefined;
  appSecret: string | undefined;
  /** What the page calls it, such as "Production". */
  name?: string;
  /** Where NestJS Observe is, when not where the agent reports to. */
  endpoint?: string;
}

/**
 * Puts what each endpoint did in the last 24 hours on the application's
 * Swagger page: how fast it was, how much of it failed and how often it was
 * called, and on an open one its hours and the status codes it was answered
 * with that nobody documented.
 *
 * Takes what `SwaggerModule.setup` takes, and gives back the options of the
 * page:
 *
 * ```ts
 * SwaggerModule.setup(
 *   "docs",
 *   app,
 *   document,
 *   observeSwagger("docs", app, document, { customSiteTitle: "Orders" }),
 * );
 * ```
 *
 * The page's own options go in as the fourth argument, not around the result:
 * `{ ...observeSwagger(…) }` serves the numbers there and then, and not where
 * `setup()` is called.
 *
 * The numbers are read by the application, with its API key, which has to be
 * allowed to in the project's API keys, and served beside the page as
 * `observe-numbers.json`: for the endpoints `document` has and for no other
 * route. Whoever can open the page can read them, and whatever guards
 * `/docs/*` guards them too, as long as it is registered before `setup()` is
 * called. A `document` that is a function is called once more, for the first
 * request for the numbers. Pass `source` for the numbers of another
 * application, such as production's on a page served locally.
 *
 * Without credentials, or with `enabled: false`, the options come back as
 * they are.
 */
export function observeSwagger<Options extends SwaggerPageOptions>(
  path: string,
  app: INestApplication,
  document: SwaggerDocument | (() => SwaggerDocument),
  options?: Options,
  source?: ObserveSwaggerSource,
): Options {
  const given = options ?? ({} as Options);
  const page: SwaggerPageOptions = given;
  const from = sourceOf(app, source);
  if (!from || (page.ui ?? page.swaggerUiEnabled) === false) {
    return given;
  }

  const downloadUrl = forPage(DownloadUrl);
  const endpointNumbers = forPage(EndpointNumbersPlugin);
  const missing =
    helperMissingFor(downloadUrl) ?? helperMissingFor(endpointNumbers);
  if (missing) {
    new Logger("ObserveSwagger").warn(
      `The Swagger page shows no endpoint numbers: a build tool has put calls of ${missing}() into the code for the page, which has no such function. Exclude @nestjs/observe from it.`,
    );
    return given;
  }

  const serve = (): void => {
    const globalPrefix = joined(globalPrefixOf(app));
    const prefix = page.useGlobalPrefix ? globalPrefix : "";
    const docsPath = joined(prefix, path);
    serveNumbers(
      app,
      docsPath,
      new EndpointNumbers(from, document, globalPrefix),
      { name: source?.name, documents: documentsOf(docsPath, prefix, page) },
    );
  };
  let served = false;

  const { customCss, swaggerOptions } = page;
  return {
    ...given,
    customCss: `${customCss ?? ""}${ENDPOINT_NUMBERS_CSS}`,
    swaggerOptions: {
      ...swaggerOptions,
      plugins: [...(swaggerOptions?.plugins ?? [downloadUrl]), endpointNumbers],
    },
    // A getter, because `setup()` reads this before it does anything else and
    // nothing reads it earlier: what was registered before `setup()` is before
    // the numbers too. On Express a guard holds only for what is registered
    // after it, and the options may well be made above it.
    get useGlobalPrefix() {
      if (!served) {
        served = true;
        serve();
      }
      return page.useGlobalPrefix;
    },
  };
}

function sourceOf(
  app: INestApplication,
  source: ObserveSwaggerSource | undefined,
): EndpointNumbersSource | null {
  // An application without ObserveModule can show another one's.
  const own: Partial<ObserveOptions> = optionsOfApplication(app) ?? {};
  const options = source
    ? { ...source, endpoint: source.endpoint ?? own.endpoint }
    : own;
  const { appKey, appSecret } = options;
  return appKey && appSecret && sendsToObserve(options)
    ? { appKey, appSecret, endpoint: collectorEndpointOf(options) }
    : null;
}

/** Read where `@nestjs/swagger` reads it: Nest has no public way to it. */
function globalPrefixOf(app: INestApplication): string {
  const { config } = app as unknown as {
    config?: { getGlobalPrefix?: () => string };
  };
  return config?.getGlobalPrefix?.() ?? "";
}

/** `/api/docs` of "api" and "/docs/"; nothing of nothing. */
function joined(...parts: string[]): string {
  const segments = parts.flatMap((part) => part.split("/")).filter(Boolean);
  return segments.map((segment) => `/${segment}`).join("");
}

/**
 * Where the application's own document is, as what follows the address of
 * the page: `-json`, or `/../openapi.json`. The page may have been opened
 * through a proxy that puts a path in front of both.
 */
function documentsOf(
  docsPath: string,
  prefix: string,
  { jsonDocumentUrl, yamlDocumentUrl }: SwaggerPageOptions,
): string[] {
  const root = docsPath.replace(/\/[^/]+/g, "/..");
  const at = (url: string | undefined, usual: string): string =>
    url ? `${root}${joined(prefix, url)}` : `${docsPath ? "" : "/"}${usual}`;
  return [at(jsonDocumentUrl, "-json"), at(yamlDocumentUrl, "-yaml")];
}

function serveNumbers(
  app: INestApplication,
  docsPath: string,
  numbers: EndpointNumbers,
  page: { name: string | undefined; documents: string[] },
): void {
  const httpAdapter = app.getHttpAdapter();
  const answerTo = async (endpoint: string | null) => {
    if (endpoint !== null) {
      return numbers.details(endpoint);
    }
    const list = await numbers.list();
    return list && { ...list, ...page };
  };
  httpAdapter.get(
    `${docsPath}/observe-numbers.json`,
    async (request: unknown, response: unknown) => {
      const [, search] = httpAdapter.getRequestUrl!(request).split("?");
      const answer = await answerTo(
        new URLSearchParams(search).get("endpoint"),
      );
      // Too late, where something gives a request only so long.
      if (httpAdapter.isHeadersSent?.(response)) {
        return undefined;
      }
      httpAdapter.setHeader(response, "Cache-Control", "no-store");
      // Always an answer: one that is missing is nothing for the page to
      // report in its console, and has been said in the log.
      return httpAdapter.reply(response, answer ?? {}, 200);
    },
  );
}
