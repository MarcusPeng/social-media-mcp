import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakePage {
  id: string;
  name: string;
}
interface FakeToken {
  owner: FakePage;
  type: "PAGE" | "USER";
  scopes: string[];
  app: string;
  expires: number;
  granular?: { scope: string; target_ids?: string[] }[];
}
export interface FakePost {
  id: string;
  from: string;
  message?: string | undefined;
  link?: string | undefined;
  photos: string[];
  app: string;
  created: number;
  scheduled?: number;
}
export interface FakeComment {
  id: string;
  post: string;
  parent?: string;
  from: string;
  message: string;
  created: number;
  hidden: boolean;
  canHide: boolean;
}
export interface Call {
  method: string;
  path: string;
  params: URLSearchParams;
}
type Reply = { status?: number; body: unknown; headers?: Record<string, string> };
type Answer = Reply | "drop" | undefined;

export const ALL_SCOPES = [
  "pages_manage_engagement", "pages_manage_posts", "pages_read_engagement", "pages_read_user_content", "pages_show_list", "read_insights",
];
export const APP = { id: "6660001112223", secret: "fake-facebook-secret-0123456789" };
export const PAGE: FakePage = { id: "40000000000000021", name: "Example Bakery" };
export const OTHER_PAGE: FakePage = { id: "40000000000000023", name: "Other Bakery" };
export const PAGE_TOKEN = "fake-page-token-0000000000001";
const VISITOR = "50000000000000031";
const MINUTE = 60_000;

/** An in-memory Facebook that answers as documented for Graph API v27.0. No test ever reaches the real one. */
export class FakeFacebook {
  now = Date.UTC(2030, 0, 10, 12);
  tokens = new Map<string, FakeToken>();
  posts = new Map<string, FakePost>();
  photos = new Map<string, { url: string; alt?: string | undefined; temporary: boolean }>();
  comments = new Map<string, FakeComment>();
  calls: Call[] = [];
  /** Runs before the normal answer. */
  before: (call: Call) => Answer | Promise<Answer> = () => undefined;
  /** Runs after the request took effect, to lose the answer. */
  after: (call: Call) => Answer = () => undefined;
  private next = 9_300_000_000_000_001n; // above 2^53

  readonly clock = {
    now: () => this.now,
    sleep: async (ms: number) => void (this.now += ms),
  };

  newId = (): string => String(this.next++);

  addToken(token: string, owner: FakePage, options: Partial<Omit<FakeToken, "owner">> = {}): string {
    this.tokens.set(token, { owner, type: "PAGE", scopes: ALL_SCOPES, app: APP.id, expires: 0, ...options });
    return token;
  }

  addPost(message: string | undefined, options: Partial<FakePost> = {}, page = PAGE): FakePost {
    const post = { id: `${page.id}_${this.newId()}`, from: page.id, message, photos: [], app: APP.id, created: this.now, ...options };
    this.posts.set(post.id, post);
    return post;
  }

  addComment(post: FakePost, message: string, options: Partial<FakeComment> = {}): FakeComment {
    const comment = {
      id: `${post.id.split("_")[1]}_${this.newId()}`, post: post.id, from: VISITOR, message, created: this.now, hidden: false, canHide: true, ...options,
    };
    this.comments.set(comment.id, comment);
    return comment;
  }

  count(method: string, path: string): number {
    return this.calls.filter((call) => call.method === method && call.path === `v27.0/${path}`).length;
  }

  get writes(): Call[] {
    return this.calls.filter(({ method }) => method !== "GET");
  }

  /** Handles requests to Facebook and leaves all others to the fetch that was there before. */
  install(): () => void {
    const previous = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit) =>
      new URL(url).origin === "https://graph.facebook.com" ? this.fetch(url, init) : previous(url, init)) as typeof fetch;
    return () => {
      globalThis.fetch = previous;
    };
  }

  async fetch(url: string, init: RequestInit): Promise<Response> {
    const target = new URL(url);
    if (init.redirect !== "manual" || !init.signal) throw new Error("unsafe request options");
    const params = init.method === "POST" ? new URLSearchParams(String(init.body)) : target.searchParams;
    const bearer = new Headers(init.headers).get("authorization")?.slice(7);
    const answer = await this.answer({ method: init.method!, path: target.pathname.slice(1), params }, bearer);
    if (answer === "drop") throw new TypeError(`fetch failed for ${url}`);
    return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), { status: answer.status ?? 200, headers: answer.headers ?? {} });
  }

  async answer(call: Call, bearer: string | undefined): Promise<Exclude<Answer, undefined>> {
    this.calls.push(call);
    const early = await this.before(call);
    if (early) return early;
    const normal = this.handle(call, bearer ?? "");
    return this.after(call) ?? normal;
  }

  static error(status: number, code: number, message: string, more: Record<string, unknown> = {}, headers: Record<string, string> = {}): Reply {
    return { status, headers, body: { error: { message, type: "OAuthException", code, ...more, fbtrace_id: "FakeTrace2" } } };
  }

  static readonly missing = () => FakeFacebook.error(400, 100,
    "Unsupported get request. Object with ID does not exist, cannot be loaded due to missing permissions, or does not support this operation", { error_subcode: 33 });

  /** What the real Facebook answered in December 2026 when a deleted post was read. */
  static readonly gone = () => FakeFacebook.error(400, 10,
    "(#10) Object does not exist, cannot be loaded due to missing permission or reviewable feature, or does not support this operation.");

  private time = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "+0000");

  private isPublished = (post: FakePost) => post.scheduled === undefined || post.scheduled * 1000 <= this.now;

  private postRow(post: FakePost) {
    const photos = post.photos.map((id) => ({ media_type: "photo", target: { id } }));
    return {
      id: post.id, message: post.message, from: { id: post.from, name: "Name" }, application: { id: post.app, name: "App" },
      created_time: this.time(post.scheduled ? post.scheduled * 1000 : post.created),
      permalink_url: `https://facebook.example/${post.id}`, is_published: this.isPublished(post),
      ...(this.isPublished(post) ? {} : { scheduled_publish_time: post.scheduled }),
      ...(photos.length === 1 ? { attachments: { data: photos } } : {}),
      ...(photos.length > 1 ? { attachments: { data: [{ media_type: "album", target: { id: "1" }, subattachments: { data: photos } }] } } : {}),
      ...(post.link ? { attachments: { data: [{ media_type: "link", unshimmed_url: post.link }] } } : {}),
    };
  }

  private commentRow(comment: FakeComment) {
    return {
      id: comment.id, message: comment.message, from: { id: comment.from, name: "Name" }, created_time: this.time(comment.created),
      is_hidden: comment.hidden, can_hide: comment.canHide, can_comment: true, ...(comment.parent ? { parent: { id: comment.parent } } : {}),
    };
  }

  /** Cursors on every page, next and previous links only where there is more. The links contain the token, as Meta's do. */
  private list(rows: { id: string }[], params: URLSearchParams, bearer: string): Reply {
    const size = Number(params.get("limit") ?? 25);
    if (size > 100) return FakeFacebook.error(400, 100, "Please reduce the limit");
    const at = (key: string) => rows.findIndex(({ id }) => `c${id}` === params.get(key));
    const start = params.has("before") ? Math.max(0, at("before") - size) : at("after") + 1;
    const page = rows.slice(start, params.has("before") ? at("before") : start + size);
    if (!page.length) return { body: { data: [] } };
    const link = `https://graph.facebook.com/x?access_token=${bearer}`;
    return { body: { data: page, paging: {
      cursors: { before: `c${page[0]!.id}`, after: `c${page.at(-1)!.id}` },
      ...(page.at(-1) !== rows.at(-1) ? { next: link } : {}), ...(page[0] !== rows[0] ? { previous: link } : {}),
    } } };
  }

  private handle({ method, path, params }: Call, bearer: string): Reply {
    const endpoint = path.replace("v27.0/", "");
    if (endpoint === path) return FakeFacebook.error(400, 2500, "Unknown version");
    if (params.get("appsecret_proof") !== createHmac("sha256", APP.secret).update(bearer).digest("hex")) {
      return FakeFacebook.error(400, 100, "Invalid appsecret_proof provided in the API argument");
    }
    if (endpoint === "debug_token") {
      const info = this.tokens.get(params.get("input_token")!);
      if (bearer !== `${APP.id}|${APP.secret}` || !info) return FakeFacebook.error(400, 100, "Bad token");
      return { body: { data: {
        app_id: info.app, type: info.type, is_valid: true, expires_at: info.expires, issued_at: 1, data_access_expires_at: Math.floor(this.now / 1000) + 90 * 86_400,
        scopes: info.scopes, granular_scopes: info.granular ?? [], user_id: "60000000000000041",
        ...(info.type === "PAGE" ? { profile_id: info.owner.id } : {}),
      } } };
    }
    const session = this.tokens.get(bearer);
    if (!session || (session.expires && session.expires * 1000 <= this.now)) {
      return FakeFacebook.error(400, 190, "Error validating access token: Session has expired", { error_subcode: 463 });
    }
    const page = session.owner;
    // Unquoted on purpose: a plain JSON.parse would change this ID.
    if (endpoint === "me") return { body: `{"id":${page.id},"name":"${page.name}"}` };
    const [id, edge] = endpoint.split("/") as [string, string?];
    const needs = (scope: string) => (session.scopes.includes(scope) ? undefined : FakeFacebook.error(403, 200, `Requires ${scope}`));

    if (id === page.id) {
      const posts = [...this.posts.values()].filter((post) => post.id.startsWith(`${page.id}_`)).reverse();
      if (!edge) return { body: { id: page.id, name: page.name, followers_count: 12, access_token: bearer } };
      if (edge === "published_posts") return this.list(posts.filter((post) => post.from === page.id && this.isPublished(post)).map((post) => this.postRow(post)), params, bearer);
      if (edge === "scheduled_posts") return this.list(posts.filter((post) => !this.isPublished(post)).map((post) => this.postRow(post)), params, bearer);
      if (edge === "insights") return this.insights(params);
      if (edge === "photos" && method === "POST") {
        if (params.get("published") !== "false") throw new Error("a photo must not be published by itself");
        const photo = this.newId();
        this.photos.set(photo, { url: params.get("url")!, alt: params.get("alt_text_custom") ?? undefined, temporary: params.get("temporary") === "true" });
        return needs("pages_manage_posts") ?? { body: { id: photo } };
      }
      if (edge === "feed" && method === "POST") {
        const photos: string[] = [];
        for (let index = 0; params.has(`attached_media[${index}]`); index++) photos.push(JSON.parse(params.get(`attached_media[${index}]`)!).media_fbid);
        const time = params.get("scheduled_publish_time");
        if ((params.get("published") === "false") !== (time !== null) || photos.some((photo) => !this.photos.has(photo))) return FakeFacebook.error(400, 100, "Invalid parameter");
        const denied = needs("pages_manage_posts");
        if (denied) return denied;
        const post = this.addPost(params.get("message") ?? undefined, {
          link: params.get("link") ?? undefined, photos, ...(time ? { scheduled: Number(time) } : {}),
        }, page);
        return { body: { id: post.id } };
      }
    }
    const comment = this.comments.get(id);
    if (comment) {
      const denied = method === "GET" ? undefined : needs("pages_manage_engagement");
      if (denied) return denied;
      if (method === "POST" && edge === "comments") {
        return { body: { id: this.addComment(this.posts.get(comment.post)!, params.get("message")!, { from: page.id, parent: comment.parent ?? id }).id } };
      }
      if (method === "DELETE") this.comments.delete(id);
      else if (method === "POST") comment.hidden = params.get("is_hidden") === "true";
      return { body: { success: true } };
    }
    const post = this.posts.get(id);
    if (!post) return method === "GET" ? FakeFacebook.gone() : FakeFacebook.missing();
    if (edge === "insights") return this.insights(params);
    if (edge === "comments" && method === "POST") {
      return needs("pages_manage_engagement") ?? { body: { id: this.addComment(post, params.get("message")!, { from: page.id }).id } };
    }
    if (edge === "comments") {
      const rows = [...this.comments.values()].filter((item) => item.post === id && (params.get("filter") === "stream" || !item.parent));
      if (params.get("order") === "reverse_chronological") rows.reverse();
      return needs("pages_read_user_content") ?? this.list(rows.map((item) => this.commentRow(item)), params, bearer);
    }
    if (method === "GET") return { body: this.postRow(post) };
    const denied = needs("pages_manage_posts");
    if (denied) return denied;
    if (method === "DELETE") this.posts.delete(id);
    else if (post.app !== session.app) return FakeFacebook.error(403, 200, "Not made with this app");
    else post.message = params.get("message")!;
    return { body: { success: true } };
  }

  /** One retired metric fails the whole request. Metrics without data are left out. */
  private insights(params: URLSearchParams): Reply {
    const metrics = params.get("metric")!.split(",");
    if (metrics.some((name) => /impressions|fans/.test(name))) return FakeFacebook.error(400, 100, "(#100) The value must be a valid insights metric");
    return { body: {
      data: metrics.filter((name) => name !== "page_follows").map((name) => ({ name, period: params.get("period"), values: [{ value: 7 }], id: "x" })),
      paging: { next: "https://graph.facebook.com/x?access_token=secret" },
    } };
  }

  /** Lets child processes use this instance. See fake-fetch.ts. */
  async listen(): Promise<{ port: number; server: Server }> {
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const url = new URL(request.url!, "http://localhost");
      const params = request.method === "POST" ? new URLSearchParams(body) : url.searchParams;
      const answer = await this.answer({ method: request.method!, path: url.pathname.slice(1), params }, request.headers.authorization?.slice(7));
      if (answer === "drop") return void request.socket.destroy();
      response.writeHead(answer.status ?? 200, answer.headers);
      response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, server };
  }
}

export const LATER = 2 * 60 * MINUTE;
