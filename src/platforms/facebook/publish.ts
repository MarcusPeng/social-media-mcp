import * as z from "zod/v4";
import { type Clock, inBothTimes } from "../../clock.ts";
import { ApiError, causeOf, ToolError } from "../../errors.ts";
import { isObject, type Json, type Params, refOf } from "../../meta.ts";
import type { Receipt, SentPost, Store } from "../../store.ts";
import { accountFields, canonical, checkLink, checkMedia, checkReadable, control, normalized, sha256 } from "../../write.ts";
import { facebook, graph } from "./api.ts";
import type { FacebookConfig } from "./config.ts";
import { COMMENT_FIELDS, commentId, POST_FIELDS, postId, readComment, readList, readPost } from "./read.ts";
import { requireScopes, type Session } from "./session.ts";

export const writeSchemas = {
  publish_post: z.strictObject({
    text: z.string().min(1).max(60_000).optional(),
    link_attachment: z.string().max(2048).optional().describe("Shown as a link preview. Not together with media"),
    media: z
      .array(z.strictObject({
        type: z.literal("IMAGE"),
        url: z.string().max(2048).describe("Public HTTPS URL without query, credentials or port. At most 10 MB"),
        alt_text: z.string().min(1).max(1000).optional(),
      }))
      .min(1)
      .max(10)
      .optional(),
    scheduled_publish_time: z.int().optional().describe("Unix seconds, 10 minutes to 30 days from now. Without it, the post is published at once"),
    ...control,
  }),
  reply_to_comment: z.strictObject({
    post_id: postId.describe("A published post of this Page"),
    comment_id: commentId.optional().describe("A comment under that post. Without it, the Page comments on the post itself."),
    text: z.string().min(1).max(8000),
    ...control,
  }),
};

export interface Context {
  config: FacebookConfig;
  store: Store;
  clock: Clock;
}

const MINUTE = 60_000;
const DUPLICATE_WINDOW = 30 * 24 * 60 * MINUTE;
const PUBLISH_LOCK_WAIT = 10_000;
const UPLOAD_TIMEOUT = 120_000;

const VISIBILITY = "If the Meta app is in development mode, only people with a role in the app will see this. The server cannot see which mode the app is in.";

const invalid = (message: string) => new ToolError("INVALID_ARGUMENTS", message);

/** Something new on the Page, sent in one request that must not be repeated on a guess. */
interface Creation {
  operation: "publish_post" | "reply_to_comment";
  content: Json;
  text: string;
  /** What counts as the same content, whatever the other arguments are. */
  same: Json;
  scopes: string[];
  /** What a preview shows of the request itself. */
  asked: () => Json;
  /** Checks that apply only when something is about to be sent, and what the preview shows about the target. */
  check(session: Session): Promise<Json>;
  /** Calls `begin` right before the one request that makes the content appear. Returns the new ID. */
  send(session: Session, begin: (sent: Partial<SentPost>) => void): Promise<string>;
}

/** Facebook turns @[ID] into a mention of a Page or person. */
export function checkText(text: string): void {
  if (!text.trim()) throw invalid("The text is empty.");
  if (/@\[/.test(text)) throw invalid("Mentions with @[...] are not supported.");
}

export function publishPost(context: Context, open: () => Promise<Session>, args: z.infer<typeof writeSchemas.publish_post>): Promise<Json> {
  const { mode, preview_id: previewId, ...content } = args;
  const { text = "", link_attachment: link, media = [], scheduled_publish_time: time } = content;
  if (!text && !link && !media.length) throw invalid("A post needs text, a link or media.");
  if (text) checkText(text);
  if (link) checkLink(link);
  if (link && media.length) throw invalid("Facebook shows either a link preview or photos. Put the link in the text instead.");
  for (const { url } of media) checkMedia(url);

  const { timeZone } = context.config;
  return create(context, open, { mode, previewId }, {
    operation: "publish_post",
    content,
    text,
    same: { text: normalized(text), link, media: media.map(({ url }) => url) },
    scopes: ["pages_manage_posts"],
    asked: () => ({
      content: { text, links: link ? [link] : [], media }, ...(time === undefined ? {} : { schedule: inBothTimes(time * 1000, timeZone) }),
    }),
    async check() {
      if (time === undefined) return {};
      const ahead = time * 1000 - context.clock.now();
      if (ahead < 10 * MINUTE || ahead > 30 * 24 * 60 * MINUTE) {
        throw invalid("scheduled_publish_time must be between 10 minutes and 30 days from now, in Unix seconds.");
      }
      return { scheduled_for: new Date(time * 1000).toISOString() };
    },
    async send(session, begin) {
      // Meta deletes photos that are uploaded this way and not used within about 24 hours. They never appear by themselves.
      const photoIds = await Promise.all(media.map(async ({ url, alt_text }) => facebook.idOf((await graph("POST", `${session.pageId}/photos`, {
        url, alt_text_custom: alt_text, published: "false", temporary: time === undefined ? undefined : "true",
      }, session, UPLOAD_TIMEOUT))["id"])));
      const params: Params = { message: text || undefined, link };
      photoIds.forEach((id, index) => (params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: id })));
      if (time !== undefined) {
        params["published"] = "false";
        params["scheduled_publish_time"] = String(time);
        if (photoIds.length) params["unpublished_content_type"] = "SCHEDULED";
      }
      begin({ ...(photoIds.length ? { photoIds } : {}), ...(time === undefined ? {} : { scheduledFor: time }) });
      const id = refOf(await graph("POST", `${session.pageId}/feed`, params, session)) ?? "";
      const full = id.includes("_") ? id : `${session.pageId}_${id}`;
      if (!postId.safeParse(full).success) throw facebook.invalid("no valid post ID");
      return full;
    },
  });
}

export function replyToComment(context: Context, open: () => Promise<Session>, args: z.infer<typeof writeSchemas.reply_to_comment>): Promise<Json> {
  const { mode, preview_id: previewId, ...content } = args;
  const { post_id: target, comment_id: under, text } = content;
  checkText(text);
  let parents: string[] | undefined;
  return create(context, open, { mode, previewId }, {
    operation: "reply_to_comment",
    content,
    text,
    same: { post_id: target, comment_id: under, text: normalized(text) },
    scopes: ["pages_manage_engagement", "pages_read_user_content"],
    asked: () => ({ in_reply_to: { post_id: target, comment_id: under }, content: { text, links: [], media: [] } }),
    async check(session) {
      const { id, message, permalink_url, is_published } = await readPost(session, target);
      if (is_published === false) throw invalid("This post is not published yet, so it cannot be commented on.");
      const post = { id, message, permalink_url };
      if (!under) return { post };
      const comment = await readComment(session, target, under);
      if (comment["can_comment"] === false) throw invalid("Facebook does not allow a reply to this comment.");
      // A reply to a reply may be filed under the top-level comment.
      parents = [under, refOf(comment["parent"])].filter((parent) => parent !== undefined);
      return { post, comment };
    },
    async send(session, begin) {
      begin({ postId: target, ...(parents ? { parents } : {}) });
      const id = refOf(await graph("POST", `${under ?? target}/comments`, { message: text }, session));
      if (!commentId.safeParse(id).success) throw facebook.invalid("no valid comment ID");
      return id!;
    },
  });
}

async function create(
  context: Context, open: () => Promise<Session>, given: { mode: string | undefined; previewId: string | undefined }, creation: Creation,
): Promise<Json> {
  const { config, store } = context;
  const { operation, content } = creation;
  const scope = canonical({ profile: config.profile, page_id: config.pageId, operation: `facebook_${operation}`, arguments: content });
  checkReadable(scope);
  const previewId = sha256(canonical({ page_id: config.pageId, operation, arguments: content }));
  const fingerprint = sha256(canonical({ operation, ...creation.same }));

  if (given.mode !== "execute") {
    if (given.previewId !== undefined) throw invalid("preview_id goes with mode=execute.");
    const session = await open();
    const preview = { locked: true, preview_id: previewId, page_name: session.name, scope, executed: false };
    const last = store.latestReceipt(fingerprint);
    const review = () => ({ ...accountFields("Facebook", session.name, session.pageId), ...creation.asked(), visibility_note: VISIBILITY });
    if (last?.previewId === previewId && isOpen(last)) {
      return { ...preview, ...review(), next_step: "An earlier call with these arguments was not confirmed. Execute to find out what became of it. It will not post twice." };
    }
    const target = await creation.check(session);
    return { ...preview, ...target, ...review() };
  }
  if (given.previewId !== previewId) {
    throw new ToolError(
      "LOCKED_MATCHING_PREVIEW_REQUIRED",
      "preview_id does not match these arguments on this Page. Preview them again and check the result.",
    );
  }
  const session = await open();
  requireScopes(session, ...creation.scopes);
  // Held for the whole operation. An unfinished receipt seen under this lock was left by a crash.
  return store.withLock("publish", PUBLISH_LOCK_WAIT, () => execute(context, session, creation, previewId, fingerprint));
}

const isOpen = ({ outcome }: Receipt) => outcome === "uncertain" || outcome === "in_progress";

async function execute(context: Context, session: Session, creation: Creation, previewId: string, fingerprint: string): Promise<Json> {
  const { store, clock, config } = context;
  const { operation } = creation;
  const save = (receipt: Receipt) => {
    receipt.updatedAt = clock.now();
    store.updateReceipt(receipt);
  };
  const published = ({ parts }: Receipt): Json => ({
    completed: true,
    confirmed_ids: [parts[0]!.postId!],
    ...(parts[0]!.sent?.scheduledFor ? {
      scheduled_for: new Date(parts[0]!.sent.scheduledFor * 1000).toISOString(), schedule: inBothTimes(parts[0]!.sent.scheduledFor * 1000, config.timeZone),
    } : {}),
  });
  const uncertain = (cause: Json, similar: string[] = []): Json => ({
    completed: false,
    confirmed_ids: [],
    error: "PUBLISH_UNCERTAIN",
    cause,
    ...(similar.length ? { similar_ids: similar } : {}),
    next_step: "It may or may not be on the Page. Repeat this exact call to look for it. It will not be sent again for 30 days. " +
      "If a person has checked on Facebook that it is missing, it can be sent with a changed text.",
  });

  // Earlier attempts that could be confused with this one are settled first.
  const textHash = sha256(normalized(creation.text));
  for (const receipt of store.openReceipts(operation)) {
    const sent = receipt.parts[0]!.sent;
    if (receipt.fingerprint !== fingerprint && !(creation.text && sent?.textHash === textHash)) continue;
    if (clock.now() - receipt.createdAt >= DUPLICATE_WINDOW) continue;
    if (!sent) { // stopped before the request that would have published it
      receipt.outcome = "failed";
      save(receipt);
      continue;
    }
    const { proven, similar } = await look(context, session, sent);
    if (proven) {
      receipt.parts[0]!.postId = proven;
      receipt.outcome = "published";
      save(receipt);
      if (receipt.previewId === previewId) return published(receipt);
    } else if (receipt.previewId === previewId) {
      return uncertain({ code: "NOT_FOUND_YET", message: "An earlier call lost its answer, and the lists of the Page do not prove what became of it. Nothing was sent now." }, similar);
    } else {
      throw new ToolError(
        "EARLIER_ATTEMPT_UNRESOLVED",
        "An earlier attempt with the same text is still unresolved. Repeat that exact call to look for it, or change the text. Nothing was sent now.",
        similar.length ? { similar_ids: similar } : {},
      );
    }
  }

  const earlier = store.latestReceipt(fingerprint, "published");
  if (earlier && clock.now() - earlier.createdAt < DUPLICATE_WINDOW) {
    throw new ToolError("DUPLICATE_ALREADY_PUBLISHED", "The same content was already sent to this target in the last 30 days. Nothing was sent now.", {
      confirmed_ids: [earlier.parts[0]!.postId!],
      recorded_at: new Date(earlier.updatedAt).toISOString(),
    });
  }
  await creation.check(session);

  // The durable record exists before the first request that changes anything.
  const now = clock.now();
  const receipt = store.addReceipt({
    fingerprint, previewId, operation, outcome: "in_progress", day: new Date(now).toISOString().slice(0, 10), createdAt: now, updatedAt: now, parts: [{}],
  });
  const state = receipt.parts[0]!;
  try {
    state.postId = await creation.send(session, (sent) => {
      state.sent = { ...sent, at: clock.now(), textHash };
      save(receipt);
    });
  } catch (error) {
    // Before `sent` is recorded nothing can have appeared. After it, only a clear refusal proves that.
    const failed = !state.sent || (error instanceof ApiError && error.rejected);
    receipt.outcome = failed ? "failed" : "uncertain";
    save(receipt);
    return failed
      ? { completed: false, confirmed_ids: [], error: "PUBLISH_FAILED", cause: causeOf(error), next_step: "Nothing was published. Correct the cause, or repeat this exact call." }
      : uncertain(causeOf(error));
  }
  receipt.outcome = "published";
  save(receipt);
  return published(receipt);
}

/**
 * Looks for content whose answer was lost. It is proven only if exactly one item fits in every respect. Finding none
 * proves nothing, because Meta does not promise that its lists are complete.
 */
async function look({ store }: Context, session: Session, sent: SentPost): Promise<{ proven: string | undefined; similar: string[] }> {
  const near = (row: Json, at: number) => {
    const time = Date.parse(String(row["created_time"]));
    return time >= at - MINUTE && time <= at + 10 * MINUTE;
  };
  const candidate = (row: Json) =>
    refOf(row["from"]) === session.pageId && sha256(normalized(String(row["message"] ?? ""))) === sent.textHash && !store.isResult(sent.postId ? "reply_to_comment" : "publish_post", String(row["id"]));
  const proven: string[] = [];
  const similar: string[] = [];
  const sort = (row: Json, proof: boolean) => (proof ? proven : similar).push(String(row["id"]));

  if (sent.postId) {
    const { rows } = await readList(session, `${sent.postId}/comments`, { fields: COMMENT_FIELDS, filter: "stream", order: "reverse_chronological" }, 5);
    for (const row of rows.filter(candidate)) {
      const parent = refOf(row["parent"]);
      if (near(row, sent.at)) sort(row, sent.parents ? sent.parents.includes(parent ?? "") : parent === undefined);
    }
  } else {
    const isOurs = (row: Json) =>
      sent.photoIds ? photosOf(row).some((id) => sent.photoIds!.includes(id)) : refOf(row["application"]) === session.appId;
    const list = async (name: string) => (await readList(session, `${session.pageId}/${name}`, { fields: POST_FIELDS }, 3)).rows.filter(candidate);
    const time = sent.scheduledFor;
    if (time !== undefined) for (const row of await list("scheduled_posts")) sort(row, Number(row["scheduled_publish_time"]) === time && isOurs(row));
    for (const row of await list("published_posts")) if (near(row, time === undefined ? sent.at : time * 1000)) sort(row, isOurs(row));
  }
  return proven.length === 1 ? { proven: proven[0], similar: [] } : { proven: undefined, similar: [...new Set([...proven, ...similar])] };
}

/** The IDs of the photos attached to a post, including those inside a multi-photo attachment. */
function photosOf(row: Json): string[] {
  const walk = (value: unknown): string[] => {
    const rows = isObject(value) && Array.isArray(value["data"]) ? value["data"].filter(isObject) : [];
    return rows.flatMap((item) => [refOf(item["target"]) ?? "", ...walk(item["subattachments"])]);
  };
  return walk(row["attachments"]);
}
