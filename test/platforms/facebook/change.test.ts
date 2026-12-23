import assert from "node:assert/strict";
import { test } from "node:test";
import { type Call, FakeFacebook, LATER, OTHER_PAGE, PAGE } from "./fake-facebook.ts";
import { setup, start } from "./helpers.ts";

const changes = ({ method }: Call) => method !== "GET";

test("editing shows the current text and replaces it", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Old");
  const { body } = await app.call("facebook_edit_post", { post_id: post.id, text: "New" });
  assert.deepEqual([body["target"]["message"], body["new_text"], body["executed"]], ["Old", "New", false]);
  assert.equal(post.message, "Old");
  assert.equal((await app.write("facebook_edit_post", { post_id: post.id, text: "New" })).body["completed"], true);
  assert.equal(post.message, "New");
  assert.equal((await app.write("facebook_edit_post", { post_id: fake.addPost("Soon", { scheduled: (fake.now + LATER) / 1000 }).id, text: "Sooner" })).body["completed"], true);
});

test("an edit preview stops working when the text was changed meanwhile, also if it was changed back", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("A");
  const args = { post_id: post.id, text: "B" };
  const { preview_id } = (await app.call("facebook_edit_post", args)).body;
  const execute = (id = preview_id) => app.call("facebook_edit_post", { ...args, mode: "execute", preview_id: id });
  post.message = "Changed by hand";
  assert.equal((await execute()).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  post.message = "A";
  assert.equal((await execute()).body["already_done"], false);
  assert.equal((await execute()).body["already_done"], true); // the same call again
  await app.write("facebook_edit_post", { post_id: post.id, text: "A" });
  assert.equal((await execute()).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  assert.equal(post.message, "A");
});

test("only the Page's own posts made with this app are edited", async (t) => {
  const { fake, app } = await setup(t);
  const edit = async (post_id: string) => (await app.call("facebook_edit_post", { post_id, text: "New" })).body["error"];
  assert.equal(await edit(fake.addPost("x", { app: "777" }).id), "INVALID_ARGUMENTS");
  assert.equal(await edit(fake.addPost("x", { from: "50000000000000031" }).id), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(await edit(fake.addPost("x", {}, OTHER_PAGE).id), "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(fake.writes.length, 0);
});

test("a lost answer for an edit is resolved by reading the post", async (t) => {
  const { fake, app } = await setup(t);
  for (const arrives of [true, false]) {
    const post = fake.addPost("Old");
    const args = { post_id: post.id, text: "New" };
    const { preview_id } = (await app.call("facebook_edit_post", args)).body;
    const execute = () => app.call("facebook_edit_post", { ...args, mode: "execute", preview_id });
    fake[arrives ? "after" : "before"] = (call) => (changes(call) ? "drop" : undefined);
    assert.equal((await execute()).body["error"], "EDIT_UNCERTAIN");
    fake.after = fake.before = () => undefined;
    const { body } = await execute();
    assert.deepEqual([body["completed"], body["already_done"], post.message], [true, arrives, "New"]);
    assert.equal(fake.count("POST", post.id), arrives ? 1 : 2);
  }
});

test("deleting shows the post first and works once, for published and scheduled posts", async (t) => {
  const { fake, app } = await setup(t);
  for (const post of [fake.addPost("Doomed"), fake.addPost("Doomed", { scheduled: (fake.now + LATER) / 1000 })]) {
    const args = { post_id: post.id };
    const { body } = await app.call("facebook_delete_post", args);
    assert.equal(body["target"]["message"], "Doomed");
    assert.match(body["warning"], /permanent/);
    assert.ok(fake.posts.has(post.id));
    const execute = () => app.call("facebook_delete_post", { ...args, mode: "execute", preview_id: body["preview_id"] });
    assert.equal((await app.call("facebook_delete_post", { ...args, mode: "execute" })).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
    assert.deepEqual([(await execute()).body["already_deleted"], fake.posts.has(post.id)], [false, false]);
    assert.equal((await execute()).body["already_deleted"], true);
    assert.equal((await app.call("facebook_delete_post", args)).body["already_deleted"], true);
    assert.equal(fake.count("DELETE", post.id), 1);
  }
});

test("a lost answer for a deletion is resolved after a restart", async (t) => {
  const { fake, app, file } = await setup(t);
  const post = fake.addPost("Doomed");
  const { preview_id } = (await app.call("facebook_delete_post", { post_id: post.id })).body;
  const args = { post_id: post.id, mode: "execute", preview_id };
  fake.after = (call) => (changes(call) ? "drop" : undefined);
  assert.equal((await app.call("facebook_delete_post", args)).body["error"], "DELETE_UNCERTAIN");
  await app.stop();
  fake.after = () => undefined;
  const restarted = await start(t, fake.clock, file);
  assert.match((await restarted.call("facebook_delete_post", { post_id: post.id })).body["next_step"], /not confirmed/);
  assert.equal((await restarted.call("facebook_delete_post", args)).body["already_deleted"], true);
  assert.equal(fake.count("DELETE", post.id), 1);
});

test("a post that only became unreadable does not count as deleted", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Still here");
  const { preview_id } = (await app.call("facebook_delete_post", { post_id: post.id })).body;
  const args = { post_id: post.id, mode: "execute", preview_id };
  fake.before = (call) => (changes(call) ? "drop" : undefined);
  await app.call("facebook_delete_post", args);
  fake.before = ({ path }) => (path === `v27.0/${post.id}` ? FakeFacebook.missing() : undefined);
  assert.equal((await app.call("facebook_delete_post", args)).body["error"], "DELETE_UNCERTAIN");
});

test("a refused deletion changes nothing and can be tried again", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Protected");
  fake.before = (call) => (changes(call) ? FakeFacebook.error(403, 200, "Not allowed") : undefined);
  const { body } = await app.write("facebook_delete_post", { post_id: post.id });
  assert.deepEqual([body["error"], body["cause"]["meta"]["code"]], ["DELETE_FAILED", 200]);
  fake.before = () => undefined;
  assert.equal((await app.write("facebook_delete_post", { post_id: post.id })).body["completed"], true);
});

test("comments are hidden, shown again and deleted, each with a new preview", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  const comment = fake.addComment(post, "Spam", { parent: fake.addComment(post, "Top").id });
  const args = (action: string) => ({ post_id: post.id, comment_id: comment.id, action });
  const first = (await app.call("facebook_manage_comment", args("hide"))).body;
  assert.equal(first["comment"]["message"], "Spam");
  const again = () => app.call("facebook_manage_comment", { ...args("hide"), mode: "execute", preview_id: first["preview_id"] });
  assert.equal((await again()).body["completed"], true);
  assert.equal(comment.hidden, true);
  assert.equal((await again()).body["already_done"], true);
  assert.match((await app.call("facebook_manage_comment", args("hide"))).body["effect"], /^None/);
  assert.equal((await app.write("facebook_manage_comment", args("unhide"))).body["completed"], true);
  assert.equal(comment.hidden, false);
  assert.equal((await again()).body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  assert.match((await app.call("facebook_manage_comment", args("delete"))).body["effect"], /permanent/);
  assert.equal((await app.write("facebook_manage_comment", args("delete"))).body["already_deleted"], false);
  assert.equal(fake.comments.has(comment.id), false);
});

test("the Page's own comments can be deleted but not hidden, and others only under its posts", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  const own = fake.addComment(post, "Ours", { from: PAGE.id });
  const elsewhere = fake.addComment(fake.addPost("Other"), "Elsewhere");
  const protectedOne = fake.addComment(post, "By an admin", { canHide: false });
  const manage = async (comment_id: string, action: string) => (await app.write("facebook_manage_comment", { post_id: post.id, comment_id, action })).body;
  assert.match((await manage(own.id, "hide"))["message"], /own comments/);
  assert.equal((await manage(protectedOne.id, "hide"))["error"], "INVALID_ARGUMENTS");
  assert.equal((await manage(elsewhere.id, "delete"))["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
  assert.equal(fake.writes.length, 0);
  assert.equal((await manage(own.id, "delete"))["completed"], true);
});

test("lost answers for comments are resolved by reading the list again", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  for (const action of ["hide", "delete"]) {
    const comment = fake.addComment(post, "Spam");
    const args = { post_id: post.id, comment_id: comment.id, action };
    const { preview_id } = (await app.call("facebook_manage_comment", args)).body;
    const execute = () => app.call("facebook_manage_comment", { ...args, mode: "execute", preview_id });
    fake.after = (call) => (changes(call) ? "drop" : undefined);
    assert.match((await execute()).body["error"], /_UNCERTAIN$/);
    fake.after = () => undefined;
    assert.equal((await execute()).body["completed"], true);
    assert.equal(fake.writes.filter(({ path }) => path.endsWith(comment.id)).length, 1);
  }
});

test("a comment that only left the list does not count as deleted", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Bread");
  const comment = fake.addComment(post, "Spam");
  const args = { post_id: post.id, comment_id: comment.id, action: "delete" };
  const { preview_id } = (await app.call("facebook_manage_comment", args)).body;
  const execute = () => app.call("facebook_manage_comment", { ...args, mode: "execute", preview_id });
  fake.before = (call) => (changes(call) ? "drop" : undefined);
  assert.equal((await execute()).body["error"], "DELETE_UNCERTAIN");
  fake.before = ({ path }) => (path.endsWith("/comments") ? { body: { data: [] } } : undefined);
  assert.equal((await execute()).body["error"], "DELETE_UNCERTAIN");
});

test("a plain lack of permission does not count as deleted", async (t) => {
  const { fake, app } = await setup(t);
  const post = fake.addPost("Still here");
  const { preview_id } = (await app.call("facebook_delete_post", { post_id: post.id })).body;
  const args = { post_id: post.id, mode: "execute", preview_id };
  fake.before = (call) => (changes(call) ? "drop" : undefined);
  await app.call("facebook_delete_post", args);
  fake.before = ({ path }) => (path === `v27.0/${post.id}` ? FakeFacebook.error(403, 10, "(#10) Application does not have permission for this action")
    : path.endsWith("/published_posts") ? { body: { data: [] } } : undefined);
  assert.equal((await app.call("facebook_delete_post", args)).body["error"], "DELETE_UNCERTAIN");
});
