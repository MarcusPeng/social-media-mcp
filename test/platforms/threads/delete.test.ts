import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ALICE, ALICE_TOKEN, BOB, BOB_TOKEN, start, tempDir, writeEnv } from "./helpers.ts";
import { ALL_SCOPES, type Call, FakeThreads } from "./fake-threads.ts";

async function setup(t: TestContext, scopes = ALL_SCOPES) {
  const fake = new FakeThreads();
  t.after(fake.install());
  fake.addToken(ALICE_TOKEN, ALICE, { scopes });
  const file = writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN);
  const app = await start(t, fake, file);
  return { fake, file, app, remove: (post_id: string) => app.write("threads_delete_post", { post_id }) };
}
const isDelete = ({ method }: Call) => method === "DELETE";
const deletes = (fake: FakeThreads) => fake.calls.filter(isDelete).length;

test("a preview shows what would be deleted and deletes nothing", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost(ALICE, "Old news");
  const { body, isError } = await app.call("threads_delete_post", { post_id: post.id });
  assert.equal(isError, false);
  assert.equal(body["executed"], false);
  assert.equal(body["account"], "alice");
  assert.deepEqual(body["target"], {
    id: post.id, media_type: "TEXT_POST", is_reply: false, text: "Old news", timestamp: "2030-01-10T12:00:00+0000", permalink: `https://threads.example/${post.id}`,
  });
  assert.match(body["warning"], /permanent/);
  assert.equal(deletes(fake), 0);
});

test("only the preview of this post on this account allows a delete", async (t) => {
  const { fake, app } = await setup(t);
  const mine = fake.addPost(ALICE, "Mine");
  const other = fake.addPost(ALICE, "Other");
  fake.addToken(BOB_TOKEN, BOB);
  const bob = await start(t, fake, writeEnv(tempDir(), "alice", BOB.id, BOB_TOKEN)); // same label, other user
  const theirs = fake.addPost(BOB, "Theirs");
  const mineId = (await app.call("threads_delete_post", { post_id: mine.id })).body["preview_id"];
  const bobs = (await bob.call("threads_delete_post", { post_id: theirs.id })).body["preview_id"];
  for (const [server, post_id, preview_id] of [
    [app, mine.id, undefined], [app, mine.id, "0".repeat(64)], [app, other.id, mineId], [app, theirs.id, bobs], [bob, mine.id, mineId],
  ] as const) {
    const { body } = await server.call("threads_delete_post", { post_id, mode: "execute", ...(preview_id ? { preview_id } : {}) });
    assert.equal(body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  }
  assert.equal((await app.call("threads_delete_post", { post_id: mine.id, preview_id: mineId })).body["error"], "INVALID_ARGUMENTS");
  assert.equal(deletes(fake), 0);
});

test("own posts and own replies are deleted, and a repeat sends nothing", async (t) => {
  const { fake, app, file, remove } = await setup(t);
  const post = fake.addPost(ALICE, "Mine");
  const reply = fake.addPost(ALICE, "My reply", fake.addPost(BOB, "Theirs"));
  for (const { id } of [reply, post]) {
    assert.deepEqual((await remove(id)).body, { account: "alice", completed: true, already_deleted: false, confirmed_ids: [id] });
    assert.equal(fake.posts.has(id), false);
  }
  await app.stop();
  const restarted = await start(t, fake, file);
  const { body, isError } = await restarted.write("threads_delete_post", { post_id: post.id });
  assert.equal(isError, false);
  assert.equal(body["already_deleted"], true);
  assert.deepEqual(body["confirmed_ids"], [post.id]);
  assert.equal((await restarted.call("threads_delete_post", { post_id: post.id })).body["already_deleted"], true);
  assert.equal(deletes(fake), 2);
});

test("other people's posts and replies, and reposts, are refused at preview and at execute", async (t) => {
  const { fake, app } = await setup(t);
  const mine = fake.addPost(ALICE, "Mine");
  const repost = fake.addPost(ALICE, "Shared");
  repost.repost = true;
  const victims = [fake.addPost(BOB, "Theirs"), fake.addPost(BOB, "Their reply", mine), repost];
  for (const { id: post_id } of victims) {
    assert.equal((await app.call("threads_delete_post", { post_id })).body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  }
  // The target is read again before the request, so a change after the preview is noticed.
  const { preview_id } = (await app.call("threads_delete_post", { post_id: mine.id })).body;
  mine.user = BOB;
  const { body } = await app.call("threads_delete_post", { post_id: mine.id, mode: "execute", preview_id });
  assert.equal(body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(deletes(fake), 0);
});

test("without threads_delete only this tool is unavailable", async (t) => {
  const { fake, app, remove } = await setup(t, ALL_SCOPES.filter((scope) => scope !== "threads_delete"));
  const { body } = await remove(fake.addPost(ALICE, "Mine").id);
  assert.equal(body["error"], "MISSING_PERMISSIONS");
  assert.deepEqual(body["missing"], ["threads_delete"]);
  assert.equal((await app.write("threads_publish_post", { parts: [{ text: "Still works" }] })).body["completed"], true);
  assert.equal(deletes(fake), 0);
});

test("a used-up deletion quota stops the request", async (t) => {
  const { fake, remove } = await setup(t);
  const { id } = fake.addPost(ALICE, "Mine");
  fake.quota.deletes = 100;
  assert.equal((await remove(id)).body["error"], "QUOTA_EXCEEDED");
  assert.equal(deletes(fake), 0);
  fake.quota.deletes = 99;
  assert.equal((await remove(id)).body["completed"], true);
});

test("a refused delete can be tried again", async (t) => {
  const { fake, remove } = await setup(t);
  const { id } = fake.addPost(ALICE, "Mine");
  for (const refusal of [FakeThreads.error(400, 100, "Not now"), { body: { success: false } }]) {
    fake.before = (call) => (isDelete(call) ? refusal : undefined);
    const { body, isError } = await remove(id);
    assert.equal(isError, true);
    assert.equal(body["error"], "DELETE_FAILED");
  }
  fake.before = () => undefined;
  assert.equal((await remove(id)).body["already_deleted"], false);
  assert.equal(deletes(fake), 3);
});

test("a lost answer is settled by repeating the call, for posts and replies", async (t) => {
  const { fake, app, file } = await setup(t);
  const post = fake.addPost(ALICE, "Mine");
  const reply = fake.addPost(ALICE, "My reply", post);
  fake.after = (call) => (isDelete(call) ? "drop" : undefined);
  for (const { id } of [reply, post]) assert.equal((await app.write("threads_delete_post", { post_id: id })).body["error"], "DELETE_UNCERTAIN");
  assert.equal(deletes(fake), 2); // never repeated on its own
  await app.stop();
  const restarted = await start(t, fake, file);
  for (const { id } of [reply, post]) {
    const { body } = await restarted.write("threads_delete_post", { post_id: id });
    assert.equal(body["completed"], true, JSON.stringify(body));
    assert.equal(body["already_deleted"], true);
  }
  assert.equal(deletes(fake), 2);
});

test("a delete request that never arrived is sent again only after the item was seen", async (t) => {
  const { fake, remove } = await setup(t);
  const { id } = fake.addPost(ALICE, "Mine");
  fake.before = (call) => (isDelete(call) ? "drop" : undefined);
  assert.equal((await remove(id)).body["error"], "DELETE_UNCERTAIN");
  fake.before = () => undefined;
  assert.equal((await remove(id)).body["already_deleted"], false);
  assert.equal(fake.posts.size, 0);
});

test("an error is never taken as proof that the item is gone", async (t) => {
  const { fake, app } = await setup(t);
  const { id: post_id } = fake.addPost(ALICE, "Mine");
  const { preview_id } = (await app.call("threads_delete_post", { post_id })).body;
  const execute = () => app.call("threads_delete_post", { post_id, mode: "execute", preview_id });
  const missing = FakeThreads.error(400, 100, "Does not exist or no permission", 33);
  const isRead = ({ method, path }: Call) => method === "GET" && path === `v1.0/${post_id}`;

  // Never seen by a delete: Meta's error is passed on.
  fake.before = (call) => (isRead(call) ? missing : undefined);
  assert.equal((await execute()).body["meta"]["subcode"], 33);

  fake.before = (call) => (isDelete(call) ? "drop" : undefined);
  await execute();
  for (const error of [missing, FakeThreads.error(403, 10, "No permission"), FakeThreads.error(500, 2, "Try later"), "drop"] as const) {
    fake.before = (call) => (isRead(call) ? error : undefined);
    assert.equal((await execute()).body["error"], "DELETE_UNCERTAIN"); // the account's list still shows it
  }
  fake.posts.delete(post_id);
  fake.before = ({ path }) => (path === "v1.0/me/threads" ? FakeThreads.error(403, 10, "No permission") : undefined);
  assert.equal((await execute()).body["error"], "DELETE_UNCERTAIN");
  fake.before = () => undefined;
  assert.equal((await execute()).body["already_deleted"], true);
  assert.equal(deletes(fake), 1);
});

test("the 30-day duplicate rule still applies after a deletion", async (t) => {
  const { fake, app, remove } = await setup(t);
  const args = { parts: [{ text: "Once" }] };
  const [id] = (await app.write("threads_publish_post", args)).body["confirmed_ids"];
  await remove(id);
  assert.equal((await app.write("threads_publish_post", args)).body["error"], "DUPLICATE_ALREADY_PUBLISHED");
  assert.equal(fake.posts.size, 0);
});

test("the proof that an item is gone reads the list to its end", async (t) => {
  const { fake, app } = await setup(t);
  const target = fake.addPost(ALICE, "Target");
  for (let n = 0; n < 150; n++) fake.addPost(ALICE, `Newer ${n}`);
  const { preview_id } = (await app.call("threads_delete_post", { post_id: target.id })).body;
  const execute = () => app.call("threads_delete_post", { post_id: target.id, mode: "execute", preview_id });
  fake.before = (call) => (isDelete(call) ? "drop" : undefined);
  await execute();
  // Unreadable, but still on the second page of the list.
  fake.before = ({ path }) => (path === `v1.0/${target.id}` ? FakeThreads.error(400, 100, "Does not exist or no permission", 33) : undefined);
  assert.equal((await execute()).body["error"], "DELETE_UNCERTAIN");
  // A list that never ends proves nothing.
  fake.posts.delete(target.id);
  fake.before = ({ path }) => (path === "v1.0/me/threads" ? { body: { data: [{ id: "1" }], paging: { cursors: { after: "same" } } } } : undefined);
  assert.equal((await execute()).body["error"], "DELETE_UNCERTAIN");
  fake.before = () => undefined;
  assert.equal((await execute()).body["already_deleted"], true);
});
