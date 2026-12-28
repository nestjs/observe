import { describe, expect, it } from "vitest";
import { endpointsOf, routesOf } from "./documented-endpoints.util.js";

/** A document of `GET`s, unless a path says otherwise. */
const documentOf = (...paths: string[]) => ({
  paths: Object.fromEntries(paths.map((path) => [path, { get: {} }])),
});

describe("endpointsOf", () => {
  it("has every operation of a document, under the names the page has for them", () => {
    const document = {
      paths: {
        "/orders": {
          summary: "Orders",
          parameters: [],
          get: {},
          post: {},
          query: {},
          additionalOperations: { COPY: {}, purge: {} },
        },
        "/orders/{id}": { delete: {}, patch: {} },
        "/none": null,
      },
    };

    expect(endpointsOf(document).map(({ key }) => key)).toEqual([
      "GET /orders",
      "POST /orders",
      "QUERY /orders",
      "COPY /orders",
      "PURGE /orders",
      "DELETE /orders/{id}",
      "PATCH /orders/{id}",
    ]);
  });

  it("has none of a document without paths", () => {
    expect(endpointsOf({})).toEqual([]);
  });
});

describe("routesOf", () => {
  /** Which route each of a document's paths is, of the busiest first. */
  const found = (documented: string[], recorded: string[], prefix = "") =>
    Object.fromEntries(
      Array.from(
        routesOf(
          endpointsOf(documentOf(...documented)),
          recorded.map((path) => ({ method: "GET", path })),
          prefix,
        ),
        ([key, { path }]) => [key.replace("GET ", ""), path],
      ),
    );

  it.each<
    [string, string[], string[], string | undefined, Record<string, string>]
  >([
    [
      "leaves out what is not documented",
      ["/orders/{id}"],
      ["/orders/:id", "/admin", "/reset-password/s3cr3t"],
      undefined,
      { "/orders/{id}": "/orders/:id" },
    ],
    [
      "tells two of one shape by their parameters",
      ["/files/{id}", "/files/{path}"],
      ["/files/*path", "/files/:id"],
      undefined,
      { "/files/{id}": "/files/:id", "/files/{path}": "/files/*path" },
    ],
    [
      "gives none to the one of them nobody called",
      ["/files/{id}", "/files/{path}"],
      ["/files/:id(\\d+)", "/files/:id"],
      undefined,
      { "/files/{id}": "/files/:id(\\d+)" },
    ],
    [
      "goes by the shape for a parameter the document calls something else",
      ["/orders/{orderId}/items/{no}"],
      ["/orders/:order/items/:item", "/orders/:id/items/:id"],
      undefined,
      { "/orders/{orderId}/items/{no}": "/orders/:order/items/:item" },
    ],
    [
      "goes by it for one when the other is known by name",
      ["/files/{fileId}", "/files/{path}"],
      ["/files/:id", "/files/*"],
      undefined,
      { "/files/{fileId}": "/files/:id", "/files/{path}": "/files/*" },
    ],
    [
      "does not take a hidden wildcard for a parameter",
      ["/files/{id}"],
      ["/files/*path"],
      undefined,
      {},
    ],
    [
      "does not choose between two",
      ["/files/{fileId}", "/files/{name}"],
      ["/files/:id"],
      undefined,
      {},
    ],
    [
      "finds them behind the prefix a document leaves out",
      ["/orders/{id}", "/"],
      ["/api/orders/:id", "/api"],
      "/api",
      { "/orders/{id}": "/api/orders/:id", "/": "/api" },
    ],
    [
      "and one with a parameter in it",
      ["/orders/{id}"],
      ["/api/:tenant/orders/:id"],
      "/api/:tenant",
      { "/orders/{id}": "/api/:tenant/orders/:id" },
    ],
    [
      "and as they are written first",
      ["/health", "/api/health", "/api"],
      ["/api/health", "/api", "/health"],
      "/api",
      { "/health": "/health", "/api/health": "/api/health", "/api": "/api" },
    ],
    [
      "gives a route to one alone, when another is written like it",
      ["/health", "/api/health"],
      ["/api/health"],
      "/api",
      { "/api/health": "/api/health" },
    ],
    [
      "takes a slash at the end for none",
      ["/orders/"],
      ["/orders"],
      undefined,
      { "/orders/": "/orders" },
    ],
  ])("%s", (_, documented, recorded, prefix, routes) => {
    expect(found(documented, recorded, prefix)).toEqual(routes);
  });

  it("tells the methods of a path apart", () => {
    const routes = routesOf(
      endpointsOf({ paths: { "/orders": { get: {}, post: {}, query: {} } } }),
      [
        { method: "QUERY", path: "/orders" },
        { method: "POST", path: "/orders" },
        { method: "DELETE", path: "/orders" },
      ],
      "",
    );

    expect(Array.from(routes, ([key, { method }]) => [key, method])).toEqual([
      ["QUERY /orders", "QUERY"],
      ["POST /orders", "POST"],
    ]);
  });
});
