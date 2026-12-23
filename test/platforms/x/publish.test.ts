import assert from "node:assert/strict";
import { test } from "node:test";
import { type Call, DANA, DUPLICATE, FakeX, forbidden, HELD_BACK, PNG, TOO_MANY } from "./fake-x.ts";
import { logIn, setup, start } from "./helpers.ts";

const DAY = 86_400_000;
const isPost = ({ method, path }: Call) => method === "POST" && path === "tweets";
const image = (name: string, alt_text?: string) => ({ type: "IMAGE", url: `https://images.example.com/${name}.png`, ...(alt_text ? { alt_text } : {}) });
const thread = { parts: [{ text: "One" }, { text: "Two" }, { text: "Three" }] };
const posts = (fake: FakeX) => fake.calls.filter(isPost).length;
/** Does something at the n-th request that posts. */
const atPost = (number: number, answer: ReturnType<FakeX["after"]>) => {
  let count = 0;
  return (call: Call) => (isPost(call) && ++count === number ? answer : undefined);
};

test("a preview shows platform, account, content and cost, and sends nothing", async (t) => {
  const { fake, app } = await setup(t);
  const { body } = await app.call("x_publish_post", { parts: [{ text: "Read example.com/a now", media: [image("a", "A"), image("b")] }, { text: "Thanks @erin_example" }] });
  assert.deepEqual([body["platform"], body["account"], body["executed"]], ["X", { name: DANA.username, id: DANA.id }, false]);
  assert.deepEqual(body["content"][0], { part: 1, text: "Read example.com/a now", characters: 32, links: ["example.com/a"], media: [image("a", "A"), image("b")] });
  // One post with a link 0.200, one without 0.015, two uploads 0.030, one alt text 0.005, one account check 0.010.
  assert.equal(body["estimated_cost"].usd, 0.26);
  assert.match(body["estimated_cost"].note, /estimate/i);
  assert.match(body["mention_note"], /restricts mentions/);
  assert.deepEqual(fake.calls.map(({ path }) => path), ["users/me"]);
});

test("a thread with images is posted in order, each part under the one before", async (t) => {
  const { fake, app } = await setup(t);
  const result = await app.write("x_publish_post", { parts: [{ text: "One", media: [image("a", "First"), image("b")] }, { media: [image("b")] }, { text: "Three" }] });
  assert.equal(result.body["completed"], true, result.text);
  const [one, two, three] = [...fake.posts.values()];
  assert.deepEqual(result.body["confirmed_ids"], [one!.id, two!.id, three!.id]);
  assert.deepEqual([one!.parent, two!.parent, three!.parent], [undefined, one!.id, two!.id]);
  assert.deepEqual(one!.media.map((id) => fake.media.get(id)), [{ type: "image/png", alt: "First" }, { type: "image/png" }]);
  const keys = fake.calls.filter(isPost).map(({ headers }) => headers.get("idempotency-key"));
  assert.equal(new Set(keys).size, 3);
});

test("the preview_id is bound to every argument and the account", async (t) => {
  const { fake, app } = await setup(t);
  const { preview_id } = (await app.call("x_publish_post", { parts: [{ text: "Hi", media: [image("a")] }] })).body;
  for (const parts of [[{ text: "Hi!" }], [{ text: "Hi" }], [{ text: "Hi", media: [image("a", "alt")] }], [{ text: "Hi", media: [image("a")] }, { text: "More" }]]) {
    assert.equal((await app.call("x_publish_post", { parts, mode: "execute", preview_id })).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  }
  assert.equal((await app.call("x_publish_post", { parts: [{ text: "Hi" }], preview_id })).body["error"], "INVALID_ARGUMENTS");
  assert.equal(posts(fake), 0);
});

test("what X would refuse or misread is refused before anything is sent", async (t) => {
  const { fake, app } = await setup(t);
  for (const [parts, pattern] of [
    [[{ text: "a".repeat(281) }], /counts 281 characters/], [[{ text: "日".repeat(141) }], /counts 282/], [[{}], /needs text or media/], [[{ text: " " }], /needs text/],
    [[{ text: "$ABC and $XYZ" }], /only one such stock symbol/], [[{ text: "See https://x.com/someone/status/123" }], /would quote it/],
    [[{ text: "See twitter.com/i/web/status/123?s=1" }], /would quote it/], [[{ text: "a\u202Eb" }], /invisible/],
    [[{ text: "Hi", media: [{ type: "IMAGE", url: "https://127.0.0.1/a.png" }] }], /public HTTPS/],
  ] as const) {
    const { body } = await app.call("x_publish_post", { parts });
    assert.equal(body["error"], "INVALID_ARGUMENTS", JSON.stringify(parts));
    assert.match(body["message"], pattern);
  }
  assert.equal((await app.call("x_publish_post", { parts: [{ text: "a".repeat(280) }, { text: "https://x.com/someone $ABC" }] })).isError, false);
  fake.account = { ...DANA, plan: "Premium" };
  for (const token of fake.tokens.values()) token.account = fake.account;
  assert.equal((await app.write("x_publish_post", { parts: [{ text: "a ".repeat(200) }] })).body["completed"], true);
});

test("an unusable image stops the whole thread before its first part", async (t) => {
  const { fake, app } = await setup(t);
  for (const [bytes, pattern] of [[undefined, /answered 404/], [Buffer.from("<html>"), /not a JPEG/], [Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]), /larger than 5 MB/]] as const) {
    if (bytes) fake.images.set(image("c").url, bytes);
    const { body } = await app.write("x_publish_post", { parts: [{ text: "One" }, { text: "Two", media: [image("c")] }] });
    assert.equal(body["error"], "MEDIA_NOT_USABLE");
    assert.match(body["message"], pattern);
  }
  assert.deepEqual([posts(fake), fake.media.size], [0, 0]);
});

test("the same opening is refused for 30 days", async (t) => {
  const { fake, file, app } = await setup(t);
  const { body } = await app.write("x_publish_post", { parts: [{ text: "See https://example.com/" }] });
  for (const parts of [[{ text: "See https://example.com/" }], [{ text: "see  example.com" }], [{ text: "See https://example.com" }, { text: "More" }]]) {
    const again = await app.write("x_publish_post", { parts });
    assert.equal(again.body["error"], "DUPLICATE_ALREADY_PUBLISHED");
    assert.deepEqual(again.body["confirmed_ids"], body["confirmed_ids"]);
  }
  fake.now += 31 * DAY;
  logIn(fake, file);
  assert.equal((await app.write("x_publish_post", { parts: [{ text: "See https://example.com/" }] })).body["completed"], true);
  assert.equal(posts(fake), 2);
});

test("a lost answer is settled by the same call, without posting twice", async (t) => {
  const { fake, app } = await setup(t);
  fake.after = atPost(1, "drop");
  const args = { parts: [{ text: "Fish & chips <3 at example.com/menu", media: [image("a"), image("b")] }] };
  const first = await app.write("x_publish_post", args);
  assert.equal(first.body["error"], "PUBLISH_UNCERTAIN", first.text);
  // Another post in the same minutes, and one with the same text but other media, are not mistaken for it.
  fake.addPost("Something else");
  fake.addPost(args.parts[0]!.text, { media: ["7"] });
  const second = await app.write("x_publish_post", args);
  assert.deepEqual(second.body["confirmed_ids"], [[...fake.posts.keys()][0]], second.text);
  assert.equal(posts(fake), 1);
  assert.equal((await app.write("x_publish_post", args)).body["error"], "DUPLICATE_ALREADY_PUBLISHED");
});

test("a post that cannot be found is never sent again on a guess", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = atPost(1, "drop");
  await app.write("x_publish_post", { parts: [{ text: "Hello" }] });
  for (const wait of [0, 60_000, 20 * 60_000]) {
    fake.now += wait;
    const { body } = await app.write("x_publish_post", { parts: [{ text: "Hello" }] });
    assert.deepEqual([body["error"], body["cause"].code], ["PUBLISH_UNCERTAIN", "NOT_FOUND_YET"]);
  }
  // Nor under other arguments with the same opening.
  for (const parts of [[{ text: "Hello" }, { text: "More" }], [{ text: "hello", media: [image("a")] }]]) {
    assert.equal((await app.write("x_publish_post", { parts })).body["error"], "EARLIER_ATTEMPT_UNRESOLVED");
  }
  assert.equal(posts(fake), 1);
  assert.equal((await app.write("x_publish_post", { parts: [{ text: "Hello again" }] })).body["completed"], true);
});

test("two posts that fit prove nothing and are named", async (t) => {
  const { fake, app } = await setup(t);
  fake.after = atPost(1, "drop");
  await app.write("x_publish_post", { parts: [{ text: "Twin" }] });
  fake.addPost("Twin");
  const { body } = await app.write("x_publish_post", { parts: [{ text: "Twin" }] });
  assert.equal(body["error"], "PUBLISH_UNCERTAIN");
  assert.deepEqual(body["similar_ids"].sort(), [...fake.posts.keys()].sort());
});

test("a thread that X interrupted continues with the missing part", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = atPost(2, TOO_MANY);
  const first = await app.write("x_publish_post", thread);
  assert.equal(first.body["error"], "PARTIALLY_PUBLISHED");
  assert.equal(first.body["confirmed_ids"].length, 1);
  const preview = await app.call("x_publish_post", thread);
  assert.equal(preview.body["estimated_cost"].usd, 0.04);
  assert.match(preview.body["next_step"], /did not finish/);
  assert.equal((await app.write("x_publish_post", { parts: [{ text: "One" }] })).body["error"], "DUPLICATE_ALREADY_PUBLISHED");
  const second = await app.write("x_publish_post", thread);
  assert.equal(second.body["completed"], true, second.text);
  assert.deepEqual(fake.texts, ["One", "Two", "Three"]);
  assert.equal([...fake.posts.values()][2]!.parent, [...fake.posts.keys()][1]);
});

test("a thread whose second answer was lost is found and finished by the same call", async (t) => {
  const { fake, app } = await setup(t);
  fake.after = atPost(2, { status: 500, body: "<html>" });
  assert.equal((await app.write("x_publish_post", thread)).body["error"], "PUBLISH_UNCERTAIN");
  fake.addPost("Two"); // the same words, but not under the first part
  const { body, text } = await app.write("x_publish_post", thread);
  assert.equal(body["completed"], true, text);
  assert.deepEqual(fake.texts, ["One", "Two", "Two", "Three"]);
  const [one, two, , three] = [...fake.posts.values()];
  assert.deepEqual(body["confirmed_ids"], [one!.id, two!.id, three!.id]);
  assert.equal(three!.parent, two!.id);
});

test("a clear refusal is no publication, and the same call may try again", async (t) => {
  const { fake, app } = await setup(t);
  fake.before = atPost(1, FakeX.problem(403, "client-forbidden", "no"));
  const { body } = await app.write("x_publish_post", thread);
  assert.deepEqual([body["error"], body["cause"].code], ["PUBLISH_FAILED", "X_REJECTED_THE_REQUEST"]);
  assert.equal((await app.write("x_publish_post", thread)).body["completed"], true);
  const keys = fake.calls.filter(isPost).map(({ headers }) => headers.get("idempotency-key"));
  assert.equal(new Set(keys).size, 4);
});

test("a 403 that names no problem may come after the post was made", async (t) => {
  for (const answer of [DUPLICATE, HELD_BACK, forbidden("Forbidden")]) {
    const { fake, app } = await setup(t);
    fake.after = atPost(1, answer); // the post exists, although X says no
    const first = await app.write("x_publish_post", { parts: [{ text: "Hi", media: [image("a")] }] });
    assert.deepEqual([first.body["error"], first.body["cause"].meta.http_status], ["PUBLISH_UNCERTAIN", 403]);
    const second = await app.write("x_publish_post", { parts: [{ text: "Hi", media: [image("a")] }] });
    assert.deepEqual([second.body["completed"], posts(fake)], [true, 1]);
  }
  const { fake, app } = await setup(t);
  fake.before = atPost(1, HELD_BACK); // nothing exists
  for (let call = 0; call < 3; call++) assert.equal((await app.write("x_publish_post", { parts: [{ text: "Hi" }] })).body["error"], "PUBLISH_UNCERTAIN");
  assert.equal(posts(fake), 1);
});

test("a conflict over the idempotency key means that an earlier request may have worked", async (t) => {
  const { fake, app } = await setup(t);
  fake.after = atPost(1, FakeX.problem(409, "idempotency-conflict", "in progress"));
  assert.equal((await app.write("x_publish_post", { parts: [{ text: "Hi" }] })).body["error"], "PUBLISH_UNCERTAIN");
  assert.equal((await app.write("x_publish_post", { parts: [{ text: "Hi" }] })).body["completed"], true);
  assert.equal(posts(fake), 1);
});

test("two processes with the same call post once", async (t) => {
  const { fake, file, app } = await setup(t);
  const second = await start(t, fake, file);
  fake.before = async (call) => void (isPost(call) && await new Promise((resolve) => setTimeout(resolve, 100)));
  const results = await Promise.all([app, second].map((each) => each.write("x_publish_post", thread)));
  assert.deepEqual(results.map(({ body }) => body["error"] ?? "completed").sort(), ["DUPLICATE_ALREADY_PUBLISHED", "completed"]);
  assert.deepEqual(fake.texts, ["One", "Two", "Three"]);
});
