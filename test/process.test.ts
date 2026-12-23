// These tests start src/main.ts as a real process. Only its network is replaced.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ALICE, ALICE_TOKEN, BOB, BOB_TOKEN, tempDir, writeEnv } from "./platforms/threads/helpers.ts";
import { APP, FakeThreads } from "./platforms/threads/fake-threads.ts";

const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const MAIN = file("../src/main.ts");
const PRELOAD = ["--import", pathToFileURL(file("platforms/threads/fake-fetch.ts")).href];

async function setup(t: TestContext) {
  const fake = new FakeThreads();
  fake.now = Date.now();
  const { port, server } = await fake.listen();
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const env: Record<string, string> = { FAKE_THREADS_PORT: String(port) };
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(PROFILE|SOCIAL|THREADS)_/.test(key)) env[key] = value;
  return { fake, env, dir: tempDir() };
}

async function run(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [...PRELOAD, MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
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
  const write = async (args: Record<string, unknown>) =>
    call("threads_publish_post", { ...args, mode: "execute", preview_id: (await call("threads_publish_post", args))["preview_id"] });
  return { client, transport, call, write, log: () => log };
}

test("without an env file the server refuses to start", async (t) => {
  const { fake, env, dir } = await setup(t);
  const envFile = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  for (const args of [[], ["check"], ["--env"], ["--env", envFile, "--env-from-process"], ["other", "--env", envFile], ["--unknown"]]) {
    const { code, output } = await run(args, { ...env, PROFILE_NAME: "alice" });
    assert.notEqual(code, 0, args.join(" "));
    assert.match(output, /--env <file>/);
  }
  assert.equal(fake.calls.length, 0);
});

test("a conflicting exported variable stops the real process", async (t) => {
  const { fake, env, dir } = await setup(t);
  const { code, output } = await run(["--env", writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN)], { ...env, THREADS_ACCESS_TOKEN: BOB_TOKEN });
  assert.equal(code, 1);
  assert.match(output, /THREADS_ACCESS_TOKEN is already set/);
  assert.ok(!output.includes(BOB_TOKEN) && !output.includes(ALICE_TOKEN));
  assert.equal(fake.calls.length, 0);
});

test("container mode reads the process environment and needs a data folder", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  const settings = {
    ...env, PROFILE_NAME: "alice", THREADS_USER_ID: ALICE.id, THREADS_APP_ID: APP.id, THREADS_APP_SECRET: APP.secret, THREADS_ACCESS_TOKEN: ALICE_TOKEN,
  };
  assert.match((await run(["--env-from-process", "check"], settings)).output, /needs --data/);
  const { code, output } = await run(["--env-from-process", "--data", path.join(dir, "volume"), "check"], settings);
  assert.equal(code, 0, output);
  assert.match(output, /@alice\.example \(30000000000000017\)/);
});

test("check reports profile, account, expiry and permissions without secrets, and renew does nothing early", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { scopes: ["threads_basic", "threads_content_publish"] });
  const envFile = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  const { code, output } = await run(["check", "--env", envFile], env);
  assert.equal(code, 0, output);
  assert.match(output, /expires +\d{4}-/);
  assert.match(output, /permissions +threads_basic, threads_content_publish/);
  assert.match(output, /missing +threads_manage_insights, threads_manage_replies, threads_read_replies\n/);
  assert.match(output, /optional +threads_delete not granted/);
  assert.ok(!output.includes(ALICE_TOKEN) && !output.includes(APP.secret));
  assert.equal((await run(["renew", "--env", envFile], env)).code, 0);
  assert.equal(fake.count("GET", "refresh_access_token"), 0);
});

test("the wrong account's token fails check", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(BOB_TOKEN, BOB);
  const { code, output } = await run(["check", "--env", writeEnv(dir, "alice", ALICE.id, BOB_TOKEN)], env);
  assert.equal(code, 1);
  assert.match(output, /IDENTITY_MISMATCH/);
});

test("two real servers over stdio serve two accounts", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  fake.addToken(BOB_TOKEN, BOB);
  const alice = await connect(t, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN), env);
  const bob = await connect(t, writeEnv(dir, "bob", BOB.id, BOB_TOKEN), env);
  assert.equal((await alice.client.listTools()).tools.length, 13);
  assert.equal(alice.client.getServerVersion()?.name, "social-alice");
  assert.equal(bob.client.getServerVersion()?.name, "social-bob");
  const [a, b] = await Promise.all([alice.write({ parts: [{ text: "Hi" }] }), bob.write({ parts: [{ text: "Hi" }] })]);
  assert.equal(fake.posts.get(a["confirmed_ids"][0])!.user, ALICE);
  assert.equal(fake.posts.get(b["confirmed_ids"][0])!.user, BOB);
  assert.ok(!alice.log().includes(ALICE_TOKEN));
});

test("a client that uses the 2025 handshake is served too", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  const child = spawn(process.execPath, [...PRELOAD, MAIN, "--env", writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN)], { env, stdio: ["pipe", "pipe", "ignore"] });
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  const lines = async (count: number) => {
    while (output.split("\n").length <= count) await once(child.stdout, "data");
    return JSON.parse(output.split("\n")[count - 1]!);
  };
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } } });
  assert.equal((await lines(1)).result.protocolVersion, "2025-06-18");
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "threads_get_profile", arguments: {} } });
  assert.match((await lines(2)).result.content[0].text, /alice\.example/);
  child.stdin.end();
  assert.equal((await once(child, "close"))[0], 0);
});

test("two processes sharing one profile publish once and renew once", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 46 });
  const envFile = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  fake.before = async ({ path: at }) => {
    if (at === "refresh_access_token" || at === "v1.0/me/threads") await new Promise((resolve) => setTimeout(resolve, 200));
    return undefined;
  };
  const both = [await connect(t, envFile, env), await connect(t, envFile, env)];
  const profiles = await Promise.all(both.map((app) => app.call("threads_get_profile")));
  assert.deepEqual(profiles.map((body) => body["token_warning"]), [undefined, undefined]);
  assert.equal(fake.count("GET", "refresh_access_token"), 1);
  const results = await Promise.all(both.map((app) => app.write({ parts: [{ text: "Only once" }] })));
  assert.deepEqual(results.map((body) => body["completed"] ?? body["error"]).sort(), ["DUPLICATE_ALREADY_PUBLISHED", true]);
  assert.equal(fake.posts.size, 1);
});

/** Kills the server at the moment Threads has carried out the request to `at`. */
function killAt(fake: FakeThreads, at: string, victim: { pid: number | null }, method?: string): Promise<void> {
  return new Promise((resolve) => {
    fake.after = (call) => {
      if (call.path !== at || (method && call.method !== method)) return undefined;
      fake.after = () => undefined;
      process.kill(victim.pid!, "SIGKILL");
      resolve();
      return "drop";
    };
  });
}

test("after a process is killed while publishing, another one finds the post", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  const envFile = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  const first = await connect(t, envFile, env);
  const args = { parts: [{ text: "Survivor" }] };
  const killed = killAt(fake, "v1.0/me/threads_publish", first.transport);
  first.write(args).catch(() => undefined);
  await killed;
  const second = await connect(t, envFile, env);
  const body = await second.write(args);
  assert.equal(body["completed"], true, JSON.stringify(body));
  assert.deepEqual(body["confirmed_ids"], [...fake.posts.keys()]);
  assert.equal(fake.posts.size, 1);
});

test("after a process is killed while deleting, another one finds that the post is gone", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  fake.now = Date.now(); // the real process uses the real clock
  const { id: post_id } = fake.addPost(ALICE, "Short-lived");
  const envFile = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  const first = await connect(t, envFile, env);
  const { preview_id } = await first.call("threads_delete_post", { post_id });
  const killed = killAt(fake, `v1.0/${post_id}`, first.transport, "DELETE");
  first.call("threads_delete_post", { post_id, mode: "execute", preview_id }).catch(() => undefined);
  await killed;
  const second = await connect(t, envFile, env);
  const body = await second.call("threads_delete_post", { post_id, mode: "execute", preview_id });
  assert.equal(body["completed"], true, JSON.stringify(body));
  assert.equal(body["already_deleted"], true);
  assert.equal(fake.count("DELETE", `v1.0/${post_id}`), 1);
});

test("after a process is killed while renewing, the renewal is not repeated", async (t) => {
  const { fake, env, dir } = await setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 46 });
  const envFile = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  const first = await connect(t, envFile, env);
  const killed = killAt(fake, "refresh_access_token", first.transport);
  first.call("threads_get_profile").catch(() => undefined);
  await killed;
  const second = await connect(t, envFile, env);
  const body = await second.call("threads_get_profile");
  assert.equal(body["username"], "alice.example");
  assert.match(body["token_warning"], /unknown/);
  assert.equal(fake.count("GET", "refresh_access_token"), 1);
  const renew = await run(["renew", "--env", envFile], env);
  assert.equal(renew.code, 1);
  assert.match(renew.output, /PAUSED/);
});
