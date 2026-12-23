import { describe, expect, it } from "vitest";
import { shapeOfRoute } from "./route-shape.util.js";

describe("shapeOfRoute", () => {
  it.each([
    ["/orders", "/orders"],
    ["/orders/", "/orders"],
    ["/", "/"],
    ["", ""],
    ["/orders/:id", "/orders/{}"],
    ["/orders/:orderId/items/:item_id", "/orders/{}/items/{}"],
    // With a pattern, as Express 4 and Fastify have them.
    ["/orders/:id(\\d+)", "/orders/{}"],
    ["/orders/:id(^\\d+$)/pay", "/orders/{}/pay"],
    ["/orders/:id((?:a|b)c)/pay", "/orders/{}/pay"],
    // Optional: Express 4, then 5.
    ["/orders/:id?", "/orders/{}"],
    ["/orders{/:id}", "/orders/{}"],
    // Wildcards, named and not.
    ["/files/*path", "/files/{}"],
    ["/files/*", "/files/{}"],
    ["/files/(.*)", "/files/{}"],
    ["/files/{*path}", "/files/{}"],
    // Two in one segment, and a colon that is only a colon.
    ["/flights/:from-:to", "/flights/{}-{}"],
    ["/orders/:id\\:cancel", "/orders/{}:cancel"],
    ["/orders/:id::cancel", "/orders/{}:cancel"],
    ["/v1/reports.csv", "/v1/reports.csv"],
  ])("%s is %s", (route, shape) => {
    expect(shapeOfRoute(route)).toBe(shape);
  });
});
