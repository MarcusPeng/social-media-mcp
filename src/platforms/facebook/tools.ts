import type { McpServer } from "@modelcontextprotocol/server";
import type * as z from "zod/v4";
import type { Clock } from "../../clock.ts";
import type { Secrets } from "../../errors.ts";
import type { Json } from "../../meta.ts";
import type { Run } from "../../server.ts";
import { Store } from "../../store.ts";
import { changeSchemas, deletePost, editPost, manageComment } from "./change.ts";
import type { FacebookConfig } from "./config.ts";
import { publishPost, replyToComment, writeSchemas } from "./publish.ts";
import {
  getComments, getPage, getPageInsights, getPostInsights, getPosts, getScheduledPosts, readPost, readSchemas,
} from "./read.ts";
import { Sessions } from "./session.ts";

const NEEDED = [
  "pages_manage_engagement", "pages_manage_posts", "pages_read_engagement", "pages_read_user_content", "pages_show_list", "read_insights",
];

export interface Facebook {
  config: FacebookConfig;
  store: Store;
  sessions: Sessions;
  clock: Clock;
}

export function openFacebook(config: FacebookConfig, secrets: Secrets, clock: Clock): Facebook {
  const store = new Store({ stateDir: config.stateDir, userId: config.pageId, idName: "Page ID" });
  return { config, store, sessions: new Sessions(config, secrets, clock), clock };
}

/** For the command line. */
export async function checkFacebook({ config, sessions }: Facebook): Promise<{ lines: string[]; ok: boolean }> {
  const session = await sessions.open();
  const missing = NEEDED.filter((scope) => !session.scopes.includes(scope));
  const date = (time: number | undefined, none: string) => (time === undefined ? none : new Date(time).toISOString());
  return {
    ok: !session.warning,
    lines: [
      "Facebook",
      `page         ${session.name} (${session.pageId})`,
      `expires      ${date(session.expiresAt, "no end date")}`,
      `data access  ${date(session.dataAccessExpiresAt, "no end date")} (Meta says that this does not end Page permissions)`,
      `permissions  ${session.scopes.join(", ")}`,
      ...(missing.length ? [`missing      ${missing.join(", ")}`] : []),
      `state        ${config.stateDir}`,
      ...(session.warning ? [`warning      ${session.warning}`] : []),
    ],
  };
}

export function registerFacebook(server: McpServer, run: Run, { config, store, sessions, clock }: Facebook): void {
  const who = `the Facebook Page of profile "${config.profile}" (Page ID ${config.pageId})`;

  const read = <S extends z.ZodObject>(
    name: string, inputSchema: S, description: string, work: (args: z.infer<S>) => Promise<Json>,
  ) =>
    server.registerTool(
      name,
      { description: `${description} ${who}.`, inputSchema: inputSchema as z.ZodObject, annotations: { readOnlyHint: true, openWorldHint: true } },
      (args) => run(args, () => work(args as z.infer<S>)),
    );

  read("facebook_get_page", readSchemas.get_page, "Read name, followers and token expiry of", async () => getPage(await sessions.open()));
  read("facebook_get_posts", readSchemas.get_posts, "List published posts of", async (args) => getPosts(await sessions.open(), args));
  read("facebook_get_post", readSchemas.get_post, "Read one published or scheduled post of", async ({ post_id }) => readPost(await sessions.open(), post_id));
  read("facebook_get_scheduled_posts", readSchemas.get_scheduled_posts, "List posts that are scheduled but not yet published, of", async (args) =>
    getScheduledPosts(await sessions.open(), args));
  read("facebook_get_comments", readSchemas.get_comments, "Read comments under a post. scope=conversation includes replies to comments. The post must belong to", async (args) =>
    getComments(await sessions.open(), args));
  read("facebook_get_page_insights", readSchemas.get_page_insights, "Read Page metrics. Meta has them only for Pages with 100 or more likes. For", async (args) =>
    getPageInsights(await sessions.open(), args, clock));
  read("facebook_get_post_insights", readSchemas.get_post_insights, "Read lifetime metrics of one published post of", async (args) =>
    getPostInsights(await sessions.open(), args));

  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const open = () => sessions.open({ fresh: true });
  const context = { config, store, clock };
  const hidden = "While the Meta app is in development mode, only people with a role in the app see it.";
  server.registerTool(
    "facebook_publish_post",
    { description: `Preview, then publish or schedule, a post with text, a link or photos as ${who}. ${hidden}`, inputSchema: writeSchemas.publish_post, annotations },
    (args) => run(args, async () => publishPost(context, open, args)),
  );
  server.registerTool(
    "facebook_reply_to_comment",
    { description: `Preview, then send, a reply to a comment, or a comment on a post, under a published post of ${who}. ${hidden}`, inputSchema: writeSchemas.reply_to_comment, annotations },
    (args) => run(args, async () => replyToComment(context, open, args)),
  );
  server.registerTool(
    "facebook_edit_post",
    { description: `Preview, then replace, the text of one published or scheduled post of ${who}. Only for posts made with this Meta app.`, inputSchema: changeSchemas.edit_post, annotations },
    (args) => run(args, async () => editPost(context, open, args)),
  );
  server.registerTool(
    "facebook_manage_comment",
    { description: `Preview, then hide, unhide or permanently delete, a comment under a post of ${who}.`, inputSchema: changeSchemas.manage_comment, annotations },
    (args) => run(args, async () => manageComment(context, open, args)),
  );
  server.registerTool(
    "facebook_delete_post",
    { description: `Preview, then permanently delete, one published or scheduled post of ${who}.`, inputSchema: changeSchemas.delete_post, annotations },
    (args) => run(args, async () => deletePost(context, open, args)),
  );
}
