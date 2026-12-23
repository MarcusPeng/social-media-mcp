import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { loadFromFile } from "../../../src/config.ts";
import { Secrets } from "../../../src/errors.ts";
import { openStore } from "../../../src/platforms/x/login.ts";
import type { Login } from "../../../src/platforms/x/session.ts";
import { openX } from "../../../src/platforms/x/tools.ts";
import { createServer } from "../../../src/server.ts";
import { type Result, tempDir } from "../threads/helpers.ts";
import { CLIENT_ID, DANA, FakeX } from "./fake-x.ts";

export const FIELDS = { X_USER_ID: DANA.id, X_CLIENT_ID: CLIENT_ID };

export function writeEnv(dir: string, fields: Record<string, string> = {}): string {
  const file = path.join(dir, ".env.dana");
  writeFileSync(file, Object.entries({ PROFILE_NAME: "dana", ...FIELDS, ...fields }).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  return file;
}

export const configOf = (file: string) => loadFromFile(file, undefined, {}).x!;

/** Stores a login as the login command would. `change` replaces some of its fields. */
export function logIn(fake: FakeX, file: string, change: Partial<Login> = {}): Login {
  const issued = fake.issue();
  const login: Login = {
    phase: "ready", clientId: CLIENT_ID, accessToken: issued.access_token, refreshToken: issued.refresh_token, scopes: issued.scope.split(" "),
    expiresAt: fake.now + 7_200_000, loggedInAt: fake.now, refreshedAt: fake.now, ...change,
  };
  const store = openStore(configOf(file));
  store.saveToken<Login>(login);
  store.close();
  return login;
}

/** The server as main.ts builds it, in this process, with the fake clock and an MCP client. */
export async function start(t: TestContext, fake: FakeX, envFile: string) {
  const secrets = new Secrets();
  const x = openX(configOf(envFile), secrets, fake.clock);
  const server = createServer({ profile: "dana", secrets, threads: undefined, x });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(far), client.connect(near)]);
  let open = true;
  const stop = async () => {
    if (!open) return;
    open = false;
    await client.close();
    x.store.close();
  };
  t.after(stop);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    for (const token of [...fake.tokens.keys(), ...fake.refreshTokens.keys()]) assert.ok(!text.includes(token), "a token left the server");
    let body: Record<string, any> = {};
    try {
      body = JSON.parse(text);
    } catch {} // schema errors from the SDK are plain text
    return { isError: result.isError === true, body, text };
  };
  /** Preview, then execute with the returned preview_id. */
  const write = async (name: string, args: Record<string, unknown>): Promise<Result> => {
    const preview = await call(name, args);
    if (preview.isError) return preview;
    return call(name, { ...args, mode: "execute", preview_id: preview.body["preview_id"] });
  };
  return { client, call, write, stop, store: x.store };
}

export async function setup(t: TestContext) {
  const fake = new FakeX();
  t.after(fake.install());
  const file = writeEnv(tempDir());
  logIn(fake, file);
  return { fake, file, app: await start(t, fake, file) };
}
