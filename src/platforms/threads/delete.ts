import * as z from "zod/v4";
import { graph, idOf, isMissing, type Json } from "./api.ts";
import { ApiError, causeOf, ToolError } from "../../errors.ts";
import { id } from "./post.ts";
import { type Context, verifyQuota } from "./publish.ts";
import { findInList, readOwnItem } from "./read.ts";
import { requireScopes, type Session } from "./session.ts";
import type { Receipt } from "../../store.ts";
import { accountFields, canonical, control, sha256 } from "../../write.ts";

export const deleteSchema = z.strictObject({ post_id: id.describe("A post or reply of this account"), ...control });

const DELETE_LOCK_WAIT = 10_000;
const PERMANENT = "Deleting is permanent and cannot be undone.";

export async function deletePost(context: Context, open: () => Promise<Session>, args: z.infer<typeof deleteSchema>): Promise<Json> {
  const { config, store } = context;
  const { post_id: postId } = args;
  const request = { user_id: config.userId, operation: "delete_post", arguments: { post_id: postId } };
  const previewId = sha256(canonical(request));

  if (args.mode === "execute") {
    if (args.preview_id !== previewId) {
      throw new ToolError(
        "LOCKED_MATCHING_PREVIEW_REQUIRED",
        "preview_id does not match this post on this account. Preview it again and check what would be deleted.",
      );
    }
    const session = await open();
    return store.withLock("delete", DELETE_LOCK_WAIT, () => execute(context, session, postId, previewId));
  }

  if (args.preview_id !== undefined) throw new ToolError("INVALID_ARGUMENTS", "preview_id goes with mode=execute.");
  const session = await open();
  const receipt = store.latestReceipt(previewId);
  if (receipt?.outcome === "deleted") return { preview_id: previewId, executed: false, ...alreadyDeleted(receipt) };
  requireScopes(session, "threads_delete");
  const preview = {
    locked: true,
    preview_id: previewId,
    username: session.username,
    scope: canonical({ profile: config.profile, ...request, operation: "threads_delete_post" }),
    executed: false,
    ...accountFields("Threads", session.username, session.userId),
    target_id: postId,
  };
  try {
    const { media_type, is_reply, text, timestamp, permalink } = await readOwnItem(session, postId, "deleted");
    return { ...preview, target: { id: postId, media_type, is_reply, text, timestamp, permalink }, warning: PERMANENT };
  } catch (error) {
    if (!receipt || !isMissing(error)) throw error;
    return { ...preview, next_step: "An earlier delete of this item was not confirmed, and it can no longer be read. Execute to find out if it is gone." };
  }
}

const alreadyDeleted = (receipt: Receipt) => ({
  already_deleted: true,
  confirmed_ids: [receipt.parts[0]!.postId!],
  recorded_at: new Date(receipt.updatedAt).toISOString(),
});

const listFor = (target: Json) =>
  target["is_reply"] === true ? "me/replies" : target["ghost_post_status"] !== undefined ? "me/ghost_posts" : "me/threads";

/** Whether the account's own list shows the item, or undefined if that cannot be told. */
async function isListed(context: Context, session: Session, list: string, postId: string, postedAt: number): Promise<boolean | undefined> {
  const until = Math.min(postedAt + 60_000, context.clock.now());
  try {
    const found = await findInList(session, list, {
      fields: "id", since: String(Math.floor(postedAt / 1000) - 60), until: String(Math.floor(until / 1000)),
    }, postId);
    return found === undefined ? undefined : found !== false;
  } catch {
    return undefined;
  }
}

async function execute(context: Context, session: Session, postId: string, previewId: string): Promise<Json> {
  const { store, clock } = context;
  const save = (receipt: Receipt, outcome: Receipt["outcome"]) => {
    receipt.outcome = outcome;
    receipt.updatedAt = clock.now();
    store.updateReceipt(receipt);
  };
  const problem = (outcome: "failed" | "uncertain", error: unknown) => ({
    completed: false,
    confirmed_ids: [],
    error: outcome === "failed" ? "DELETE_FAILED" : "DELETE_UNCERTAIN",
    cause: causeOf(error),
    next_step: outcome === "failed"
      ? "Threads refused, and the item was not deleted. Correct the cause, then repeat this exact call."
      : "The item may or may not be gone. Repeat this exact call to find out. If that does not settle it, look in the Threads app.",
  });

  let receipt = store.latestReceipt(previewId);
  if (receipt?.outcome === "deleted") return { completed: true, ...alreadyDeleted(receipt) };

  let target: Json;
  try {
    target = await readOwnItem(session, postId, "deleted");
  } catch (error) {
    if (!receipt) throw error;
    // Gone means: it cannot be read any more, and the list that showed it before the request no longer does.
    const { listedIn, postedAt } = receipt.parts[0]!;
    if (isMissing(error) && listedIn && await isListed(context, session, listedIn, postId, postedAt!) === false) {
      save(receipt, "deleted");
      return { completed: true, ...alreadyDeleted(receipt) };
    }
    if (receipt.outcome === "failed") throw error;
    return problem("uncertain", error);
  }

  requireScopes(session, "threads_delete");
  await verifyQuota(session, [{ count: 1, prefix: "delete_", label: "deletions" }]);
  const postedAt = Date.parse(String(target["timestamp"]));
  const list = listFor(target);
  // Only helps to settle a lost answer later, so a problem here does not stop the delete.
  const listed = !Number.isNaN(postedAt) && await isListed(context, session, list, postId, postedAt);
  const parts = [{ postId, ...(listed ? { listedIn: list, postedAt } : {}) }];

  // The durable record exists before the request. Repeating a delete is harmless, since the item was just read.
  const now = clock.now();
  if (receipt) {
    receipt.parts = parts;
    save(receipt, "in_progress");
  } else {
    receipt = store.addReceipt({
      fingerprint: previewId, previewId, operation: "delete_post", outcome: "in_progress",
      day: new Date(now).toISOString().slice(0, 10), createdAt: now, updatedAt: now, parts,
    });
  }
  try {
    const result = await graph("DELETE", postId, {}, session.token);
    if (result["success"] !== true || idOf(result["deleted_id"]) !== postId) {
      throw new ApiError("UNEXPECTED_META_RESPONSE", "Threads did not confirm the deletion.", result["success"] === false);
    }
  } catch (error) {
    const outcome = error instanceof ApiError && error.rejected && !isMissing(error) ? "failed" : "uncertain";
    save(receipt, outcome);
    return problem(outcome, error);
  }
  save(receipt, "deleted");
  return { completed: true, already_deleted: false, confirmed_ids: [postId] };
}
