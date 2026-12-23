#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { systemClock } from "./clock.ts";
import { loadFromFile, loadFromProcess, noPlatformLeft } from "./config.ts";
import { Secrets, ToolError } from "./errors.ts";
import { checkFacebook, openFacebook } from "./platforms/facebook/tools.ts";
import { checkThreads, openThreads } from "./platforms/threads/tools.ts";
import { createServer } from "./server.ts";

const USAGE = `Usage: social-media-mcp [check | renew] --env <file> [--data <folder>]

  (no command)        serve this one profile over stdio
  check               show each platform's account, token expiry and permissions
  renew               renew the Threads token if it is due, then show the same
                      (Facebook Page tokens are never renewed)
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
  const { profile, off, ignored } = config;
  for (const secret of config.secrets) secrets.add(secret);
  const open = <C, P>(platform: string, settings: C | undefined, work: (settings: C, secrets: Secrets, clock: typeof systemClock) => P): P | undefined => {
    if (!settings) return undefined;
    try {
      return work(settings, secrets, systemClock);
    } catch (error) {
      off.push({ platform, reason: `${platform} cannot use its state folder. ${(error as Error).message}` });
      return undefined;
    }
  };
  const threads = open("Threads", config.threads, openThreads);
  const facebook = open("Facebook", config.facebook, openFacebook);
  if (!threads && !facebook) throw noPlatformLeft(off, ignored);
  if (ignored.length) console.error(`social-media-mcp: warning: unknown settings were ignored: ${ignored.join(", ")}`);

  if (command === "serve") {
    serveStdio(() => createServer({ profile, secrets, threads, facebook, off }), {
      onerror: (error) => console.error(secrets.redact(`social-media-mcp: ${error.message}`)),
    });
    const platforms = [
      ...(threads ? [`Threads (user ID ${threads.config.userId})`] : []),
      ...(facebook ? [`Facebook (Page ID ${facebook.config.pageId})`] : []),
    ];
    console.error(`social-media-mcp: serving "${profile}" on ${platforms.join(" and ")}`);
    for (const { platform, reason } of off) {
      console.error(secrets.redact(`social-media-mcp: ERROR: ${platform} is turned off and its tools are missing. ${reason}`));
    }
    return 0;
  }

  console.log(`profile      ${profile}`);
  const checks = [
    ...(threads ? [{ name: "Threads", store: threads.store, check: () => checkThreads(threads, command === "renew") }] : []),
    ...(facebook ? [{ name: "Facebook", store: facebook.store, check: () => checkFacebook(facebook) }] : []),
  ];
  for (const { platform, reason } of off) console.error(secrets.redact(`\n${platform}\nERROR: turned off, its tools are missing. ${reason}`));
  let allOk = off.length === 0;
  for (const { name, store, check } of checks) {
    // A platform that does not work must not hide the state of the others.
    try {
      const { lines, ok } = await check();
      console.log(secrets.redact(`\n${lines.join("\n")}`));
      allOk &&= ok;
    } catch (error) {
      if (checks.length + off.length === 1) throw error;
      console.error(secrets.redact(`\n${name}\n${describe(error)}`));
      allOk = false;
    }
    store.close();
  }
  return allOk ? 0 : 1;
}

const describe = (error: unknown) =>
  error instanceof ToolError ? `${error.code}: ${error.message}` : `LOCAL_ERROR: ${(error as Error).message}`;

const secrets = new Secrets();
try {
  process.exitCode = await main(secrets);
} catch (error) {
  const usage = (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
  console.error(secrets.redact(usage ? USAGE : describe(error)));
  process.exitCode = 1;
}
