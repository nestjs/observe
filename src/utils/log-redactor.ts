import { RedactionOptions } from "../interfaces/observe-options.interface.js";
import { stripAnsi } from "./log-line.parser.js";
import { isUrlOnlySensitiveKey, toGlobalRegExp } from "./redact-url-query.js";
import {
  createSensitiveKeyMatcher,
  normaliseKey,
  SensitiveKeyMatcher,
} from "./sensitive-keys.js";
import { WEBHOOK_SECRETS } from "./webhook-secrets.js";

/**
 * Strips secrets out of log lines before they leave the process.
 *
 * This is the only point where redaction can be done safely. Once a line has
 * been written to the shared buffer it is going to be shipped, stored, and
 * indexed on someone else's disk; scrubbing server-side would mean the secret
 * had already crossed the network and been persisted. So this runs in the
 * emitting process, on the way into the buffer, and never after.
 *
 * The default patterns are deliberately high-precision rather than exhaustive.
 * A redactor that mangles ordinary log content gets switched off, and a
 * switched-off redactor protects nothing - so the defaults only match things
 * that are unambiguously credentials. Anything domain-specific belongs in
 * `patterns`.
 *
 * Note what this is not: it is a safety net for secrets that leak into logs by
 * accident, not a guarantee that none can. Deliberately logging a credential in
 * a shape nothing here matches will still ship it.
 */

const DEFAULT_REPLACEMENT = "[REDACTED]";

interface PatternRule {
  pattern: RegExp;
  /**
   * Replacement applied to a match. A function lets a rule keep the part that
   * identifies what was redacted (the key name, the scheme) while masking only
   * the value.
   */
  replace: (replacement: string, ...groups: string[]) => string;
}

/**
 * A rule a regex cannot express in linear time, written as a scan instead.
 * `mask` turns a matched secret into its replacement.
 */
interface ScanRule {
  scan: (text: string, mask: (secret: string) => string) => string;
}

type CompiledRule = PatternRule | ScanRule;

/**
 * Where a bare token may start: not inside a word, but also right after a
 * percent escape (`%2FeyJ...`, a URL-encoded path) or a JSON escape
 * (`\neyJ...`, `\u0022eyJ...`), whose last character would otherwise read as
 * the token's own.
 */
const TOKEN_START = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=%[0-9A-Fa-f]{2})|(?<=\\[nrtbf])|(?<=\\u[0-9A-Fa-f]{4}))`;

/**
 * A run of base64url characters at least `min` long. Written as `{min}` and
 * then `*` rather than `{min,}`: V8 keeps a backtrack entry per character of a
 * counted quantifier, and a run of ~5.6 MB exhausted its stack, so recording
 * the error replaced it with a RangeError.
 */
const tokenRun = (min: number) =>
  min === 0 ? "[A-Za-z0-9_-]*" : `[A-Za-z0-9_-]{${min}}[A-Za-z0-9_-]*`;

const PEM_BEGIN = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/g;
const PEM_END = /-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g;
/** The shortest line of base64 taken for the body of a key with no END line. */
const MIN_PEM_BODY_LINE = 16;

/**
 * PEM private keys, BEGIN through END.
 *
 * A scan rather than `BEGIN[\s\S]*?END`: on a BEGIN marker with no END after
 * it that lazy run read to the end of the text before failing, and every
 * later marker read it again - quadratic, on an error message a client can
 * fill. Here the END markers are found once, and each BEGIN is paired with the
 * first one after it, as the lazy run did.
 *
 * A BEGIN with no END after it is a key cut off - by a truncated message, the
 * edge of a code frame - and its body is masked as far as it still reads as
 * one: lines of base64, the first at least `MIN_PEM_BODY_LINE` long. A marker
 * that heads no such line (quoted in prose, or in code that checks for one) is
 * left as it was.
 */
function scanPemBlocks(text: string, mask: (secret: string) => string) {
  if (!text.includes("PRIVATE KEY-----")) {
    return text;
  }
  const ends: number[][] = [];
  for (const match of text.matchAll(PEM_END)) {
    ends.push([match.index, match.index + match[0].length]);
  }

  let output = "";
  let copiedTo = 0;
  let nextEnd = 0;
  const begin = new RegExp(PEM_BEGIN.source, "g");
  let match: RegExpExecArray | null;
  while ((match = begin.exec(text))) {
    const bodyFrom = match.index + match[0].length;
    while (nextEnd < ends.length && ends[nextEnd][0] < bodyFrom) {
      nextEnd++;
    }
    const blockEnd =
      nextEnd < ends.length ? ends[nextEnd++][1] : pemBodyEnd(text, bodyFrom);
    if (blockEnd === undefined) {
      continue;
    }
    output +=
      text.slice(copiedTo, match.index) +
      mask(text.slice(match.index, blockEnd));
    copiedTo = blockEnd;
    begin.lastIndex = blockEnd;
  }
  return copiedTo === 0 ? text : output + text.slice(copiedTo);
}

/**
 * Where the base64 lines after a BEGIN marker stop, or `undefined` when none
 * follows it. A line break may be written raw or JSON-escaped.
 */
function pemBodyEnd(text: string, from: number): number | undefined {
  let end: number | undefined;
  let at = from;
  for (let line = 0; ; line++) {
    const breakLength = lineBreakAt(text, at);
    if (breakLength === 0) {
      return end;
    }
    let runEnd = at + breakLength;
    while (
      runEnd < text.length &&
      (text[runEnd] === " " || text[runEnd] === "\t")
    ) {
      runEnd++;
    }
    const runStart = runEnd;
    while (runEnd < text.length && isBase64Char(text.charCodeAt(runEnd))) {
      runEnd++;
    }
    const length = runEnd - runStart;
    if (length === 0 || (line === 0 && length < MIN_PEM_BODY_LINE)) {
      return end;
    }
    end = runEnd;
    at = runEnd;
  }
}

function lineBreakAt(text: string, at: number): number {
  if (text[at] === "\n") {
    return 1;
  }
  if (text[at] === "\r") {
    return text[at + 1] === "\n" ? 2 : 1;
  }
  if (text[at] === "\\") {
    if (text[at + 1] === "n") {
      return 2;
    }
    if (text[at + 1] === "r" && text[at + 2] === "\\" && text[at + 3] === "n") {
      return 4;
    }
  }
  return 0;
}

function isBase64Char(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 47 ||
    code === 61
  );
}

/**
 * A name followed by `:`, `=`, `:=` or `=>`, as free text writes a pair:
 * `password=x`, `"token": "x"`, `\"secret\":\"x\"` (JSON inside a string),
 * `'password' => 'x'` (util.inspect of a Map), `api.key: x`, `auth[token]=x`.
 * Not `==`, which compares rather than assigns, and `=>` only after a quoted
 * name, as util.inspect writes one - otherwise it is an arrow function. Must
 * not start inside a name,
 * so each name is tried once, from its first character; a bracket is not part
 * of the name's own run, so `[token=x]` is a name after a bracket. The `--`
 * of a command's option is not part of it either: `--password=x`.
 *
 * Of a name written with spaces - `"Api Key": "x"`, `session id: x` - this is
 * the last word, which may be a number (`"Password 2"`). The words before it
 * are read back from there, by `quotedNameStart` and `spacedNameStart`.
 */
const KEY_CANDIDATE =
  /(?:(?<![\w$.-])|(?<=(?<![\w$.-])--))((?:\\?["'])?)((?:[A-Za-z_$]|(?<=[ \t])\d)[\w$.-]*(?:\[[\w$.-]*\])*)((?:\\?["'])?)[ \t]*(:=|=>|:|=(?!=))[ \t]*/g;

/**
 * How far back the words of a name written with spaces are looked for. Bounds
 * the look-back, so a line of nothing but words is still read in linear time.
 */
const SPACED_NAME_REACH = 64;

/**
 * What may follow a word that is a credential by itself and still leave a name
 * for one: `password confirmation: x`, `secret value: x`, `secret key: x`.
 *
 * A closed list, where the shared matcher takes any word, because without
 * quotes a sentence reads the same as a name: `invalid password for user: bob`
 * and `password length: 8` say what went wrong, and hold no secret.
 */
const CREDENTIAL_NAME_ENDING =
  /^(?:key|value|hash|confirm|confirmation|again|repeat)$/i;

/**
 * What every name the shared matcher calls sensitive contains, written
 * without separators. Tested first so the matcher - which splits a name into
 * words - runs only for the few names that could be one.
 */
const KEY_STEMS = /pass|pwd|secret|token|auth|cred|key|sig|jwt|cookie|session/i;

/**
 * A parameter of a query string or fragment quoted in the text, named as only
 * a URL makes sensitive - `?key=`, `&sig=`, `?code=...&state=...` (see
 * `isUrlOnlySensitiveKey`). Tested first for the same reason as `KEY_STEMS`,
 * which `code` and `state` are not in.
 */
const URL_ONLY_KEY_HINT = /[?&#](?:code|state|sig|key)=/i;

/**
 * Names whose value is a whole header: a scheme and a credential
 * (`Authorization: ApiKey sk_...`), or every cookie of a `Cookie` line.
 */
const HEADER_KEY = /(?:authorization|cookie)$/;

/** Where a bare value ends: what the old rule's `[^\s,;&}"']` stopped at. */
const BARE_VALUE_END = /[\s,;&}"']/;
/**
 * Where a header value ends: the line, a quote, or the object it sits in. Not
 * a comma - a Digest credential is a list of them. A quote or brace of the
 * header's own does not end it (see `endOfHeader`).
 */
const HEADER_VALUE_END = /[\r\n"'\\}]/;
const SCHEME_WORD = /^(?:bearer|basic|token)$/i;
/** What makes the value in front of it a name too: `token: ssn = x`. */
const NEXT_SEPARATOR = /[ \t]*(?::=|=>|:|=(?!=))/y;
/**
 * What follows a header printed as a list or an object: where any header value
 * ends, or a comma and the next entry. Anything else is still the header's, for
 * a cookie may be named `[x]`: `Cookie: [x]=1; sid=...`, `Cookie: [x],; sid=...`.
 */
const AFTER_STRUCTURE =
  /[ \t]*(?:$|[\r\n"'\\}]|,[ \t]*(?:$|[\r\n"'\\]|[\w$-]{1,128}:))/y;
/**
 * What `util.inspect` writes in front of a bracket: `[Object: null prototype]`,
 * `Map(1)`, a class's name. The bracket must stand apart from what it holds, as
 * `inspect` prints one, so `token: Expired {"status":401}` is a word and then
 * JSON. The counts are bounded so a run of openings is not reread from each.
 */
const INSPECT_PREFIX =
  /(?:\[[^\][\r\n]{1,128}: null prototype\]|[A-Z][\w$]{0,127}(?:\(\d{1,16}\))?(?: \[[^\][\r\n]{1,128}\])?) (?=[{[](?:[\s}\]]|\\n))/y;

/**
 * `key=value` / `"key": "value"`, the value masked and the key kept - a log
 * reading `password=[REDACTED]` is far more useful than one where the whole
 * pair vanished.
 *
 * A scan rather than a regex, for what a regex could not read: a quoted value
 * past the quotes it escapes, JSON inside a string (`\"password\":\"x\"`), a
 * value cut off before its closing quote, an object or array under a
 * sensitive name, a header that runs past its first space. Every character is
 * read a bounded number of times: a value is read once, and the scan resumes
 * after it.
 *
 * The name is held to the same matcher as an attribute's key - the
 * deployment's `redaction.keys` included - so free text and structured data
 * cannot drift apart. A name that is a parameter of a quoted URL - written
 * straight after its `?`, `&` or `#`, and straight before its `=` - is held
 * to what a recorded URL is, too: `?key=`, `&sig=`, `?code=` and `&state=`
 * are masked there and nowhere else, so `code=42 state=open` in prose stays.
 *
 * A name written with spaces is read whole where its quotes show where it
 * starts, and held to the matcher like any other. Without quotes only the
 * words that make a credential's name are taken (see `spacedNameStart`), and
 * in source only inside a string or a comment: in code, `private key = "x"`
 * declares a field called `key`.
 *
 * `literalValuesOnly` is the variant for source code, where the text either
 * side of a `:` or `=` is mostly identifiers: `const token = await sign(user)`
 * assigns no secret, and masking `await` would shred every frame that mentions
 * a credential by name. In source a secret is a literal, so only a quoted
 * value is masked there - in code. Inside a string, a template literal or a
 * comment the text is text again, and a pair there is read as a message's
 * is: `"...?base=USD&token=9f8e..."`, a connection string's `Password=x;`,
 * `--password=x` in a shell command, a commented-out `DB_PASSWORD=x`. See
 * `sourceTextReader` for how a frame is read for them.
 */
function keyValueRule(
  isSensitiveKey: SensitiveKeyMatcher,
  configuredKeys: ReadonlySet<string>,
  literalValuesOnly: boolean,
): ScanRule {
  // Configured keys are matched exactly and can be anything, so the cheap stem
  // test in front of the matcher cannot stand in for them.
  const checkEveryKey = configuredKeys.size > 0;
  const isSensitive = (key: string) => {
    const bare = key.replace(/[-_. [\]]/g, "");
    return (checkEveryKey || KEY_STEMS.test(bare)) && isSensitiveKey(key);
  };
  return {
    scan: (text, mask) => {
      // Most lines name no credential at all; they are passed over whole.
      if (
        !checkEveryKey &&
        !KEY_STEMS.test(text) &&
        !URL_ONLY_KEY_HINT.test(text)
      ) {
        return text;
      }
      const candidate = new RegExp(KEY_CANDIDATE.source, "g");
      const textAt = literalValuesOnly ? sourceTextReader(text) : undefined;
      // Kept until the scan passes it, so a string or comment holding many
      // values is read for its end once.
      const spanEnds = textAt && new Map<SourceSpan, number>();
      const names: NameRun = { end: -1 };
      let output = "";
      let copiedTo = 0;
      let match: RegExpExecArray | null;
      while ((match = candidate.exec(text))) {
        const key = match[2];
        const valueStart = match.index + match[0].length;
        // Inside a value that is masked already, and only read again.
        if (valueStart < copiedTo || (match[4] === "=>" && !match[3])) {
          continue;
        }
        // In source, where the name sits: in code, or in text.
        const nameAt = match.index + match[1].length;
        let quotedStart = -1;
        let spacedStart = -1;
        if (
          !isSensitive(key) &&
          !(isUrlOnlySensitiveKey(key) && isQueryParameter(text, match))
        ) {
          if (match[1]) {
            continue;
          }
          quotedStart = match[3] ? quotedNameStart(text, match) : -1;
          if (quotedStart !== -1) {
            if (!isSensitive(text.slice(quotedStart, nameAt + key.length))) {
              continue;
            }
          } else {
            spacedStart = spacedNameStart(
              text,
              match,
              isSensitive,
              configuredKeys,
            );
            if (spacedStart === -1 || textAt?.(nameAt) === "code") {
              continue;
            }
          }
        }
        // `"token=" + token`: a quote opened before the name and not closed
        // after it means the pair is inside a string, and a value starting
        // with that quote is the string ending, not a value.
        const opening =
          spacedStart === -1 ? match[1] : text[spacedStart - 1] ?? "";
        const enclosing =
          !match[3] && /["']$/.test(opening) ? opening.replace("\\", "") : "";
        if (
          enclosing &&
          (text[valueStart] === enclosing ||
            (text[valueStart] === "\\" && text[valueStart + 1] === enclosing))
        ) {
          continue;
        }
        const header = HEADER_KEY.test(key.toLowerCase().replace(/[-_]/g, ""));
        const within = textAt?.(nameAt);
        // `"no api key: " + reason`: in source the string is known to end here.
        if (spacedStart !== -1 && within === text[valueStart]) {
          continue;
        }
        // A quoted value - `\"x\"` included - is read as in code: a quote
        // there may also be where the string ends (`"a&token=" + t`), but
        // a frame that starts inside a template literal reads its closing
        // backtick as an opening one, and a secret quoted after it would be
        // missed.
        const first = text[valueStart];
        if (
          within !== undefined &&
          within !== "code" &&
          first !== '"' &&
          first !== "'" &&
          first !== "`" &&
          !(first === "\\" && /["']/.test(text[valueStart + 1] ?? ""))
        ) {
          // `case "private key": return x`: the name was a string of its own,
          // and what follows it is code.
          if (quotedStart !== -1 && within === match[3]) {
            continue;
          }
          let spanEnd = spanEnds?.get(within) ?? -1;
          if (
            (header || first === "{" || first === "[") &&
            spanEnd <= valueStart
          ) {
            spanEnd = endOfSpan(text, valueStart, within);
            spanEnds?.set(within, spanEnd);
          }
          const end = readBareInText(text, valueStart, header, spanEnd, names);
          if (end !== -1) {
            output += text.slice(copiedTo, valueStart);
            output += mask(text.slice(valueStart, end));
            copiedTo = end;
            candidate.lastIndex = resumeAt(text, valueStart, end);
          }
          continue;
        }
        const valueEnd = readValue(
          text,
          valueStart,
          literalValuesOnly,
          header,
          names,
        );
        if (valueEnd === -1) {
          continue;
        }
        output += text.slice(copiedTo, valueStart);
        output += mask(text.slice(valueStart, valueEnd));
        copiedTo = valueEnd;
        candidate.lastIndex = resumeAt(text, valueStart, valueEnd);
      }
      return copiedTo === 0 ? text : output + text.slice(copiedTo);
    },
  };
}

/**
 * The last run of text read as a bare value and found to end in a colon, so to
 * be names and no value. Every name in such a run has the rest of it behind
 * its own colon, which would otherwise be read again for each:
 * `token:token:token:`.
 */
interface NameRun {
  end: number;
}

/**
 * Where the scan goes on after a masked value: past it, or from its start when
 * a separator follows. The value may then be the name of the next pair, whose
 * own value is masked as well: `bad token: ssn = x`. It stays masked itself,
 * for nothing tells such a name from a password.
 */
function resumeAt(text: string, valueStart: number, valueEnd: number): number {
  NEXT_SEPARATOR.lastIndex = valueEnd;
  return NEXT_SEPARATOR.test(text) ? valueStart : valueEnd;
}

/**
 * What a character of source sits in: code, a string or template literal
 * (named by its quote), or a comment.
 */
type SourceSpan = "code" | '"' | "'" | "`" | "comment";

/**
 * Reads a frame of source once, front to back, and tells what each position
 * asked about sits in. Positions must be asked about in order - as the scan
 * finds its names - so however many are asked, every character is read once.
 *
 * A comment is recognised before a quote, so `// don't` opens no string. A
 * `'` or `"` string ends at its line, as JavaScript's do, so a quote it
 * misreads - one in a regular expression, an apostrophe in JSX - is text for
 * the rest of that line only. A template literal's `${...}` is code again,
 * through the brace that closes it. A frame cut out of the middle of a file
 * may start inside a template literal or a comment. That start is read as
 * code, as every frame was before; a template literal's closing backtick
 * then opens one, and the code up to the next backtick is read as text,
 * where a bare value after a credential's name is masked although it is
 * code.
 */
function sourceTextReader(text: string): (at: number) => SourceSpan {
  let span: SourceSpan = "code";
  let blockComment = false;
  // One count of open braces per `${` the code is inside.
  const expressions: number[] = [];
  let read = 0;
  return (at) => {
    while (read < at) {
      const char = text[read];
      const next = text[read + 1];
      if (span === "code") {
        if (char === "/" && (next === "/" || next === "*")) {
          span = "comment";
          blockComment = next === "*";
          read += 2;
          continue;
        }
        if (char === '"' || char === "'" || char === "`") {
          span = char;
        } else if (char === "{" && expressions.length > 0) {
          expressions[expressions.length - 1]++;
        } else if (char === "}" && expressions.length > 0) {
          if (expressions[expressions.length - 1] === 0) {
            expressions.pop();
            span = "`";
          } else {
            expressions[expressions.length - 1]--;
          }
        }
      } else if (span === "comment") {
        if (blockComment ? char === "*" && next === "/" : char === "\n") {
          span = "code";
          read += blockComment ? 2 : 1;
          continue;
        }
      } else if (char === "\\") {
        read += 2;
        continue;
      } else if (char === span || (char === "\n" && span !== "`")) {
        span = "code";
      } else if (span === "`" && char === "$" && next === "{") {
        span = "code";
        expressions.push(0);
        read += 2;
        continue;
      }
      read += 1;
    }
    return span;
  };
}

/**
 * Where a value without quotes ends inside a string or comment of source, or
 * -1 when there is none: where a message's would, and also at a backtick, a
 * `${`, or the `*\/` closing a comment - the text's own end. A list or an
 * object is read through its closing bracket, up to `spanEnd`.
 */
function readBareInText(
  text: string,
  at: number,
  header: boolean,
  spanEnd: number,
  names: NameRun,
): number {
  if (text[at] === "{" || text[at] === "[") {
    // Read no further than the string or comment it is written in.
    const span = text.slice(0, spanEnd);
    return header
      ? readHeader(span, at)
      : runUntil(span, readBracketed(span, at), BARE_VALUE_END);
  }
  if (header) {
    const end = endOfHeader(text, at, spanEnd, true);
    return end === at ? -1 : end;
  }
  if (at < names.end) {
    return -1;
  }
  let end = at;
  while (
    end < text.length &&
    !BARE_VALUE_END.test(text[end]) &&
    !endsSourceText(text, end)
  ) {
    end++;
  }
  if (text[end - 1] === ":") {
    // Nothing, or the next pair's key.
    names.end = end;
    return -1;
  }
  return end === at ? -1 : end;
}

/** Whether the text a frame of source quotes stops at `at`, whatever is in it. */
function endsSourceText(text: string, at: number): boolean {
  const char = text[at];
  return (
    char === "\n" ||
    char === "`" ||
    (char === "$" && text[at + 1] === "{") ||
    (char === "*" && text[at + 1] === "/")
  );
}

/** Where the string, template literal or comment that `at` sits in ends. */
function endOfSpan(text: string, at: number, within: SourceSpan): number {
  for (let i = at; i < text.length; i++) {
    const char = text[i];
    if (within === "comment") {
      if (char === "\n" || (char === "*" && text[i + 1] === "/")) {
        return i;
      }
    } else if (char === "\\") {
      i++;
    } else if (char === within || (char === "\n" && within !== "`")) {
      return i;
    }
  }
  return text.length;
}

/**
 * Whether a `KEY_CANDIDATE` match is a parameter of a quoted URL: right
 * after its `?`, `&` or `#`, right before a bare `=`. `a&&state=1` is code.
 */
function isQueryParameter(text: string, match: RegExpExecArray): boolean {
  const before = text[match.index - 1];
  return (
    (before === "?" ||
      before === "#" ||
      (before === "&" && text[match.index - 2] !== "&")) &&
    match[0] === `${match[2]}=`
  );
}

/**
 * Where a quoted name whose last word is `match` starts, right after its
 * opening quote, or -1 when that is not found: `"Api Key": x`. Not a string
 * chosen by a `?`: `ok ? "password is set" : "none"`.
 */
function quotedNameStart(text: string, match: RegExpExecArray): number {
  const quote = match[3].at(-1);
  const from = Math.max(0, match.index - SPACED_NAME_REACH);
  let start = match.index;
  while (start > from && /[\w$.\-[\] \t]/.test(text[start - 1])) {
    start--;
  }
  // A blank after it is a string that closed there, not one that opens.
  if (text[start - 1] !== quote || isBlank(text[start])) {
    return -1;
  }
  let before = start - 2;
  while (before >= from && (text[before] === "\\" || isBlank(text[before]))) {
    before--;
  }
  return text[before] === "?" ? -1 : start;
}

/**
 * Where a credential's name written with spaces and without quotes starts,
 * its last word being `match`, or -1 when the words before it make no such
 * name.
 *
 * Nothing shows where such a name starts, so the matcher cannot be handed the
 * words in front as they are: it would take `password for user` for one.
 * A name is two words the matcher knows only together (`api key`,
 * `session id`), a credential and one of `CREDENTIAL_NAME_ENDING`, or one the
 * deployment configured, of any number of words.
 */
function spacedNameStart(
  text: string,
  match: RegExpExecArray,
  isSensitive: SensitiveKeyMatcher,
  configuredKeys: ReadonlySet<string>,
): number {
  const key = match[2];
  const nameEnd = match.index + key.length;
  const from = Math.max(0, match.index - SPACED_NAME_REACH);
  let start = match.index;
  while (start > from && isBlank(text[start - 1])) {
    let wordEnd = start;
    while (wordEnd > from && isBlank(text[wordEnd - 1])) {
      wordEnd--;
    }
    // `wrong password. attempts: 3` - a sentence that ended, not a name.
    if (wordEnd === from || !/\w/.test(text[wordEnd - 1])) {
      return -1;
    }
    let wordStart = wordEnd;
    while (wordStart > from && /[\w$.-]/.test(text[wordStart - 1])) {
      wordStart--;
    }
    // Cut off by the reach, or the value of the pair before this one:
    // `scope=private key=orders`.
    if (
      (wordStart === from && from > 0) ||
      (wordStart > 0 && text[wordStart - 1] === match[4])
    ) {
      return -1;
    }
    const name = text.slice(wordStart, nameEnd);
    if (
      configuredKeys.has(normaliseKey(name)) ||
      (start === match.index &&
        isSensitive(name) &&
        (CREDENTIAL_NAME_ENDING.test(key) ||
          !isSensitive(text.slice(wordStart, wordEnd))))
    ) {
      return wordStart;
    }
    if (configuredKeys.size === 0) {
      return -1;
    }
    start = wordStart;
  }
  return -1;
}

function isBlank(char: string | undefined): boolean {
  return char === " " || char === "\t";
}

/** Where the value starting at `at` ends, or -1 when there is none to mask. */
function readValue(
  text: string,
  at: number,
  literalValuesOnly: boolean,
  header: boolean,
  names: NameRun,
): number {
  const first = text[at];
  if (first === undefined) {
    return -1;
  }

  let end: number;
  const bracket = literalValuesOnly ? -1 : structureAt(text, at);
  if (first === "\\" && (text[at + 1] === '"' || text[at + 1] === "'")) {
    end = readEscapedQuoted(text, at);
  } else if (first === '"' || first === "'" || first === "`") {
    end = readQuoted(text, at, literalValuesOnly);
  } else if (literalValuesOnly) {
    return -1;
  } else if (header) {
    end = readHeader(text, at);
    return end === at ? -1 : end;
  } else if (bracket !== -1) {
    end = readBracketed(text, bracket);
  } else {
    if (at < names.end) {
      return -1;
    }
    end = runUntil(text, at, BARE_VALUE_END);
    if (text[end - 1] === ":") {
      // Nothing, or the next pair's key: `currentPassword: newPassword: x`.
      names.end = end;
      return -1;
    }
    if (end === at) {
      return -1;
    }
    if (SCHEME_WORD.test(text.slice(at, end)) && /[ \t]/.test(text[end])) {
      // `token: Bearer eyJ...` - the credential, not just its scheme.
      const credential = skipBlanks(text, end);
      const credentialEnd = runUntil(text, credential, /\s/);
      // `password: token = x` - a name and its separator, not a scheme.
      return credentialEnd > credential &&
        !/^(?::=|=>|:|=)$/.test(text.slice(credential, credentialEnd))
        ? credentialEnd
        : end;
    }
    return end;
  }

  if (literalValuesOnly) {
    return end;
  }
  // A quoted name rather than a value: `"currentPassword": "newPassword": x`.
  const after = skipBlanks(text, end);
  if (text[after] === ":" && end < text.length && bracket === -1) {
    return -1;
  }
  // Text run on behind a closing quote or bracket is the value's too:
  // `token=[abc]def`.
  while (end < text.length && /\w/.test(text[end])) {
    end++;
  }
  return end;
}

/**
 * An `Authorization` or `Cookie` value written without quotes: the rest of the
 * line, or the whole list or object the header was printed as. `set-cookie` is
 * a list whenever a response sets more than one, and the line's own rule stops
 * at the first quote in it.
 */
function readHeader(text: string, at: number): number {
  const bracket = structureAt(text, at);
  if (bracket === -1) {
    return endOfHeader(text, at, text.length, false);
  }
  const end = readBracketed(text, bracket);
  AFTER_STRUCTURE.lastIndex = end;
  return AFTER_STRUCTURE.test(text)
    ? end
    : endOfHeader(text, end, text.length, false);
}

/**
 * Where a header value written without quotes around it ends, no further than
 * `limit`.
 *
 * Nothing in a message shows whether a quote is the header's own or closes the
 * string the header is written in, but for where it stands. A header has its
 * quotes right behind a `=` - `sid="x"`, `Digest username="x", response="y"` -
 * or in the JSON some cookies hold, `prefs={"a":"b"}`. Any other ends it.
 */
function endOfHeader(
  text: string,
  at: number,
  limit: number,
  inSource: boolean,
): number {
  // Of the brackets opened right behind a `=`, and of those inside them.
  let depth = 0;
  let previous = "";
  let end = at;
  const isOver = (i: number) =>
    i >= limit || (inSource && endsSourceText(text, i));
  while (!isOver(end)) {
    const char = text[end];
    if (isBlank(char)) {
      end++;
      continue;
    }
    if (char === '"' || char === "'" || char === "\\") {
      const ownQuote =
        previous === "=" || (depth > 0 && /[{[:,]/.test(previous));
      const quotedEnd = ownQuote
        ? endOfQuotedPart(text, end, limit, inSource)
        : -1;
      if (quotedEnd === -1) {
        return end;
      }
      end = quotedEnd;
      previous = '"';
      continue;
    }
    if ((char === "{" || char === "[") && (depth > 0 || previous === "=")) {
      depth++;
    } else if ((char === "}" || char === "]") && depth > 0) {
      depth--;
    } else if (HEADER_VALUE_END.test(char)) {
      return end;
    }
    previous = char;
    end++;
  }
  return end;
}

/**
 * Where the quoted part of a header that opens at `at` ends, past its closing
 * quote, or -1 when the quote there is the one closing the string around the
 * header: `"Basic dTpw=="}`.
 *
 * Inside a string the header's quotes are escaped, `\"x\"`, and once more for
 * every string around that one: 1, 3, 7 backslashes, or 2 where `util.inspect`
 * printed the JSON. The part is closed by a quote written as its first was, has
 * its own quotes behind more of them, and is cut off by one behind fewer or by
 * the end of the line.
 */
function endOfQuotedPart(
  text: string,
  at: number,
  limit: number,
  inSource: boolean,
): number {
  const open = runUntil(text, at, /[^\\]/);
  const quote = text[open];
  const level = open - at;
  if (quote !== '"' && quote !== "'") {
    return -1;
  }
  const isOver = (i: number) =>
    i >= limit || (inSource && endsSourceText(text, i));
  let end = open + 1;
  const first = text[end];
  if (
    isOver(end) ||
    // What follows a string that ended, which no cookie or parameter has first.
    /[\s,;}\])>|]/.test(first) ||
    ((first === '"' || first === "'") && (level > 0 || first !== quote)) ||
    (first === "\\" && /[nrt]/.test(text[runUntil(text, end, /[^\\]/)]))
  ) {
    return -1;
  }
  while (!isOver(end) && !/[\r\n]/.test(text[end])) {
    const runEnd = runUntil(text, end, /[^\\]/);
    if (text[runEnd] !== quote) {
      end = runEnd + 1;
      continue;
    }
    const escapes = runEnd - end;
    // `"a\\"`: the last character is a backslash, and the quote closes.
    const closes =
      escapes === level ||
      (escapes % (2 * (level + 1)) === level && !/\w/.test(text[runEnd + 1]));
    if (closes) {
      return runEnd + 1;
    }
    if (escapes < level) {
      return end;
    }
    end = runEnd + 1;
  }
  return Math.min(end, limit);
}

/**
 * Where the bracket of the list or object printed at `at` opens, past what
 * `util.inspect` writes in front of one, or -1 when the value is neither.
 */
function structureAt(text: string, at: number): number {
  const first = text[at];
  if (first === "[" || (first >= "A" && first <= "Z")) {
    INSPECT_PREFIX.lastIndex = at;
    if (INSPECT_PREFIX.test(text)) {
      return INSPECT_PREFIX.lastIndex;
    }
  }
  return first === "{" || first === "[" ? at : -1;
}

function runUntil(text: string, at: number, stop: RegExp): number {
  let end = at;
  while (end < text.length && !stop.test(text[end])) {
    end++;
  }
  return end;
}

function skipBlanks(text: string, at: number): number {
  let end = at;
  while (isBlank(text[end])) {
    end++;
  }
  return end;
}

/**
 * A quoted value through its closing quote, past the quotes it escapes.
 *
 * In a message the value runs on through line breaks to its closing quote:
 * a multi-line secret, or a key the forwarder joined with its continuation
 * lines, is masked whole rather than its first line only. One never closed -
 * a message cut short - runs to the end of the line it started on, so what it
 * held is masked rather than the head of it kept, and the rest of the text is
 * not. In source only a template literal spans lines, and one never closed
 * runs to the end of the text.
 *
 * Linear over a whole text: a scan that finds no closing quote proves there is
 * no later quote of its kind, so no later value opening with one can scan
 * again - at most one fruitless scan per kind of quote.
 */
function readQuoted(text: string, at: number, inSource = false): number {
  const quote = text[at];
  const spansLines = !inSource || quote === "`";
  let lineEnd = -1;
  for (let i = at + 1; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") {
      i++;
    } else if (char === quote) {
      return i + 1;
    } else if (char === "\n") {
      if (!spansLines) {
        return i;
      }
      if (lineEnd === -1) {
        lineEnd = i;
      }
    }
  }
  return inSource || lineEnd === -1 ? text.length : lineEnd;
}

/**
 * A value quoted with escaped quotes - `\"x\"`, JSON inside a JSON string -
 * through its closing `\"`. Inside it, a quote of its own is `\\\"`; a quote
 * behind an even run of backslashes is the enclosing string's, and ends the
 * value before it.
 */
function readEscapedQuoted(text: string, at: number): number {
  const quote = text[at + 1];
  for (let i = at + 2; i < text.length; i++) {
    if (text[i] === "\n") {
      return i;
    }
    if (text[i] !== "\\") {
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === "\\") {
      runEnd++;
    }
    const run = runEnd - i;
    if (text[runEnd] === quote) {
      if (run % 2 === 0) {
        return runEnd;
      }
      if (run % 4 === 1) {
        return runEnd + 1;
      }
    }
    i = runEnd - 1;
  }
  return text.length;
}

/**
 * An object or array through the bracket that closes it, its strings read as
 * strings, so a bracket in one closes nothing. One never closed runs to the
 * end of the text.
 *
 * A `"` always opens a string. The other quotes - those `util.inspect` writes,
 * and the `\"` of JSON inside a string - open one only where an entry or a
 * value starts: elsewhere a `'` is an apostrophe.
 */
function readBracketed(text: string, at: number): number {
  let depth = 0;
  // Whether an entry or a value may start here, blanks and all.
  let opens = false;
  for (let i = at; i < text.length; i++) {
    const char = text[i];
    if (char === '"' || (opens && (char === "'" || char === "`"))) {
      i = readQuoted(text, i) - 1;
    } else if (char === "\\") {
      const escaped = text[i + 1];
      if (opens && (escaped === '"' || escaped === "'")) {
        i = readEscapedQuoted(text, i) - 1;
      } else {
        i++;
        if (escaped === "n" || escaped === "r" || escaped === "t") {
          // A line break of pretty-printed JSON, itself in a string.
          continue;
        }
      }
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    } else if (
      char === " " ||
      char === "\n" ||
      char === "\r" ||
      char === "\t"
    ) {
      continue;
    }
    opens = "{[(,:>".includes(char);
  }
  return text.length;
}

/**
 * A command's option that takes a value. `--no-password` and docker's
 * `--password-stdin` take none: what follows is the command's next argument.
 */
const OPTION_NAME = String.raw`--(?!no-|[\w-]*-stdin\b)([A-Za-z][\w-]{1,63})`;

/**
 * An option with its value behind a blank: `mongodump --password x`. Or what
 * says that the rest of the line is a command: the message and the `cmd` of a
 * failed `exec`.
 */
const OPTION = new RegExp(
  String.raw`\n|\bCommand failed\b|\bcmd["']?:|${TOKEN_START}${OPTION_NAME}(?=[ \t])`,
  "g",
);

/**
 * What is no value behind an option: the next one, `<password>`, `| gzip`, a
 * comment, the `\` a command goes on behind.
 */
const NO_OPTION_VALUE = /-|[|&;<>]|(?:[#\\]|[=:]+)(?:\s|$)|\[[^\]\s]*\]/y;

/**
 * A word as a sentence or a command's help has one: `use --password to`,
 * `--password string`, `--password PASSWORD`.
 */
const PLAIN_WORD = /^\(?(?:[a-z]+|[A-Z][a-z]*|[A-Z_]+)[.,:;!?)\]]*$/;

/** An option's value in source, where a `${...}` or a string's end is code. */
const SOURCE_OPTION_VALUE =
  /(\\?["'])(?!\+)(?:(?!\$\{)[^\s"'`\\])+\1|(?:(?!\$\{)[^\s"'`\\])+/y;

/**
 * Masks the value of an option named as a credential, as the message of a
 * failed `execFile` quotes one. With a `=` between them the key=value rule does.
 *
 * A blank is also what follows a name in a sentence, so a plain word is a
 * value only on a line known to be a command.
 */
function optionRule(
  isSensitiveKey: SensitiveKeyMatcher,
  checkEveryKey: boolean,
  inSource: boolean,
): ScanRule {
  return {
    scan: (text, mask) => {
      // As in `keyValueRule`: most lines name no credential at all.
      if (!text.includes("--") || (!checkEveryKey && !KEY_STEMS.test(text))) {
        return text;
      }
      const candidate = new RegExp(OPTION.source, "g");
      let isCommand = false;
      let output = "";
      let copiedTo = 0;
      let match: RegExpExecArray | null;
      while ((match = candidate.exec(text))) {
        const name = match[1];
        if (name === undefined) {
          isCommand = match[0] !== "\n";
          continue;
        }
        if (!isSensitiveKey(name)) {
          continue;
        }
        const at = skipBlanks(text, match.index + match[0].length);
        const end = endOfOptionValue(text, at, inSource);
        if (
          end === at ||
          (!isCommand && PLAIN_WORD.test(text.slice(at, end)))
        ) {
          continue;
        }
        output += text.slice(copiedTo, at) + mask(text.slice(at, end));
        copiedTo = end;
        candidate.lastIndex = end;
      }
      return copiedTo === 0 ? text : output + text.slice(copiedTo);
    },
  };
}

/** Where the value of an option ends, or `at` when there is none. */
function endOfOptionValue(text: string, at: number, inSource: boolean): number {
  NO_OPTION_VALUE.lastIndex = at;
  if (NO_OPTION_VALUE.test(text)) {
    return at;
  }
  if (inSource) {
    SOURCE_OPTION_VALUE.lastIndex = at;
    return SOURCE_OPTION_VALUE.test(text) ? SOURCE_OPTION_VALUE.lastIndex : at;
  }
  const open = runUntil(text, at, /[^\\]/);
  if (text[open] === '"' || text[open] === "'") {
    // A quote with one of these behind it closes the string around the command.
    return /[\s,;}\])>|]/.test(text[open + 1] ?? " ")
      ? at
      : endOfListed(text, at);
  }
  const end = runUntil(text, at, /[\s"'`]/);
  // `\"mongodump --password x\"`: the escape is the closing quote's.
  return /["']/.test(text[end] ?? "")
    ? at + text.slice(at, end).replace(/\\+$/, "").length
    : end;
}

/**
 * A quoted name with its value listed behind it rather than assigned to it, up
 * to where that value opens: `'Cookie', 'sid=x'` in the `rawHeaders` of a
 * printed request, `["set-cookie", ["sid=x"]]`, `"name":"Cookie","value":"x"`,
 * `'--password', 'x'` in the `spawnargs` of a failed `spawn`.
 * Line breaks between the two may be escaped ones.
 */
const LISTED_NAME = new RegExp(
  String.raw`(?<!\\)(\\*["'])(?:${OPTION_NAME}|([A-Za-z][\w-]{1,63}))\1(?:\s|\\+[nrt])*,(?:\s|\\+[nrt])*((?:\\*["'])?value(?:\\*["'])?\s*:\s*)?(?=\\*["']|\[)`,
  "g",
);

/**
 * What is listed behind a header's name without being its value, but one more
 * name: `allowedHeaders: ['Authorization', 'Accept']`.
 */
const HEADER_NAME = /^(?:[a-z-]*|(?:x|content|sec)-[a-z\d-]{1,40})$/i;

/**
 * Whether the value of a credential called `name` may be listed right behind
 * it. Names are listed on their own as well, the fields of a form among them,
 * so only a header's counts.
 */
function isHeaderName(name: string): boolean {
  return name.includes("-") || HEADER_KEY.test(name.toLowerCase());
}

/** An option listed in an attribute: `["--password", "x"]`. */
const LISTED_OPTION = new RegExp(`^${OPTION_NAME}$`);

/** Masks the values `LISTED_NAME` finds, where the name is a credential's. */
function listedValueRule(
  isSensitiveKey: SensitiveKeyMatcher,
  checkEveryKey: boolean,
  inSource: boolean,
): ScanRule {
  return {
    scan: (text, mask) => {
      // As in `keyValueRule`: most lines name no credential at all.
      if (!checkEveryKey && !KEY_STEMS.test(text)) {
        return text;
      }
      const candidate = new RegExp(LISTED_NAME.source, "g");
      let output = "";
      let copiedTo = 0;
      let match: RegExpExecArray | null;
      while ((match = candidate.exec(text))) {
        const [whole, , option, listed, valueKey] = match;
        const name = option ?? listed;
        const at = match.index + whole.length;
        // The next name may be what stands where a value would.
        candidate.lastIndex = at;
        const isList = text[at] === "[";
        if (
          (!valueKey && !option && !isHeaderName(name)) ||
          !isSensitiveKey(name) ||
          (isList && inSource)
        ) {
          continue;
        }
        const end = isList ? readBracketed(text, at) : endOfListed(text, at);
        const value = isList
          ? text.slice(at, end)
          : text.slice(at, end).replace(/^\\*["']|\\*["']$/g, "");
        if (
          value === "" ||
          // `.option("--password", "the password to use")`, and the next option.
          (option &&
            (value.startsWith("-") || (inSource && /\s/.test(value)))) ||
          (!valueKey && !option && HEADER_NAME.test(value)) ||
          // `"type":"cookie","id2":5` - the next key.
          (!valueKey && /^\s*:/.test(text.slice(end, end + 8)))
        ) {
          continue;
        }
        output += text.slice(copiedTo, at) + mask(text.slice(at, end));
        copiedTo = end;
        candidate.lastIndex = end;
      }
      return copiedTo === 0 ? text : output + text.slice(copiedTo);
    },
  };
}

/**
 * Where the string opening at `at` ends, past a closing quote written as its
 * first is. One behind fewer backslashes closes the string around it, and one
 * never closed ends with its line.
 */
function endOfListed(text: string, at: number): number {
  const open = runUntil(text, at, /[^\\]/);
  const quote = text[open];
  const level = open - at;
  let end = open + 1;
  while (end < text.length && !/[\r\n]/.test(text[end])) {
    const runEnd = runUntil(text, end, /[^\\]/);
    if (text[runEnd] === quote && runEnd - end <= level) {
      return runEnd - end === level ? runEnd + 1 : end;
    }
    end = runEnd + 1;
  }
  return Math.min(end, text.length);
}

function buildDefaultRules(
  isSensitiveKey: SensitiveKeyMatcher,
  configuredKeys: ReadonlySet<string>,
  literalValuesOnly = false,
): CompiledRule[] {
  return [
    // PEM blocks first: they span lines and would otherwise be partially eaten
    // by the narrower rules below.
    { scan: scanPemBlocks },
    // Card numbers before any key: a key's bare value stops at a space, so
    // `token: 4000 0566 5566 5556` would lose only its first group.
    { scan: scanCardNumbers },
    // The password in a URL: `postgres://app:hunter2@db/orders`, a git remote
    // `https://deploy:ghp_...@host/repo.git` that a failed `execFile` quotes.
    // No key stands in front of it, so the key=value rule never sees it. The
    // scheme, the user and everything from the `@` on are kept.
    //
    // The password runs to the last `@` before a `/`, as a URL parser reads
    // it, so one with an `@`, `#` or `?` it never escaped - the URL that does
    // not parse, and is quoted in the error for it - is masked whole. It
    // stops at a `/`, a quote or a space, which keeps `host:4873/@scope/pkg`
    // and `"http://host:3000","email":"a@b.c"` as they were, and a port
    // followed by a query (`host:3000?email=a@b.c`) is a port. Anchored on
    // `://`, and a password stops at the `/` of the next one, so a line is
    // read a bounded number of times however many it holds.
    //
    // In source a `${...}` in that place is an expression, not a secret.
    {
      pattern: new RegExp(
        String.raw`(:\/\/[^\s:@/?#"'\x60]*:)(?!\d{1,5}[?#,])` +
          (literalValuesOnly ? String.raw`(?!\$\{)` : "") +
          String.raw`[^\s/"'\x60]+(?=@)`,
        "g",
      ),
      replace: (replacement, prefix) => `${prefix}${replacement}`,
    },
    // Authorization schemes: `Bearer eyJ...`, `Basic dXNlcjpwYXNz`.
    //
    // Must precede the key=value rule. That rule's value stops at whitespace, so
    // on `Authorization: Basic dXNlcjpwYXNz` it would consume only the word
    // "Basic" and leave the credential itself sitting in the line. Not a word
    // followed by `:` - `Invalid Basic credentials: dXNl...` names a key, whose
    // value the key=value rule masks.
    {
      pattern:
        /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=%-]{8}[A-Za-z0-9._~+/=%-]*(?![A-Za-z0-9._~+/=%-]|[ \t]*:)/gi,
      replace: (replacement, scheme) => `${scheme} ${replacement}`,
    },
    // Before the key=value rule, which would take a cookie's own pairs apart.
    listedValueRule(isSensitiveKey, configuredKeys.size > 0, literalValuesOnly),
    optionRule(isSensitiveKey, configuredKeys.size > 0, literalValuesOnly),
    // The scheme-prefixed form already masked above collapses here into one
    // `[REDACTED]` under an `Authorization` key, rather than two stacked.
    keyValueRule(isSensitiveKey, configuredKeys, literalValuesOnly),
    // Bare JWTs - they show up outside any header often enough to matter.
    // A signed one has three parts; an encrypted one (JWE) five, the second
    // of them empty under `alg: dir`.
    //
    // Must not follow a token character, rather than `\b`: a hyphen is a word
    // boundary but also a token character, so under `\b` every `eyJ` in a run
    // like `eyJ-eyJ-eyJ-...` started a match that rescanned the rest of the
    // run - quadratic, on a line a caller can fill.
    {
      pattern: new RegExp(
        `${TOKEN_START}eyJ${tokenRun(4)}\\.` +
          `(?:${tokenRun(0)}\\.${tokenRun(4)}\\.${tokenRun(4)}\\.${tokenRun(0)}` +
          `|${tokenRun(4)}\\.${tokenRun(0)})`,
        "g",
      ),
      replace: (replacement) => replacement,
    },
    // AWS access key ids. Distinctive enough to match on sight; the matching
    // secret key has no distinguishing shape and is left to the key=value rule.
    {
      pattern:
        /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
      replace: (replacement) => replacement,
    },
    // Webhook addresses that carry their secret in the path. Some HTTP clients
    // put the whole URL into the error they throw: `request to
    // https://hooks.slack.com/services/... failed, reason: ...`.
    ...WEBHOOK_SECRETS.map((pattern) => ({
      pattern,
      replace: (replacement: string, kept: string) => `${kept}${replacement}`,
    })),
  ];
}

/**
 * Card numbers, validated rather than pattern-matched.
 *
 * A bare 13-19 digit run matches plenty of innocent things - order ids, trace
 * ids, timestamps concatenated together - so the digits are Luhn-checked before
 * anything is masked. That turns a rule which would otherwise shred numeric log
 * data into one that only fires on something genuinely card-shaped.
 *
 * Read as runs of digit groups, so a card beside other numbers - an expiry
 * date, a CVV, a timestamp in front - is still found: a card is one group of
 * 13-19 digits, or groups in a card's own layout (4-4-4-4 and its shorter and
 * longer forms, 4-6-5, 4-6-4). Only those windows are Luhn-checked, so the
 * odds of masking an ordinary run of numbers stay what they were.
 */
const DIGIT_RUN = /(?:\b|(?<=\\[nrtbf]))\d+(?:[ -]\d+)*/g;
const CARD_LAYOUTS = [
  [4, 4, 4, 4, 3],
  [4, 4, 4, 4, 2],
  [4, 4, 4, 4, 1],
  [4, 4, 4, 4],
  [4, 6, 5],
  [4, 6, 4],
  [4, 4, 4, 3],
  [4, 4, 4, 2],
  [4, 4, 4, 1],
];

/** Thirteen digits at least, however grouped: what any card has. */
const MAY_HOLD_CARD = /\d(?:[ -]?\d){12}/;

function scanCardNumbers(text: string, mask: (secret: string) => string) {
  if (!MAY_HOLD_CARD.test(text)) {
    return text;
  }
  let output = "";
  let copiedTo = 0;
  for (const run of text.matchAll(DIGIT_RUN)) {
    const runEnd = run.index + run[0].length;
    // A run that goes on into a word (`4111...abc`) is an identifier.
    const usable = /\w/.test(text[runEnd] ?? "")
      ? run[0].slice(0, Math.max(0, run[0].search(/[ -]\d+$/)))
      : run[0];
    if (usable.length < 13) {
      continue;
    }
    const groups: Array<[start: number, end: number]> = [];
    for (const group of usable.matchAll(/\d+/g)) {
      groups.push([
        run.index + group.index,
        run.index + group.index + group[0].length,
      ]);
    }
    for (let i = 0; i < groups.length; ) {
      const end = cardEndingAt(text, groups, i);
      if (end === undefined) {
        i++;
        continue;
      }
      output +=
        text.slice(copiedTo, groups[i][0]) +
        mask(text.slice(groups[i][0], groups[end][1]));
      copiedTo = groups[end][1];
      i = end + 1;
    }
  }
  return copiedTo === 0 ? text : output + text.slice(copiedTo);
}

/** The last group of a Luhn-valid card starting at group `first`, if any. */
function cardEndingAt(
  text: string,
  groups: Array<[number, number]>,
  first: number,
): number | undefined {
  const length = (i: number) => groups[i][1] - groups[i][0];
  const digitsOf = (from: number, to: number) => {
    let digits = "";
    for (let i = from; i <= to; i++) {
      digits += text.slice(groups[i][0], groups[i][1]);
    }
    return digits;
  };
  if (length(first) >= 13 && length(first) <= 19) {
    return isLuhnValid(digitsOf(first, first)) ? first : undefined;
  }
  for (const layout of CARD_LAYOUTS) {
    if (first + layout.length > groups.length) {
      continue;
    }
    if (layout.every((size, offset) => length(first + offset) === size)) {
      const last = first + layout.length - 1;
      if (isLuhnValid(digitsOf(first, last))) {
        return last;
      }
    }
  }
  return undefined;
}

function isLuhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;

  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Longest attribute tree the walker will descend.
 *
 * Attributes come from JSON.parse so they cannot be cyclic, but they can be
 * arbitrarily deep, and this runs on every log line.
 */
const MAX_ATTRIBUTE_DEPTH = 8;

export class LogRedactor {
  private readonly rules: CompiledRule[];
  private readonly sourceRules: CompiledRule[];
  private readonly matchesSensitiveKey: SensitiveKeyMatcher;
  private readonly replacement: string;
  private readonly redactCards: boolean;
  private readonly hasConfiguredKeys: boolean;

  constructor(options: RedactionOptions = {}) {
    this.replacement = options.replacement ?? DEFAULT_REPLACEMENT;
    this.redactCards = options.useDefaultPatterns !== false;
    this.matchesSensitiveKey = createSensitiveKeyMatcher(options.keys);

    const configuredKeys = new Set([...(options.keys ?? [])].map(normaliseKey));
    this.hasConfiguredKeys = configuredKeys.size > 0;
    const defaults =
      options.useDefaultPatterns === false
        ? []
        : buildDefaultRules(this.matchesSensitiveKey, configuredKeys);
    const extra: CompiledRule[] = (options.patterns ?? []).map((pattern) => ({
      // Rebuilt with the global flag: a caller-supplied pattern without /g would
      // silently redact only the first occurrence in a line. And rebuilt when
      // it has one too: every `replace` sets a global pattern's `lastIndex`
      // back to 0, and the object is the application's - an `exec()` loop
      // over it that logs a line per match started again from the first one
      // on every line, and never ended.
      pattern: toGlobalRegExp(pattern),
      replace: (replacement: string) => replacement,
    }));

    this.rules = [...defaults, ...extra];
    this.sourceRules = [
      ...(options.useDefaultPatterns === false
        ? []
        : buildDefaultRules(this.matchesSensitiveKey, configuredKeys, true)),
      ...extra,
    ];
  }

  /**
   * Whether a key names a credential - the built-in rules plus the configured
   * `keys`. Exposed so a caller masking by key somewhere this class does not
   * reach (a URL's query string) is held to the same list.
   */
  isSensitiveKey(key: string): boolean {
    return this.matchesSensitiveKey(key);
  }

  /**
   * Colour codes are taken out first. The forwarder strips them off a raw
   * line, but a JSON logger writes the escape as `\u001b`, so they only come
   * back once the line is decoded - and between a key and its value, or in
   * front of a card number, they stop every rule matching.
   */
  redactMessage(message: string): string {
    return this.apply(
      message.includes("\x1b") ? stripAnsi(message) : message,
      this.rules,
      false,
    );
  }

  /**
   * Redacts lines of source code read for a code frame.
   *
   * Source is shipped for the same reason a message is, and a literal in it -
   * `password: "hunter2"`, a pasted key - is as much a secret there as in a
   * log line. The lines are redacted as one text so a block spanning several
   * (a PEM key in a template literal) is still seen whole, and every match
   * keeps its newlines so the result has the same line count: a frame's
   * `firstLine` and highlighted `line` index into this array.
   */
  redactSource(lines: string[]): string[] {
    return this.apply(lines.join("\n"), this.sourceRules, true).split("\n");
  }

  private apply(
    text: string,
    rules: CompiledRule[],
    keepNewlines: boolean,
  ): string {
    let output = text;
    const keep = (match: string, masked: string) =>
      keepNewlines
        ? masked + "\n".repeat(match.split("\n").length - 1)
        : masked;

    for (const rule of rules) {
      if ("scan" in rule) {
        output = rule.scan(output, (secret) => keep(secret, this.replacement));
        continue;
      }
      output = output.replace(rule.pattern, (...args) => {
        // String.replace passes offset and the whole string after the groups.
        const groups = args.slice(1, -2).map((group) => group ?? "");
        return keep(args[0], rule.replace(this.replacement, ...groups));
      });
    }

    return output;
  }

  redactAttributes(
    attributes: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (!attributes) {
      return attributes;
    }
    return this.redactValue(attributes, 0) as Record<string, unknown>;
  }

  private redactValue(value: unknown, depth: number): unknown {
    if (depth > MAX_ATTRIBUTE_DEPTH) {
      return this.replacement;
    }

    if (typeof value === "string") {
      return this.redactMessage(value);
    }
    if (typeof value === "number") {
      return this.isCardNumber(value) ? this.replacement : value;
    }
    if (Array.isArray(value)) {
      return value.map((item, i) =>
        i > 0 && this.isListedValue(value[i - 1], item)
          ? this.replacement
          : this.redactValue(item, depth + 1),
      );
    }
    if (value && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      const named = (value as { value?: unknown }).value;
      // `{ name: "Cookie", value: "sid=x" }`. A number is a measurement.
      const masksValue =
        ((typeof named === "string" && named !== "") ||
          (typeof named === "object" && named !== null)) &&
        entries.some(
          ([key, item]) => key !== "value" && this.isCredentialName(item),
        );
      return Object.fromEntries(
        entries.map(([key, item]) => [
          this.redactKey(key),
          // A sensitive key masks its value whatever the shape - an object under
          // `credentials` is exactly what must not be walked into and partially
          // preserved.
          this.matchesSensitiveKey(
            key.includes("\x1b") ? stripAnsi(key) : key,
          ) ||
          (masksValue && key === "value")
            ? this.replacement
            : this.redactValue(item, depth + 1),
        ]),
      );
    }
    return value;
  }

  /** Whether `item` is the value of the header or option named before it. */
  private isListedValue(name: unknown, item: unknown): boolean {
    const option =
      typeof name === "string" && name.startsWith("--")
        ? LISTED_OPTION.exec(name)?.[1]
        : undefined;
    if (option !== undefined) {
      return (
        typeof item === "string" &&
        !item.startsWith("-") &&
        this.isCredentialName(option)
      );
    }
    return (
      (typeof item === "string"
        ? !HEADER_NAME.test(item)
        : Array.isArray(item)) &&
      this.isCredentialName(name) &&
      isHeaderName(name)
    );
  }

  private isCredentialName(value: unknown): value is string {
    return (
      typeof value === "string" &&
      /^[A-Za-z][\w-]{1,63}$/.test(value) &&
      (this.hasConfiguredKeys || KEY_STEMS.test(value)) &&
      this.matchesSensitiveKey(value)
    );
  }

  /**
   * A key is a name, but not always: a JSON body parsed as a form is one key
   * holding the whole document. Only a key long enough to hold a secret, or
   * holding a pair, is read - the rest are the ordinary names they look like.
   */
  private redactKey(key: string): string {
    return key.length > 12 || /[:=]/.test(key) ? this.redactMessage(key) : key;
  }

  /** A card number written as a JSON number: `{"number": 4111111111111111}`. */
  private isCardNumber(value: number): boolean {
    if (!this.redactCards || !Number.isInteger(value) || value < 1e12) {
      return false;
    }
    const digits = String(value);
    return digits.length <= 19 && /^\d+$/.test(digits) && isLuhnValid(digits);
  }
}
