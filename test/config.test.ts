import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadFromFile, loadFromProcess, parseEnvFile } from "../src/config.ts";
import { ToolError } from "../src/errors.ts";
import { Store } from "../src/store.ts";
import { ALICE, ALICE_TOKEN, BOB, tempDir, writeEnv } from "./platforms/threads/helpers.ts";

const posix = process.platform !== "win32";
const rejects = (work: () => unknown, pattern: RegExp) =>
  assert.throws(work, (error: Error) => error instanceof ToolError && pattern.test(error.message) && !error.message.includes(ALICE_TOKEN));

test("reads one account and keeps its IDs as text", () => {
  const dir = tempDir();
  const config = loadFromFile(writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN), undefined, {});
  assert.equal(config.userId, "30000000000000017");
  assert.equal(config.stateDir, path.join(dir, "data", "alice"));
  assert.equal(loadFromFile(path.join(dir, ".env.alice"), path.join(dir, "other"), {}).stateDir, path.join(dir, "other", "alice"));
});

test("a conflicting process variable is refused by name, without its value", () => {
  const file = writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN);
  rejects(() => loadFromFile(file, undefined, { THREADS_ACCESS_TOKEN: "some-other-token-value" }), /^THREADS_ACCESS_TOKEN is already set(?!.*some-other)/);
  rejects(() => loadFromFile(file, undefined, { THREADS_DAILY_REPLY_LIMIT: "5" }), /THREADS_DAILY_REPLY_LIMIT/);
  assert.equal(loadFromFile(file, undefined, { THREADS_ACCESS_TOKEN: ALICE_TOKEN }).envToken, ALICE_TOKEN);
});

test("values that Docker would read differently are refused in both modes", () => {
  for (const value of [`"${ALICE_TOKEN}"`, `'${ALICE_TOKEN}'`, `${ALICE_TOKEN} `, `${ALICE_TOKEN} # mine`]) {
    const file = writeEnv(tempDir(), "alice", ALICE.id, value);
    rejects(() => loadFromFile(file, undefined, {}), /THREADS_ACCESS_TOKEN must be a plain value/);
    rejects(() => loadFromProcess("/data", parseEnvFile(readFileSync(file, "utf8"))), /THREADS_ACCESS_TOKEN must be a plain value/);
  }
  assert.equal(parseEnvFile("\uFEFF# note\r\n\r\nTHREADS_ACCOUNT=a\r\n")["THREADS_ACCOUNT"], "a");
});

test("mistakes in the env file never print the line", () => {
  rejects(() => parseEnvFile(ALICE_TOKEN), /^line 1 of the env file is not KEY=VALUE/);
  rejects(() => parseEnvFile(`${ALICE_TOKEN.replaceAll("-", "_")}=x`), /^Unknown setting on line 1/);
  rejects(() => parseEnvFile("THREADS_ACOUNT=x"), /Unknown setting THREADS_ACOUNT/);
  rejects(() => parseEnvFile("THREADS_ACCOUNT=x\nTHREADS_ACCOUNT=y"), /set twice/);
  rejects(() => loadFromFile(path.join(tempDir(), ".env.none"), undefined, {}), /Cannot read/);
});

test("account names are safe folder names on every system", () => {
  for (const name of ["..", "a/b", "a\\b", "Alice", "con", "com1", "nul", "con.x", "com1.a.b", ".a", "a.", "a..b", ".", "a b", "-a", "a".repeat(33)]) {
    const values = parseEnvFile(readFileSync(writeEnv(tempDir(), "x", ALICE.id, ALICE_TOKEN), "utf8"));
    rejects(() => loadFromProcess("/data", { ...values, THREADS_ACCOUNT: name }), /THREADS_ACCOUNT/);
  }
});

test("optional settings are checked", () => {
  const load = (extra: Record<string, string>) => loadFromFile(writeEnv(tempDir(), "alice", ALICE.id, ALICE_TOKEN, extra), undefined, {});
  assert.equal(load({ THREADS_DAILY_REPLY_LIMIT: "" }).dailyReplyLimit, undefined);
  assert.equal(load({ THREADS_DAILY_REPLY_LIMIT: "5", THREADS_TIME_ZONE: "America/New_York" }).dailyReplyLimit, 5);
  rejects(() => load({ THREADS_DAILY_REPLY_LIMIT: "0" }), /DAILY_REPLY_LIMIT/);
  rejects(() => load({ THREADS_TIME_ZONE: "Mars/Base" }), /TIME_ZONE/);
});

test(".env.example is accepted once the placeholders are filled in", () => {
  const text = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  rejects(() => loadFromProcess("/data", parseEnvFile(text)), /does not look like a real value/);
  const filled = text.replaceAll(/=replace-with-.*/g, "=0123456789abcdef0123");
  assert.equal(loadFromProcess("/data", parseEnvFile(filled)).account, "example");
});

test("files other users can read are refused, and new state is private", { skip: !posix }, () => {
  const dir = tempDir();
  const file = writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN);
  chmodSync(file, 0o640);
  rejects(() => loadFromFile(file, undefined, {}), /accessible to other users/);
  chmodSync(file, 0o600);
  const config = loadFromFile(file, undefined, {});
  new Store(config).close();
  const db = path.join(config.stateDir, "state.db");
  assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.equal(statSync(config.stateDir).mode & 0o777, 0o700);
  assert.equal(statSync(path.dirname(config.stateDir)).mode & 0o777, 0o700);
  chmodSync(db, 0o644);
  rejects(() => new Store(config), /state\.db is accessible/);
  chmodSync(db, 0o600);
  chmodSync(config.stateDir, 0o755);
  rejects(() => new Store(config), /accessible to other users/);
});

test("a state folder belongs to one user ID", () => {
  const dir = tempDir();
  new Store(loadFromFile(writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN), undefined, {})).close();
  const other = loadFromFile(writeEnv(dir, "alice", BOB.id, ALICE_TOKEN), undefined, {});
  rejects(() => new Store(other), /different THREADS_USER_ID/);
});

test("an existing private data folder can be used", () => {
  const dir = tempDir();
  mkdirSync(path.join(dir, "data"), { mode: 0o700 });
  writeFileSync(path.join(dir, "data", "note"), "x");
  new Store(loadFromFile(writeEnv(dir, "alice", ALICE.id, ALICE_TOKEN), undefined, {})).close();
});
