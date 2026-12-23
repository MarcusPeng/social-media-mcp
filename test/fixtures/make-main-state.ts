// Wrote main-state.db and main-state.json. Run with the code of commit 0029619 (Threads only, before the
// shared modules existed), so that main-state.test.ts can prove that later code still understands that state.
// Do not run it again with newer code: the fixture would then prove nothing.
import { copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ALICE, ALICE_TOKEN, BOB, start, tempDir, writeEnv } from "../platforms/threads/helpers.ts";
import { FakeThreads } from "../platforms/threads/fake-threads.ts";

test("write the fixture", async (t) => {
  const fake = new FakeThreads();
  t.after(fake.install());
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 46 }); // due, so the state holds a renewed token
  const dir = tempDir();
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  const calls: Record<string, { name: string; args: Record<string, unknown>; preview_id: string; result: unknown }> = {};
  const write = async (label: string, name: string, args: Record<string, unknown>) => {
    const { preview_id } = (await app.call(name, args)).body as { preview_id: string };
    calls[label] = { name, args, preview_id, result: (await app.call(name, { ...args, mode: "execute", preview_id })).body };
  };
  const say = (...texts: string[]) => ({ parts: texts.map((text) => ({ text })) });
  const mine = fake.addPost(ALICE, "Mine");
  const doomed = fake.addPost(ALICE, "Doomed");
  const comment = fake.addPost(BOB, "Comment", mine);

  await write("published", "threads_publish_post", say("Good morning"));
  await write("reply", "threads_reply_to_post", { post_id: mine.id, reply_id: comment.id, ...say("Thanks") });
  await write("hidden", "threads_manage_reply", { post_id: mine.id, reply_id: comment.id, action: "hide" });
  await write("deleted", "threads_delete_post", { post_id: doomed.id });
  fake.before = ({ path: at, params }) => (at === "v1.0/me/threads" && params.get("text") === "Two" ? FakeThreads.error(400, 100, "Bad part") : undefined);
  await write("partial", "threads_publish_post", say("One", "Two"));
  fake.before = () => undefined;
  fake.after = ({ path: at }) => (at === "v1.0/me/threads_publish" ? "drop" : undefined);
  await write("uncertain", "threads_publish_post", say("Answer lost"));
  fake.after = () => undefined;

  const { tools } = await app.client.listTools();
  await app.stop();
  const file = (name: string) => path.join(import.meta.dirname, name);
  copyFileSync(path.join(dir, "data", "alice", "threads", "state.db"), file("main-state.db"));
  const containers = [...fake.containers.values()].map((item) => ({ ...item, params: String(item.params) }));
  writeFileSync(file("main-state.json"), `${JSON.stringify({
    now: fake.now, tokens: [...fake.tokens], posts: [...fake.posts.values()], containers, calls, tools,
  }, null, 1)}\n`);
});
