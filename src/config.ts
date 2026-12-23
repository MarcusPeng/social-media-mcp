import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ToolError } from "./errors.ts";

export interface Config {
  account: string;
  userId: string;
  appId: string;
  appSecret: string;
  envToken: string;
  dailyReplyLimit: number | undefined;
  timeZone: string;
  stateDir: string;
}

const REQUIRED = [
  "THREADS_ACCOUNT",
  "THREADS_USER_ID",
  "THREADS_APP_ID",
  "THREADS_APP_SECRET",
  "THREADS_ACCESS_TOKEN",
] as const;
const OPTIONAL = ["THREADS_DAILY_REPLY_LIMIT", "THREADS_TIME_ZONE"] as const;
const KNOWN: readonly string[] = [...REQUIRED, ...OPTIONAL];

type Values = Record<string, string | undefined>;

const bad = (message: string) => new ToolError("INVALID_CONFIGURATION", message);

/** On macOS and Linux, refuse a file or folder that group or others can access. */
export function assertPrivate(target: string): void {
  if (process.platform === "win32") return;
  // Another process can remove SQLite's temporary journal at any moment.
  const info = statSync(target, { throwIfNoEntry: false });
  if (info && info.mode & 0o077) {
    const mode = info.isDirectory() ? "700" : "600";
    throw bad(`${target} is accessible to other users. Run: chmod ${mode} "${target}"`);
  }
}

/** Same line rules as `docker run --env-file`: no quoting, no inline comments. */
export function parseEnvFile(text: string): Values {
  const values: Values = {};
  for (const [index, raw] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    const line = raw.trimStart();
    if (line === "" || line.startsWith("#")) continue;
    const where = `line ${index + 1} of the env file`;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    // The line's content is never shown, since it may be a misplaced secret.
    if (!match) throw bad(`${where} is not KEY=VALUE.`);
    const key = match[1]!;
    if (!KNOWN.includes(key)) {
      throw bad(key.startsWith("THREADS_") ? `Unknown setting ${key}.` : `Unknown setting on ${where}.`);
    }
    if (key in values) throw bad(`${key} is set twice in the env file.`);
    values[key] = match[2]!;
  }
  return values;
}

/** Direct launch: the file is the only source, and a different exported value is an error. */
export function loadFromFile(file: string, dataDir: string | undefined, env: Values = process.env): Config {
  const full = path.resolve(file);
  let text: string;
  try {
    assertPrivate(full);
    text = readFileSync(full, "utf8");
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw bad(`Cannot read the env file ${full}.`);
  }
  const values = parseEnvFile(text);
  for (const key of KNOWN) {
    if (env[key] !== undefined && env[key] !== (values[key] ?? "")) {
      throw bad(`${key} is already set in the process environment with a different value. Unset it and start again.`);
    }
  }
  return build(values, dataDir ?? path.join(path.dirname(full), "data"));
}

/** Container launch: values were passed in by `docker run --env-file`. */
export function loadFromProcess(dataDir: string | undefined, env: Values = process.env): Config {
  if (!dataDir) throw bad("--env-from-process also needs --data.");
  return build(env, dataDir);
}

function build(values: Values, dataDir: string): Config {
  const value = (key: string): string => {
    const text = values[key] ?? "";
    if (text !== text.trim() || /^["'`]|["'`]$|\s#/.test(text)) {
      throw bad(`${key} must be a plain value without quotes, surrounding spaces or a trailing comment.`);
    }
    return text;
  };
  for (const key of REQUIRED) if (!value(key)) throw bad(`${key} is missing.`);

  const account = value("THREADS_ACCOUNT");
  if (!/^(?!.*\.\.)[a-z0-9]([a-z0-9._-]{0,30}[a-z0-9_-])?$/.test(account) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/.test(account)) {
    throw bad("THREADS_ACCOUNT must be 1-32 lower-case letters, digits, dots, - or _, start with a letter or digit, not end with a dot or contain two in a row, and not be a reserved Windows name.");
  }
  for (const key of ["THREADS_USER_ID", "THREADS_APP_ID"]) {
    if (!/^[1-9][0-9]{0,24}$/.test(value(key))) throw bad(`${key} must be a number.`);
  }
  // The lower bounds also keep redaction from matching ordinary words.
  for (const key of ["THREADS_APP_SECRET", "THREADS_ACCESS_TOKEN"]) {
    if (!/^[^\s"'\\|]{16,}$/.test(value(key)) || value(key).startsWith("replace-with-")) {
      throw bad(`${key} does not look like a real value.`);
    }
  }

  const limit = value("THREADS_DAILY_REPLY_LIMIT");
  if (limit && !/^[1-9][0-9]{0,3}$/.test(limit)) {
    throw bad("THREADS_DAILY_REPLY_LIMIT must be a whole number from 1 to 9999, or empty.");
  }
  const timeZone = value("THREADS_TIME_ZONE") || "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  } catch {
    throw bad("THREADS_TIME_ZONE must be an IANA name such as Europe/Paris.");
  }
  return {
    account,
    userId: value("THREADS_USER_ID"),
    appId: value("THREADS_APP_ID"),
    appSecret: value("THREADS_APP_SECRET"),
    envToken: value("THREADS_ACCESS_TOKEN"),
    dailyReplyLimit: limit ? Number(limit) : undefined,
    timeZone,
    stateDir: path.join(path.resolve(dataDir), account),
  };
}
