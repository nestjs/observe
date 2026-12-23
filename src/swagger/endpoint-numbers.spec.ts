import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EndpointNumbers } from "./endpoint-numbers.js";

const SOURCE = {
  appKey: "the-key",
  appSecret: "the-secret",
  endpoint: "https://observe.example/",
};
const ENDPOINTS = [
  {
    method: "GET",
    path: "/orders/:id",
    calls: 9,
    failed: 1,
    average: 4,
    p95: 8,
  },
  // The same endpoint to a document, and less called.
  {
    method: "GET",
    path: "/orders/:no",
    calls: 2,
    failed: 0,
    average: 1,
    p95: 1,
  },
  {
    method: "POST",
    path: "/orders",
    calls: 1,
    failed: 0,
    average: 1,
    p95: null,
  },
];
const DETAILS = {
  url: "https://observe.example/orders",
  series: [{ calls: 9, failed: 1, internal: "x" }],
  statuses: { 200: 8, 500: 1, odd: null },
  counted: 9,
};

describe("EndpointNumbers", () => {
  const fetch = vi.fn();
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  const asked = () => fetch.mock.calls.map(([url]) => url);
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 23, 12) });
    vi.stubGlobal("fetch", fetch);
    fetch
      .mockReset()
      .mockImplementation(async (url: string) =>
        answer(
          url.includes("/details")
            ? DETAILS
            : { hours: 24, endpoints: ENDPOINTS },
        ),
      );
    warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  it("asks with the key it is given, and nobody it is sent on to", async () => {
    await new EndpointNumbers(SOURCE).list();

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://observe.example/applications/endpoints",
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-api-key": "the-key",
          "x-api-secret": "the-secret",
        }),
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("names endpoints as a document can, and leaves out what has no numbers", async () => {
    await expect(new EndpointNumbers(SOURCE).list()).resolves.toEqual({
      hours: 24,
      endpoints: {
        "GET /orders/{}": { calls: 9, failed: 1, average: 4, p95: 8 },
      },
    });
  });

  it("keeps an answer for five minutes, and asks once for all who wait", async () => {
    const numbers = new EndpointNumbers(SOURCE);

    await Promise.all([numbers.list(), numbers.list()]);
    vi.advanceTimersByTime(4 * 60_000);
    await numbers.list();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * 60_000);
    await numbers.list();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("asks for an endpoint under its own name, and passes on what the page shows", async () => {
    const numbers = new EndpointNumbers(SOURCE);

    await expect(numbers.details("GET /orders/{}")).resolves.toEqual({
      url: DETAILS.url,
      series: [{ calls: 9, failed: 1 }],
      statuses: { 200: 8, 500: 1 },
      counted: 9,
    });
    await numbers.details("GET /orders/{}");

    expect(asked()).toEqual([
      "https://observe.example/applications/endpoints",
      "https://observe.example/applications/endpoints/details?method=GET&path=%2Forders%2F%3Aid",
    ]);
  });

  it("asks for nothing a visitor makes up", async () => {
    const numbers = new EndpointNumbers(SOURCE);

    for (const key of ["GET /admin", "", "constructor", "GET /orders/:id"]) {
      await expect(numbers.details(key)).resolves.toBeNull();
    }

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, "the API key may not read them. Allow it in the project's API keys"],
    [401, "NestJS Observe refused the API key."],
    [404, "https://observe.example/ does not serve them."],
    [502, "https://observe.example/ answered 502."],
  ])("says once why there are none: %i", async (status, reason) => {
    fetch.mockImplementation(async () => answer({}, status));
    const numbers = new EndpointNumbers(SOURCE);

    await expect(numbers.list()).resolves.toBeNull();
    vi.advanceTimersByTime(30_000);
    await numbers.list();
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    await numbers.list();
    expect(fetch).toHaveBeenCalledTimes(2);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(reason),
    );
  });

  it("answers with nothing when NestJS Observe cannot be reached or makes no sense", async () => {
    fetch.mockRejectedValueOnce(
      new TypeError("fetch failed", {
        cause: new Error("connect ECONNREFUSED"),
      }),
    );
    const numbers = new EndpointNumbers(SOURCE);
    await expect(numbers.list()).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("could not be reached (connect ECONNREFUSED)"),
    );

    for (const body of [null, [], { endpoints: "none" }]) {
      fetch.mockResolvedValueOnce(answer(body));
      await expect(new EndpointNumbers(SOURCE).list()).resolves.toBeNull();
    }
  });

  it("keeps the endpoints it knows while the list cannot be read", async () => {
    const numbers = new EndpointNumbers(SOURCE);
    await numbers.list();
    vi.advanceTimersByTime(6 * 60_000);
    fetch.mockResolvedValueOnce(answer({}, 502));

    await expect(numbers.details("GET /orders/{}")).resolves.toMatchObject({
      counted: 9,
    });
  });
});
