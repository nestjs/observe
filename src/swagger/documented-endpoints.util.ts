import {
  pathOfRoute,
  shapeOfPath,
  withoutLastSlash,
} from "./route-shape.util.js";

/**
 * What is read of the document `SwaggerModule.setup` takes, `@nestjs/swagger`'s
 * `OpenAPIObject`: the agent does not depend on the package.
 */
export type SwaggerDocument = { paths?: Record<string, any> };

/**
 * The methods a path of a document has under their own names. Any other, such
 * as `COPY`, is among its `additionalOperations`.
 */
const METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
  "query",
];

interface Endpoint {
  method: string;
  path: string;
}

/** An operation of a document. */
export interface DocumentedEndpoint extends Endpoint {
  /** What the page asks for it by: `GET /orders/{id}`. */
  key: string;
}

export function endpointsOf(document: SwaggerDocument): DocumentedEndpoint[] {
  return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
    [
      ...METHODS.filter((method) => item?.[method]),
      ...Object.keys(item?.additionalOperations ?? {}),
    ].map((name) => {
      const method = name.toUpperCase();
      return { key: `${method} ${path}`, method, path };
    }),
  );
}

/**
 * The recorded route each endpoint of a document is, by the endpoint's key.
 * What is recorded and not documented is left out: a route hidden from the
 * document, and the address of a request no route answered.
 *
 * They are told by the names of their parameters first, since `/files/:id`
 * and `/files/*path` are two endpoints of one shape. The shape alone decides
 * for what is left, whose parameters the document calls something else, and
 * not when two are left of one: nothing says which of them the route is. Nor
 * for a wildcard: a document does not tell it from a parameter, so a hidden
 * one would pass for a documented `/files/:id`.
 *
 * `recorded` starts with the busiest, and of several that are one endpoint to
 * the document the busiest is it.
 */
export function routesOf<Recorded extends Endpoint>(
  endpoints: DocumentedEndpoint[],
  recorded: Recorded[],
  globalPrefix: string,
): Map<string, Recorded> {
  // A document may leave out the prefix every route has.
  const prefixes = ["", pathOfRoute(globalPrefix)];
  const found = new Map<string, Recorded>();
  const taken = new Set<Recorded>();

  const match = (
    routes: Recorded[],
    prefix: string,
    spell = (path: string) => path,
  ): void => {
    const wanted = new Map<string, string | null>();
    for (const { key, method, path } of endpoints) {
      if (!found.has(key)) {
        const name = `${method} ${spell(withoutLastSlash(prefix + path))}`;
        wanted.set(name, wanted.has(name) ? null : key);
      }
    }
    for (const route of routes) {
      const name = `${route.method} ${spell(pathOfRoute(route.path))}`;
      const key = wanted.get(name);
      if (key && !found.has(key) && !taken.has(route)) {
        found.set(key, route);
        taken.add(route);
      }
    }
  };

  for (const prefix of prefixes) {
    match(recorded, prefix);
  }
  const documented = new Set(
    endpoints.flatMap(({ method, path }) =>
      prefixes.map((prefix) => `${method} ${withoutLastSlash(prefix + path)}`),
    ),
  );
  const unnamed = recorded.filter(
    ({ method, path }) =>
      !/(?<!\\)\*/.test(path) &&
      !documented.has(`${method} ${pathOfRoute(path)}`),
  );
  for (const prefix of prefixes) {
    match(unnamed, prefix, shapeOfPath);
  }
  return found;
}
