import assert from "node:assert/strict";
import { test } from "node:test";
import { type Call, ERIN, FakeX } from "./fake-x.ts";
import { setup } from "./helpers.ts";

const isDelete = ({ method }: Call) => method === "DELETE";
const deletes = (fake: FakeX) => fake.calls.filter(isDelete).length;

test("a preview shows the post and its cost, and execute deletes it once", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Goodbye");
  const preview = await app.call("x_delete_post", { post_id: post.id });
  assert.deepEqual([preview.body["platform"], preview.body["target"].text, preview.body["estimated_cost"].usd, deletes(fake)], ["X", "Goodbye", 0.025, 0]);
  const args = { post_id: post.id, mode: "execute", preview_id: preview.body["preview_id"] };
  assert.deepEqual((await app.call("x_delete_post", args)).body["confirmed_ids"], [post.id]);
  const again = await app.call("x_delete_post", args);
  assert.deepEqual([again.body["completed"], again.body["already_deleted"], deletes(fake)], [true, true, 1]);
});

test("a preview_id is valid for one post only", async (t) => {
  const { fake, app } = await setup(t);
  const [first, second] = [fake.addPost("A"), fake.addPost("B")];
  const { preview_id } = (await app.call("x_delete_post", { post_id: first.id })).body;
  assert.equal((await app.call("x_delete_post", { post_id: second.id, mode: "execute", preview_id })).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
});

test("posts of others, reposts and posts that are already gone are refused", async (t) => {
  const { fake, app } = await setup(t);
  for (const post of [fake.addPost("Theirs", { author: ERIN.id }), fake.addPost("RT", { repostOf: "1" })]) {
    assert.equal((await app.write("x_delete_post", { post_id: post.id })).body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  }
  const post = fake.addPost("Soon gone");
  const { preview_id } = (await app.call("x_delete_post", { post_id: post.id })).body;
  fake.posts.delete(post.id);
  assert.equal((await app.call("x_delete_post", { post_id: post.id, mode: "execute", preview_id })).body["error"], "NOT_FOUND");
  assert.equal(deletes(fake), 0);
});

test("a lost answer is settled by reading the post again", async (t) => {
  const { fake, app } = await setup(t);
  // The post was deleted.
  const gone = fake.addPost("Gone");
  fake.after = (call) => (isDelete(call) ? "drop" : undefined);
  assert.equal((await app.write("x_delete_post", { post_id: gone.id })).body["error"], "DELETE_UNCERTAIN");
  assert.equal((await app.write("x_delete_post", { post_id: gone.id })).body["completed"], true);
  assert.equal(deletes(fake), 1);
  // The request never had an effect, so it is sent again.
  const kept = fake.addPost("Kept");
  fake.after = () => undefined;
  fake.before = (call) => (isDelete(call) ? "drop" : undefined);
  assert.equal((await app.write("x_delete_post", { post_id: kept.id })).body["error"], "DELETE_UNCERTAIN");
  // A failing read proves nothing.
  const { preview_id } = (await app.call("x_delete_post", { post_id: kept.id })).body;
  fake.before = ({ path }) => (path.startsWith("tweets/") ? { status: 503, body: "" } : undefined);
  assert.equal((await app.call("x_delete_post", { post_id: kept.id, mode: "execute", preview_id })).body["error"], "DELETE_UNCERTAIN");
  fake.before = () => undefined;
  assert.equal((await app.call("x_delete_post", { post_id: kept.id, mode: "execute", preview_id })).body["already_deleted"], false);
  assert.equal(fake.posts.size, 0);
});

test("a refused delete can be corrected and repeated", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Stays");
  fake.before = (call) => (isDelete(call) ? FakeX.problem(402, "credits-depleted", "none") : undefined);
  const { body } = await app.write("x_delete_post", { post_id: post.id });
  assert.deepEqual([body["error"], body["cause"].code], ["DELETE_FAILED", "CREDITS_DEPLETED"]);
  fake.before = () => undefined;
  assert.equal((await app.write("x_delete_post", { post_id: post.id })).body["completed"], true);
});
