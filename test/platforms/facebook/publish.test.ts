import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY } from "../threads/fake-threads.ts";
import { APP, type Call, FakeFacebook, LATER, OTHER_PAGE, PAGE, PAGE_TOKEN } from "./fake-facebook.ts";
import { setup, start } from "./helpers.ts";

const FEED = `v27.0/${PAGE.id}/feed`;
const isFeed = ({ path }: Call) => path === FEED;
const isComment = ({ method, path }: Call) => method === "POST" && path.endsWith("/comments");
const image = (name: string) => ({ type: "IMAGE", url: `https://cdn.example.com/${name}.jpg`, alt_text: name });

test("nothing is sent without execute and the matching preview", async (t) => {
  const { fake, app } = await setup(t);
  const { body } = await app.call("facebook_publish_post", { text: "Hello" });
  assert.deepEqual({ ...body, preview_id: "", scope: "" }, {
    profile: "bakery", locked: true, preview_id: "", page_name: PAGE.name, scope: "", executed: false,
    platform: "Facebook", account: { name: PAGE.name, id: PAGE.id }, content: { text: "Hello", links: [], media: [] },
    visibility_note: "If the Meta app is in development mode, only people with a role in the app will see this. The server cannot see which mode the app is in.",
  });
  assert.deepEqual(JSON.parse(body["scope"]), { profile: "bakery", page_id: PAGE.id, operation: "facebook_publish_post", arguments: { text: "Hello" } });
  for (const args of [
    { text: "Hello", mode: "execute" },
    { text: "Hello!", mode: "execute", preview_id: body["preview_id"] },
    { text: "Hello", link_attachment: "https://example.com/", mode: "execute", preview_id: body["preview_id"] },
  ]) assert.equal((await app.call("facebook_publish_post", args)).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  assert.equal((await app.call("facebook_publish_post", { text: "Hello", preview_id: body["preview_id"] })).body["error"], "INVALID_ARGUMENTS");
  assert.equal(fake.writes.length, 0);
});

test("text and link are published in one request", async (t) => {
  const { fake, app } = await setup(t);
  const { body, isError } = await app.write("facebook_publish_post", { text: "New bread", link_attachment: "https://example.com/bread" });
  assert.equal(isError, false);
  assert.equal(body["completed"], true);
  const post = fake.posts.get(body["confirmed_ids"][0])!;
  assert.deepEqual([post.message, post.link], ["New bread", "https://example.com/bread"]);
  assert.equal(fake.writes.length, 1);
});

test("photos are uploaded unpublished, in order, and attached to one post", async (t) => {
  const { fake, app } = await setup(t);
  const { body } = await app.write("facebook_publish_post", { text: "Two", media: [image("a"), image("b")] });
  const [post] = [...fake.posts.values()];
  assert.deepEqual(body["confirmed_ids"], [post!.id]);
  assert.deepEqual(post!.photos.map((id) => fake.photos.get(id)), ["a", "b"].map((alt) => ({ url: `https://cdn.example.com/${alt}.jpg`, alt, temporary: false })));
  assert.equal(fake.posts.size, 1);
});

test("a scheduled post waits in the scheduled posts until its time", async (t) => {
  const { fake, app } = await setup(t);
  const time = (fake.now + LATER) / 1000;
  const args = { text: "Tomorrow", media: [image("a")], scheduled_publish_time: time };
  assert.equal((await app.call("facebook_publish_post", args)).body["scheduled_for"], new Date(time * 1000).toISOString());
  const { body } = await app.write("facebook_publish_post", args);
  assert.equal(body["scheduled_for"], new Date(time * 1000).toISOString());
  const sent = fake.writes.find(isFeed)!.params;
  assert.deepEqual([sent.get("published"), sent.get("unpublished_content_type")], ["false", "SCHEDULED"]);
  assert.equal([...fake.photos.values()][0]!.temporary, true);
  assert.equal((await app.call("facebook_get_posts")).body["count"], 0);
  assert.deepEqual((await app.call("facebook_get_scheduled_posts")).body["data"].map((post: any) => post.id), body["confirmed_ids"]);
  fake.now += LATER;
  assert.equal((await app.call("facebook_get_scheduled_posts")).body["count"], 0);
  assert.equal((await app.call("facebook_get_posts")).body["count"], 1);
});

test("content that Facebook would refuse or change is stopped first", async (t) => {
  const { fake, app } = await setup(t);
  const now = fake.now / 1000;
  for (const args of [
    {}, { text: "  " }, { text: "Hi @[123]" }, { text: "a\u202Eb" },
    { text: "x", link_attachment: "http://example.com/" }, { text: "x", link_attachment: "https://example.com/", media: [image("a")] },
    { media: [{ type: "IMAGE", url: "https://cdn.example.com/a.jpg?token=1" }] }, { media: [{ type: "IMAGE", url: "https://host.local/a.jpg" }] },
    { text: "x", scheduled_publish_time: now + 60 }, { text: "x", scheduled_publish_time: now + 31 * 86_400 }, { text: "x", scheduled_publish_time: now * 1000 },
  ]) assert.equal((await app.call("facebook_publish_post", args)).body["error"], "INVALID_ARGUMENTS", JSON.stringify(args));
  assert.equal((await app.call("facebook_publish_post", { text: "x", media: [{ type: "VIDEO", url: "https://cdn.example.com/a.mp4" }] })).isError, true);
  assert.equal((await app.call("facebook_publish_post", { text: `x ${PAGE_TOKEN}` })).body["error"], "SENSITIVE_CONTENT_BLOCKED");
  assert.equal(fake.writes.length, 0);
});

test("the same content is not published twice, until 30 days have passed", async (t) => {
  const { fake, app, file } = await setup(t);
  const first = await app.write("facebook_publish_post", { text: "Good morning" });
  for (const again of [{ text: "Good morning" }, { text: " good  MORNING " }, { text: "Good morning", scheduled_publish_time: (fake.now + LATER) / 1000 }]) {
    const { body } = await app.write("facebook_publish_post", again);
    assert.equal(body["error"], "DUPLICATE_ALREADY_PUBLISHED");
    assert.deepEqual(body["confirmed_ids"], first.body["confirmed_ids"]);
  }
  assert.equal((await app.write("facebook_publish_post", { text: "Good morning", link_attachment: "https://example.com/" })).body["completed"], true);
  await app.stop();
  const restarted = await start(t, fake.clock, file);
  assert.equal((await restarted.write("facebook_publish_post", { text: "Good morning" })).body["error"], "DUPLICATE_ALREADY_PUBLISHED");
  fake.now += 31 * DAY;
  assert.equal((await restarted.write("facebook_publish_post", { text: "Good morning" })).body["completed"], true);
  assert.equal(fake.posts.size, 3);
});

for (const [kind, extra] of Object.entries({
  "text post": () => ({}),
  "photo post": () => ({ media: [image("a")] }),
  "multi-photo post": () => ({ media: [image("a"), image("b")] }),
  "scheduled post": (now: number) => ({ scheduled_publish_time: (now + LATER) / 1000 }),
  "scheduled photo post": (now: number) => ({ media: [image("a")], scheduled_publish_time: (now + LATER) / 1000 }),
}) as [string, (now: number) => object][]) {
  test(`a lost answer for a ${kind} is resolved by repeating the call, without a second post`, async (t) => {
    const { fake, app, file } = await setup(t);
    const args = { text: "Once only", ...extra(fake.now) };
    fake.after = (call) => (isFeed(call) ? "drop" : undefined);
    const lost = await app.write("facebook_publish_post", args);
    assert.equal(lost.body["error"], "PUBLISH_UNCERTAIN");
    assert.equal(fake.count("POST", `${PAGE.id}/feed`), 1); // never repeated on its own
    await app.stop();
    fake.after = () => undefined;
    fake.now += 5 * 60_000;
    const { body } = await (await start(t, fake.clock, file)).write("facebook_publish_post", args);
    assert.equal(body["completed"], true, JSON.stringify(body));
    assert.deepEqual(body["confirmed_ids"], [...fake.posts.keys()]);
    assert.equal(fake.count("POST", `${PAGE.id}/feed`), 1);
  });
}

test("a scheduled post whose answer was lost is also found after it went out", async (t) => {
  const { fake, app } = await setup(t);
  const args = { text: "Later", scheduled_publish_time: (fake.now + LATER) / 1000 };
  const { preview_id } = (await app.call("facebook_publish_post", args)).body;
  fake.after = (call) => (isFeed(call) ? "drop" : undefined);
  await app.call("facebook_publish_post", { ...args, mode: "execute", preview_id });
  fake.after = () => undefined;
  fake.now += LATER + DAY;
  const { body } = await app.call("facebook_publish_post", { ...args, mode: "execute", preview_id });
  assert.deepEqual(body["confirmed_ids"], [...fake.posts.keys()]);
});

test("if the post cannot be found, the call stays uncertain and nothing is sent again", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = (call) => (isFeed(call) ? "drop" : undefined);
  assert.equal((await app.write("facebook_publish_post", { text: "Lost" })).body["error"], "PUBLISH_UNCERTAIN");
  fake.before = () => undefined;
  for (let round = 0; round < 3; round++) {
    const { body } = await app.write("facebook_publish_post", { text: "Lost" });
    assert.equal(body["error"], "PUBLISH_UNCERTAIN");
    assert.equal(body["cause"]["code"], "NOT_FOUND_YET");
    fake.now += DAY;
  }
  // The same words with other attachments could be confused with it.
  assert.equal((await app.write("facebook_publish_post", { text: "Lost", link_attachment: "https://example.com/" })).body["error"], "EARLIER_ATTEMPT_UNRESOLVED");
  assert.equal(fake.count("POST", `${PAGE.id}/feed`), 1);
  assert.equal((await app.write("facebook_publish_post", { text: "Lost, second try" })).body["completed"], true);
});

test("a similar post is named but not taken for the lost one", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = (call) => (isFeed(call) ? "drop" : undefined);
  await app.write("facebook_publish_post", { text: "Sale" });
  fake.before = () => undefined;
  const byHand = fake.addPost("Sale", { app: "777" });
  fake.addPost("Sale", { created: fake.now - DAY }); // older than the attempt
  const { body } = await app.write("facebook_publish_post", { text: "Sale" });
  assert.equal(body["error"], "PUBLISH_UNCERTAIN");
  assert.deepEqual(body["similar_ids"], [byHand.id]);
});

test("a post that another call is known to have made is not taken for the lost one", async (t) => {
  const { fake, app } = await setup(t);
  await app.write("facebook_publish_post", { text: "Menu", link_attachment: "https://example.com/1" });
  fake.before = (call) => (isFeed(call) ? "drop" : undefined);
  await app.write("facebook_publish_post", { text: "Menu", link_attachment: "https://example.com/2" });
  fake.before = () => undefined;
  assert.equal((await app.write("facebook_publish_post", { text: "Menu", link_attachment: "https://example.com/2" })).body["error"], "PUBLISH_UNCERTAIN");
});

test("a clear refusal publishes nothing, keeps Meta's explanation and allows a retry", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = (call) => (isFeed(call)
    ? FakeFacebook.error(400, 506, "Duplicate status message", { error_subcode: 1455006, error_user_msg: "Diese Meldung ist doppelt." }) : undefined);
  const { body } = await app.write("facebook_publish_post", { text: "Again" });
  assert.equal(body["error"], "PUBLISH_FAILED");
  assert.deepEqual(body["cause"]["meta"], {
    http_status: 400, code: 506, subcode: 1455006, type: "OAuthException", message: "Duplicate status message",
    user_message: "Diese Meldung ist doppelt.", trace_id: "FakeTrace2",
  });
  fake.before = () => undefined;
  assert.equal((await app.write("facebook_publish_post", { text: "Again" })).body["completed"], true);
});

test("Meta's 'possibly temporary' errors do not count as a refusal", async (t) => {
  const { fake, app } = await setup(t);
  fake.after = (call) => (isFeed(call) ? FakeFacebook.error(400, 2, "Service temporarily unavailable") : undefined);
  assert.equal((await app.write("facebook_publish_post", { text: "Hm" })).body["error"], "PUBLISH_UNCERTAIN");
  fake.after = () => undefined;
  assert.deepEqual((await app.write("facebook_publish_post", { text: "Hm" })).body["confirmed_ids"], [...fake.posts.keys()]);
});

test("a photo that fails to upload publishes nothing", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = ({ params }) => (params.get("url")?.includes("/b.") ? "drop" : undefined);
  const args = { text: "Pair", media: [image("a"), image("b")] };
  assert.equal((await app.write("facebook_publish_post", args)).body["error"], "PUBLISH_FAILED");
  assert.equal(fake.count("POST", `${PAGE.id}/feed`), 0);
  assert.equal(fake.posts.size, 0);
  fake.before = () => undefined;
  assert.equal((await app.write("facebook_publish_post", args)).body["completed"], true);
});

test("a call that stopped before the publishing request can simply be repeated", async (t) => {
  const { fake, app } = await setup(t);
  const preview = (await app.call("facebook_publish_post", { text: "Crash" })).body["preview_id"];
  await app.write("facebook_publish_post", { text: "Crash" });
  // As a crash during the photo upload would leave it.
  const { store } = app.facebook!;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(`${app.facebook!.config.stateDir}/state.db`);
  db.exec("UPDATE receipts SET outcome = 'in_progress', parts = '[{}]'");
  db.close();
  assert.equal(store.openReceipts("publish_post").length, 1);
  assert.equal((await app.call("facebook_publish_post", { text: "Crash", mode: "execute", preview_id: preview })).body["completed"], true);
  assert.equal(fake.posts.size, 2);
});

test("the Page comments on its own post and replies to comments", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  const comment = fake.addComment(post, "Is it fresh?");
  const nested = fake.addComment(post, "I wonder too", { parent: comment.id });
  const preview = await app.call("facebook_reply_to_comment", { post_id: post.id, comment_id: comment.id, text: "Yes" });
  assert.equal(preview.body["comment"]["message"], "Is it fresh?");
  assert.equal(preview.body["post"]["message"], "Bread");
  for (const [comment_id, parent] of [[undefined, undefined], [comment.id, comment.id], [nested.id, comment.id]]) {
    const { body } = await app.write("facebook_reply_to_comment", { post_id: post.id, text: "Yes", ...(comment_id ? { comment_id } : {}) });
    assert.equal(fake.comments.get(body["confirmed_ids"][0])!.parent, parent);
  }
  assert.equal((await app.write("facebook_reply_to_comment", { post_id: post.id, text: "yes" })).body["error"], "DUPLICATE_ALREADY_PUBLISHED");
});

test("a lost answer for a comment is resolved under the right target", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  const comment = fake.addComment(post, "Question");
  const args = { post_id: post.id, comment_id: comment.id, text: "Thanks" };
  fake.after = (call) => (isComment(call) ? "drop" : undefined);
  assert.equal((await app.write("facebook_reply_to_comment", args)).body["error"], "PUBLISH_UNCERTAIN");
  // The same words elsewhere wait until this is settled, and do not take its comment for theirs.
  fake.after = () => undefined;
  const top = await app.write("facebook_reply_to_comment", { post_id: post.id, text: "Thanks" });
  assert.equal(top.body["completed"], true);
  const { body } = await app.write("facebook_reply_to_comment", args);
  assert.equal(body["error"], "DUPLICATE_ALREADY_PUBLISHED"); // settled by the call in between
  assert.equal(fake.comments.get(body["confirmed_ids"][0])!.parent, comment.id);
  assert.equal([...fake.comments.values()].filter(({ message }) => message === "Thanks").length, 2);
});

test("a comment that never arrived stays uncertain, even if the Page said the same elsewhere", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  const args = { post_id: post.id, comment_id: fake.addComment(post, "Question").id, text: "Thanks" };
  fake.before = (call) => (isComment(call) ? "drop" : undefined);
  await app.write("facebook_reply_to_comment", args);
  fake.before = () => undefined;
  fake.addComment(post, "Thanks", { from: PAGE.id });
  assert.equal((await app.write("facebook_reply_to_comment", args)).body["error"], "PUBLISH_UNCERTAIN");
  assert.equal(fake.writes.length, 1);
});

test("comments only go to this Page's published posts and the comments under them", async (t) => {
  const { fake, app } = await setup(t);
  const mine = fake.addPost("Mine");
  const theirs = fake.addPost("Theirs", {}, OTHER_PAGE);
  const visitor = fake.addPost("On my Page", { from: "50000000000000031" });
  const scheduled = fake.addPost("Soon", { scheduled: (fake.now + LATER) / 1000 });
  const elsewhere = fake.addComment(visitor, "Elsewhere");
  const reply = async (post_id: string, comment_id?: string) =>
    (await app.write("facebook_reply_to_comment", { post_id, ...(comment_id ? { comment_id } : {}), text: "Hi" })).body["error"];
  assert.equal(await reply(theirs.id), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(await reply(visitor.id), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(await reply(mine.id, elsewhere.id), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(await reply(scheduled.id), "INVALID_ARGUMENTS");
  assert.equal(fake.count("GET", theirs.id), 0);
  assert.equal(fake.writes.length, 0);
});

test("missing permissions stop a write first", async (t) => {
  const { fake, app } = await setup(t, { scopes: ["pages_read_engagement"] });
  const { body } = await app.write("facebook_publish_post", { text: "One" });
  assert.deepEqual(body["missing"], ["pages_manage_posts"]);
  assert.equal(fake.writes.length, 0);
});

test("a throttled call says when Pages calls work again", async (t) => {
  const { fake, app } = await setup(t);
  const header = JSON.stringify({ [PAGE.id]: [{ type: "pages", call_count: 100, estimated_time_to_regain_access: 19 }] });
  fake.before = (call) => (isFeed(call) ? FakeFacebook.error(400, 80001, "Too many calls", {}, { "x-business-use-case-usage": header }) : undefined);
  const { cause } = (await app.write("facebook_publish_post", { text: "Busy" })).body;
  assert.equal(cause.code, "RATE_LIMITED");
  assert.equal(cause.meta.retry_after_minutes, 19);
});

test("no secret appears in any output, even if Meta returns it", async (t) => {
  const { fake, app } = await setup(t);
  fake.addPost(`leak ${PAGE_TOKEN}`);
  fake.addPost("two");
  const { proof } = await app.facebook!.sessions.open();
  fake.after = (call) => (isFeed(call) ? FakeFacebook.error(400, 100, `Bad ${PAGE_TOKEN} ${APP.secret} ${encodeURIComponent(`${APP.id}|${APP.secret}`)} ${proof}`) : undefined);
  await app.write("facebook_publish_post", { text: "x" });
  fake.after = () => undefined;
  for (const name of ["facebook_get_page", "facebook_get_posts", "facebook_get_page_insights"]) await app.call(name);
  await app.call("facebook_get_posts", { limit: 1 });
  assert.ok(app.outputs.length >= 6);
  for (const text of app.outputs) for (const secret of [PAGE_TOKEN, APP.secret, proof]) assert.ok(!text.includes(secret), text);
  // The token is sent in the header, never in the address of a normal request.
  assert.ok(fake.calls.every(({ path, params }) => path.endsWith("debug_token") || !String(params).includes(PAGE_TOKEN)));
});
