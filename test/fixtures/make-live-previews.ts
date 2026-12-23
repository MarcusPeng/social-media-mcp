// Wrote live-previews.json and live-facebook.db. Run with the code of commit 391f7f7, which live agents used, so
// that live-previews.test.ts can prove that later code only adds to its answers and still understands its state.
// Do not run it again with newer code: the fixture would then prove nothing.
import { copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "../platforms/threads/helpers.ts";
import { scene, SCHEDULED } from "./live-scene.ts";

test("write the fixture", async (t) => {
  const dir = tempDir();
  const { app, facebook, calls } = await scene(t, dir);
  const answers: Record<string, unknown> = {};
  for (const [label, [name, args]] of Object.entries(calls)) answers[label] = (await app.call(name, args)).body;
  const { tools } = await app.client.listTools();

  const published = (await app.write("facebook_publish_post", { text: "Published" })).body;
  facebook.after = ({ path: at }) => (at.endsWith("/feed") ? "drop" : undefined);
  const uncertain = (await app.write("facebook_publish_post", SCHEDULED)).body;
  await app.stop();
  const file = (name: string) => path.join(import.meta.dirname, name);
  copyFileSync(path.join(dir, "data", "alice", "facebook", "state.db"), file("live-facebook.db"));
  writeFileSync(file("live-previews.json"), `${JSON.stringify({ answers, published, uncertain, posts: [...facebook.posts.values()], tools }, null, 1)}\n`);
});
