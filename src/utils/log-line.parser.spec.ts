import { hostname } from "node:os";
import { parseLogLine, stripAnsi } from "./log-line.parser.js";

/**
 * Anything that writes to stdout ends up in this path, so the parser has to cope
 * with three shapes at once: Nest's JSON logger, its text logger, and lines that
 * are neither. The governing rule is that nothing is dropped for being
 * unparseable - a log the agent does not understand is still the log someone is
 * looking for.
 */
describe("parseLogLine", () => {
  describe("structured JSON lines", () => {
    it("maps the modelled fields", () => {
      const parsed = parseLogLine(
        JSON.stringify({
          level: "warn",
          message: "disk almost full",
          context: "HealthService",
          traceId: "trace-1",
        }),
      );

      expect(parsed).toMatchObject({
        level: "warn",
        message: "disk almost full",
        context: "HealthService",
        traceId: "trace-1",
      });
    });

    it("keeps unmodelled keys as attributes", () => {
      const parsed = parseLogLine(
        JSON.stringify({
          level: "info",
          message: "order placed",
          orderId: "o-1",
          amount: 42,
        }),
      );

      expect(parsed.attributes).toMatchObject({ orderId: "o-1", amount: 42 });
      // Fields that have their own column must not be duplicated into the blob.
      expect(parsed.attributes).not.toHaveProperty("message");
      expect(parsed.attributes).not.toHaveProperty("level");
    });

    it("keeps the level of a record whose message is an object", () => {
      // What Nest's JSON logger writes for `logger.error({ ... })`.
      const parsed = parseLogLine(
        JSON.stringify({
          level: "error",
          pid: 1,
          timestamp: 1,
          message: { orderId: "o-1", reason: "card declined" },
          context: "OrdersService",
          traceId: "trace-1",
        }),
      );

      expect(parsed).toMatchObject({
        level: "error",
        context: "OrdersService",
        traceId: "trace-1",
        message: '{"orderId":"o-1","reason":"card declined"}',
        format: "json",
      });
      expect(parsed.attributes).toBeUndefined();
    });

    it("leaves a record whose message is too deep to stringify to the text path", () => {
      const depth = 20_000;
      const line = `{"level":"error","message":${'{"a":'.repeat(depth)}1${"}".repeat(depth)}}`;

      expect(parseLogLine(line)).toEqual({ message: line, format: "plain" });
    });

    it("does not read a non-string message without a level as a log record", () => {
      const line = JSON.stringify({ message: { id: 1 } });

      expect(parseLogLine(line)).toEqual({ message: line, format: "plain" });
    });

    it("does not treat arbitrary JSON as a log record", () => {
      const line = JSON.stringify([1, 2, 3]);

      expect(parseLogLine(line).message).toBe(line);
    });

    it("falls back to the raw line for malformed JSON", () => {
      const line = '{"level":"info","message":';

      expect(parseLogLine(line).message).toBe(line);
    });

    it.each([
      ["info", "log"],
      ["INFO", "log"],
      ["warning", "warn"],
      ["trace", "verbose"],
      ["Error", "error"],
    ])("maps the level %s onto %s", (written, mapped) => {
      const parsed = parseLogLine(
        JSON.stringify({ level: written, message: "order placed" }),
      );

      // The collector accepts Nest's levels only, and refuses the whole batch
      // - traces and metrics included - over any other.
      expect(parsed.level).toBe(mapped);
    });

    it("keeps a level the collector does not model as an attribute", () => {
      const named = parseLogLine(
        JSON.stringify({ level: "notice", message: "disk at 80%" }),
      );
      const numeric = parseLogLine(
        JSON.stringify({ level: 30, message: "disk at 80%" }),
      );

      // It cannot ride in `level`, but it is still what the line said.
      expect(named.level).toBeUndefined();
      expect(named.attributes).toEqual({ level: "notice" });
      expect(numeric.level).toBeUndefined();
      expect(numeric.attributes).toEqual({ level: 30 });
    });
  });

  describe("pino's records", () => {
    const record = (fields: Record<string, unknown>) =>
      parseLogLine(
        JSON.stringify({ time: 1, pid: 1, hostname: hostname(), ...fields }),
      );

    it("reads the message, the context and the fields", () => {
      expect(
        record({
          level: 40,
          context: "OrdersService",
          orderId: "o-1",
          msg: "low stock",
        }),
      ).toEqual({
        level: "warn",
        context: "OrdersService",
        traceId: undefined,
        message: "low stock",
        attributes: { orderId: "o-1" },
        format: "json",
      });
    });

    it.each([
      [10, "verbose"],
      [20, "debug"],
      [30, "log"],
      [40, "warn"],
      [50, "error"],
      [60, "fatal"],
      ["info", "log"],
    ])("maps the level %s onto %s", (written, mapped) => {
      expect(record({ level: written, msg: "order placed" }).level).toBe(
        mapped,
      );
    });

    it("keeps a custom level as an attribute", () => {
      const parsed = record({ level: 35, msg: "order placed" });

      expect(parsed.level).toBeUndefined();
      expect(parsed.attributes).toEqual({ level: 35 });
    });

    it("reads an object logged without a message as the message", () => {
      const parsed = record({ level: 20, orderId: "o-1" });

      expect(parsed).toMatchObject({
        level: "debug",
        message: '{"orderId":"o-1"}',
      });
      expect(parsed.attributes).toBeUndefined();
    });

    it("reads a message written under another key, and keeps a field of that name", () => {
      expect(record({ level: 50, message: "declined" }).message).toBe(
        "declined",
      );
      expect(
        record({ level: 50, message: "declined", msg: "payment failed" }),
      ).toMatchObject({
        message: "payment failed",
        attributes: { message: "declined" },
      });
    });

    it("reads a record without pino's own time, or with named levels", () => {
      const base = { pid: 1, hostname: hostname(), context: "Orders" };

      for (const fields of [
        { level: 30, timestamp: "2026-12-23T10:00:00Z", msg: "placed" },
        { level: "info", msg: "placed" },
      ]) {
        const line = JSON.stringify({ ...base, ...fields });
        expect(parseLogLine(line)).toMatchObject({
          level: "log",
          context: "Orders",
          message: "placed",
        });
      }
      expect(
        parseLogLine(JSON.stringify({ ...base, level: "info", id: 1 })),
      ).toMatchObject({ level: "log", message: '{"id":1}' });
    });

    it("keeps a field named like one of pino's or of the parser's", () => {
      const fields = { hostname: "db-1", traceId: "t-1", context: { id: 1 } };
      const parsed = record({ level: 50, msg: "refused", ...fields });

      expect(parsed.attributes).toEqual(fields);
      expect(parsed.traceId).toBeUndefined();
    });

    it("keeps only the masked URL of a request, not its parsed query", () => {
      const line = JSON.stringify({
        level: 30,
        time: 1,
        req: {
          method: "GET",
          url: "/callback?code=secret",
          query: { code: "secret" },
          headers: { referer: "/login?code=secret", host: "api" },
        },
        msg: "request completed",
      });

      expect(
        parseLogLine(line, (url) => url.replace("secret", "***")).attributes,
      ).toEqual({
        req: {
          method: "GET",
          url: "/callback?code=***",
          headers: { referer: "/login?code=***", host: "api" },
        },
      });
    });

    it("leaves another logger's record its own message", () => {
      const parsed = parseLogLine(
        JSON.stringify({ level: "info", message: "sent", msg: "sms text" }),
      );

      expect(parsed.message).toBe("sent");
      expect(parsed.attributes).toEqual({ msg: "sms text" });
    });
  });

  describe("Nest text lines", () => {
    it("extracts level, context and message", () => {
      const parsed = parseLogLine(
        "[Nest] 1234  - 07/29/2026, 10:42:18 AM     LOG [AppController] handling request",
      );

      // The level is normalised to lower case, matching the LogLevel the
      // ingestion DTO accepts.
      expect(parsed).toMatchObject({
        level: "log",
        context: "AppController",
        message: "handling request",
      });
    });

    it("copes with a line that has no context bracket", () => {
      // `logger.log()` without a context omits it entirely.
      const parsed = parseLogLine(
        "[Nest] 1234  - 07/29/2026, 10:42:18 AM     WARN something happened",
      );

      expect(parsed.level).toBe("warn");
      expect(parsed.message).toBe("something happened");
      expect(parsed.context).toBeUndefined();
    });

    it.each([
      ["FATAL", "fatal"],
      ["ERROR", "error"],
      ["WARN", "warn"],
      ["LOG", "log"],
      ["DEBUG", "debug"],
      ["VERBOSE", "verbose"],
    ])("recognises %s and normalises it to %s", (printed, normalised) => {
      const parsed = parseLogLine(
        `[Nest] 1  - 07/29/2026, 10:42:18 AM     ${printed} [Ctx] message`,
      );

      expect(parsed.level).toBe(normalised);
    });

    it("recognises VERBOSE as Nest prints it", () => {
      // Nest right-aligns the level in seven columns, and VERBOSE fills all
      // seven - one space after the timestamp, where every other level gets
      // several.
      const parsed = parseLogLine(
        "[Nest] 1234  - 07/29/2026, 10:42:18 AM VERBOSE [CacheService] warmed",
      );

      expect(parsed).toMatchObject({
        level: "verbose",
        context: "CacheService",
        message: "warmed",
      });
    });

    it("reads a line of a logger with a prefix of its own", () => {
      // `new ConsoleLogger({ prefix: "Orders API" })`
      const parsed = parseLogLine(
        "[Orders API] 1234  - 07/29/2026, 10:42:18 AM   ERROR [PaymentsService] card declined",
      );

      expect(parsed).toMatchObject({
        level: "error",
        context: "PaymentsService",
        message: "card declined",
        format: "nest",
      });
    });

    it("keeps a multi-line message intact", () => {
      const parsed = parseLogLine(
        "[Nest] 1  - 07/29/2026, 10:42:18 AM     ERROR [Ctx] failed\n  at foo\n  at bar",
      );

      // A stack trace is the most valuable part of an error line; truncating at
      // the first newline would discard it.
      expect(parsed.message).toContain("at foo");
      expect(parsed.message).toContain("at bar");
    });

    it("recovers a trace id appended as a suffix", () => {
      const parsed = parseLogLine(
        "[Nest] 1  - 07/29/2026, 10:42:18 AM     LOG [Ctx] done Trace ID: abc-123",
      );

      // The async context may be gone by the time the forwarder sees the line,
      // so the suffix is how the trace survives.
      expect(parsed.traceId).toBe("abc-123");
      expect(parsed.message).not.toContain("Trace ID");
    });

    it("hands back the ending it cut the trace id from", () => {
      // It may be the message's own, and whoever redacts the message has to
      // see it whole.
      const parsed = parseLogLine(
        "[Nest] 1  - 07/29/2026, 10:42:18 AM     LOG [Ctx] done   Trace ID: abc-123",
      );

      expect(parsed.message + parsed.traceIdSuffix).toBe(
        "done   Trace ID: abc-123",
      );
      expect(parseLogLine("[Nest] 1  - x  LOG done").traceIdSuffix).toBe(
        undefined,
      );
    });

    it.each([
      ["no space after the marker", "done Trace ID:abc-123", "done"],
      ["nothing before the marker", "Trace ID: abc-123", ""],
      [
        "an earlier marker in the message",
        "retried Trace ID: old Trace ID: abc-123",
        "retried Trace ID: old",
      ],
    ])("recovers the suffix with %s", (_, rest, message) => {
      const parsed = parseLogLine(
        `[Nest] 1  - 07/29/2026, 10:42:18 AM     LOG [Ctx] ${rest}`,
      );

      expect(parsed.traceId).toBe("abc-123");
      expect(parsed.message).toBe(message);
    });

    it("leaves a marker followed by more than one token in the message", () => {
      const parsed = parseLogLine(
        "[Nest] 1  - 07/29/2026, 10:42:18 AM     LOG [Ctx] see Trace ID: abc for details",
      );

      // Only a suffix is the logger's; this is the message talking.
      expect(parsed.traceId).toBeUndefined();
      expect(parsed.message).toBe("see Trace ID: abc for details");
    });
  });

  describe("pathological lines", () => {
    /**
     * Parsing runs synchronously inside `process.stdout.write`, so its cost is
     * the event loop's - and whoever gets text into a logged value shapes the
     * line. Every case here held the loop under the patterns this replaced.
     */
    const expectLinear = (line: string) => {
      const startedAt = performance.now();

      parseLogLine(line);

      expect(performance.now() - startedAt).toBeLessThan(250);
    };

    it.each([
      ["spaces", " "],
      ["tabs", "\t"],
    ])("rejects a [Nest] line that runs into %s in linear time", (_, unit) => {
      // Cubic under the pattern this replaced: ~15s for this input.
      expectLinear(`[Nest] 1 - ${unit.repeat(3_000)}x`);
    });

    it("parses a level line carrying a long run of whitespace in linear time", () => {
      // Quadratic under the trace id pattern this replaced: ~9s for this input.
      expectLinear(
        `[Nest] 1  - 07/29/2026, 10:42:18 AM     LOG [Ctx] q=${" ".repeat(64_000)}x`,
      );
    });

    it("parses a VERBOSE line carrying a long run of whitespace in linear time", () => {
      // Quadratic under the pattern this replaced, which never found the level
      // and scanned the whole run for one: ~8s for this input.
      expectLinear(
        `[Nest] 1  - 07/29/2026, 10:42:18 AM VERBOSE [Ctx] q=${" ".repeat(64_000)}x`,
      );
    });
  });

  describe("unrecognised lines", () => {
    it.each([
      "plain stdout output",
      "  ",
      "npm warn deprecated package@1.0.0",
      "> observe-api@1.0.0 start",
    ])("forwards %s with its full text as the message", (line) => {
      expect(parseLogLine(line).message).toBe(line.trimEnd());
    });

    it("never returns undefined for the message", () => {
      for (const line of ["", "{}", "[]", "null", "[Nest]"]) {
        expect(typeof parseLogLine(line).message).toBe("string");
      }
    });
  });

  describe("a bracket read as the context", () => {
    it("is kept in one piece with the message as well", () => {
      // Only a guess at a context: `Logger.log("[1, 2] done")` prints the
      // same line. Whoever redacts the halves needs the whole.
      expect(
        parseLogLine(
          "[Nest] 1234  - 07/29/2026, 10:42:18 AM     LOG [1, 2]  done Trace ID: abc-123",
        ),
      ).toMatchObject({
        context: "1, 2",
        message: "done",
        unsplit: "[1, 2]  done",
        traceId: "abc-123",
      });
    });

    it("is not there for a line without one", () => {
      expect(
        parseLogLine("[Nest] 1234  - 07/29/2026, 10:42:18 AM     LOG done")
          .unsplit,
      ).toBeUndefined();
    });
  });

  describe("format", () => {
    it("says what a line was read as", () => {
      expect(parseLogLine('{"level":"info","message":"ready"}').format).toBe(
        "json",
      );
      expect(
        parseLogLine("[Nest] 1  - 07/29/2026, 10:42:18 AM     LOG ready")
          .format,
      ).toBe("nest");
      expect(parseLogLine("    at main (main.ts:4:9)").format).toBe("plain");
      // JSON, but not a log record: the text path has it.
      expect(parseLogLine('{"status":"ok"}').format).toBe("plain");
    });
  });

  describe("ANSI handling", () => {
    it("strips colour codes", () => {
      expect(stripAnsi("[32mgreen[39m")).toBe("green");
    });

    it("removes colour before parsing", () => {
      const parsed = parseLogLine(
        "[32m[Nest] 1  - 07/29/2026, 10:42:18 AM     LOG[39m [Ctx] coloured",
      );

      expect(parsed.level).toBe("log");
      expect(parsed.message).toBe("coloured");
    });

    it("leaves ordinary text alone", () => {
      // A tighter pattern than a general ANSI stripper, so it cannot eat real
      // log content that happens to contain brackets.
      expect(stripAnsi("array[0] and cost[USD]")).toBe(
        "array[0] and cost[USD]",
      );
    });

    it("strips the cursor and erase moves a progress bar writes", () => {
      expect(
        stripAnsi("\x1b[2K\x1b[1G\x1b[38;2;255;0;0m50%\x1b[0m\x1b[H\x1b[2J"),
      ).toBe("50%");
    });

    it("takes no letter of the text after a sequence that is not one", () => {
      // The escape can come from a client, in front of the application's own
      // `Password=`: eating its `P` left a name no rule calls a credential.
      expect(stripAnsi("User Id=acme\x1b[;Password=x")).toBe(
        "User Id=acme\x1b[;Password=x",
      );
      expect(stripAnsi("id=\x1b[1;Password=x")).toBe("id=\x1b[1;Password=x");
      expect(stripAnsi("\x1b[Token: abc")).toBe("\x1b[Token: abc");
    });
  });
});
