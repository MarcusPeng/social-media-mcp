import { ToolError } from "./errors.ts";
import { isObject, type Json, type Params } from "./meta.ts";
import { sha256 } from "./write.ts";

/** Copies the named fields and drops nested paging blocks, which contain the token. */
export function pick(row: Json, fields: string): Json {
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "paging").map(([key, inner]) => [key, clean(inner)]));
  };
  return Object.fromEntries(fields.split(",").filter((key) => row[key] !== undefined).map((key) => [key, clean(row[key])]));
}

export function pagingOf(body: Json): { links: Json; cursors: Json } {
  const links = isObject(body["paging"]) ? body["paging"] : {};
  return { links, cursors: isObject(links["cursors"]) ? links["cursors"] : {} };
}

/** Cursors carry the direction and a hash of account and filters, so they cannot be used on another query. */
export const queryHash = (owner: string, path: string, filters: Json) =>
  sha256(JSON.stringify([owner, path, Object.entries(filters).sort()])).slice(0, 16);

export function readCursor(cursor: string | undefined, query: string): Params {
  if (!cursor) return {};
  const [, direction, hash, value] = /^(after|before):([0-9a-f]{16}):(.+)$/s.exec(cursor) ?? [];
  if (!direction || hash !== query) {
    throw new ToolError("CURSOR_EXPIRED_OR_QUERY_CHANGED", "This cursor belongs to a different query. Start again without it.");
  }
  return { [direction]: value };
}
