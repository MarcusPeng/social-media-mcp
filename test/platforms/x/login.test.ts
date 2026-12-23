// The only test file that uses the real callback port. Its tests run one after the other.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Secrets } from "../../../src/errors.ts";
import { login, openStore } from "../../../src/platforms/x/login.ts";
import type { Login } from "../../../src/platforms/x/session.ts";
import { tempDir } from "../threads/helpers.ts";
import { DANA, ERIN, FakeX } from "./fake-x.ts";
import { configOf, logIn, writeEnv } from "./helpers.ts";

/** Starts a login and hands its address to `browser`, which plays the person. */
function begin(t: TestContext, browser: (address: string, input: PassThrough, fake: FakeX) => unknown, options = {}, fields = {}) {
  const fake = new FakeX();
  t.after(fake.install());
  const config = configOf(writeEnv(tempDir(), fields));
  const input = new PassThrough();
  const printed: string[] = [];
  let browsing: unknown;
  const result = login(config, new Secrets(), fake.clock, {
    print: (line) => printed.push(line), input, openBrowser: (address) => (browsing = browser(address, input, fake)),
  }, { timeoutMs: 10_000, ...options }); // so that a failing test does not keep the port
  return { fake, config, printed, result, browsing: () => browsing };
}

const stored = (config: ReturnType<typeof configOf>): Login | undefined => {
  const store = openStore(config);
  try {
    return store.token<Login>();
  } finally {
    store.close();
  }
};

test("a login in the browser stores a private login of the right account", async (t) => {
  const { fake, config, printed, result, browsing } = begin(t, async (address, _input, fake) => {
    const { origin, pathname, searchParams } = new URL(address);
    assert.equal(origin + pathname, "https://x.com/i/oauth2/authorize");
    assert.equal(searchParams.get("redirect_uri"), "http://127.0.0.1:8721/callback");
    assert.equal(searchParams.get("scope"), "tweet.read tweet.write users.read media offline.access");
    assert.equal(searchParams.get("code_challenge_method"), "S256");
    assert.ok(!address.includes("+"));
    assert.equal((await fetch("http://127.0.0.1:8721/favicon.ico")).status, 404);
    return (await fetch(fake.approve(address))).text();
  });
  const lines = (await result).join("\n");
  assert.match(String(await browsing()), /Received/);
  assert.match(lines, /Logged in as @dana_example \(1900000000000000017\)/);
  const login = stored(config)!;
  assert.deepEqual([login.phase, fake.tokens.has(login.accessToken), fake.refreshTokens.has(login.refreshToken)], ["ready", true, true]);
  for (const text of [lines, ...printed]) assert.ok(!text.includes(login.accessToken) && !text.includes(login.refreshToken));
  if (process.platform !== "win32") assert.equal(statSync(config.stateDir).mode & 0o777, 0o700);
});

test("without a browser here, the final address can be pasted", async (t) => {
  const { config, printed, result } = begin(t, (address, input, fake) => {
    input.write("hello\n");
    input.write(`http://127.0.0.1:8721/callback?state=wrong&code=stolen\n\n`);
    input.write(`  ${fake.approve(address)}  \n`);
  });
  await result;
  assert.equal(stored(config)!.phase, "ready");
  assert.equal(printed.filter((line) => /not the complete address/.test(line)).length, 2);
});

test("an answer with a wrong state is ignored, and the login goes on", async (t) => {
  const { fake, printed, result } = begin(t, async (address, _input, fake) => {
    assert.equal((await fetch("http://127.0.0.1:8721/callback?state=wrong&code=stolen")).status, 400);
    assert.equal((await fetch("http://127.0.0.1:8721/callback?error=access_denied")).status, 400);
    await fetch(fake.approve(address));
  });
  await result;
  assert.equal(printed.filter((line) => /ignored/.test(line)).length, 2);
  assert.equal(fake.count("POST", "oauth2/token"), 1);
});

test("the wrong account is named and nothing is stored", async (t) => {
  const { config, result } = begin(t, (address, _input, fake) => fetch(fake.approve(address, ERIN)));
  await assert.rejects(result, new RegExp(`@erin_example \\(user ID ${ERIN.id}\\), but X_USER_ID is ${DANA.id}\\. Nothing was stored`));
  assert.equal(existsSync(config.stateDir), false);
});

test("a wrong account does not replace a login that works", async (t) => {
  const fake = new FakeX();
  t.after(fake.install());
  const file = writeEnv(tempDir());
  const before = logIn(fake, file);
  await assert.rejects(login(configOf(file), new Secrets(), fake.clock, {
    print: () => undefined, input: new PassThrough(), openBrowser: (address) => void fetch(fake.approve(address, ERIN)),
  }, { timeoutMs: 10_000 }), /Nothing was stored/);
  assert.deepEqual(stored(configOf(file)), before);
});

test("denied, timed out, incomplete and unusable logins store nothing", async (t) => {
  const denied = begin(t, (address) => fetch(`http://127.0.0.1:8721/callback?${new URLSearchParams({ error: "access_denied", state: new URL(address).searchParams.get("state")! })}`));
  await assert.rejects(denied.result, /X did not give access \(access_denied\)/);
  const late = begin(t, () => undefined, { timeoutMs: 50 });
  await assert.rejects(late.result, /in time/);
  const incomplete = begin(t, (address, _input, fake) => {
    fake.grantedScopes = ["tweet.read", "users.read", "offline.access"];
    return fetch(fake.approve(address));
  });
  await assert.rejects(incomplete.result, /did not grant tweet\.write, media/);
  const expired = begin(t, (address, _input, fake) => {
    const url = fake.approve(address);
    fake.codes.clear();
    return fetch(url);
  });
  await assert.rejects(expired.result, /authorization code was invalid/);
  for (const { config } of [denied, late, incomplete, expired]) assert.equal(existsSync(config.stateDir), false);
});

test("a port in use is reported", async (t) => {
  const blocker = createServer().listen(8721, "127.0.0.1");
  await new Promise((resolve) => blocker.once("listening", resolve));
  t.after(() => blocker.close());
  const { result, printed } = begin(t, () => undefined);
  await assert.rejects(result, /Port 8721 on 127\.0\.0\.1 cannot be used \(EADDRINUSE\)/);
  assert.deepEqual(printed, []);
});

test("the verifier belongs to the challenge, and a secret goes only into the header", async (t) => {
  const { fake, result } = begin(t, (address, _input, fake) => {
    fake.secret = "fake-x-client-secret-01";
    return fetch(fake.approve(address));
  }, {}, { X_CLIENT_SECRET: "fake-x-client-secret-01" });
  await result;
  const { body } = fake.calls.find(({ path }) => path === "oauth2/token")!;
  assert.match(createHash("sha256").update(body.code_verifier).digest("base64url"), /^[\w-]{43}$/);
  assert.deepEqual(Object.keys(body).sort(), ["code", "code_verifier", "grant_type", "redirect_uri"]);
});

test("the real command logs in, prints no token and ends by itself while its input stays open", { timeout: 20_000 }, async (t) => {
  const fake = new FakeX();
  fake.now = Date.now();
  const { port, server } = await fake.listen();
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const envFile = writeEnv(tempDir());
  const child = spawn(process.execPath, [
    "--import", new URL("./fake-fetch.ts", import.meta.url).href, fileURLToPath(new URL("../../../src/main.ts", import.meta.url)), "login", "--env", envFile,
  ], { env: { ...process.env, FAKE_X_PORT: String(port) }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  let output = "";
  let approved = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
      const address = /https:\/\/x\.com\/i\/oauth2\/authorize\S+\n/.exec(output)?.[0].trim();
      if (!address || approved) return;
      approved = true;
      child.stdin.write(`${fake.approve(address)}\n`);
    });
  }
  const [code] = await once(child, "close");
  assert.equal(code, 0, output);
  assert.match(output, /Logged in as @dana_example/);
  const { accessToken, refreshToken } = stored(configOf(envFile))!;
  assert.ok(!output.includes(accessToken) && !output.includes(refreshToken));
});
