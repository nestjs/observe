import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  DownloadUrl,
  EndpointNumbersPlugin,
} from "./endpoint-numbers.plugin.js";

interface Element {
  type: unknown;
  props: Record<string, any>;
  children: unknown[];
}

/** What of React the plugin uses, and the elements it ends up with. */
function createReact() {
  const kept: any[] = [];
  let next = 0;
  let effects: Array<() => unknown> = [];
  const React = {
    Fragment: "fragment",
    createElement: (
      type: unknown,
      props: Record<string, any> | null,
      ...children: unknown[]
    ): Element => ({ type, props: props ?? {}, children }),
    useState: (initial: unknown) => {
      const at = next++;
      kept[at] ??= { value: initial };
      return [
        kept[at].value,
        (value: unknown) => {
          kept[at] = { value };
        },
      ];
    },
    useEffect: (run: () => unknown, needs: unknown[]) => {
      const at = next++;
      if (!kept[at] || needs.some((need, index) => need !== kept[at][index])) {
        kept[at] = needs;
        effects.push(run);
      }
    },
  };
  return {
    React,
    /** Renders until nothing it waits for changes it any more. */
    settle: async (component: (props: any) => unknown, props: any) => {
      let element: unknown;
      for (let pass = 0; pass < 6; pass += 1) {
        next = 0;
        effects = [];
        element = component(props);
        effects.forEach((run) => run());
        await new Promise((resolve) => setImmediate(resolve));
      }
      return element as Element;
    },
  };
}

/** Every element below one, itself included. */
function all(element: unknown): Element[] {
  if (Array.isArray(element)) {
    return element.flatMap(all);
  }
  const { children } = (element ?? {}) as Partial<Element>;
  return children ? [element as Element, ...all(children)] : [];
}

const text = (element: unknown): string =>
  Array.isArray(element)
    ? element.map(text).join("")
    : typeof element === "string"
      ? element
      : ((element as Element | null)?.children ?? []).map(text).join("");

const classed = (element: unknown, className: string) =>
  all(element).filter((each) =>
    String(each.props["className"] ?? "")
      .split(" ")
      .includes(className),
  );

const Original = () => null;

const LIST = {
  hours: 24,
  prefix: "/api",
  endpoints: {
    "GET /orders/{}": { calls: 28_800, failed: 0, average: 40.4, p95: 95.5 },
    "POST /orders": { calls: 240, failed: 24, average: 700, p95: 1840 },
    "GET /api/health": { calls: 12, failed: 0, average: 0.4, p95: 0.6 },
    "GET /api": { calls: 48, failed: 0, average: 1, p95: 2 },
  },
};
const DETAILS = {
  url: "https://observe.example/orders",
  series: [
    { calls: 10, failed: 0 },
    { calls: 1200, failed: 4 },
  ],
  statuses: { 200: 900, 304: 9, 404: 40, 409: 1040, 499: 3, 500: 8 },
  counted: 2000,
};

/**
 * The plugin as the page gets it: its text alone, in a place with nothing of
 * this module, nor of Node.
 */
function openPage(
  pathname = "/docs",
  answers: Record<string, unknown> = { list: LIST, details: DETAILS },
) {
  const fetch = vi.fn(async (url: string) => {
    const answer = url.includes("?endpoint=") ? answers.details : answers.list;
    if (answer instanceof Error) {
      throw answer;
    }
    return { ok: answer !== undefined, json: async () => answer };
  });
  const plugin = runInNewContext(`(${EndpointNumbersPlugin.toString()})`, {
    location: { pathname },
    fetch,
  });
  const { wrapComponents } = plugin();
  const render = (name: string, props: unknown) => {
    const { React, settle } = createReact();
    return settle(wrapComponents[name](Original, { React }), props);
  };
  return {
    fetch,
    row: (method: string, path: string) =>
      render("OperationSummaryPath", {
        operationProps: new Map(Object.entries({ method, path })),
      }),
    open: (method: string, path: string) =>
      render("parameters", { pathMethod: [path, method] }),
    responses: (method: string, path: string, documented: string[]) =>
      render("responses", {
        method,
        path,
        responses: { keySeq: () => ({ toJS: () => documented }) },
      }),
  };
}

describe("the numbers on a Swagger page", () => {
  it("are on the row of each endpoint they are known of", async () => {
    const page = openPage();

    const [order] = classed(
      await page.row("get", "/orders/{id}"),
      "observe-numbers",
    );
    expect(order.children.map(text)).toEqual([
      "P95 96 ms",
      "0% failing",
      "20/min",
    ]);
    expect(classed(order, "observe-bad")).toHaveLength(0);

    const [placed] = classed(
      await page.row("post", "/orders"),
      "observe-numbers",
    );
    expect(placed.children.map(text)).toEqual([
      "P95 1.8 s",
      "10.0% failing",
      "10/h",
    ]);
    expect(classed(placed, "observe-bad")).toHaveLength(2);
  });

  it("are found for a document without the prefix every route has", async () => {
    const page = openPage();
    const numbersOf = async (path: string) =>
      classed(await page.row("get", path), "observe-numbers").map(text);

    expect(await numbersOf("/health")).toEqual(["P95 <1 ms0% failing<1/h"]);
    expect(await numbersOf("/")).toEqual(["P95 2 ms0% failing2/h"]);
  });

  it("leave an endpoint nothing is known of as it is", async () => {
    const page = openPage();

    for (const element of [
      await page.row("delete", "/orders/{id}"),
      await page.open("delete", "/orders/{id}"),
      await page.responses("delete", "/orders/{id}", ["200"]),
    ]) {
      expect(element.children.filter(Boolean)).toEqual([
        expect.objectContaining({ type: Original }),
      ]);
    }
    // Nor is anything asked about it.
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  it("have a panel in an open one, with its hours and its page", async () => {
    const page = openPage();

    const element = await page.open("post", "/orders");

    const [panel] = classed(element, "observe-panel");
    const title = all(panel).find(({ type }) => type === "h4");
    const link = all(panel).find(({ type }) => type === "a");
    expect(text(title)).toBe("Last 24 hours");
    expect(link?.props).toMatchObject({ href: DETAILS.url });
    expect(
      all(panel)
        .filter(({ type }) => type === "div")
        .map(({ children }) => children.map(text))
        .filter(([name]) =>
          ["P95", "Average", "Failing", "Calls"].includes(name),
        ),
    ).toEqual([
      ["P95", "1.8 s"],
      ["Average", "700 ms"],
      ["Failing", "10.0%"],
      ["Calls", "240"],
    ]);
    expect(
      all(panel)
        .filter(({ type }) => type === "title")
        .map((each) => text(each).replace(/^\d\d/, "")),
    ).toEqual([":00: 10 calls", ":00: 1,200 calls, 4 failed"]);
    expect(page.fetch).toHaveBeenLastCalledWith(
      "/docs/observe-numbers.json?endpoint=POST%20%2Forders",
    );
  });

  it("say whose they are, when they have a name", async () => {
    const page = openPage("/docs", {
      list: { ...LIST, name: "Production" },
      details: DETAILS,
    });

    const title = all(await page.open("post", "/orders")).find(
      ({ type }) => type === "h4",
    );
    expect(text(title)).toBe("Production, last 24 hours");
  });

  it("name the answers nobody documented, but no failure nor what is none", async () => {
    const page = openPage();
    const others = async (documented: string[]) =>
      classed(
        await page.responses("post", "/orders", documented),
        "observe-others",
      ).map(text);

    expect(await others(["200", "404"])).toEqual([
      "Also answered, but not documented4091,040 of the last 2,000 calls",
    ]);
    expect(await others(["200", "4xx"])).toEqual([]);
    expect(await others(["default"])).toEqual([]);
  });

  it("are asked for once, whatever shows them", async () => {
    const page = openPage();

    await page.row("get", "/orders/{id}");
    await page.row("post", "/orders");
    await page.open("post", "/orders");
    await page.responses("post", "/orders", ["201"]);

    expect(page.fetch.mock.calls).toEqual([
      ["/docs/observe-numbers.json"],
      ["/docs/observe-numbers.json?endpoint=POST%20%2Forders"],
    ]);
  });

  it.each([
    ["/docs/", "/docs/observe-numbers.json"],
    ["/docs/index.html", "/docs/observe-numbers.json"],
    // Behind a proxy that takes a prefix off.
    ["/shop/v2/docs", "/shop/v2/docs/observe-numbers.json"],
    ["/", "/observe-numbers.json"],
  ])("are beside the page: on %s at %s", async (pathname, address) => {
    const page = openPage(pathname);

    await page.row("get", "/orders/{id}");

    expect(page.fetch).toHaveBeenCalledExactlyOnceWith(address);
  });

  it.each([
    ["cannot be read", new Error("offline")],
    ["are refused", undefined],
    ["are not there", {}],
  ])("leave the page as it is when they %s", async (_, list) => {
    const page = openPage("/docs", { list });

    for (const element of [
      await page.row("post", "/orders"),
      await page.open("post", "/orders"),
    ]) {
      expect(element.children.filter(Boolean)).toHaveLength(1);
    }
  });

  it("are there without their hours when only those cannot be read", async () => {
    const page = openPage("/docs", { list: LIST, details: {} });

    const element = await page.open("post", "/orders");

    expect(classed(element, "observe-panel")).toHaveLength(1);
    expect(
      all(element).filter(({ type }) => type === "svg" || type === "a"),
    ).toEqual([]);
  });
});

it("the plugin the page has without any is handed over by name", () => {
  const plugin = runInNewContext(`(${DownloadUrl.toString()})()`, {
    SwaggerUIBundle: { plugins: { DownloadUrl: "the page's own" } },
  });

  expect(plugin).toBe("the page's own");
});
