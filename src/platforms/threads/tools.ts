import type { McpServer } from "@modelcontextprotocol/server";
import type * as z from "zod/v4";
import type { Clock } from "../../clock.ts";
import type { Secrets } from "../../errors.ts";
import type { Run } from "../../server.ts";
import { Store } from "../../store.ts";
import type { Json } from "./api.ts";
import type { ThreadsConfig } from "./config.ts";
import { deletePost, deleteSchema } from "./delete.ts";
import { manageReply, manageSchema } from "./manage.ts";
import { publish, writeSchemas } from "./publish.ts";
import {
  getAccountInsights, getMyReplies, getOwnPost, getPostInsights, getPosts, getProfile, getPublishingLimits, getReplies, getTrendingTopics, readSchemas,
} from "./read.ts";
import { Sessions } from "./session.ts";

const NEEDED = [
  "threads_basic", "threads_content_publish", "threads_manage_insights", "threads_manage_replies", "threads_read_replies",
];

export interface Threads {
  config: ThreadsConfig;
  store: Store;
  sessions: Sessions;
  clock: Clock;
}

export function openThreads(config: ThreadsConfig, secrets: Secrets, clock: Clock): Threads {
  const store = new Store(config);
  return { config, store, sessions: new Sessions(config, store, secrets, clock), clock };
}

/** For the command line. */
export async function checkThreads({ config, sessions }: Threads, renew: boolean): Promise<{ lines: string[]; ok: boolean }> {
  const session = await sessions.open({ renew });
  const { phase, renewAt } = sessions.status();
  const missing = NEEDED.filter((scope) => !session.scopes.includes(scope));
  return {
    ok: !session.warning,
    lines: [
      "Threads",
      `user         @${session.username} (${session.userId})`,
      `expires      ${new Date(session.expiresAt).toISOString()}`,
      `renewal      ${phase === "ready" ? `due ${new Date(renewAt).toISOString()}` : phase === "staged" ? "new token waiting for confirmation" : "PAUSED, last result unknown"}`,
      `permissions  ${session.scopes.join(", ")}`,
      ...(missing.length ? [`missing      ${missing.join(", ")}`] : []),
      `optional     threads_delete ${session.scopes.includes("threads_delete") ? "granted" : "not granted"} (only for threads_delete_post)`,
      `state        ${config.stateDir}`,
      ...(session.warning ? [`warning      ${session.warning}`] : []),
    ],
  };
}

export function registerThreads(server: McpServer, run: Run, { config, store, sessions, clock }: Threads): void {
  const who = `the Threads account of profile "${config.profile}" (user ID ${config.userId})`;

  const read = <S extends z.ZodObject>(
    name: string, inputSchema: S, description: string, work: (args: z.infer<S>) => Promise<Json>,
  ) =>
    server.registerTool(
      name,
      { description: `${description} ${who}.`, inputSchema: inputSchema as z.ZodObject, annotations: { readOnlyHint: true, openWorldHint: true } },
      (args) => run(args, () => work(args as z.infer<S>)),
    );

  read("threads_get_profile", readSchemas.get_profile, "Read the profile and token expiry of", async () => getProfile(await sessions.open()));
  read("threads_get_posts", readSchemas.get_posts, "List main posts, newest first, without reposts unless include_reposts is true, of", async (args) =>
    getPosts(await sessions.open(), args, clock));
  read("threads_get_post", readSchemas.get_post, "Read one post or reply of", async ({ post_id }) => getOwnPost(await sessions.open(), post_id));
  read("threads_get_replies", readSchemas.get_replies, "Read replies under a main post. scope=conversation includes nested replies. The post must belong to", async (args) =>
    getReplies(await sessions.open(), args));
  read("threads_get_my_replies", readSchemas.get_my_replies, "List replies written by", async (args) => getMyReplies(await sessions.open(), args, clock));
  read("threads_get_publishing_limits", readSchemas.get_publishing_limits, "Read how many posts, replies and deletions were used in 24 hours, and the totals, for", async (args) =>
    getPublishingLimits(await sessions.open(), args));
  read("threads_get_trending_topics", readSchemas.get_trending_topics, "Read trending topics of a country. For viewing only, through", async (args) =>
    getTrendingTopics(await sessions.open(), args));
  read("threads_get_post_insights", readSchemas.get_post_insights, "Read metrics of one post of", async (args) => getPostInsights(await sessions.open(), args));
  read("threads_get_account_insights", readSchemas.get_account_insights, "Read account metrics. Demographics need a breakdown and 100 followers. For", async (args) =>
    getAccountInsights(await sessions.open(), args, clock));

  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const open = () => sessions.open({ fresh: true });
  const context = { config, store, clock };
  server.registerTool(
    "threads_publish_post",
    { description: `Preview, then publish, a post or thread as ${who}.`, inputSchema: writeSchemas.publish_post, annotations },
    (args) => run(args, () => publish(context, open, "publish_post", args)),
  );
  server.registerTool(
    "threads_reply_to_post",
    { description: `Preview, then send, a reply under a main post of ${who}.`, inputSchema: writeSchemas.reply_to_post, annotations },
    (args) => run(args, () => publish(context, open, "reply_to_post", args)),
  );
  server.registerTool(
    "threads_manage_reply",
    { description: `Preview, then hide, unhide, approve or ignore, a reply under a main post of ${who}.`, inputSchema: manageSchema, annotations },
    (args) => run(args, () => manageReply(context, open, args)),
  );
  server.registerTool(
    "threads_delete_post",
    { description: `Preview, then permanently delete, one post or reply of ${who}. Needs the threads_delete permission.`, inputSchema: deleteSchema, annotations },
    (args) => run(args, () => deletePost(context, open, args)),
  );
}
