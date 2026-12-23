import * as z from "zod/v4";
import type { Clock } from "../../clock.ts";
import { ToolError } from "../../errors.ts";
import { isObject, type Json, type Params } from "../../meta.ts";
import { pick, queryHash, readCursor } from "../../paging.ts";
import { dataOf, invalid, request } from "./api.ts";
import type { Session } from "./session.ts";

export const id = z.string().regex(/^[0-9]{1,19}$/);

const seconds = z.int().min(1_288_834_975).max(4_102_444_800);
const page = {
  limit: z.int().min(5).max(100).optional().describe("Default 10. X bills every returned post"),
  include_media: z.boolean().optional().describe("Adds type, address and alt text of images and videos. X bills every one"),
  cursor: z.string().max(8192).optional().describe("From the previous result. Keep all other arguments the same."),
  since: seconds.optional().describe("Unix seconds"),
  until: seconds.optional().describe("Unix seconds"),
};

export const readSchemas = {
  get_account: z.strictObject({}),
  get_posts: z.strictObject({
    ...page,
    include_replies: z.boolean().optional().describe("Also the later parts of threads, which are replies"),
    include_reposts: z.boolean().optional(),
  }),
  get_post: z.strictObject({ post_id: id, include_media: page.include_media }),
  get_mentions: z.strictObject({ ...page, include_authors: z.boolean().optional().describe("Adds the name of each author. X bills every account") }),
};
type Args<K extends keyof typeof readSchemas> = z.infer<(typeof readSchemas)[K]>;

// The guides of X use these names. Its OpenAPI file says post.fields, referenced_posts and note_post, so both are understood in answers.
const FIELDS: Params = {
  "tweet.fields": "attachments,author_id,conversation_id,created_at,entities,in_reply_to_user_id,note_tweet,referenced_tweets",
};
interface Include {
  include_media?: boolean | undefined;
  include_authors?: boolean | undefined;
}
/** Whatever an expansion adds to the answer is billed, so nothing is expanded unless asked for. */
const expand = ({ include_media: media, include_authors: authors }: Include): Params => ({
  expansions: [...(media ? ["attachments.media_keys"] : []), ...(authors ? ["author_id"] : [])].join(",") || undefined,
  ...(media ? { "media.fields": "alt_text,type,url" } : {}),
  ...(authors ? { "user.fields": "name,username" } : {}),
});

const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const inside = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : undefined);

/** The text as a person sees it: complete, with the real addresses instead of t.co, and without the link that X adds for media. */
export function textOf(row: Json): string {
  const note = row["note_tweet"] ?? row["note_post"];
  const long = isObject(note) && typeof note["text"] === "string" ? note : undefined;
  const links = new Map(objects(inside((long ?? row)["entities"], "urls")).map((link) => [
    link["url"], link["media_key"] || /\/(photo|video)\/\d+$/.test(String(link["expanded_url"])) ? "" : link["expanded_url"],
  ]));
  return String((long ?? row)["text"] ?? "")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
    .replace(/https?:\/\/t\.co\/\w+/g, (short) => String(links.get(short) ?? short)).trim();
}

/** The posts this one refers to, by kind: replied_to, quoted or retweeted. */
const references = (row: Json): Json[] => objects(row["referenced_tweets"] ?? row["referenced_posts"]);
export const parentOf = (row: Json): string | undefined => references(row).find(({ type }) => type === "replied_to")?.["id"] as string | undefined;
const isRepost = (row: Json): boolean => references(row).some(({ type }) => type === "retweeted" || type === "reposted");
export const mediaOf = (row: Json): string[] => {
  const keys = inside(row["attachments"], "media_keys");
  return Array.isArray(keys) ? keys.map(String) : [];
};

/** One post in the form that tools return. `includes` holds the media and authors of the whole answer. */
export function shape(row: Json, includes: unknown): Json {
  const keys = mediaOf(row);
  const media = objects(inside(includes, "media")).filter((item) => keys.includes(String(item["media_key"]))).map((item) => pick(item, "type,url,alt_text"));
  const author = objects(inside(includes, "users")).find((user) => user["id"] === row["author_id"]);
  return {
    ...pick(row, "id,author_id"),
    ...(author ? { author: pick(author, "username,name") } : {}),
    text: textOf(row),
    ...pick(row, "created_at,conversation_id"),
    ...(references(row).length ? { references: references(row).map((item) => pick(item, "type,id")) } : {}),
    ...(keys.length ? { media_count: keys.length } : {}),
    ...(media.length ? { media } : {}),
    url: `https://x.com/i/web/status/${row["id"]}`,
  };
}

/** Reads a post and fails unless this account is its author. */
export async function readOwn(session: Session, postId: string, include: Include = {}): Promise<{ row: Json; post: Json; isRepost: boolean }> {
  const body = await request("GET", `tweets/${postId}`, session.authorization, { query: { ...FIELDS, ...expand(include) } });
  const row = dataOf(body);
  if (row["id"] !== postId) throw invalid("a different post");
  if (row["author_id"] !== session.userId) throw new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", "That post does not belong to this account.");
  return { row, post: shape(row, body["includes"]), isRepost: isRepost(row) };
}

const time = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
/** X refuses an end that is less than 10 seconds ago, and without one it answers up to now. */
const range = (since: number | undefined, until: number | undefined, clock: Clock): Params => ({
  start_time: since === undefined ? undefined : time(since),
  end_time: until === undefined || until > clock.now() - 30_000 ? undefined : time(until),
});

/** All posts that this account wrote in a short time, or undefined if the answer was not complete. */
export async function ownPostsBetween(session: Session, since: number, until: number, clock: Clock): Promise<Json[] | undefined> {
  const body = await request("GET", `users/${session.userId}/tweets`, session.authorization, {
    query: { ...FIELDS, ...range(since, until, clock), max_results: "100" },
  });
  if (inside(body["meta"], "next_token") || body["errors"]) return undefined;
  return objects(body["data"]).filter((row) => row["author_id"] === session.userId && !isRepost(row));
}

/** Reads exactly one page, because every returned post costs money. */
async function readPage(
  session: Session, path: string, params: Params,
  args: Include & { limit?: number | undefined; cursor?: string | undefined; since?: number | undefined; until?: number | undefined },
  clock: Clock, check: (row: Json) => void,
): Promise<Json> {
  const { cursor, ...filters } = args;
  const { limit = 10, since, until } = filters;
  const now = Math.floor(clock.now() / 1000);
  if ((since ?? 0) >= (until ?? now) || (until ?? now) > now) {
    throw new ToolError("INVALID_ARGUMENTS", "since must be before until, and until must not be in the future.");
  }
  const query = queryHash(session.userId, path, filters);
  const position = readCursor(cursor, query);
  const body = await request("GET", `users/${session.userId}/${path}`, session.authorization, {
    query: {
      ...FIELDS, ...expand(args), ...params, ...range(since && since * 1000, until && until * 1000, clock),
      max_results: String(limit), pagination_token: position["after"] ?? position["before"],
    },
  });
  if (!isObject(body["meta"])) throw invalid("no list");
  const { next_token: next, previous_token: previous } = body["meta"];
  const rows = objects(body["data"]);
  rows.forEach(check);
  return {
    data: rows.map((row) => shape(row, body["includes"])),
    count: rows.length,
    has_more: typeof next === "string",
    ...(typeof next === "string" ? { cursor: `after:${query}:${next}` } : {}),
    ...(typeof previous === "string" ? { previous_cursor: `before:${query}:${previous}` } : {}),
  };
}

export function getPosts(session: Session, args: Args<"get_posts">, clock: Clock): Promise<Json> {
  const exclude = [...(args.include_replies ? [] : ["replies"]), ...(args.include_reposts ? [] : ["retweets"])];
  return readPage(session, "tweets", { exclude: exclude.join(",") || undefined }, args, clock, (row) => {
    if (row["author_id"] !== session.userId) throw invalid("a post of another account");
  });
}

export const getMentions = (session: Session, args: Args<"get_mentions">, clock: Clock): Promise<Json> =>
  readPage(session, "mentions", {}, args, clock, () => undefined);
