// Starts src/main.ts as a real process with both platforms. Only its network is replaced.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { FakeThreads } from "../threads/fake-threads.ts";
import { ALICE, ALICE_TOKEN, BOB, tempDir, writeEnv } from "../threads/helpers.ts";
import { APP, FakeFacebook, PAGE, PAGE_TOKEN } from "./fake-facebook.ts";
import { FIELDS, writeEnv as writeFacebookEnv } from "./helpers.ts";

const MAIN = fileURLToPath(new URL("../../../src/main.ts", import.meta.url));
const PRELOAD = ["../threads/fake-fetch.ts", "./fake-fetch.ts"].flatMap((name) => ["--import", new URL(name, import.meta.url).href]);

async function setup(t: TestContext) {
  const threads = new FakeThreads();
  const facebook = new FakeFacebook();
  threads.now = facebook.now = Date.now();
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(PROFILE|SOCIAL|THREADS|FACEBOOK)_/.test(key)) env[key] = value;
  for (const [name, fake] of [["FAKE_THREADS_PORT", threads], ["FAKE_FACEBOOK_PORT", facebook]] as const) {
    const { port, server } = await fake.listen();
    env[name] = String(port);
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  threads.addToken(ALICE_TOKEN, ALICE);
  facebook.addToken(PAGE_TOKEN, PAGE);
  const dir = tempDir();
  return { threads, facebook, env, dir, envFile: writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN, FIELDS) };
}

async function run(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [...PRELOAD, MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  for (const secret of [PAGE_TOKEN, APP.secret, ALICE_TOKEN]) assert.ok(!output.includes(secret));
  return { code: code as number, output };
}

async function connect(t: TestContext, envFile: string, env: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...PRELOAD, MAIN, "--env", envFile], env, stderr: "pipe" });
  let log = "";
  transport.stderr!.on("data", (chunk) => (log += chunk));
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, any>;
  };
  return { client, transport, call, log: () => log };
}

test("a real server over stdio offers the tools of both platforms", async (t) => {
  const { threads, facebook, env, envFile } = await setup(t);
  const app = await connect(t, envFile, env);
  assert.deepEqual((await app.client.listTools()).tools.map(({ name }) => name), [
    "threads_get_profile", "threads_get_posts", "threads_get_post", "threads_get_replies", "threads_get_my_replies", "threads_get_publishing_limits",
    "threads_get_trending_topics", "threads_get_post_insights", "threads_get_account_insights", "threads_publish_post", "threads_reply_to_post",
    "threads_manage_reply", "threads_delete_post",
    "facebook_get_page", "facebook_get_posts", "facebook_get_post", "facebook_get_scheduled_posts", "facebook_get_comments",
    "facebook_get_page_insights", "facebook_get_post_insights", "facebook_publish_post", "facebook_reply_to_comment", "facebook_edit_post",
    "facebook_manage_comment", "facebook_delete_post",
  ]);
  assert.match(app.log(), /serving "alice" on Threads \(user ID \d+\) and Facebook \(Page ID \d+\)/);
  assert.equal((await app.call("threads_get_profile"))["username"], ALICE.username);
  assert.equal((await app.call("facebook_get_page"))["name"], PAGE.name);
  const { preview_id } = await app.call("facebook_publish_post", { text: "Hi" });
  assert.equal((await app.call("facebook_publish_post", { text: "Hi", mode: "execute", preview_id }))["completed"], true);
  assert.deepEqual([facebook.posts.size, threads.posts.size], [1, 0]);
});

test("check covers each platform, and one that fails does not hide the other", async (t) => {
  const { threads, facebook, env, envFile } = await setup(t);
  const good = await run(["check", "--env", envFile], env);
  assert.equal(good.code, 0, good.output);
  assert.match(good.output, /@alice\.example/);
  assert.match(good.output, new RegExp(`page +${PAGE.name} \\(${PAGE.id}\\)\\nexpires +no end date\\ndata access +\\S+ \\(Meta does not say`));

  facebook.before = () => FakeFacebook.error(400, 190, "Session has expired", { error_subcode: 463 });
  const facebookDown = await run(["check", "--env", envFile], env);
  assert.equal(facebookDown.code, 1);
  assert.match(facebookDown.output, /@alice\.example/);
  assert.match(facebookDown.output, /Facebook\nTOKEN_REJECTED/);

  facebook.before = () => undefined;
  threads.before = () => "drop";
  const threadsDown = await run(["check", "--env", envFile], env);
  assert.equal(threadsDown.code, 1);
  assert.match(threadsDown.output, new RegExp(PAGE.name));
});

test("check of a Facebook-only profile names missing permissions", async (t) => {
  const { facebook, env, dir } = await setup(t);
  facebook.addToken(PAGE_TOKEN, PAGE, { scopes: ["pages_read_engagement", "pages_show_list"] });
  const { code, output } = await run(["check", "--env", writeFacebookEnv(dir)], env);
  assert.equal(code, 0, output);
  assert.match(output, /missing +pages_manage_engagement, pages_manage_posts, pages_read_user_content, read_insights\n/);
  assert.ok(!output.includes("Threads"));
});

test("after a process is killed while publishing, another one finds the post", async (t) => {
  const { facebook, env, envFile } = await setup(t);
  const first = await connect(t, envFile, env);
  const { preview_id } = await first.call("facebook_publish_post", { text: "Survivor" });
  const args = { text: "Survivor", mode: "execute", preview_id };
  const killed = new Promise<void>((resolve) => {
    facebook.after = ({ path }) => {
      if (!path.endsWith("/feed")) return undefined;
      facebook.after = () => undefined;
      process.kill(first.transport.pid!, "SIGKILL");
      resolve();
      return "drop";
    };
  });
  first.call("facebook_publish_post", args).catch(() => undefined);
  await killed;
  const body = await (await connect(t, envFile, env)).call("facebook_publish_post", args);
  assert.deepEqual(body["confirmed_ids"], [...facebook.posts.keys()], JSON.stringify(body));
  assert.equal(facebook.posts.size, 1);
});

test("a platform with a wrong setting is turned off visibly, and the other one works", async (t) => {
  const { threads, facebook, env, envFile } = await setup(t);
  appendFileSync(envFile, "THREADS_DAILY_REPLY_LIMT=5\nINSTAGRAM_ACCESS_TOKEN=private-value\n");
  const app = await connect(t, envFile, env);
  const names = (await app.client.listTools()).tools.map(({ name }) => name);
  assert.equal(names.length, 12);
  assert.ok(names.every((name) => name.startsWith("facebook_")));
  assert.equal((await app.call("facebook_get_page"))["name"], PAGE.name);
  assert.match(app.log(), /warning: unknown settings were ignored: INSTAGRAM_ACCESS_TOKEN\n/);
  assert.match(app.log(), /serving "alice" on Facebook \(/);
  assert.match(app.log(), /ERROR: Threads is turned off and its tools are missing\. Unknown setting THREADS_DAILY_REPLY_LIMT\./);
  assert.match(app.client.getInstructions()!, /Threads is turned off.*tell them.*Unknown setting THREADS_DAILY_REPLY_LIMT\./);
  // Its token is still protected.
  assert.equal((await app.call("facebook_publish_post", { text: ALICE_TOKEN }))["error"], "SENSITIVE_CONTENT_BLOCKED");

  const { code, output } = await run(["check", "--env", envFile], env);
  assert.equal(code, 1);
  assert.match(output, /Threads\nERROR: turned off, its tools are missing\. Unknown setting THREADS_DAILY_REPLY_LIMT\./);
  assert.match(output, new RegExp(`page +${PAGE.name}`));
  assert.ok(!`${app.log()}${output}`.includes("private-value"));
  assert.equal(threads.calls.length, 0);
  assert.equal(facebook.writes.length, 0);
});

test("ignored settings alone do not fail check, and nothing is said about platforms that are left out", async (t) => {
  const { env, dir } = await setup(t);
  const envFile = writeFacebookEnv(dir);
  appendFileSync(envFile, "INSTAGRAM_ID=1\n");
  const { code, output } = await run(["check", "--env", envFile], env);
  assert.equal(code, 0, output);
  assert.match(output, /ignored: INSTAGRAM_ID/);
  assert.ok(!output.includes("turned off"));
  assert.ok(!(await connect(t, envFile, env)).client.getInstructions()!.includes("turned off"));
});

test("an unusable state folder turns off only its platform, and never leads to another account", async (t) => {
  const { threads, env, dir, envFile } = await setup(t);
  assert.equal((await run(["check", "--env", envFile], env)).code, 0);
  // The same profile name, now with Bob's ID: Alice's state must not be used for Bob.
  writeEnv(dir, "alice", BOB.id, ALICE_TOKEN, FIELDS);
  const before = threads.calls.length;
  const app = await connect(t, envFile, env);
  assert.ok((await app.client.listTools()).tools.every(({ name }) => name.startsWith("facebook_")));
  assert.match(app.client.getInstructions()!, /Threads cannot use its state folder\. .*different user ID/);
  assert.equal(threads.calls.length, before);

  writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN, FIELDS);
  writeFileSync(path.join(dir, "data", "alice", "facebook", "state.db"), "not a database, but long enough to be read as a broken one ".repeat(20));
  const { code, output } = await run(["check", "--env", envFile], env);
  assert.equal(code, 1);
  assert.match(output, /Facebook\nERROR: turned off.*state folder/);
  assert.match(output, /@alice\.example/);

  writeEnv(dir, "alice", BOB.id, ALICE_TOKEN, FIELDS);
  const none = await run(["--env", envFile], env);
  assert.equal(none.code, 1);
  assert.match(none.output, /Threads cannot use[^]*Facebook cannot use[^]*No usable platform is left/);
});
