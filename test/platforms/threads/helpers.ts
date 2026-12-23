import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { loadFromFile } from "../../../src/config.ts";
import { Secrets } from "../../../src/errors.ts";
import { createServer } from "../../../src/server.ts";
import { Sessions } from "../../../src/platforms/threads/session.ts";
import { Store } from "../../../src/store.ts";
import { APP, type FakeThreads, type FakeUser } from "./fake-threads.ts";

export const ALICE: FakeUser = { id: "30000000000000017", username: "alice.example" };
export const BOB: FakeUser = { id: "30000000000000019", username: "bob.example" };
export const ALICE_TOKEN = "fake-alice-token-000000000001";
export const BOB_TOKEN = "fake-bob-token-00000000000002";

const dirs: string[] = [];
// At exit, because Windows cannot delete files that a test still has open.
process.on("exit", () => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {} // a leftover temp folder is not a test failure
  }
});

export function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "threads-mcp-test-"));
  dirs.push(dir);
  return dir;
}

export function writeEnv(dir: string, account: string, userId: string, token: string, extra: Record<string, string> = {}): string {
  const file = path.join(dir, `.env.${account}`);
  const values = {
    THREADS_ACCOUNT: account, THREADS_USER_ID: userId, THREADS_APP_ID: APP.id, THREADS_APP_SECRET: APP.secret,
    THREADS_ACCESS_TOKEN: token, ...extra,
  };
  writeFileSync(file, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  return file;
}

export interface Result {
  isError: boolean;
  body: Record<string, any>;
  text: string;
}

/** The server as main.ts builds it, in this process, with the fake clock and an MCP client. */
export async function start(t: TestContext, fake: FakeThreads, envFile: string) {
  const config = loadFromFile(envFile, undefined, {});
  const secrets = new Secrets();
  const store = new Store(config);
  const sessions = new Sessions(config, store, secrets, fake.clock);
  const server = createServer({ config, store, secrets, sessions, clock: fake.clock });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(far), client.connect(near)]);
  let open = true;
  const stop = async () => {
    if (!open) return;
    open = false;
    await client.close();
    store.close();
  };
  t.after(stop);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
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
  return { client, call, write, store, sessions, stop, config };
}
