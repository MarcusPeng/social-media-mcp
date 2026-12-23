import assert from "node:assert/strict";
import { test } from "node:test";
import { idOf, parseJson } from "../../../src/platforms/threads/api.ts";
import { Secrets } from "../../../src/errors.ts";
import { checkPart, optionParams, type Part, threadsLength } from "../../../src/platforms/threads/post.ts";

const main = { reply: false, only: true };
const refuses = (item: Part, pattern: RegExp, place = main) => assert.throws(() => checkPart(item, place), pattern);

test("large IDs survive JSON", () => {
  const body = parseJson('{"id":30000000000000017,"count":3,"rate":0.5,"text":"30000000000000017"}') as Record<string, unknown>;
  assert.deepEqual(body, { id: "30000000000000017", count: 3, rate: 0.5, text: "30000000000000017" });
  assert.equal(idOf(42), "42");
  assert.throws(() => idOf("12x"));
  assert.throws(() => idOf(1.5));
});

test("text is counted the way Threads does", () => {
  assert.equal(threadsLength("héllo 漢字"), 8);
  assert.equal(threadsLength("😀"), 4);
  assert.equal(threadsLength("👨‍👩‍👧"), 18);
  assert.equal(threadsLength("🇫🇷"), 8);
  assert.equal(threadsLength("3 #1 ©"), 6);
  checkPart({ text: "a".repeat(500) }, main);
  refuses({ text: "a".repeat(501) }, /501/);
  refuses({ text: "😀".repeat(126) }, /504/);
});

test("media URLs must be plain public HTTPS", () => {
  const image = (url: string): Part => ({ media: [{ type: "IMAGE", url }] });
  checkPart(image("https://cdn.example.com/a/b_1.jpg"), main);
  for (const url of [
    "http://cdn.example.com/a.jpg", "https://cdn.example.com/a.jpg?sig=1", "https://u:p@cdn.example.com/a.jpg", "https://cdn.example.com:8443/a.jpg",
    "https://localhost/a.jpg", "https://box.local/a.jpg", "https://10.0.0.1/a.jpg", "https://cdn.example.com/../a.jpg", "https://cdn.example.com/a.jpg#x", "file:///a.jpg",
  ]) refuses(image(url), /media URL/);
});

test("combinations that Threads refuses are caught before anything is sent", () => {
  refuses({}, /needs text/);
  refuses({ text: "   " }, /needs text/);
  refuses({ text: "x", is_spoiler_media: true }, /needs media/);
  refuses({ text: "x", is_ghost_post: true }, /ghost/, { reply: true, only: true });
  refuses({ text: "x", poll_attachment: { option_a: "a", option_b: "b" }, link_attachment: "https://example.com" }, /combined/);
  refuses({ text: "x", poll_attachment: { option_a: "a", option_b: "b", option_d: "d" } }, /option_c/);
  refuses({ text: "see https://www.threads.com/@a/post/b" }, /Threads posts/);
  refuses({ text: [1, 2, 3, 4, 5, 6].map((n) => `https://example.com/${n}`).join(" ") }, /5 different/);
  refuses({ text: "abc", text_entities: [{ offset: 1, length: 3, entity_type: "SPOILER" }] }, /past the end/);
  refuses({ text: "x", link_attachment: "http://example.com" }, /HTTPS/);
  checkPart({ text: "threads.community is fine", link_attachment: "https://example.com/a?b=c" }, main);
});

test("options become form fields", () => {
  assert.deepEqual(optionParams({ text: "x", is_made_with_ai: true, allowlisted_country_codes: ["FR", "DE"], poll_attachment: { option_a: "a", option_b: "b" } }), {
    allowlisted_country_codes: "FR,DE", text: "x", is_made_with_ai: "true", poll_attachment: '{"option_a":"a","option_b":"b"}',
  });
});

test("only real secrets are redacted", () => {
  const secrets = new Secrets();
  secrets.add("s3cret/value+long");
  assert.equal(secrets.redact("bearer access_token client_secret"), "bearer access_token client_secret");
  assert.equal(secrets.redact("a s3cret/value+long b s3cret%2Fvalue%2Blong"), "a [REDACTED] b [REDACTED]");
});
