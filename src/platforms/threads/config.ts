import path from "node:path";
import { badConfig } from "../../errors.ts";

export interface ThreadsConfig {
  /** The persona's label. */
  account: string;
  userId: string;
  appId: string;
  appSecret: string;
  envToken: string;
  dailyReplyLimit: number | undefined;
  timeZone: string;
  stateDir: string;
}

const REQUIRED = ["THREADS_USER_ID", "THREADS_APP_ID", "THREADS_APP_SECRET", "THREADS_ACCESS_TOKEN"];
export const THREADS_KEYS = [...REQUIRED, "THREADS_DAILY_REPLY_LIMIT", "THREADS_TIME_ZONE"];

/** Undefined if no Threads field is filled in. `value` returns a field's text, or "" if it is empty. */
export function readThreadsConfig(value: (key: string) => string, account: string, accountDir: string): ThreadsConfig | undefined {
  if (!THREADS_KEYS.some(value)) return undefined;
  const missing = REQUIRED.filter((key) => !value(key));
  if (missing.length) throw badConfig(`Threads is only partly filled in. Missing: ${missing.join(", ")}. To leave Threads out, empty all THREADS_ fields.`);

  for (const key of ["THREADS_USER_ID", "THREADS_APP_ID"]) {
    if (!/^[1-9][0-9]{0,24}$/.test(value(key))) throw badConfig(`${key} must be a number.`);
  }
  // The lower bounds also keep redaction from matching ordinary words.
  for (const key of ["THREADS_APP_SECRET", "THREADS_ACCESS_TOKEN"]) {
    if (!/^[^\s"'\\|]{16,}$/.test(value(key)) || value(key).startsWith("replace-with-")) {
      throw badConfig(`${key} does not look like a real value.`);
    }
  }

  const limit = value("THREADS_DAILY_REPLY_LIMIT");
  if (limit && !/^[1-9][0-9]{0,3}$/.test(limit)) {
    throw badConfig("THREADS_DAILY_REPLY_LIMIT must be a whole number from 1 to 9999, or empty.");
  }
  const timeZone = value("THREADS_TIME_ZONE") || "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  } catch {
    throw badConfig("THREADS_TIME_ZONE must be an IANA name such as Europe/Paris.");
  }
  return {
    account,
    userId: value("THREADS_USER_ID"),
    appId: value("THREADS_APP_ID"),
    appSecret: value("THREADS_APP_SECRET"),
    envToken: value("THREADS_ACCESS_TOKEN"),
    dailyReplyLimit: limit ? Number(limit) : undefined,
    timeZone,
    stateDir: path.join(accountDir, "threads"),
  };
}
