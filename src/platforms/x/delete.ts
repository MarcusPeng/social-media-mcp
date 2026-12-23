import * as z from "zod/v4";
import { ApiError, causeOf, ToolError } from "../../errors.ts";
import type { Json } from "../../meta.ts";
import type { Receipt } from "../../store.ts";
import { accountFields, canonical, control, sha256 } from "../../write.ts";
import { dataOf, invalid, isMissing, request } from "./api.ts";
import { estimate } from "./costs.ts";
import { type Context, requireWriting } from "./publish.ts";
import { id, readOwn } from "./read.ts";
import type { Account, Session } from "./session.ts";

export const deleteSchema = z.strictObject({ post_id: id.describe("A post or reply of this account"), ...control });

const DELETE_LOCK_WAIT = 10_000;

async function readTarget(session: Session, postId: string): Promise<Json> {
  const { post, isRepost } = await readOwn(session, postId);
  if (isRepost) throw new ToolError("OUTSIDE_ACCOUNT_OR_INVALID_TARGET", "That is a repost. Only this account's own posts and replies can be deleted.");
  return post;
}

const alreadyDeleted = (receipt: Receipt) => ({
  already_deleted: true, confirmed_ids: [receipt.parts[0]!.postId!], recorded_at: new Date(receipt.updatedAt).toISOString(),
});

export async function deletePost(context: Context, open: () => Promise<Account>, args: z.infer<typeof deleteSchema>): Promise<Json> {
  const { config, store } = context;
  const { post_id: postId, mode, preview_id: given } = args;
  const content = { user_id: config.userId, operation: "x_delete_post", arguments: { post_id: postId } };
  const previewId = sha256(canonical(content));

  if (mode === "execute") {
    if (given !== previewId) {
      throw new ToolError(
        "LOCKED_MATCHING_PREVIEW_REQUIRED",
        "preview_id does not match this post on this account. Preview it again and check what would be deleted.",
      );
    }
    const account = await open();
    return store.withLock("delete", DELETE_LOCK_WAIT, () => execute(context, account, postId, previewId));
  }

  if (given !== undefined) throw new ToolError("INVALID_ARGUMENTS", "preview_id goes with mode=execute.");
  const receipt = store.latestReceipt(previewId);
  if (receipt?.outcome === "deleted") return { preview_id: previewId, executed: false, ...alreadyDeleted(receipt) };
  const account = await open();
  requireWriting(account);
  const preview = {
    locked: true, preview_id: previewId, username: account.username, scope: canonical({ profile: config.profile, ...content }), executed: false,
    ...accountFields("X", account.username, account.userId),
    target_id: postId,
    estimated_cost: estimate({ deletion: 1, post_read: 1, account_check: 1 }),
  };
  try {
    return { ...preview, target: await readTarget(account, postId), warning: "Deleting is permanent and cannot be undone." };
  } catch (error) {
    if (!receipt || !isMissing(error)) throw error;
    return { ...preview, next_step: "An earlier delete of this post was not confirmed, and it can no longer be read. Execute to record that it is gone." };
  }
}

async function execute({ store, clock }: Context, account: Account, postId: string, previewId: string): Promise<Json> {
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
      ? "X refused, and the post was not deleted. Correct the cause, then repeat this exact call."
      : "The post may or may not be gone. Repeat this exact call to find out.",
  });

  let receipt = store.latestReceipt(previewId);
  if (receipt?.outcome === "deleted") return { completed: true, ...alreadyDeleted(receipt) };
  requireWriting(account);
  try {
    await readTarget(account, postId);
  } catch (error) {
    if (!receipt || receipt.outcome === "failed") throw error;
    // It could be read right before the first request, and X now says that it does not exist.
    if (!isMissing(error)) return problem("uncertain", error);
    save(receipt, "deleted");
    return { completed: true, ...alreadyDeleted(receipt) };
  }

  // The durable record exists before the request. Repeating a delete is harmless, since the post was just read.
  const now = clock.now();
  if (receipt) save(receipt, "in_progress");
  else {
    receipt = store.addReceipt({
      fingerprint: previewId, previewId, operation: "delete_post", outcome: "in_progress",
      day: new Date(now).toISOString().slice(0, 10), createdAt: now, updatedAt: now, parts: [{ postId }],
    });
  }
  try {
    const { deleted } = dataOf(await request("DELETE", `tweets/${postId}`, account.authorization));
    if (deleted !== true) throw invalid("the deletion is not confirmed");
  } catch (error) {
    const outcome = error instanceof ApiError && error.rejected && !isMissing(error) ? "failed" : "uncertain";
    save(receipt, outcome);
    return problem(outcome, error);
  }
  save(receipt, "deleted");
  return { completed: true, already_deleted: false, confirmed_ids: [postId] };
}
