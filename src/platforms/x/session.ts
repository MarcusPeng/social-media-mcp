import type { Clock } from "../../clock.ts";
import { ApiError, type Secrets, ToolError } from "../../errors.ts";
import type { Json } from "../../meta.ts";
import type { Store } from "../../store.ts";
import { dataOf, invalid, LOGIN_COMMAND, request } from "./api.ts";
import type { XConfig } from "./config.ts";

export const SCOPES = ["tweet.read", "tweet.write", "users.read", "media", "offline.access"];

/** Access tokens last about 2 hours. A new one is fetched when less than this is left. */
const EARLY = 10 * 60_000;
const TOKEN_LOCK_WAIT = 90_000;

/**
 * The login as it is stored. `sending`: the refresh token was sent and the answer is unknown. It works only once,
 * so it is never sent again. `refused`: X no longer accepts it.
 */
export interface Login {
  phase: "ready" | "sending" | "refused";
  clientId: string;
  accessToken: string;
  refreshToken: string;
  scopes: string[];
  expiresAt: number;
  loggedInAt: number;
  refreshedAt: number;
}

export interface Session {
  authorization: string;
  userId: string;
  scopes: string[];
}

export interface Account extends Session {
  username: string;
  name: string;
  /** Has X Premium in some form, and so may write long posts. */
  premium: boolean;
  profile: Json;
}

export const loginRequired = (why: string) =>
  new ToolError("LOGIN_REQUIRED", `${why} A person must log in again: ${LOGIN_COMMAND}`);

/** One request to X's token endpoint. An app with a secret proves itself with it, others name their client ID. */
export function requestToken({ clientId, clientSecret }: XConfig, params: Record<string, string>): Promise<Json> {
  const basic = clientSecret && `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  return request("POST", "oauth2/token", basic, { body: new URLSearchParams(basic ? params : { ...params, client_id: clientId }) });
}

/** Checks a new pair of tokens and gives it the form in which it is stored. `sentAt` is when it was asked for. */
export function receive(body: Json, config: XConfig, secrets: Secrets, sentAt: number, before?: Login): Login {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: seconds, scope } = body;
  const usable = (token: unknown): token is string => typeof token === "string" && /^[^\s"'\\]{16,}$/.test(token);
  for (const token of [accessToken, refreshToken]) if (usable(token)) secrets.add(token);
  if (!usable(accessToken) || !usable(refreshToken) || typeof seconds !== "number" || seconds <= 0) throw invalid("no usable tokens");
  return {
    phase: "ready", clientId: config.clientId, accessToken, refreshToken,
    // Without this field, the permissions are the ones that were asked for.
    scopes: typeof scope === "string" ? scope.split(" ").sort() : before?.scopes ?? [...SCOPES].sort(),
    expiresAt: sentAt + seconds * 1000, loggedInAt: before?.loggedInAt ?? sentAt, refreshedAt: sentAt,
  };
}

export const missingScopes = (scopes: string[]): string[] =>
  SCOPES.filter((scope) => !scopes.includes(scope) && !(scope === "media" && scopes.includes("media.write"))); // the older name

/** Asks X whose token this is. */
export async function whoAmI(authorization: string): Promise<{ id: string; username: string; name: string; profile: Json }> {
  const profile = dataOf(await request("GET", "users/me", authorization, {
    query: { "user.fields": "created_at,description,protected,subscription_type,url,verified,verified_type" },
  }));
  const { id, username, name } = profile;
  if (typeof id !== "string" || typeof username !== "string") throw invalid("no account");
  return { id, username, name: String(name ?? username), profile };
}

/** Owns the tokens of the one account this process serves. */
export class Sessions {
  private readonly config: XConfig;
  private readonly store: Store;
  private readonly secrets: Secrets;
  private readonly clock: Clock;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(config: XConfig, store: Store, secrets: Secrets, clock: Clock) {
    this.config = config;
    this.store = store;
    this.secrets = secrets;
    this.clock = clock;
    if (config.clientSecret) secrets.add(config.clientSecret);
  }

  /** The stored login, if it was made with the app in the env file. */
  stored(): Login | undefined {
    const login = this.store.token<Login>();
    if (login) for (const token of [login.accessToken, login.refreshToken]) this.secrets.add(token);
    return login?.clientId === this.config.clientId ? login : undefined;
  }

  /** A login that can be used now. Costs nothing: whose it is was checked when it was made. */
  open(): Promise<Session> {
    // One at a time within this process.
    const result = this.queue.then(() => this.prepare());
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Asks X again whose login this is, before a write. */
  async verify(): Promise<Account> {
    const session = await this.open();
    const { id, username, name, profile } = await whoAmI(session.authorization);
    if (id !== this.config.userId) {
      throw new ToolError("IDENTITY_MISMATCH", "The stored login belongs to a different X account than X_USER_ID. Nothing was done.");
    }
    const { subscription_type: plan } = profile;
    return { ...session, username, name, premium: typeof plan === "string" && !/^(none)?$/i.test(plan), profile };
  }

  private async prepare(): Promise<Session> {
    let login = this.load();
    // For `sending`, taking the lock tells a refresh in progress elsewhere from an abandoned one.
    if (login.phase === "sending" || this.isDue(login)) {
      try {
        await this.store.withLock("token", TOKEN_LOCK_WAIT, () => this.refresh());
        login = this.load();
      } catch (error) {
        login = this.load();
        // The current access token may still last for a few minutes.
        if (login.phase === "ready" && this.clock.now() >= login.expiresAt) throw error;
      }
    }
    if (login.phase === "sending") {
      throw loginRequired("The answer to the last token refresh was lost. X accepts a refresh token only once, so it is not sent again.");
    }
    return { authorization: `Bearer ${login.accessToken}`, userId: this.config.userId, scopes: login.scopes };
  }

  private load(): Login {
    const login = this.stored();
    if (!login) throw loginRequired("There is no X login for this profile and app.");
    if (login.phase === "refused") throw loginRequired("X no longer accepts the login of this profile.");
    return login;
  }

  private isDue = (login: Login): boolean => this.clock.now() >= login.expiresAt - EARLY;

  /** Runs under the token lock. Each step is stored before the next one, and a request with an unknown result is never repeated. */
  private async refresh(): Promise<void> {
    const login = this.load();
    if (login.phase === "sending" || !this.isDue(login)) return; // another process handled it
    this.store.saveToken<Login>({ ...login, phase: "sending" });
    const sentAt = this.clock.now();
    let body: Json;
    try {
      body = await requestToken(this.config, { grant_type: "refresh_token", refresh_token: login.refreshToken });
    } catch (error) {
      const meta = error instanceof ApiError ? (error.details["meta"] as Json | undefined) : undefined;
      if (meta?.["error"] === "invalid_grant" || meta?.["error"] === "invalid_request") {
        this.store.saveToken<Login>({ ...login, phase: "refused" });
        throw loginRequired("X no longer accepts the login of this profile.");
      }
      // X documents 503 as "try again later". Other server errors do not tell whether the token was used up.
      if (error instanceof ApiError && (error.rejected || meta?.["http_status"] === 503)) this.store.saveToken<Login>(login);
      throw error;
    }
    this.store.saveToken<Login>(receive(body, this.config, this.secrets, sentAt, login));
  }
}
