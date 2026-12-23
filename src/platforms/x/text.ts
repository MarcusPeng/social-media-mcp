import { domainToASCII } from "node:url";
import { TLDS } from "./tlds.ts";

// Follows the rules that X publishes as twitter-text (version 3 of its configuration): most scripts count 1 per character,
// others 2, every emoji 2 and every link 23. X also turns an address without https:// into a link.
// See https://docs.x.com/fundamentals/counting-characters and https://github.com/twitter/twitter-text

export const MAX_LENGTH = 280;
const LINK_LENGTH = 23;

const MARKS = "\\u202A-\\u202E\\u061C\\u200E\\u200F\\u2066-\\u2069\\uFEFF\\uFFFE\\uFFFF";
const LETTER = `[^\\s\\x85\\u180E${MARKS}!'#%&()*+,\\\\\\-./:;<=>?@\\[\\]^_{|}~$]`;
const LATIN = "a-z0-9\\xC0-\\xD6\\xD8-\\xF6\\xF8-\\u024F\\u0253\\u0254\\u0256\\u0257\\u0259\\u025B\\u0263\\u0268\\u026F\\u0272\\u0289\\u028B\\u02BB\\u0300-\\u036F\\u1E00-\\u1EFF";
const TLD = `(?:(?:${[...TLDS].sort((a, b) => b.length - a.length).join("|")})(?![a-z0-9@+-])|xn--[a-z0-9-]+)`;
const DOMAIN = `(?:${LETTER}(?:[_-]*${LETTER}){0,62}\\.){0,20}${LETTER}(?:-*${LETTER}){0,62}\\.${TLD}`;
const IN_PATH = `[${LATIN}\\u0400-\\u04FF!*';:=+,.$/%#\\[\\]\\-\\u2013_~@|&]`;
/** Brackets belong to an address only in pairs, at most two levels deep. */
const PAIR = `\\((?:${IN_PATH}+|${IN_PATH}*\\(${IN_PATH}+\\)${IN_PATH}*)\\)`;
const PATH = `/(?:(?:${IN_PATH}|${PAIR})*(?:[${LATIN}\\u0400-\\u04FF+\\-=_#/]|${PAIR}))?`;
const QUERY = "\\?[a-z0-9!?*'@();:&=+$/%#\\[\\]\\-_.,~|]*[a-z0-9\\-_&=#/]";
const LINK = new RegExp(`(^|[^a-z0-9@＠$#＃])(https?://)?(${DOMAIN})(?::[0-9]+)?(${PATH})?(?:${QUERY})?`, "gi");
const LATIN_DOMAIN = new RegExp(`(?:[${LATIN}-]+\\.)+${TLD}`, "gi");
const SHORT_LINK = new RegExp(`^https?://t\\.co/([a-z0-9]+)(?:${QUERY})?`, "i");

export interface Link {
  url: string;
  start: number;
}

/** The addresses that X would turn into links, in order. */
export function linksIn(text: string): Link[] {
  const links: Link[] = [];
  if (!text.includes(".")) return links;
  for (const match of text.matchAll(LINK)) {
    const [whole, before, protocol, domain, path] = match as unknown as [string, string, string?, string?, string?];
    const url = whole.slice(before.length);
    const start = match.index + before.length;
    if (domain!.split(".").some((label) => domainToASCII(label).length > 63 || /^xn--.*[^\x00-\x7F]/i.test(label))) continue;
    if (protocol) {
      const [short, slug = ""] = SHORT_LINK.exec(url) ?? [];
      if (slug.length <= 40) links.push({ url: short ?? url, start });
      continue;
    }
    // Without https://, only the Latin part counts, so that a sentence in another script next to it does not.
    if (/[-_./]$/.test(before)) continue;
    const domains = [...domain!.matchAll(LATIN_DOMAIN)].map(({ 0: found, index }) => ({ url: found, start: start + index }));
    const last = domains.at(-1);
    if (last && path) last.url = text.slice(last.start, start + url.length);
    links.push(...domains);
  }
  return links;
}

/** The text with each link replaced by what `change` returns for it. */
export function replaceLinks(text: string, change: (url: string) => string): string {
  let result = "";
  let end = 0;
  for (const { url, start } of linksIn(text)) {
    result += text.slice(end, start) + change(url);
    end = start + url.length;
  }
  return result + text.slice(end);
}

const EMOJI = /^(?:\p{RGI_Emoji}|\p{RI}{2}|[0-9#*]\uFE0F?\u20E3|\p{Emoji_Presentation})/v;
const isSingle = (code: number) =>
  code <= 0x10FF || (code >= 0x2000 && code <= 0x200D) || (code >= 0x2010 && code <= 0x201F) || (code >= 0x2032 && code <= 0x2037);

/** How many of the 280 characters X counts for this text. */
export function xLength(text: string): number {
  let length = 0;
  const rest = replaceLinks(text.normalize("NFC"), () => {
    length += LINK_LENGTH;
    return "";
  });
  for (let index = 0; index < rest.length;) {
    const emoji = EMOJI.exec(rest.slice(index, index + 40))?.[0];
    const code = rest.codePointAt(index)!;
    length += emoji || !isSingle(code) ? 2 : 1;
    index += emoji?.length ?? (code > 0xFFFF ? 2 : 1);
  }
  return length;
}

/** The stock symbols such as $ABC that X would link. */
export const cashtagsIn = (text: string): string[] =>
  [...text.matchAll(/(?<=^|[\s\x85\u180E])\$[a-z]{1,6}(?:[._][a-z]{1,2})?(?=$|[\s!'#%&()*+,\\\-./:;<=>?@[\]^_{|}~$])/gi)].map(([tag]) => tag);
