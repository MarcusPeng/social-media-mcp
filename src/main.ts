#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { systemClock } from "./clock.ts";
import { loadFromFile, loadFromProcess } from "./config.ts";
import { Secrets, ToolError } from "./errors.ts";
import { checkThreads, openThreads } from "./platforms/threads/tools.ts";
import { createServer } from "./server.ts";

const USAGE = `Usage: social-media-mcp [check | renew] --env <file> [--data <folder>]

  (no command)        serve this one profile over stdio
  check               show each platform's account, token expiry and permissions
  renew               renew the tokens that are due
  --env <file>        the env file of the profile (required, there is no default)
  --data <folder>     where state is kept (default: data/ next to the env file)
  --env-from-process  for containers only: take the settings from the process
                      environment instead of a file. Needs --data.`;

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
    console.error(`An env file is required, for example --env .env.alice\n\n${USAGE}`);
    return 64;
  }
  const config = fromProcess ? loadFromProcess(values.data) : loadFromFile(values.env!, values.data);
  const { profile } = config;
  const threads = config.threads && openThreads(config.threads, secrets, systemClock);

  if (command === "serve") {
    serveStdio(() => createServer({ profile, secrets, threads }), {
      onerror: (error) => console.error(secrets.redact(`social-media-mcp: ${error.message}`)),
    });
    console.error(`social-media-mcp: serving "${profile}"${threads ? ` on Threads (user ID ${threads.config.userId})` : ""}`);
    return 0;
  }

  console.log(`profile      ${profile}`);
  if (!threads) return 0;
  const { lines, ok } = await checkThreads(threads, command === "renew");
  console.log(secrets.redact(`\n${lines.join("\n")}`));
  threads.store.close();
  return ok ? 0 : 1;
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
