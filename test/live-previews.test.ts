// Live agents use the answers of commit 391f7f7. See fixtures/make-live-previews.ts.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { scene, SCHEDULED } from "./fixtures/live-scene.ts";
import { inBothTimes } from "../src/clock.ts";
import { loadFromFile } from "../src/config.ts";
import { PAGE } from "./platforms/facebook/fake-facebook.ts";
import { FIELDS, setup, start, writeEnv as writeFacebookEnv } from "./platforms/facebook/helpers.ts";
import { ALICE, ALICE_TOKEN, tempDir, writeEnv } from "./platforms/threads/helpers.ts";

const fixture = (name: string) => path.join(import.meta.dirname, "fixtures", name);
const saved = JSON.parse(readFileSync(fixture("live-previews.json"), "utf8"));

/** `now` without everything that `before` does not have. */
function common(now: any, before: any): any {
  if (Array.isArray(before)) return before.length === now?.length ? before.map((item, index) => common(now[index], item)) : now;
  if (typeof before !== "object" || before === null || typeof now !== "object" || now === null) return now;
  return Object.fromEntries(Object.keys(before).map((key) => [key, common(now[key], before[key])]));
}

test("previews and reads only gained fields, and every preview_id is the same", async (t) => {
  const { app, calls } = await scene(t, tempDir());
  assert.deepEqual(Object.keys(calls), Object.keys(saved.answers));
  for (const [label, [name, args]] of Object.entries(calls)) {
    const { body } = await app.call(name, args);
    assert.deepEqual(common(body, saved.answers[label]), saved.answers[label], label);
    assert.equal(body["preview_id"], saved.answers[label].preview_id, label);
  }
  assert.deepEqual(JSON.parse(JSON.stringify((await app.client.listTools()).tools)), saved.tools);
});

test("a preview_id from before still executes", async (t) => {
  const { app, calls } = await scene(t, tempDir());
  // The last ones change what the others need.
  for (const label of ["threads text", "threads thread", "threads reply", "threads hide", "facebook text and link", "facebook photos", "facebook comment", "facebook reply", "facebook edit", "facebook hide"]) {
    const [name, args] = calls[label]!;
    const { body } = await app.call(name, { ...args, mode: "execute", preview_id: saved.answers[label].preview_id });
    assert.equal(body["completed"], true, `${label} ${JSON.stringify(body)}`);
  }
});

test("Facebook receipts from before still count, and a lost post is found without a second one", async (t) => {
  const dir = tempDir();
  const state = path.join(dir, "data", "alice", "facebook");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  copyFileSync(fixture("live-facebook.db"), path.join(state, "state.db"));
  chmodSync(path.join(state, "state.db"), 0o600);
  const { app, facebook } = await scene(t, dir);
  facebook.posts = new Map(saved.posts.map((post: { id: string }) => [post.id, post]));
  const before = facebook.posts.size;
  const again = (await app.write("facebook_publish_post", { text: "Published" })).body;
  assert.equal(again["error"], "DUPLICATE_ALREADY_PUBLISHED");
  assert.deepEqual(again["confirmed_ids"], saved.published.confirmed_ids);
  const found = (await app.write("facebook_publish_post", SCHEDULED)).body;
  assert.equal(found["completed"], true, JSON.stringify(found));
  assert.equal(found["schedule"].utc, "2030-01-10T14:00:00Z");
  assert.equal(facebook.posts.size, before);
});

test("each preview names platform, account, content and target in fields of their own", async (t) => {
  const { app, calls } = await scene(t, tempDir());
  const preview = async (label: string) => {
    const { body } = await app.call(...calls[label]!);
    const threads = label.startsWith("threads");
    assert.deepEqual([body["profile"], body["platform"], body["account"]],
      ["alice", threads ? "Threads" : "Facebook", threads ? { name: ALICE.username, id: ALICE.id } : { name: PAGE.name, id: PAGE.id }], label);
    return body;
  };
  const thread = await preview("threads thread");
  assert.deepEqual(thread["content"], [
    { part: 1, text: "One", links: ["https://example.com/"], media: [], other_settings: { topic_tag: "bread" } },
    { part: 2, text: "Two", links: [], media: (calls["threads thread"]![1] as any).parts[1].media },
    { part: 3, text: "Three", links: [], media: [], other_settings: { quote_post_id: thread["quoted_posts"][0].id } },
  ]);
  const answer = await preview("threads reply");
  assert.deepEqual([answer["in_reply_to"].post.text, answer["in_reply_to"].reply.text, answer["in_reply_to"].reply.username], ["Mine", "Comment", "bob.example"]);
  const hide = await preview("threads hide");
  assert.deepEqual([hide["action"], hide["target_id"], hide["reply"].text, hide["post"].text], ["hide", hide["reply"].id, "Comment", "Mine"]);
  const gone = await preview("threads delete");
  assert.deepEqual([gone["target_id"], gone["target"].text], [gone["target"].id, "Mine"]);

  assert.deepEqual((await preview("facebook text and link"))["content"], { text: "Hello", links: ["https://example.com/"], media: [] });
  assert.equal((await preview("facebook photos"))["content"].media[1].url, "https://cdn.example.com/b.jpg");
  const reply = await preview("facebook reply");
  assert.deepEqual([reply["content"].text, reply["in_reply_to"].comment_id, reply["comment"].message], ["Yes", reply["comment"].id, "Is it fresh?"]);
  const edit = await preview("facebook edit");
  assert.deepEqual([edit["content"].text, edit["target_id"], edit["target"].message], ["Sooner", edit["target"].id, "Soon"]);
  const hidden = await preview("facebook hide");
  assert.deepEqual([hidden["action"], hidden["target_id"], hidden["comment"].message], ["hide", hidden["comment"].id, "Is it fresh?"]);
  assert.equal((await preview("facebook delete"))["target"].schedule.utc, "2030-01-10T14:00:00Z");
  for (const label of Object.keys(calls).filter((key) => !key.includes("get_"))) {
    assert.equal(/publish|reply_to_comment/.test(calls[label]![0]) && label.startsWith("facebook"), "visibility_note" in (await preview(label)), label);
  }
});

test("a reply preview says so when its target cannot be confirmed, as execute will", async (t) => {
  const { app, threads, calls } = await scene(t, tempDir());
  const [name, args] = calls["threads reply"]!;
  const theirs = threads.addPost({ id: "30000000000000019", username: "bob.example" }, "Private to others");
  const { body, isError, text } = await app.call(name, { ...args, post_id: theirs.id });
  assert.equal(isError, false);
  assert.match(body["in_reply_to"].post.note, /could not be read or confirmed/);
  assert.match(body["in_reply_to"].reply.note, /could not be read or confirmed/);
  assert.ok(!text.includes("Private to others"));
  assert.equal((await app.write(name, { ...args, post_id: theirs.id })).body["error"], "OUTSIDE_ACCOUNT_OR_INVALID_TARGET");
});

test("scheduled times are shown in UTC and in the profile's time zone", async (t) => {
  const { facebook, app: other, calls } = await scene(t, tempDir());
  await other.stop();
  const app = await start(t, facebook.clock, writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN, { ...FIELDS, THREADS_TIME_ZONE: "America/New_York" }));
  const schedule = { utc: "2030-01-10T14:00:00Z", local: "2030-01-10T09:00:00-05:00", time_zone: "America/New_York" };
  assert.deepEqual((await app.call(...calls["facebook scheduled"]!)).body["schedule"], schedule);
  assert.deepEqual((await app.call(...calls["facebook get_post"]!)).body["schedule"], schedule);
  assert.deepEqual((await app.call(...calls["facebook get_scheduled_posts"]!)).body["data"][0].schedule, schedule);
  assert.deepEqual((await app.write(...calls["facebook scheduled"]!)).body["schedule"], schedule);
  assert.ok(!("schedule" in (await app.call(...calls["facebook text and link"]!)).body));
});

test("without a time zone in the profile, that of the computer is used", () => {
  const before = process.env["TZ"];
  try {
    process.env["TZ"] = "Asia/Tokyo";
    assert.equal(loadFromFile(writeFacebookEnv(tempDir()), undefined, {}).facebook!.timeZone, "Asia/Tokyo");
    const file = writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN, { ...FIELDS, THREADS_TIME_ZONE: "Mars/Base" });
    assert.equal(loadFromFile(file, undefined, {}).facebook!.timeZone, "Asia/Tokyo");
  } finally {
    if (before === undefined) delete process.env["TZ"];
    else process.env["TZ"] = before;
  }
});

test("local times follow summer time, half hours and the change of day", () => {
  const local = (time: string, zone: string) => inBothTimes(Date.parse(time), zone).local;
  assert.equal(local("2026-07-01T12:00:00Z", "Europe/Paris"), "2026-07-01T14:00:00+02:00");
  assert.equal(local("2026-12-01T12:00:00Z", "Europe/Paris"), "2026-12-01T13:00:00+01:00");
  assert.equal(local("2026-12-31T20:00:00Z", "Asia/Kolkata"), "2027-01-01T01:30:00+05:30");
  assert.equal(local("2026-12-31T00:00:00Z", "UTC"), "2026-12-31T00:00:00+00:00");
});

test("a time that cannot be a date is refused as before", async (t) => {
  const { app } = await setup(t);
  assert.equal((await app.call("facebook_publish_post", { text: "x", scheduled_publish_time: Number.MAX_SAFE_INTEGER })).body["error"], "INVALID_ARGUMENTS");
});
