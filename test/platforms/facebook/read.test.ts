import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeFacebook, LATER, OTHER_PAGE, PAGE } from "./fake-facebook.ts";
import { setup } from "./helpers.ts";

const ids = (body: Record<string, any>) => body["data"].map((row: { id: string }) => row.id);

test("the Page is read without the token that Meta includes", async (t) => {
  const { app } = await setup(t);
  const { body } = await app.call("facebook_get_page");
  assert.deepEqual(body, { profile: "bakery", id: PAGE.id, name: PAGE.name, followers_count: 12, token_expires_at: "no end date" });
});

test("posts are paged by Meta's links, and cursors belong to one query", async (t) => {
  const { fake, app } = await setup(t);
  const posts = ["a", "b", "c", "d", "e"].map((text) => fake.addPost(text).id).reverse();
  const first = (await app.call("facebook_get_posts", { limit: 2 })).body;
  const second = (await app.call("facebook_get_posts", { limit: 2, cursor: first["cursor"] })).body;
  const third = (await app.call("facebook_get_posts", { limit: 2, cursor: second["cursor"] })).body;
  assert.deepEqual([...ids(first), ...ids(second), ...ids(third)], posts);
  assert.deepEqual([first, second, third].map((body) => body["has_more"]), [true, true, false]);
  assert.equal(third["cursor"], undefined);
  assert.equal(first["previous_cursor"], undefined);
  assert.deepEqual(ids((await app.call("facebook_get_posts", { limit: 2, cursor: second["previous_cursor"] })).body), ids(first));
  for (const [name, args] of [["facebook_get_posts", { limit: 3 }], ["facebook_get_scheduled_posts", { limit: 2 }]] as const) {
    assert.equal((await app.call(name, { ...args, cursor: first["cursor"] })).body["error"], "CURSOR_EXPIRED_OR_QUERY_CHANGED");
  }
});

test("a page of results without own posts still leads to the next one", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = ({ path }) => (path.endsWith("/published_posts")
    ? { body: { data: [], paging: { cursors: { before: "x", after: "y" }, next: "https://graph.facebook.com/x" } } } : undefined);
  const { body } = await app.call("facebook_get_posts");
  assert.deepEqual([body["count"], body["has_more"]], [0, true]);
});

test("search filters the page of results", async (t) => {
  const { fake, app } = await setup(t);
  const bread = fake.addPost("Fresh BREAD today");
  fake.addPost("Cake");
  const { body } = await app.call("facebook_get_posts", { search: "bread" });
  assert.deepEqual([ids(body), body["scanned"]], [[bread.id], 2]);
});

test("only this Page's own posts are read", async (t) => {
  const { fake, app } = await setup(t);
  const read = async (post_id: string) => (await app.call("facebook_get_post", { post_id })).body;
  assert.equal((await read(fake.addPost("Mine").id))["message"], "Mine");
  assert.equal((await read(fake.addPost("Soon", { scheduled: (fake.now + LATER) / 1000 }).id))["is_published"], false);
  assert.equal((await read(fake.addPost("Visitor", { from: "50000000000000031" }).id))["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal((await read(fake.addPost("Theirs", {}, OTHER_PAGE).id))["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal((await app.call("facebook_get_post", { post_id: "123" })).isError, true);
});

test("comments are read at the top level or with all replies", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  const top = fake.addComment(post, "Top");
  const nested = fake.addComment(post, "Nested", { parent: top.id });
  const read = async (args = {}) => (await app.call("facebook_get_comments", { post_id: post.id, ...args })).body;
  assert.deepEqual(ids(await read()), [top.id]);
  const all = await read({ scope: "conversation" });
  assert.deepEqual(ids(all), [top.id, nested.id]);
  assert.deepEqual(all["data"][1]["parent"], { id: top.id });
  assert.deepEqual(ids(await read({ scope: "conversation", reverse: true })), [nested.id, top.id]);
});

test("insights ask only for metrics that still exist and name those without data", async (t) => {
  const { fake, app } = await setup(t);
  const { body } = await app.call("facebook_get_page_insights");
  assert.deepEqual(body["unavailable_metrics"], ["page_follows"]);
  assert.deepEqual(body["data"][0], { name: "page_media_view", period: "day", values: [{ value: 7 }] });
  const { id: post_id } = fake.addPost("Bread");
  assert.equal((await app.call("facebook_get_post_insights", { post_id })).body["data"][0]["period"], "lifetime");
  assert.equal((await app.call("facebook_get_post_insights", { post_id, metrics: ["post_media_view"], breakdown: "is_from_ads" })).isError, false);
  assert.equal((await app.call("facebook_get_page_insights", { metrics: ["page_impressions"] })).isError, true);

  const now = fake.now / 1000;
  for (const args of [
    { since: now - 1000 }, { since: now, until: now - 1000 }, { since: now - 91 * 86_400, until: now }, { since: now - 10, until: now + 1000 }, { breakdown: "is_from_ads" },
  ]) assert.equal((await app.call("facebook_get_page_insights", args)).body["error"], "INVALID_ARGUMENTS", JSON.stringify(args));
  const scheduled = fake.addPost("Soon", { scheduled: now + 7200 });
  assert.equal((await app.call("facebook_get_post_insights", { post_id: scheduled.id })).body["error"], "INVALID_ARGUMENTS");
});

test("reading needs the matching permissions", async (t) => {
  const { fake, app } = await setup(t, { scopes: ["pages_read_engagement"] });
  const { id: post_id } = fake.addPost("Bread");
  assert.deepEqual((await app.call("facebook_get_comments", { post_id })).body["missing"], ["pages_read_user_content"]);
  assert.deepEqual((await app.call("facebook_get_page_insights")).body["missing"], ["read_insights"]);
});

test("Meta's errors are passed on, and answers that make no sense are not", async (t) => {
  const { fake, app } = await setup(t);
  await app.call("facebook_get_page");
  fake.before = () => FakeFacebook.error(400, 190, "The session is invalid", { error_subcode: 460 });
  const { body } = await app.call("facebook_get_posts");
  assert.deepEqual([body["error"], body["meta"]["subcode"], body["meta"]["trace_id"]], ["TOKEN_REJECTED", 460, "FakeTrace2"]);
  for (const answer of ["drop", { body: "<html>" }, { status: 500, body: {} }, { body: { data: "x" } }] as const) {
    fake.before = () => answer;
    assert.match((await app.call("facebook_get_posts")).body["error"], /REQUEST_FAILED|UNEXPECTED_META_RESPONSE|META_SERVER_ERROR/);
  }
});
