import { existsSync } from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import type * as z from "zod/v4";
import type { Clock } from "../../clock.ts";
import type { Secrets } from "../../errors.ts";
import type { Json } from "../../meta.ts";
import { pick } from "../../paging.ts";
import type { Run } from "../../server.ts";
import type { Store } from "../../store.ts";
import type { XConfig } from "./config.ts";
import { deletePost, deleteSchema } from "./delete.ts";
import { openStore } from "./login.ts";
import { publish, publishSchema } from "./publish.ts";
import { getMentions, getPosts, readOwn, readSchemas } from "./read.ts";
import { type Account, loginRequired, missingScopes, Sessions } from "./session.ts";

export interface X {
  config: XConfig;
  store: Store;
  sessions: Sessions;
  clock: Clock;
}

/** Fails with LOGIN_REQUIRED, and creates nothing, if nobody has logged in yet. */
export function openX(config: XConfig, secrets: Secrets, clock: Clock): X {
  const required = loginRequired("There is no X login for this profile and app.");
  if (!existsSync(path.join(config.stateDir, "state.db"))) throw required;
  const store = openStore(config);
  const sessions = new Sessions(config, store, secrets, clock);
  if (!sessions.stored()) {
    store.close();
    throw required;
  }
  return { config, store, sessions, clock };
}

function loginState({ sessions }: X, { scopes }: Account) {
  const login = sessions.stored()!;
  const missing = missingScopes(scopes);
  return {
    permissions: scopes, ...(missing.length ? { missing_permissions: missing } : {}),
    logged_in_at: new Date(login.loggedInAt).toISOString(),
    refreshed_at: new Date(login.refreshedAt).toISOString(),
    access_token_expires_at: new Date(login.expiresAt).toISOString(),
  };
}

/** For the command line. Refreshes the login if that is due, so running it now and then keeps an unused login alive. */
export async function checkX(x: X): Promise<{ lines: string[]; ok: boolean }> {
  const account = await x.sessions.verify();
  const login = loginState(x, account);
  return {
    ok: !login.missing_permissions,
    lines: [
      "X",
      `user         @${account.username} (${account.userId})`,
      `logged in    ${login.logged_in_at}`,
      `refreshed    ${login.refreshed_at} (by itself when needed; an unused login ends after about 6 months)`,
      `expires      ${login.access_token_expires_at} (access token)`,
      `permissions  ${account.scopes.join(", ")}`,
      ...(login.missing_permissions ? [`missing      ${login.missing_permissions.join(", ")}`] : []),
      `state        ${x.config.stateDir}`,
    ],
  };
}

export function registerX(server: McpServer, run: Run, x: X): void {
  const { config, store, sessions, clock } = x;
  const who = `the X account of profile "${config.profile}" (user ID ${config.userId})`;

  const read = <S extends z.ZodObject>(name: string, inputSchema: S, description: string, work: (args: z.infer<S>) => Promise<Json>) =>
    server.registerTool(
      name,
      { description: `${description} ${who}. X bills each read.`, inputSchema: inputSchema as z.ZodObject, annotations: { readOnlyHint: true, openWorldHint: true } },
      (args) => run(args, () => work(args as z.infer<S>)),
    );

  read("x_get_account", readSchemas.get_account, "Read the profile and login state of", async () => {
    const account = await sessions.verify();
    return {
      ...pick(account.profile, "id,username,name,description,url,created_at,protected,verified,verified_type,subscription_type"), login: loginState(x, account),
    };
  });
  read("x_get_posts", readSchemas.get_posts, "List own posts, newest first, without replies and reposts unless asked for, of", async (args) =>
    getPosts(await sessions.open(), args, clock));
  read("x_get_post", readSchemas.get_post, "Read one post or reply of", async ({ post_id, ...include }) =>
    (await readOwn(await sessions.open(), post_id, include)).post);
  read("x_get_mentions", readSchemas.get_mentions, "List posts by others, newest first, that mention", async (args) =>
    getMentions(await sessions.open(), args, clock));

  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const open = () => sessions.verify();
  const context = { config, store, clock };
  server.registerTool(
    "x_publish_post",
    { description: `Preview, then publish, a post or thread as ${who}. X bills each post, and more if it contains a link.`, inputSchema: publishSchema, annotations },
    (args) => run(args, () => publish(context, open, args)),
  );
  server.registerTool(
    "x_delete_post",
    { description: `Preview, then permanently delete, one post or reply of ${who}.`, inputSchema: deleteSchema, annotations },
    (args) => run(args, () => deletePost(context, open, args)),
  );
}
