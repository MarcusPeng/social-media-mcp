import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Secrets } from "../../../src/errors.ts";
import { openStore } from "../../../src/platforms/x/login.ts";
import { type Login, Sessions } from "../../../src/platforms/x/session.ts";
import { openX } from "../../../src/platforms/x/tools.ts";
import { tempDir } from "../threads/helpers.ts";
import { type Answer, type Call, CLIENT_ID, ERIN, FakeX } from "./fake-x.ts";
import { configOf, logIn, setup, start, writeEnv } from "./helpers.ts";

const HOURS = 3_600_000;
const isRefresh = ({ body }: Call) => body?.grant_type === "refresh_token";
const refreshes = (fake: FakeX) => fake.calls.filter(isRefresh).length;
const onRefresh = (answer: Answer) => (call: Call) => (isRefresh(call) ? answer : undefined);

/** A second process is a second Store and Sessions on the same folder. */
function another(t: TestContext, fake: FakeX, file: string): Sessions {
  const config = configOf(file);
  const store = openStore(config);
  t.after(() => store.close());
  return new Sessions(config, store, new Secrets(), fake.clock);
}

test("a login is used without extra requests, and refreshed only when needed", async (t) => {
  const { fake, app } = await setup(t);
  await app.call("x_get_posts");
  assert.deepEqual(fake.calls.map(({ path }) => path), [`users/${fake.account.id}/tweets`]);
  fake.now += 3 * HOURS;
  assert.equal((await app.call("x_get_posts")).isError, false);
  await app.call("x_get_posts");
  assert.equal(refreshes(fake), 1);
  assert.equal(fake.refreshTokens.size, 1);
});

test("two processes at once spend a refresh token only once", async (t) => {
  const { fake, file } = await setup(t);
  const sessions = [another(t, fake, file), another(t, fake, file), another(t, fake, file)];
  fake.now += 3 * HOURS;
  fake.before = async (call) => void (isRefresh(call) && await new Promise((resolve) => setTimeout(resolve, 150)));
  const opened = await Promise.all(sessions.flatMap((each) => [each.open(), each.open()]));
  assert.equal(refreshes(fake), 1);
  assert.equal(new Set(opened.map(({ authorization }) => authorization)).size, 1);
});

test("sending is stored before the request, and the new pair before it is used", async (t) => {
  const { fake, app } = await setup(t);
  const old = app.store.token<Login>()!;
  fake.now += 3 * HOURS;
  const seen: string[] = [];
  fake.before = (call) => {
    const { phase, refreshToken } = app.store.token<Login>()!;
    seen.push(`${isRefresh(call) ? "refresh" : "read"} ${phase} ${refreshToken === old.refreshToken ? "old" : "new"}`);
    return undefined;
  };
  await app.call("x_get_posts");
  assert.deepEqual(seen, ["refresh sending old", "read ready new"]);
});

test("after a lost answer the refresh token is never sent again, and a new login helps without a restart", async (t) => {
  for (const lost of ["drop", { status: 500, body: "<html>" }, { body: { access_token: "x" } }] as const) {
    const { fake, file, app } = await setup(t);
    fake.now += 3 * HOURS;
    fake.after = onRefresh(lost);
    const first = await app.call("x_get_posts");
    assert.equal(first.body["error"], "LOGIN_REQUIRED");
    assert.match(first.body["message"], /answer to the last token refresh was lost.*must log in again: .* login --env/);
    assert.equal((await app.call("x_publish_post", { parts: [{ text: "Hi" }] })).body["error"], "LOGIN_REQUIRED");
    await assert.rejects(another(t, fake, file).open(), /lost/);
    assert.equal(refreshes(fake), 1);
    logIn(fake, file);
    assert.equal((await app.call("x_get_posts")).isError, false);
  }
});

test("a crash between receiving and storing is treated as a lost answer", async (t) => {
  const { fake, file, app } = await setup(t);
  fake.now += 3 * HOURS;
  app.store.saveToken<Login>({ ...app.store.token<Login>()!, phase: "sending" });
  await assert.rejects(another(t, fake, file).open(), /X accepts a refresh token only once/);
  assert.equal(fake.calls.length, 0);
});

test("a refused refresh token asks for a new login and is not tried again", async (t) => {
  const { fake, app } = await setup(t);
  fake.now += 3 * HOURS;
  fake.refreshTokens.clear();
  for (let round = 0; round < 2; round++) {
    const { body } = await app.call("x_get_posts");
    assert.equal(body["error"], "LOGIN_REQUIRED");
    assert.match(body["message"], /no longer accepts/);
  }
  assert.equal(refreshes(fake), 1);
});

test("a refresh that certainly had no effect is tried again later", async (t) => {
  const unavailable = { status: 503, body: { title: "Service Unavailable" } };
  const wrongApp = { status: 401, body: { error: "unauthorized_client", error_description: "Missing valid authorization header" } };
  for (const [answer, code] of [["refuse", "X_NOT_REACHED"], [FakeX.problem(429, "rate-limit", "slow"), "RATE_LIMITED"], [unavailable, "X_SERVER_ERROR"], [wrongApp, "APP_NOT_ACCEPTED"]] as const) {
    const { fake, app } = await setup(t);
    fake.before = onRefresh(answer);
    // The current token still works for a few minutes, so nothing fails yet.
    fake.now += 2 * HOURS - 5 * 60_000;
    assert.equal((await app.call("x_get_posts")).isError, false, code);
    fake.now += HOURS;
    assert.equal((await app.call("x_get_posts")).body["error"], code);
    fake.before = () => undefined;
    assert.equal((await app.call("x_get_posts")).isError, false, code);
  }
});

test("a confidential app proves itself with its secret in the header", async (t) => {
  const fake = new FakeX();
  t.after(fake.install());
  fake.secret = "fake-x-client-secret-01";
  const file = writeEnv(tempDir(), { X_CLIENT_SECRET: fake.secret });
  logIn(fake, file);
  fake.now += 3 * HOURS;
  const app = await start(t, fake, file);
  assert.equal((await app.call("x_get_posts")).isError, false);
  assert.equal((await app.call("x_publish_post", { parts: [{ text: fake.secret }] })).body["error"], "SENSITIVE_CONTENT_BLOCKED");
});

test("a login of another account or app is never used", async (t) => {
  const { fake, file, app } = await setup(t);
  const other = fake.issue(ERIN);
  app.store.saveToken<Login>({ ...app.store.token<Login>()!, accessToken: other.access_token });
  assert.equal((await app.call("x_get_account")).body["error"], "IDENTITY_MISMATCH");
  assert.equal((await app.call("x_publish_post", { parts: [{ text: "Hi" }] })).body["error"], "IDENTITY_MISMATCH");
  logIn(fake, file, { clientId: `${CLIENT_ID}2` });
  assert.match((await app.call("x_get_posts")).body["message"], /no X login for this profile and app/);
  assert.throws(() => openX(configOf(file), new Secrets(), fake.clock), /no X login/);
});
