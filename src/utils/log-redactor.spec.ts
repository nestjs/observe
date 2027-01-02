import { inspect } from "node:util";
import { LogRedactor } from "./log-redactor.js";

/**
 * Redaction runs in the emitting process, on the way into the shared buffer.
 * Anything it misses has already crossed the network and been persisted by the
 * time anyone could scrub it, so the cases below are about what actually leaves
 * the process - not about tidy output.
 */
describe("LogRedactor", () => {
  const redactor = new LogRedactor();

  describe("key=value in free text", () => {
    it.each([
      ["password=hunter2", "password"],
      ["passwd=hunter2", "passwd"],
      ["pwd=hunter2", "pwd"],
      ["secret=s3cr3t", "secret"],
      ["token=abc123def", "token"],
      ["access_token=abc123def", "access_token"],
      ["refresh-token=abc123def", "refresh-token"],
      ["api_key=abc123def", "api_key"],
      ["apiKey=abc123def", "apiKey"],
      ["private_key=abc123def", "private_key"],
      ["session_id=abc123def", "session_id"],
    ])("masks the value in %s", (line, key) => {
      const output = redactor.redactMessage(`user login ${line} ok`);

      expect(output).not.toContain("hunter2");
      expect(output).not.toContain("s3cr3t");
      expect(output).not.toContain("abc123def");
      // The key survives: a line reading `password=[REDACTED]` says what was
      // removed, where a vanished pair says nothing.
      expect(output).toContain(key);
      expect(output).toContain("[REDACTED]");
    });

    it("handles JSON-style quoting", () => {
      const output = redactor.redactMessage('{"password": "hunter2"}');

      expect(output).not.toContain("hunter2");
      expect(output).toContain("password");
    });

    it("is case-insensitive on the key", () => {
      expect(redactor.redactMessage("PASSWORD=hunter2")).not.toContain(
        "hunter2",
      );
      expect(redactor.redactMessage("ApiKey=hunter2")).not.toContain("hunter2");
    });

    it("masks every occurrence, not just the first", () => {
      const output = redactor.redactMessage(
        "password=first and password=second",
      );

      expect(output).not.toContain("first");
      expect(output).not.toContain("second");
    });
  });

  describe("key=value edge cases", () => {
    it("reads a quoted value past the quotes it escapes", () => {
      const output = redactor.redactMessage(
        String.raw`Login refused: {"user":"bob","password":"Tr0\"ub4dor-correct-horse"}`,
      );

      expect(output).not.toMatch(/Tr0|horse/);
      expect(output).toContain('"user":"bob"');
    });

    it("masks pairs in JSON that is itself inside a string", () => {
      const output = redactor.redactMessage(
        String.raw`POST failed: {"body":"{\"password\":\"hunter2\",\"api_key\":\"k3y-9f3c\",\"user\":\"bob\"}"}`,
      );

      expect(output).not.toMatch(/hunter2|k3y-9f3c/);
      expect(output).toContain(String.raw`\"user\":\"bob\"`);
    });

    it("masks a quoted value cut off before its closing quote", () => {
      expect(redactor.redactMessage('{"user":"bob","password":"hunter')).toBe(
        '{"user":"bob","password":[REDACTED]',
      );
      expect(
        redactor.redactMessage('password="hunter2" user="bob attempt=3'),
      ).toBe('password=[REDACTED] user="bob attempt=3');
    });

    it("masks a quoted value through a closing quote on a later line", () => {
      for (const [message, expected] of [
        ['secret="aGVsbG8gd29y\nd29ybGQ=" sent', "secret=[REDACTED] sent"],
        ["password='line one\nline two' kept", "password=[REDACTED] kept"],
        [
          'config {"apiKey": "abc\ndef", "user": "bob"}',
          'config {"apiKey": [REDACTED], "user": "bob"}',
        ],
      ]) {
        expect(redactor.redactMessage(message), message).toBe(expected);
      }
    });

    it("ends a quoted value that is never closed at its own line", () => {
      expect(redactor.redactMessage("password='hunter2\nnext entry ok")).toBe(
        "password=[REDACTED]\nnext entry ok",
      );
    });

    it("keeps a quoted string in source to its line", () => {
      expect(
        redactor.redactSource(['const password = "hunter2', 'user = "bob";']),
      ).toEqual(["const password = [REDACTED]", 'user = "bob";']);
    });

    it("masks every cookie of a Cookie header", () => {
      expect(
        redactor.redactMessage(
          "Cookie: theme=dark; connect.sid=s%3AQb2x.k9f3c1a7e; lang=en",
        ),
      ).toBe("Cookie: [REDACTED]");
    });

    describe("with quotes of its own", () => {
      const cookies = 'sid="s3cr3t"; theme=dark';

      it.each([
        ["Cookie", cookies],
        ["Cookie", 'theme=dark; sid="s3cr3t"'],
        ["Cookie", "sid='s3cr3t'; theme=dark"],
        ["Cookie", 'sid=""; b="s3cr3t"; c'],
        ["Cookie", 'sid="a \\"s3cr3t\\" b"; c=s3cr3t'],
        ["Cookie", 'prefs={"a":"b","c":["d", {"e":1}]}; sid=s3cr3t'],
        ["Set-Cookie", 'sid="s3cr3t"; Path=/; HttpOnly'],
        ["Authorization", 'Digest username="bob", response="s3cr3t"'],
        ["Authorization", 'Digest username = "bob", response = "s3cr3t"'],
        // Cut short: what there is of the value is masked.
        ["Cookie", 'theme=dark; sid="s3cr'],
      ])("masks the whole value: %s: %s", (name, value) => {
        const line = `${name}: ${value}`;
        const masked = `${name}: [REDACTED]`;

        expect(redactor.redactMessage(line)).toBe(masked);
        expect(redactor.redactMessage(`${line}\r\nHost: a.b`)).toBe(
          `${masked}\r\nHost: a.b`,
        );
        // At each depth of strings, the text behind the header is kept.
        const json = { msg: line, user: "bob" };
        const maskedJson = JSON.stringify({ msg: masked, user: "bob" });
        expect(redactor.redactMessage(JSON.stringify(json))).toBe(maskedJson);
        expect(
          redactor.redactMessage(JSON.stringify(JSON.stringify(json))),
        ).toBe(JSON.stringify(maskedJson));
        // JSON as util.inspect prints it, its backslashes escaped once more.
        const printed = inspect({ json: JSON.stringify(json), a: 1 });
        const output = redactor.redactMessage(printed);
        expect(output).not.toContain("s3cr");
        expect(output).toContain('"user":"bob"');
      });

      it("keeps what follows the string a header is written in", () => {
        for (const line of [
          '{"msg":"authorization: Basic dTpw==","user":"bob"}',
          '{"msg":"authorization: Basic dTpw==", "user":"bob"}',
          '{"msg":"cookie: a=","b":{"user":"bob"}}',
          '["cookie: a="] user "bob"',
          'msg="authorization: Basic dTpw==" user="bob"',
          '<h name="cookie: a=">bob</h> "x"',
          "curl -H 'Authorization: Basic dTpw==' 'https://bob'",
          JSON.stringify(
            JSON.stringify({ b: { msg: "cookie: a=" }, user: "bob" }, null, 2),
          ),
        ]) {
          const output = redactor.redactMessage(line);
          expect(output).toContain("[REDACTED]");
          expect(output).toContain("bob");
          expect(output).not.toContain("dTpw");
        }
      });

      it("masks it in the strings and comments of source", () => {
        expect(
          redactor.redactSource([
            `log('Cookie: ${cookies}', user);`,
            `log(\`Cookie: ${cookies}\`, user);`,
            String.raw`log("Cookie: sid=\"s3cr3t\"; a", user);`,
            `// Cookie: ${cookies}`,
            'log("Cookie: a=" + user + "b");',
            'log(`Cookie: a="${user}"`);',
          ]),
        ).toEqual([
          "log('Cookie: [REDACTED]', user);",
          "log(`Cookie: [REDACTED]`, user);",
          'log("Cookie: [REDACTED]", user);',
          "// Cookie: [REDACTED]",
          'log("Cookie: [REDACTED]" + user + "b");',
          'log(`Cookie: [REDACTED]"${user}"`);',
        ]);
      });
    });

    it("masks an Authorization header whatever its scheme", () => {
      for (const header of [
        "Authorization: ApiKey sk_live_9f3c1a7e2b4d",
        "authorization: Negotiate YIIGhgYJKoZIhvcSAQICAQBu",
        "Proxy-Authorization: Digest username=bob, response=6629fae4",
        "authorization: 4000 0566 5566 5556",
      ]) {
        expect(redactor.redactMessage(header), header).toBe(
          `${header.split(":")[0]}: [REDACTED]`,
        );
      }
    });

    it("masks a card number in full behind a sensitive key", () => {
      expect(
        redactor.redactMessage("token: 4000 0566 5566 5556 retry"),
      ).not.toMatch(/0566|5556/);
    });

    it("masks a structure under a sensitive key, and nothing after it", () => {
      expect(
        redactor.redactMessage(
          'failed with {"auth":{"user":"alice","pass":"abc123def"},"retries":25} after 3 tries',
        ),
      ).toBe('failed with {"auth":[REDACTED],"retries":25} after 3 tries');
      expect(redactor.redactMessage("credentials=[abc, def] refused")).toBe(
        "credentials=[REDACTED] refused",
      );
      expect(
        redactor.redactMessage('token: expired {"attempt":3} for u-1'),
      ).toBe('token: [REDACTED] {"attempt":3} for u-1');
    });

    it("does not take the next key for the value of an empty one", () => {
      for (const message of [
        "currentPassword:\nnewPassword: correct-horse-battery-staple",
        "currentPassword: newPassword: correct-horse-battery-staple",
        "Invalid Basic credentials: dXNlcjpwYXNzd29yZA",
      ]) {
        const output = redactor.redactMessage(message);
        expect(output, message).not.toMatch(/correct-horse|dXNlcjpw/);
        expect(output, message).not.toMatch(/\[REDACTED\]:/);
      }
    });

    it("masks pairs as util.inspect prints a Map or URLSearchParams", () => {
      expect(
        redactor.redactMessage("Map(1) { 'password' => '7822abcd' }"),
      ).toBe("Map(1) { 'password' => [REDACTED] }");
      expect(
        redactor.redactMessage("URLSearchParams { 'token' => 'abc123def' }"),
      ).toBe("URLSearchParams { 'token' => [REDACTED] }");
    });

    it("holds free text to the same key list as attributes", () => {
      for (const pair of [
        "passwordConfirmation=hunter2",
        "password2=hunter2",
        "secret_value=hunter2",
        "X-Amz-Signature=hunter2",
        "client_jwt=hunter2",
      ]) {
        expect(redactor.redactMessage(`sent ${pair} ok`), pair).toBe(
          `sent ${pair.split("=")[0]}=[REDACTED] ok`,
        );
      }
      expect(
        new LogRedactor({ keys: ["tenant_ref"] }).redactMessage(
          "tenant_ref=acme",
        ),
      ).toBe("tenant_ref=[REDACTED]");
    });

    it("still leaves keys that only mention a credential alone", () => {
      for (const message of [
        "maxTokens=4096 tokenCount=12",
        "secretary: Alice",
        "author=bob sortKey=name",
        "http://example.com:8080/path",
      ]) {
        expect(redactor.redactMessage(message)).toBe(message);
      }
    });

    it.each([
      [
        "GET https://maps.example/places/search?q=pizza&key=AIzaSy_FAKE_0123456789abc failed with 403",
        "GET https://maps.example/places/search?q=pizza&key=[REDACTED] failed with 403",
      ],
      [
        "fetch https://cdn.example/f.pdf?sv=2024&sig=Zm9vYmFy%3D&se=2026 failed",
        "fetch https://cdn.example/f.pdf?sv=2024&sig=[REDACTED]&se=2026 failed",
      ],
      // Neither `code` nor `state` contains a stem of the shared list.
      [
        "OAuth callback /cb?code=4/0AY0e-g7abc&state=xyz123 rejected",
        "OAuth callback /cb?code=[REDACTED]&state=[REDACTED] rejected",
      ],
      ["/cb#state=xyz123&code=abc", "/cb#state=[REDACTED]&code=[REDACTED]"],
    ])(
      "masks what only a URL makes sensitive in a quoted query: %s",
      (line, expected) => {
        expect(redactor.redactMessage(line)).toBe(expected);
      },
    );

    it.each([
      ['{"Api Key":"sk_live_9f3c"}', '{"Api Key":[REDACTED]}'],
      ["{ 'Session Id': 's%3AQb2x' }", "{ 'Session Id': [REDACTED] }"],
      ["Map(1) { 'api key' => 'x1' }", "Map(1) { 'api key' => [REDACTED] }"],
      [
        String.raw`{"body":"{\"api key\":\"x1\"}"}`,
        String.raw`{"body":"{\"api key\":[REDACTED]}"}`,
      ],
      // Quotes show the whole name, so it is held to what an attribute's is.
      ['{"Password For Login":"x1"}', '{"Password For Login":[REDACTED]}'],
      ['{"Password 2":"x1"}', '{"Password 2":[REDACTED]}'],
      ["Api Key: sk_live_9f3c", "Api Key: [REDACTED]"],
      [
        "rejected: my api key = x1, retry",
        "rejected: my api key = [REDACTED], retry",
      ],
      ["session id: s%3AQb2x.k9f3", "session id: [REDACTED]"],
      ["failed session id=x1 again", "failed session id=[REDACTED] again"],
      ["password confirmation: hunter2", "password confirmation: [REDACTED]"],
      ["private key: MIIEvQIBADAN", "private key: [REDACTED]"],
      ["aws secret access key: wJalr", "aws secret access key: [REDACTED]"],
      ["secret key: x1", "secret key: [REDACTED]"],
    ])("masks a credential named with spaces: %s", (line, expected) => {
      expect(redactor.redactMessage(line)).toBe(expected);
    });

    it.each([
      "the user entered a key: value",
      "primary key: 42, foreign key: orders_fk",
      "invalid password for user: bob",
      "password reset for user: bob",
      "password must be at least: 8",
      "password length: 8",
      "login failed, wrong password. attempts: 3",
      "failed to verify token for id: 42",
      // `private` is the value of the pair before.
      "scope=private key=orders",
      `valid ? "password is set" : "none"`,
      `"api key: " + reason + "."`,
    ])("leaves %s, which names no credential, alone", (line) => {
      expect(redactor.redactMessage(line)).toBe(line);
    });

    it.each([
      ["bad token: ssn = x1", "bad token: [REDACTED] = [REDACTED]"],
      ["bad token: ssn := x1", "bad token: [REDACTED] := [REDACTED]"],
      ["token = ssn : x1, ok", "token = [REDACTED] : [REDACTED], ok"],
      ['token: "ssn"="x1"', "token: [REDACTED]=[REDACTED]"],
      ["wrong password: token = x1", "wrong password: [REDACTED] = [REDACTED]"],
      [
        "password: token = secret = x1",
        "password: [REDACTED] = [REDACTED] = [REDACTED]",
      ],
      // May be a password as well as a name, so it stays masked.
      ["password: mytoken = x1", "password: [REDACTED] = [REDACTED]"],
      ["password: hunter2 = 5", "password: [REDACTED] = 5"],
      ["token: Token x1", "token: [REDACTED]"],
    ])("masks the value of a name that is a value itself: %s", (line, out) => {
      expect(new LogRedactor({ keys: ["ssn"] }).redactMessage(line)).toBe(out);
    });

    it("masks a configured key after any words", () => {
      const configured = new LogRedactor({ keys: ["ssn"] });

      for (const line of [
        "Invalid ssn: 078-05-1120",
        "the user sent an invalid ssn = 078-05-1120",
        'Invalid ssn: "078-05-1120"',
      ]) {
        expect(configured.redactMessage(line)).toMatch(
          /ssn(?:: | = )\[REDACTED\]$/,
        );
      }
    });

    it("masks a configured key written with spaces", () => {
      const configured = new LogRedactor({
        keys: ["pin code", "social_security_number", "tenant_ref"],
      });

      expect(
        configured.redactMessage(
          'enter pin code: 123, {"Pin Code":"123"} social security number: 078 sent tenant_ref=acme',
        ),
      ).toBe(
        'enter pin code: [REDACTED], {"Pin Code":[REDACTED]} social security number: [REDACTED] sent tenant_ref=[REDACTED]',
      );
    });

    it("masks a command's option named as a credential", () => {
      expect(
        redactor.redactMessage(
          "Command failed: mysqldump --user=backup --password=Nightly-77 orders",
        ),
      ).toBe(
        "Command failed: mysqldump --user=backup --password=[REDACTED] orders",
      );
    });

    it.each([
      "exit code=42 state=open",
      "code: 42, state: 'open'",
      "if (a&&state=1) return",
      "sort key=name",
      "?code = 42",
    ])("leaves %s, which is no query string, alone", (line) => {
      expect(redactor.redactMessage(line)).toBe(line);
    });

    it("masks a value behind colour codes", () => {
      expect(
        redactor.redactMessage(
          "{ password: \x1b[32m'hunter2-9f3c'\x1b[39m, card: \x1b[33m4111111111111111\x1b[39m }",
        ),
      ).toBe("{ password: [REDACTED], card: [REDACTED] }");
    });

    it("masks a value behind an escape a client left unfinished", () => {
      // What an error on a trace says when a client's tenant name ends in
      // `ESC [;`: stripping it must not take the `P` of the key after it.
      const output = redactor.redactMessage(
        "Cannot read from Server=db;User Id=tenant_acme\x1b[;Password=22d0274d8dd6;Encrypt=true",
      );

      expect(output).not.toContain("22d0274d8dd6");
      expect(output).toContain("Password=[REDACTED];Encrypt=true");
    });

    it.each([
      ["unclosed brackets", "password=[".repeat(30_000)],
      ["unclosed quotes", 'password="'.repeat(30_000)],
      ["quotes open across lines", 'password="x\n'.repeat(30_000)],
      [
        "quotes of every kind left open",
        "password='a\ntoken=\"b\nsecret=`c\n" + "password: d\n".repeat(30_000),
      ],
      ["escaped quotes", String.raw`\"password\":\"`.repeat(20_000)],
      ["empty values", "password: ".repeat(30_000)],
      ["keys only", "password".repeat(30_000)],
      ["nested opening", "token={".repeat(30_000)],
      ["names that are values", "token: password = ".repeat(30_000)],
      ["values read again", 'token="a: b: c" = '.repeat(30_000)],
      ["a long value read again", `token="${"key: ".repeat(30_000)}" = x`],
      ["words only", "password ".repeat(30_000)],
      ["words before one separator", "api ".repeat(30_000) + "key: x"],
      ["spaced names", "a b key: ".repeat(30_000)],
      ["blanks before a name", (" ".repeat(200) + "key: ").repeat(1_000)],
      ["unclosed quoted names", '"api key '.repeat(30_000)],
      ["quoted names never opened", 'api b key": '.repeat(30_000)],
      ["names before a colon", "token:".repeat(30_000)],
      ["headers before a colon", `${"cookie: a ".repeat(30_000)}:`],
      ["headers opening a list", "cookie: [".repeat(30_000)],
      ["headers opening a quote", 'cookie: a="'.repeat(30_000)],
      ["listed names", '"cookie",'.repeat(30_000)],
      ["listed names opening lists", '"cookie",["token",['.repeat(30_000)],
      ["a listed name before blanks", `"cookie"${" ".repeat(300_000)}`],
      ["options", "--password ".repeat(30_000)],
      ["options opening a quote", '--password "x '.repeat(30_000)],
      ["options opening escaped quotes", '--password \\"x '.repeat(30_000)],
      ["an option before blanks", `--password${" ".repeat(300_000)}`],
      ["an option with a long name", `--${"password-".repeat(30_000)}`],
      ["headers opening a quote each", 'cookie: a="b" "'.repeat(30_000)],
      ["headers opening an escaped quote", 'cookie: a=\\"b'.repeat(30_000)],
      ["headers opening JSON", 'cookie: a={"'.repeat(30_000)],
      ["headers opening a list of strings", "cookie: ['".repeat(30_000)],
      ["headers behind a list", 'cookie: []x"'.repeat(30_000)],
      ["inspect prefixes left open", "token=[A ".repeat(30_000)],
      ["inspect prefixes with no bracket", "token=A [b".repeat(30_000)],
      ["lists of strings", "token=['a', 'b'] ".repeat(30_000)],
    ])("scans %s in linear time", (_name, text) => {
      const startedAt = performance.now();

      redactor.redactMessage(text);
      redactor.redactSource(text.split("\n"));

      // Generous, for a loaded machine: a scan that rescanned the rest of the
      // text per key would take tens of seconds on these.
      expect(performance.now() - startedAt).toBeLessThan(1000);
    });
  });

  describe("headers printed as a list or an object", () => {
    // What `res.getHeaders()` returns once a response sets two cookies.
    const headers = Object.assign(Object.create(null), {
      "x-powered-by": "Express",
      "set-cookie": ["sid=s3cr3t; Path=/; HttpOnly", "theme=s3cr3t; Path=/"],
      etag: "W/1",
    }) as Record<string, unknown>;

    it("masks a list of cookies in JSON", () => {
      expect(redactor.redactMessage(`headers ${JSON.stringify(headers)}`)).toBe(
        'headers {"x-powered-by":"Express","set-cookie":[REDACTED],"etag":"W/1"}',
      );
    });

    it("masks a list of cookies in JSON inside a string", () => {
      const message = JSON.stringify({ message: JSON.stringify(headers) });

      expect(redactor.redactMessage(message)).toBe(
        String.raw`{"message":"{\"x-powered-by\":\"Express\",\"set-cookie\":[REDACTED],\"etag\":\"W/1\"}"}`,
      );
    });

    it.each([80, 20, Infinity])(
      "masks a list of cookies as util.inspect prints it (breakLength %s)",
      (breakLength) => {
        const output = redactor.redactMessage(
          inspect(headers, { breakLength }),
        );

        expect(output).not.toContain("s3cr3t");
        expect(output).toContain("'set-cookie': [REDACTED],");
        expect(output).toContain("etag: 'W/1'");
      },
    );

    it("masks an object under a header's name", () => {
      expect(
        redactor.redactMessage('{"cookie":{"sid":"s3cr3t"},"status":200}'),
      ).toBe('{"cookie":[REDACTED],"status":200}');
      expect(
        redactor.redactMessage('{"authorization":{"value":"s3cr3t"},"a":1}'),
      ).toBe('{"authorization":[REDACTED],"a":1}');
    });

    it("is not ended by a bracket inside a cookie", () => {
      const value = {
        "set-cookie": ["a=x]y; s3cr3t", "it's=x]; s3cr3t", "b=s3cr3t"],
        status: 200,
      };
      const json = JSON.stringify(value);

      expect(redactor.redactMessage(json)).toBe(
        '{"set-cookie":[REDACTED],"status":200}',
      );
      expect(redactor.redactMessage(inspect(value))).toMatch(
        /^\{\s+'set-cookie': \[REDACTED\],\s+status: 200\s+\}$/,
      );
      for (const printed of [
        json,
        JSON.stringify(value, null, 2),
        inspect(value),
      ]) {
        const output = redactor.redactMessage(
          JSON.stringify({ message: printed, status: 200 }),
        );

        expect(output).not.toContain("s3cr3t");
        expect(output).toMatch(/,"status":200\}$/);
      }
    });

    it("masks what util.inspect prints behind a type", () => {
      class Credentials {
        value = "s3cr3t";
      }
      const parsed = Object.assign(Object.create(null), { sid: "s3cr3t" });
      for (const value of [
        parsed,
        new Map([["sid", "s3cr3t"]]),
        new Set(["s3cr3t"]),
        new Credentials(),
      ]) {
        expect(redactor.redactMessage(inspect({ cookie: value, a: 1 }))).toBe(
          "{ cookie: [REDACTED], a: 1 }",
        );
        expect(
          redactor.redactMessage(inspect({ credentials: value, a: 1 })),
        ).toBe("{ credentials: [REDACTED], a: 1 }");
      }
    });

    it("masks one under a name written with spaces", () => {
      const value = ["a=x]y; s3cr3t", "b=s3cr3t"];
      for (const name of ["Session Cookie", "Api Key"]) {
        expect(
          redactor.redactMessage(JSON.stringify({ [name]: value, a: 1 })),
        ).toBe(`{"${name}":[REDACTED],"a":1}`);
        expect(redactor.redactMessage(inspect({ [name]: value, a: 1 }))).toBe(
          `{ '${name}': [REDACTED], a: 1 }`,
        );
        expect(
          redactor.redactSource([`// ${name}: ${JSON.stringify(value)}`]),
        ).toEqual([`// ${name}: [REDACTED]`]);
      }
    });

    it("masks a list cut off before it closes", () => {
      expect(
        redactor.redactMessage('{"set-cookie":["sid=s3cr3t; Path=/","b=s3c'),
      ).toBe('{"set-cookie":[REDACTED]');
    });

    it.each(["[x]=1; sid=s3cr3t", "[x], sid=s3cr3t", "{x},; sid=s3cr3t"])(
      "still masks the whole line of a cookie that opens with a bracket (%s)",
      (cookies) => {
        expect(redactor.redactMessage(`Cookie: ${cookies}\nnext`)).toBe(
          "Cookie: [REDACTED]\nnext",
        );
      },
    );

    it("leaves JSON after a bare value alone", () => {
      expect(
        redactor.redactMessage('token: Expired {"status":401,"path":"/me"}'),
      ).toBe('token: [REDACTED] {"status":401,"path":"/me"}');
    });

    it("masks one in a string or comment of source, and no further", () => {
      expect(
        redactor.redactSource([
          `const a = '{"set-cookie":["sid=s3cr3t"],"b":1}'; run(a);`,
          String.raw`const b = "{\"cookie\":[\"sid=s3cr3t\"]}"; run(b);`,
          'const c = `{"credentials":{"v":"s3cr3t"}}`; run(c);',
          '// cookie: ["sid=s3cr3t"',
          'const d = "cookie: [" + sid + "]";',
        ]),
      ).toEqual([
        `const a = '{"set-cookie":[REDACTED],"b":1}'; run(a);`,
        String.raw`const b = "{\"cookie\":[REDACTED]}"; run(b);`,
        'const c = `{"credentials":[REDACTED]}`; run(c);',
        "// cookie: [REDACTED]",
        'const d = "cookie: [REDACTED]" + sid + "]";',
      ]);
    });
  });

  describe("headers listed as names and values", () => {
    const pairs = [
      ["Host", "a.b"],
      ["Cookie", "sid=s3cr3t; b=s3cr3t"],
      ["Authorization", "ApiKey s3cr3t-1"],
      ["X-Api-Key", "s3cr3t1"],
      ["Set-Cookie", 'sid="s3cr3t"; Path=/s3cr3t'],
      ["Accept", "*/*"],
    ];
    const forms: [string, unknown][] = [
      ["rawHeaders", { rawHeaders: pairs.flat() }],
      ["entries", pairs],
      ["entries with a list", [...pairs, ["set-cookie", ["a=s3cr3t", "b=c"]]]],
      ["name and value", pairs.map(([name, value]) => ({ name, value }))],
      ["key and value", pairs.map(([key, value]) => ({ key, value }))],
    ];

    it.each(forms)("masks the values in a message: %s", (_, value) => {
      for (const text of [
        inspect(value),
        inspect(value, { breakLength: Infinity }),
        JSON.stringify(value),
        JSON.stringify(value, null, 2),
        JSON.stringify(JSON.stringify(value)),
        JSON.stringify(JSON.stringify(value, null, 2)),
        inspect({ json: JSON.stringify(value) }),
      ]) {
        const output = redactor.redactMessage(text);
        expect(output).not.toContain("s3cr3t");
        expect(output).toContain("a.b");
        expect(output).toContain("X-Api-Key");
        expect(output).toContain("*/*");
      }
    });

    it.each(forms)("masks the values in attributes: %s", (_, value) => {
      const output = JSON.stringify(redactor.redactAttributes({ value }));
      expect(output).not.toContain("s3cr3t");
      expect(output).toContain("a.b");
      expect(output).toContain("X-Api-Key");
      expect(output).toContain("*/*");
    });

    it("masks a header set in source", () => {
      expect(
        redactor.redactSource([
          'req.set("Cookie", "sid=s3cr3t").set("Authorization", token);',
          "headers.append('x-api-key', 's3cr3t1');",
        ]),
      ).toEqual([
        'req.set("Cookie", [REDACTED]).set("Authorization", token);',
        "headers.append('x-api-key', [REDACTED]);",
      ]);
    });

    it("keeps names listed on their own", () => {
      for (const value of [
        { allowedHeaders: ["Authorization", "Content-Type", "X-Api-Key"] },
        { allowedHeaders: ["X-Api-Key", "X-B3-TraceId", "Content-MD5"] },
        { vary: ["Cookie", "Origin"] },
        { fields: ["username", "password", "address1"] },
        { in: "cookie", id2: "b1", value: "" },
        { name: "session-token", value: 12 },
      ]) {
        const json = JSON.stringify(value);
        expect(redactor.redactMessage(json)).toBe(json);
        expect(redactor.redactMessage(inspect(value))).toBe(inspect(value));
        expect(redactor.redactAttributes(value)).toEqual(value);
      }
    });
  });

  describe("credentials passed to a command", () => {
    it.each([
      [
        "Command failed: mongodump --username app --password Nightly-77 --db x",
        "Command failed: mongodump --username app --password [REDACTED] --db x",
      ],
      // In a command that failed, a word is a value too. Not in what it wrote.
      [
        "Command failed: mongodump --password nightly\nuse --password to log in",
        "Command failed: mongodump --password [REDACTED]\nuse --password to log in",
      ],
      [
        "{ cmd: 'mongodump --password nightly --db x' }",
        "{ cmd: 'mongodump --password [REDACTED] --db x' }",
      ],
      ["tool --password = Nightly-77", "tool --password = [REDACTED]"],
      [
        `docker exec db sh -c "mongodump --password Nightly-77"`,
        `docker exec db sh -c "mongodump --password [REDACTED]"`,
      ],
      [
        `connect --password "Nightly 77" --client-secret 'a b' --api-key k1`,
        `connect --password [REDACTED] --client-secret [REDACTED] --api-key [REDACTED]`,
      ],
      [
        String.raw`{"cmd":"sh -c \"x --password \\\"Nightly 77\\\" --token k1\""}`,
        String.raw`{"cmd":"sh -c \"x --password [REDACTED] --token [REDACTED]\""}`,
      ],
    ])("masks the value behind a blank: %s", (line, expected) => {
      expect(redactor.redactMessage(line)).toBe(expected);
    });

    it.each([
      "use --password to set the password",
      "--password string   Password for the registry (see --token)",
      "--password   Password of the user, --token   (required)",
      "error: option '--password <value>' argument missing",
      "usage: tool [--auth MODE] [--token [value]]",
      "mongodump --password --db orders",
      "docker login --username app --password-stdin registry.example.com:5000",
      "psql --no-password db1",
      "tool --clear-credentials  # forgets them",
      "tool --password | gzip",
      "Command failed: tool --password",
      "{ cmd: 'tool --password ', code: 1 }",
      "max --tokens 4096",
    ])("keeps: %s", (line) => {
      expect(redactor.redactMessage(line)).toBe(line);
    });

    it("masks the value listed behind its option", () => {
      const spawnargs = ["--username", "app", "--password", "nightly", "--db"];
      const masked = [...spawnargs.slice(0, 3), "[REDACTED]", "--db"];
      for (const print of [
        inspect,
        (value: unknown) => JSON.stringify(value),
        (value: unknown) => JSON.stringify(value, null, 2),
        (value: unknown) => JSON.stringify(JSON.stringify(value)),
      ]) {
        const output = redactor.redactMessage(print({ spawnargs }));
        expect(output).not.toContain("nightly");
        expect(output).toContain("--db");
      }
      expect(redactor.redactAttributes({ spawnargs })).toEqual({
        spawnargs: masked,
      });
    });

    it("keeps options listed without a value", () => {
      for (const args of [
        ["--token", "--api-key", "--password"],
        ["login", "--password-stdin", "registry.example.com"],
        ["--no-password", "orders"],
      ]) {
        const json = JSON.stringify(args);
        expect(redactor.redactMessage(json)).toBe(json);
        expect(redactor.redactAttributes({ args })).toEqual({ args });
      }
    });

    it("masks a literal in source, and no code", () => {
      const lines = [
        'execSync("mongodump --password Nightly-77 --db orders");',
        `execSync('mongodump --password "Nightly-77" --db orders');`,
        'spawn("mongodump", ["--password", "nightly"]);',
        "execSync(`mongodump --password ${password} --db orders`);",
        `execSync("mongodump --password " + password + " --db orders");`,
        `execSync('mongodump --password "'+password+'" --db orders');`,
        "execSync('mongodump --password '+password+' --db orders');",
        'spawn("mongodump", ["--password", password]);',
        'program.option("--password", "the password to use");',
      ];
      expect(redactor.redactSource(lines)).toEqual([
        'execSync("mongodump --password [REDACTED] --db orders");',
        "execSync('mongodump --password [REDACTED] --db orders');",
        'spawn("mongodump", ["--password", [REDACTED]]);',
        ...lines.slice(3),
      ]);
    });

    it("masks an option named by `keys`", () => {
      const custom = new LogRedactor({ keys: ["pin"] });
      expect(custom.redactMessage("unlock --pin 1234 --card 7")).toBe(
        "unlock --pin [REDACTED] --card 7",
      );
    });
  });

  describe("authorization schemes", () => {
    it.each(["Bearer", "Basic", "Token"])(
      "keeps the scheme and masks the credential for a bare %s token",
      (scheme) => {
        const output = redactor.redactMessage(
          `sent ${scheme} dXNlcjpwYXNzd29yZA== upstream`,
        );

        expect(output).not.toContain("dXNlcjpwYXNzd29yZA");
        // With no key prefix the scheme survives, so the line still says what
        // kind of credential was removed.
        expect(output).toContain(scheme);
      },
    );

    it.each(["Bearer", "Basic", "Token"])(
      "collapses scheme and credential together under an Authorization key (%s)",
      (scheme) => {
        const output = redactor.redactMessage(
          `Authorization: ${scheme} dXNlcjpwYXNzd29yZA==`,
        );

        expect(output).not.toContain("dXNlcjpwYXNzd29yZA");
        // Deliberate: the key=value rule's value alternation matches the
        // scheme-prefixed form, so this yields one `[REDACTED]` rather than
        // `Bearer [REDACTED]` stacked behind a second replacement.
        expect(output).toBe("Authorization: [REDACTED]");
      },
    );

    it("does not leave the credential behind on an Authorization header", () => {
      // The key=value rule stops its value at whitespace, so on its own it would
      // consume the word "Basic" and leave the credential in the line. The
      // scheme rule has to run first.
      const output = redactor.redactMessage(
        "Authorization: Basic dXNlcjpwYXNzd29yZA==",
      );

      expect(output).not.toContain("dXNlcjpwYXNzd29yZA");
    });

    it("does not stack replacements on an already-masked header", () => {
      const output = redactor.redactMessage("Authorization: Bearer [REDACTED]");

      expect(output.match(/\[REDACTED\]/g)).toHaveLength(1);
    });

    it("leaves a short word after the scheme alone", () => {
      // Eight characters is the floor; "Bearer of bad news" is prose.
      expect(redactor.redactMessage("Bearer of bad news")).toBe(
        "Bearer of bad news",
      );
    });
  });

  describe("URL credentials", () => {
    it.each([
      [
        "connect failed: postgres://app:hunter2@db:5432/orders",
        "connect failed: postgres://app:[REDACTED]@db:5432/orders",
      ],
      ["redis://:hunter2@cache:6379", "redis://:[REDACTED]@cache:6379"],
      [
        "mongodb+srv://root:hunter2@cluster0.example.net/test?retryWrites=true",
        "mongodb+srv://root:[REDACTED]@cluster0.example.net/test?retryWrites=true",
      ],
      // What `child_process` says of a failed command.
      [
        "Command failed: git ls-remote https://deploy:Zk4vTq9LmW2xJr8n@127.0.0.1:9/acme/orders.git",
        "Command failed: git ls-remote https://deploy:[REDACTED]@127.0.0.1:9/acme/orders.git",
      ],
      [
        "primary amqp://app:hunter2@mq-1:5672 replica amqp://app:hunter3@mq-2:5672",
        "primary amqp://app:[REDACTED]@mq-1:5672 replica amqp://app:[REDACTED]@mq-2:5672",
      ],
    ])("masks the password in %s", (line, expected) => {
      expect(redactor.redactMessage(line)).toBe(expected);
    });

    it.each([
      "https://svc:hunt@er2@api.example.com/v1",
      "Failed to parse URL from https://svc:hunt#er2@api.example.com/v1",
      "Invalid URL: ws://svc:hunt?er2@api.example.com/v1",
    ])("masks a password with a character it never escaped: %s", (line) => {
      // The URL that does not parse is the one an error quotes, and it does
      // not parse because of what is in its password.
      const output = redactor.redactMessage(line);

      expect(output).not.toContain("hunt");
      expect(output).not.toContain("er2");
      expect(output).toContain("://svc:[REDACTED]@api.example.com/v1");
    });

    it.each([
      "GET http://localhost:4873/@nestjs/observe 404",
      "https://deploy@git.example.com:8443/acme/orders.git",
      "git+ssh://git@github.com:nestjs/observe.git",
      "https://api.example.com:8443/users?email=kamil@example.com",
      "http://localhost:3000?email=kamil@example.com",
      "    at handler (file:///app/node_modules/@nestjs/core/router.js:12:3)",
      '{"origin":"http://localhost:3000","email":"kamil@example.com"}',
      "listening on http://[::1]:3000 (kamil@example.com)",
    ])("leaves %s as it was", (line) => {
      // A port, a scoped package or an address further on is no password.
      expect(redactor.redactMessage(line)).toBe(line);
    });

    it("masks the password of a URL written as a literal in source", () => {
      expect(
        redactor.redactSource([
          'const url = "postgres://app:hunter2@db/orders";',
          "const built = `postgres://${user}:${pass}@${host}/orders`;",
        ]),
      ).toEqual([
        'const url = "postgres://app:[REDACTED]@db/orders";',
        "const built = `postgres://${user}:${pass}@${host}/orders`;",
      ]);
    });

    it("reads a run of URL-like text in linear time", () => {
      const startedAt = performance.now();

      redactor.redactMessage("://a:".repeat(65_536) + "b".repeat(65_536));
      redactor.redactMessage("a://b:c".repeat(65_536));
      redactor.redactMessage("://a:" + "b@".repeat(65_536) + " ");
      redactor.redactMessage("://" + "a".repeat(131_072));

      expect(performance.now() - startedAt).toBeLessThan(500);
    });
  });

  // Made-up addresses, shaped so that no secret scanner would take one for
  // real.
  describe("webhook addresses", () => {
    it.each([
      [
        "request to https://hooks.slack.com/services/T000/B000/made-up-secret failed, reason: connect ETIMEDOUT",
        "request to https://hooks.slack.com/services/[REDACTED] failed, reason: connect ETIMEDOUT",
      ],
      [
        "Response code 404 (Not Found): POST https://api.telegram.org/bot123:made-up_token/sendMessage",
        "Response code 404 (Not Found): POST https://api.telegram.org/bot[REDACTED]/sendMessage",
      ],
      [
        "could not post (https://discord.com/api/webhooks/123/made-up_token), retrying",
        "could not post (https://discord.com/api/webhooks/[REDACTED]), retrying",
      ],
      [
        '{"url":"https://hooks.slack.com/services/T000/B000/made-up-secret","ok":false}',
        '{"url":"https://hooks.slack.com/services/[REDACTED]","ok":false}',
      ],
    ])("masks the secret in the path: %s", (line, masked) => {
      expect(redactor.redactMessage(line)).toBe(masked);
    });

    it("masks every address in a line", () => {
      expect(
        redactor.redactMessage(
          "https://hooks.slack.com/services/T1/B1/one,https://hooks.slack.com/services/T2/B2/two",
        ),
      ).toBe(
        "https://hooks.slack.com/services/[REDACTED],https://hooks.slack.com/services/[REDACTED]",
      );
    });

    it("masks one held by an attribute of another name", () => {
      expect(
        redactor.redactAttributes({
          target: "https://hooks.slack.com/services/T000/B000/made-up-secret",
        }),
      ).toEqual({ target: "https://hooks.slack.com/services/[REDACTED]" });
    });

    it("masks one written into source, and leaves an expression", () => {
      expect(
        redactor.redactSource([
          'const hook = "https://hooks.slack.com/services/T000/B000/made-up-secret";',
          "await fetch(`https://hooks.slack.com/services/${path}`);",
          "await fetch(`https://api.telegram.org/bot${token}/sendMessage`);",
        ]),
      ).toEqual([
        'const hook = "https://hooks.slack.com/services/[REDACTED]";',
        "await fetch(`https://hooks.slack.com/services/${path}`);",
        "await fetch(`https://api.telegram.org/bot${token}/sendMessage`);",
      ]);
    });

    it("writes the configured replacement as it is", () => {
      const custom = new LogRedactor({ replacement: "$&***" });

      expect(
        custom.redactMessage("https://hooks.slack.com/services/T0/B0/made-up"),
      ).toBe("https://hooks.slack.com/services/$&***");
    });

    it.each([
      "GET https://example.com/services/T000/B000/orders",
      "GET /api/webhooks/123/deliveries 200 4ms",
      "see https://slack.com/help/articles/115005265063",
      "https://hooks.slack.com/services/ answered 404",
    ])("leaves %s as it is", (line) => {
      expect(redactor.redactMessage(line)).toBe(line);
    });

    it("reads a run of address-like text in linear time", () => {
      const startedAt = performance.now();

      redactor.redactMessage("://hooks.slack.com/".repeat(32_768));
      redactor.redactMessage("://" + "a-".repeat(131_072) + ".webhook.office");
      redactor.redactMessage(
        "https://hooks.slack.com/services/" + "a/".repeat(1_048_576),
      );

      expect(performance.now() - startedAt).toBeLessThan(1000);
    });
  });

  describe("bare tokens", () => {
    it("masks a JWT outside any header", () => {
      const jwt =
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";

      const output = redactor.redactMessage(`token issued: ${jwt}`);

      expect(output).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(output).toContain("[REDACTED]");
    });

    it("scans a run of JWT-like fragments in linear time", () => {
      // Every line the forwarder ships is redacted synchronously inside
      // `process.stdout.write`. Quadratic under the JWT pattern this replaced:
      // ~2s for this input.
      const line = "eyJ-".repeat(16_384);
      const startedAt = performance.now();

      redactor.redactMessage(line);

      expect(performance.now() - startedAt).toBeLessThan(250);
    });

    it("masks an AWS access key id", () => {
      const output = redactor.redactMessage("using AKIAIOSFODNN7EXAMPLE now");

      expect(output).not.toContain("AKIAIOSFODNN7EXAMPLE");
    });

    it("masks a PEM private key block spanning lines", () => {
      const pem = [
        "-----BEGIN RSA PRIVATE KEY-----",
        "MIIEowIBAAKCAQEAx0Vv0Q==",
        "-----END RSA PRIVATE KEY-----",
      ].join("\n");

      const output = redactor.redactMessage(`key loaded:\n${pem}`);

      expect(output).not.toContain("MIIEowIBAAKCAQEAx0Vv0Q");
      expect(output).not.toContain("BEGIN RSA PRIVATE KEY");
    });

    it("masks each PEM block and keeps what is between them", () => {
      const output = redactor.redactMessage(
        "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY----- then " +
          "-----BEGIN EC PRIVATE KEY-----\nBBBB\n-----END EC PRIVATE KEY-----",
      );

      expect(output).toBe("[REDACTED] then [REDACTED]");
    });

    it("masks a PEM block whose newlines are JSON-escaped", () => {
      const output = redactor.redactMessage(
        '{"key":"-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\\n-----END PRIVATE KEY-----"}',
      );

      expect(output).toBe('{"key":"[REDACTED]"}');
    });

    it("masks a PEM key cut off before its END line", () => {
      const output = redactor.redactMessage(
        "bad key: -----BEGIN RSA PRIVATE KEY-----\n" +
          "MIIEowIBAAKCAQEAx0Vv0QZx3mFq9nT2yQ8wJr5LcK1vYb7uPzE4sD6hGf2aWnXe\n" +
          "kL9pR3tU8vY1oZ6qS",
      );

      expect(output).toBe("bad key: [REDACTED]");
    });

    it("leaves a PEM BEGIN marker that heads no key as it was", () => {
      for (const message of [
        "expected -----BEGIN PRIVATE KEY----- at the start\nof the file",
        "-----BEGIN PRIVATE KEY-----\nexpected a key here",
        'if (!pem.startsWith("-----BEGIN PRIVATE KEY-----")) {',
      ]) {
        expect(redactor.redactMessage(message)).toBe(message);
      }
      expect(
        redactor.redactMessage(
          "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n" +
            "expected -----BEGIN PRIVATE KEY----- at the start",
        ),
      ).toBe("[REDACTED]\nexpected -----BEGIN PRIVATE KEY----- at the start");
    });

    it("scans a run of unclosed PEM markers in linear time", () => {
      // An error's message and stack are redacted synchronously, at full
      // length, before the response is written. Quadratic under the PEM
      // pattern this replaced: ~6 s for this input.
      const markers = "-----BEGIN PRIVATE KEY-----".repeat(20_000);
      const dashes = markers + "-".repeat(500_000);
      const startedAt = performance.now();

      expect(redactor.redactMessage(markers)).toBe(markers);
      expect(redactor.redactMessage(dashes)).toBe(dashes);
      expect(redactor.redactSource(markers.split("-----B"))).toHaveLength(
        20_001,
      );

      // Generous, for a loaded machine: the quadratic rule took ~17 s here.
      expect(performance.now() - startedAt).toBeLessThan(1000);
    });

    it("masks a JWT right after a percent escape or a JSON escape", () => {
      const jwt =
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";

      for (const message of [
        `next=%2Fverify-email%2F${jwt}`,
        `{"msg":"issued:\\n${jwt}"}`,
        `{"msg":"\\u0022${jwt}"}`,
      ]) {
        expect(redactor.redactMessage(message), message).not.toContain(
          "eyJzdWIi",
        );
      }
      // Still not inside a word that merely contains the letters.
      expect(redactor.redactMessage(`abc${jwt}`)).toBe(`abc${jwt}`);
    });

    it("masks an encrypted JWT whole", () => {
      for (const jwe of [
        // `alg: dir` - no encrypted key, so the second part is empty.
        "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..bEz8xQp1aWkT2xYc.aGVsbG8gd29ybGQgc2VjcmV0.Wn4bQ9mTq2Xy3Ac1rP0vLw",
        "eyJhbGciOiJBMjU2S1ciLCJlbmMiOiJBMjU2R0NNIn0.Zm9vYmFyYmF6cXV4.bEz8xQp1aWkT2xYc.aGVsbG8gd29ybGQgc2VjcmV0.Wn4bQ9mTq2Xy3Ac1rP0vLw",
      ]) {
        expect(redactor.redactMessage(`sent ${jwe} upstream`)).toBe(
          "sent [REDACTED] upstream",
        );
      }
    });

    it("does not exhaust the regex stack on a multi-megabyte token", () => {
      // Each of these overflowed V8's backtrack stack from ~5.6 MB under a
      // counted quantifier, so the error being recorded was replaced by a
      // RangeError.
      const run = "a".repeat(6_000_000);
      for (const message of [
        `Bearer ${run}`,
        `eyJ${run}.abcd.efgh`,
        `-----BEGIN PRIVATE KEY-----\n${run}`,
        `password=${run}`,
      ]) {
        expect(() => redactor.redactMessage(message)).not.toThrow();
        expect(redactor.redactMessage(message)).not.toContain("aaaaaaaa");
      }
    });
  });

  describe("card numbers", () => {
    it("masks a Luhn-valid card number", () => {
      const output = redactor.redactMessage("charged card 4242424242424242");

      expect(output).not.toContain("4242424242424242");
    });

    it("masks one written with spaces or dashes", () => {
      expect(redactor.redactMessage("4242 4242 4242 4242")).not.toContain(
        "4242 4242 4242 4242",
      );
      expect(redactor.redactMessage("4242-4242-4242-4242")).not.toContain(
        "4242-4242-4242-4242",
      );
    });

    it("masks one right after a JSON-escaped newline", () => {
      for (const message of [
        '{"msg":"card:\\n4111111111111111"}',
        '{"msg":"card:\\n4242 4242 4242 4242"}',
      ]) {
        expect(redactor.redactMessage(message), message).toBe(
          '{"msg":"card:\\n[REDACTED]"}',
        );
      }
    });

    it("masks one followed by an expiry date or a CVV", () => {
      for (const message of [
        "card 4111111111111111 12/27",
        "card 4111111111111111 123",
        "on 2026-11-05 4111 1111 1111 1111 charged",
      ]) {
        expect(redactor.redactMessage(message), message).not.toMatch(
          /4111|1111 1111/,
        );
      }
      expect(redactor.redactMessage("on 2026-11-05 4111 1111 1111 1111")).toBe(
        "on 2026-11-05 [REDACTED]",
      );
    });

    it("leaves a long number that is not Luhn-valid alone", () => {
      // Order ids, concatenated timestamps and trace ids are all card-shaped.
      // A rule that masked them would shred ordinary numeric log data and get
      // switched off, and a switched-off redactor protects nothing.
      const output = redactor.redactMessage("order 1234567890123456 shipped");

      expect(output).toContain("1234567890123456");
    });
  });

  describe("ordinary content", () => {
    it.each([
      "GET /orders 200 in 12ms",
      "user signed in successfully",
      "retrying connection to 10.0.0.5:5432",
      "processed 1523 records in 4.2s",
    ])("leaves %s untouched", (line) => {
      expect(redactor.redactMessage(line)).toBe(line);
    });
  });

  describe("attributes", () => {
    it("masks a sensitive key whatever its value contains", () => {
      const output = redactor.redactAttributes({
        userId: "u-1",
        password: "hunter2",
      });

      expect(output).toEqual({ userId: "u-1", password: "[REDACTED]" });
    });

    it("masks a sensitive key holding an object rather than walking into it", () => {
      const output = redactor.redactAttributes({
        credentials: { username: "admin", password: "hunter2" },
      });

      // Walking in and preserving `username` is exactly the partial leak this
      // avoids.
      expect(output).toEqual({ credentials: "[REDACTED]" });
    });

    it("normalises key spelling", () => {
      const output = redactor.redactAttributes({
        "Api-Key": "abc",
        access_token: "def",
        SESSIONID: "ghi",
      });

      expect(Object.values(output!)).toEqual([
        "[REDACTED]",
        "[REDACTED]",
        "[REDACTED]",
      ]);
    });

    it("redacts secrets inside nested values", () => {
      const output = redactor.redactAttributes({
        request: { headers: { note: "Authorization: Bearer abcdefghijkl" } },
      });

      expect(JSON.stringify(output)).not.toContain("abcdefghijkl");
    });

    it("redacts inside arrays", () => {
      const output = redactor.redactAttributes({
        lines: ["password=hunter2", "harmless"],
      });

      expect(JSON.stringify(output)).not.toContain("hunter2");
      expect(JSON.stringify(output)).toContain("harmless");
    });

    it("stops descending past the depth limit", () => {
      // Attributes come from JSON.parse so they cannot be cyclic, but they can
      // be arbitrarily deep, and this runs on every log line.
      let deep: Record<string, unknown> = { value: "bottom" };
      for (let i = 0; i < 20; i++) {
        deep = { nested: deep };
      }

      const output = redactor.redactAttributes(deep);

      expect(JSON.stringify(output)).toContain("[REDACTED]");
      expect(JSON.stringify(output)).not.toContain("bottom");
    });

    it("matches a key written with colour codes", () => {
      expect(
        redactor.redactAttributes({ "\x1b[32mpassword\x1b[39m": "hunter2" }),
      ).toEqual({ password: "[REDACTED]" });
    });

    it("masks a card number given as a number", () => {
      expect(
        redactor.redactAttributes({ number: 4111111111111111, amount: 1250 }),
      ).toEqual({ number: "[REDACTED]", amount: 1250 });
    });

    it("redacts a secret that ended up in a key", () => {
      // A JSON body parsed as a form: the whole document is one key.
      const output = redactor.redactAttributes({
        '{"username":"a","password":"hunter2"}': "",
      });

      expect(JSON.stringify(output)).not.toContain("hunter2");
    });

    it("passes undefined through", () => {
      expect(redactor.redactAttributes(undefined)).toBeUndefined();
    });

    it("leaves non-string leaves as their own type", () => {
      const output = redactor.redactAttributes({
        count: 5,
        ok: true,
        missing: null,
      });

      expect(output).toEqual({ count: 5, ok: true, missing: null });
    });
  });

  describe("compound attribute keys", () => {
    it("masks a credential named for what it is", () => {
      expect(
        redactor.redactAttributes({
          clientSecret: "s3cr3t",
          resetToken: "abc",
          maxTokens: 4096,
        }),
      ).toEqual({
        clientSecret: "[REDACTED]",
        resetToken: "[REDACTED]",
        maxTokens: 4096,
      });
    });
  });

  describe("source lines", () => {
    it("masks a literal assigned to a sensitive name", () => {
      expect(
        redactor.redactSource([
          "export default {",
          '  dbPassword: "hunter2",',
          "  apiKey: 'sk_live_abcdef',",
          "};",
        ]),
      ).toEqual([
        "export default {",
        "  dbPassword: [REDACTED],",
        "  apiKey: [REDACTED],",
        "};",
      ]);
    });

    it("leaves code that only names a credential as it was written", () => {
      const lines = [
        "const token = await this.auth.sign(user);",
        "if (password !== confirmation) {",
        "  return { secret: process.env.APP_SECRET };",
      ];

      expect(redactor.redactSource(lines)).toEqual(lines);
    });

    it.each([
      [
        'const feed = "https://rates.internal/latest?base=USD&token=9f8e7d6c5b4a";',
        'const feed = "https://rates.internal/latest?base=USD&token=[REDACTED]";',
      ],
      [
        'const dsn = "Server=db.internal;User Id=app;Password=0rders-Pr0d;Encrypt=true";',
        'const dsn = "Server=db.internal;User Id=app;Password=[REDACTED];Encrypt=true";',
      ],
      [
        "execSync('mysqldump --user=backup --password=Nightly-Dump-77 orders');",
        "execSync('mysqldump --user=backup --password=[REDACTED] orders');",
      ],
      [
        "const url = `${base}/v1?api_key=sk_live_abc123&page=${page}`;",
        "const url = `${base}/v1?api_key=[REDACTED]&page=${page}`;",
      ],
      [
        "const u = `/places?key=AIzaSy_abc${suffix}`;",
        "const u = `/places?key=[REDACTED]${suffix}`;",
      ],
      [
        "// DB_PASSWORD=hunter2 until the vault is wired up",
        "// DB_PASSWORD=[REDACTED] until the vault is wired up",
      ],
      [
        "/* fallback: secret=hunter2*/ connect();",
        "/* fallback: secret=[REDACTED]*/ connect();",
      ],
      [
        'const header = "Authorization: Basic dTpw";',
        'const header = "Authorization: [REDACTED]";',
      ],
      [
        'const headers = { "Api Key": "sk_live_abc" };',
        'const headers = { "Api Key": [REDACTED] };',
      ],
      ["// private key: MIIEvQIBADAN", "// private key: [REDACTED]"],
      [
        'const t = `{"api key": 12345}`;',
        'const t = `{"api key": [REDACTED]}`;',
      ],
      // JSON inside a string: the value is quoted, with escaped quotes.
      [
        String.raw`const body = "{\"password\":\"hunter2\"}";`,
        String.raw`const body = "{\"password\":[REDACTED]}";`,
      ],
      [
        String.raw`const body = '{\'token\': \'9f8e7d6c\'}';`,
        String.raw`const body = '{\'token\': [REDACTED]}';`,
      ],
    ])(
      "masks a pair inside a string or comment as a message's: %s",
      (line, expected) => {
        // The same text in the error's message is masked by the free-text
        // rule; the frame quoting the line must not send it as written.
        expect(redactor.redactSource([line])).toEqual([expected]);
      },
    );

    it.each([
      'const header = "Authorization: " + credentials;',
      "this.logger.debug('password=' + mask(password));",
      "const url = `/login?token=${token}`;",
      "/* don't */ const token = await sign(user);",
      "const msg = `ok ${ { a: 1 }.a }`; const token = await sign(user);",
      "const s = 'it' + \"s\"; if (password !== confirmation) {",
      'private key = "users";',
      'case "private key": return sign(user);',
      'const body = { "api key": value };',
      'private key: "asc" | "desc";',
      'throw new Error("no api key: " + reason + ".");',
      'return ok ? "password is set" : "none";',
    ])("leaves %s as it was", (line) => {
      // Code, or where a string ends: no value to mask.
      expect(redactor.redactSource([line])).toEqual([line]);
    });

    it("reads a string that is not closed on its line as ending there", () => {
      const lines = [
        "const re = /'/;",
        "const token = await sign(user);",
        'const dsn = "Password=hunter2;";',
      ];

      expect(redactor.redactSource(lines)).toEqual([
        "const re = /'/;",
        "const token = await sign(user);",
        'const dsn = "Password=[REDACTED];";',
      ]);
    });

    it("reads a template literal and a block comment across lines", () => {
      const lines = [
        "const config = `",
        "  token=9f8e7d6c5b4a",
        "`;",
        "/*",
        " * password=hunter2",
        " */",
        "const token = await sign(user);",
      ];

      expect(redactor.redactSource(lines)).toEqual([
        "const config = `",
        "  token=[REDACTED]",
        "`;",
        "/*",
        " * password=[REDACTED]",
        " */",
        "const token = await sign(user);",
      ]);
    });

    it("masks a quoted secret after a frame starts inside a template literal", () => {
      // The frame's first lines are the end of a query, so its closing
      // backtick reads as an opening one - and a quote there may be a
      // string's end as well as a value's start. It is taken for a value.
      const lines = [
        "    WHERE id = $1",
        "  `;",
        "  const apiKey = `sk_live_abcdef`;",
      ];

      expect(redactor.redactSource(lines)).toEqual([
        "    WHERE id = $1",
        "  `;",
        "  const apiKey = [REDACTED];",
      ]);
    });

    it("reads a frame of quotes and comments in linear time", () => {
      const startedAt = performance.now();

      redactor.redactSource(['"' + String.raw`\"token=a`.repeat(30_000)]);
      redactor.redactSource(["`${".repeat(30_000) + "token=a"]);
      redactor.redactSource(["/* token=a ".repeat(30_000)]);
      redactor.redactSource(['"token=a&'.repeat(30_000)]);

      expect(performance.now() - startedAt).toBeLessThan(500);
    });

    it("reads a frame of lists in strings and comments in linear time", () => {
      const startedAt = performance.now();

      redactor.redactSource(["// " + "token=[] ".repeat(30_000)]);
      redactor.redactSource(["`" + "token=[]${'token=[]'}".repeat(30_000)]);

      expect(performance.now() - startedAt).toBeLessThan(1000);
    });

    it("keeps the line count when a match spans lines", () => {
      const lines = [
        "const key = `-----BEGIN PRIVATE KEY-----",
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
        "-----END PRIVATE KEY-----`;",
        "after();",
      ];

      const output = redactor.redactSource(lines);

      expect(output).toHaveLength(lines.length);
      expect(output.join("\n")).not.toContain("MIIEvQ");
      expect(output[3]).toBe("after();");
    });

    it("keeps the lines after a PEM BEGIN marker that is never closed", () => {
      const lines = [
        'if (!pem.startsWith("-----BEGIN PRIVATE KEY-----")) {',
        '  throw new Error("not a private key");',
        "}",
      ];

      expect(redactor.redactSource(lines)).toEqual(lines);
    });

    it("masks a key cut off by the end of the frame, keeping the line count", () => {
      const lines = [
        "const key = `-----BEGIN PRIVATE KEY-----",
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
        "VJTUt9Us8cKjMzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDu",
      ];

      const output = redactor.redactSource(lines);

      expect(output).toHaveLength(3);
      expect(output.join("\n")).not.toMatch(/MIIEvQ|VJTUt9/);
    });
  });

  describe("configuration", () => {
    it("uses a custom replacement string", () => {
      const custom = new LogRedactor({ replacement: "***" });

      expect(custom.redactMessage("password=hunter2")).toContain("***");
    });

    it("accepts extra sensitive keys", () => {
      const custom = new LogRedactor({ keys: ["nationalId"] });

      expect(
        custom.redactAttributes({ nationalId: "123", other: "keep" }),
      ).toEqual({ nationalId: "[REDACTED]", other: "keep" });
    });

    it("applies a caller-supplied pattern to every occurrence", () => {
      // A pattern supplied without /g would silently redact only the first hit.
      const custom = new LogRedactor({ patterns: [/CUST-\d+/] });

      const output = custom.redactMessage("CUST-1 and CUST-2");

      expect(output).not.toContain("CUST-1");
      expect(output).not.toContain("CUST-2");
    });

    it("never moves the lastIndex of a caller's own global pattern", () => {
      // The application may be in the middle of an exec() loop over the very
      // object it handed in, logging a line per match.
      const pattern = /CUST-\d+/g;
      const custom = new LogRedactor({ patterns: [pattern] });
      const text = "CUST-1 and CUST-2";

      const found: string[] = [];
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) && found.length < 3) {
        found.push(match[0]);
        custom.redactMessage(`matched ${match[0]}`);
        custom.redactSource([`const id = "${match[0]}";`]);
      }

      expect(found).toEqual(["CUST-1", "CUST-2"]);
      expect(custom.redactMessage("CUST-3")).toBe("[REDACTED]");
    });

    it("can turn the defaults off entirely", () => {
      const custom = new LogRedactor({ useDefaultPatterns: false });

      expect(custom.redactMessage("password=hunter2")).toBe("password=hunter2");
      expect(custom.redactMessage("4242424242424242")).toBe("4242424242424242");
    });

    it("still masks sensitive attribute keys with the defaults off", () => {
      // Key masking is a separate mechanism from the text patterns.
      const custom = new LogRedactor({ useDefaultPatterns: false });

      expect(custom.redactAttributes({ password: "hunter2" })).toEqual({
        password: "[REDACTED]",
      });
    });
  });
});
