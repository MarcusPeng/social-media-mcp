import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { computerTimeZone, isTimeZone } from "./clock.ts";
import { badConfig, ToolError } from "./errors.ts";
import { isPlain, notPlain } from "./fields.ts";
import { FACEBOOK_KEYS, type FacebookConfig, readFacebookConfig } from "./platforms/facebook/config.ts";
import { readThreadsConfig, THREADS_KEYS, type ThreadsConfig } from "./platforms/threads/config.ts";
import { readXConfig, X_KEYS, type XConfig } from "./platforms/x/config.ts";

/** A platform that was meant to work but cannot. The others are served without it. */
export interface TurnedOff {
  platform: string;
  /** Names settings, never their values. */
  reason: string;
}

/** One profile, with the platforms that are filled in. */
export interface Config {
  profile: string;
  off: TurnedOff[];
  /** Names of the unknown settings in the env file. */
  ignored: string[];
  /** What must never leave the process, including the secrets of platforms that are turned off. */
  secrets: string[];
  threads: ThreadsConfig | undefined;
  facebook: FacebookConfig | undefined;
  x: XConfig | undefined;
}

const KNOWN: readonly string[] = ["PROFILE_NAME", ...THREADS_KEYS, ...FACEBOOK_KEYS, ...X_KEYS];
/** A setting that starts like a platform's but is unknown is probably misspelled. In any case, since `threads_` is meant too. */
const PLATFORM_KEY = /^(THREADS|FACEBOOK|X)_/i;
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

/** Same line rules as `docker run --env-file`: no quoting, no inline comments. Adds the names of settings it leaves out to `ignored`. */
export function parseEnvFile(text: string, ignored: string[] = []): Values {
  const values: Values = {};
  const seen = new Set<string>();
  for (const [index, raw] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    const line = raw.trimStart();
    if (line === "" || line.startsWith("#")) continue;
    const where = `line ${index + 1} of the env file`;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    // The line's content is never shown, since it may be a misplaced secret.
    if (!match) throw badConfig(`${where} is not KEY=VALUE.`);
    const key = match[1]!;
    if (OLD_NAMES.includes(key)) throw renamed(key);
    // A token that ends in "=" also looks like a setting, so only names in the usual form are shown.
    const name = PLATFORM_KEY.test(key) || /^[A-Z][A-Z0-9_]*$/.test(key) ? key : `the one on ${where}`;
    if (seen.has(key)) throw badConfig(`${name} is set twice in the env file.`);
    seen.add(key);
    if (KNOWN.includes(key) || (PLATFORM_KEY.test(key) && match[2])) values[key] = match[2]!;
    else ignored.push(name);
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
  const ignored: string[] = [];
  const values = parseEnvFile(text, ignored);
  // The names of X are short, so another program may use them too. They matter only if the profile has X.
  const checked = X_KEYS.some((key) => values[key]) ? KNOWN : KNOWN.filter((key) => !X_KEYS.includes(key));
  for (const key of checked) {
    if (env[key] !== undefined && env[key] !== (values[key] ?? "")) {
      throw badConfig(`${key} is already set in the process environment with a different value. Unset it and start again.`);
    }
  }
  return build(values, dataDir ?? path.join(path.dirname(full), "data"), ignored);
}

/** Container launch: values were passed in by `docker run --env-file`, among many others, so unknown ones are not reported. */
export function loadFromProcess(dataDir: string | undefined, env: Values = process.env): Config {
  if (!dataDir) throw badConfig("--env-from-process also needs --data.");
  return build(env, dataDir, []);
}

const ignoredNote = (ignored: string[]) => (ignored.length ? ` Unknown settings were ignored: ${ignored.join(", ")}.` : "");

/** For when nothing can be served. */
export const noPlatformLeft = (off: TurnedOff[], ignored: string[]) =>
  badConfig(`${off.map(({ reason }) => reason).join("\n")}\nNo usable platform is left.${ignoredNote(ignored)}`);

function build(values: Values, dataDir: string, ignored: string[]): Config {
  const value = (key: string): string => values[key] ?? "";
  for (const key of OLD_NAMES) if (values[key]) throw renamed(key);
  const profile = value("PROFILE_NAME");
  if (!profile) throw badConfig(`PROFILE_NAME is missing.${ignoredNote(ignored)}`);
  if (!isPlain(profile)) throw badConfig(notPlain("PROFILE_NAME"));
  if (!/^(?!.*\.\.)[a-z0-9]([a-z0-9._-]{0,30}[a-z0-9_-])?$/.test(profile) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/.test(profile)) {
    throw badConfig("PROFILE_NAME must be 1-32 lower-case letters, digits, dots, - or _, start with a letter or digit, not end with a dot or contain two in a row, and not be a reserved Windows name.");
  }
  const profileDir = path.join(path.resolve(dataDir), profile);
  const off: TurnedOff[] = [];
  const read = <T>(platform: string, prefix: string, from: (get: typeof value, name: string, dir: string) => T | undefined): T | undefined => {
    const problems: string[] = [];
    let config: T | undefined;
    try {
      config = from(value, profile, profileDir);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      problems.push(error.message);
    }
    for (const key of Object.keys(values)) {
      if (key.toUpperCase().startsWith(prefix) && values[key] && !KNOWN.includes(key)) problems.push(`Unknown setting ${key}.`);
    }
    if (!problems.length) return config;
    off.push({ platform, reason: problems.join(" ") });
    return undefined;
  };
  const threads = read("Threads", "THREADS_", readThreadsConfig);
  // The only time zone a profile can set today. It counts for all its platforms.
  const zone = value("THREADS_TIME_ZONE");
  const timeZone = zone && isTimeZone(zone) ? zone : computerTimeZone();
  const facebook = read("Facebook", "FACEBOOK_", (get, name, dir) => readFacebookConfig(get, name, dir, timeZone));
  const x = read("X", "X_", readXConfig);
  if (!threads && !facebook && !x) {
    if (off.length) throw noPlatformLeft(off, ignored);
    throw badConfig(`No platform is filled in. Fill in all required fields of at least one platform. Available: Threads, Facebook, X.${ignoredNote(ignored)}`);
  }
  const secrets = Object.keys(values).filter((key) => PLATFORM_KEY.test(key) && /SECRET|TOKEN/i.test(key))
    .map((key) => value(key).replace(/^["'`\s]+|["'`\s]+$/g, "")).filter((text) => text.length >= 16);
  return { profile, off, ignored, secrets, threads, facebook, x };
}
