import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ALICE, ALICE_TOKEN, BOB, start, tempDir, writeEnv } from "./helpers.ts";
import { ALL_SCOPES, type Call, DAY, FakeThreads } from "./fake-threads.ts";

const CREATE = "v1.0/me/threads";
const PUBLISH = "v1.0/me/threads_publish";
const isPublish = ({ path }: Call) => path === PUBLISH;

async function setup(t: TestContext, extra: Record<string, string> = {}, scopes = ALL_SCOPES) {
  const fake = new FakeThreads();
  t.after(fake.install());
  fake.addToken(ALICE_TOKEN, ALICE, { scopes });
  const file = writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN, extra);
  return { fake, file, app: await start(t, fake, file) };
}
const say = (...texts: string[]) => ({ parts: texts.map((text) => ({ text })) });
const texts = (fake: FakeThreads) => [...fake.posts.values()].map(({ text }) => text);

test("nothing is sent without execute and the matching preview", async (t) => {
  const { fake, app } = await setup(t);
  const { body } = await app.call("threads_publish_post", say("Hello"));
  assert.deepEqual({ ...body, preview_id: "", scope: "" }, {
    profile: "alice", locked: true, preview_id: "", username: "alice.example", scope: "", executed: false,
    platform: "Threads", account: { name: ALICE.username, id: ALICE.id }, content: [{ part: 1, text: "Hello", links: [], media: [] }],
  });
  assert.deepEqual(JSON.parse(body["scope"]), { profile: "alice", user_id: ALICE.id, operation: "threads_publish_post", arguments: say("Hello") });
  for (const args of [
    { ...say("Hello"), mode: "execute" },
    { ...say("Hello!"), mode: "execute", preview_id: body["preview_id"] },
    { ...say("Hello", "More"), mode: "execute", preview_id: body["preview_id"] },
  ]) assert.equal((await app.call("threads_publish_post", args)).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  assert.equal((await app.call("threads_publish_post", { ...say("Hello"), preview_id: body["preview_id"] })).body["error"], "INVALID_ARGUMENTS");
  assert.equal(fake.calls.filter(({ method }) => method === "POST").length, 0);
});

test("a thread is published in order", async (t) => {
  const { fake, app } = await setup(t);
  const { body, isError } = await app.write("threads_publish_post", say("One", "Two", "Three"));
  assert.equal(isError, false);
  assert.equal(body["completed"], true);
  const [one, two, three] = body["confirmed_ids"].map((id: string) => fake.posts.get(id)!);
  assert.deepEqual([one.repliedTo, two.repliedTo, three.repliedTo], [undefined, one.id, two.id]);
});

test("the same opening is not published twice, until 30 days have passed", async (t) => {
  const { fake, app, file } = await setup(t);
  const first = await app.write("threads_publish_post", say("Good morning"));
  for (const again of [say("Good morning"), say("  good   MORNING "), say("Good morning", "with more")]) {
    const { body, isError } = await app.write("threads_publish_post", again);
    assert.equal(isError, true);
    assert.equal(body["error"], "DUPLICATE_ALREADY_PUBLISHED");
    assert.deepEqual(body["confirmed_ids"], first.body["confirmed_ids"]);
  }
  await app.stop();
  const restarted = await start(t, fake, file);
  assert.equal((await restarted.write("threads_publish_post", say("Good morning"))).body["error"], "DUPLICATE_ALREADY_PUBLISHED");
  assert.equal(fake.posts.size, 1);
  fake.now += 31 * DAY;
  assert.equal((await restarted.write("threads_publish_post", say("Good morning"))).body["completed"], true);
});

test("a lost publish answer is resolved by repeating the call, without a second post", async (t) => {
  const { fake, app, file } = await setup(t);
  fake.after = (call) => (isPublish(call) ? "drop" : undefined);
  const lost = await app.write("threads_publish_post", say("Once only"));
  assert.equal(lost.isError, true);
  assert.equal(lost.body["error"], "PUBLISH_UNCERTAIN");
  assert.equal(fake.posts.size, 1);
  assert.equal(fake.count("POST", PUBLISH), 1); // never repeated on its own
  await app.stop();

  fake.after = () => undefined;
  const restarted = await start(t, fake, file);
  const { body } = await restarted.write("threads_publish_post", say("Once only"));
  assert.equal(body["completed"], true);
  assert.deepEqual(body["confirmed_ids"], [...fake.posts.keys()]);
  assert.equal(fake.posts.size, 1);
  assert.equal(fake.count("POST", CREATE), 1);
});

test("a publish request that never arrived is finished with the same container", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = (call) => (isPublish(call) ? "drop" : undefined);
  assert.equal((await app.write("threads_publish_post", say("Later"))).body["error"], "PUBLISH_UNCERTAIN");
  assert.equal(fake.posts.size, 0);
  fake.before = () => undefined;
  assert.equal((await app.write("threads_publish_post", say("Later"))).body["completed"], true);
  assert.equal(fake.posts.size, 1);
  assert.equal(fake.count("POST", CREATE), 1);
});

test("an uncertain post blocks different content with the same opening until it is resolved", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = (call) => (isPublish(call) ? "drop" : undefined);
  await app.write("threads_publish_post", say("Opening", "A"));
  fake.before = () => undefined;
  assert.equal((await app.write("threads_publish_post", say("Opening", "B"))).body["error"], "EARLIER_ATTEMPT_UNRESOLVED");
  for (const container of fake.containers.values()) container.status = "EXPIRED";
  assert.equal((await app.write("threads_publish_post", say("Opening", "B"))).body["completed"], true);
  assert.deepEqual(texts(fake), ["Opening", "B"]);
});

test("an uncertain post that did go out blocks a similar one, with its ID", async (t) => {
  const { fake, app } = await setup(t);
  fake.after = (call) => (isPublish(call) ? "drop" : undefined);
  await app.write("threads_publish_post", say("Opening", "A"));
  fake.after = () => undefined;
  const { body } = await app.write("threads_publish_post", say("Opening", "B"));
  assert.equal(body["error"], "DUPLICATE_ALREADY_PUBLISHED");
  assert.equal(body["outcome"], "partial");
  assert.deepEqual(body["confirmed_ids"], [...fake.posts.keys()]);
  assert.deepEqual((await app.write("threads_publish_post", say("Opening", "A"))).body["completed"], true);
  assert.deepEqual(texts(fake), ["Opening", "A"]);
});

test("a thread that stops half-way continues where it stopped", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = ({ path, params }) => (path === CREATE && params.get("text") === "Two" ? FakeThreads.error(400, 100, "Bad part", 2207) : undefined);
  const { body } = await app.write("threads_publish_post", say("One", "Two", "Three"));
  assert.equal(body["error"], "PARTIALLY_PUBLISHED");
  assert.equal(body["confirmed_ids"].length, 1);
  assert.deepEqual(body["cause"], {
    code: "META_REJECTED_CHECK_PERMISSIONS_OR_PARAMETERS", message: "Meta rejected the request: Bad part",
    meta: { http_status: 400, code: 100, subcode: 2207, type: "OAuthException", message: "Bad part", trace_id: "FakeTrace1" },
  });
  fake.before = () => undefined;
  assert.equal((await app.write("threads_publish_post", say("One", "Two", "Three"))).body["confirmed_ids"].length, 3);
  assert.deepEqual(texts(fake), ["One", "Two", "Three"]);
});

test("a clear refusal publishes nothing and does not block a retry", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = (call) => (isPublish(call) ? FakeThreads.error(400, 100, "No") : undefined);
  assert.equal((await app.write("threads_publish_post", say("Again"))).body["error"], "PUBLISH_FAILED");
  fake.before = () => undefined;
  assert.equal((await app.write("threads_publish_post", say("Again"))).body["completed"], true);
});

test("a failed container reports Meta's reason", async (t) => {
  const { fake, app } = await setup(t);
  fake.newStatus = "IN_PROGRESS";
  fake.before = () => {
    for (const container of fake.containers.values()) Object.assign(container, { status: "ERROR", reason: "INVALID_BIT_RATE" });
    return undefined;
  };
  const { body } = await app.write("threads_publish_post", { parts: [{ media: [{ type: "VIDEO", url: "https://cdn.example.com/v.mp4" }] }] });
  assert.equal(body["error"], "PUBLISH_FAILED");
  assert.match(body["cause"]["message"], /INVALID_BIT_RATE/);
});

test("other calls are answered while media is processed, and polling follows Meta's pace", async (t) => {
  const { fake, app } = await setup(t);
  fake.newStatus = "IN_PROGRESS";
  let waiting!: () => void;
  const reached = new Promise<void>((resolve) => (waiting = resolve));
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  const { sleep } = fake.clock;
  fake.clock.sleep = async (ms) => {
    waiting();
    await gate;
    await sleep(ms);
    if (fake.slept.length === 3) for (const container of fake.containers.values()) container.status = "FINISHED";
  };
  const publishing = app.write("threads_publish_post", { parts: [{ text: "Clip", media: [{ type: "VIDEO", url: "https://cdn.example.com/v.mp4" }] }] });
  await reached;
  assert.equal((await app.call("threads_get_profile")).isError, false);
  assert.equal(fake.posts.size, 0);
  finish();
  assert.equal((await publishing).body["completed"], true);
  assert.deepEqual(fake.slept, [30_000, 60_000, 60_000]);
});

test("a container that never gets ready stops after five minutes with nothing published", async (t) => {
  const { fake, app } = await setup(t);
  fake.newStatus = "IN_PROGRESS";
  const { body } = await app.write("threads_publish_post", say("Slow"));
  assert.equal(body["error"], "PUBLISH_FAILED");
  assert.equal(body["cause"]["code"], "STILL_PROCESSING");
  assert.deepEqual(fake.slept, [30_000, 60_000, 60_000, 60_000, 60_000]);
});

test("a carousel prepares each item and puts options on the parent", async (t) => {
  const { fake, app } = await setup(t);
  const media = ["a", "b"].map((name) => ({ type: "IMAGE", url: `https://cdn.example.com/${name}.jpg`, alt_text: name }));
  assert.equal((await app.write("threads_publish_post", { parts: [{ text: "Two", media, is_made_with_ai: true }] })).body["completed"], true);
  const sent = [...fake.containers.values()].map(({ params }) => Object.fromEntries(params));
  assert.deepEqual(sent.map((params) => [params["media_type"], params["is_carousel_item"], params["is_made_with_ai"]]), [
    ["IMAGE", "true", undefined], ["IMAGE", "true", undefined], ["CAROUSEL", undefined, "true"],
  ]);
  assert.equal(sent[2]!["children"], [...fake.containers.keys()].slice(0, 2).join(","));
});

test("the quota is checked before anything is sent", async (t) => {
  const { fake, app } = await setup(t);
  fake.quota = { ...fake.quota, posts: 249, replies: 999 };
  assert.equal((await app.write("threads_publish_post", say("One", "Two", "Three"))).body["error"], "QUOTA_EXCEEDED");
  assert.equal(fake.calls.filter(({ method }) => method === "POST").length, 0);
  assert.equal((await app.write("threads_publish_post", say("One", "Two"))).body["completed"], true);
});

test("missing permissions stop a write first", async (t) => {
  const { fake, app } = await setup(t, {}, ["threads_basic", "threads_content_publish"]);
  const { body } = await app.write("threads_publish_post", say("One", "Two"));
  assert.deepEqual(body["missing"], ["threads_manage_replies"]);
  assert.equal(fake.containers.size, 0);
  assert.equal((await app.write("threads_publish_post", say("One"))).body["completed"], true);
});

test("replies only go to this account's main posts and the replies under them", async (t) => {
  const { fake, app } = await setup(t);
  const mine = fake.addPost(ALICE, "Mine");
  const other = fake.addPost(ALICE, "Other");
  const theirs = fake.addPost(BOB, "Theirs");
  const comment = fake.addPost(BOB, "Comment", mine);
  const elsewhere = fake.addPost(ALICE, "My reply", theirs);
  const reply = (post_id: string, reply_id?: string) => app.write("threads_reply_to_post", { post_id, ...(reply_id ? { reply_id } : {}), ...say("Thanks") });
  for (const result of [await reply(theirs.id), await reply(elsewhere.id), await reply(other.id, comment.id), await reply(mine.id, theirs.id)]) {
    assert.equal(result.body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  }
  const { body } = await reply(mine.id, comment.id);
  assert.equal(fake.posts.get(body["confirmed_ids"][0])!.repliedTo, comment.id);
  assert.equal((await reply(mine.id, comment.id)).body["error"], "DUPLICATE_ALREADY_PUBLISHED");
  assert.equal((await reply(mine.id)).body["completed"], true); // another target
});

test("the daily reply limit is off by default and follows the account's time zone", async (t) => {
  const { fake, app } = await setup(t, { THREADS_DAILY_REPLY_LIMIT: "2", THREADS_TIME_ZONE: "America/New_York" });
  fake.now = Date.UTC(2030, 0, 11, 4, 30); // 23:30 on the 10th in New York
  const { id: post_id } = fake.addPost(ALICE, "Mine");
  const reply = (text: string) => app.write("threads_reply_to_post", { post_id, ...say(text) });
  fake.before = (call) => (isPublish(call) ? FakeThreads.error(400, 100, "No") : undefined);
  await reply("refused");
  fake.before = () => undefined;
  await reply("one");
  await reply("two");
  assert.equal((await reply("three")).body["error"], "DAILY_REPLY_LIMIT_REACHED");
  assert.equal((await app.write("threads_publish_post", say("A post"))).body["completed"], true);
  fake.now += 3_600_000;
  assert.equal((await reply("three")).body["completed"], true);
});

test("the account's own secrets cannot be posted, but ordinary words can", async (t) => {
  const { fake, app } = await setup(t);
  assert.equal((await app.call("threads_publish_post", say(`my token is ${ALICE_TOKEN}`))).body["error"], "SENSITIVE_CONTENT_BLOCKED");
  assert.equal((await app.write("threads_publish_post", say("The bearer of an access_token"))).body["completed"], true);
  assert.equal(fake.posts.size, 1);
});

test("own posts can be quoted, and the preview shows them", async (t) => {
  const { fake, app } = await setup(t);
  const quoted = fake.addPost(ALICE, "Worth quoting");
  const args = { parts: [{ text: "As I said", quote_post_id: quoted.id }] };
  const preview = (await app.call("threads_publish_post", args)).body;
  assert.deepEqual(preview["quoted_posts"].map(({ part, id, text }: any) => [part, id, text]), [[1, quoted.id, "Worth quoting"]]);
  const [id] = (await app.write("threads_publish_post", args)).body["confirmed_ids"];
  assert.deepEqual((await app.call("threads_get_post", { post_id: id })).body["quoted_post"], { id: quoted.id });
  // The same words about another post are different content.
  const other = fake.addPost(ALICE, "Also good");
  assert.equal((await app.write("threads_publish_post", { parts: [{ text: "As I said", quote_post_id: other.id }] })).body["completed"], true);
});

test("posts of others, reposts and missing posts are not quoted", async (t) => {
  const { fake, app } = await setup(t);
  const mine = fake.addPost(ALICE, "Mine");
  const repost = fake.addPost(ALICE, "Shared");
  repost.repost = true;
  for (const quote_post_id of [fake.addPost(BOB, "Theirs").id, fake.addPost(BOB, "Reply", mine).id, repost.id, "12345"]) {
    const { body } = await app.call("threads_publish_post", { parts: [{ text: "Look", quote_post_id }] });
    assert.equal(body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
    assert.match(body["message"], /quote_post_id must be/);
  }
  const args = { parts: [{ text: "Look", quote_post_id: mine.id }] };
  const { preview_id } = (await app.call("threads_publish_post", args)).body;
  mine.user = BOB;
  assert.equal((await app.call("threads_publish_post", { ...args, mode: "execute", preview_id })).body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(fake.containers.size, 0);
  assert.equal((await app.call("threads_reply_to_post", { post_id: repost.id, parts: [{ text: "No", quote_post_id: repost.id }] })).isError, true);
});

test("a lost answer is settled even if the quoted post is gone", async (t) => {
  const { fake, app } = await setup(t);
  const quoted = fake.addPost(ALICE, "Quoted");
  const args = { parts: [{ text: "Quote", quote_post_id: quoted.id }] };
  const { preview_id } = (await app.call("threads_publish_post", args)).body;
  const execute = () => app.call("threads_publish_post", { ...args, mode: "execute", preview_id });
  fake.after = (call) => (isPublish(call) ? "drop" : undefined);
  assert.equal((await execute()).body["error"], "PUBLISH_UNCERTAIN");
  fake.after = () => undefined;
  fake.posts.delete(quoted.id);
  assert.equal((await execute()).body["completed"], true);
  assert.deepEqual(texts(fake), ["Quote"]);
});
