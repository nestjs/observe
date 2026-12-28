import { UnauthorizedException } from "@nestjs/common";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, relative } from "path";
import { pathToFileURL } from "url";
import { setFlagsFromString } from "v8";
import { runInNewContext } from "vm";
import { LogRedactor } from "./log-redactor.js";
import { collectCodeFrames } from "./source-context.util.js";
import { resetSourceMapCache } from "./source-map-resolver.util.js";

/**
 * Code frames are read off the host's disk and shipped, so the one property
 * that matters here is which files that can ever be. The frame path is gated
 * on the way in; these check that the path a source map redirects it to is
 * gated the same way, since the map is a second input that can name any file.
 */
describe("collectCodeFrames with source maps", () => {
  // Under the working directory, because that is the containment root: only
  // a compiled file inside it is eligible to have its map read at all.
  let inside: string;
  // Outside it: where a map must not be able to reach.
  let outside: string;
  let bundles = 0;

  beforeAll(() => {
    inside = mkdtempSync(join(process.cwd(), ".tmp-source-context-"));
    outside = mkdtempSync(join(tmpdir(), "observe-source-context-"));
  });

  afterAll(() => {
    rmSync(inside, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  beforeEach(() => resetSourceMapCache());

  /**
   * A one-line compiled file whose map sends line 1 to line 1 of `source`.
   * "AAAA" is the one VLQ segment that does exactly that.
   */
  const compile = (name: string, source: string, sourcesContent?: string[]) => {
    const dir = join(inside, name);
    mkdirSync(dir);
    const compiled = join(dir, "main.js");
    writeFileSync(
      compiled,
      `throw new Error("boom");\n//# sourceMappingURL=main.js.map\n`,
    );
    writeFileSync(
      join(dir, "main.js.map"),
      JSON.stringify({
        version: 3,
        sources: [source],
        names: [],
        mappings: "AAAA",
        ...(sourcesContent ? { sourcesContent } : {}),
      }),
    );
    return compiled;
  };

  const stackAt = (compiled: string) =>
    `Error: boom\n    at run (${compiled}:1:1)`;

  it("reads a mapped source that lives under the working directory", () => {
    const compiled = compile("in-tree", "./main.ts");
    writeFileSync(
      join(inside, "in-tree", "main.ts"),
      "const x = 1;\nthrow new Error('boom');\n",
    );

    const frames = collectCodeFrames(stackAt(compiled), { sourceMaps: true });

    expect(frames).toHaveLength(1);
    expect(basename(frames![0].file)).toBe("main.ts");
    expect(frames![0].lines[0]).toBe("const x = 1;");
  });

  it.each([
    ["a package", "webpack://app/./src/main.ts"],
    ["a scoped package", "webpack://@acme/app/./src/main.ts"],
    ["a package with no name", "webpack:///./src/main.ts"],
    ["two modules with one name", "webpack://app/./src/main.ts?1f2e"],
  ])("names a bundled source from the project root for %s", (_, source) => {
    const compiled = compile(`bundled-${bundles++}`, source, [
      "const embedded = true;\n",
    ]);

    const frames = collectCodeFrames(stackAt(compiled), { sourceMaps: true });

    expect(frames).toHaveLength(1);
    expect(frames![0].file).toBe(join(process.cwd(), "src/main.ts"));
    expect(frames![0].lines[0]).toBe("const embedded = true;");
  });

  it("names a bundled source that lives above the project root", () => {
    const compiled = compile(
      "bundled-above",
      "webpack://app/../../packages/shared/src/money.ts",
      ["const embedded = true;\n"],
    );

    const frames = collectCodeFrames(stackAt(compiled), { sourceMaps: true });

    expect(frames![0].file).toBe(
      join(process.cwd(), "../../packages/shared/src/money.ts"),
    );
  });

  it("reads a bundled source from disk when the map does not embed it", () => {
    const source = join(inside, "on-disk.ts");
    writeFileSync(source, "const onDisk = true;\n");
    const compiled = compile(
      "bundled-on-disk",
      `webpack://app/./${basename(inside)}/on-disk.ts`,
    );

    const frames = collectCodeFrames(stackAt(compiled), { sourceMaps: true });

    expect(frames![0].file).toBe(source);
    expect(frames![0].lines[0]).toBe("const onDisk = true;");
  });

  it("refuses to read a mapped source outside the working directory", () => {
    const secret = join(outside, "secret.ts");
    writeFileSync(secret, "TOP SECRET\n");
    // A relative path, as a map's `sources` would carry it - and one that
    // clears the extension allowlist, so containment is the only thing left.
    const compiled = compile(
      "escape",
      relative(join(inside, "escape"), secret).split("\\").join("/"),
    );

    const frames = collectCodeFrames(stackAt(compiled), { sourceMaps: true });

    expect(JSON.stringify(frames ?? [])).not.toContain("TOP SECRET");
    expect(frames).toBeUndefined();
  });

  it("still uses embedded source for a path outside the working directory", () => {
    // `sourcesContent` is the build's own copy of the source - nothing is read
    // from disk, so there is nothing to contain. A container shipping only
    // dist depends on this path.
    const compiled = compile("embedded", "../../../elsewhere/main.ts", [
      "const embedded = true;\n",
    ]);

    const frames = collectCodeFrames(stackAt(compiled), { sourceMaps: true });

    expect(frames).toHaveLength(1);
    expect(frames![0].lines[0]).toBe("const embedded = true;");
  });

  it("does not follow a link to a compiled file outside the working directory", () => {
    // Linked-out code - a package linked in, a directory link - that embeds
    // its own source in its map.
    const dir = join(outside, "linked-build");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "main.js"),
      `throw new Error("boom");\n//# sourceMappingURL=main.js.map\n`,
    );
    writeFileSync(
      join(dir, "main.js.map"),
      JSON.stringify({
        version: 3,
        sources: ["./refund-policy.ts"],
        names: [],
        mappings: "AAAA",
        sourcesContent: ["TOP SECRET\n"],
      }),
    );
    const link = join(inside, "linked-build");
    symlinkSync(dir, link);

    const frames = collectCodeFrames(stackAt(join(link, "main.js")), {
      sourceMaps: true,
    });

    expect(JSON.stringify(frames ?? [])).not.toContain("TOP SECRET");
  });

  it("does not read a map outside the working directory", () => {
    const map = join(outside, "elsewhere.js.map");
    writeFileSync(
      map,
      JSON.stringify({
        version: 3,
        sources: ["./main.ts"],
        names: [],
        mappings: "AAAA",
        sourcesContent: ["TOP SECRET\n"],
      }),
    );
    const dir = join(inside, "map-out");
    mkdirSync(dir);
    const compiled = join(dir, "main.js");
    writeFileSync(
      compiled,
      `throw new Error("boom");\n//# sourceMappingURL=${relative(dir, map).split("\\").join("/")}\n`,
    );

    const frames = collectCodeFrames(stackAt(compiled), { sourceMaps: true });

    expect(JSON.stringify(frames ?? [])).not.toContain("TOP SECRET");
    // The compiled file itself is still the application's, and read.
    expect(frames?.[0].lines[0]).toBe('throw new Error("boom");');
  });

  it("parses a map once, however its compiled file is spelt", () => {
    // A frame's path comes off a stack, which a driver can copy from a
    // server's reply: `/app/dist/./main.js`, `/app/dist/././main.js`, ... are
    // one file, and each spelling held a parsed copy of its map.
    const compiled = compile("spelt", "./main.ts", ["const first = 1;\n"]);
    // Built by hand: `join` would fold the dots away.
    const spelt = (dots: number) =>
      `${join(inside, "spelt")}${"/.".repeat(dots)}/main.js`;

    const first = collectCodeFrames(stackAt(spelt(1)), { sourceMaps: true });
    // Rewritten on disk: a spelling that parses the map again reads this.
    writeFileSync(
      `${compiled}.map`,
      JSON.stringify({
        version: 3,
        sources: ["./main.ts"],
        names: [],
        mappings: "AAAA",
        sourcesContent: ["const second = 2;\n"],
      }),
    );
    const second = collectCodeFrames(stackAt(spelt(2)), { sourceMaps: true });

    expect(first?.[0].lines[0]).toBe("const first = 1;");
    expect(second?.[0].lines[0]).toBe("const first = 1;");
  });
});

/**
 * A stack is message plus frames, and the message is routinely built from
 * request input. These pin down that only what V8 wrote is read as a frame.
 */
describe("collectCodeFrames on a stack with an untrusted message", () => {
  let inside: string;
  let outside: string;
  let secret: string;

  beforeAll(() => {
    inside = mkdtempSync(join(process.cwd(), ".tmp-source-context-"));
    outside = mkdtempSync(join(tmpdir(), "observe-source-context-"));
    secret = join(inside, "secrets.js");
    writeFileSync(secret, "module.exports = {};\n");
  });

  afterAll(() => {
    rmSync(inside, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const forged = () => `x\n    at f (${secret}:1:1)`;
  const collect = (error: Error & { code?: unknown }) =>
    collectCodeFrames(error.stack, {
      message: error.message,
      name: error.name,
      code: typeof error.code === "string" ? error.code : undefined,
    });
  const files = (frames: ReturnType<typeof collectCodeFrames>) =>
    (frames ?? []).map((frame) => basename(frame.file));

  it("does not read a frame that the message spelled out", () => {
    const frames = collect(new Error(`Invalid id: ${forged()}`));

    expect(files(frames)).not.toContain("secrets.js");
    // The real frames - this file - are still read.
    expect(files(frames)).toContain("source-context.util.spec.ts");
  });

  it("does not read one from a quoted value that closes on its own line", () => {
    // The shape a driver error takes: `invalid input syntax for type uuid: "<value>"`.
    const frames = collect(new Error(`invalid input: "${forged()}\n"`));

    expect(files(frames)).not.toContain("secrets.js");
  });

  it("stops at text appended after the frames", () => {
    const error = new Error("outer");
    error.stack += `\nCaused by: Error: ${forged()}`;

    expect(files(collect(error))).not.toContain("secrets.js");
  });

  it("reads nothing when the message no longer matches the stack", () => {
    const error = new Error(`Invalid id: ${forged()}`);
    // Read first: a runtime with `prepareStackTrace` installed formats the
    // stack on first access, and the header is fixed from then on.
    void error.stack;
    error.message = "Invalid id";

    expect(collect(error)).toBeUndefined();
  });

  it("reads the frames of an error whose name contains its message", () => {
    // `UnauthorizedException: Unauthorized` - the message's first match on
    // the stack is inside the name, not where the frames start.
    expect(files(collect(new UnauthorizedException()))).toContain(
      "source-context.util.spec.ts",
    );
  });

  it("reads the frames of an error with no message", () => {
    expect(collect(new Error())?.[0].file).toContain(
      "source-context.util.spec",
    );
  });

  it("reads the frames of an ES module, which name their file by URL", () => {
    const module = join(inside, "module.mjs");
    writeFileSync(module, 'throw new Error("boom");\n');

    const frames = collectCodeFrames(
      `Error: boom\n    at run (${pathToFileURL(module).href}:1:7)`,
      { message: "boom" },
    );

    expect(frames).toEqual([
      {
        file: module,
        line: 1,
        firstLine: 1,
        lines: ['throw new Error("boom");', ""],
      },
    ]);
  });

  it("redacts the whole file before cutting a frame out of it", () => {
    // The frame starts inside the key: its BEGIN line is above the window and
    // its END line below, so a frame redacted on its own shows neither.
    const keyed = join(inside, "keyed.js");
    writeFileSync(
      keyed,
      [
        "const key = `-----BEGIN PRIVATE KEY-----",
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
        "VJTUt9Us8cKjMzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDu",
        "-----END PRIVATE KEY-----`;",
        'throw new Error("boom");',
        "",
      ].join("\n"),
    );

    const frames = collectCodeFrames(`Error: boom\n    at run (${keyed}:5:7)`, {
      message: "boom",
      linesOfContext: 2,
      redactor: new LogRedactor(),
    });

    expect(frames?.[0].firstLine).toBe(3);
    expect(frames?.[0].lines).toEqual([
      "",
      "`;",
      'throw new Error("boom");',
      "",
    ]);
  });

  it("rejects a pathological line in linear time", () => {
    // Quadratic under the pattern this replaced: ~3s for this input.
    const line = "    at " + " (".repeat(50_000) + "x";
    const startedAt = performance.now();

    collectCodeFrames(`Error: boom\n${line}`);

    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  it("reads the frames of an error whose message spans lines", () => {
    expect(files(collect(new Error("first line\nsecond line")))).toContain(
      "source-context.util.spec.ts",
    );
  });

  it("reads nothing when the message starts below the stack's first line", () => {
    const frames = collectCodeFrames(
      `Error: something else\nboom\n    at run (${secret}:1:1)`,
      { message: "boom" },
    );

    expect(frames).toBeUndefined();
  });

  it("finds where the frames start in linear time when the first line repeats the message", () => {
    // A driver error can take its message and its stack from two places - a
    // `MongoServerError` copies both off the server's reply - so neither has
    // to be what V8 wrote. Visiting every match on the first line, each with a
    // scan back to its start, was quadratic: ~4s for this input.
    const repeated = "a".repeat(75_000);
    const stack = `Error: ${repeated}\n    at run (${secret}:1:1)`;
    const startedAt = performance.now();

    // A first line that only ends with the message is not its header.
    const frames = collectCodeFrames(stack, { message: "a" });

    expect(performance.now() - startedAt).toBeLessThan(250);
    expect(frames).toBeUndefined();
    expect(files(collectCodeFrames(stack, { message: repeated }))).toEqual([
      "secrets.js",
    ]);
  });

  it("reads nothing when a stale first line ends with the new message", () => {
    const error = new Error(
      `No order with id Lookup failed\n    at f (${secret}:1:1)`,
    );
    void error.stack;
    error.message = "Lookup failed";

    expect(collect(error)).toBeUndefined();
  });

  it("reads nothing off a stack taken over from another error", () => {
    // What `new GraphQLError(message, { originalError })` does: the wrapper
    // has a name and message of its own, and the stack of the error it wraps,
    // whose message quoted the request and ends with the wrapper's.
    const cause = new Error(
      `No order with id Lookup failed\n    at f (${secret}:1:1)`,
    );
    const error = new Error("Lookup failed");
    error.name = "GraphQLError";
    error.stack = cause.stack;

    expect(collect(error)).toBeUndefined();
  });

  it("reads the frames of a Node error, whose header carries its code", () => {
    // `RangeError [ERR_OUT_OF_RANGE]: The value of "size" is out of range. ...`
    let error!: Error;
    try {
      Buffer.alloc(-1);
    } catch (thrown) {
      error = thrown as Error;
    }

    expect(files(collect(error))).toContain("source-context.util.spec.ts");
  });

  it("reads the frames of an error named after it was made", () => {
    class LookupError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "LookupError";
      }
    }

    expect(files(collect(new LookupError("No order")))).toContain(
      "source-context.util.spec.ts",
    );
  });

  it("reads a file once, however its frame spells it", () => {
    // Every spelling of one file - dot segments, a directory link inside the
    // application - held a full copy of it, read and split again.
    const file = join(inside, "spelt.js");
    writeFileSync(file, "const first = 1;\n");
    const linked = join(inside, "linked");
    symlinkSync(inside, linked);
    const read = (path: string) =>
      collectCodeFrames(`Error: boom\n    at run (${path}:1:1)`, {
        message: "boom",
      })?.[0];

    const first = read(`${inside}/./spelt.js`);
    // Rewritten on disk: a spelling that reads the file again sees this.
    writeFileSync(file, "const second = 2;\n");

    expect(first?.lines[0]).toBe("const first = 1;");
    expect(read(`${inside}/././spelt.js`)?.lines[0]).toBe("const first = 1;");
    expect(read(file)?.lines[0]).toBe("const first = 1;");
    expect(read(join(linked, "spelt.js"))?.lines[0]).toBe("const first = 1;");
    // Each frame is still reported as it was written.
    expect(first?.file).toBe(`${inside}/./spelt.js`);
  });

  it("keeps none of the stacks its frames were read from alive", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const file = join(inside, "kept.js");
    writeFileSync(file, "const kept = 1;\n");
    // Read once first, so the file's own lines are not counted below.
    collectCodeFrames(`Error: boom\n    at run (${file}:1:1)`, {
      message: "boom",
    });

    gc();
    const before = process.memoryUsage().heapUsed;
    // Each made inside, so that nothing but its frames can keep it: a
    // message as long as a client made it, which the stack repeats. Kept as
    // error payloads keep them, until the flush.
    const kept = Array.from({ length: 8 }, (_, index) =>
      ((message: string) =>
        collectCodeFrames(`Error: ${message}\n    at run (${file}:1:1)`, {
          message,
        }))(String(index).repeat(2 * 1024 * 1024)),
    );
    // The last regular expression run holds on to what it was run against,
    // which says nothing of what the frames hold.
    /x/.test("x");
    gc();
    const retained = process.memoryUsage().heapUsed - before;

    expect(kept.map((frames) => frames?.[0].file)).toEqual(Array(8).fill(file));
    // 16 MB of stacks.
    expect(retained).toBeLessThan(6 * 1024 * 1024);
  });

  it("does not follow a symlink out of the working directory", () => {
    const target = join(outside, "target.ts");
    writeFileSync(target, "TOP SECRET\n");
    const link = join(inside, "link.ts");
    symlinkSync(target, link);

    const frames = collectCodeFrames(`Error: boom\n    at run (${link}:1:1)`, {
      message: "boom",
    });

    expect(frames).toBeUndefined();
  });
});

/**
 * With `--enable-source-maps`, Node writes the names of the source map into
 * the stack: `at run (webpack://app/src/main.ts:2:7)` for a bundled build.
 */
describe("collectCodeFrames on the frames of a bundled build", () => {
  let parent: string;
  let root: string;

  /** Makes an application with this package.json the working directory. */
  const runIn = (manifest: object | undefined) => {
    parent = mkdtempSync(join(realpathSync(tmpdir()), "observe-bundled-"));
    root = join(parent, "app");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    if (manifest) {
      write("package.json", JSON.stringify(manifest));
    }
    write("src/main.ts", "const main = 1;\n");
  };

  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };

  const framesAt = (url: string) =>
    collectCodeFrames(`Error: boom\n    at run (${url}:1:1)`);

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(parent, { recursive: true, force: true });
  });

  it.each([
    ["app", "webpack://app/src/main.ts"],
    // Node drops the `@`.
    ["@acme/app", "webpack://acme/app/src/main.ts"],
    ["app", "webpack://app/src/main.ts?1f2e"],
  ])("reads the source of %s at %s", (name, url) => {
    runIn({ name });

    const frames = framesAt(url);

    expect(frames).toHaveLength(1);
    expect(frames![0].file).toBe(join(root, "src/main.ts"));
    expect(frames![0].lines[0]).toBe("const main = 1;");
  });

  it("reads a source whose path Node escaped", () => {
    runIn({ name: "app" });
    write("my app/main.ts", "const spaced = 1;\n");

    const frames = framesAt("webpack://app/my%20app/main.ts");

    expect(frames![0].file).toBe(join(root, "my app/main.ts"));
  });

  it.each([
    ["a dependency that ships as a bundle", "webpack://pdf.js/src/main.ts"],
    ["a dependency with no name", "webpack:///src/main.ts"],
    ["a package beside the application", "webpack://app/shared/src/main.ts"],
    ["a bundled dependency", "webpack://app/node_modules/lib/index.js"],
    ["a file the runtime cannot execute", "webpack://app/secret.env"],
    ["a path out of the application", "webpack://app/..%2Fsecret.ts"],
    ["a badly escaped path", "webpack://app/%E0%A4%A.ts"],
  ])("reads nothing for %s", (_, url) => {
    runIn({ name: "app" });
    write("node_modules/lib/index.js", "lib;\n");
    write("secret.env", "TOP SECRET\n");
    write("../secret.ts", "TOP SECRET\n");

    expect(framesAt(url)).toBeUndefined();
  });

  it.each([
    ["no package.json", undefined],
    ["a package.json with no name", { private: true }],
  ])("reads nothing with %s to tell its own sources by", (_, manifest) => {
    runIn(manifest);

    expect(framesAt("webpack:///src/main.ts")).toBeUndefined();
    expect(framesAt("webpack://undefined/src/main.ts")).toBeUndefined();
  });
});
