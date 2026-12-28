import { AsyncResource } from "node:async_hooks";
import {
  describeMssqlStatement,
  hasQuotedIdentifiers,
} from "./mssql.integration.js";
import {
  OpenOutgoingSpan,
  OutgoingSpanRecorder,
} from "./outgoing-span.recorder.js";
import { patchMethod } from "./patch-method.util.js";

type Callback = (this: unknown, error?: unknown, ...rest: any[]) => unknown;

interface TediousConnection {
  config?: { options?: { enableQuotedIdentifier?: boolean | null } };
}

interface TediousRequest {
  sqlTextOrProcedure?: unknown;
  /** What the connection calls once the request has completed or failed. */
  callback?: Callback;
}

type RecordedRequest = TediousRequest & { sqlTextOrProcedure: string };

interface TediousModule {
  Connection?: { prototype?: object };
}

/** The registry `mssql` numbers its objects in, `IDS` in its `lib/utils`. */
interface MssqlUtils {
  IDS?: { get?: (object: object) => unknown };
}

/** Looks an object up in that registry, one per copy of `mssql`. */
const mssqlIdLookups = new Set<(object: object) => unknown>();

/**
 * Learns which connections are `mssql`'s: it runs on tedious too, and
 * `patchMssql` already records its queries.
 */
export function skipMssqlConnections({ IDS }: MssqlUtils): boolean {
  if (typeof IDS?.get !== "function") {
    return false;
  }
  mssqlIdLookups.add(IDS.get);
  return true;
}

function isMssqlConnection(connection: object): boolean {
  return [...mssqlIdLookups].some((idOf) => idOf(connection) !== undefined);
}

/** The async context each request was queued in, by Knex. */
const callers = new WeakMap<object, AsyncResource>();

interface KnexClient {
  prototype?: object;
}

/**
 * Knex holds back the queries of a busy connection and sends each one from the
 * callback of another, which may belong to another request.
 */
export function patchKnexQueue(Client: KnexClient): boolean {
  return patchMethod(
    Client.prototype,
    "_enqueueRequest",
    (original) =>
      function (this: unknown, ...args: any[]) {
        callers.set(args[0], new AsyncResource("ObserveKnexQueue"));
        return original.apply(this, args);
      },
  );
}

function runAsCaller<T>(request: object | undefined, send: () => T): T {
  const caller = request && callers.get(request);
  return caller ? caller.runInAsyncScope(send) : send();
}

/**
 * Query spans for what runs on tedious without `mssql`: Knex, Sequelize,
 * Kysely and MikroORM's SQL Server driver.
 *
 * Preparing and unpreparing a statement are bookkeeping and record nothing:
 * `execute` runs what was prepared, and is named after it.
 */
export function patchTedious(
  tedious: TediousModule,
  recorder: OutgoingSpanRecorder,
): boolean {
  const wrap = (isProcedure: boolean) => (original: (...args: any[]) => any) =>
    function (this: TediousConnection, ...args: any[]) {
      const request: TediousRequest | undefined = args[0];
      const send = () => original.apply(this, args);
      return runAsCaller(request, () =>
        shouldRecord(this, request) && recorder.isRecording()
          ? record(
              openSpan(recorder, this, request, isProcedure),
              request,
              send,
            )
          : send(),
      );
    };

  const prototype = tedious.Connection?.prototype;
  const patched = [
    patchMethod(prototype, "execSql", wrap(false)),
    patchMethod(prototype, "execSqlBatch", wrap(false)),
    patchMethod(prototype, "execute", wrap(false)),
    patchMethod(prototype, "callProcedure", wrap(true)),
  ];
  return patched.some(Boolean);
}

/**
 * Kysely's check of a pooled connection before each query, and the statement
 * tedious opens a bulk load with. `mssql`'s spans have neither.
 */
const BOOKKEEPING = /^(?:select 1$|insert bulk )/;

function shouldRecord(
  connection: TediousConnection,
  request: TediousRequest | undefined,
): request is RecordedRequest {
  const sql = request?.sqlTextOrProcedure;
  return (
    typeof sql === "string" &&
    !BOOKKEEPING.test(sql) &&
    !isMssqlConnection(connection)
  );
}

function record<T>(
  span: OpenOutgoingSpan | undefined,
  request: TediousRequest,
  send: () => T,
): T {
  endWithRequest(span, request);
  try {
    return send();
  } catch (error) {
    span?.end(error);
    throw error;
  }
}

function openSpan(
  recorder: OutgoingSpanRecorder,
  connection: TediousConnection,
  { sqlTextOrProcedure: sql }: RecordedRequest,
  isProcedure: boolean,
): OpenOutgoingSpan | undefined {
  const { operation, statement } = describeMssqlStatement(
    isProcedure ? `EXEC ${sql}` : sql,
    hasQuotedIdentifiers(connection.config?.options),
    !isProcedure,
  );
  return recorder.open("mssql", operation, {
    "db.system": "mssql",
    ...(statement !== undefined && { "db.statement": statement }),
  });
}

/**
 * Ends `span` when the request completes. A prepared request runs again, so
 * its callback is put back.
 */
function endWithRequest(
  span: OpenOutgoingSpan | undefined,
  request: TediousRequest,
) {
  const callback = request.callback;
  if (!span || typeof callback !== "function") {
    return;
  }
  request.callback = function (this: unknown, error?: unknown, ...rest) {
    request.callback = callback;
    span.end(error);
    return callback.call(this, error, ...rest);
  };
}
