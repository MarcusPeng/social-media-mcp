import { randomUUID } from "node:crypto";
import * as z from "zod/v4";
import type { Clock } from "../../clock.ts";
import { ApiError, causeOf, ToolError } from "../../errors.ts";
import type { Json } from "../../meta.ts";
import type { PartState, Receipt, SentPost, Store } from "../../store.ts";
import { accountFields, canonical, checkMedia, checkReadable, control, normalized, sha256 } from "../../write.ts";
import { dataOf, invalid as unexpected, request } from "./api.ts";
import type { XConfig } from "./config.ts";
import { estimate } from "./costs.ts";
import { id, mediaOf, ownPostsBetween, parentOf, textOf } from "./read.ts";
import { type Account, missingScopes, type Session } from "./session.ts";
import { cashtagsIn, linksIn, MAX_LENGTH, replaceLinks, xLength } from "./text.ts";

const part = z.strictObject({
  text: z.string().min(1).max(25_000).optional().describe("At most 280 characters as X counts them, or 25,000 with X Premium. Links go in the text"),
  media: z
    .array(z.strictObject({
      type: z.literal("IMAGE"),
      url: z.string().max(2048).describe("Public HTTPS URL of a JPEG, PNG or WEBP without query, credentials or port. At most 5 MB"),
      alt_text: z.string().min(1).max(1000).optional(),
    }))
    .min(1)
    .max(20)
    .optional()
    .describe("X documents up to 20 images. Other clients stop at 4, because X used to refuse more"),
});
type Part = z.infer<typeof part>;

export const publishSchema = z.strictObject({
  parts: z.array(part).min(1).max(12).describe("Posted in order as a thread. Each later part replies to the one before it."),
  ...control,
});

export interface Context {
  config: XConfig;
  store: Store;
  clock: Clock;
}

const MINUTE = 60_000;
const DUPLICATE_WINDOW = 30 * 24 * 60 * MINUTE;
const PUBLISH_LOCK_WAIT = 10_000;
const MAX_IMAGE = 5 * 1024 * 1024;
const OPERATION = "publish_post";

const invalid = (message: string) => new ToolError("INVALID_ARGUMENTS", message);

/** For comparing a text with what X shows later: X adds https:// to links, and sometimes a slash. */
const comparable = (text: string) =>
  normalized(replaceLinks(text.normalize("NFC"), (url) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "")));

function checkPart({ text, media = [] }: Part, label: string): void {
  if (!text?.trim() && !media.length) throw invalid(`${label} needs text or media.`);
  if (text !== undefined && !text.trim()) throw invalid(`The text of ${label} is empty.`);
  for (const { url } of media) checkMedia(url);
  const tags = cashtagsIn(text ?? "");
  if (tags.length > 1) throw invalid(`${label} contains ${tags.join(" and ")}. X accepts only one such stock symbol per post through its API.`);
  for (const { url } of linksIn(text ?? "")) {
    if (/^(https?:\/\/)?([a-z0-9-]+\.)*(x|twitter)\.com\/[^?#]*\/?status(es)?\/\d/i.test(url)) {
      throw invalid(`${label} links to a post on X, which would quote it. X does not allow quotes through its API without an Enterprise contract.`);
    }
  }
}

const labelOf = (index: number) => `Part ${index + 1}`;

/** The account decides how long a post may be, so this needs the account that was just checked. */
function checkLength(parts: Part[], { premium }: Account): void {
  for (const [index, { text = "" }] of parts.entries()) {
    const length = xLength(text);
    if (length > MAX_LENGTH && !premium) {
      throw invalid(`${labelOf(index)} counts ${length} characters, and X allows ${MAX_LENGTH} for an account without X Premium.`);
    }
  }
}

export function requireWriting(session: Session): void {
  const missing = missingScopes(session.scopes);
  if (missing.length) throw new ToolError("MISSING_PERMISSIONS", "The X login lacks a permission for this. A person must log in again.", { missing });
}

const costOf = (parts: Part[]): Json => {
  const media = parts.flatMap((item) => item.media ?? []);
  const linked = parts.filter(({ text = "" }) => linksIn(text).length).length;
  return estimate({
    post: parts.length - linked, post_with_link: linked, image_upload: media.length,
    alt_text: media.filter(({ alt_text }) => alt_text).length, account_check: 1,
  });
};

/** One part as a person would check it. */
function readable({ text = "", media = [] }: Part, index: number): Json {
  return { part: index + 1, text, characters: xLength(text), links: linksIn(text).map(({ url }) => url), media };
}

const isLost = (state: PartState) => state.sent !== undefined && !state.postId;

/**
 * X names the problem when it checks a request. A 403 without a name can come after the post was made: for a copy of a
 * post that X already has, or while its spam filter holds the post back and shows it later.
 */
const isRefusal = (error: unknown): boolean => {
  if (!(error instanceof ApiError) || !error.rejected) return false;
  const { http_status: status, type } = (error.details["meta"] ?? {}) as Json;
  return status !== 403 || String(type).includes("/problems/");
};
const idsOf = (receipt: Receipt) => receipt.parts.flatMap(({ postId }) => postId ?? []);

export async function publish(context: Context, open: () => Promise<Account>, args: z.infer<typeof publishSchema>): Promise<Json> {
  const { config, store } = context;
  const { mode, preview_id: given, parts } = args;
  parts.forEach((item, index) => checkPart(item, labelOf(index)));
  const scope = canonical({ profile: config.profile, user_id: config.userId, operation: "x_publish_post", arguments: { parts } });
  checkReadable(scope);
  // The profile name is only a label. The user ID is what binds a preview to one account.
  const previewId = sha256(canonical({ platform: "x", user_id: config.userId, operation: OPERATION, arguments: { parts } }));
  const root = parts[0]!;
  const fingerprint = sha256(canonical({ operation: OPERATION, text: comparable(root.text ?? ""), media: root.media?.map(({ url }) => url) }));

  if (mode !== "execute") {
    if (given !== undefined) throw invalid("preview_id goes with mode=execute.");
    const account = await open();
    checkLength(parts, account);
    const last = store.latestReceipt(fingerprint);
    const resumes = last?.previewId === previewId && last.outcome !== "published" && last.parts.some(({ sent }) => sent);
    const unsent = resumes ? parts.filter((_item, index) => !last.parts[index]!.sent) : parts;
    const mentions = parts.some(({ text = "" }) => /(?<![\w@＠])[@＠]\w/.test(text));
    return {
      locked: true, preview_id: previewId, username: account.username, scope, executed: false,
      ...accountFields("X", account.username, account.userId),
      content: parts.map(readable),
      estimated_cost: costOf(unsent),
      ...(mentions ? { mention_note: "X restricts mentions of other accounts through its API, so it may refuse this." } : {}),
      ...(resumes ? { next_step: "An earlier call with these arguments did not finish. Execute to continue it. It will not post twice. The cost is for the missing parts." } : {}),
    };
  }
  if (given !== previewId) {
    throw new ToolError(
      "LOCKED_MATCHING_PREVIEW_REQUIRED",
      "preview_id does not match these arguments on this account. Preview them again and check the result.",
    );
  }
  const account = await open();
  requireWriting(account);
  // Held for the whole operation. An unfinished receipt seen under this lock was left by a crash.
  return store.withLock("publish", PUBLISH_LOCK_WAIT, () => execute(context, account, parts, previewId, fingerprint));
}

async function execute(context: Context, account: Account, parts: Part[], previewId: string, fingerprint: string): Promise<Json> {
  const { store, clock } = context;
  const save = (receipt: Receipt) => {
    receipt.updatedAt = clock.now();
    store.updateReceipt(receipt);
  };
  const isRecent = (receipt: Receipt) => clock.now() - receipt.createdAt < DUPLICATE_WINDOW;
  const done = (receipt: Receipt): Json => ({ completed: true, confirmed_ids: idsOf(receipt) });

  // Earlier attempts that could be confused with this one are settled first.
  const rootHash = sha256(comparable(parts[0]!.text ?? ""));
  for (const receipt of store.openReceipts(OPERATION).filter(isRecent)) {
    const [root] = receipt.parts;
    if (receipt.fingerprint !== fingerprint && !(parts[0]!.text && isLost(root!) && root!.sent!.textHash === rootHash)) continue;
    const lost = receipt.parts.find(isLost);
    if (lost) {
      const { proven, similar } = await look(context, account, lost.sent!);
      if (!proven && receipt.previewId === previewId) {
        return problem(receipt, { code: "NOT_FOUND_YET", message: "An earlier call lost its answer, and the posts of the account do not prove what became of it. Nothing was sent now." }, similar);
      }
      if (!proven) {
        throw new ToolError(
          "EARLIER_ATTEMPT_UNRESOLVED",
          "An earlier attempt with the same opening is still unresolved. Repeat that exact call to look for it, or change the text. Nothing was sent now.",
          similar.length ? { similar_ids: similar } : {},
        );
      }
      lost.postId = proven;
    }
    receipt.outcome = outcomeOf(receipt);
    save(receipt);
    if (receipt.previewId === previewId && receipt.outcome === "published") return done(receipt);
  }

  const earlier = store.latestReceipt(fingerprint);
  const resumes = earlier?.previewId === previewId && (earlier.outcome === "partial" || earlier.outcome === "failed");
  if (earlier && !resumes && earlier.outcome !== "failed" && isRecent(earlier)) {
    throw new ToolError("DUPLICATE_ALREADY_PUBLISHED", "Content with the same opening was already posted in the last 30 days. Nothing was sent now.", {
      confirmed_ids: idsOf(earlier),
      outcome: earlier.outcome,
      recorded_at: new Date(earlier.updatedAt).toISOString(),
    });
  }

  // Everything that can be checked is checked before the first part becomes public.
  const missing = parts.map((_item, index) => !resumes || !earlier.parts[index]!.postId);
  checkLength(parts.map((item, index) => (missing[index] ? item : {})), account);
  const images = await Promise.all(parts.map((item, index) => Promise.all((missing[index] ? item.media ?? [] : []).map(({ url }) => download(url)))));

  // The durable record exists before the first request that changes anything.
  const now = clock.now();
  const receipt = resumes ? earlier : store.addReceipt({
    fingerprint, previewId, operation: OPERATION, outcome: "in_progress", day: new Date(now).toISOString().slice(0, 10),
    createdAt: now, updatedAt: now, parts: parts.map(() => ({})),
  });
  receipt.outcome = "in_progress";
  save(receipt);
  try {
    let parent: string | undefined;
    for (const [index, item] of parts.entries()) {
      const state = receipt.parts[index]!;
      if (!state.postId) {
        const photoIds = await Promise.all(images[index]!.map((image, position) => upload(account, image, item.media![position]!.alt_text)));
        state.sent = {
          at: clock.now(), textHash: sha256(comparable(item.text ?? "")), ...(photoIds.length ? { photoIds } : {}), ...(parent ? { parents: [parent] } : {}),
        };
        save(receipt);
        state.postId = await send(account, item, state.sent).catch((error: unknown) => {
          // Only a clear refusal proves that nothing was posted.
          if (isRefusal(error)) delete state.sent;
          throw error;
        });
        save(receipt);
      }
      parent = state.postId;
    }
  } catch (error) {
    receipt.outcome = outcomeOf(receipt);
    save(receipt);
    return problem(receipt, causeOf(error));
  }
  receipt.outcome = "published";
  save(receipt);
  return done(receipt);
}

function outcomeOf({ parts }: Receipt): "published" | "partial" | "failed" | "uncertain" {
  if (parts.some(isLost)) return "uncertain";
  if (parts.every(({ postId }) => postId)) return "published";
  return parts.some(({ postId }) => postId) ? "partial" : "failed";
}

function problem(receipt: Receipt, cause: Json, similar: string[] = []): Json {
  const [error, next_step] = {
    uncertain: ["PUBLISH_UNCERTAIN", "The last part may or may not be public. Repeat this exact call to look for it, and to post what is missing after it. " +
      "It will not be sent again for 30 days. If a person has checked on X that it is missing, it can be sent with a changed text."],
    partial: ["PARTIALLY_PUBLISHED", "Some parts are public. Repeat this exact call to continue with the missing ones."],
    failed: ["PUBLISH_FAILED", "Nothing was published. Correct the cause, or repeat this exact call."],
  }[outcomeOf(receipt) as "uncertain" | "partial" | "failed"] as [string, string];
  return { completed: false, confirmed_ids: idsOf(receipt), error, cause, ...(similar.length ? { similar_ids: similar } : {}), next_step };
}

async function send(session: Session, { text }: Part, { photoIds, parents }: SentPost): Promise<string> {
  const post = dataOf(await request("POST", "tweets", session.authorization, {
    body: {
      ...(text === undefined ? {} : { text }),
      ...(photoIds ? { media: { media_ids: photoIds } } : {}),
      ...(parents ? { reply: { in_reply_to_tweet_id: parents[0] } } : {}),
    },
    // Only against copies of this one request on its way. X does not promise to use it, so nothing here relies on it.
    headers: { "idempotency-key": randomUUID() },
  }));
  if (!id.safeParse(post["id"]).success) throw unexpected("no valid post ID");
  return post["id"] as string;
}

/** X does not fetch images itself, so they are downloaded here and then uploaded. */
async function download(url: string): Promise<Blob> {
  const fail = (why: string) => new ToolError("MEDIA_NOT_USABLE", `The image ${url} cannot be used: ${why}. Nothing was sent.`);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(MINUTE) });
    if (!response.ok || !response.body) throw fail(`its server answered ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_IMAGE) throw fail("it is larger than 5 MB");
      chunks.push(chunk);
    }
    bytes = new Uint8Array(Buffer.concat(chunks));
  } catch (error) {
    throw error instanceof ToolError ? error : fail("it could not be downloaded, or its address redirects to another one");
  }
  const start = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
  const type = start.startsWith("\xFF\xD8\xFF") ? "jpeg" : start.startsWith("\x89PNG\r\n") ? "png" : /^RIFF.{4}WEBP/s.test(start) ? "webp" : undefined;
  if (!type) throw fail("it is not a JPEG, PNG or WEBP");
  return new Blob([bytes], { type: `image/${type}` });
}

/** An upload is not public, and X deletes it after a day if no post uses it. So losing one is harmless. */
async function upload(session: Session, image: Blob, altText: string | undefined): Promise<string> {
  const form = new FormData();
  form.set("media_category", "tweet_image");
  form.set("media", image, `image.${image.type.split("/")[1]}`);
  const { id: mediaId } = dataOf(await request("POST", "media/upload", session.authorization, { body: form, timeoutMs: 2 * MINUTE }));
  if (typeof mediaId !== "string" || !id.safeParse(mediaId).success) throw unexpected("no valid media ID");
  if (altText) await request("POST", "media/metadata", session.authorization, { body: { id: mediaId, metadata: { alt_text: { text: altText } } } });
  return mediaId;
}

/**
 * Looks for a post whose answer was lost. It is proven only if exactly one new post fits in every respect. Finding none
 * proves nothing, because X does not promise that a new post is listed at once.
 */
async function look({ store, clock }: Context, session: Session, sent: SentPost): Promise<{ proven: string | undefined; similar: string[] }> {
  const rows = await ownPostsBetween(session, sent.at - MINUTE, sent.at + 10 * MINUTE, clock) ?? [];
  const candidates = rows.filter((row) => parentOf(row) === sent.parents?.[0] && !store.isResult(OPERATION, String(row["id"])));
  const fits = candidates.filter((row) => {
    const media = mediaOf(row).map((key) => key.split("_").at(-1)!);
    return sha256(comparable(textOf(row))) === sent.textHash && media.length === (sent.photoIds?.length ?? 0) && media.every((key) => sent.photoIds!.includes(key));
  });
  return fits.length === 1 ? { proven: String(fits[0]!["id"]), similar: [] } : { proven: undefined, similar: candidates.map((row) => String(row["id"])) };
}
