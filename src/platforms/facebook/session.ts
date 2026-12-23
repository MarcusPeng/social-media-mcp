import { createHmac } from "node:crypto";
import type { Clock } from "../../clock.ts";
import { ApiError, type Secrets, ToolError } from "../../errors.ts";
import { isObject, type Json, refOf } from "../../meta.ts";
import { type Auth, facebook, graph } from "./api.ts";
import type { FacebookConfig } from "./config.ts";

export interface Session extends Auth {
  pageId: string;
  appId: string;
  name: string;
  /** For showing scheduled times. */
  timeZone: string;
  scopes: string[];
  /** Undefined for a token without an end date. */
  expiresAt: number | undefined;
  dataAccessExpiresAt: number | undefined;
  warning: string | undefined;
}

type Identity = Pick<Session, "name" | "scopes" | "expiresAt" | "dataAccessExpiresAt">;

export function requireScopes(session: Session, ...scopes: string[]): void {
  const missing = ["pages_read_engagement", ...scopes].filter((scope) => !session.scopes.includes(scope));
  if (missing.length) {
    throw new ToolError("MISSING_PERMISSIONS", `The Page access token lacks ${missing.join(", ")} for this Page.`, { missing });
  }
}

/** Confirms that the Page access token belongs to the one Page this process serves. The token is never stored or changed. */
export class Sessions {
  private readonly config: FacebookConfig;
  private readonly clock: Clock;
  private readonly page: Auth;
  private readonly app: Auth;
  private identity: Identity | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(config: FacebookConfig, secrets: Secrets, clock: Clock) {
    this.config = config;
    this.clock = clock;
    const auth = (token: string): Auth => ({ token, proof: createHmac("sha256", config.appSecret).update(token).digest("hex") });
    this.page = auth(config.pageToken);
    this.app = auth(`${config.appId}|${config.appSecret}`);
    for (const value of [config.appSecret, this.page.token, this.page.proof, this.app.proof]) secrets.add(value);
  }

  /** `fresh` asks Meta again whose token this is, before a write. */
  open(options: { fresh?: boolean } = {}): Promise<Session> {
    const result = this.queue.then(() => this.prepare(options.fresh ?? false));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async prepare(fresh: boolean): Promise<Session> {
    if (!this.identity) this.identity = await this.identify();
    else if (fresh) this.identity.name = await this.whoAmI();
    const { expiresAt } = this.identity;
    if (expiresAt !== undefined && this.clock.now() >= expiresAt) {
      throw new ToolError("TOKEN_EXPIRED", "The Page access token has expired. Put a new one in the env file and restart.");
    }
    const warning = expiresAt === undefined ? undefined
      : `This Page access token ends on ${new Date(expiresAt).toISOString()} and cannot be renewed here. A Page token made from a long-lived user token has no end date.`;
    return { ...this.page, pageId: this.config.pageId, appId: this.config.appId, timeZone: this.config.timeZone, ...this.identity, warning };
  }

  /** With a Page access token, /me is the Page itself. */
  private async whoAmI(): Promise<string> {
    const me = await graph("GET", "me", { fields: "id,name" }, this.page);
    if (facebook.idOf(me["id"]) !== this.config.pageId) {
      throw new ToolError(
        "IDENTITY_MISMATCH",
        "The access token does not belong to the Page in FACEBOOK_PAGE_ID. It must be the Page access token of exactly that Page, not a user access token.",
      );
    }
    if (typeof me["name"] !== "string") throw facebook.invalid("no Page name");
    return me["name"];
  }

  private async identify(): Promise<Identity> {
    const name = await this.whoAmI();
    const { data } = await graph("GET", "debug_token", { input_token: this.page.token }, this.app);
    if (!isObject(data) || data["is_valid"] !== true) throw new ToolError("TOKEN_REJECTED", "Meta does not report this as a valid token.");
    if (refOf(data["app_id"]) !== this.config.appId) {
      throw new ToolError("IDENTITY_MISMATCH", "The access token was made with a different app than FACEBOOK_APP_ID.");
    }
    const { type, profile_id: profileId, scopes, expires_at: expires, data_access_expires_at: dataAccess } = data;
    if ((type !== undefined && type !== "PAGE") || (profileId !== undefined && refOf(profileId) !== this.config.pageId)) {
      throw new ToolError("IDENTITY_MISMATCH", "This is not the Page access token of the Page in FACEBOOK_PAGE_ID.");
    }
    if (!Array.isArray(scopes) || typeof expires !== "number") {
      throw new ApiError("UNEXPECTED_META_RESPONSE", "Facebook returned incomplete token information.", false);
    }
    const time = (value: unknown) => (typeof value === "number" && value > 0 ? value * 1000 : undefined);
    return {
      name,
      scopes: scopes.map(String).filter((scope) => this.coversPage(data, scope)).sort(),
      expiresAt: time(expires),
      dataAccessExpiresAt: time(dataAccess),
    };
  }

  /** A permission can be granted for some Pages only. Meta then lists them. */
  private coversPage(data: Json, scope: string): boolean {
    const granular = Array.isArray(data["granular_scopes"]) ? data["granular_scopes"].filter(isObject) : [];
    const targets = granular.find((entry) => entry["scope"] === scope)?.["target_ids"];
    return !Array.isArray(targets) || targets.some((id) => refOf(id) === this.config.pageId);
  }
}
