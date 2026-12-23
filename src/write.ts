import { createHash } from "node:crypto";
import * as z from "zod/v4";
import { ToolError } from "./errors.ts";
import { isObject } from "./meta.ts";

/** What every writing tool takes besides its content. */
export const control = {
  mode: z.enum(["preview", "execute"]).optional().describe("Default preview, which sends nothing"),
  preview_id: z.string().max(64).optional().describe("For execute: the preview_id returned for these exact arguments"),
};

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Says in every preview for whom something would be done, in the same fields on every platform. The profile is added to every answer. */
export const accountFields = (platform: string, name: string, id: string) => ({ platform, account: { name, id } });

/** JSON with sorted keys, so argument order does not change a hash. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    isObject(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner);
}

/** For comparing texts regardless of case, spacing and character variants. */
export const normalized = (text: string) => text.normalize("NFKC").toLowerCase().trim().split(/\s+/).join(" ");

const invalid = (message: string) => new ToolError("INVALID_ARGUMENTS", message);

// Characters that make text display in a different order from how it is stored.
const BIDI_CONTROL = /[\u202A-\u202E\u2066-\u2069]/;

/** What is shown in a preview must read the way it will be published. */
export function checkReadable(content: string): void {
  if (BIDI_CONTROL.test(content)) throw invalid("The content contains invisible text-direction characters.");
}

const PRIVATE_HOST = /\.(local|localhost|internal|test|invalid|home|arpa|lan|onion)$/i;

export function checkMedia(url: string): void {
  const match = /^https:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,63})\/[A-Za-z0-9._~%/-]+$/.exec(url);
  if (!match || PRIVATE_HOST.test(match[1]!) || url.includes("..")) {
    throw invalid("Each media URL must be a public HTTPS address without query, fragment, credentials or port.");
  }
}

export function checkLink(link: string): void {
  const url = URL.canParse(link) ? new URL(link) : undefined;
  if (url?.protocol !== "https:" || !url.hostname.includes(".") || url.username || url.password || url.port) {
    throw invalid("A link attachment must be a plain HTTPS URL.");
  }
}
