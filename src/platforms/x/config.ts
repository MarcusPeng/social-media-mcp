import path from "node:path";
import { checkFields, isPlain, refuse } from "../../fields.ts";

export interface XConfig {
  profile: string;
  userId: string;
  clientId: string;
  /** Only confidential apps have one. */
  clientSecret: string | undefined;
  stateDir: string;
}

const REQUIRED = ["X_USER_ID", "X_CLIENT_ID"];
export const X_KEYS = [...REQUIRED, "X_CLIENT_SECRET"];

/** Undefined if no X field is filled in. `value` returns a field's text, or "" if it is empty. */
export function readXConfig(value: (key: string) => string, profile: string, profileDir: string): XConfig | undefined {
  const problems = checkFields("X", "X_", value, { all: X_KEYS, required: REQUIRED, numbers: ["X_USER_ID"], secrets: ["X_CLIENT_SECRET"] });
  if (!problems) return undefined;
  const clientId = value("X_CLIENT_ID");
  if (clientId && isPlain(clientId) && (!/^[A-Za-z0-9_-]{16,}$/.test(clientId) || /^[0-9]+$/.test(clientId))) {
    problems.push("X_CLIENT_ID must be the OAuth 2.0 Client ID, which is a long text and not the numeric app ID.");
  }
  refuse(problems);
  return { profile, userId: value("X_USER_ID"), clientId, clientSecret: value("X_CLIENT_SECRET") || undefined, stateDir: path.join(profileDir, "x") };
}
