import assert from "node:assert/strict";
import { test } from "node:test";
import { ALICE, ALICE_TOKEN, BOB, BOB_TOKEN, start, tempDir, writeEnv } from "./helpers.ts";
import { DAY, FakeThreads } from "./fake-threads.ts";

function setup(t: { after(work: () => void): void }) {
  const fake = new FakeThreads();
  t.after(fake.install());
  return { fake, dir: tempDir() };
}
const REFRESH = "refresh_access_token";

test("a token of the wrong account is refused before anything is read or stored", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(BOB_TOKEN, BOB);
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, BOB_TOKEN));
  for (const [tool, args] of [["threads_get_profile", {}], ["threads_get_posts", {}], ["threads_get_trending_topics", { country_code: "US" }], ["threads_publish_post", { parts: [{ text: "x" }] }]] as const) {
    const result = await app.call(tool, args);
    assert.equal(result.isError, true);
    assert.equal(result.body["error"], "IDENTITY_MISMATCH");
  }
  assert.equal(app.store.token(), undefined);
  assert.ok(fake.calls.every(({ path }) => path === "v1.0/me"));
});

test("two accounts in use at once stay separate", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  fake.addToken(BOB_TOKEN, BOB);
  const alice = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  const bob = await start(t, fake, writeEnv(dir, "bob", BOB.id, BOB_TOKEN));
  const args = { parts: [{ text: "Same words" }] };
  const [a, b] = await Promise.all([alice.write("threads_publish_post", args), bob.write("threads_publish_post", args)]);
  assert.equal(a.body["profile"], "alice");
  assert.equal(b.body["profile"], "bob");
  assert.equal(fake.posts.get(a.body["confirmed_ids"][0])!.user, ALICE);
  assert.equal(fake.posts.get(b.body["confirmed_ids"][0])!.user, BOB);
  const [mine, theirs] = await Promise.all([alice.call("threads_get_posts"), bob.call("threads_get_posts")]);
  assert.deepEqual(mine.body["data"].map((post: any) => post.username), ["alice.example"]);
  assert.deepEqual(theirs.body["data"].map((post: any) => post.username), ["bob.example"]);
  assert.equal(alice.client.getServerVersion()?.name, "social-alice");
  const { tools } = await alice.client.listTools();
  assert.ok(tools.every(({ inputSchema, description }) =>
    !Object.keys(inputSchema.properties ?? {}).some((key) => /profile|account|user|env/.test(key)) && description!.includes('"alice"')));
});

test("a preview from one account cannot execute on another", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  fake.addToken(BOB_TOKEN, BOB);
  const alice = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  const bob = await start(t, fake, writeEnv(dir, "bob", BOB.id, BOB_TOKEN));
  const args = { parts: [{ text: "Hello" }] };
  const { body } = await alice.call("threads_publish_post", args);
  const result = await bob.call("threads_publish_post", { ...args, mode: "execute", preview_id: body["preview_id"] });
  assert.equal(result.body["error"], "LOCKED_MATCHING_PREVIEW_REQUIRED");
  assert.equal(fake.posts.size, 0);
});

test("a one-hour token is exchanged for a long one", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 0, lifetime: 3_600_000 });
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  assert.equal((await app.call("threads_get_profile")).isError, false);
  assert.equal(fake.count("GET", "access_token"), 1);
  assert.equal(app.store.token()!.active.expiresAt, fake.now + 60 * DAY);
});

test("the token is renewed when due, kept across restarts, and replaced by a new env token", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 44 });
  const file = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  let app = await start(t, fake, file);
  await app.call("threads_get_profile");
  assert.equal(fake.count("GET", REFRESH), 0);
  fake.now += 2 * DAY;
  await Promise.all([app.call("threads_get_profile"), app.call("threads_get_posts")]);
  assert.equal(fake.count("GET", REFRESH), 1);
  const renewed = app.store.token()!.active.token;
  assert.notEqual(renewed, ALICE_TOKEN);
  await app.stop();

  fake.tokens.delete(ALICE_TOKEN);
  app = await start(t, fake, file);
  assert.equal((await app.call("threads_get_profile")).isError, false);
  assert.equal(app.store.token()!.active.token, renewed);
  await app.stop();

  const next = fake.addToken("fake-alice-token-second-0001", ALICE);
  app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, next));
  assert.equal((await app.call("threads_get_profile")).isError, false);
  assert.equal(app.store.token()!.active.token, next);
});

test("a token is never renewed in its first 24 hours", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 0.5, lifetime: 10 * DAY });
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  await app.call("threads_get_profile");
  assert.equal(fake.count("GET", REFRESH), 0);
  fake.now += DAY;
  await app.call("threads_get_profile");
  assert.equal(fake.count("GET", REFRESH), 1);
});

test("a renewal with an unknown result is never repeated, and work continues with a warning", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 46 });
  fake.after = ({ path }) => (path === REFRESH ? "drop" : undefined);
  const file = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  let app = await start(t, fake, file);
  for (let round = 0; round < 3; round++) {
    const { isError, body } = await app.call("threads_get_profile");
    assert.equal(isError, false);
    assert.match(body["token_warning"], /unknown/);
  }
  await app.stop();
  app = await start(t, fake, file);
  await app.call("threads_get_profile");
  assert.equal(app.store.token()!.phase, "sending");
  assert.equal(fake.count("GET", REFRESH), 1);
});

test("a refused renewal is tried again after an hour", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 46 });
  fake.before = ({ path }) => (path === REFRESH ? FakeThreads.error(400, 1, "Not now") : undefined);
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  assert.match((await app.call("threads_get_profile")).body["token_warning"], /Not now/);
  await app.call("threads_get_profile");
  assert.equal(fake.count("GET", REFRESH), 1);
  fake.before = () => undefined;
  fake.now += DAY / 24;
  assert.equal((await app.call("threads_get_profile")).body["token_warning"], undefined);
  assert.equal(app.store.token()!.phase, "ready");
});

test("a crash after the new token was saved is finished without a second renewal", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 46 });
  const file = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  let app = await start(t, fake, file);
  // The answer to the confirmation is lost, which leaves the same state as a crash at that point.
  let confirming = false;
  fake.before = ({ path }) => {
    if (path === REFRESH) confirming = true;
    return confirming && path === "v1.0/me" ? "drop" : undefined;
  };
  await app.call("threads_get_profile");
  assert.equal(app.store.token()!.phase, "staged");
  await app.stop();
  fake.before = () => undefined;
  fake.now += DAY;
  app = await start(t, fake, file);
  assert.equal((await app.call("threads_get_profile")).body["token_warning"], undefined);
  assert.equal(app.store.token()!.phase, "ready");
  assert.notEqual(app.store.token()!.active.token, ALICE_TOKEN);
  assert.equal(fake.count("GET", REFRESH), 1);
});

test("a renewed token of another account is never used", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 46 });
  fake.addToken(BOB_TOKEN, BOB);
  fake.before = ({ path }) => (path === REFRESH ? { body: { access_token: BOB_TOKEN, token_type: "bearer", expires_in: 5_000_000 } } : undefined);
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  assert.match((await app.call("threads_get_profile")).body["token_warning"], /different Threads user/);
  assert.equal(app.store.token()!.active.token, ALICE_TOKEN);
});

test("an expired token gives a clear error", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE, { ageDays: 30 });
  const app = await start(t, fake, writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  await app.call("threads_get_profile");
  fake.before = ({ path }) => (path === REFRESH ? "drop" : undefined);
  fake.now += 31 * DAY;
  assert.equal((await app.call("threads_get_profile")).body["error"], "TOKEN_EXPIRED");
});

test("a username with dots works as the profile name, with hyphens in the server name", async (t) => {
  const { fake, dir } = setup(t);
  fake.addToken(ALICE_TOKEN, ALICE);
  const app = await start(t, fake, writeEnv(dir, "alice.example", ALICE.id, ALICE_TOKEN));
  assert.equal((await app.call("threads_get_profile")).body["profile"], "alice.example");
  assert.equal(app.client.getServerVersion()?.name, "social-alice-example");
});
