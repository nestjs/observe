import type { INestApplication } from "@nestjs/common";
import {
  collectorEndpointOf,
  sendsToObserve,
} from "../agent/observe-reporting.util.js";
import type { ObserveOptions } from "../interfaces/observe-options.interface.js";
import { optionsOfApplication } from "../utils/options-of-application.util.js";
import { ENDPOINT_NUMBERS_CSS } from "./endpoint-numbers.css.js";
import {
  DownloadUrl,
  EndpointNumbersPlugin,
} from "./endpoint-numbers.plugin.js";
import {
  EndpointNumbers,
  type EndpointNumbersSource,
} from "./endpoint-numbers.js";

/**
 * What is read of the options `SwaggerModule.setup` takes, `@nestjs/swagger`'s
 * `SwaggerCustomOptions`. Spelled out here, and not asked of the caller's:
 * the agent does not depend on the package.
 */
interface SwaggerPageOptions {
  useGlobalPrefix?: boolean;
  ui?: boolean;
  swaggerUiEnabled?: boolean;
  customCss?: string;
  swaggerOptions?: Record<string, any>;
}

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
 * Wraps the options of the page, and takes the same path and application:
 *
 * ```ts
 * SwaggerModule.setup("docs", app, document, observeSwagger("docs", app));
 * ```
 *
 * The numbers are read by the application, with its API key, which has to be
 * allowed to in the project's API keys, and served beside the page as
 * `observe-numbers.json`: whoever can open the page can read them, and what
 * keeps others from `/docs/*` keeps them from these too. Pass `source` for
 * the numbers of another application, such as production's on a page served
 * locally.
 *
 * Without credentials, or with `enabled: false`, the options come back as
 * they are.
 */
export function observeSwagger<Options extends object>(
  path: string,
  app: INestApplication,
  options?: Options,
  source?: ObserveSwaggerSource,
): Options {
  const given = options ?? ({} as Options);
  const page: SwaggerPageOptions = given;
  const from = sourceOf(app, source);
  if (!from || (page.ui ?? page.swaggerUiEnabled) === false) {
    return given;
  }

  const globalPrefix = globalPrefixOf(app);
  serveNumbers(
    app,
    joined(page.useGlobalPrefix ? globalPrefix : "", path),
    new EndpointNumbers(from),
    { name: source?.name, prefix: joined(globalPrefix) },
  );

  const { customCss, swaggerOptions } = page;
  return {
    ...given,
    customCss: `${customCss ?? ""}${ENDPOINT_NUMBERS_CSS}`,
    swaggerOptions: {
      ...swaggerOptions,
      plugins: [
        ...(swaggerOptions?.plugins ?? [DownloadUrl]),
        EndpointNumbersPlugin,
      ],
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

function serveNumbers(
  app: INestApplication,
  docsPath: string,
  numbers: EndpointNumbers,
  page: { name: string | undefined; prefix: string },
): void {
  const httpAdapter = app.getHttpAdapter();
  httpAdapter.get(
    `${docsPath}/observe-numbers.json`,
    async (request: unknown, response: unknown) => {
      const [, search] = httpAdapter.getRequestUrl!(request).split("?");
      const endpoint = new URLSearchParams(search).get("endpoint");
      const answer =
        endpoint === null
          ? { ...(await numbers.list()), ...page }
          : await numbers.details(endpoint);
      httpAdapter.setHeader(response, "Cache-Control", "no-store");
      // Always an answer: one that is missing is nothing for the page to
      // report in its console, and has been said in the log.
      return httpAdapter.reply(response, answer ?? {}, 200);
    },
  );
}
