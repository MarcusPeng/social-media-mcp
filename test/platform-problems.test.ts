// What a mistake in the env file stops: the whole server, one platform, or nothing.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { type Config, loadFromFile, loadFromProcess } from "../src/config.ts";
import { ToolError } from "../src/errors.ts";
import { PAGE_TOKEN } from "./platforms/facebook/fake-facebook.ts";
import { FIELDS } from "./platforms/facebook/helpers.ts";
import { ALICE, ALICE_TOKEN, tempDir, writeEnv } from "./platforms/threads/helpers.ts";

/** Loads a profile with both platforms after changing some fields and adding lines. */
function load(change: Record<string, string> = {}, lines = "", env = {}): Config {
  const file = writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN, { ...FIELDS, ...change });
  appendFileSync(file, lines);
  return loadFromFile(file, undefined, env);
}
const works = ({ threads, facebook }: Config) => [threads !== undefined, facebook !== undefined];
const rejects = (work: () => unknown, pattern: RegExp) =>
  assert.throws(work, (error: Error) => error instanceof ToolError && pattern.test(error.message) && !/private-value|fake-alice/.test(error.message));

test("unknown settings are ignored and named without their value", () => {
  const config = load({}, "INSTAGRAM_ACCESS_TOKEN=private-value\nEDITOR=\"private-value\"\nPROFILE_COLOR=private-value\nabcdef0123456789=\n");
  assert.deepEqual(works(config), [true, true]);
  assert.deepEqual(config.off, []);
  // The last one could be a pasted token that ends in "=".
  assert.deepEqual(config.ignored, ["INSTAGRAM_ACCESS_TOKEN", "EDITOR", "PROFILE_COLOR", "the one on line 13 of the env file"]);
});

test("a problem in one platform's settings turns off only that platform", () => {
  for (const [change, reason] of [
    [{ THREADS_USER_ID: "" }, /^Threads is only partly filled in\. Missing: THREADS_USER_ID\./],
    [{ THREADS_APP_ID: "abc" }, /^THREADS_APP_ID must be a number\.$/],
    [{ THREADS_DAILY_REPLY_LIMIT: "many" }, /^THREADS_DAILY_REPLY_LIMIT must be/],
    [{ THREADS_TIME_ZONE: "Mars/Base" }, /^THREADS_TIME_ZONE must be/],
    [{ THREADS_ACCESS_TOKEN: `"${ALICE_TOKEN}"` }, /^THREADS_ACCESS_TOKEN must be a plain value/],
    [{ THREADS_DAILY_REPLY_LIMT: "5" }, /^Unknown setting THREADS_DAILY_REPLY_LIMT\.$/],
    [{ threads_daily_reply_limit: "5" }, /^Unknown setting threads_daily_reply_limit\.$/],
  ] as [Record<string, string>, RegExp][]) {
    const config = load(change);
    assert.deepEqual(works(config), [false, true]);
    assert.deepEqual(config.off.map(({ platform }) => platform), ["Threads"]);
    assert.match(config.off[0]!.reason, reason);
  }
  for (const change of [{ FACEBOOK_PAGE_ID: "" }, { FACEBOOK_PAGE_ID: "bakery" }, { FACEBOOK_TOKEN: "x" }] as Record<string, string>[]) {
    const config = load(change);
    assert.deepEqual([...works(config), config.off[0]!.platform], [true, false, "Facebook"]);
  }
});

test("every problem of a platform is named at once", () => {
  const { off } = load({ THREADS_USER_ID: "", THREADS_APP_ID: "abc", THREADS_TIME_ZONE: "Mars/Base", THREADS_LIMIT: "5" });
  for (const name of ["Missing: THREADS_USER_ID", "THREADS_APP_ID must", "THREADS_TIME_ZONE must", "Unknown setting THREADS_LIMIT"]) assert.ok(off[0]!.reason.includes(name));
});

test("an unknown platform setting without a value changes nothing", () => {
  const config = load({ THREADS_NEW_FEATURE: "" });
  assert.deepEqual([...works(config), config.off, config.ignored], [true, true, [], ["THREADS_NEW_FEATURE"]]);
});

test("in a container a misspelled platform setting counts too, and other variables are not reported", () => {
  const values = { PATH: "/bin", PROFILE_NAME: "alice", ...FIELDS, THREADS_USER_ID: ALICE.id, THREADS_DAILY_REPLY_LIMT: "5" };
  const config = loadFromProcess("/data", values);
  assert.deepEqual([...works(config), config.ignored], [false, true, []]);
  assert.match(config.off[0]!.reason, /Unknown setting THREADS_DAILY_REPLY_LIMT/);
});

test("without a usable platform the server refuses and names every problem", () => {
  rejects(() => load({ THREADS_USER_ID: "", FACEBOOK_PAGE_ID: "bakery" }, "INSTAGRAM_ID=private-value\n"),
    /Missing: THREADS_USER_ID[^]*FACEBOOK_PAGE_ID must be a number[^]*No usable platform is left[^]*INSTAGRAM_ID/);
});

test("mistakes that concern the whole profile still stop everything", () => {
  rejects(() => load({ PROFILE_NAME: "" }, "PROFILE_NAEM=private-value\n"), /PROFILE_NAME is missing.*PROFILE_NAEM/);
  rejects(() => load({ PROFILE_NAME: "../bob" }), /PROFILE_NAME must be/);
  rejects(() => load({ PROFILE_NAME: '"alice"' }), /PROFILE_NAME must be a plain value/);
  rejects(() => load({}, "SOCIAL_ACCOUNT=private-value\n"), /now called PROFILE_NAME/);
  rejects(() => load({}, "THREADS_USER_ID=1\n"), /THREADS_USER_ID is set twice/);
  rejects(() => load({}, "INSTAGRAM_ID=1\nINSTAGRAM_ID=2\n"), /INSTAGRAM_ID is set twice/);
  rejects(() => load({}, "private-value\n"), /not KEY=VALUE/);
  // Also when the platform it concerns is turned off anyway.
  rejects(() => load({ FACEBOOK_PAGE_ID: "" }, "", { FACEBOOK_PAGE_ID: "1" }), /FACEBOOK_PAGE_ID is already set/);
});

test("the secrets of a platform that is turned off stay known, also under a misspelled name", () => {
  const { secrets } = load({ THREADS_ACCESS_TOKEN: "", THREADS_ACESS_TOKEN: `"${ALICE_TOKEN}"` });
  for (const secret of [ALICE_TOKEN, FIELDS.FACEBOOK_APP_SECRET, PAGE_TOKEN]) assert.ok(secrets.includes(secret));
});
