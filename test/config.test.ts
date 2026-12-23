import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadFromFile, loadFromProcess, parseEnvFile } from "../src/config.ts";
import { ToolError } from "../src/errors.ts";
import { Store } from "../src/store.ts";
import { ALICE, ALICE_TOKEN, BOB, tempDir, writeEnv } from "./platforms/threads/helpers.ts";

const posix = process.platform !== "win32";
/** The Threads settings of an env file. */
const load = (file: string, dataDir?: string, env = {}) => loadFromFile(file, dataDir, env).threads!;
const rejects = (work: () => unknown, pattern: RegExp) =>
  assert.throws(work, (error: Error) => error instanceof ToolError && pattern.test(error.message) && !error.message.includes(ALICE_TOKEN));

test("reads one profile and keeps its IDs as text", () => {
  const dir = tempDir();
  const config = load(writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN));
  assert.equal(config.userId, "30000000000000017");
  assert.equal(config.stateDir, path.join(dir, "data", "alice", "threads"));
  assert.equal(load(path.join(dir, ".env.alice"), path.join(dir, "other")).stateDir, path.join(dir, "other", "alice", "threads"));
});

test("a conflicting process variable is refused by name, without its value", () => {
  const file = writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN);
  rejects(() => loadFromFile(file, undefined, { THREADS_ACCESS_TOKEN: "some-other-token-value" }), /^THREADS_ACCESS_TOKEN is already set(?!.*some-other)/);
  rejects(() => loadFromFile(file, undefined, { THREADS_DAILY_REPLY_LIMIT: "5" }), /THREADS_DAILY_REPLY_LIMIT/);
  assert.equal(load(file, undefined, { THREADS_ACCESS_TOKEN: ALICE_TOKEN }).envToken, ALICE_TOKEN);
});

test("values that Docker would read differently are refused in both modes", () => {
  for (const value of [`"${ALICE_TOKEN}"`, `'${ALICE_TOKEN}'`, `${ALICE_TOKEN} `, `${ALICE_TOKEN} # mine`]) {
    const file = writeEnv(tempDir(), "alice", ALICE.id, value);
    rejects(() => loadFromFile(file, undefined, {}), /THREADS_ACCESS_TOKEN must be a plain value/);
    rejects(() => loadFromProcess("/data", parseEnvFile(readFileSync(file, "utf8"))), /THREADS_ACCESS_TOKEN must be a plain value/);
  }
  assert.equal(parseEnvFile("\uFEFF# note\r\n\r\nPROFILE_NAME=a\r\n")["PROFILE_NAME"], "a");
});

test("mistakes in the env file never print the line", () => {
  rejects(() => parseEnvFile(ALICE_TOKEN), /^line 1 of the env file is not KEY=VALUE/);
  rejects(() => parseEnvFile(`${ALICE_TOKEN.replaceAll("-", "_")}=x`), /^Unknown setting on line 1/);
  rejects(() => parseEnvFile("PROFILE_NAEM=x"), /Unknown setting PROFILE_NAEM/);
  rejects(() => parseEnvFile("PROFILE_NAME=x\nPROFILE_NAME=y"), /set twice/);
  rejects(() => loadFromFile(path.join(tempDir(), ".env.none"), undefined, {}), /Cannot read/);
});

test("profile names are safe folder names on every system", () => {
  for (const name of ["..", "a/b", "a\\b", "Alice", "con", "com1", "nul", "con.x", "com1.a.b", ".a", "a.", "a..b", ".", "a b", "-a", "a".repeat(33)]) {
    const values = parseEnvFile(readFileSync(writeEnv(tempDir(), "x", ALICE.id, ALICE_TOKEN), "utf8"));
    rejects(() => loadFromProcess("/data", { ...values, PROFILE_NAME: name }), /PROFILE_NAME/);
  }
});

test("optional settings are checked", () => {
  const withExtra = (extra: Record<string, string>) => load(writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN, extra));
  assert.equal(withExtra({ THREADS_DAILY_REPLY_LIMIT: "" }).dailyReplyLimit, undefined);
  assert.equal(withExtra({ THREADS_DAILY_REPLY_LIMIT: "5", THREADS_TIME_ZONE: "America/New_York" }).dailyReplyLimit, 5);
  rejects(() => withExtra({ THREADS_DAILY_REPLY_LIMIT: "0" }), /DAILY_REPLY_LIMIT/);
  rejects(() => withExtra({ THREADS_TIME_ZONE: "Mars/Base" }), /TIME_ZONE/);
});

test(".env.example is accepted once the placeholders are filled in", () => {
  const text = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  rejects(() => loadFromProcess("/data", parseEnvFile(text)), /does not look like a real value/);
  const filled = text.replaceAll(/=replace-with-.*/g, "=0123456789abcdef0123");
  assert.equal(loadFromProcess("/data", parseEnvFile(filled)).profile, "example");
});

test("files other users can read are refused, and new state is private", { skip: !posix }, () => {
  const dir = tempDir();
  const file = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  chmodSync(file, 0o640);
  rejects(() => loadFromFile(file, undefined, {}), /accessible to other users/);
  chmodSync(file, 0o600);
  const config = load(file);
  new Store(config).close();
  const db = path.join(config.stateDir, "state.db");
  assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.equal(statSync(config.stateDir).mode & 0o777, 0o700);
  assert.equal(statSync(path.dirname(config.stateDir)).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(dir, "data")).mode & 0o777, 0o700);
  chmodSync(db, 0o644);
  rejects(() => new Store(config), /state\.db is accessible/);
  chmodSync(db, 0o600);
  chmodSync(config.stateDir, 0o755);
  rejects(() => new Store(config), /accessible to other users/);
});

test("a state folder belongs to one user ID", () => {
  const dir = tempDir();
  new Store(load(writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN))).close();
  const other = load(writeEnv(dir, "alice", BOB.id, ALICE_TOKEN));
  rejects(() => new Store(other), /different user ID/);
});

test("an existing private data folder can be used", () => {
  const dir = tempDir();
  mkdirSync(path.join(dir, "data"), { mode: 0o700 });
  writeFileSync(path.join(dir, "data", "note"), "x");
  new Store(load(writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN))).close();
});

/** Settings with some values changed. */
const settings = (change: Record<string, string>) =>
  ({ ...parseEnvFile(readFileSync(writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN), "utf8")), ...change });

test("a partly filled platform is refused with the names of the missing fields", () => {
  rejects(() => loadFromProcess("/data", settings({ THREADS_USER_ID: "", THREADS_APP_SECRET: "" })), /Missing: THREADS_USER_ID, THREADS_APP_SECRET\./);
  // An optional field alone also shows that Threads was meant.
  rejects(() => loadFromProcess("/data", { PROFILE_NAME: "alice", THREADS_TIME_ZONE: "UTC" }),
    /Missing: THREADS_USER_ID, THREADS_APP_ID, THREADS_APP_SECRET, THREADS_ACCESS_TOKEN\./);
});

test("without any platform or profile the server refuses", () => {
  const empty = settings({ THREADS_USER_ID: "", THREADS_APP_ID: "", THREADS_APP_SECRET: "", THREADS_ACCESS_TOKEN: "" });
  for (const values of [empty, { PROFILE_NAME: "alice" }]) rejects(() => loadFromProcess("/data", values), /No platform is filled in/);
  rejects(() => loadFromProcess("/data", settings({ PROFILE_NAME: "" })), /PROFILE_NAME is missing/);
});

test("the old field names are answered with what to rename", () => {
  for (const old of ["THREADS_ACCOUNT", "SOCIAL_ACCOUNT"]) {
    const message = new RegExp(`^${old} is now called PROFILE_NAME\\. Rename it to PROFILE_NAME`);
    rejects(() => parseEnvFile(`${old}=alice`), message);
    rejects(() => loadFromProcess("/data", settings({ PROFILE_NAME: "", [old]: "alice" })), message);
  }
});

test("one profile's platforms do not wait for each other", async () => {
  const dir = path.join(tempDir(), "alice");
  const [threads, other] = ["threads", "other"].map((name) => new Store({ stateDir: path.join(dir, name), userId: ALICE.id }));
  await threads!.withLock("publish", 0, () => other!.withLock("publish", 0, async () => undefined));
  await assert.rejects(threads!.withLock("publish", 0, () => threads!.withLock("publish", 0, async () => undefined)), /still running/);
  threads!.close();
  other!.close();
});
