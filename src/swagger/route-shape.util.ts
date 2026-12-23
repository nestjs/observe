/**
 * What of a route's text says something else than itself: an escaped
 * character, the braces of an optional part, and a parameter or wildcard -
 * named or not, with a pattern or a modifier behind it.
 */
const SPECIAL =
  /\\(.)|:(:)|[{}]|(?:[:*](?:([\w$]+)|"([^"]*)")|\*)(?:\((?:[^()]|\([^()]*\))*\))?[?+*]?|\((?:[^()]|\([^()]*\))*\)/g;

/** What Nest, and so a document made by it, calls a wildcard without a name. */
const UNNAMED = "path";

/**
 * A route as an OpenAPI document has it, however the router spells it:
 * `/orders/:id`, `/orders/:id(\d+)` and `/orders{/:id}` are all
 * `/orders/{id}`.
 */
export function pathOfRoute(route: string): string {
  return withoutLastSlash(
    route.replace(
      SPECIAL,
      (
        matched,
        escaped?: string,
        colon?: string,
        name?: string,
        quoted?: string,
      ) =>
        escaped ??
        colon ??
        (matched === "{" || matched === "}"
          ? ""
          : `{${name ?? quoted ?? UNNAMED}}`),
    ),
  );
}

/** A document's path whatever its parameters are called: `/orders/{}`. */
export function shapeOfPath(path: string): string {
  return path.replace(/\{[^{}]*\}/g, "{}");
}

/** `/orders/` is `/orders`; the root is what it is. */
export function withoutLastSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}
