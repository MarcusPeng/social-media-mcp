import * as z from "zod/v4";
import { type Clock, inBothTimes } from "../../clock.ts";
import { ToolError } from "../../errors.ts";
import { type Json, type Params, refOf } from "../../meta.ts";
import { pagingOf, pick, queryHash, readCursor } from "../../paging.ts";
import { normalized } from "../../write.ts";
import { facebook, graph } from "./api.ts";
import { requireScopes, type Session } from "./session.ts";

const POST = "id,message,story,created_time,updated_time,permalink_url,from,application,status_type,is_published,is_hidden,is_expired,scheduled_publish_time,full_picture,shares";
export const POST_FIELDS = `${POST},attachments{media_type,title,description,unshimmed_url,target{id},subattachments{media_type,target{id}}}`;
const COMMENT = "id,message,from,created_time,is_hidden,can_hide,can_comment,comment_count,like_count";
export const COMMENT_FIELDS = `${COMMENT},parent{id},attachment{media_type,title,url}`;
const PAGE = "id,name,username,link,about,category,website,followers_count,fan_count,is_published,verification_status";

export const postId = z.string().regex(/^[1-9][0-9]{0,24}_[1-9][0-9]{0,24}$/, "must be a Page post ID such as 123_456");
export const commentId = z.string().regex(/^[1-9][0-9]{0,24}(_[1-9][0-9]{0,24})?$/, "must be a comment ID given as a string");

const DAY = 86_400;
const seconds = z.int().min(1_075_852_800).max(4_102_444_800);
const page = {
  limit: z.int().min(1).max(100).optional().describe("Default 25"),
  cursor: z.string().max(8192).optional().describe("From the previous result. Keep all other arguments the same."),
};
// Meta has retired most reach and impression metrics. One retired metric makes Meta refuse the whole request.
const PAGE_METRICS = [
  "page_media_view", "page_total_media_view_unique", "page_post_engagements", "page_follows", "page_daily_follows_unique",
  "page_daily_unfollows_unique", "page_views_total", "page_total_actions", "page_video_views",
] as const;
const POST_METRICS = [
  "post_media_view", "post_total_media_view_unique", "post_clicks", "post_clicks_by_type", "post_reactions_by_type_total",
  "post_video_views", "post_video_avg_time_watched", "post_video_view_time",
] as const;
const breakdown = z.enum(["is_from_ads", "is_from_followers"]).optional();

export const readSchemas = {
  get_page: z.strictObject({}),
  get_posts: z.strictObject({
    ...page,
    search: z.string().min(1).max(500).optional().describe("Keeps posts of this page of results that contain the text"),
  }),
  get_post: z.strictObject({ post_id: postId }),
  get_scheduled_posts: z.strictObject({ ...page }),
  get_comments: z.strictObject({
    post_id: postId,
    ...page,
    reverse: z.boolean().optional().describe("Newest first. Default oldest first"),
    scope: z.enum(["replies", "conversation"]).optional().describe("Default replies (top-level comments). conversation includes replies to comments"),
  }),
  get_page_insights: z.strictObject({
    since: seconds.optional().describe("Unix seconds"),
    until: seconds.optional().describe("Unix seconds, at most 90 days after since"),
    period: z.enum(["day", "week", "days_28"]).optional().describe("Default day. page_follows only has day"),
    metrics: z.array(z.enum(PAGE_METRICS)).min(1).max(PAGE_METRICS.length).optional(),
    breakdown: breakdown.describe("Only for page_media_view"),
  }),
  get_post_insights: z.strictObject({
    post_id: postId,
    metrics: z.array(z.enum(POST_METRICS)).min(1).max(POST_METRICS.length).optional(),
    breakdown: breakdown.describe("Only for post_media_view"),
  }),
};

type Args<K extends keyof typeof readSchemas> = z.infer<(typeof readSchemas)[K]>;

const invalid = (message: string) => new ToolError("INVALID_ARGUMENTS", message);
const outside = (message: string) => new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", message);

const isOwn = (row: Json, session: Session) =>
  String(row["id"]).startsWith(`${session.pageId}_`) && refOf(row["from"]) === session.pageId;

function postOf(row: Json, { timeZone }: Session): Json {
  const time = Number(row["scheduled_publish_time"]);
  return { ...pick(row, `${POST},attachments`), ...(row["is_published"] === false && time > 0 ? { schedule: inBothTimes(time * 1000, timeZone) } : {}) };
}
export const commentOf = (row: Json): Json => pick(row, `${COMMENT},parent,attachment`);

/** Reads one post that the Page published or scheduled itself. */
export async function readPost(session: Session, id: string): Promise<Json> {
  requireScopes(session);
  if (!id.startsWith(`${session.pageId}_`)) throw outside("That post does not belong to this Page.");
  const row = await graph("GET", id, { fields: POST_FIELDS }, session);
  if (row["id"] !== id) throw facebook.invalid("a different post");
  if (!isOwn(row, session)) throw outside("That post was not made by this Page.");
  return postOf(row, session);
}

export async function getPage(session: Session): Promise<Json> {
  requireScopes(session);
  return {
    ...pick(await graph("GET", session.pageId, { fields: PAGE }, session), PAGE),
    token_expires_at: session.expiresAt ? new Date(session.expiresAt).toISOString() : "no end date",
    ...(session.warning ? { token_warning: session.warning } : {}),
  };
}

async function readPage(
  session: Session, path: string, params: Params, args: { limit?: number | undefined; cursor?: string | undefined },
  convert: (row: Json) => Json | undefined,
): Promise<Json> {
  const { cursor, ...filters } = args;
  const query = queryHash(session.pageId, path, filters);
  const body = await graph("GET", path, { ...params, ...readCursor(cursor, query), limit: String(args.limit ?? 25) }, session);
  const rows = facebook.rowsOf(body);
  const data = rows.map(convert).filter((row) => row !== undefined);
  const { links, cursors } = pagingOf(body);
  // A page can be short or even empty and still have a next one. Meta says to go by the links alone.
  const more = links["next"] !== undefined && typeof cursors["after"] === "string";
  return {
    data, count: data.length, scanned: rows.length, has_more: more,
    ...(more ? { cursor: `after:${query}:${cursors["after"]}` } : {}),
    ...(links["previous"] !== undefined && typeof cursors["before"] === "string" ? { previous_cursor: `before:${query}:${cursors["before"]}` } : {}),
  };
}

/** Up to `pages` pages of 100. `complete` is true only if the end of the list was reached. */
export async function readList(session: Session, path: string, params: Params, pages: number, stop: (row: Json) => boolean = () => false) {
  const rows: Json[] = [];
  let after: string | undefined;
  for (let page = 0; page < pages; page++) {
    const body = await graph("GET", path, { ...params, limit: "100", after }, session);
    const found = facebook.rowsOf(body);
    rows.push(...found);
    if (found.some(stop)) return { rows, complete: false };
    const { links, cursors } = pagingOf(body);
    if (links["next"] === undefined) return { rows, complete: true };
    if (typeof cursors["after"] !== "string" || cursors["after"] === after) break;
    after = cursors["after"];
  }
  return { rows, complete: false };
}

/** Looks for one item. Returns false only if the list was read to its end without it, and undefined if the end was not reached. */
export async function findInList(session: Session, path: string, params: Params, id: string, pages = 20): Promise<Json | false | undefined> {
  const { rows, complete } = await readList(session, path, params, pages, (row) => row["id"] === id);
  return rows.find((row) => row["id"] === id) ?? (complete ? false : undefined);
}

export function getPosts(session: Session, args: Args<"get_posts">): Promise<Json> {
  requireScopes(session);
  const search = args.search && normalized(args.search);
  return readPage(session, `${session.pageId}/published_posts`, { fields: POST_FIELDS }, args, (row) =>
    isOwn(row, session) && (!search || normalized(String(row["message"] ?? "")).includes(search)) ? postOf(row, session) : undefined);
}

export function getScheduledPosts(session: Session, args: Args<"get_scheduled_posts">): Promise<Json> {
  requireScopes(session);
  return readPage(session, `${session.pageId}/scheduled_posts`, { fields: POST_FIELDS }, args, (row) => (isOwn(row, session) ? postOf(row, session) : undefined));
}

export async function getComments(session: Session, args: Args<"get_comments">): Promise<Json> {
  requireScopes(session, "pages_read_user_content");
  await readPost(session, args.post_id);
  return readPage(session, `${args.post_id}/comments`, {
    fields: COMMENT_FIELDS,
    filter: args.scope === "conversation" ? "stream" : "toplevel",
    order: args.reverse ? "reverse_chronological" : "chronological",
  }, args, commentOf);
}

/** Finds a comment through the list of the Page's own post, which proves that it is there. */
export async function readComment(session: Session, ownPostId: string, id: string): Promise<Json> {
  requireScopes(session, "pages_read_user_content");
  await readPost(session, ownPostId);
  const row = await findInList(session, `${ownPostId}/comments`, { fields: COMMENT_FIELDS, filter: "stream", order: "reverse_chronological" }, id);
  if (row === undefined) throw new ToolError("TOO_MANY_COMMENTS", "This post has too many comments to find that one. Nothing was sent.");
  if (row === false) throw outside("No such comment was found under this post.");
  return commentOf(row);
}

async function insights(session: Session, path: string, metrics: readonly string[], params: Params): Promise<Json> {
  const rows = facebook.rowsOf(await graph("GET", path, { ...params, metric: metrics.join(",") }, session));
  return {
    data: rows.map((row) => pick(row, "name,period,values,total_value,breakdowns")),
    unavailable_metrics: metrics.filter((name) => !rows.some((row) => row["name"] === name)).sort(),
  };
}

function checkBreakdown(wanted: string | undefined, metrics: readonly string[], metric: string): void {
  if (wanted && (metrics.length !== 1 || metrics[0] !== metric)) throw invalid(`breakdown needs metrics: ["${metric}"] and no other metric.`);
}

export function getPageInsights(session: Session, args: Args<"get_page_insights">, clock: Clock): Promise<Json> {
  requireScopes(session, "read_insights");
  const { since, until } = args;
  const metrics = args.metrics ?? ["page_media_view", "page_total_media_view_unique", "page_post_engagements", "page_follows", "page_views_total"];
  checkBreakdown(args.breakdown, metrics, "page_media_view");
  if ((since === undefined) !== (until === undefined)) throw invalid("Give both since and until, or neither.");
  if (since !== undefined && until !== undefined && (since >= until || until - since > 90 * DAY || until > clock.now() / 1000)) {
    throw invalid("since must be before until, at most 90 days apart, and until must not be in the future.");
  }
  return insights(session, `${session.pageId}/insights`, metrics, {
    period: args.period ?? "day", since: since?.toString(), until: until?.toString(), breakdown: args.breakdown,
  });
}

export async function getPostInsights(session: Session, args: Args<"get_post_insights">): Promise<Json> {
  requireScopes(session, "read_insights");
  const metrics = args.metrics ?? ["post_media_view", "post_total_media_view_unique", "post_clicks", "post_reactions_by_type_total"];
  checkBreakdown(args.breakdown, metrics, "post_media_view");
  const post = await readPost(session, args.post_id);
  if (post["is_published"] === false) throw invalid("This post is not published yet, so it has no metrics.");
  return insights(session, `${args.post_id}/insights`, metrics, { period: "lifetime", breakdown: args.breakdown });
}
