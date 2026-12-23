import {
  describeSanitizedSqlStatement,
  describeSqlStatement,
  SqlDialect,
} from "./sql-statement.util.js";

const DIALECTS: SqlDialect[] = ["postgresql", "mysql"];

describe.each(DIALECTS)("describeSqlStatement (%s)", (dialect) => {
  it.each([
    [
      "select * from orders where id in (1, 2, 3, 4)",
      "SELECT orders",
      "select * from orders where id in (?)",
    ],
    [
      "SELECT * FROM public.orders WHERE id = ANY($1) AND tenant IN ($2, $3, $4)",
      "SELECT public.orders",
      "SELECT * FROM public.orders WHERE id = ANY($1) AND tenant IN ($n)",
    ],
    [
      "INSERT INTO `audit_log` (actor, note) VALUES ('kamil', 'it''s done')",
      "INSERT audit_log",
      "INSERT INTO `audit_log` (actor, note) VALUES (?)",
    ],
    [
      "UPDATE accounts SET balance = balance - 10.50 WHERE id = 7",
      "UPDATE accounts",
      "UPDATE accounts SET balance = balance - ? WHERE id = ?",
    ],
    [
      "DELETE FROM sessions WHERE token = 'abc'",
      "DELETE sessions",
      "DELETE FROM sessions WHERE token = ?",
    ],
    [
      "SELECT * FROM ONLY users WHERE id = 1",
      "SELECT users",
      "SELECT * FROM ONLY users WHERE id = ?",
    ],
    [
      "DELETE FROM ONLY sessions WHERE id = 1",
      "DELETE sessions",
      "DELETE FROM ONLY sessions WHERE id = ?",
    ],
    [
      "SELECT EXTRACT(EPOCH FROM created_at) AS ts FROM events WHERE id = 1",
      "SELECT events",
      "SELECT EXTRACT(EPOCH FROM created_at) AS ts FROM events WHERE id = ?",
    ],
    [
      "SELECT TRIM(BOTH ' ' FROM lower(name)) FROM users",
      "SELECT users",
      "SELECT TRIM(BOTH ? FROM lower(name)) FROM users",
    ],
    [
      "SELECT * FROM (SELECT id FROM orders) AS recent",
      "SELECT orders",
      "SELECT * FROM (SELECT id FROM orders) AS recent",
    ],
    [
      "SELECT * FROM ((SELECT a FROM b) UNION ALL (SELECT c FROM d)) AS u",
      "SELECT b",
      "SELECT * FROM ((SELECT a FROM b) UNION ALL (SELECT c FROM d)) AS u",
    ],
    [
      "SELECT COALESCE((SELECT max(x) FROM a), 0) AS m FROM b",
      "SELECT b",
      "SELECT COALESCE((SELECT max(x) FROM a), ?) AS m FROM b",
    ],
    [
      "SELECT * FROM (VALUES (1), (2)) AS v(id)",
      "SELECT",
      "SELECT * FROM (VALUES (?), (?)) AS v(id)",
    ],
    [
      "SELECT * FROM (a JOIN b ON a.id = b.a_id) WHERE a.x = 1",
      "SELECT",
      "SELECT * FROM (a JOIN b ON a.id = b.a_id) WHERE a.x = ?",
    ],
    ["BEGIN", "BEGIN", "BEGIN"],
    ["  ", "QUERY", ""],
  ])("%s", (sql, operation, statement) => {
    expect(describeSqlStatement(sql, dialect)).toEqual({
      operation,
      statement,
    });
  });

  it("drops comments, which is where taggers put request and user ids", () => {
    const { statement } = describeSqlStatement(
      "/* user:42 trace:abc */ SELECT 1 -- by kamil\nFROM dual",
      dialect,
    );
    expect(statement).toBe("SELECT ? FROM dual");
  });

  it("keeps digits that belong to identifiers", () => {
    expect(
      describeSqlStatement("SELECT col1 FROM table2 t0 WHERE t0.x = 5", dialect)
        .statement,
    ).toBe("SELECT col1 FROM table2 t0 WHERE t0.x = ?");
  });

  it("replaces a number the next word follows without a space", () => {
    expect(
      describeSqlStatement(
        "UPDATE t SET lat=51.501364,lng=-0.141588WHERE a=6.02e23AND b=1e-7OR c=.25AND d=1e5",
        dialect,
      ).statement,
    ).toBe("UPDATE t SET lat=?,lng=?WHERE a=?AND b=?OR c=.?AND d=?");
  });

  it("replaces a number whose point has no digit after it", () => {
    expect(
      describeSqlStatement(
        "INSERT INTO results VALUES (3.e15, -3.e+15, 3.E-15, 3., 3.0e15)",
        dialect,
      ).statement,
    ).toBe("INSERT INTO results VALUES (?)");
    expect(
      describeSqlStatement("SELECT 3.e15AND t1.e15, 1.x FROM t1", dialect)
        .statement,
    ).toBe("SELECT ?AND t1.e15, ?x FROM t1");
  });

  it("replaces hex and binary numbers", () => {
    expect(
      describeSqlStatement(
        "SELECT * FROM t WHERE hash = 0x5f4dcc3b5aa765d61d8327deb882cf99 AND flags = 0B1011 AND x = X'ff'",
        dialect,
      ).statement,
    ).toBe("SELECT * FROM t WHERE hash = ? AND flags = ? AND x = X?");
  });

  it("bounds what it ships", () => {
    const { statement } = describeSqlStatement(
      `SELECT ${"a, ".repeat(5000)} b FROM t`,
      dialect,
    );
    expect(statement.length).toBeLessThanOrEqual(2048);
  });

  // Only the first 8 KB is read, and a long comment or literal shrinks to
  // almost nothing: what the bound cut in two lands inside what is shipped.
  const comment = (length: number) => `/*${"x".repeat(length)}*/`;
  it.each([
    [`SELECT ${comment(8170)} 'secret-value' FROM t`, "SELECT ?"],
    [`SELECT ${comment(8172)} 'secret\\'s' FROM t`, "SELECT ?"],
    [`SELECT ${comment(8170)} $tag$secret body$tag$`, "SELECT ?"],
    [`SELECT ${comment(8170)} /* user:secret-value */`, "SELECT"],
    [`SELECT ${comment(8173)} 987654e2`, "SELECT ?"],
    [`SELECT ${comment(8172)} 987654e+2`, "SELECT ?"],
    [`SELECT ${comment(8172)} 987654e-2`, "SELECT ?"],
    [`SELECT ${comment(8170)} 98765.43e+2`, "SELECT ?"],
    [`SELECT ${comment(8171)} 987654e-25`, "SELECT ?"],
    [`SELECT ${comment(8176)} 3.e+15`, "SELECT ?"],
    [
      `INSERT INTO t (a, b) VALUES ('${"z".repeat(8150)}', 'secret-value')`,
      "INSERT INTO t (a, b) VALUES (?, ?",
    ],
  ])("ships no part of a value the input bound cuts: %#", (sql, statement) => {
    expect(describeSqlStatement(sql, dialect).statement).toBe(statement);
  });

  it.each([
    [
      "SELECT * FROM users WHERE pw = 'hunter2--x'\nAND id = 1",
      "SELECT * FROM users WHERE pw = ? AND id = ?",
    ],
    [
      "SELECT * FROM t WHERE name = 'secret-value",
      "SELECT * FROM t WHERE name = ?",
    ],
  ])(
    "reads a quote or comment marker inside another token as part of it: %s",
    (sql, statement) => {
      expect(describeSqlStatement(sql, dialect).statement).toBe(statement);
    },
  );

  it("redacts a token cut by the input bound in linear time", () => {
    const sql = `SELECT ${"a".repeat(8180)} , secret_column FROM t`;
    const timings: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const startedAt = performance.now();
      describeSqlStatement(sql, dialect);
      timings.push(performance.now() - startedAt);
    }
    expect(Math.min(...timings)).toBeLessThan(50);
    expect(describeSqlStatement(sql, dialect).statement).toBe(
      `SELECT ${"a".repeat(2041)}`,
    );
  });
});

describe("naming a SELECT with a subquery in it", () => {
  it.each([
    [
      "a subquery column",
      "SELECT u.id, (SELECT COUNT(*) FROM posts p WHERE p.author_id = u.id) AS posts FROM users u",
      "SELECT users",
    ],
    [
      "a subquery column in a derived table",
      "SELECT * FROM (SELECT u.id, (SELECT COUNT(*) FROM posts) AS posts FROM users u LIMIT 10) u LEFT JOIN roles r ON r.user_id = u.id",
      "SELECT users",
    ],
    [
      "a subquery column in a parenthesised union",
      "(SELECT id, (SELECT 1 FROM posts) AS posts FROM users) UNION SELECT id, 0 FROM admins",
      "SELECT users",
    ],
    [
      "a subquery column after one called from",
      'SELECT m."from", (SELECT COUNT(*) FROM posts) AS posts FROM users m',
      "SELECT users",
    ],
    [
      "a subquery column in the first half of a union",
      "SELECT 'all' AS kind, (SELECT COUNT(*) FROM users) AS n UNION ALL SELECT kind, n FROM stats",
      "SELECT users",
    ],
    [
      "a subquery column in the first of two statements",
      "SELECT (SELECT COUNT(*) FROM users) AS n; SELECT * FROM posts",
      "SELECT users",
    ],
    [
      "a derived table that opens with a CTE",
      "SELECT COUNT(*) FROM (WITH recent AS (SELECT * FROM users) SELECT * FROM recent) t",
      "SELECT users",
    ],
    [
      "a table only in a subquery column",
      "SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM posts) AS posts",
      "SELECT users",
    ],
    [
      "a table only in a condition",
      "SELECT 1 AS row_exists FROM (SELECT 1 AS dummy_column) dummy_table WHERE EXISTS (SELECT 1 FROM users)",
      "SELECT users",
    ],
  ])("%s", (_name, sql, operation) => {
    for (const dialect of DIALECTS) {
      expect(describeSqlStatement(sql, dialect).operation).toBe(operation);
    }
  });
});

describe("naming a statement longer than what is kept of it", () => {
  // What TypeORM selects for `find({ relations })`: every column, aliased.
  const columnsOf = (alias: string) =>
    Array.from(
      { length: 15 },
      (_, i) => `"${alias}"."column_${i}" AS "${alias}_column_${i}"`,
    ).join(", ");
  const joined = `SELECT ${columnsOf("Order")}, ${columnsOf("Order__Order_customer")}, ${columnsOf("Order__Order_items")}`;

  it("finds a table past the cut", () => {
    const described = describeSqlStatement(
      `${joined} FROM "orders" "Order" LEFT JOIN "customers" "Order__Order_customer" ON 1 = 1`,
      "postgresql",
    );
    expect(described.operation).toBe("SELECT orders");
    expect(described.statement).toHaveLength(2048);
    expect(described.statement).not.toContain("FROM");
  });

  it("reads the whole name of a table the cut falls in", () => {
    const padding = "a".repeat(2048 - "SELECT  FROM cust".length);
    const described = describeSqlStatement(
      `SELECT ${padding} FROM customers`,
      "postgresql",
    );
    expect(described.statement.endsWith("FROM cust")).toBe(true);
    expect(described.operation).toBe("SELECT customers");
  });

  it("takes no table from a subquery when the query's own is out of reach", () => {
    const padding = joined.slice("SELECT ".length);
    const sql = `${joined}, (SELECT COUNT(*) FROM "items") AS "n", ${padding}, ${padding}, ${padding} FROM "orders"`;
    expect(sql.lastIndexOf("FROM")).toBeGreaterThan(8192);
    expect(describeSqlStatement(sql, "postgresql").operation).toBe("SELECT");
  });

  it("names a SQL Server query the same way", () => {
    const query = joined.replace(/"(\w+)"/g, "[$1]");
    expect(
      describeSanitizedSqlStatement(`${query} FROM [dbo].[orders] [Order]`)
        .operation,
    ).toBe("SELECT dbo.orders");
  });
});

describe("describeSqlStatement for Postgres", () => {
  it.each([
    [
      `SELECT "u"."id" FROM "users" "u" WHERE "u"."email" = 'a@b.co' AND age > 21`,
      `SELECT "u"."id" FROM "users" "u" WHERE "u"."email" = ? AND age > ?`,
    ],
    ["SELECT $tag$secret 'text'$tag$, $$other$$", "SELECT ?, ?"],
    [
      "SELECT * FROM t WHERE a = 'secret-a$$b' AND b = $$secret-c$$",
      "SELECT * FROM t WHERE a = ? AND b = ?",
    ],
    [
      `SELECT "it's" FROM t WHERE name = 'secret-value'`,
      `SELECT "it's" FROM t WHERE name = ?`,
    ],
    [
      `SELECT "a--b" FROM t WHERE name = 'secret-value'`,
      `SELECT "a--b" FROM t WHERE name = ?`,
    ],
    // A backtick quotes nothing in Postgres: it is an operator character.
    [
      "SELECT * FROM docs WHERE content &` 'secret term' AND share_token = 'tok-123'",
      "SELECT * FROM docs WHERE content &` ? AND share_token = ?",
    ],
    [
      "SELECT * FROM d WHERE a &` 'x' /* user:42 */ AND b &` 'secret-value'",
      "SELECT * FROM d WHERE a &` ? AND b &` ?",
    ],
    // A plain string takes a backslash as it is. Whether `\'` ends one turns
    // on a session setting, so what follows such a string is not shipped.
    [
      "SELECT * FROM t WHERE path = 'C:\\' AND token = 'secret-value'",
      "SELECT * FROM t WHERE path = ?",
    ],
    [
      "SELECT * FROM t WHERE a = 'it\\'s' AND b = 'secret-value'",
      "SELECT * FROM t WHERE a = ?",
    ],
    [
      "SELECT 'C:\\path\\file' AS p, 'a\\\\' AS q FROM t",
      "SELECT ? AS p, ? AS q FROM t",
    ],
    [
      "SELECT E'it\\'s', e'\\\\', 'x' FROM t WHERE b = 'secret-value'",
      "SELECT E?, e?, ? FROM t WHERE b = ?",
    ],
    ["SELECT /* outer /* inner */ secret-value */ 1", "SELECT ?"],
    ["SELECT /* outer /* inner */ 1", "SELECT"],
    ["SELECT 5 # 3, 1_000_000, 0o17", "SELECT ? # ?, ?, ?"],
    ["SELECT a$b$c, $1 FROM t", "SELECT a$b$c, $1 FROM t"],
    // A tag is a letter, `_` or non-ASCII character, then any of those or
    // digits.
    [
      "INSERT INTO notes (body) VALUES ($q1$secret note$q1$)",
      "INSERT INTO notes (body) VALUES (?)",
    ],
    [
      "SELECT $body_2$it's secret$body_2$ FROM t WHERE b = 'secret-value'",
      "SELECT ? FROM t WHERE b = ?",
    ],
    [
      "SELECT $_1$secret$_1$, $é$secret$é$, $tag_ü9$secret$tag_ü9$",
      "SELECT ?, ?, ?",
    ],
    ["SELECT $q1$a $q$ b $q11$ secret$q1$ FROM t", "SELECT ? FROM t"],
    ["SELECT $q1$secret 'value", "SELECT ?"],
    ["SELECT $1, $2 FROM t WHERE a = $3", "SELECT $1, $2 FROM t WHERE a = $3"],
    // A line comment ends at a carriage return too, so what follows one is
    // read as SQL and its literals go.
    [
      "UPDATE notes -- edited\rSET body = 'Dear Ann,\nthe code is 4927'\rWHERE k = 'wk_live_5f'",
      "UPDATE notes SET body = ? WHERE k = ?",
    ],
    // Before Postgres 15, a number ends where its digits do, whatever
    // follows. After it, the statement is refused - and the span recorded.
    [
      "SELECT * FROM t WHERE ssn=219099999AND b=-0x1fOR c LIMIT 10OFFSET 20",
      "SELECT * FROM t WHERE ssn=?AND b=?OR c LIMIT ?OFFSET ?",
    ],
    // Not inside a quoted name, which may start with digits. A number on its
    // own in one goes, as it did before.
    [
      `SELECT "2fa_code", "order 66" FROM "2022_sales" WHERE id=7AND "3d" AND n = "4815162342" AND d = "2024-01-15"`,
      `SELECT "2fa_code", "order ?" FROM "2022_sales" WHERE id=?AND "3d" AND n = "?" AND d = "?-?-?"`,
    ],
    // A backtick quotes no name either.
    [
      "SELECT * FROM d WHERE a &` 42 AND b &`7",
      "SELECT * FROM d WHERE a &` ? AND b &`?",
    ],
  ])("%s", (sql, statement) => {
    expect(describeSqlStatement(sql, "postgresql").statement).toBe(statement);
  });
});

describe("describeSqlStatement for MySQL", () => {
  it.each([
    [
      "SELECT `it's` FROM t WHERE name = 'secret-value'",
      "SELECT `it's` FROM t WHERE name = ?",
    ],
    [
      `SELECT * FROM users WHERE email = "secret@example.com"`,
      "SELECT * FROM users WHERE email = ?",
    ],
    [`SELECT "a""b", "c'd", "it\\'s" FROM t`, "SELECT ?, ?, ? FROM t"],
    [
      "SELECT 'a\\\\', 'b' FROM t WHERE c = 'secret-value'",
      "SELECT ?, ? FROM t WHERE c = ?",
    ],
    // A backslash escapes a quote, unless the server runs with
    // NO_BACKSLASH_ESCAPES - then `'C:\'` is a whole string. Where such a
    // string ends is the server's to say, so nothing after it is shipped.
    [
      "UPDATE files SET opened_at = NOW() WHERE path = 'C:\\' AND tenant_key = 'tenant-secret'",
      "UPDATE files SET opened_at = NOW() WHERE path = ?",
    ],
    [
      `SELECT * FROM t WHERE path = "C:\\" AND k = "tenant-secret"`,
      "SELECT * FROM t WHERE path = ?",
    ],
    [
      "SELECT * FROM t WHERE a = 'it\\'s' AND b = 'secret-value'",
      "SELECT * FROM t WHERE a = ?",
    ],
    [`SELECT "it\\"s", "secret-value" FROM t`, "SELECT ?"],
    [
      "SELECT * FROM t WHERE a = 'x\\\\\\' AND b = 'secret-value'",
      "SELECT * FROM t WHERE a = ?",
    ],
    [
      "SELECT * FROM t WHERE id = 1 # user=secret@example.com",
      "SELECT * FROM t WHERE id = ?",
    ],
    [
      "SELECT * FROM t WHERE id = 1 # it's\nAND b = 'secret-value'",
      "SELECT * FROM t WHERE id = ? AND b = ?",
    ],
    ["SELECT /* outer /* inner */ 1", "SELECT ?"],
    ["SELECT a$$b$$, $$c FROM t", "SELECT a$$b$$, $$c FROM t"],
    // `--` opens a comment only before whitespace or a control character:
    // `credit--5` is `credit - -5`, and what follows it is still SQL.
    [
      "UPDATE accounts SET credit=credit--5, memo='see ticket\nsecret line' WHERE account_key='secret-key'",
      "UPDATE accounts SET credit=credit-?, memo=? WHERE account_key=?",
    ],
    [
      "SELECT credit--5 /* user:42\nsession:abc */ FROM t",
      "SELECT credit-? FROM t",
    ],
    ["SELECT 1 --\tuser=secret@example.com\nFROM t", "SELECT ? FROM t"],
    ["SELECT 1 --\r\nFROM t", "SELECT ? FROM t"],
    ["SELECT 1 --", "SELECT ?"],
    // The comment ends at the line feed that makes it one.
    [
      "SELECT * --\nFROM t WHERE a = 'x\ny' AND k = 'secret-value'",
      "SELECT * FROM t WHERE a = ? AND k = ?",
    ],
    // Only a line feed ends a MySQL comment: a carriage return does not.
    [
      "SELECT * FROM t -- user=secret@example.com\rAND id = 1\nWHERE a = 'secret-value'",
      "SELECT * FROM t WHERE a = ?",
    ],
    ["SELECT 1 # user=secret\r'it''s'\nFROM t", "SELECT ? FROM t"],
    // A name may start with digits, also after the point of a qualified one.
    [
      "SELECT 2fa_code, t.2fa_code, `t`.2fa_code FROM t WHERE 0x1fz = 1",
      "SELECT 2fa_code, t.2fa_code, `t`.2fa_code FROM t WHERE 0x1fz = ?",
    ],
    [
      "SELECT `1.5x`, `order 66` FROM `2022_sales` WHERE id=7.0AND `3d` AND n = `4815162342`",
      "SELECT `?.5x`, `order ?` FROM `2022_sales` WHERE id=?AND `3d` AND n = `?`",
    ],
    // Digits run into a word are a name to MySQL, and are kept as one.
    [
      "SELECT * FROM t WHERE a=219099999AND b=1",
      "SELECT * FROM t WHERE a=219099999AND b=?",
    ],
  ])("%s", (sql, statement) => {
    expect(describeSqlStatement(sql, "mysql").statement).toBe(statement);
  });
});
