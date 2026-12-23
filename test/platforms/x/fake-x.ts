import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { linksIn } from "../../../src/platforms/x/text.ts";

export interface FakeAccount {
  id: string;
  username: string;
  plan?: string;
}
export interface FakePost {
  id: string;
  author: string;
  text: string;
  created: number;
  parent?: string | undefined;
  repostOf?: string;
  media: string[];
}
export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  headers: Headers;
}
export type Reply = { status?: number; body: unknown; headers?: Record<string, string> };
/** "drop": the answer is lost. "refuse": the connection is never made. */
export type Answer = Reply | "drop" | "refuse" | undefined;

export const ALL_SCOPES = ["media", "offline.access", "tweet.read", "tweet.write", "users.read"];
export const CLIENT_ID = "ZmFrZS1jbGllbnQtaWQtMDE6MTpjaQ";
export const DANA: FakeAccount = { id: "1900000000000000017", username: "dana_example", plan: "None" };
export const ERIN: FakeAccount = { id: "1900000000000000019", username: "erin_example" };
export const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const problem = (status: number, kind: string, detail: string, more: Record<string, unknown> = {}): Reply =>
  ({ status, headers: { "x-request-id": "fake-request" }, body: { type: `https://api.x.com/2/problems/${kind}`, title: kind, detail, status, ...more } });

/** Refusals as X's users reported them. A 403 like this names no problem type. */
export const forbidden = (detail: string): Reply => ({ status: 403, body: { detail, type: "about:blank", title: "Forbidden", status: 403 } });
export const DUPLICATE = forbidden("You are not allowed to create a Tweet with duplicate content.");
export const HELD_BACK = forbidden("Your account is not permitted to access this feature.");
export const TOO_MANY: Reply = {
  status: 429, headers: { "retry-after": "60" },
  body: { title: "Too Many Requests", type: "about:blank", status: 429, detail: "Rate limit reached.", limit_scope: "user", limit_window: "15m", limit: 100, remaining: 0, retry_after: 60 },
};
export const NO_CREDITS = problem(402, "credits-depleted", "Your account has no credits.", { billing_url: "https://console.x.com" });

/** An in-memory X that answers as documented on 2026-12-24. No test ever reaches the real one. */
export class FakeX {
  now = Date.UTC(2030, 0, 10, 12);
  account = DANA;
  posts = new Map<string, FakePost>();
  media = new Map<string, { type: string; alt?: string }>();
  /** Addresses of images on other hosts. */
  images = new Map<string, Buffer>([["https://images.example.com/a.png", PNG], ["https://images.example.com/b.png", PNG]]);
  /** The app's secret, if it is a confidential one. */
  secret: string | undefined;
  grantedScopes = ALL_SCOPES;
  /** What a login in the browser produced, by code. */
  codes = new Map<string, { challenge: string; redirect: string; account: FakeAccount }>();
  tokens = new Map<string, { account: FakeAccount; expires: number; scopes: string[] }>();
  /** Refresh tokens that were not used yet. */
  refreshTokens = new Map<string, { account: FakeAccount; scopes: string[] }>();
  calls: Call[] = [];
  before: (call: Call) => Answer | Promise<Answer> = () => undefined;
  /** Runs after the request took effect. */
  after: (call: Call) => Answer | Promise<Answer> = () => undefined;
  private next = 1_950_000_000_000_000_001n; // above 2^53

  readonly clock = { now: () => this.now, sleep: async (ms: number) => void (this.now += ms) };
  newId = (): string => String(this.next++);
  static readonly problem = problem;

  issue(account = this.account, scopes = this.grantedScopes) {
    const [access, refresh] = [`fake-access-token-${this.newId()}`, `fake-refresh-token-${this.newId()}`];
    this.tokens.set(access, { account, expires: this.now + 7_200_000, scopes });
    this.refreshTokens.set(refresh, { account, scopes });
    return { token_type: "bearer", expires_in: 7200, access_token: access, refresh_token: refresh, scope: scopes.join(" ") };
  }

  /** What the browser is sent back to after a person approved the address that login printed. */
  approve(address: string, account = this.account): string {
    const query = new URL(address).searchParams;
    const code = `code-${this.newId()}`;
    this.codes.set(code, { challenge: query.get("code_challenge")!, redirect: query.get("redirect_uri")!, account });
    return `${query.get("redirect_uri")}?${new URLSearchParams({ state: query.get("state")!, code })}`;
  }

  addPost(text: string, options: Partial<FakePost> = {}): FakePost {
    const post = { id: this.newId(), author: this.account.id, text, created: this.now, media: [], ...options };
    this.posts.set(post.id, post);
    return post;
  }

  count = (method: string, path: string) => this.calls.filter((call) => call.method === method && call.path === path).length;
  get texts() {
    return [...this.posts.values()].map(({ text }) => text);
  }

  install(): () => void {
    const previous = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const target = new URL(url);
      if (target.hostname === "127.0.0.1") return previous(url, init);
      if (!init.signal || !["manual", "error"].includes(init.redirect!)) throw new Error("unsafe request options");
      const request = new Request(url, init);
      const answer = await this.answer(target, request.method, request.headers, Buffer.from(await request.arrayBuffer()));
      if (answer === "drop") throw new TypeError(`fetch failed for ${url}`, { cause: Object.assign(new Error(), { code: "ECONNRESET", syscall: "read" }) });
      if (answer === "refuse") throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ENOTFOUND", syscall: "getaddrinfo" }) });
      return new Response(answer.body instanceof Buffer ? new Uint8Array(answer.body) : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body),
        { status: answer.status ?? 200, headers: answer.headers ?? {} });
    }) as typeof fetch;
    return () => {
      globalThis.fetch = previous;
    };
  }

  async answer(url: URL, method: string, headers: Headers, raw: Buffer): Promise<Exclude<Answer, undefined>> {
    if (url.origin !== "https://api.x.com") {
      const image = this.images.get(url.href);
      return image ? { body: image } : { status: 404, body: "" };
    }
    const type = headers.get("content-type") ?? "";
    const body = !raw.length ? undefined
      : type.startsWith("application/json") ? JSON.parse(raw.toString())
        : Object.fromEntries(await new Response(new Uint8Array(raw), { headers: { "content-type": type } }).formData());
    const call = { method, path: url.pathname.replace("/2/", ""), query: url.searchParams, body, headers };
    this.calls.push(call);
    const early = await this.before(call);
    if (early) return early;
    const normal = this.handle(call);
    return (await this.after(call)) ?? normal;
  }

  private token({ body, headers }: Call): Reply {
    const refuse = (error: string, error_description: string, status = 400): Reply => ({ status, body: { error, error_description } });
    const basic = headers.get("authorization");
    const proven = this.secret
      ? basic === `Basic ${Buffer.from(`${CLIENT_ID}:${this.secret}`).toString("base64")}` && !body.client_id
      : !basic && body.client_id === CLIENT_ID;
    if (!proven) return refuse("unauthorized_client", "Missing valid authorization header", 401);
    if (body.grant_type === "refresh_token") {
      const grant = this.refreshTokens.get(body.refresh_token);
      if (!grant) return refuse("invalid_request", "Value passed for the token was invalid.");
      this.refreshTokens.delete(body.refresh_token);
      return { body: this.issue(grant.account, grant.scopes) };
    }
    const code = this.codes.get(body.code);
    this.codes.delete(body.code);
    if (!code || code.redirect !== body.redirect_uri || code.challenge !== createHash("sha256").update(body.code_verifier).digest("base64url")) {
      return refuse("invalid_request", "Value passed for the authorization code was invalid.");
    }
    return { body: this.issue(code.account) };
  }

  /** X replaces every link in the text by a short one, adds one for media, and escapes three characters. */
  private row(post: FakePost) {
    const urls: Record<string, unknown>[] = [];
    let text = post.text;
    for (const { url } of linksIn(post.text)) {
      const short = `https://t.co/${`a${urls.length}`.padEnd(10, "x")}`;
      urls.push({ url: short, expanded_url: /^https?:/i.test(url) ? url : `http://${url}`, display_url: url });
      text = text.replace(url, () => short);
    }
    if (post.media.length) {
      urls.push({ url: "https://t.co/mediaxxxxx", expanded_url: `https://x.com/${this.account.username}/status/${post.id}/photo/1`, media_key: `3_${post.media[0]}` });
      text += " https://t.co/mediaxxxxx";
    }
    const references = [...(post.parent ? [{ type: "replied_to", id: post.parent }] : []), ...(post.repostOf ? [{ type: "retweeted", id: post.repostOf }] : [])];
    return {
      id: post.id, author_id: post.author, conversation_id: post.parent ?? post.id, created_at: new Date(post.created).toISOString(),
      text: text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"), entities: { urls },
      ...(references.length ? { referenced_tweets: references } : {}),
      ...(post.media.length ? { attachments: { media_keys: post.media.map((id) => `3_${id}`) } } : {}),
    };
  }

  private includes(posts: FakePost[], query: URLSearchParams) {
    return {
      ...(query.get("expansions")?.includes("attachments.media_keys") ? {
        media: posts.flatMap(({ media }) => media).map((id) => ({ media_key: `3_${id}`, type: "photo", url: `https://pbs.example/${id}`, alt_text: this.media.get(id)?.alt })),
      } : {}),
      ...(query.get("expansions")?.includes("author_id") ? { users: [DANA, ERIN].map(({ id, username }) => ({ id, username, name: "Name" })) } : {}),
    };
  }

  private list(posts: FakePost[], query: URLSearchParams): Reply {
    const size = Number(query.get("max_results"));
    if (size < 5 || size > 100) return problem(400, "invalid-request", "max_results");
    const [from, to] = [query.get("start_time"), query.get("end_time")];
    if (to && Date.parse(to) > this.now - 10_000) return problem(400, "invalid-request", "'end_time' must be a minimum of 10 seconds prior to the request time");
    const rows = posts.filter(({ created }) => (!from || created >= Date.parse(from)) && (!to || created < Date.parse(to))).reverse();
    const start = Number(query.get("pagination_token")?.slice(4) ?? 0);
    const page = rows.slice(start, start + size);
    return { body: {
      ...(page.length ? { data: page.map((post) => this.row(post)), includes: this.includes(page, query) } : {}),
      meta: {
        result_count: page.length, ...(start + size < rows.length ? { next_token: `page${start + size}` } : {}),
        ...(start ? { previous_token: `page${Math.max(0, start - size)}` } : {}),
      },
    } };
  }

  private handle(call: Call): Reply {
    const { method, path, query, body, headers } = call;
    if (path === "oauth2/token") return this.token(call);
    const token = this.tokens.get(headers.get("authorization")?.slice(7) ?? "");
    if (!token || token.expires <= this.now) return { status: 401, body: { title: "Unauthorized", type: "about:blank", status: 401, detail: "Unauthorized" } };
    const { account } = token;
    if (path === "users/me") {
      return { body: { data: { id: account.id, username: account.username, name: "Name", description: "About", ...(account.plan ? { subscription_type: account.plan } : {}) } } };
    }
    const all = [...this.posts.values()];
    if (path === `users/${account.id}/tweets`) {
      const exclude = query.get("exclude") ?? "";
      return this.list(all.filter((post) => post.author === account.id && !(exclude.includes("replies") && post.parent) && !(exclude.includes("retweets") && post.repostOf)), query);
    }
    if (path === `users/${account.id}/mentions`) return this.list(all.filter(({ text }) => text.includes(`@${account.username}`)), query);
    if (path === "media/upload" && method === "POST") {
      const unknown = Object.keys(body).filter((key) => !["media", "media_category", "additional_owners"].includes(key));
      if (unknown.length || !body.media || body.media_category !== "tweet_image") return problem(400, "invalid-request", `Invalid body: ${unknown}`);
      const id = this.newId();
      this.media.set(id, { type: body.media.type });
      return { body: { data: { id, media_key: `3_${id}`, expires_after_secs: 86400 } } };
    }
    if (path === "media/metadata") {
      this.media.get(body.id)!.alt = body.metadata.alt_text.text;
      return { body: { data: { id: body.id } } };
    }
    if (path === "tweets" && method === "POST") {
      const parent = body.reply?.in_reply_to_tweet_id;
      if (parent && !this.posts.has(parent)) return problem(403, "not-authorized-for-resource", "You can only reply to or quote posts where you are mentioned or are the author.");
      const post = this.addPost(body.text ?? "", { author: account.id, parent, media: body.media?.media_ids ?? [] });
      return { status: 201, body: { data: { id: post.id, text: post.text, edit_history_tweet_ids: [post.id] } } };
    }
    const post = this.posts.get(path.replace("tweets/", ""));
    const gone = { errors: [{ type: "https://api.x.com/2/problems/resource-not-found", title: "Not Found Error", detail: "Could not find post" }] };
    if (!post) return method === "GET" ? { body: gone } : { status: 404, body: gone };
    if (method === "GET") return { body: { data: this.row(post), includes: this.includes([post], query) } };
    if (post.author !== account.id) return problem(403, "not-authorized-for-resource", "Not yours");
    this.posts.delete(post.id);
    return { body: { data: { deleted: true } } };
  }

  /** Lets child processes use this instance. See fake-fetch.ts. */
  async listen(): Promise<{ port: number; server: Server }> {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { "x-fake-origin": origin, ...rest } = request.headers as Record<string, string>;
      const answer = await this.answer(new URL(request.url!, origin), request.method!, new Headers(rest), Buffer.concat(chunks));
      if (answer === "drop" || answer === "refuse") return void request.socket.destroy();
      response.writeHead(answer.status ?? 200, answer.headers);
      response.end(answer.body instanceof Buffer ? answer.body : JSON.stringify(answer.body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, server };
  }
}
