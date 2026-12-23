import * as z from "zod/v4";
import type { Clock } from "../../clock.ts";
import { graph, idOf, isMissing, isObject, type Json, type Params, refOf, rowsOf } from "./api.ts";
import type { ThreadsConfig } from "./config.ts";
import { ApiError, causeOf, ToolError } from "../../errors.ts";
import { checkPart, id, mediaParams, optionParams, type Part, part, quotingPart } from "./post.ts";
import { readOwnItem } from "./read.ts";
import { requireScopes, type Session } from "./session.ts";
import type { PartState, Receipt, Store } from "../../store.ts";
import { accountFields, canonical, checkReadable, control, normalized, sha256 } from "../../write.ts";

const partsOf = <S extends z.ZodType>(item: S) => z.array(item).min(1).max(12).describe("Posted in order. Each later part replies to the one before it.");

export const writeSchemas = {
  publish_post: z.strictObject({ parts: partsOf(quotingPart), ...control }),
  reply_to_post: z.strictObject({
    post_id: id.describe("A main post of this account"),
    reply_id: id.optional().describe("A reply under that post. Without it, the reply goes to the post itself."),
    parts: partsOf(part),
    ...control,
  }),
};

export type Operation = keyof typeof writeSchemas;
export interface WriteArgs {
  parts: Part[];
  post_id?: string | undefined;
  reply_id?: string | undefined;
  mode?: "preview" | "execute" | undefined;
  preview_id?: string | undefined;
}
export interface Context {
  config: ThreadsConfig;
  store: Store;
  clock: Clock;
}

const MINUTE = 60_000;
const DUPLICATE_WINDOW = 30 * 24 * 60 * MINUTE;
const PUBLISH_LOCK_WAIT = 10_000;

interface Plan {
  parts: Part[];
  previewId: string;
  fingerprint: string;
  scope: string;
}

/** Checks the arguments and derives the two hashes: the exact request, and what counts as the same post. */
export function plan(config: ThreadsConfig, operation: Operation, args: WriteArgs): Plan {
  const { mode: _mode, preview_id: _previewId, ...content } = args;
  for (const [index, item] of args.parts.entries()) {
    checkPart(item, { reply: index > 0 || operation === "reply_to_post", only: args.parts.length === 1 });
  }
  const scope = canonical({ profile: config.profile, user_id: config.userId, operation: `threads_${operation}`, arguments: content });
  checkReadable(scope);
  const root = args.parts[0]!;
  const same = {
    operation,
    post_id: args.post_id,
    reply_id: args.reply_id,
    text: normalized(root.text ?? ""),
    media: root.media?.map(({ url }) => url),
    quote_post_id: root.quote_post_id,
    attachment: root.text || root.media ? undefined : (root.gif_attachment ?? root.text_attachment),
  };
  // The profile name is only a label. The user ID is what binds a preview to one account.
  const previewId = sha256(canonical({ user_id: config.userId, operation, arguments: content }));
  return { parts: args.parts, previewId, fingerprint: sha256(canonical(same)), scope };
}

export async function publish(context: Context, open: () => Promise<Session>, operation: Operation, args: WriteArgs) {
  const planned = plan(context.config, operation, args);
  if (args.mode !== "execute") {
    if (args.preview_id !== undefined) throw new ToolError("INVALID_ARGUMENTS", "preview_id goes with mode=execute.");
    const session = await open();
    const quoted = await quotedPosts(session, args.parts);
    return {
      locked: true, preview_id: planned.previewId, username: session.username, scope: planned.scope, executed: false,
      ...(quoted.length ? { quoted_posts: quoted } : {}),
      ...accountFields("Threads", session.username, session.userId),
      ...(args.post_id ? { in_reply_to: await replyTargets(session, args.post_id, args.reply_id) } : {}),
      content: args.parts.map(readable),
    };
  }
  if (args.preview_id !== planned.previewId) {
    throw new ToolError(
      "LOCKED_MATCHING_PREVIEW_REQUIRED",
      "preview_id does not match these arguments on this account. Preview them again and check the result.",
    );
  }

  const session = await open();
  const replies = operation === "reply_to_post" || args.parts.length > 1;
  requireScopes(session, "threads_content_publish", ...(replies ? ["threads_manage_replies"] : []));
  await verifyTarget(session, args);
  await verifyGeoGating(session, args.parts);
  // Held for the whole operation. An unfinished receipt seen under this lock was left by a crash.
  return context.store.withLock("publish", PUBLISH_LOCK_WAIT, () => execute(context, session, operation, args, planned));
}

/** One part as a person would check it. Whatever has no field of its own is listed, so that nothing stays unseen. */
function readable({ text, link_attachment, media = [], ...others }: Part, index: number): Json {
  const links = [link_attachment, others.text_attachment?.link_attachment_url].filter((link) => link !== undefined);
  return { part: index + 1, text: text ?? "", links, media, ...(Object.keys(others).length ? { other_settings: others } : {}) };
}

/** What a reply would answer. Only for the preview, so a problem is shown here and stops nothing. Execute checks the target itself. */
async function replyTargets(session: Session, postId: string, replyId: string | undefined): Promise<Json> {
  const show = async (target: string, field: string, isRight: (row: Json) => boolean): Promise<Json> => {
    const row = await graph("GET", target, { fields: `id,username,text,permalink,${field}` }, session.token).catch(() => undefined);
    if (!row || row["id"] !== target || !isRight(row)) return { id: target, note: "This target could not be read or confirmed." };
    return { id: target, username: row["username"], text: row["text"], permalink: row["permalink"] };
  };
  const [post, reply] = await Promise.all([
    show(postId, "owner", (row) => refOf(row["owner"]) === session.userId),
    replyId ? show(replyId, "root_post", (row) => refOf(row["root_post"]) === postId) : undefined,
  ]);
  return { post, ...(reply ? { reply } : {}) };
}

/** The root must be a main post of this account, and the reply must be under it. */
async function verifyTarget(session: Session, args: WriteArgs): Promise<void> {
  if (!args.post_id) return;
  const outside = () => new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", "The target is not a main post of this account, or a reply under it.");
  const root = await graph("GET", args.post_id, { fields: "id,owner,username,reposted_post,is_reply" }, session.token);
  if (
    idOf(root["id"]) !== args.post_id || refOf(root["owner"]) !== session.userId ||
    root["username"] !== session.username || root["reposted_post"] !== undefined || root["is_reply"] !== false
  ) throw outside();
  if (!args.reply_id) return;
  const reply = await graph("GET", args.reply_id, { fields: "id,root_post,is_reply" }, session.token);
  if (idOf(reply["id"]) !== args.reply_id || reply["is_reply"] !== true || refOf(reply["root_post"]) !== args.post_id) {
    throw outside();
  }
}

/** The posts to be quoted, after checking that each one is this account's own. */
async function quotedPosts(session: Session, items: Part[], wanted = (_index: number) => true): Promise<Json[]> {
  const quoted: Json[] = [];
  for (const [index, { quote_post_id: quoteId }] of items.entries()) {
    if (!quoteId || !wanted(index)) continue;
    try {
      const { text, media_type, timestamp, permalink } = await readOwnItem(session, quoteId, "quoted");
      quoted.push({ part: index + 1, id: quoteId, media_type, text, timestamp, permalink });
    } catch (error) {
      if (!isMissing(error) && (error as ToolError).code !== "OUTSIDE_ACCOUNT_OR_INVALID_TARGET") throw error;
      throw new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", "quote_post_id must be an existing post of this account. Posts of others cannot be quoted, nor can reposts.", { cause: causeOf(error) });
    }
  }
  return quoted;
}

async function verifyGeoGating(session: Session, items: Part[]): Promise<void> {
  if (!items.some((item) => item.allowlisted_country_codes)) return;
  const me = await graph("GET", "me", { fields: "is_eligible_for_geo_gating" }, session.token);
  if (me["is_eligible_for_geo_gating"] !== true) {
    throw new ToolError("ACCOUNT_NOT_ELIGIBLE_FOR_GEO_GATING", "This account cannot limit posts to countries.");
  }
}

const idsOf = (receipt: Receipt) => receipt.parts.flatMap(({ postId }) => (postId ? [postId] : []));

async function execute(context: Context, session: Session, operation: Operation, args: WriteArgs, planned: Plan) {
  const { store, clock, config } = context;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone }).format(clock.now());
  const save = (receipt: Receipt) => {
    receipt.updatedAt = clock.now();
    store.updateReceipt(receipt);
  };

  let receipt = store.latestReceipt(planned.fingerprint);
  if (receipt && receipt.previewId !== planned.previewId) await settle(receipt, session, save);
  if (receipt && blocksRepeat(receipt, planned.previewId, clock.now())) {
    throw new ToolError("DUPLICATE_ALREADY_PUBLISHED", "Content with the same opening was already sent to this target in the last 30 days. Nothing was sent now.", {
      confirmed_ids: idsOf(receipt),
      outcome: receipt.outcome,
      recorded_at: new Date(receipt.updatedAt).toISOString(),
    });
  }
  const resume = receipt?.previewId === planned.previewId && receipt.outcome !== "published";
  // A part that may already be public has already used its quota.
  const unsent = planned.parts.map((_item, index) => {
    const state = resume ? receipt!.parts[index]! : {};
    return !state.postId && !state.publishing;
  });
  // Not for parts that were sent already, so that a lost answer can be settled even if the quoted post is gone.
  await quotedPosts(session, planned.parts, (index) => unsent[index]!);
  const open = unsent.filter(Boolean).length;
  const newPosts = operation === "publish_post" && unsent[0] ? 1 : 0;
  await verifyQuota(session, [
    { count: newPosts, prefix: "", label: "posts" },
    { count: open - newPosts, prefix: "reply_", label: "replies" },
  ]);

  // Whatever counted toward the limit before still counts. Only a new or fully failed reply adds to it.
  const counts = operation === "reply_to_post" && (!resume || receipt!.outcome === "failed");
  if (counts && config.dailyReplyLimit !== undefined && store.countReceipts(operation, today) >= config.dailyReplyLimit) {
    throw new ToolError("DAILY_REPLY_LIMIT_REACHED", `This account allows ${config.dailyReplyLimit} replies per day (${config.timeZone}).`);
  }

  // The durable record exists before the first request that changes anything.
  if (resume) {
    receipt!.outcome = "in_progress";
    if (counts) receipt!.day = today;
    save(receipt!);
  } else {
    receipt = store.addReceipt({
      fingerprint: planned.fingerprint,
      previewId: planned.previewId,
      operation,
      outcome: "in_progress",
      day: today,
      createdAt: clock.now(),
      updatedAt: clock.now(),
      parts: planned.parts.map(() => ({})),
    });
  }
  const current = receipt!;
  try {
    let replyTo = args.reply_id ?? args.post_id;
    for (const [index, item] of planned.parts.entries()) {
      const state = current.parts[index]!;
      state.postId ??= await publishPart(session, clock, item, replyTo, state, () => save(current));
      save(current);
      replyTo = state.postId;
    }
    current.outcome = "published";
    save(current);
    return { completed: true, confirmed_ids: idsOf(current) };
  } catch (error) {
    current.outcome = outcomeOf(current);
    save(current);
    const next = {
      uncertain: "The last part may or may not be public. Repeat this exact call to find out and finish. It will not post twice.",
      partial: "Some parts are public. Repeat this exact call to continue with the missing ones.",
      failed: "Nothing was published. Correct the cause, or repeat this exact call.",
    }[current.outcome as "uncertain" | "partial" | "failed"];
    return {
      completed: false,
      confirmed_ids: idsOf(current),
      error: { uncertain: "PUBLISH_UNCERTAIN", partial: "PARTIALLY_PUBLISHED", failed: "PUBLISH_FAILED" }[
        current.outcome as "uncertain" | "partial" | "failed"
      ],
      cause: causeOf(error),
      next_step: next,
    };
  }
}

function outcomeOf({ parts: states }: Receipt): "uncertain" | "partial" | "failed" {
  if (states.some((state) => state.publishing && !state.postId)) return "uncertain";
  return states.some((state) => state.postId) ? "partial" : "failed";
}

function blocksRepeat(receipt: Receipt, previewId: string, now: number): boolean {
  if (receipt.outcome === "published") return now - receipt.createdAt < DUPLICATE_WINDOW;
  return receipt.previewId !== previewId && receipt.outcome !== "failed" && now - receipt.createdAt < DUPLICATE_WINDOW;
}

/** Before different content with the same opening may be sent, finds out what became of the earlier attempt. */
async function settle(receipt: Receipt, session: Session, save: (receipt: Receipt) => void): Promise<void> {
  if (receipt.outcome === "published" || receipt.outcome === "failed") return;
  for (const state of receipt.parts) {
    if (!state.publishing || state.postId) continue;
    const { status } = await containerStatus(session, state.creationId!);
    if (status === "PUBLISHED") {
      state.postId = await sendPublish(session, state.creationId!);
    } else if (status === "EXPIRED" || status === "ERROR") {
      state.publishing = false;
    } else {
      throw new ToolError(
        "EARLIER_ATTEMPT_UNRESOLVED",
        "An earlier post with the same opening is still unresolved. Repeat that exact call first, or wait 24 hours.",
      );
    }
  }
  receipt.outcome = receipt.parts.every(({ postId }) => postId) ? "published" : outcomeOf(receipt);
  save(receipt);
}

export async function verifyQuota(session: Session, all: { count: number; prefix: string; label: string }[]): Promise<void> {
  const needs = all.filter(({ count }) => count > 0);
  if (!needs.length) return;
  const fields = needs.map(({ prefix }) => `${prefix}quota_usage,${prefix}config`).join(",");
  const [row] = rowsOf(await graph("GET", "me/threads_publishing_limit", { fields }, session.token));
  for (const { count, prefix, label } of needs) {
    const used = row?.[`${prefix}quota_usage`];
    const config = row?.[`${prefix}config`];
    const total = isObject(config) ? config["quota_total"] : undefined;
    if (typeof used !== "number" || typeof total !== "number") {
      throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads did not report the quota. Nothing was sent.", false);
    }
    if (used + count > total) {
      throw new ToolError("QUOTA_EXCEEDED", `Threads allows ${total} ${label} in 24 hours. ${used} are used and this needs ${count}. Nothing was sent.`);
    }
  }
}

async function containerStatus(session: Session, creationId: string) {
  const body = await graph("GET", creationId, { fields: "id,status,error_message" }, session.token);
  return { status: String(body["status"]), reason: String(body["error_message"] ?? "no reason given") };
}

const sendPublish = async (session: Session, creationId: string) =>
  idOf((await graph("POST", "me/threads_publish", { creation_id: creationId }, session.token))["id"]);

const createContainer = async (session: Session, params: Params) =>
  idOf((await graph("POST", "me/threads", params, session.token))["id"]);

/** Meta's guidance: allow about 30 seconds, then ask once a minute for at most five minutes. */
async function waitUntilReady(session: Session, clock: Clock, creationId: string, askNow: boolean): Promise<string> {
  const waits = [30_000, MINUTE, MINUTE, MINUTE, MINUTE];
  if (askNow) waits.unshift(0);
  for (const wait of waits) {
    if (wait) await clock.sleep(wait);
    const { status, reason } = await containerStatus(session, creationId);
    if (status === "FINISHED" || status === "PUBLISHED") return status;
    if (status === "ERROR" || status === "EXPIRED") {
      throw new ApiError("MEDIA_CONTAINER_FAILED", `Threads could not prepare this post: ${status}, ${reason}.`, true);
    }
    if (status !== "IN_PROGRESS") {
      throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads returned an unknown container status.", false);
    }
  }
  throw new ApiError("STILL_PROCESSING", "Threads is still preparing this post after five minutes.", false);
}

/**
 * Creating a container publishes nothing, so losing one is harmless. Only the publish request is
 * uncertain, and Meta answers a repeat with the same creation_id with the ID of the existing post.
 */
async function publishPart(
  session: Session, clock: Clock, item: Part, replyTo: string | undefined, state: PartState, save: () => void,
): Promise<string> {
  if (state.creationId) {
    const { status } = await containerStatus(session, state.creationId);
    if (status === "ERROR" || status === "EXPIRED") {
      delete state.creationId;
      delete state.publishing;
      save();
    }
  }
  const media = item.media ?? [];
  if (!state.creationId) {
    let content: Params = { media_type: "TEXT" };
    if (media.length === 1) content = mediaParams(media[0]!);
    if (media.length > 1) {
      const children = await Promise.all(media.map(async (child) => {
        const childId = await createContainer(session, { ...mediaParams(child), is_carousel_item: "true" });
        await waitUntilReady(session, clock, childId, false);
        return childId;
      }));
      content = { media_type: "CAROUSEL", children: children.join(",") };
    }
    state.creationId = await createContainer(session, { ...content, ...optionParams(item), reply_to_id: replyTo });
    save();
  }
  const status = await waitUntilReady(session, clock, state.creationId, media.length === 0);
  const wasUncertain = state.publishing === true || status === "PUBLISHED";
  state.publishing = true;
  save();
  try {
    return await sendPublish(session, state.creationId);
  } catch (error) {
    // A clear refusal of the first request means it was not published. Any other failure proves nothing.
    if (!wasUncertain && error instanceof ApiError && error.rejected) state.publishing = false;
    throw error;
  }
}
