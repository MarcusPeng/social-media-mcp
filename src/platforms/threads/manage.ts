import * as z from "zod/v4";
import { graph, isMissing, type Json, refOf } from "./api.ts";
import { ApiError, causeOf, ToolError } from "../../errors.ts";
import { id } from "./post.ts";
import type { Context } from "./publish.ts";
import { findInList, readOwnItem, readPost, REPLIES } from "./read.ts";
import { requireScopes, type Session } from "./session.ts";
import type { Receipt } from "../../store.ts";
import { accountFields, canonical, control, sha256 } from "../../write.ts";

const ACTIONS = {
  hide: { wanted: ["HIDDEN"], effect: "Hides this reply and everything under it. It can be undone with unhide." },
  unhide: { wanted: ["NOT_HUSHED", "UNHUSHED"], effect: "Shows this reply and everything under it again." },
  approve: { wanted: ["approved"], effect: "Publishes this pending reply under the post." },
  ignore: { wanted: ["ignored"], effect: "Keeps this pending reply unpublished. It can still be approved later." },
};
type Action = keyof typeof ACTIONS;

export const manageSchema = z.strictObject({
  post_id: id.describe("A main post of this account"),
  reply_id: id.describe("A reply under that post. Only top-level replies can be hidden."),
  action: z.enum(["hide", "unhide", "approve", "ignore"]).describe("approve and ignore are for pending replies"),
  ...control,
});
type Args = z.infer<typeof manageSchema>;

const MANAGE_LOCK_WAIT = 10_000;

export async function manageReply(context: Context, open: () => Promise<Session>, args: Args): Promise<Json> {
  const { config, store } = context;
  const { mode, preview_id: givenId, ...content } = args;
  const fingerprint = sha256(canonical({ operation: "manage_reply", reply_id: args.reply_id }));
  const request = { user_id: config.userId, operation: "manage_reply", arguments: content };
  /** Each finished change starts a new round, so hide, unhide and hide again work, but an old preview cannot undo a newer change. */
  const currentId = () => sha256(canonical({ ...request, round: store.latestReceipt(fingerprint, "done")?.id ?? 0 }));

  if (mode === "execute") {
    /** The finished receipt if this very call was already carried out. */
    const finished = (): Receipt | undefined => {
      const last = store.latestReceipt(fingerprint, "done");
      if (last && last.previewId === givenId) return last;
      if (givenId === currentId()) return undefined;
      throw new ToolError(
        "LOCKED_MATCHING_PREVIEW_REQUIRED",
        "preview_id does not match this action, or the reply was changed since the preview. Preview it again and check the result.",
      );
    };
    finished();
    const session = await open();
    return store.withLock("manage", MANAGE_LOCK_WAIT, async () => {
      const done = finished();
      return done ? result(done, true) : execute(context, session, args, fingerprint);
    });
  }

  if (givenId !== undefined) throw new ToolError("INVALID_ARGUMENTS", "preview_id goes with mode=execute.");
  const session = await open();
  const { row, status, post } = await locate(session, args);
  const { username, text, media_type, timestamp, permalink } = row;
  return {
    locked: true,
    preview_id: currentId(),
    username: session.username,
    scope: canonical({ profile: config.profile, ...request, operation: "threads_manage_reply" }),
    executed: false,
    reply: { id: args.reply_id, username, media_type, text, timestamp, permalink },
    current_status: status,
    effect: ACTIONS[args.action].wanted.includes(status) ? "None. The reply already has this status." : ACTIONS[args.action].effect,
    ...accountFields("Threads", session.username, session.userId),
    action: args.action,
    target_id: args.reply_id,
    post: { id: args.post_id, text: post["text"], permalink: post["permalink"] },
  };
}

const result = (receipt: Receipt, already: boolean) => ({
  completed: true,
  already_done: already,
  confirmed_ids: [receipt.parts[0]!.postId!],
  recorded_at: new Date(receipt.updatedAt).toISOString(),
});

/** Finds the reply through the lists of the account's own post, because others' replies may not be readable directly. */
async function locate(session: Session, { post_id: postId, reply_id: replyId, action }: Args): Promise<{ row: Json; status: string; post: Json }> {
  requireScopes(session, "threads_read_replies", "threads_manage_replies");
  const post = await readOwnItem(session, postId, "managed");
  if (post["is_reply"] === true) throw new ToolError("INVALID_ARGUMENTS", "post_id must be a main post, not a reply.");

  if (action === "approve" || action === "ignore") {
    const pending = await findInList(session, `${postId}/pending_replies`, { fields: `${REPLIES},reply_approval_status` }, replyId);
    if (pending) return { row: pending, status: String(pending["reply_approval_status"] ?? "pending"), post };
    const visible = await findInList(session, `${postId}/conversation`, { fields: REPLIES }, replyId);
    if (!visible) throw outside();
    if (action === "ignore") throw new ToolError("INVALID_ARGUMENTS", "This reply is already public. Only pending replies can be ignored.");
    return { row: visible, status: "approved", post };
  }

  let row = await findInList(session, `${postId}/replies`, { fields: REPLIES }, replyId);
  if (!row) {
    try {
      row = await readPost(session, replyId);
    } catch (error) {
      throw isMissing(error) ? outside() : error;
    }
    if (refOf(row["root_post"]) !== postId) throw outside();
    if (refOf(row["replied_to"]) !== postId) {
      throw new ToolError("INVALID_ARGUMENTS", "Threads can only hide replies directly under the post. Hiding one also hides everything under it.");
    }
  }
  if (row["is_reply_owned_by_me"] === true) {
    throw new ToolError("INVALID_ARGUMENTS", "Threads does not let an account hide its own replies. threads_delete_post can delete them.");
  }
  return { row, status: String(row["hide_status"] ?? "unknown"), post };
}

const outside = () => new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", "No such reply was found under this post.");

async function execute(context: Context, session: Session, args: Args, fingerprint: string): Promise<Json> {
  const { store, clock } = context;
  const { action, reply_id: replyId } = args;
  const { status } = await locate(session, args);
  const already = ACTIONS[action].wanted.includes(status);

  const now = clock.now();
  const last = store.latestReceipt(fingerprint);
  // An unfinished receipt of this same call is continued. The status just read shows whether it took effect.
  const receipt = last && last.previewId === args.preview_id ? last : store.addReceipt({
    fingerprint, previewId: args.preview_id!, operation: "manage_reply", outcome: "in_progress",
    day: new Date(now).toISOString().slice(0, 10), createdAt: now, updatedAt: now, parts: [{ postId: replyId }],
  });
  const save = (outcome: Receipt["outcome"]) => {
    receipt.outcome = outcome;
    receipt.updatedAt = clock.now();
    store.updateReceipt(receipt);
  };
  if (!already) {
    save("in_progress");
    const pending = action === "approve" || action === "ignore";
    try {
      const body = await graph("POST", `${replyId}/${pending ? "manage_pending_reply" : "manage_reply"}`, {
        [pending ? "approve" : "hide"]: String(action === "approve" || action === "hide"),
      }, session.token);
      if (body["success"] !== true) {
        throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads did not confirm the change.", body["success"] === false);
      }
    } catch (error) {
      const failed = error instanceof ApiError && error.rejected;
      save(failed ? "failed" : "uncertain");
      return {
        completed: false,
        confirmed_ids: [],
        error: failed ? "MANAGE_FAILED" : "MANAGE_UNCERTAIN",
        cause: causeOf(error),
        next_step: failed
          ? "Threads refused, and nothing changed. Correct the cause, then repeat this exact call."
          : "The change may or may not have been made. Repeat this exact call to find out and finish.",
      };
    }
  }
  save("done");
  return result(receipt, already);
}
