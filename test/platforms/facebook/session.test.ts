import assert from "node:assert/strict";
import { test } from "node:test";
import { loadFromFile } from "../../../src/config.ts";
import { ToolError } from "../../../src/errors.ts";
import { openFacebook } from "../../../src/platforms/facebook/tools.ts";
import { Secrets } from "../../../src/errors.ts";
import { tempDir } from "../threads/helpers.ts";
import { FakeFacebook, OTHER_PAGE, PAGE, PAGE_TOKEN } from "./fake-facebook.ts";
import { FIELDS, setup, start, writeEnv } from "./helpers.ts";

const refuses = (work: () => unknown, pattern: RegExp) =>
  assert.throws(work, (error: Error) => error instanceof ToolError && pattern.test(error.message) && !error.message.includes(PAGE_TOKEN));

test("a partly filled section is refused with the names of the missing fields", () => {
  const load = (fields: Record<string, string>) => () => loadFromFile(writeEnv(tempDir(), fields), undefined, {});
  refuses(load({ FACEBOOK_PAGE_ID: "", FACEBOOK_APP_SECRET: "" }), /^Facebook is only partly filled in\. Missing: FACEBOOK_PAGE_ID, FACEBOOK_APP_SECRET\./);
  refuses(load({ FACEBOOK_PAGE_ID: "example.bakery" }), /FACEBOOK_PAGE_ID must be a number/);
  refuses(load({ FACEBOOK_PAGE_ACCESS_TOKEN: "short" }), /FACEBOOK_PAGE_ACCESS_TOKEN does not look like/);
  refuses(load({ FACEBOOK_ACCESS_TOKEN: "x" }), /Unknown setting FACEBOOK_ACCESS_TOKEN/);
  refuses(load(Object.fromEntries(Object.keys(FIELDS).map((key) => [key, ""]))), /No platform is filled in/);
  refuses(() => loadFromFile(writeEnv(tempDir()), undefined, { FACEBOOK_PAGE_ACCESS_TOKEN: "another-token-value" }), /^FACEBOOK_PAGE_ACCESS_TOKEN is already set(?!.*another)/);
});

test("the Page ID stays text, and state has its own folder", () => {
  const { facebook, threads } = loadFromFile(writeEnv(tempDir()), undefined, {});
  assert.equal(facebook!.pageId, "40000000000000021");
  assert.match(facebook!.stateDir, /data[\\/]bakery[\\/]facebook$/);
  assert.equal(threads, undefined);
});

for (const [what, change] of Object.entries({
  "another Page's token": (fake: FakeFacebook) => fake.addToken(PAGE_TOKEN, OTHER_PAGE),
  "a user token": (fake: FakeFacebook) => fake.addToken(PAGE_TOKEN, { id: "60000000000000041", name: "A Person" }, { type: "USER" }),
  "a token of the wrong kind": (fake: FakeFacebook) => fake.addToken(PAGE_TOKEN, PAGE, { type: "USER" }),
  "another app's token": (fake: FakeFacebook) => fake.addToken(PAGE_TOKEN, PAGE, { app: "777" }),
})) {
  test(`${what} serves no data and writes nothing`, async (t) => {
    const { fake, app } = await setup(t);
    change(fake);
    const post = fake.addPost("Mine");
    for (const [name, args] of [
      ["facebook_get_page", {}], ["facebook_get_posts", {}], ["facebook_get_post", { post_id: post.id }], ["facebook_publish_post", { text: "x" }],
      ["facebook_delete_post", { post_id: post.id }],
    ] as const) {
      const { body, text } = await app.call(name, args);
      assert.equal(body["error"], "IDENTITY_MISMATCH", name);
      assert.ok(!text.includes("A Person") && !text.includes("60000000000000041") && !text.includes(OTHER_PAGE.name));
    }
    assert.ok(fake.calls.every(({ path }) => path === "v27.0/me" || path === "v27.0/debug_token"));
  });
}

test("before a write Meta is asked again whose token it is", async (t) => {
  const { fake, app } = await setup(t);
  const { preview_id } = (await app.call("facebook_publish_post", { text: "x" })).body;
  fake.addToken(PAGE_TOKEN, OTHER_PAGE);
  assert.equal((await app.call("facebook_publish_post", { text: "x", mode: "execute", preview_id })).body["error"], "IDENTITY_MISMATCH");
  assert.equal(fake.writes.length, 0);
});

test("a permission granted for other Pages only does not count", async (t) => {
  const { app } = await setup(t, { granular: [{ scope: "pages_manage_posts", target_ids: [OTHER_PAGE.id] }, { scope: "read_insights", target_ids: [PAGE.id] }] });
  assert.deepEqual((await app.write("facebook_publish_post", { text: "x" })).body["missing"], ["pages_manage_posts"]);
  assert.equal((await app.call("facebook_get_page_insights")).isError, false);
});

test("a token with an end date works with a warning until then", async (t) => {
  const { fake, app } = await setup(t, { expires: Date.UTC(2030, 0, 10, 13) / 1000 });
  const { body } = await app.call("facebook_get_page");
  assert.equal(body["token_expires_at"], "2030-01-10T13:00:00.000Z");
  assert.match(body["token_warning"], /long-lived user token/);
  fake.now += 3_600_000;
  assert.equal((await app.call("facebook_get_page")).body["error"], "TOKEN_EXPIRED");
});

test("the token is not written to the state folder", async (t) => {
  const { app } = await setup(t);
  await app.write("facebook_publish_post", { text: "x" });
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = app.facebook!.config.stateDir;
  assert.ok(readdirSync(dir).includes("state.db"));
  for (const name of readdirSync(dir)) assert.ok(!readFileSync(`${dir}/${name}`).includes(PAGE_TOKEN));
});

test("a state folder belongs to one Page", async (t) => {
  const fake = new FakeFacebook();
  t.after(fake.install());
  const dir = tempDir();
  await (await start(t, fake.clock, writeEnv(dir))).stop();
  const other = loadFromFile(writeEnv(dir, { FACEBOOK_PAGE_ID: OTHER_PAGE.id }), undefined, {}).facebook!;
  refuses(() => openFacebook(other, new Secrets(), fake.clock), /different Page ID/);
});
