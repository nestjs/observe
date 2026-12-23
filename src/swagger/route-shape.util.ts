/**
 * What of a route's text says something else than itself: an escaped
 * character, the braces of an optional part, and a parameter or wildcard -
 * named or not, with a pattern or a modifier behind it.
 */
const SPECIAL =
  /\\(.)|:(:)|[{}]|(?:[:*](?:[\w$]+|"[^"]*")|\*)(?:\((?:[^()]|\([^()]*\))*\))?[?+*]?|\((?:[^()]|\([^()]*\))*\)/g;

/**
 * A route as it is told from others, whatever its parameters are called and
 * however the router spells them: `/orders/:id`, `/orders/:id(\d+)` and
 * `/orders{/:id}` are all `/orders/{}`, and so is the `/orders/{id}` an
 * OpenAPI document has for each of them.
 */
export function shapeOfRoute(route: string): string {
  const shape = route.replace(
    SPECIAL,
    (matched, escaped?: string, colon?: string) =>
      escaped ?? colon ?? (matched === "{" || matched === "}" ? "" : "{}"),
  );
  return shape.length > 1 ? shape.replace(/\/+$/, "") : shape;
}
