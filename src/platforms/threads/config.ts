import path from "node:path";
import { badConfig } from "../../errors.ts";
import { isFilledIn } from "../../fields.ts";

export interface ThreadsConfig {
  profile: string;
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
export function readThreadsConfig(value: (key: string) => string, profile: string, profileDir: string): ThreadsConfig | undefined {
  const fields = {
    all: THREADS_KEYS, required: REQUIRED, numbers: ["THREADS_USER_ID", "THREADS_APP_ID"], secrets: ["THREADS_APP_SECRET", "THREADS_ACCESS_TOKEN"],
  };
  if (!isFilledIn("Threads", "THREADS_", value, fields)) return undefined;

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
    profile,
    userId: value("THREADS_USER_ID"),
    appId: value("THREADS_APP_ID"),
    appSecret: value("THREADS_APP_SECRET"),
    envToken: value("THREADS_ACCESS_TOKEN"),
    dailyReplyLimit: limit ? Number(limit) : undefined,
    timeZone,
    stateDir: path.join(profileDir, "threads"),
  };
}
