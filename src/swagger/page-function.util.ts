import { namedFunction } from "./endpoint-numbers.plugin.js";

/**
 * A function of this package for the page, into which `@nestjs/swagger`
 * writes what its `toString()` gives.
 *
 * With `keepNames` - `tsx` has it on, and many a bundle is built with it -
 * esbuild hands every function that has a name to a helper beside all of
 * them. The page has no such helper, so the text brings its own, under the
 * name `namedFunction` shows it by: a minifier calls it something else.
 */
export function forPage(written: () => unknown): () => unknown {
  const [, helper] =
    /([\w$]+)\(\s*(?:function\b|\(\)\s*=>)/.exec(String(namedFunction)) ?? [];
  if (!helper) {
    return written;
  }
  const text = `() => {
  const ${helper} = (named) => named;
  return (${String(written)})();
}`;
  return Object.assign(() => written(), { toString: () => text });
}

/**
 * The helper a function would call in the page and not find there. A tool
 * that compiles for older engines or counts what runs brings such, and calls
 * them `_object_spread`, `__assign` or `cov_1x2y3z`.
 *
 * A minifier can name a variable `_`. That one is somewhere else than in
 * front of a call, too: where it is declared.
 */
export function helperMissingFor(written: () => unknown): string | undefined {
  const called = new Set<string>();
  const declared = new Set<string>();
  for (const [, name, next] of String(written).matchAll(
    /(?<![\w$.])((?:_|cov_)[\w$]*)(.?)/gs,
  )) {
    (next === "(" || next === "." ? called : declared).add(name);
  }
  return Array.from(called).find((name) => !declared.has(name));
}
