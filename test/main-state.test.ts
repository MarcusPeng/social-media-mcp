// Live profiles have state written before the shared modules and Facebook existed. See fixtures/make-main-state.ts.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { FakeThreads } from "./platforms/threads/fake-threads.ts";
import { ALICE, ALICE_TOKEN, start, tempDir, writeEnv } from "./platforms/threads/helpers.ts";

const fixture = (name: string) => path.join(import.meta.dirname, "fixtures", name);
const saved = JSON.parse(readFileSync(fixture("main-state.json"), "utf8"));

async function open(t: TestContext) {
  const fake = new FakeThreads();
  t.after(fake.install());
  fake.now = saved.now;
  fake.tokens = new Map(saved.tokens);
  fake.posts = new Map(saved.posts.map((post: { id: string }) => [post.id, post]));
  fake.containers = new Map(saved.containers.map((item: { id: string; params: string }) =>
    [item.id, { ...item, params: new URLSearchParams(item.params) }]));
  fake.newId = ((next) => () => String(next++))(9_200_000_000_000_001n);
  const dir = tempDir();
  const state = path.join(dir, "data", "alice", "threads");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  copyFileSync(fixture("main-state.db"), path.join(state, "state.db"));
  chmodSync(path.join(state, "state.db"), 0o600);
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  /** Executes with the preview_id that the old code gave out. */
  const execute = async (label: string) => {
    const { name, args, preview_id } = saved.calls[label];
    return (await app.call(name, { ...args, mode: "execute", preview_id })).body;
  };
  return { fake, app, execute };
}

test("the Threads tools are exactly those of the old code", async (t) => {
  const { app } = await open(t);
  assert.deepEqual(JSON.parse(JSON.stringify((await app.client.listTools()).tools)), saved.tools);
});

test("the old state's renewed token is used, without another renewal or exchange", async (t) => {
  const { fake, app } = await open(t);
  assert.equal((await app.call("threads_get_profile")).body["username"], "alice.example");
  assert.equal(fake.count("GET", "refresh_access_token") + fake.count("GET", "access_token"), 0);
});

test("every preview gets the same preview_id as before", async (t) => {
  const { app } = await open(t);
  for (const label of ["published", "reply", "partial", "uncertain", "deleted"]) {
    const { name, args, preview_id } = saved.calls[label];
    assert.equal((await app.call(name, args)).body["preview_id"], preview_id, label);
  }
});

test("finished receipts still count, and unfinished ones are completed without a second post", async (t) => {
  const { fake, execute } = await open(t);
  const before = fake.posts.size;
  for (const label of ["published", "reply"]) {
    const body = await execute(label);
    assert.equal(body["error"], "DUPLICATE_ALREADY_PUBLISHED", label);
    assert.deepEqual(body["confirmed_ids"], saved.calls[label].result.confirmed_ids);
  }
  assert.equal((await execute("hidden"))["already_done"], true);
  assert.equal((await execute("deleted"))["already_deleted"], true);
  assert.equal(fake.posts.size, before);

  const lost = await execute("uncertain");
  assert.equal(lost["completed"], true, JSON.stringify(lost));
  assert.equal(fake.posts.get(lost["confirmed_ids"][0])!.text, "Answer lost");
  assert.equal(fake.posts.size, before); // it had been published already

  const rest = await execute("partial");
  assert.equal(rest["confirmed_ids"][0], saved.calls.partial.result.confirmed_ids[0]);
  assert.equal(fake.posts.get(rest["confirmed_ids"][1])!.text, "Two");
  assert.equal(fake.posts.size, before + 1);
});
