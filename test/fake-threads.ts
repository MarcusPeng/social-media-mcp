import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeUser {
  id: string;
  username: string;
}
interface FakeToken {
  user: FakeUser;
  issued: number;
  expires: number;
  scopes: string[];
}
export interface FakePost {
  id: string;
  user: FakeUser;
  text: string;
  root?: string;
  repliedTo?: string;
  at: number;
  repost?: boolean;
  quotes?: string;
  hidden?: string;
  /** Set while a reply waits for approval or is ignored. Such replies are not in the public lists. */
  approval?: "pending" | "ignored";
}
interface Container {
  id: string;
  user: FakeUser;
  params: URLSearchParams;
  status: string;
  postId?: string;
  reason?: string;
}
export interface Call {
  method: string;
  path: string;
  params: URLSearchParams;
}
type Answer = { status?: number; body: unknown } | "drop" | undefined;

export const ALL_SCOPES = [
  "threads_basic", "threads_content_publish", "threads_manage_insights", "threads_manage_replies", "threads_read_replies", "threads_delete",
];
export const APP = { id: "5550001112223", secret: "fake-app-secret-0123456789" };
export const DAY = 86_400_000;

/** An in-memory Threads. No test ever reaches the real one. */
export class FakeThreads {
  now = Date.UTC(2030, 0, 10, 12);
  slept: number[] = [];
  tokens = new Map<string, FakeToken>();
  posts = new Map<string, FakePost>();
  containers = new Map<string, Container>();
  calls: Call[] = [];
  quota = { posts: 0, replies: 0, deletes: 0 };
  /** Runs before the normal answer. */
  before: (call: Call) => Answer | Promise<Answer> = () => undefined;
  /** Runs after the request took effect, to lose the answer. */
  after: (call: Call) => Answer = () => undefined;
  newStatus = "FINISHED";
  /** The docs say that lists have no next and previous links. The real Threads sent them in December 2026. */
  links = false;
  private next = 9_100_000_000_000_001n; // above 2^53

  readonly clock = {
    now: () => this.now,
    sleep: async (ms: number) => {
      this.slept.push(ms);
      this.now += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };

  newId(): string {
    return String(this.next++);
  }

  addToken(token: string, user: FakeUser, options: { ageDays?: number; lifetime?: number; scopes?: string[] } = {}): string {
    const issued = this.now - (options.ageDays ?? 1) * DAY;
    this.tokens.set(token, { user, issued, expires: issued + (options.lifetime ?? 60 * DAY), scopes: options.scopes ?? ALL_SCOPES });
    return token;
  }

  addPost(user: FakeUser, text: string, parent?: FakePost): FakePost {
    const id = this.newId();
    const post: FakePost = { id, user, text, at: Math.floor(this.now / 1000) * 1000, ...(parent ? { root: parent.root ?? parent.id, repliedTo: parent.id } : {}) };
    this.posts.set(id, post);
    return post;
  }

  count(method: string, path: string): number {
    return this.calls.filter((call) => call.method === method && call.path === path).length;
  }

  install(): () => void {
    const real = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit) => this.fetch(url, init)) as typeof fetch;
    return () => {
      globalThis.fetch = real;
    };
  }

  async fetch(url: string, init: RequestInit): Promise<Response> {
    const target = new URL(url);
    if (target.origin !== "https://graph.threads.com") throw new Error("unexpected host");
    if (init.redirect !== "manual" || !init.signal) throw new Error("unsafe request options");
    const params = init.method === "POST" ? new URLSearchParams(String(init.body)) : target.searchParams;
    const bearer = new Headers(init.headers).get("authorization")?.slice(7);
    const answer = await this.answer({ method: init.method!, path: target.pathname.slice(1), params }, bearer);
    if (answer === "drop") throw new TypeError(`fetch failed for ${url}`);
    return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }

  private async answer(call: Call, bearer: string | undefined): Promise<Exclude<Answer, undefined>> {
    this.calls.push(call);
    const early = await this.before(call);
    if (early) return early;
    const normal = this.handle(call, bearer);
    return this.after(call) ?? normal;
  }

  static error(status: number, code: number, message: string, subcode?: number) {
    return { status, body: { error: { message, type: "OAuthException", code, error_subcode: subcode, fbtrace_id: "FakeTrace1" } } };
  }

  /** Like Meta, names the owner of main posts only. */
  private row(post: FakePost, viewer: FakeUser) {
    return {
      ...(post.quotes ? { is_quote_post: true, quoted_post: { id: post.quotes } } : { is_quote_post: false }),
      ...(post.approval ? { reply_approval_status: post.approval } : {}), 
      // The real Threads names no hide_status for own replies.
      ...(post.root && post.user.id !== viewer.id ? { hide_status: post.hidden ?? "NOT_HUSHED" } : {}),
      id: post.id, username: post.user.username, text: post.text, media_type: "TEXT_POST",
      timestamp: new Date(post.at).toISOString().replace(/\.\d+Z$/, "+0000"), permalink: `https://threads.example/${post.id}`,
      ...(post.repost ? { reposted_post: { id: "1" } } : {}), is_reply: post.root !== undefined,
      is_reply_owned_by_me: post.root !== undefined && post.user.id === viewer.id,
      ...(post.root ? { root_post: { id: post.root }, replied_to: { id: post.repliedTo } } : { owner: { id: post.user.id } }),
    };
  }

  /**
   * Cursors on every page, also the last one, and links only if `links` is set. An empty page has no paging block.
   * A cursor names the item at the edge of the page.
   */
  private list(posts: FakePost[], params: URLSearchParams, viewer: FakeUser, bearer: string) {
    const size = Number(params.get("limit") ?? 25);
    const [after, before] = ["after", "before"].map((key) => posts.findIndex(({ id }) => `c${id}` === params.get(key)));
    const start = params.has("before") ? Math.max(0, before! - size) : after! + 1;
    const rows = posts.slice(start, params.has("before") ? before : start + size);
    if (!rows.length) return { body: { data: [] } };
    return { body: {
      data: rows.map((post) => this.row(post, viewer)),
      paging: {
        cursors: { before: `c${rows[0]!.id}`, after: `c${rows.at(-1)!.id}` },
        ...(this.links && rows.at(-1) !== posts.at(-1) ? { next: `https://graph.threads.com/x?access_token=${bearer}` } : {}),
        ...(this.links && rows[0] !== posts[0] ? { previous: `https://graph.threads.com/x?access_token=${bearer}` } : {}),
      },
    } };
  }

  private handle({ method, path, params }: Call, bearer: string | undefined): Exclude<Answer, undefined | "drop"> {
    const appToken = `TH|${APP.id}|${APP.secret}`;
    if (path === "refresh_access_token" || path === "access_token") {
      const old = this.tokens.get(params.get("access_token")!);
      if (!old) return FakeThreads.error(400, 190, "Invalid token");
      const token = this.addToken(`renewed-token-${this.newId()}`, old.user, { ageDays: 0, scopes: old.scopes });
      return { body: { access_token: token, token_type: "bearer", expires_in: (60 * DAY) / 1000 } };
    }
    const endpoint = path.replace("v1.0/", "");
    if (endpoint === "debug_token") {
      const info = this.tokens.get(params.get("input_token")!);
      if (bearer !== appToken || !info) return FakeThreads.error(400, 100, "The App_id in the input_token did not match the Viewing App");
      return { body: { data: {
        is_valid: true, user_id: info.user.id, scopes: info.scopes, issued_at: Math.floor(info.issued / 1000), expires_at: Math.floor(info.expires / 1000),
      } } };
    }
    if (endpoint === "trending_topics") {
      if (bearer !== appToken) return FakeThreads.error(403, 10, "App token needed");
      return { body: { trends: [{ trend_id: "77", title: "Topic" }] } };
    }
    const session = this.tokens.get(bearer ?? "");
    if (!session || session.expires <= this.now) return FakeThreads.error(401, 190, "Error validating access token", 463);
    const { user } = session;

    // Unquoted on purpose: a plain JSON.parse would change this ID.
    if (endpoint === "me") return { body: `{"id":${user.id},"username":"${user.username}"}` };
    if (endpoint === "me/threads_publishing_limit") {
      return { body: { data: [{
        quota_usage: this.quota.posts, config: { quota_total: 250 }, reply_quota_usage: this.quota.replies, reply_config: { quota_total: 1000 },
        delete_quota_usage: this.quota.deletes, delete_config: { quota_total: 100 },
      }] } };
    }
    if ((endpoint === "me/threads" || endpoint === "me/replies") && method === "GET") {
      const [since, until] = [Number(params.get("since") ?? 0) * 1000, Number(params.get("until") ?? Infinity) * 1000];
      const all = [...this.posts.values()].reverse().filter((post) =>
        post.user.id === user.id && (post.root !== undefined) === (endpoint === "me/replies") && post.at >= since && post.at <= until);
      return this.list(all, params, user, bearer!);
    }
    if (endpoint === "me/threads") {
      const id = this.newId();
      this.containers.set(id, { id, user, params, status: this.newStatus });
      return { body: { id } };
    }
    if (endpoint === "me/threads_publish") {
      const container = this.containers.get(params.get("creation_id")!);
      if (!container || container.user.id !== user.id) return FakeThreads.error(400, 100, "Unknown container");
      if (!container.postId) {
        const parent = this.posts.get(container.params.get("reply_to_id") ?? "");
        const post = this.addPost(user, container.params.get("text") ?? "", parent);
        const quotes = container.params.get("quote_post_id");
        if (quotes) post.quotes = quotes;
        container.postId = post.id;
        container.status = "PUBLISHED";
      }
      return { body: { id: container.postId } };
    }
    if (endpoint === "me/threads_insights" || endpoint.endsWith("/insights")) {
      return { body: { data: [{ name: "likes", period: "day", total_value: { value: 3 } }] } };
    }
    const [id, edge] = endpoint.split("/");
    const container = this.containers.get(id!);
    if (container) return { body: { id, status: container.status, error_message: container.reason } };
    const post = this.posts.get(id!);
    if (!post) return FakeThreads.error(400, 100, "Object does not exist", 33);
    if (method === "DELETE") {
      if (post.user.id !== user.id || !session.scopes.includes("threads_delete")) return FakeThreads.error(403, 10, "Not allowed");
      this.posts.delete(post.id);
      return { body: { success: true, deleted_id: post.id } };
    }
    if (method === "POST") {
      const root = this.posts.get(post.root ?? "");
      if (root?.user.id !== user.id) return FakeThreads.error(400, 100, "Object does not exist", 33);
      if (edge === "manage_reply" && post.repliedTo === root.id) post.hidden = params.get("hide") === "true" ? "HIDDEN" : "UNHUSHED";
      else if (edge === "manage_pending_reply" && post.approval) {
        if (params.get("approve") === "true") delete post.approval;
        else post.approval = "ignored";
      } else return FakeThreads.error(400, 100, "Not possible for this reply");
      return { body: { success: true } };
    }
    if (edge) {
      const wanted = params.get("approval_status");
      const rows = [...this.posts.values()].filter((item) => item.root === post.id && (edge === "pending_replies"
        ? item.approval && (!wanted || item.approval === wanted)
        : !item.approval && (edge === "conversation" || item.repliedTo === post.id)));
      return this.list(rows, params, user, bearer!);
    }
    return { body: this.row(post, user) };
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
      response.writeHead(answer.status ?? 200);
      response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, server };
  }
}
