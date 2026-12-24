import { AsyncResource } from "node:async_hooks";
import { Logger } from "@nestjs/common";
import { readSdkVersion } from "../utils/sdk-version.util.js";
import {
  type DocumentedEndpoint,
  endpointsOf,
  routesOf,
  type SwaggerDocument,
} from "./documented-endpoints.util.js";

/** How long an answer is good for: a page of documentation can wait. */
const NUMBERS_TTL_MS = 5 * 60_000;
const DETAILS_TTL_MS = 10 * 60_000;
/** After which an answer that did not come is asked for again. */
const RETRY_AFTER_MS = 60_000;
/** For a whole answer: one can also stop half way. */
const TIMEOUT_MS = 5_000;
/** A page that opens every endpoint asks for the details of all at once. */
const DETAILS_AT_ONCE = 4;

/** What an endpoint did. */
interface Numbers {
  calls: number;
  failed: number;
  average: number;
  p95: number;
}

/** An endpoint as it was recorded: `path` is its route, `/orders/:id`. */
interface RecordedEndpoint extends Numbers {
  method: string;
  path: string;
}

export interface EndpointNumbersAnswer {
  hours: number;
  /** By method and path, as the document has them: `GET /orders/{id}`. */
  endpoints: Record<string, Numbers>;
}

export interface EndpointDetailsAnswer {
  /** Its page in the dashboard. */
  url: string;
  /** When the first hour began, in ISO 8601. */
  from?: string;
  /** Hour by hour, oldest first: calls, and how many of them failed. */
  series: Array<{ calls: number; failed: number }>;
  /** How its newest calls were answered, by status code. */
  statuses: Record<string, number>;
  counted: number;
}

/** Whose numbers, and where they are read. */
export interface EndpointNumbersSource {
  appKey: string;
  appSecret: string;
  endpoint: string;
}

interface Answer {
  /** Until it arrived, it is on its way: asked for once, whoever waits. */
  until: number;
  value: Promise<unknown>;
}

/**
 * The numbers of the endpoints a document has, read from NestJS Observe with
 * an application's API key and kept for a few minutes. What else was recorded
 * is not passed on: whoever opens the page can read the answers.
 *
 * Whatever goes wrong is said in the log, once, and answered with `null`: the
 * documentation is there with or without them.
 */
export class EndpointNumbers {
  private readonly logger = new Logger("ObserveSwagger");
  private readonly answers = new Map<string, Answer>();
  private documented: DocumentedEndpoint[] | undefined;
  /** What each key in the answer is called where it is read from. */
  private routes = new Map<string, RecordedEndpoint>();
  private readonly said = new Set<string>();
  private readonly inTurn = atMost(DETAILS_AT_ONCE);
  /**
   * The context the application started in. The first to open the page would
   * otherwise find the call to Observe in the trace of its request.
   */
  private readonly outsideOfRequests = new AsyncResource("ObserveSwagger");

  constructor(
    private readonly source: EndpointNumbersSource,
    private readonly document: SwaggerDocument | (() => SwaggerDocument),
    private readonly globalPrefix = "",
  ) {}

  list(): Promise<EndpointNumbersAnswer | null> {
    return this.remember("", NUMBERS_TTL_MS, async () => {
      const documented = this.endpointsOfDocument();
      const answer = documented && (await this.ask("/applications/endpoints"));
      if (!documented || !Array.isArray(answer?.endpoints)) {
        return null;
      }
      this.routes = routesOf(
        documented,
        answer.endpoints.filter(hasNumbers),
        this.globalPrefix,
      );
      return {
        hours: Number(answer.hours) || 24,
        endpoints: Object.fromEntries(
          Array.from(this.routes, ([key, { calls, failed, average, p95 }]) => [
            key,
            { calls, failed, average, p95 },
          ]),
        ),
      };
    });
  }

  /** One endpoint's hours and status codes, by its key in the list. */
  async details(key: string): Promise<EndpointDetailsAnswer | null> {
    await this.list();
    // Only what the list has: a visitor of the page cannot make it ask for
    // anything else, nor fill the memory with answers.
    const route = this.routes.get(key);
    if (!route) {
      return null;
    }
    const { method, path } = route;
    const search = new URLSearchParams({ method, path }).toString();
    return this.remember(key, DETAILS_TTL_MS, async () => {
      const answer = await this.inTurn(() =>
        this.ask(`/applications/endpoints/details?${search}`),
      );
      if (!Array.isArray(answer?.series) || typeof answer.url !== "string") {
        return null;
      }
      const { url, from, series, statuses, counted } = answer;
      return {
        url,
        from: typeof from === "string" ? from : undefined,
        series: series.map(({ calls, failed }: any) => ({
          calls: Number(calls) || 0,
          failed: Number(failed) || 0,
        })),
        statuses: Object.fromEntries(
          Object.entries(statuses ?? {}).filter(([, calls]) =>
            Number.isFinite(calls),
          ),
        ) as Record<string, number>,
        counted: Number(counted) || 0,
      };
    });
  }

  /** Read when the numbers are first asked for, as the page reads it. */
  private endpointsOfDocument(): DocumentedEndpoint[] | null {
    try {
      this.documented ??= endpointsOf(
        typeof this.document === "function" ? this.document() : this.document,
      );
      return this.documented;
    } catch (error) {
      this.sayOnce(`the document could not be made (${reasonOf(error)}).`);
      return null;
    }
  }

  /** What `read` comes to, or `null`: never an error, which would stay. */
  private remember<T>(
    name: string,
    ttl: number,
    read: () => Promise<T | null>,
  ): Promise<T | null> {
    const known = this.answers.get(name);
    if (known && known.until > Date.now()) {
      return known.value as Promise<T | null>;
    }
    const answer: Answer = { until: Infinity, value: Promise.resolve(null) };
    const value = read()
      .catch((error: unknown) => {
        this.sayOnce(`the answer makes no sense (${reasonOf(error)}).`);
        return null;
      })
      .then((given) => {
        answer.until = Date.now() + (given === null ? RETRY_AFTER_MS : ttl);
        return given;
      });
    answer.value = value;
    this.answers.set(name, answer);
    return value;
  }

  /** An answer, or `null` when there is none in time. */
  private async ask(path: string): Promise<any> {
    const unsendable = unsendableOf(this.source);
    if (unsendable) {
      this.sayOnce(
        `\`${unsendable}\` has a character in it that no header can hold, a line break most likely.`,
      );
      return null;
    }
    try {
      return await inTime(TIMEOUT_MS, (signal) =>
        this.outsideOfRequests.runInAsyncScope(() => this.read(path, signal)),
      );
    } catch (error) {
      const place = placeOf(this.source.endpoint);
      this.sayOnce(
        error instanceof SyntaxError
          ? `${place} does not serve them.`
          : `${place} could not be reached (${reasonOf(error)}).`,
      );
      return null;
    }
  }

  private async read(path: string, signal: AbortSignal): Promise<any> {
    const { appKey, appSecret, endpoint } = this.source;
    const response = await fetch(`${endpoint.replace(/\/+$/, "")}${path}`, {
      headers: {
        accept: "application/json",
        "x-api-key": appKey,
        "x-api-secret": appSecret,
        "x-observe-sdk-version": readSdkVersion(),
      },
      // The credentials are for this address and for no other one.
      redirect: "error",
      signal,
    });
    if (response.ok) {
      return response.json();
    }
    await response.body?.cancel();
    this.sayOnce(whyRefused(response.status, placeOf(endpoint)));
    return null;
  }

  private sayOnce(reason: string): void {
    if (!this.said.has(reason)) {
      this.said.add(reason);
      this.logger.warn(`The Swagger page shows no endpoint numbers: ${reason}`);
    }
  }
}

function hasNumbers(each: any): each is RecordedEndpoint {
  const { method, path, calls, failed, average, p95 } = each ?? {};
  return (
    typeof method === "string" &&
    typeof path === "string" &&
    [calls, failed, average, p95].every(Number.isFinite)
  );
}

/** Runs what it is given, at most `limit` at a time and the others in turn. */
function atMost(limit: number) {
  const waiting: Array<() => void> = [];
  let running = 0;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running === limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running += 1;
    }
    try {
      return await work();
    } finally {
      // Its place goes to the next one, or is free.
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        running -= 1;
      }
    }
  };
}

/**
 * What `work` comes to, or an error once it took too long. The signal alone
 * would not do: on Node 20 and 22 a garbage collection can take it from an
 * answer that has begun, and nothing ends the wait for the rest.
 */
async function inTime<T>(
  limitMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const cause = new Error(`no answer within ${limitMs / 1000} s`);
      reject(new Error("Timed out", { cause }));
      controller.abort();
    }, limitMs);
    timer.unref();
  });
  try {
    return await Promise.race([work(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Which of the credentials cannot be sent. */
function unsendableOf({
  appKey,
  appSecret,
}: EndpointNumbersSource): string | undefined {
  return Object.entries({ appKey, appSecret }).find(
    ([, value]) => !fitsHeader(value),
  )?.[0];
}

/** By the rules `fetch` has for it: a line break at the end is taken off. */
function fitsHeader(value: string): boolean {
  try {
    return Boolean(new Headers({ value }));
  } catch {
    return false;
  }
}

/**
 * What went wrong, without the error's own message: `fetch` puts the header
 * it cannot send in there, and two of them are the credentials.
 */
function reasonOf(error: unknown): string {
  const { name, cause } = error as Error & {
    cause?: { code?: string; message?: string };
  };
  return cause?.code || cause?.message || name;
}

/** An address for the log, without a password that may be in it. */
function placeOf(endpoint: string): string {
  const { origin } = URL.canParse(endpoint) ? new URL(endpoint) : {};
  // "null" is what one without its scheme has: "localhost:4000".
  return origin && origin !== "null" ? origin : "the address in `endpoint`";
}

function whyRefused(status: number, place: string): string {
  switch (status) {
    case 401:
      return "NestJS Observe refused the API key.";
    case 403:
      return "the API key may not read them. Allow it in the project's API keys in NestJS Observe.";
    case 404:
      return `${place} does not serve them.`;
    default:
      return `${place} answered ${status}.`;
  }
}
