import { createHash } from "node:crypto";
import type { Clock } from "../../clock.ts";
import { graph, idOf, isObject, request } from "./api.ts";
import type { ThreadsConfig } from "./config.ts";
import { ApiError, type Secrets, ToolError } from "../../errors.ts";
import type { Credential, Store, TokenState } from "../../store.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Meta issues 1-hour tokens, which must be exchanged for 60-day ones. */
const SHORT_LIVED = 2 * HOUR;
const TOKEN_LOCK_WAIT = 90_000;

export interface Session {
  token: string;
  appToken: string;
  userId: string;
  username: string;
  scopes: string[];
  expiresAt: number;
  /** Why automatic renewal is not working, if it is not. */
  warning: string | undefined;
}

type Identity = Pick<Session, "username" | "scopes"> & { issuedAt: number; expiresAt: number };

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function requireScopes(session: Session, ...scopes: string[]): void {
  const missing = ["threads_basic", ...scopes].filter((scope) => !session.scopes.includes(scope));
  if (missing.length) {
    throw new ToolError("MISSING_PERMISSIONS", `The access token lacks ${missing.join(", ")}.`, { missing });
  }
}

/** When to renew: after 45 days or 15 days before expiry, but never in the first 24 hours. */
export const renewalDue = (token: Credential) =>
  Math.max(token.issuedAt + DAY, Math.min(token.issuedAt + 45 * DAY, token.expiresAt - 15 * DAY));

/** Owns the access token of the one account this process serves. */
export class Sessions {
  private readonly config: ThreadsConfig;
  private readonly store: Store;
  private readonly secrets: Secrets;
  private readonly clock: Clock;
  private adopted = false;
  private verified: { token: string; identity: Identity } | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(config: ThreadsConfig, store: Store, secrets: Secrets, clock: Clock) {
    this.config = config;
    this.store = store;
    this.secrets = secrets;
    this.clock = clock;
    secrets.add(config.appSecret);
    secrets.add(config.envToken);
  }

  /** A token confirmed to belong to the configured account. `fresh` asks Meta again before a write. */
  open(options: { fresh?: boolean; renew?: boolean } = {}): Promise<Session> {
    // One at a time within this process, so parallel calls do not adopt or renew twice.
    const result = this.queue.then(() => this.prepare(options.fresh ?? false, options.renew ?? true));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private get appToken(): string {
    return `TH|${this.config.appId}|${this.config.appSecret}`;
  }

  private async prepare(fresh: boolean, renew: boolean): Promise<Session> {
    if (!this.adopted) await this.adopt();
    let state = this.load();
    let warning: string | undefined;
    // For `sending`, taking the lock tells a renewal in progress elsewhere from an abandoned one.
    if (renew && (state.phase === "sending" || this.needsRenewal(state))) {
      try {
        await this.store.withLock("token", TOKEN_LOCK_WAIT, () => this.renew());
      } catch (error) {
        // The current token may still be good, so a renewal problem must not stop work.
        warning = `Renewal failed: ${error instanceof ToolError ? error.message : "local error"}`;
      }
      state = this.load();
    }
    if (state.phase === "sending") {
      warning = "The result of the last renewal is unknown, so automatic renewal is paused. Put a new token in the env file before this one expires.";
    }
    const { token, expiresAt } = state.active;
    if (this.clock.now() >= expiresAt) {
      throw new ToolError("TOKEN_EXPIRED", "The access token has expired. Put a new token in the env file and restart.");
    }
    if (this.verified?.token !== token) {
      this.verified = { token, identity: await this.identify(token) };
    } else if (fresh) {
      this.verified.identity.username = await this.whoAmI(token);
    }
    const { username, scopes } = this.verified.identity;
    return { token, appToken: this.appToken, userId: this.config.userId, username, scopes, expiresAt, warning };
  }

  private load(): TokenState {
    const state = this.store.token();
    if (!state) throw new ToolError("LOCAL_STATE_UNAVAILABLE", "The token state is missing. Restart the server.");
    this.secrets.add(state.active.token);
    if (state.staged) this.secrets.add(state.staged.token);
    return state;
  }

  private needsRenewal(state: TokenState): boolean {
    const now = this.clock.now();
    return now >= (state.retryAt ?? 0) && (state.phase === "staged" || now >= renewalDue(state.active));
  }

  /**
   * Once per process: use the env token if it changed since the state was written, otherwise the state.
   * Later on the state always wins, so an older process follows a newer one instead of undoing it.
   */
  private async adopt(): Promise<void> {
    const hash = sha256(this.config.envToken);
    if (this.store.token()?.envTokenHash !== hash) {
      await this.store.withLock("token", TOKEN_LOCK_WAIT, async () => {
        if (this.store.token()?.envTokenHash === hash) return;
        let token = this.config.envToken;
        let identity = await this.identify(token);
        if (identity.expiresAt - identity.issuedAt <= SHORT_LIVED) {
          token = await this.exchange(token);
          identity = await this.identify(token);
        }
        const { issuedAt, expiresAt } = identity;
        this.store.saveToken({ envTokenHash: hash, phase: "ready", active: { token, issuedAt, expiresAt } });
        this.verified = { token, identity };
      });
    }
    this.adopted = true;
  }

  /** Confirms with /me that the token belongs to the configured user. */
  private async whoAmI(token: string): Promise<string> {
    const me = await graph("GET", "me", { fields: "id,username" }, token);
    if (idOf(me["id"]) !== this.config.userId) {
      throw new ToolError("IDENTITY_MISMATCH", "The access token belongs to a different Threads user than THREADS_USER_ID.");
    }
    if (typeof me["username"] !== "string") {
      throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads returned no username.", false);
    }
    return me["username"];
  }

  private async identify(token: string): Promise<Identity> {
    const username = await this.whoAmI(token);
    const { data } = await graph("GET", "debug_token", { input_token: token }, this.appToken);
    if (!isObject(data) || data["is_valid"] !== true || idOf(data["user_id"]) !== this.config.userId) {
      throw new ToolError("TOKEN_REJECTED", "Meta does not report this as a valid token of the configured user.");
    }
    const { scopes, issued_at: issued, expires_at: expires } = data;
    if (!Array.isArray(scopes) || typeof issued !== "number" || typeof expires !== "number" || expires <= issued) {
      throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads returned incomplete token information.", false);
    }
    return { username, scopes: scopes.map(String).sort(), issuedAt: issued * 1000, expiresAt: expires * 1000 };
  }

  private async exchange(token: string): Promise<string> {
    const body = await request("GET", "access_token", {
      grant_type: "th_exchange_token",
      client_secret: this.config.appSecret,
      access_token: token,
    });
    return this.received(body).token;
  }

  private received(body: Record<string, unknown>): { token: string; lifetime: number } {
    const { access_token: token, expires_in: seconds } = body;
    if (typeof token !== "string" || !/^[^\s"'\\]{16,}$/.test(token) || typeof seconds !== "number" || seconds <= 0) {
      throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads returned no usable token.", false);
    }
    this.secrets.add(token);
    return { token, lifetime: seconds * 1000 };
  }

  /**
   * ready -> sending -> staged -> ready, each step saved before the next request.
   * Runs under the token lock. A request with an unknown result is never repeated.
   */
  private async renew(): Promise<void> {
    let state = this.load();
    if (state.phase === "sending" || !this.needsRenewal(state)) return; // another process handled it
    if (state.phase === "ready") {
      await this.whoAmI(state.active.token);
      const ready = state;
      this.store.saveToken({ ...ready, phase: "sending" });
      const sentAt = this.clock.now();
      let body: Record<string, unknown>;
      try {
        body = await request("GET", "refresh_access_token", {
          grant_type: "th_refresh_token",
          access_token: ready.active.token,
        });
      } catch (error) {
        if (error instanceof ApiError && error.rejected) {
          this.store.saveToken({ ...ready, retryAt: this.clock.now() + HOUR });
        }
        throw error;
      }
      const { token, lifetime } = this.received(body);
      state = { ...ready, phase: "staged", staged: { token, issuedAt: this.clock.now(), expiresAt: sentAt + lifetime } };
      this.store.saveToken(state);
    }
    const staged = state.staged!;
    try {
      await this.whoAmI(staged.token);
    } catch (error) {
      this.store.saveToken({ ...state, retryAt: this.clock.now() + HOUR });
      throw error;
    }
    this.store.saveToken({ envTokenHash: state.envTokenHash, phase: "ready", active: staged });
  }

  /** For the command line. */
  status(): { phase: TokenState["phase"]; renewAt: number } {
    const state = this.load();
    return { phase: state.phase, renewAt: renewalDue(state.active) };
  }
}
