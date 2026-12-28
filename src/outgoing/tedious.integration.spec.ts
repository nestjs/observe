import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { Connection, Request, TYPES } from "tedious";
import { OutgoingSpanRecorder } from "./outgoing-span.recorder.js";
import {
  patchKnexQueue,
  patchTedious,
  skipMssqlConnections,
} from "./tedious.integration.js";

/** A recorder that remembers each span and what it ended with. */
function createRecorder({ recording = true } = {}) {
  const spans: Array<{ name: string; statement: unknown; ends: unknown[] }> =
    [];
  const recorder = {
    isRecording: () => recording,
    open: (_className: string, name: string, tags: Record<string, unknown>) => {
      const ends: unknown[] = [];
      spans.push({ name, statement: tags["db.statement"], ends });
      return { spanId: "span", end: (error?: unknown) => ends.push(error) };
    },
  } as unknown as OutgoingSpanRecorder;
  return { recorder, spans };
}

type Outcome = Error | undefined;

/** A connection whose requests complete with `outcome` instead of being sent. */
function createConnection(outcome?: Outcome, options = {}) {
  class OfflineConnection extends Connection {
    makeRequest(request: Request) {
      queueMicrotask(() =>
        (request as unknown as { callback: (e?: Error) => void }).callback(
          outcome,
        ),
      );
    }
  }
  return new OfflineConnection({ server: "127.0.0.1", options });
}

/** Runs `sql` with one of the connection's methods, until its callback is called. */
function run(
  connection: Connection,
  method: "execSql" | "execSqlBatch" | "callProcedure",
  sql: string,
  addParameters: (request: Request) => void = () => {},
) {
  return new Promise<Error | null | undefined>((resolve) => {
    const request = new Request(sql, resolve);
    addParameters(request);
    connection[method](request);
  });
}

describe("patchTedious", () => {
  it("records a query without the values of its literals and parameters", async () => {
    const { recorder, spans } = createRecorder();
    expect(patchTedious({ Connection }, recorder)).toBe(true);

    await run(
      createConnection(),
      "execSql",
      "SELECT * FROM [orders] WHERE id = @id AND note = N'private'",
      (request) => request.addParameter("id", TYPES.Int, 123456),
    );

    expect(spans).toEqual([
      {
        name: "SELECT orders",
        statement: "SELECT * FROM [orders] WHERE id = @id AND note = ?",
        ends: [undefined],
      },
    ]);
  });

  it("records a batch and a procedure call under their own names", async () => {
    const { recorder, spans } = createRecorder();
    patchTedious({ Connection }, recorder);
    const connection = createConnection();

    await run(connection, "execSqlBatch", "UPDATE orders SET total = 42");
    await run(connection, "callProcedure", "dbo.GetOrders");

    expect(spans).toEqual([
      {
        name: "UPDATE orders",
        statement: "UPDATE orders SET total = ?",
        ends: [undefined],
      },
      {
        name: "EXEC dbo.GetOrders",
        statement: "EXEC dbo.GetOrders",
        ends: [undefined],
      },
    ]);
  });

  it("ends the span with the error the request fails with", async () => {
    const { recorder, spans } = createRecorder();
    patchTedious({ Connection }, recorder);
    const failure = new Error("Invalid object name");

    await expect(
      run(createConnection(failure), "execSql", "SELECT * FROM missing"),
    ).resolves.toBe(failure);
    expect(spans[0].ends).toEqual([failure]);
  });

  it("ends the span of a request refused for a parameter, which is never sent", async () => {
    const { recorder, spans } = createRecorder();
    patchTedious({ Connection }, recorder);

    const error = await run(
      createConnection(),
      "execSql",
      "SELECT * FROM orders WHERE id = @id",
      (request) => request.addParameter("id", TYPES.Int, "not a number"),
    );

    expect(error).toMatchObject({ code: "EPARAM" });
    expect(spans[0].ends).toEqual([error]);
  });

  it("records each run of a prepared statement, not its preparation", async () => {
    const { recorder, spans } = createRecorder();
    patchTedious({ Connection }, recorder);
    const connection = createConnection();
    let completed = () => {};
    const request = new Request("SELECT sku FROM orders WHERE id = @id", () =>
      completed(),
    );
    request.addParameter("id", TYPES.Int, undefined);

    await new Promise<void>((resolve) => {
      request.on("prepared", resolve);
      connection.prepare(request);
    });
    for (const id of [1, 2]) {
      await new Promise<void>((resolve) => {
        completed = resolve;
        connection.execute(request, { id });
      });
    }

    const execution = {
      name: "SELECT orders",
      statement: "SELECT sku FROM orders WHERE id = @id",
      ends: [undefined],
    };
    expect(spans).toEqual([execution, execution]);
  });

  it("reads double quotes as the connection does", async () => {
    const { recorder, spans } = createRecorder();
    patchTedious({ Connection }, recorder);
    const sql = 'SELECT * FROM orders WHERE note = "private"';

    await run(createConnection(), "execSql", sql);
    await run(
      createConnection(undefined, { enableQuotedIdentifier: false }),
      "execSql",
      sql,
    );

    expect(spans.map(({ statement }) => statement)).toEqual([
      sql,
      "SELECT * FROM orders WHERE note = ?",
    ]);
  });

  it("records nothing outside a trace, and still runs the query", async () => {
    const { recorder, spans } = createRecorder({ recording: false });
    patchTedious({ Connection }, recorder);

    await expect(
      run(createConnection(), "execSql", "SELECT 1"),
    ).resolves.toBeUndefined();
    expect(spans).toEqual([]);
  });

  it("leaves the connections of mssql's pools to mssql's own spans", async () => {
    const { recorder, spans } = createRecorder();
    patchTedious({ Connection }, recorder);
    const utils = createRequire(import.meta.url)("mssql/lib/utils") as {
      IDS: { add(object: object, type: string): void };
    };
    expect(skipMssqlConnections(utils as never)).toBe(true);
    const connection = createConnection();
    utils.IDS.add(connection, "Connection");

    await run(connection, "execSql", "SELECT * FROM orders");
    await run(createConnection(), "execSql", "SELECT * FROM invoices");

    expect(spans.map(({ name }) => name)).toEqual(["SELECT invoices"]);
  });

  it("records a query Knex held back under the method that made it", async () => {
    const caller = new AsyncLocalStorage<string>();
    const opened: Array<[string | undefined, string]> = [];
    const recorder = {
      isRecording: () => true,
      open: (_className: string, name: string) => {
        opened.push([caller.getStore(), name]);
      },
    } as unknown as OutgoingSpanRecorder;
    /** Sends the last request queued when the one before completes, as Knex does. */
    class KnexClient {
      private readonly queue: Request[] = [];
      private busy = false;

      constructor(private readonly connection: Connection) {}

      query(sql: string) {
        return new Promise<void>((resolve) => {
          const request = new Request(sql, () => {
            this.busy = false;
            this.sendNext();
            resolve();
          });
          this._enqueueRequest(request);
        });
      }

      _enqueueRequest(request: Request) {
        this.queue.push(request);
        this.sendNext();
      }

      private sendNext() {
        const request = this.busy ? undefined : this.queue.pop();
        if (request) {
          this.busy = true;
          this.connection.execSql(request);
        }
      }
    }
    patchTedious({ Connection }, recorder);
    expect(patchKnexQueue(KnexClient)).toBe(true);
    const client = new KnexClient(createConnection());

    await Promise.all(
      ["orders", "stock", "users"].map((table) =>
        caller.run(table, () => client.query(`SELECT * FROM ${table}`)),
      ),
    );

    expect(opened).toEqual([
      ["orders", "SELECT orders"],
      ["users", "SELECT users"],
      ["stock", "SELECT stock"],
    ]);
  });

  it("leaves out Kysely's connection check and the opening of a bulk load", async () => {
    const { recorder, spans } = createRecorder();
    patchTedious({ Connection }, recorder);
    const connection = createConnection();

    await run(connection, "execSql", "select 1");
    await run(connection, "execSqlBatch", "insert bulk orders([id] int)");
    await run(connection, "execSql", "select 1 as total from orders");

    expect(spans.map(({ name }) => name)).toEqual(["SELECT orders"]);
  });
});
