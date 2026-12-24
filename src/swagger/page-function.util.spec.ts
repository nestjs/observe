import { describe, expect, it } from "vitest";
import {
  DownloadUrl,
  EndpointNumbersPlugin,
} from "./endpoint-numbers.plugin.js";
import { forPage, helperMissingFor } from "./page-function.util.js";

const written = (text: string) =>
  Object.assign(() => undefined, { toString: () => text });

describe("forPage", () => {
  it("leaves a function no tool has changed as it is", () => {
    expect(forPage(EndpointNumbersPlugin)).toBe(EndpointNumbersPlugin);
  });
});

describe("helperMissingFor", () => {
  it.each([
    [
      "Istanbul counts what runs",
      "function P() { cov_1x2y3z().f[0]++; return cov_1x2y3z().s[1]++, {}; }",
      "cov_1x2y3z",
    ],
    [
      "SWC compiles for an older engine",
      "function P() { return _object_spread({}, all); }",
      "_object_spread",
    ],
    [
      "Babel does, with its helpers imported",
      "function P() { return (0, _objectSpread2.default)({}, all); }",
      "_objectSpread2",
    ],
    [
      "TypeScript does",
      "function P() { return __assign({}, all); }",
      "__assign",
    ],
  ])("is what is called when %s", (_, text, helper) => {
    expect(helperMissingFor(written(text))).toBe(helper);
  });

  it.each([
    ["DownloadUrl", DownloadUrl],
    ["EndpointNumbersPlugin", EndpointNumbersPlugin],
    ["one minified to _", written("function P(){let _=a=>a;return _(1)}")],
    ["a parameter called _", written("function P(){return b(_=>_.c(1))}")],
    ["a member with _", written("function P(){return a._b(1)}")],
    ["a text with _", written('function P(){return{target:"_blank"}}')],
  ])("is none for %s", (_, each) => {
    expect(helperMissingFor(each)).toBeUndefined();
  });
});
