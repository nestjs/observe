import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EndpointNumbers } from "./endpoint-numbers.js";

const SOURCE = {
  appKey: "the-key",
  appSecret: "the-secret",
  endpoint: "https://observe.example/",
};
const DOCUMENT = {
  paths: {
    "/orders": { post: {} },
    "/orders/{id}": { get: {} },
  },
};
const NUMBERS = { calls: 9, failed: 1, average: 4, p95: 8 };
const ENDPOINTS = [
  { method: "GET", path: "/orders/:id", ...NUMBERS },
  // The same endpoint to the document, and less called.
  { method: "GET", path: "/orders/:id(\\d+)", ...NUMBERS, calls: 2 },
  { method: "POST", path: "/orders", ...NUMBERS, p95: null },
  // Not in the document: a hidden route, and a request no route answered.
  { method: "GET", path: "/admin/orders", ...NUMBERS },
  { method: "GET", path: "/reset-password/s3cr3t", ...NUMBERS },
];
const DETAILS = {
  url: "https://observe.example/orders",
  from: "2026-12-22T12:00:00.000Z",
  series: [{ calls: 9, failed: 1, internal: "x" }],
  statuses: { 200: 8, 500: 1, odd: null },
  counted: 9,
};

describe("EndpointNumbers", () => {
  const fetchForReal = globalThis.fetch;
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
    await new EndpointNumbers(SOURCE, DOCUMENT).list();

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

  it("answers for the document's endpoints under its names, and for no other route", async () => {
    await expect(new EndpointNumbers(SOURCE, DOCUMENT).list()).resolves.toEqual(
      { hours: 24, endpoints: { "GET /orders/{id}": NUMBERS } },
    );
  });

  it("finds them behind the prefix a document leaves out", async () => {
    fetch.mockResolvedValueOnce(
      answer({
        endpoints: [{ method: "GET", path: "/api/orders/:id", ...NUMBERS }],
      }),
    );

    const numbers = await new EndpointNumbers(SOURCE, DOCUMENT, "/api").list();

    expect(numbers?.endpoints).toEqual({ "GET /orders/{id}": NUMBERS });
  });

  it("knows two endpoints of one shape by the names of their parameters", async () => {
    fetch.mockResolvedValueOnce(
      answer({
        endpoints: [
          { method: "GET", path: "/files/*path", ...NUMBERS, calls: 70 },
          { method: "GET", path: "/files/:id", ...NUMBERS, calls: 3 },
        ],
      }),
    );

    const numbers = await new EndpointNumbers(SOURCE, {
      paths: { "/files/{id}": { get: {} }, "/files/{path}": { get: {} } },
    }).list();

    expect(numbers?.endpoints).toEqual({
      "GET /files/{id}": { ...NUMBERS, calls: 3 },
      "GET /files/{path}": { ...NUMBERS, calls: 70 },
    });
  });

  it("answers for the methods a document has outside of the usual ones", async () => {
    fetch.mockResolvedValueOnce(
      answer({
        endpoints: [
          { method: "QUERY", path: "/orders", ...NUMBERS },
          { method: "COPY", path: "/orders", ...NUMBERS },
          { method: "LOCK", path: "/orders", ...NUMBERS },
        ],
      }),
    );
    const numbers = new EndpointNumbers(SOURCE, {
      paths: { "/orders": { query: {}, additionalOperations: { COPY: {} } } },
    });

    expect(Object.keys((await numbers.list())?.endpoints ?? {})).toEqual([
      "QUERY /orders",
      "COPY /orders",
    ]);
    await numbers.details("COPY /orders");
    expect(asked().at(-1)).toContain("?method=COPY&path=%2Forders");
  });

  describe("of a document made by a function", () => {
    it("makes it when they are first asked for, and once", async () => {
      const make = vi.fn(() => DOCUMENT);
      const numbers = new EndpointNumbers(SOURCE, make);
      expect(make).not.toHaveBeenCalled();

      await expect(numbers.list()).resolves.toMatchObject({
        endpoints: { "GET /orders/{id}": NUMBERS },
      });
      vi.advanceTimersByTime(6 * 60_000);
      await numbers.list();

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(make).toHaveBeenCalledOnce();
    });

    it("says so when it fails, and answers with nothing", async () => {
      const numbers = new EndpointNumbers(SOURCE, () => {
        throw new TypeError("no metadata");
      });

      await expect(numbers.list()).resolves.toBeNull();
      await expect(numbers.details("GET /orders/{id}")).resolves.toBeNull();

      expect(fetch).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("the document could not be made (TypeError)"),
      );
    });
  });

  it("keeps an answer for five minutes, and asks once for all who wait", async () => {
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);

    await Promise.all([numbers.list(), numbers.list()]);
    vi.advanceTimersByTime(4 * 60_000);
    await numbers.list();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * 60_000);
    await numbers.list();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("asks for an endpoint under its own name, and passes on what the page shows", async () => {
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);

    await expect(numbers.details("GET /orders/{id}")).resolves.toEqual({
      url: DETAILS.url,
      from: DETAILS.from,
      series: [{ calls: 9, failed: 1 }],
      statuses: { 200: 8, 500: 1 },
      counted: 9,
    });
    await numbers.details("GET /orders/{id}");

    expect(asked()).toEqual([
      "https://observe.example/applications/endpoints",
      "https://observe.example/applications/endpoints/details?method=GET&path=%2Forders%2F%3Aid",
    ]);
  });

  it("asks for nothing a visitor makes up, nor for what the document leaves out", async () => {
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);

    for (const key of [
      "GET /nothing",
      "",
      "constructor",
      "GET /orders/:id",
      "GET /admin/orders",
      "GET /reset-password/s3cr3t",
    ]) {
      await expect(numbers.details(key)).resolves.toBeNull();
    }

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("asks for the details of four at a time, and of the others in turn", async () => {
    const paths = Array.from({ length: 10 }, (_, index) => `/orders/${index}`);
    let open = 0;
    let most = 0;
    fetch.mockImplementation(async (url: string) => {
      if (!url.includes("/details")) {
        return answer({
          endpoints: paths.map((path) => ({ method: "GET", path, ...NUMBERS })),
        });
      }
      most = Math.max(most, (open += 1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      open -= 1;
      // One that fails makes room like any other.
      return url.endsWith("0") ? answer({}, 502) : answer(DETAILS);
    });
    const numbers = new EndpointNumbers(SOURCE, {
      paths: Object.fromEntries(paths.map((path) => [path, { get: {} }])),
    });

    const ask = (path: string) => numbers.details(`GET ${path}`);

    const first = paths.slice(0, 6).map(ask);
    await vi.advanceTimersByTimeAsync(100);
    const later = paths.slice(6).map(ask);
    await vi.advanceTimersByTimeAsync(200);

    const all = await Promise.all([...first, ...later]);
    expect(all.map((each) => each?.counted)).toEqual([
      undefined,
      ...Array.from({ length: 9 }, () => 9),
    ]);
    expect(most).toBe(4);
  });

  it.each([
    [403, "the API key may not read them. Allow it in the project's API keys"],
    [401, "NestJS Observe refused the API key."],
    [404, "https://observe.example does not serve them."],
    [502, "https://observe.example answered 502."],
  ])("says once why there are none: %i", async (status, reason) => {
    fetch.mockImplementation(async () => answer({}, status));
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);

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
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);
    await expect(numbers.list()).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("could not be reached (connect ECONNREFUSED)"),
    );

    for (const body of [null, [], { endpoints: "none" }]) {
      fetch.mockResolvedValueOnce(answer(body));
      await expect(
        new EndpointNumbers(SOURCE, DOCUMENT).list(),
      ).resolves.toBeNull();
    }
  });

  it("takes a page for no answer", async () => {
    fetch.mockResolvedValueOnce(new Response("<!DOCTYPE html>"));

    await expect(
      new EndpointNumbers(SOURCE, DOCUMENT).list(),
    ).resolves.toBeNull();

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("https://observe.example does not serve them."),
    );
  });

  it("gives up on an answer that stops half way, and asks again a minute later", async () => {
    fetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start: (body) => body.enqueue(Buffer.from('{"endpoints":[')),
        }),
      ),
    );
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);

    const stopped = numbers.list();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(stopped).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("could not be reached (no answer within 5 s)"),
    );

    vi.advanceTimersByTime(61_000);
    await expect(numbers.list()).resolves.toMatchObject({ hours: 24 });
  });

  it("keeps no answer it cannot read", async () => {
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);
    await numbers.list();
    fetch.mockResolvedValueOnce(answer({ ...DETAILS, series: [null] }));

    await expect(numbers.details("GET /orders/{id}")).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("the answer makes no sense (TypeError)"),
    );

    vi.advanceTimersByTime(61_000);
    await expect(numbers.details("GET /orders/{id}")).resolves.toMatchObject({
      counted: 9,
    });
  });

  it.each([
    [
      "a secret with a line break in it",
      { appSecret: "hunter2\nhunter2" },
      "`appSecret` has a character in it that no header can hold",
    ],
    [
      "a key with a typographic quote",
      { appKey: "“hunter2”" },
      "`appKey` has a character in it that no header can hold",
    ],
    [
      "a key with a byte order mark",
      { appKey: "\ufeffhunter2" },
      "`appKey` has a character in it that no header can hold",
    ],
    [
      "an address with a password",
      { endpoint: "https://user:hunter2@observe.invalid" },
      "https://observe.invalid could not be reached (TypeError)",
    ],
    [
      "an address without a scheme",
      { endpoint: "user:hunter2@observe.invalid" },
      "the address in `endpoint` could not be reached",
    ],
  ])("prints no secret for %s", async (_, wrong, reason) => {
    // Each fails before anything is sent.
    vi.stubGlobal("fetch", fetchForReal);

    await expect(
      new EndpointNumbers({ ...SOURCE, ...wrong }, DOCUMENT).list(),
    ).resolves.toBeNull();

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(reason),
    );
    expect(warn.mock.calls.join()).not.toContain("hunter2");
  });

  it("takes a key with a line break at its end, which is not sent", async () => {
    const numbers = new EndpointNumbers(
      { ...SOURCE, appSecret: "the-secret\n" },
      DOCUMENT,
    );

    await expect(numbers.list()).resolves.toMatchObject({ hours: 24 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the endpoints it knows while the list cannot be read", async () => {
    const numbers = new EndpointNumbers(SOURCE, DOCUMENT);
    await numbers.list();
    vi.advanceTimersByTime(6 * 60_000);
    fetch.mockResolvedValueOnce(answer({}, 502));

    await expect(numbers.details("GET /orders/{id}")).resolves.toMatchObject({
      counted: 9,
    });
  });
});
