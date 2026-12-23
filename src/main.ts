#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Clock } from "./platforms/threads/api.ts";
import { loadFromFile, loadFromProcess } from "./config.ts";
import { Secrets, ToolError } from "./errors.ts";
import { createServer } from "./server.ts";
import { Sessions } from "./platforms/threads/session.ts";
import { Store } from "./store.ts";

const USAGE = `Usage: threads-mcp [check | renew] --env <file> [--data <folder>]

  (no command)        serve this one account over stdio
  check               show account, token expiry and permissions
  renew               renew the token if it is due
  --env <file>        the env file of the account (required, there is no default)
  --data <folder>     where state is kept (default: data/ next to the env file)
  --env-from-process  for containers only: take the settings from the process
                      environment instead of a file. Needs --data.`;

const clock: Clock = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
const NEEDED = [
  "threads_basic", "threads_content_publish", "threads_manage_insights", "threads_manage_replies", "threads_read_replies",
];

async function main(secrets: Secrets): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      env: { type: "string" },
      data: { type: "string" },
      "env-from-process": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const command = positionals[0] ?? "serve";
  const fromProcess = values["env-from-process"] ?? false;
  if (positionals.length > 1 || !["serve", "check", "renew"].includes(command) || fromProcess === (values.env !== undefined)) {
    console.error(`An env file is required, for example --env .env.example-account\n\n${USAGE}`);
    return 64;
  }
  const config = fromProcess ? loadFromProcess(values.data) : loadFromFile(values.env!, values.data);
  secrets.add(config.appSecret);
  secrets.add(config.envToken);
  const store = new Store(config);
  const sessions = new Sessions(config, store, secrets, clock);

  if (command === "serve") {
    serveStdio(() => createServer({ config, store, secrets, sessions, clock }), {
      onerror: (error) => console.error(secrets.redact(`threads-mcp: ${error.message}`)),
    });
    console.error(`threads-mcp: serving account "${config.account}" (user ID ${config.userId})`);
    return 0;
  }

  const session = await sessions.open({ renew: command === "renew" });
  const { phase, renewAt } = sessions.status();
  const missing = NEEDED.filter((scope) => !session.scopes.includes(scope));
  const lines = [
    `account      ${config.account}`,
    `user         @${session.username} (${session.userId})`,
    `expires      ${new Date(session.expiresAt).toISOString()}`,
    `renewal      ${phase === "ready" ? `due ${new Date(renewAt).toISOString()}` : phase === "staged" ? "new token waiting for confirmation" : "PAUSED, last result unknown"}`,
    `permissions  ${session.scopes.join(", ")}`,
    ...(missing.length ? [`missing      ${missing.join(", ")}`] : []),
    `optional     threads_delete ${session.scopes.includes("threads_delete") ? "granted" : "not granted"} (only for delete_post)`,
    `state        ${config.stateDir}`,
    ...(session.warning ? [`warning      ${session.warning}`] : []),
  ];
  console.log(secrets.redact(lines.join("\n")));
  store.close();
  return session.warning ? 1 : 0;
}

const secrets = new Secrets();
try {
  process.exitCode = await main(secrets);
} catch (error) {
  const usage = (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
  const text = error instanceof ToolError ? `${error.code}: ${error.message}` : usage ? USAGE : `LOCAL_ERROR: ${(error as Error).message}`;
  console.error(secrets.redact(text));
  process.exitCode = 1;
}
