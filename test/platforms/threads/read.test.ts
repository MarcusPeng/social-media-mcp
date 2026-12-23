import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ALICE, ALICE_TOKEN, BOB, start, tempDir, writeEnv } from "./helpers.ts";
import { APP, FakeThreads } from "./fake-threads.ts";

async function setup(t: TestContext) {
  const fake = new FakeThreads();
  t.after(fake.install());
  fake.addToken(ALICE_TOKEN, ALICE);
  return { fake, app: await start(t, fake, writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN)) };
}

test("the tools are the thirteen of this version", async (t) => {
  const { app } = await setup(t);
  const { tools } = await app.client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "threads_delete_post", "threads_get_account_insights", "threads_get_my_replies", "threads_get_post", "threads_get_post_insights", "threads_get_posts", "threads_get_profile", "threads_get_publishing_limits",
    "threads_get_replies", "threads_get_trending_topics", "threads_manage_reply", "threads_publish_post", "threads_reply_to_post",
  ]);
  assert.ok(tools.every(({ inputSchema }) => inputSchema["additionalProperties"] === false));
  assert.deepEqual(tools.filter(({ annotations }) => !annotations?.readOnlyHint).map(({ name }) => name).sort(), ["threads_delete_post", "threads_manage_reply", "threads_publish_post", "threads_reply_to_post"]);
});

test("get_profile returns the exact ID", async (t) => {
  const { app } = await setup(t);
  const { body } = await app.call("threads_get_profile");
  assert.equal(body["account"], "alice");
  assert.equal(body["id"], "30000000000000017");
  assert.equal(body["username"], "alice.example");
});

test("pages can be followed to the end, and a cursor fits only its own query", async (t) => {
  const { fake, app } = await setup(t);
  for (let n = 1; n <= 5; n++) fake.addPost(ALICE, `Post ${n}`);
  fake.links = true; // links contain the token
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const { body } = await app.call("threads_get_posts", { limit: 2, ...(cursor ? { cursor } : {}) });
    assert.equal(body["count"], body["data"].length);
    seen.push(...body["data"].map((post: any) => post.text));
    cursor = body["cursor"];
    assert.equal(body["has_more"], cursor !== undefined);
  } while (cursor);
  assert.deepEqual(seen, ["Post 5", "Post 4", "Post 3", "Post 2", "Post 1"]);
  const first = await app.call("threads_get_posts", { limit: 2 });
  assert.ok(!first.text.includes(ALICE_TOKEN));
  assert.equal((await app.call("threads_get_posts", { limit: 3, cursor: first.body["cursor"] })).body["error"], "CURSOR_EXPIRED_OR_QUERY_CHANGED");
  assert.deepEqual((await app.call("threads_get_posts", { search: "POST 3" })).body["data"].map((post: any) => post.text), ["Post 3"]);
});

for (const links of [false, true]) test(`pages end where the list ends, also when the last page is full, ${links ? "with" : "without"} links`, async (t) => {
  const { fake, app } = await setup(t);
  fake.links = links;
  const pages = async (tool: string, args: Record<string, unknown>) => {
    const seen: string[][] = [];
    for (let cursor: string | undefined, more = true; more; ) {
      assert.ok(seen.length < 10, "endless");
      const { body, isError } = await app.call(tool, { ...args, ...(cursor ? { cursor } : {}) });
      assert.equal(isError, false);
      seen.push(body["data"].map(({ text }: any) => text));
      ({ cursor, has_more: more } = body as { cursor?: string; has_more: boolean });
    }
    return seen;
  };
  assert.deepEqual(await pages("threads_get_posts", { limit: 2 }), [[]]);
  const post = fake.addPost(ALICE, "1");
  for (const text of ["2", "3", "4"]) fake.addPost(ALICE, text);
  assert.deepEqual(await pages("threads_get_posts", { limit: 2 }), [["4", "3"], ["2", "1"]]);
  assert.deepEqual(await pages("threads_get_posts", { limit: 1 }), [["4"], ["3"], ["2"], ["1"]]);
  assert.deepEqual(await pages("threads_get_posts", { limit: 4 }), [["4", "3", "2", "1"]]);
  for (const text of ["a", "b"]) fake.addPost(ALICE, text, post);
  assert.deepEqual(await pages("threads_get_replies", { limit: 1, post_id: post.id }), [["a"], ["b"]]);
  assert.deepEqual(await pages("threads_get_my_replies", { limit: 1 }), [["b"], ["a"]]);
});

test("a page can be followed back, and the first page has no previous one", async (t) => {
  const { fake, app } = await setup(t);
  for (const text of ["1", "2", "3"]) fake.addPost(ALICE, text);
  const first = (await app.call("threads_get_posts", { limit: 1 })).body;
  assert.equal(first["previous_cursor"], undefined);
  const second = (await app.call("threads_get_posts", { limit: 1, cursor: first["cursor"] })).body;
  const back = (await app.call("threads_get_posts", { limit: 1, cursor: second["previous_cursor"] })).body;
  assert.equal(back["data"][0].text, "3");
  assert.equal(back["previous_cursor"], undefined);
  assert.equal(back["has_more"], true);
});

test("a list that repeats itself does not lead to endless pages", async (t) => {
  const { fake, app } = await setup(t);
  const row = { id: "1", username: ALICE.username, owner: { id: ALICE.id } };
  let count = 0;
  for (const cursor of [() => "same", () => `new${count++}`]) {
    fake.before = ({ path }) => (path === "v1.0/me/threads" ? { body: { data: [row], paging: { cursors: { after: cursor() } } } } : undefined);
    assert.equal((await app.call("threads_get_posts", { limit: 1 })).body["has_more"], false);
  }
});

test("a page is still returned if the look at the next one fails", async (t) => {
  const { fake, app } = await setup(t);
  fake.addPost(ALICE, "Mine");
  fake.before = ({ params }) => (params.has("after") ? FakeThreads.error(500, 2, "Try later") : undefined);
  const { body } = await app.call("threads_get_posts");
  assert.deepEqual([body["count"], body["has_more"]], [1, true]);
});

test("get_my_replies lists only own replies and needs its permission", async (t) => {
  const { fake, app } = await setup(t);
  const theirs = fake.addPost(BOB, "Theirs");
  const mine = fake.addPost(ALICE, "My reply", theirs);
  fake.addPost(BOB, "Not mine", fake.addPost(ALICE, "My post"));
  const { body } = await app.call("threads_get_my_replies");
  assert.deepEqual(body["data"].map(({ id, root_post, replied_to }: any) => [id, root_post, replied_to]), [[mine.id, theirs.id, theirs.id]]);
  fake.addToken(ALICE_TOKEN, ALICE, { scopes: ["threads_basic"] });
  const limited = await start(t, fake, writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN));
  assert.equal((await limited.call("threads_get_my_replies")).body["error"], "MISSING_PERMISSIONS");
});

test("get_publishing_limits shows each kind, as far as the token allows", async (t) => {
  const { fake, app } = await setup(t);
  fake.quota = { posts: 3, replies: 4, deletes: 5 };
  assert.deepEqual((await app.call("threads_get_publishing_limits")).body["data"], [{
    quota_usage: 3, config: { quota_total: 250 }, reply_quota_usage: 4, reply_config: { quota_total: 1000 }, delete_quota_usage: 5, delete_config: { quota_total: 100 },
  }]);
  assert.deepEqual((await app.call("threads_get_publishing_limits", { kind: "replies" })).body["data"], [{ reply_quota_usage: 4, reply_config: { quota_total: 1000 } }]);
  fake.addToken(ALICE_TOKEN, ALICE, { scopes: ["threads_basic", "threads_content_publish"] });
  const limited = await start(t, fake, writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN));
  const { body } = await limited.call("threads_get_publishing_limits");
  assert.deepEqual(body["data"], [{ quota_usage: 3, config: { quota_total: 250 } }]);
  assert.deepEqual(body["missing_permissions"], ["threads_manage_replies", "threads_delete"]);
  assert.equal((await limited.call("threads_get_publishing_limits", { kind: "deletes" })).body["error"], "MISSING_PERMISSIONS");
});

test("words that look like credentials do not break a page, and real secrets are removed", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost(ALICE, "Mine");
  const comment = fake.addPost(BOB, "bearer of access_token news, client_secret: none", post);
  fake.addPost(BOB, `leaked ${ALICE_TOKEN} and ${APP.secret}`, post);
  fake.addPost(ALICE, "nested", comment);
  const { body, isError, text } = await app.call("threads_get_replies", { post_id: post.id });
  assert.equal(isError, false);
  assert.deepEqual(body["data"].map((reply: any) => reply.text), [comment.text, "leaked [REDACTED] and [REDACTED]"]);
  assert.ok(!text.includes(ALICE_TOKEN) && !text.includes(APP.secret));
  assert.equal((await app.call("threads_get_replies", { post_id: post.id, scope: "conversation" })).body["count"], 3);
});

test("posts of others cannot be read through the account tools", async (t) => {
  const { fake, app } = await setup(t);
  const theirs = fake.addPost(BOB, "Theirs");
  for (const tool of ["threads_get_post", "threads_get_replies", "threads_get_post_insights"]) {
    assert.equal((await app.call(tool, { post_id: theirs.id })).body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  }
  const mine = fake.addPost(ALICE, "Mine");
  const { body } = await app.call("threads_get_post", { post_id: mine.id });
  assert.equal(body["text"], "Mine");
  assert.match(body["text_fingerprint"], /^[0-9a-f]{64}$/);
});

test("the account's own replies can be read, but not the replies of others", async (t) => {
  const { fake, app } = await setup(t);
  const mine = fake.addPost(ALICE, "Mine");
  const own = fake.addPost(ALICE, "My reply", mine);
  const theirs = fake.addPost(BOB, "Their reply", mine);
  assert.equal((await app.call("threads_get_post", { post_id: own.id })).body["text"], "My reply");
  assert.equal((await app.call("threads_get_post_insights", { post_id: own.id })).isError, false);
  assert.equal((await app.call("threads_get_post", { post_id: theirs.id })).body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  // Nested replies are found through the main post.
  assert.equal((await app.call("threads_get_replies", { post_id: own.id })).body["error"], "INVALID_ARGUMENTS");
});

test("insights name the metrics that are missing", async (t) => {
  const { fake, app } = await setup(t);
  const { id: post_id } = fake.addPost(ALICE, "Mine");
  const { body } = await app.call("threads_get_post_insights", { post_id, metrics: ["likes", "views"] });
  assert.deepEqual(body["unavailable_metrics"], ["views"]);
  assert.equal((await app.call("threads_get_account_insights")).body["data"][0].total_value.value, 3);
  const until = Math.floor(fake.now / 1000);
  for (const args of [
    { since: until - 100 }, { since: until, until: until - 100 }, { since: until - 100, until: until + 100 },
    { metrics: ["followers_count"], since: until - 100, until }, { metrics: ["follower_demographics"] }, { breakdown: "age" },
  ]) assert.equal((await app.call("threads_get_account_insights", args)).body["error"], "INVALID_ARGUMENTS", JSON.stringify(args));
});

test("trending topics use the app token", async (t) => {
  const { app } = await setup(t);
  assert.deepEqual((await app.call("threads_get_trending_topics", { country_code: "US" })).body["trends"], [{ trend_id: "77", title: "Topic" }]);
  assert.equal((await app.call("threads_get_trending_topics", { country_code: "FR" })).isError, true);
});

test("Meta's error details reach the agent, without secrets", async (t) => {
  const { fake, app } = await setup(t);
  await app.call("threads_get_profile");
  const cases = [
    [FakeThreads.error(400, 100, `Bad call with ${ALICE_TOKEN}`, 33), "META_REJECTED_CHECK_PERMISSIONS_OR_PARAMETERS"],
    [FakeThreads.error(400, 4, "Too many calls"), "RATE_LIMITED"],
    [FakeThreads.error(429, 1, "Slow down"), "RATE_LIMITED"],
    [FakeThreads.error(400, 10, "Not approved"), "ADVANCED_ACCESS_REQUIRED_OR_DENIED"],
    [FakeThreads.error(500, 2, "Try later"), "META_SERVER_ERROR"],
    [{ status: 302, body: {} }, "UNEXPECTED_META_RESPONSE"],
    [{ status: 502, body: "<html>" }, "UNEXPECTED_META_RESPONSE"],
    ["drop", "REQUEST_FAILED"],
  ] as const;
  for (const [answer, code] of cases) {
    fake.before = () => answer;
    const { body, text, isError } = await app.call("threads_get_posts");
    assert.equal(isError, true);
    assert.equal(body["error"], code);
    assert.ok(!text.includes(ALICE_TOKEN));
    if (code !== "UNEXPECTED_META_RESPONSE" && code !== "REQUEST_FAILED") assert.equal(body["meta"]["trace_id"], "FakeTrace1");
  }
});

test("Meta's own explanation is passed on", async (t) => {
  const { fake, app } = await setup(t);
  await app.call("threads_get_profile");
  fake.before = () => ({ status: 400, body: { error: { code: 10, message: "No permission for this action", error_user_msg: "You cannot do this to yourself." } } });
  assert.equal((await app.call("threads_get_posts")).body["meta"]["user_message"], "You cannot do this to yourself.");
});
