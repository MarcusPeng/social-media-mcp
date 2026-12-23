import path from "node:path";
import { isFilledIn } from "../../fields.ts";

export interface FacebookConfig {
  profile: string;
  pageId: string;
  appId: string;
  appSecret: string;
  pageToken: string;
  stateDir: string;
}

export const FACEBOOK_KEYS = ["FACEBOOK_PAGE_ID", "FACEBOOK_APP_ID", "FACEBOOK_APP_SECRET", "FACEBOOK_PAGE_ACCESS_TOKEN"];

/** Undefined if no Facebook field is filled in. `value` returns a field's text, or "" if it is empty. */
export function readFacebookConfig(value: (key: string) => string, profile: string, profileDir: string): FacebookConfig | undefined {
  const fields = {
    all: FACEBOOK_KEYS, required: FACEBOOK_KEYS, numbers: ["FACEBOOK_PAGE_ID", "FACEBOOK_APP_ID"], secrets: ["FACEBOOK_APP_SECRET", "FACEBOOK_PAGE_ACCESS_TOKEN"],
  };
  if (!isFilledIn("Facebook", "FACEBOOK_", value, fields)) return undefined;
  return {
    profile,
    pageId: value("FACEBOOK_PAGE_ID"),
    appId: value("FACEBOOK_APP_ID"),
    appSecret: value("FACEBOOK_APP_SECRET"),
    pageToken: value("FACEBOOK_PAGE_ACCESS_TOKEN"),
    stateDir: path.join(profileDir, "facebook"),
  };
}
