import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { FakeFacebook, PAGE, PAGE_TOKEN } from "./platforms/facebook/fake-facebook.ts";
import { FIELDS, start } from "./platforms/facebook/helpers.ts";
import { FakeThreads } from "./platforms/threads/fake-threads.ts";
import { ALICE, ALICE_TOKEN, tempDir, writeEnv } from "./platforms/threads/helpers.ts";

async function setup(t: TestContext) {
  const threads = new FakeThreads();
  const facebook = new FakeFacebook();
  const restore = [threads.install(), facebook.install()]; // Facebook's passes on what is not for Facebook
  t.after(() => restore.reverse().forEach((undo) => undo()));
  threads.addToken(ALICE_TOKEN, ALICE);
  facebook.addToken(PAGE_TOKEN, PAGE);
  const dir = tempDir();
  return { threads, facebook, dir, app: await start(t, facebook.clock, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN, FIELDS)) };
}
const post = { parts: [{ text: "Hello" }] };

test("one profile serves both platforms with separate state", async (t) => {
  const { threads, facebook, dir, app } = await setup(t);
  const names = (await app.client.listTools()).tools.map(({ name }) => name);
  assert.deepEqual([names.filter((name) => name.startsWith("threads_")).length, names.filter((name) => name.startsWith("facebook_")).length, names.length], [13, 12, 25]);
  // The same words on both platforms are not duplicates of each other.
  assert.equal((await app.write("threads_publish_post", post)).body["completed"], true);
  assert.equal((await app.write("facebook_publish_post", { text: "Hello" })).body["completed"], true);
  assert.deepEqual([threads.posts.size, facebook.posts.size], [1, 1]);
  for (const name of ["threads", "facebook"]) assert.ok(existsSync(path.join(dir, "data", "alice", name, "state.db")));
});

test("each platform works while the other one fails", async (t) => {
  const { threads, facebook, app } = await setup(t);
  for (const failure of ["drop", FakeFacebook.error(400, 190, "expired"), { status: 503, body: "<html>" }] as const) {
    facebook.before = () => failure;
    assert.equal((await app.call("facebook_get_posts")).isError, true);
    assert.equal((await app.call("threads_get_posts")).isError, false);
    facebook.before = () => undefined;
    threads.before = () => failure;
    assert.equal((await app.call("threads_get_posts")).isError, true);
    assert.equal((await app.call("facebook_get_posts")).isError, false);
    threads.before = () => undefined;
  }
});

test("a slow write on one platform does not block the other", async (t) => {
  const { facebook, app } = await setup(t);
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  let waiting!: () => void;
  const reached = new Promise<void>((resolve) => (waiting = resolve));
  facebook.before = async ({ path: at }) => {
    if (at.endsWith("/feed")) {
      waiting();
      await gate;
    }
    return undefined;
  };
  const slow = app.write("facebook_publish_post", { text: "Slow" });
  await reached;
  assert.equal((await app.write("threads_publish_post", post)).body["completed"], true);
  finish();
  assert.equal((await slow).body["completed"], true);
});

test("neither platform publishes the other one's secrets", async (t) => {
  const { app } = await setup(t);
  assert.equal((await app.call("threads_publish_post", { parts: [{ text: PAGE_TOKEN }] })).body["error"], "SENSITIVE_CONTENT_BLOCKED");
  assert.equal((await app.call("facebook_publish_post", { text: ALICE_TOKEN })).body["error"], "SENSITIVE_CONTENT_BLOCKED");
});
