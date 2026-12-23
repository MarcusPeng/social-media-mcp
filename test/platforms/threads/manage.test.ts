import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ALICE, ALICE_TOKEN, BOB, start, tempDir, writeEnv } from "./helpers.ts";
import { ALL_SCOPES, type Call, FakeThreads } from "./fake-threads.ts";

async function setup(t: TestContext, scopes = ALL_SCOPES) {
  const fake = new FakeThreads();
  t.after(fake.install());
  fake.addToken(ALICE_TOKEN, ALICE, { scopes });
  const file = writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN);
  const app = await start(t, fake, file);
  const post = fake.addPost(ALICE, "Mine");
  const reply = fake.addPost(BOB, "Their reply", post);
  const args = (action: string, reply_id = reply.id) => ({ post_id: post.id, reply_id, action });
  return { fake, file, app, post, reply, args, manage: (action: string, id?: string) => app.write("threads_manage_reply", args(action, id)) };
}
const isChange = ({ method }: Call) => method === "POST";
const changes = (fake: FakeThreads) => fake.calls.filter(isChange).length;

test("a preview shows the reply and changes nothing", async (t) => {
  const { fake, app, reply, args } = await setup(t);
  const { body } = await app.call("threads_manage_reply", args("hide"));
  assert.equal(body["executed"], false);
  assert.deepEqual([body["reply"].id, body["reply"].username, body["reply"].text], [reply.id, "bob.example", "Their reply"]);
  assert.equal(body["current_status"], "NOT_HUSHED");
  assert.equal(changes(fake), 0);
});

test("hide, unhide and hide again work", async (t) => {
  const { fake, manage, reply } = await setup(t);
  for (const [action, status] of [["hide", "HIDDEN"], ["unhide", "UNHUSHED"], ["hide", "HIDDEN"], ["unhide", "UNHUSHED"]] as const) {
    const { body } = await manage(action);
    assert.deepEqual([body["completed"], body["already_done"], body["confirmed_ids"]], [true, false, [reply.id]]);
    assert.equal(reply.hidden, status);
  }
  assert.equal(changes(fake), 4);
  assert.equal((await manage("unhide")).body["already_done"], true);
  assert.equal(changes(fake), 4);
});

test("a repeated call sends nothing, and an old preview cannot undo a newer change", async (t) => {
  const { fake, app, manage, reply, args } = await setup(t);
  const { preview_id } = (await app.call("threads_manage_reply", args("hide"))).body;
  const hide = () => app.call("threads_manage_reply", { ...args("hide"), mode: "execute", preview_id });
  await hide();
  assert.equal((await hide()).body["already_done"], true);
  await manage("unhide");
  assert.equal((await hide()).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  assert.equal(reply.hidden, "UNHUSHED");
  assert.equal(changes(fake), 2);
  for (const extra of [{ mode: "execute" }, { mode: "execute", preview_id: "0".repeat(64) }]) {
    assert.equal((await app.call("threads_manage_reply", { ...args("hide"), ...extra })).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  }
});

test("pending replies are listed by status, ignored and approved", async (t) => {
  const { fake, app, manage, post, reply } = await setup(t);
  const list = async (approval_status?: string) =>
    (await app.call("threads_get_replies", { post_id: post.id, scope: "pending_replies", ...(approval_status ? { approval_status } : {}) })).body["data"].map(({ id }: any) => id);
  assert.equal((await manage("ignore")).body["error"], "INVALID_ARGUMENTS"); // already public
  assert.equal((await manage("approve")).body["already_done"], true);
  reply.approval = "pending";
  const other = fake.addPost(BOB, "Another", post);
  other.approval = "ignored";
  assert.deepEqual([await list(), await list("pending"), await list("ignored")], [[reply.id, other.id], [reply.id], [other.id]]);
  assert.equal((await manage("ignore")).body["completed"], true);
  assert.deepEqual(await list("ignored"), [reply.id, other.id]);
  assert.equal((await manage("approve")).body["already_done"], false);
  assert.equal(reply.approval, undefined);
  assert.equal((await app.call("threads_get_replies", { post_id: post.id, approval_status: "pending" })).body["error"], "INVALID_ARGUMENTS");
});

test("only replies under this account's own main posts are managed", async (t) => {
  const { fake, app, post, reply, args } = await setup(t);
  const theirs = fake.addPost(BOB, "Theirs");
  const elsewhere = fake.addPost(BOB, "Elsewhere", theirs);
  const nested = fake.addPost(BOB, "Nested", reply);
  const refused = async (change: object, action = "hide") => (await app.call("threads_manage_reply", { ...args(action), ...change })).body["error"];
  assert.equal(await refused({ post_id: theirs.id, reply_id: elsewhere.id }), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  for (const action of ["hide", "unhide", "approve", "ignore"]) {
    for (const reply_id of [elsewhere.id, post.id, "12345"]) assert.equal(await refused({ reply_id }, action), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  }
  assert.equal(await refused({ reply_id: nested.id }), "INVALID_ARGUMENTS");
  assert.equal(await refused({ post_id: fake.addPost(ALICE, "Own reply", theirs).id }), "INVALID_ARGUMENTS");
  // Threads refuses to hide own replies.
  for (const action of ["hide", "unhide"]) assert.equal(await refused({ reply_id: fake.addPost(ALICE, "Mine too", post).id }, action), "INVALID_ARGUMENTS");
  // Checked again before the request.
  const { preview_id } = (await app.call("threads_manage_reply", args("hide"))).body;
  post.user = BOB;
  assert.equal(await refused({ mode: "execute", preview_id }), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(changes(fake), 0);
});

test("a missing permission stops the change", async (t) => {
  const { manage } = await setup(t, ALL_SCOPES.filter((scope) => scope !== "threads_manage_replies"));
  assert.equal((await manage("hide")).body["error"], "MISSING_PERMISSIONS");
});

test("a refusal can be tried again, and a lost answer is settled by repeating the call", async (t) => {
  const { fake, app, file, manage, reply, args } = await setup(t);
  for (const refusal of [FakeThreads.error(400, 100, "Not now"), { body: { success: false } }]) {
    fake.before = (call) => (isChange(call) ? refusal : undefined);
    assert.equal((await manage("hide")).body["error"], "MANAGE_FAILED");
  }
  fake.before = () => undefined;
  const { preview_id } = (await app.call("threads_manage_reply", args("hide"))).body;
  const execute = { ...args("hide"), mode: "execute", preview_id };
  fake.after = (call) => (isChange(call) ? "drop" : undefined);
  assert.equal((await app.call("threads_manage_reply", execute)).body["error"], "MANAGE_UNCERTAIN");
  assert.equal(changes(fake), 3); // never repeated on its own
  await app.stop();
  const restarted = await start(t, fake, file);
  const { body } = await restarted.call("threads_manage_reply", execute);
  assert.deepEqual([body["completed"], body["already_done"]], [true, true]);
  assert.equal(reply.hidden, "HIDDEN");
  assert.equal(changes(fake), 3);
  // One that never arrived is sent again.
  fake.after = () => undefined;
  fake.before = (call) => (isChange(call) ? "drop" : undefined);
  assert.equal((await restarted.write("threads_manage_reply", args("unhide"))).body["error"], "MANAGE_UNCERTAIN");
  fake.before = () => undefined;
  assert.equal((await restarted.write("threads_manage_reply", args("unhide"))).body["already_done"], false);
  assert.equal(reply.hidden, "UNHUSHED");
});
