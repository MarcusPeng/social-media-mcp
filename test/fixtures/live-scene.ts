// The same invented posts and calls for make-live-previews.ts (old code) and live-previews.test.ts (new code).
import type { TestContext } from "node:test";
import { FakeFacebook, LATER, PAGE, PAGE_TOKEN } from "../platforms/facebook/fake-facebook.ts";
import { FIELDS, start } from "../platforms/facebook/helpers.ts";
import { FakeThreads } from "../platforms/threads/fake-threads.ts";
import { ALICE, ALICE_TOKEN, BOB, writeEnv } from "../platforms/threads/helpers.ts";

export const SCHEDULED = { text: "Tomorrow", scheduled_publish_time: (Date.UTC(2030, 0, 10, 12) + LATER) / 1000 };

export async function scene(t: TestContext, dir: string) {
  const threads = new FakeThreads();
  const facebook = new FakeFacebook();
  const restore = [threads.install(), facebook.install()];
  t.after(() => restore.reverse().forEach((undo) => undo()));
  threads.addToken(ALICE_TOKEN, ALICE);
  facebook.addToken(PAGE_TOKEN, PAGE);

  const mine = threads.addPost(ALICE, "Mine");
  const comment = threads.addPost(BOB, "Comment", mine);
  const post = facebook.addPost("Bread");
  const scheduled = facebook.addPost("Soon", { scheduled: (facebook.now + LATER) / 1000 });
  const question = facebook.addComment(post, "Is it fresh?");
  const image = (name: string) => ({ type: "IMAGE", url: `https://cdn.example.com/${name}.jpg`, alt_text: name });

  const calls: Record<string, [name: string, args: Record<string, unknown>]> = {
    "threads text": ["threads_publish_post", { parts: [{ text: "Hello" }] }],
    "threads thread": ["threads_publish_post", { parts: [
      { text: "One", link_attachment: "https://example.com/", topic_tag: "bread" }, { text: "Two", media: [image("a"), image("b")] }, { text: "Three", quote_post_id: mine.id },
    ] }],
    "threads reply": ["threads_reply_to_post", { post_id: mine.id, reply_id: comment.id, parts: [{ text: "Thanks" }] }],
    "threads hide": ["threads_manage_reply", { post_id: mine.id, reply_id: comment.id, action: "hide" }],
    "threads delete": ["threads_delete_post", { post_id: mine.id }],
    "facebook text and link": ["facebook_publish_post", { text: "Hello", link_attachment: "https://example.com/" }],
    "facebook photos": ["facebook_publish_post", { text: "Two", media: [image("a"), image("b")] }],
    "facebook scheduled": ["facebook_publish_post", SCHEDULED],
    "facebook comment": ["facebook_reply_to_comment", { post_id: post.id, text: "New today" }],
    "facebook reply": ["facebook_reply_to_comment", { post_id: post.id, comment_id: question.id, text: "Yes" }],
    "facebook edit": ["facebook_edit_post", { post_id: scheduled.id, text: "Sooner" }],
    "facebook hide": ["facebook_manage_comment", { post_id: post.id, comment_id: question.id, action: "hide" }],
    "facebook delete": ["facebook_delete_post", { post_id: scheduled.id }],
    "facebook get_post": ["facebook_get_post", { post_id: scheduled.id }],
    "facebook get_scheduled_posts": ["facebook_get_scheduled_posts", {}],
  };
  return { threads, facebook, calls, app: await start(t, threads.clock as FakeFacebook["clock"], writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN, FIELDS)) };
}
