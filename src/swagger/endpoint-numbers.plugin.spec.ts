import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENDPOINT_NUMBERS_CSS } from "./endpoint-numbers.css.js";
import {
  DownloadUrl,
  EndpointNumbersPlugin,
  namedFunction,
} from "./endpoint-numbers.plugin.js";
import { forPage } from "./page-function.util.js";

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

const typed = (element: unknown, type: string) =>
  all(element).filter((each) => each.type === type);

const Original = () => null;

const LIST = {
  hours: 24,
  documents: ["-json", "-yaml"],
  endpoints: {
    "GET /orders/{id}": { calls: 28_800, failed: 0, average: 40.4, p95: 95.5 },
    "POST /orders": { calls: 240, failed: 24, average: 700, p95: 1840 },
    "COPY /orders": { calls: 12, failed: 0, average: 0.4, p95: 0.6 },
  },
};
const DETAILS = {
  url: "https://observe.example/orders",
  from: "2026-12-22T12:00:00.000Z",
  series: [
    { calls: 10, failed: 0 },
    { calls: 1200, failed: 4 },
  ],
  statuses: { 200: 900, 304: 9, 404: 40, 409: 1040, 499: 3, 500: 8 },
  counted: 2000,
};

/** What a page has besides the plugins, as far as they use it. */
function browserOn(address: string, fetch?: unknown) {
  const { pathname, href } = new URL(address, "https://shop.example");
  return { location: { pathname, href }, URL, fetch };
}

/**
 * The plugin as the page gets it: its text alone, in a place with nothing of
 * this module, nor of Node.
 */
function openPage(
  address = "/docs",
  answers: Record<string, unknown> = { list: LIST, details: DETAILS },
  /** Of the document on it. The one written into the page has none. */
  documentAddress = () => "",
) {
  const fetch = vi.fn(async (url: string) => {
    const answer = url.includes("?endpoint=") ? answers.details : answers.list;
    if (answer instanceof Error) {
      throw answer;
    }
    return { ok: answer !== undefined, json: async () => answer };
  });
  const plugin = runInNewContext(
    `(${String(forPage(EndpointNumbersPlugin))})`,
    browserOn(address, fetch),
  );
  const { wrapComponents } = plugin();
  /** A component on the page. Each call has it as it is by then. */
  const mount = (name: string, props: unknown) => {
    const { React, settle } = createReact();
    const component = wrapComponents[name](Original, {
      React,
      specSelectors: { url: documentAddress },
    });
    return () => settle(component, props);
  };
  const mountResponses = (method: string, path: string, documented: string[]) =>
    mount("responses", {
      method,
      path,
      responses: { keySeq: () => ({ toJS: () => documented }) },
    });
  return {
    fetch,
    mountResponses,
    row: (method: string, path: string) =>
      mount("OperationSummaryPath", {
        operationProps: new Map(Object.entries({ method, path })),
      })(),
    open: (method: string, path: string) =>
      mount("parameters", { pathMethod: [path, method] })(),
    responses: (method: string, path: string, documented: string[]) =>
      mountResponses(method, path, documented)(),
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

    // A document writes the methods outside of the usual ones as it likes.
    const copied = await page.row("Copy", "/orders");
    expect(classed(copied, "observe-numbers").map(text)).toEqual([
      "P95 <1 ms0% failing<1/h",
    ]);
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
    const [title] = typed(panel, "h4");
    const [link] = typed(panel, "a");
    expect(text(title)).toBe("Last 24 hours");
    expect(link.props).toMatchObject({ href: DETAILS.url });
    expect(
      typed(panel, "div")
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
    expect(page.fetch).toHaveBeenLastCalledWith(
      "/docs/observe-numbers.json?endpoint=POST%20%2Forders",
    );
  });

  describe("hour by hour", () => {
    afterEach(() => vi.unstubAllEnvs());

    const labels = async (details: unknown) =>
      typed(
        await openPage("/docs", { list: LIST, details }).open(
          "post",
          "/orders",
        ),
        "title",
      ).map(text);

    it.each([
      ["UTC", 0, ["12:00: 10 calls", "13:00: 1,200 calls, 4 failed"]],
      // The clocks there are half an hour off.
      [
        "Asia/Kolkata",
        -330,
        ["17:30: 10 calls", "18:30: 1,200 calls, 4 failed"],
      ],
    ])("say when each one was: in %s", async (zone, offset, hours) => {
      vi.stubEnv("TZ", zone);
      expect(new Date(0).getTimezoneOffset()).toBe(offset);

      expect(await labels(DETAILS)).toEqual(hours);
    });

    it.each([undefined, "yesterday"])(
      "say nothing when that is not known: %s",
      async (from) => {
        expect(await labels({ ...DETAILS, from })).toEqual([]);
      },
    );

    it("have their size and colours where the page allows no styles", async () => {
      const [chart] = typed(await openPage().open("post", "/orders"), "svg");

      expect(chart.props).toMatchObject({ width: "100%", height: 48 });
      expect(
        typed(chart, "rect").map(({ props }) => [
          props["fill"],
          props["fillOpacity"],
        ]),
      ).toEqual([
        ["currentColor", 0],
        ["currentColor", 0.4],
        ["currentColor", 0],
        ["currentColor", 0.4],
        ["#c4243d", 1],
      ]);
    });
  });

  it("say whose they are, when they have a name", async () => {
    const page = openPage("/docs", {
      list: { ...LIST, name: "Production" },
      details: DETAILS,
    });

    const [title] = typed(await page.open("post", "/orders"), "h4");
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

  describe("on a page that offers several documents", () => {
    const OPENAPI = ["/../openapi.json", "/../openapi.yaml"];

    it.each<[string, string, string[]]>([
      ["/docs-json", "/docs", LIST.documents],
      ["docs-json", "/docs", LIST.documents],
      ["./docs-yaml?v=2", "/docs/../docs#/orders", LIST.documents],
      ["https://shop.example/docs-json", "/docs/index.html", LIST.documents],
      ["/-json", "/", ["/-json", "/-yaml"]],
      ["/openapi.json", "/docs/", OPENAPI],
      // Behind a proxy that puts a path before everything.
      ["/shop/docs-json", "/shop/docs", LIST.documents],
      ["/shop/openapi.yaml", "/shop/docs", OPENAPI],
    ])(
      "are on the application's own: %s of %s",
      async (address, page, documents) => {
        const { row } = openPage(
          page,
          { list: { ...LIST, documents } },
          () => address,
        );

        expect(
          classed(await row("post", "/orders"), "observe-numbers"),
        ).toHaveLength(1);
      },
    );

    it.each([
      "https://stock.example/docs-json",
      "/stock/docs-json",
      "/docs-json/v2",
      // Typed into the page's own field, half way.
      "https://",
    ])("are not on another service's: %s", async (address) => {
      const page = openPage("/docs", undefined, () => address);

      for (const element of [
        await page.row("post", "/orders"),
        await page.open("post", "/orders"),
        await page.responses("post", "/orders", ["201"]),
      ]) {
        expect(element.children.filter(Boolean)).toHaveLength(1);
      }
      expect(page.fetch).toHaveBeenCalledTimes(1);
    });

    it("go when another one takes its place", async () => {
      let address = "/docs-json";
      const page = openPage("/docs", undefined, () => address);
      const responses = page.mountResponses("post", "/orders", ["200"]);
      expect(classed(await responses(), "observe-others")).toHaveLength(1);

      address = "https://stock.example/docs-json";

      expect(classed(await responses(), "observe-others")).toHaveLength(0);
    });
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
    expect([...typed(element, "svg"), ...typed(element, "a")]).toEqual([]);
  });
});

it("the plugin the page has without any is handed over by name", () => {
  const plugin = runInNewContext(`(${String(forPage(DownloadUrl))})()`, {
    SwaggerUIBundle: { plugins: { DownloadUrl: "the page's own" } },
  });

  expect(plugin).toBe("the page's own");
});

it("what goes into the page survives the way it is put there", () => {
  // Up to @nestjs/swagger 12.0.1, as what `replace` puts in a pattern's
  // place, where `$&` and the like say something else than themselves.
  for (const each of [
    DownloadUrl,
    EndpointNumbersPlugin,
    ENDPOINT_NUMBERS_CSS,
  ]) {
    expect("<% options %>".replace("<% options %>", String(each))).toBe(
      String(each),
    );
  }
});

/**
 * What esbuild's `keepNames` makes of a function's text: whatever function
 * takes the name of a variable or a property in it goes through a helper of
 * the bundle, which a minifier gives another name. Vite no longer brings
 * esbuild along to do it here.
 */
function keepingNames(written: () => unknown, helper: string): string {
  const file = ts.createSourceFile(
    "text.js",
    written.toString(),
    ts.ScriptTarget.Latest,
    true,
  );
  const { transformed } = ts.transform(file, [
    (context) => (root) => {
      const visit = (node: ts.Node): ts.Node => {
        const visited = ts.visitEachChild(node, visit, context);
        const { parent } = node;
        return ts.isArrowFunction(node) &&
          (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))
          ? ts.factory.createCallExpression(
              ts.factory.createIdentifier(helper),
              undefined,
              [
                visited as ts.Expression,
                ts.factory.createStringLiteral(parent.name.getText()),
              ],
            )
          : visited;
      };
      return ts.visitEachChild(root, visit, context);
    },
  ]);
  return ts.createPrinter().printFile(transformed[0]);
}

describe.each(["__name", "a", "$"])(
  "built with esbuild's keepNames, whose helper is %s",
  (helper) => {
    afterEach(() => vi.restoreAllMocks());

    it("the numbers are on the page all the same", async () => {
      for (const each of [DownloadUrl, EndpointNumbersPlugin, namedFunction]) {
        vi.spyOn(each as { toString(): string }, "toString").mockReturnValue(
          keepingNames(each, helper),
        );
      }
      expect(() =>
        runInNewContext(
          `(${EndpointNumbersPlugin.toString()})()`,
          browserOn("/docs"),
        ),
      ).toThrow(`${helper} is not defined`);

      const page = openPage();

      expect(
        classed(await page.row("post", "/orders"), "observe-numbers"),
      ).toHaveLength(1);
      expect(
        classed(await page.open("post", "/orders"), "observe-panel"),
      ).toHaveLength(1);
    });
  },
);
