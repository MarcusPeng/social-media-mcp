// Starts src/main.ts as a real process. Only its network is replaced. Nothing here waits at the callback port, which login.test.ts uses.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { FakeThreads } from "../threads/fake-threads.ts";
import { ALICE, ALICE_TOKEN, tempDir, writeEnv as writeThreadsEnv } from "../threads/helpers.ts";
import { FakeX } from "./fake-x.ts";
import { FIELDS, logIn, writeEnv } from "./helpers.ts";

const MAIN = fileURLToPath(new URL("../../../src/main.ts", import.meta.url));
const X_ONLY = ["--import", new URL("./fake-fetch.ts", import.meta.url).href];
const THREADS_ONLY = ["--import", new URL("../threads/fake-fetch.ts", import.meta.url).href];

async function setup(t: TestContext) {
  const fake = new FakeX();
  const threads = new FakeThreads();
  fake.now = threads.now = Date.now();
  threads.addToken(ALICE_TOKEN, ALICE);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(PROFILE|SOCIAL|THREADS|FACEBOOK|X)_/.test(key)) env[key] = value;
  for (const [name, each] of [["FAKE_X_PORT", fake], ["FAKE_THREADS_PORT", threads]] as const) {
    const { port, server } = await each.listen();
    env[name] = String(port);
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  return { fake, env, dir: tempDir() };
}

async function run(args: string[], env: Record<string, string>, preload = X_ONLY) {
  const child = spawn(process.execPath, [...preload, MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  return { code: code as number, output };
}

async function connect(t: TestContext, envFile: string, env: Record<string, string>, preload = X_ONLY) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...preload, MAIN, "--env", envFile], env, stderr: "pipe" });
  let log = "";
  transport.stderr!.on("data", (chunk) => (log += chunk));
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text) as Record<string, any>;
  return { client, transport, call, log: () => log };
}

test("check and renew show the login without its tokens", async (t) => {
  const { fake, env, dir } = await setup(t);
  const envFile = writeEnv(dir);
  const login = logIn(fake, envFile, { expiresAt: fake.now - 1000 });
  for (const command of ["check", "renew"]) {
    const { code, output } = await run([command, "--env", envFile], env);
    assert.equal(code, 0, output);
    assert.match(output, /X\nuser +@dana_example \(1900000000000000017\)\nlogged in +\S+Z\n[^]*expires +\S+Z[^]*permissions +media, offline\.access/);
    for (const token of [login.accessToken, ...fake.tokens.keys(), ...fake.refreshTokens.keys()]) assert.ok(!output.includes(token));
  }
  assert.equal(fake.count("POST", "oauth2/token"), 1);
});

test("a real server offers the X tools, and another process finds a post after a kill", async (t) => {
  const { fake, env, dir } = await setup(t);
  const envFile = writeEnv(dir);
  logIn(fake, envFile);
  const first = await connect(t, envFile, env);
  assert.deepEqual((await first.client.listTools()).tools.map(({ name }) => name),
    ["x_get_account", "x_get_posts", "x_get_post", "x_get_mentions", "x_publish_post", "x_delete_post"]);
  assert.match(first.log(), /serving "dana" on X \(user ID 1900000000000000017\)/);
  const parts = [{ text: "Survivor", media: [{ type: "IMAGE", url: "https://images.example.com/a.png" }] }, { text: "Second" }];
  const { preview_id } = await first.call("x_publish_post", { parts });
  const args = { parts, mode: "execute", preview_id };
  const killed = new Promise<void>((resolve) => {
    fake.after = ({ method, path }) => {
      if (method !== "POST" || path !== "tweets") return undefined;
      fake.after = () => undefined;
      process.kill(first.transport.pid!, "SIGKILL");
      resolve();
      return "drop";
    };
  });
  first.call("x_publish_post", args).catch(() => undefined);
  await killed;
  const body = await (await connect(t, envFile, env)).call("x_publish_post", args);
  assert.deepEqual(body["confirmed_ids"], [...fake.posts.keys()], JSON.stringify(body));
  assert.deepEqual(fake.texts, ["Survivor", "Second"]);
});

test("a missing login turns off only X and names the command", async (t) => {
  const { fake, env, dir } = await setup(t);
  const envFile = writeThreadsEnv(dir, "alice", ALICE.id, ALICE_TOKEN, FIELDS);
  const app = await connect(t, envFile, env, THREADS_ONLY);
  assert.ok((await app.client.listTools()).tools.every(({ name }) => name.startsWith("threads_")));
  assert.equal((await app.call("threads_get_profile"))["username"], ALICE.username);
  assert.match(app.log(), /ERROR: X is turned off and its tools are missing\. There is no X login.*login --env/);
  assert.match(app.client.getInstructions()!, /X is turned off.*login --env/);
  const { code, output } = await run(["check", "--env", envFile], env, THREADS_ONLY);
  assert.equal(code, 1);
  assert.match(output, /X\nERROR: turned off[^]*login --env[^]*@alice\.example/);
  assert.equal(existsSync(path.join(dir, "data", "alice", "x")), false);
  assert.equal(fake.calls.length, 0);
  const only = await run(["--env", writeEnv(dir)], env);
  assert.deepEqual([only.code, /There is no X login.*login --env/.test(only.output)], [1, true]);
});

test("a profile without X sees no difference", async (t) => {
  const { env, dir } = await setup(t);
  const envFile = writeThreadsEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  const app = await connect(t, envFile, { ...env, X_CLIENT_ID: "of-another-program" }, THREADS_ONLY);
  const tools = (await app.client.listTools()).tools;
  assert.equal(tools.length, 13);
  assert.ok(!/\bX\b|\bx_/.test(app.client.getInstructions()! + app.log()));
  // Node.js 24 adds a warning about SQLite.
  assert.deepEqual(app.log().split(/\r?\n/).filter((line) => line.startsWith("social-media-mcp")), [`social-media-mcp: serving "alice" on Threads (user ID ${ALICE.id})`]);
  assert.equal(existsSync(path.join(dir, "data", "alice", "x")), false);
  const login = await run(["login", "--env", envFile], env);
  assert.deepEqual([login.code, /no X_ field is filled in/.test(login.output)], [1, true]);
});

test("the README names the callback URL that login uses", () => {
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
  const [url] = /http:\/\/127\.0\.0\.1:\d+\/callback/.exec(readme) ?? [];
  assert.equal(url, "http://127.0.0.1:8721/callback");
});
