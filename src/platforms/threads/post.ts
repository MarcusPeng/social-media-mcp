import * as z from "zod/v4";
import type { Params } from "./api.ts";
import { ToolError } from "../../errors.ts";

export const id = z.string().regex(/^[1-9][0-9]{0,24}$/, "must be a numeric ID given as a string");

const span = { offset: z.int().min(0).max(9999), length: z.int().min(1).max(10_000) };

export const part = z.strictObject({
  text: z.string().min(1).optional().describe("At most 500 characters. Each emoji counts as its UTF-8 bytes."),
  media: z
    .array(
      z.strictObject({
        type: z.enum(["IMAGE", "VIDEO"]),
        url: z.string().max(2048).describe("Public HTTPS URL without query, credentials or port"),
        alt_text: z.string().min(1).max(1000).optional(),
      }),
    )
    .min(1)
    .max(20)
    .optional(),
  reply_control: z
    .enum(["everyone", "accounts_you_follow", "mentioned_only", "parent_post_author_only", "followers_only"])
    .optional(),
  enable_reply_approvals: z.boolean().optional(),
  is_made_with_ai: z.boolean().optional(),
  is_spoiler_media: z.boolean().optional(),
  is_ghost_post: z.boolean().optional(),
  topic_tag: z.string().min(1).max(50).regex(/^[^.&]*$/, "must not contain . or &").optional(),
  link_attachment: z.string().max(2048).optional(),
  allowlisted_country_codes: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(249).optional(),
  poll_attachment: z
    .strictObject({
      option_a: z.string().min(1).max(25),
      option_b: z.string().min(1).max(25),
      option_c: z.string().min(1).max(25).optional(),
      option_d: z.string().min(1).max(25).optional(),
    })
    .optional(),
  text_entities: z
    .array(z.strictObject({ ...span, entity_type: z.enum(["SPOILER", "spoiler"]) }))
    .min(1)
    .max(10)
    .optional(),
  text_attachment: z
    .strictObject({
      plaintext: z.string().min(1).max(10_000),
      link_attachment_url: z.string().max(2048).optional(),
      text_with_styling_info: z
        .array(
          z.strictObject({
            ...span,
            styling_info: z.array(z.enum(["bold", "italic", "highlight", "underline", "strikethrough"])).min(1).max(5),
          }),
        )
        .min(1)
        .optional(),
    })
    .optional(),
  gif_attachment: z.strictObject({ gif_id: z.string().min(1).max(256), provider: z.literal("GIPHY") }).optional(),
});

export const quotingPart = part.extend({ quote_post_id: id.optional().describe("A post of this account to quote") });

export type Part = z.infer<typeof quotingPart>;
export type Media = NonNullable<Part["media"]>[number];

const EMOJI = /\p{Emoji_Presentation}|\p{Regional_Indicator}|\uFE0F|\u20E3/u;
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Meta's rule: characters count as one, except that an emoji counts as its number of UTF-8 bytes. */
export function threadsLength(text: string): number {
  let length = 0;
  for (const { segment } of graphemes.segment(text)) {
    length += EMOJI.test(segment) ? Buffer.byteLength(segment) : [...segment].length;
  }
  return length;
}

const invalid = (message: string) => new ToolError("INVALID_ARGUMENTS", message);

const PRIVATE_HOST = /\.(local|localhost|internal|test|invalid|home|arpa|lan|onion)$/i;

function checkMedia(url: string): void {
  const match = /^https:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,63})\/[A-Za-z0-9._~%/-]+$/.exec(url);
  if (!match || PRIVATE_HOST.test(match[1]!) || url.includes("..")) {
    throw invalid("Each media URL must be a public HTTPS address without query, fragment, credentials or port.");
  }
}

function checkLink(link: string): void {
  const url = URL.canParse(link) ? new URL(link) : undefined;
  if (url?.protocol !== "https:" || !url.hostname.includes(".") || url.username || url.password || url.port) {
    throw invalid("A link attachment must be a plain HTTPS URL.");
  }
}

function checkSpans(spans: readonly { offset: number; length: number }[] | undefined, text: string): void {
  let end = 0;
  for (const { offset, length } of [...(spans ?? [])].sort((a, b) => a.offset - b.offset)) {
    if (offset < end) throw invalid("Text ranges must not overlap.");
    end = offset + length;
  }
  if (end > [...text].length) throw invalid("A text range goes past the end of the text.");
}

/** Rules that Meta would otherwise reject after part of a thread is already public. */
export function checkPart(item: Part, place: { reply: boolean; only: boolean }): void {
  const text = item.text ?? "";
  const media = item.media ?? [];
  const attachment = item.text_attachment;
  if (!text.trim() && !media.length && !item.gif_attachment && !attachment) {
    throw invalid("Each part needs text, media, a GIF or a text attachment.");
  }
  const length = threadsLength(text);
  if (length > 500) throw invalid(`The text counts as ${length} characters. Threads allows 500, and emoji count as their UTF-8 bytes.`);
  for (const { url } of media) checkMedia(url);
  if (item.poll_attachment?.option_d && !item.poll_attachment.option_c) throw invalid("option_d needs option_c.");

  const attached = [item.poll_attachment, item.gif_attachment, attachment, item.link_attachment].filter(Boolean).length;
  if (item.quote_post_id && item.link_attachment) throw invalid("A quote cannot be combined with a link attachment.");
  const linkWithText = attached === 2 && attachment && item.link_attachment && !attachment.link_attachment_url;
  if (media.length ? attached > 0 : attached > 1 && !linkWithText) throw invalid("These attachments cannot be combined.");
  if (item.is_spoiler_media && !media.length) throw invalid("is_spoiler_media needs media.");
  if (item.is_ghost_post) {
    const extra = Object.keys(item).some((key) => !["text", "is_ghost_post", "text_entities"].includes(key));
    if (place.reply || !place.only || extra) throw invalid("A ghost post must be a single text-only main post.");
  }

  const links = new Set<string>();
  for (const link of [item.link_attachment, attachment?.link_attachment_url]) {
    if (link === undefined) continue;
    checkLink(link);
    links.add(link);
  }
  const everything = [text, attachment?.plaintext ?? "", ...links].join("\n");
  for (const [link] of everything.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"]+/gi)) links.add(link);
  if (links.size > 5) throw invalid("Threads allows at most 5 different links.");
  // Threads turns a link to a Threads post into a quote. Quotes go through quote_post_id, which is checked.
  if (/(?:^|[^a-z0-9-])threads\.(?:com|net)\//i.test(everything)) throw invalid("Links to Threads posts are not allowed.");
  checkSpans(item.text_entities, text);
  checkSpans(attachment?.text_with_styling_info, attachment?.plaintext ?? "");
}

export const mediaParams = (item: Media): Params => ({
  media_type: item.type,
  [item.type === "IMAGE" ? "image_url" : "video_url"]: item.url,
  alt_text: item.alt_text,
});

/** Everything except media, in the form the container endpoint expects. */
export function optionParams({ media: _media, allowlisted_country_codes: countries, ...options }: Part): Params {
  const params: Params = { allowlisted_country_codes: countries?.join(",") };
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) params[key] = typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  return params;
}

/** For comparing texts regardless of case, spacing and character variants. */
export const normalized = (text: string) => text.normalize("NFKC").toLowerCase().trim().split(/\s+/).join(" ");
