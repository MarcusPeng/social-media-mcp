import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadFromFile, loadFromProcess } from "../../../src/config.ts";
import { ALICE, ALICE_TOKEN, tempDir, writeEnv as writeThreadsEnv } from "../threads/helpers.ts";
import { CLIENT_ID, DANA } from "./fake-x.ts";
import { FIELDS, writeEnv } from "./helpers.ts";

const load = (fields: Record<string, string>) => loadFromProcess("/data", { PROFILE_NAME: "dana", ...FIELDS, ...fields });

test("the secret is optional, and mistakes are named without their values", () => {
  assert.deepEqual(load({}).x, { profile: "dana", userId: DANA.id, clientId: CLIENT_ID, clientSecret: undefined, stateDir: path.resolve("/data/dana/x") });
  assert.equal(load({ X_CLIENT_SECRET: "fake-x-client-secret-01" }).x!.clientSecret, "fake-x-client-secret-01");
  assert.deepEqual(load({ X_CLIENT_SECRET: "fake-x-client-secret-01" }).secrets, ["fake-x-client-secret-01"]);
  assert.throws(() => load({ X_CLIENT_ID: "" }), /Missing: X_CLIENT_ID\. To leave X out, empty all X_ fields/);
  assert.throws(() => load({ X_CLIENT_ID: "12345678901234567890" }), /not the numeric app ID/);
  assert.throws(() => load({ X_USER_ID: "@dana" }), /X_USER_ID must be a number/);
  assert.throws(() => load({ X_CLIENT_SECRET: "short" }), /X_CLIENT_SECRET does not look like/);
  assert.throws(() => load({ X_ACCESS_TOKEN: "x" }), /Unknown setting X_ACCESS_TOKEN/);
});

test("exported X settings matter only to a profile with X", () => {
  const dir = tempDir();
  const env = { X_CLIENT_ID: "exported-by-another-program" };
  const config = loadFromFile(writeThreadsEnv(dir, "alice", ALICE.id, ALICE_TOKEN), undefined, env);
  assert.deepEqual([config.x, config.off, config.ignored, config.secrets.length], [undefined, [], [], 2]);
  assert.throws(() => loadFromFile(writeEnv(dir), undefined, env), /X_CLIENT_ID is already set/);
  assert.equal(existsSync(path.join(dir, "data")), false);
});
