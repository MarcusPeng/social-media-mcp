import assert from "node:assert/strict";
import { test } from "node:test";
import { cashtagsIn, linksIn, xLength } from "../../../src/platforms/x/text.ts";

// The expected numbers are those of X's own twitter-text 3.1.0, whose conformance tests these are taken from.
test("counts characters as X does", () => {
  for (const [text, length] of [
    ["", 0], ["Hello", 5], ["café", 4], ["cafe\u0301", 4], ["a".repeat(280), 280],
    ["日本語", 6], ["한국어", 6], ["Ünïcödé", 7], ["“quotes” – and … dots", 22],
    ["👍", 2], ["👍🏽", 2], ["👨‍👩‍👧‍👦", 2], ["🇫🇷", 2], ["1️⃣", 2], ["❤️", 2], ["a👍b", 4],
    ["https://example.com", 23], ["https://example.com/a/very/long/path?with=query&more=1", 23], ["example.com", 23],
    ["See http://example.com/a and https://example.org.", 4 + 23 + 5 + 23 + 1],
    ["mail@example.com", 16], ["file.unknowntld", 15], ["line\nbreak", 10],
  ] as const) assert.equal(xLength(text), length, JSON.stringify(text));
});

test("finds the links that X would make", () => {
  const urls = (text: string) => linksIn(text).map(({ url }) => url);
  assert.deepEqual(urls("a https://example.com/x_(y), example.org/z. and node.js or README.md"), ["https://example.com/x_(y)", "example.org/z", "README.md"]);
  assert.deepEqual(urls("me@example.com #example.com @example.com v1.2"), []);
});

test("long texts without spaces are read quickly", () => {
  const start = performance.now();
  for (const unit of ["a.", "a", "http://", "(", "a-", "é."]) xLength(unit.repeat(25_000 / unit.length));
  assert.ok(performance.now() - start < 3000);
});

test("finds cashtags", () => {
  assert.deepEqual(cashtagsIn("$ABC and $abc.d, not $5 or a$XYZ"), ["$ABC", "$abc.d"]);
});
