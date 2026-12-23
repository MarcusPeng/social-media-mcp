import { writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { loadFromFile } from "../../../src/config.ts";
import { Secrets } from "../../../src/errors.ts";
import { openFacebook } from "../../../src/platforms/facebook/tools.ts";
import { openThreads } from "../../../src/platforms/threads/tools.ts";
import { createServer } from "../../../src/server.ts";
import { type Result, tempDir } from "../threads/helpers.ts";
import { APP, FakeFacebook, PAGE, PAGE_TOKEN } from "./fake-facebook.ts";

export const FIELDS = {
  FACEBOOK_PAGE_ID: PAGE.id, FACEBOOK_APP_ID: APP.id, FACEBOOK_APP_SECRET: APP.secret, FACEBOOK_PAGE_ACCESS_TOKEN: PAGE_TOKEN,
};

/** An env file with Facebook only. For both platforms, give FIELDS to the writeEnv of Threads. */
export function writeEnv(dir: string, fields: Record<string, string> = {}): string {
  const file = path.join(dir, ".env.bakery");
  writeFileSync(file, Object.entries({ PROFILE_NAME: "bakery", ...FIELDS, ...fields }).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  return file;
}

/** The server as main.ts builds it, with every platform of the env file, in this process. */
export async function start(t: TestContext, clock: FakeFacebook["clock"], envFile: string) {
  const config = loadFromFile(envFile, undefined, {});
  const secrets = new Secrets();
  const threads = config.threads && openThreads(config.threads, secrets, clock);
  const facebook = config.facebook && openFacebook(config.facebook, secrets, clock);
  const server = createServer({ profile: config.profile, secrets, threads, facebook });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(far), client.connect(near)]);
  let open = true;
  const stop = async () => {
    if (!open) return;
    open = false;
    await client.close();
    threads?.store.close();
    facebook?.store.close();
  };
  t.after(stop);
  const outputs: string[] = [];
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    outputs.push(text);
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
  return { client, call, write, stop, outputs, facebook };
}

export async function setup(t: TestContext, options: Parameters<FakeFacebook["addToken"]>[2] = {}) {
  const fake = new FakeFacebook();
  t.after(fake.install());
  fake.addToken(PAGE_TOKEN, PAGE, options);
  const file = writeEnv(tempDir());
  return { fake, file, app: await start(t, fake.clock, file) };
}
