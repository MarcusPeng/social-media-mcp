import * as z from "zod/v4";
import type { Clock } from "../../clock.ts";
import { graph, idOf, isObject, type Json, type Params, refOf, rowsOf } from "./api.ts";
import { ApiError, ToolError } from "../../errors.ts";
import { id, normalized } from "./post.ts";
import { requireScopes, type Session, sha256 } from "./session.ts";

const BASIC = "id,username,media_type,permalink,text,timestamp,has_replies,is_quote_post,media_product_type,media_url,shortcode,thumbnail_url,children,quoted_post,reposted_post,gif_url";
const POSTS = `${BASIC},owner,alt_text,link_attachment_url,reply_audience,poll_attachment,topic_tag,is_spoiler_media,text_entities,text_attachment,allowlisted_country_codes,ghost_post_status,ghost_post_expiration_timestamp,is_verified,profile_picture_url`;
const SINGLE = `${POSTS},is_reply,is_reply_owned_by_me,root_post,replied_to,hide_status`;
export const REPLIES = `${BASIC},root_post,replied_to,is_reply,is_reply_owned_by_me,reply_audience,topic_tag,is_verified,profile_picture_url,hide_status,poll_attachment`;
const PROFILE = "id,username,name,threads_biography,is_verified,threads_profile_picture_url,is_eligible_for_geo_gating";
const EARLIEST_INSIGHTS = 1_712_991_600;

const seconds = z.int().min(1_688_540_400).max(4_102_444_800);
const page = {
  limit: z.int().min(1).max(100).optional().describe("Default 25"),
  cursor: z.string().max(8192).optional().describe("From the previous result. Keep all other arguments the same."),
};
const range = { since: seconds.optional().describe("Unix seconds"), until: seconds.optional().describe("Unix seconds") };
const POST_METRICS = ["views", "likes", "replies", "reposts", "quotes", "shares"] as const;
const ACCOUNT_METRICS = ["views", "likes", "replies", "reposts", "quotes", "clicks", "followers_count", "follower_demographics"] as const;

export const readSchemas = {
  get_profile: z.strictObject({}),
  get_posts: z.strictObject({
    ...page,
    ...range,
    search: z.string().min(1).max(500).optional().describe("Keeps posts of this page that contain the text"),
    include_reposts: z.boolean().optional(),
  }),
  get_post: z.strictObject({ post_id: id }),
  get_replies: z.strictObject({
    post_id: id,
    ...page,
    reverse: z.boolean().optional(),
    scope: z.enum(["replies", "conversation", "pending_replies"]).optional().describe("Default replies (top level)"),
    approval_status: z.enum(["pending", "ignored"]).optional().describe("Only with scope=pending_replies. Default both"),
  }),
  get_my_replies: z.strictObject({ ...page, ...range }),
  get_publishing_limits: z.strictObject({ kind: z.enum(["posts", "replies", "deletes", "all"]).optional().describe("Default all") }),
  get_trending_topics: z.strictObject({ country_code: z.enum(["BR", "JP", "TW", "US", "VN"]) }),
  get_post_insights: z.strictObject({ post_id: id, metrics: z.array(z.enum(POST_METRICS)).min(1).max(6).optional() }),
  get_account_insights: z.strictObject({
    ...range,
    metrics: z.array(z.enum(ACCOUNT_METRICS)).min(1).max(8).optional(),
    breakdown: z.enum(["country", "city", "age", "gender"]).optional(),
  }),
};

type Args<K extends keyof typeof readSchemas> = z.infer<(typeof readSchemas)[K]>;

const invalid = (message: string) => new ToolError("INVALID_ARGUMENTS", message);

/** Copies the named fields and drops nested paging blocks, which contain the token. */
function pick(row: Json, fields: string): Json {
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "paging").map(([key, inner]) => [key, clean(inner)]));
  };
  return Object.fromEntries(fields.split(",").filter((key) => row[key] !== undefined).map((key) => [key, clean(row[key])]));
}

function timeParams(args: { since?: number | undefined; until?: number | undefined }, clock: Clock): Params {
  const now = Math.floor(clock.now() / 1000);
  if ((args.since ?? 0) >= (args.until ?? now) || (args.until ?? now) > now) {
    throw invalid("since must be before until, and until must not be in the future.");
  }
  return { since: args.since?.toString(), until: args.until?.toString() };
}

/** Fails unless the row is a post of this account. Meta names no owner for replies and marks the account's own instead. */
export function own(row: Json, session: Session): Json {
  const owner = refOf(row["owner"]);
  const mine = owner === undefined ? row["is_reply"] === true && row["is_reply_owned_by_me"] === true : owner === session.userId;
  if (!mine || row["username"] !== session.username) {
    throw new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", "That post does not belong to this account.");
  }
  const post = pick(row, SINGLE);
  if (typeof row["text"] === "string") post["text_fingerprint"] = sha256(normalized(row["text"]));
  return post;
}

/** Reads one post of anybody. Callers check whose it is. */
export async function readPost(session: Session, postId: string): Promise<Json> {
  const row = await graph("GET", postId, { fields: SINGLE }, session.token);
  if (idOf(row["id"]) !== postId) throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads returned a different post.", false);
  return row;
}

/** Reads a post or reply that this account wrote itself. `action` completes the message, as in "can be deleted". */
export async function readOwnItem(session: Session, postId: string, action: string): Promise<Json> {
  const row = await readPost(session, postId);
  if (row["reposted_post"] !== undefined || row["media_type"] === "REPOST_FACADE") {
    throw new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", `That is a repost. Only this account's own posts and replies can be ${action}.`);
  }
  return own(row, session);
}

export const getOwnPost = async (session: Session, postId: string): Promise<Json> => own(await readPost(session, postId), session);

export async function getProfile(session: Session): Promise<Json> {
  const profile = pick(await graph("GET", "me", { fields: PROFILE }, session.token), PROFILE);
  return {
    ...profile,
    token_expires_at: new Date(session.expiresAt).toISOString(),
    ...(session.warning ? { token_warning: session.warning } : {}),
  };
}

/**
 * Looks for one item in a list, page by page. Returns false only if the list was read to its end without it,
 * and undefined if the end was not reached.
 */
export async function findInList(session: Session, path: string, params: Params, itemId: string): Promise<Json | false | undefined> {
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const body = await graph("GET", path, { ...params, limit: "100", after }, session.token);
    const rows = rowsOf(body);
    const found = rows.find((row) => idOf(row["id"]) === itemId);
    if (found) return found;
    const next = pagingOf(body).cursors["after"];
    if (!rows.length) return false;
    if (typeof next !== "string") return rows.length < 100 ? false : undefined;
    if (next === after) return undefined;
    after = next;
  }
  return undefined;
}

function pagingOf(body: Json): { links: Json; cursors: Json } {
  const links = isObject(body["paging"]) ? body["paging"] : {};
  return { links, cursors: isObject(links["cursors"]) ? links["cursors"] : {} };
}

/** Cursors carry the direction and a hash of account and filters, so they cannot be used on another query. */
async function readPage(
  session: Session,
  path: string,
  params: Params,
  args: { limit?: number | undefined; cursor?: string | undefined },
  convert: (row: Json) => Json | undefined,
): Promise<Json> {
  const { cursor, ...filters } = args;
  const query = sha256(JSON.stringify([session.userId, path, Object.entries(filters).sort()])).slice(0, 16);
  const paging: Params = {};
  if (cursor) {
    const [, direction, hash, value] = /^(after|before):([0-9a-f]{16}):(.+)$/s.exec(cursor) ?? [];
    if (!direction || hash !== query) {
      throw new ToolError("CURSOR_EXPIRED_OR_QUERY_CHANGED", "This cursor belongs to a different query. Start again without it.");
    }
    paging[direction] = value;
  }
  const load = (page: Params, limit: number) => graph("GET", path, { ...params, ...page, limit: String(limit) }, session.token);
  const body = await load(paging, args.limit ?? 25);
  const rows = rowsOf(body);
  const data = rows.map(convert).filter((row) => row !== undefined);
  const result: Json = { data, count: data.length, scanned: rows.length, has_more: false };
  const { links, cursors } = pagingOf(body);
  /** Threads sends cursors on the last page too. It also sends next and previous links, but documents that it does not. So without a link it is asked for one more item. */
  const continues = async (direction: "after" | "before", link: string): Promise<boolean> => {
    const value = cursors[direction];
    if (typeof value !== "string" || value === paging[direction]) return false;
    if (links[link]) return true;
    if (!rows.length || (direction === "before" && !cursor)) return false;
    if (paging[direction === "after" ? "before" : "after"]) return true; // the page this one was reached from
    let neighbour: Json | undefined;
    try {
      [neighbour] = rowsOf(await load({ [direction]: value }, 1));
    } catch {
      return true; // the page itself was read, and following the cursor will tell
    }
    return neighbour !== undefined && !rows.some((row) => idOf(row["id"]) === idOf(neighbour["id"]));
  };
  if (await continues("after", "next")) {
    result["cursor"] = `after:${query}:${cursors["after"]}`;
    result["has_more"] = true;
  }
  if (await continues("before", "previous")) result["previous_cursor"] = `before:${query}:${cursors["before"]}`;
  return result;
}

export function getPosts(session: Session, args: Args<"get_posts">, clock: Clock): Promise<Json> {
  const search = args.search && normalized(args.search);
  return readPage(session, "me/threads", { fields: POSTS, ...timeParams(args, clock) }, args, (row) => {
    const repost = row["reposted_post"] !== undefined;
    if (repost && !args.include_reposts) return undefined;
    // A repost names the original author, so the ownership check applies to the account's own posts.
    const post = repost ? pick(row, POSTS) : own(row, session);
    return search && !normalized(String(row["text"] ?? "")).includes(search) ? undefined : post;
  });
}

export async function getReplies(session: Session, args: Args<"get_replies">): Promise<Json> {
  requireScopes(session, "threads_read_replies");
  const post = await getOwnPost(session, args.post_id);
  if (post["is_reply"] === true) {
    throw invalid("post_id is a reply. Use its main post (root_post) with scope=conversation.");
  }
  const scope = args.scope ?? "replies";
  if (args.approval_status && scope !== "pending_replies") throw invalid("approval_status needs scope=pending_replies.");
  const fields = scope === "pending_replies" ? `${REPLIES},reply_approval_status` : REPLIES;
  return readPage(session, `${args.post_id}/${scope}`, { fields, reverse: args.reverse?.toString(), approval_status: args.approval_status }, args, (row) => {
    const root = refOf(row["root_post"]);
    if (root !== undefined && root !== args.post_id) return undefined;
    return { ...pick(row, fields), root_post: args.post_id, replied_to: refOf(row["replied_to"]) };
  });
}

export async function getMyReplies(session: Session, args: Args<"get_my_replies">, clock: Clock): Promise<Json> {
  requireScopes(session, "threads_read_replies");
  return readPage(session, "me/replies", { fields: REPLIES, ...timeParams(args, clock) }, args, (row) =>
    ({ ...own(row, session), root_post: refOf(row["root_post"]), replied_to: refOf(row["replied_to"]) }));
}

const LIMITS = {
  posts: { fields: "quota_usage,config", scopes: ["threads_content_publish"] },
  replies: { fields: "reply_quota_usage,reply_config", scopes: ["threads_content_publish", "threads_manage_replies"] },
  deletes: { fields: "delete_quota_usage,delete_config", scopes: ["threads_delete"] },
};

/** With kind=all, limits that the token may not read are left out and their permissions named. */
export async function getPublishingLimits(session: Session, args: Args<"get_publishing_limits">): Promise<Json> {
  const kind = args.kind ?? "all";
  if (kind !== "all") requireScopes(session, ...LIMITS[kind].scopes);
  const wanted = kind === "all" ? Object.values(LIMITS) : [LIMITS[kind]];
  const missing = [...new Set(wanted.flatMap(({ scopes }) => scopes))].filter((scope) => !session.scopes.includes(scope));
  const fields = wanted.filter(({ scopes }) => scopes.every((scope) => session.scopes.includes(scope))).map((limit) => limit.fields).join(",");
  const data = fields ? rowsOf(await graph("GET", "me/threads_publishing_limit", { fields }, session.token)).map((row) => pick(row, fields)) : [];
  return { data, ...(missing.length ? { missing_permissions: missing } : {}) };
}

export async function getTrendingTopics(session: Session, args: Args<"get_trending_topics">): Promise<Json> {
  const body = await graph("GET", "trending_topics", args, session.appToken);
  return { trends: rowsOf(body, "trends").map((row) => pick(row, "trend_id,title,description")) };
}

async function insights(session: Session, path: string, metrics: readonly string[], params: Params): Promise<Json> {
  const rows = rowsOf(await graph("GET", path, { ...params, metric: metrics.join(",") }, session.token));
  return {
    data: rows.map((row) => pick(row, "name,period,values,total_value,link_total_values,breakdowns")),
    unavailable_metrics: metrics.filter((name) => !rows.some((row) => row["name"] === name)).sort(),
  };
}

const DEFAULT_METRICS = ["views", "likes", "replies", "reposts", "quotes"];

export async function getPostInsights(session: Session, args: Args<"get_post_insights">): Promise<Json> {
  requireScopes(session, "threads_manage_insights");
  await getOwnPost(session, args.post_id);
  return insights(session, `${args.post_id}/insights`, args.metrics ?? DEFAULT_METRICS, {});
}

export async function getAccountInsights(session: Session, args: Args<"get_account_insights">, clock: Clock): Promise<Json> {
  requireScopes(session, "threads_manage_insights");
  const metrics: readonly string[] = args.metrics ?? DEFAULT_METRICS;
  const demographics = metrics.includes("follower_demographics");
  const dated = args.since !== undefined || args.until !== undefined;
  if (dated && (args.since === undefined || args.until === undefined || args.since < EARLIEST_INSIGHTS)) {
    throw invalid(`Give both since and until, from ${EARLIEST_INSIGHTS} on, or neither.`);
  }
  if (dated && (demographics || metrics.includes("followers_count"))) throw invalid("Follower metrics take no dates.");
  if (demographics !== (args.breakdown !== undefined)) throw invalid("follower_demographics and breakdown go together.");
  return insights(session, "me/threads_insights", metrics, { ...timeParams(args, clock), breakdown: args.breakdown });
}
