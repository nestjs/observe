import { pathOfRoute, withoutLastSlash } from "./route-path.util.js";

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
 * It has the same method and path, down to the names of the parameters, which
 * a document made from the code takes from there. One whose parameters are
 * called something else is not taken for it: that may as well be a hidden
 * route, as `/files/*path` is beside `/files/:id`.
 *
 * `recorded` starts with the busiest, and of several that are one endpoint to
 * the document the busiest is it.
 */
export function routesOf<Recorded extends Endpoint>(
  endpoints: DocumentedEndpoint[],
  recorded: Recorded[],
  globalPrefix: string,
): Map<string, Recorded> {
  const routes = new Map<string, Recorded>();
  for (const route of recorded) {
    const name = `${route.method} ${pathOfRoute(route.path)}`;
    if (!routes.has(name)) {
      routes.set(name, route);
    }
  }

  const found = new Map<string, Recorded>();
  // A document may leave out the prefix every route has.
  for (const prefix of ["", pathOfRoute(globalPrefix)]) {
    for (const { key, method, path } of endpoints) {
      const name = `${method} ${withoutLastSlash(prefix + path)}`;
      const route = routes.get(name);
      if (route && !found.has(key)) {
        found.set(key, route);
        routes.delete(name);
      }
    }
  }
  return found;
}
