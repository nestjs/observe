import { AsyncResource } from "node:async_hooks";
import { Logger } from "@nestjs/common";
import { readSdkVersion } from "../utils/sdk-version.util.js";
import { shapeOfRoute } from "./route-shape.util.js";

/** How long an answer is good for: a page of documentation can wait. */
const NUMBERS_TTL_MS = 5 * 60_000;
const DETAILS_TTL_MS = 10 * 60_000;
/** After which an answer that did not come is asked for again. */
const RETRY_AFTER_MS = 60_000;
const TIMEOUT_MS = 5_000;

/** What each endpoint did, by its method and shape: `GET /orders/{}`. */
export type NumbersByEndpoint = Record<
  string,
  { calls: number; failed: number; average: number; p95: number }
>;

export interface EndpointNumbersAnswer {
  hours: number;
  endpoints: NumbersByEndpoint;
}

export interface EndpointDetailsAnswer {
  /** Its page in the dashboard. */
  url: string;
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
 * An application's endpoint numbers, read from NestJS Observe with its API
 * key and kept for a few minutes.
 *
 * Whatever goes wrong is said in the log, once, and answered with `null`: the
 * documentation is there with or without them.
 */
export class EndpointNumbers {
  private readonly logger = new Logger("ObserveSwagger");
  private readonly answers = new Map<string, Answer>();
  /** What each key in the answer is called where it is read from. */
  private readonly routes = new Map<string, { method: string; path: string }>();
  private readonly said = new Set<string>();
  /**
   * The context the application started in. The first to open the page would
   * otherwise find the call to Observe in the trace of its request.
   */
  private readonly outsideOfRequests = new AsyncResource("ObserveSwagger");

  constructor(private readonly source: EndpointNumbersSource) {}

  list(): Promise<EndpointNumbersAnswer | null> {
    return this.remember("", NUMBERS_TTL_MS, async () => {
      const answer = await this.ask("/applications/endpoints");
      if (!Array.isArray(answer?.endpoints)) {
        return null;
      }
      const endpoints: NumbersByEndpoint = {};
      this.routes.clear();
      for (const each of answer.endpoints) {
        const { method, path, calls, failed, average, p95 } = each ?? {};
        if (
          typeof method !== "string" ||
          typeof path !== "string" ||
          ![calls, failed, average, p95].every(Number.isFinite)
        ) {
          continue;
        }
        const key = `${method} ${shapeOfRoute(path)}`;
        // The busiest comes first, and two of one shape are one endpoint to
        // the document.
        if (!this.routes.has(key)) {
          this.routes.set(key, { method, path });
          endpoints[key] = { calls, failed, average, p95 };
        }
      }
      return { hours: Number(answer.hours) || 24, endpoints };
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
    return this.remember(key, DETAILS_TTL_MS, async () => {
      const answer = await this.ask(
        `/applications/endpoints/details?${new URLSearchParams({ ...route }).toString()}`,
      );
      if (!Array.isArray(answer?.series) || typeof answer.url !== "string") {
        return null;
      }
      const { url, series, statuses, counted } = answer;
      return {
        url,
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
    const value = read().then((given) => {
      answer.until = Date.now() + (given === null ? RETRY_AFTER_MS : ttl);
      return given;
    });
    answer.value = value;
    this.answers.set(name, answer);
    return value;
  }

  private async ask(path: string): Promise<any> {
    const { appKey, appSecret, endpoint } = this.source;
    try {
      const response = await this.outsideOfRequests.runInAsyncScope(() =>
        fetch(`${endpoint.replace(/\/+$/, "")}${path}`, {
          headers: {
            accept: "application/json",
            "x-api-key": appKey,
            "x-api-secret": appSecret,
            "x-observe-sdk-version": readSdkVersion(),
          },
          // The credentials are for this address and for no other one.
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }),
      );
      if (response.ok) {
        return await response.json();
      }
      await response.body?.cancel();
      this.sayOnce(whyRefused(response.status, endpoint));
    } catch (error) {
      const { message, cause } = error as Error;
      this.sayOnce(
        `${endpoint} could not be reached (${(cause as Error | undefined)?.message || message}).`,
      );
    }
    return null;
  }

  private sayOnce(reason: string): void {
    if (!this.said.has(reason)) {
      this.said.add(reason);
      this.logger.warn(`The Swagger page shows no endpoint numbers: ${reason}`);
    }
  }
}

function whyRefused(status: number, endpoint: string): string {
  switch (status) {
    case 401:
      return "NestJS Observe refused the API key.";
    case 403:
      return "the API key may not read them. Allow it in the project's API keys in NestJS Observe.";
    case 404:
      return `${endpoint} does not serve them.`;
    default:
      return `${endpoint} answered ${status}.`;
  }
}
