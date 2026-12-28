import { describe, expect, it } from "vitest";
import {
  pathOfRoute,
  shapeOfPath,
  withoutLastSlash,
} from "./route-shape.util.js";

describe("pathOfRoute", () => {
  it.each([
    ["/orders", "/orders"],
    ["/orders/", "/orders"],
    ["/", "/"],
    ["", ""],
    ["/orders/:id", "/orders/{id}"],
    ["/orders/:orderId/items/:item_id", "/orders/{orderId}/items/{item_id}"],
    // With a pattern, as Express 4 and Fastify have them.
    ["/orders/:id(\\d+)", "/orders/{id}"],
    ["/orders/:id(^\\d+$)/pay", "/orders/{id}/pay"],
    ["/orders/:id((?:a|b)c)/pay", "/orders/{id}/pay"],
    // Optional: Express 4, then 5.
    ["/orders/:id?", "/orders/{id}"],
    ["/orders{/:id}", "/orders/{id}"],
    // Wildcards, named and not.
    ["/files/*rest", "/files/{rest}"],
    ["/files/{*rest}", "/files/{rest}"],
    ['/files/*"the rest"', "/files/{the rest}"],
    ["/files/*", "/files/{path}"],
    ["/files/(.*)", "/files/{path}"],
    // Two in one segment, and a colon that is only a colon.
    ["/flights/:from-:to", "/flights/{from}-{to}"],
    ["/orders/:id\\:cancel", "/orders/{id}:cancel"],
    ["/orders/:id::cancel", "/orders/{id}:cancel"],
    ["/v1/reports.csv", "/v1/reports.csv"],
  ])("%s is %s", (route, path) => {
    expect(pathOfRoute(route)).toBe(path);
  });
});

describe("shapeOfPath", () => {
  it.each([
    ["/orders", "/orders"],
    ["/orders/{id}", "/orders/{}"],
    ["/flights/{from}-{to}/{the rest}", "/flights/{}-{}/{}"],
  ])("%s is %s", (path, shape) => {
    expect(shapeOfPath(path)).toBe(shape);
  });
});

describe("withoutLastSlash", () => {
  it.each([
    ["/orders/", "/orders"],
    ["/orders", "/orders"],
    ["/", "/"],
    ["//", "/"],
  ])("%s is %s", (path, without) => {
    expect(withoutLastSlash(path)).toBe(without);
  });
});

// The address of a request no route answered is recorded as somebody sent it.
describe("an address made to take long", () => {
  it.each([
    ["slashes", "/"],
    ["escaped braces", "\\{"],
    ["patterns nothing closes", ":a("],
  ])("does not: %s", { timeout: 1_000 }, (_, part) => {
    const address = `/${part.repeat(50_000)}x`;

    expect(shapeOfPath(pathOfRoute(address))).toMatch(/x$/);
  });
});
