import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { badConfig, ToolError } from "./errors.ts";
import { FACEBOOK_KEYS, type FacebookConfig, readFacebookConfig } from "./platforms/facebook/config.ts";
import { readThreadsConfig, THREADS_KEYS, type ThreadsConfig } from "./platforms/threads/config.ts";

/** One profile, with the platforms that are filled in. */
export interface Config {
  profile: string;
  threads: ThreadsConfig | undefined;
  facebook: FacebookConfig | undefined;
}

const KNOWN: readonly string[] = ["PROFILE_NAME", ...THREADS_KEYS, ...FACEBOOK_KEYS];
/** Earlier names of PROFILE_NAME. */
const OLD_NAMES = ["THREADS_ACCOUNT", "SOCIAL_ACCOUNT"];
const renamed = (key: string) => badConfig(`${key} is now called PROFILE_NAME. Rename it to PROFILE_NAME and keep its value.`);

type Values = Record<string, string | undefined>;

/** On macOS and Linux, refuse a file or folder that group or others can access. */
export function assertPrivate(target: string): void {
  if (process.platform === "win32") return;
  // Another process can remove SQLite's temporary journal at any moment.
  const info = statSync(target, { throwIfNoEntry: false });
  if (info && info.mode & 0o077) {
    const mode = info.isDirectory() ? "700" : "600";
    throw badConfig(`${target} is accessible to other users. Run: chmod ${mode} "${target}"`);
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
    if (!match) throw badConfig(`${where} is not KEY=VALUE.`);
    const key = match[1]!;
    if (OLD_NAMES.includes(key)) throw renamed(key);
    if (!KNOWN.includes(key)) {
      throw badConfig(/^(PROFILE|THREADS|FACEBOOK)_/.test(key) ? `Unknown setting ${key}.` : `Unknown setting on ${where}.`);
    }
    if (key in values) throw badConfig(`${key} is set twice in the env file.`);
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
    throw badConfig(`Cannot read the env file ${full}.`);
  }
  const values = parseEnvFile(text);
  for (const key of KNOWN) {
    if (env[key] !== undefined && env[key] !== (values[key] ?? "")) {
      throw badConfig(`${key} is already set in the process environment with a different value. Unset it and start again.`);
    }
  }
  return build(values, dataDir ?? path.join(path.dirname(full), "data"));
}

/** Container launch: values were passed in by `docker run --env-file`. */
export function loadFromProcess(dataDir: string | undefined, env: Values = process.env): Config {
  if (!dataDir) throw badConfig("--env-from-process also needs --data.");
  return build(env, dataDir);
}

function build(values: Values, dataDir: string): Config {
  const value = (key: string): string => {
    const text = values[key] ?? "";
    if (text !== text.trim() || /^["'`]|["'`]$|\s#/.test(text)) {
      throw badConfig(`${key} must be a plain value without quotes, surrounding spaces or a trailing comment.`);
    }
    return text;
  };
  for (const key of OLD_NAMES) if (values[key]) throw renamed(key);
  const profile = value("PROFILE_NAME");
  if (!profile) throw badConfig("PROFILE_NAME is missing.");
  if (!/^(?!.*\.\.)[a-z0-9]([a-z0-9._-]{0,30}[a-z0-9_-])?$/.test(profile) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/.test(profile)) {
    throw badConfig("PROFILE_NAME must be 1-32 lower-case letters, digits, dots, - or _, start with a letter or digit, not end with a dot or contain two in a row, and not be a reserved Windows name.");
  }
  const profileDir = path.join(path.resolve(dataDir), profile);
  const threads = readThreadsConfig(value, profile, profileDir);
  const facebook = readFacebookConfig(value, profile, profileDir);
  if (!threads && !facebook) throw badConfig("No platform is filled in. Fill in all required fields of at least one platform. Available: Threads, Facebook.");
  return { profile, threads, facebook };
}
