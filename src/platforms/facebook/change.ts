import * as z from "zod/v4";
import { ApiError, causeOf, ToolError } from "../../errors.ts";
import { type Json, refOf } from "../../meta.ts";
import type { PartState, Receipt } from "../../store.ts";
import { accountFields, canonical, checkReadable, control, sha256 } from "../../write.ts";
import { graph, isUnreadable, type Method } from "./api.ts";
import { checkText, type Context } from "./publish.ts";
import { commentId, findInList, postId, readComment, readPost } from "./read.ts";
import { requireScopes, type Session } from "./session.ts";

export const changeSchemas = {
  edit_post: z.strictObject({
    post_id: postId.describe("A published or scheduled post of this Page"),
    text: z.string().min(1).max(60_000).describe("Replaces the whole text of the post"),
    ...control,
  }),
  delete_post: z.strictObject({ post_id: postId.describe("A published or scheduled post of this Page"), ...control }),
  manage_comment: z.strictObject({
    post_id: postId.describe("A post of this Page"),
    comment_id: commentId.describe("A comment or reply under that post"),
    action: z.enum(["hide", "unhide", "delete"]).describe("delete is permanent"),
    ...control,
  }),
};

const CHANGE_LOCK_WAIT = 10_000;
const PERMANENT = "Deleting is permanent and cannot be undone.";

const invalid = (message: string) => new ToolError("INVALID_ARGUMENTS", message);

/** A change to something that exists. Repeating it is harmless, because it is read again just before. */
interface Change {
  operation: "edit_post" | "delete_post" | "manage_comment";
  content: Json;
  targetId: string;
  scopes: string[];
  deletes: boolean;
  /** What a preview shows of the request itself. */
  asked?: Json;
  /**
   * Reads the target and refuses what cannot be changed. `version` is what the preview is bound to, so a preview
   * stops working when someone changes the target. `done` means it is already as wanted.
   */
  read(session: Session): Promise<{ shown: Json; version: Json; done: boolean }>;
  /** What to remember before a deletion, to recognize later that it worked. */
  trace?(session: Session): Promise<PartState>;
  /** For a deletion: whether the error from `read` proves that the target is gone. */
  isGone?(session: Session, error: unknown, state: PartState): Promise<boolean>;
  request: [method: Method, params: Record<string, string>];
}

export function editPost(context: Context, open: () => Promise<Session>, args: z.infer<typeof changeSchemas.edit_post>): Promise<Json> {
  const { mode, preview_id, ...content } = args;
  checkText(args.text);
  return change(context, open, { mode, preview_id }, {
    operation: "edit_post",
    content,
    asked: { content: { text: args.text } },
    targetId: args.post_id,
    scopes: ["pages_manage_posts"],
    deletes: false,
    async read(session) {
      const post = await readPost(session, args.post_id);
      const app = refOf(post["application"]);
      if (app !== undefined && app !== session.appId) throw invalid("Meta lets an app edit only the posts that were made with it. This one was not.");
      return {
        shown: { target: post, new_text: args.text }, version: { message: post["message"] }, done: post["message"] === args.text,
      };
    },
    request: ["POST", { message: args.text }],
  });
}

export function deletePost(context: Context, open: () => Promise<Session>, args: z.infer<typeof changeSchemas.delete_post>): Promise<Json> {
  const { mode, preview_id, ...content } = args;
  let list = "";
  return change(context, open, { mode, preview_id }, {
    operation: "delete_post",
    content,
    targetId: args.post_id,
    scopes: ["pages_manage_posts"],
    deletes: true,
    async read(session) {
      const post = await readPost(session, args.post_id);
      list = `${session.pageId}/${post["is_published"] === false ? "scheduled_posts" : "published_posts"}`;
      return { shown: { target: post, warning: PERMANENT }, version: { message: post["message"], is_published: post["is_published"] }, done: false };
    },
    async trace(session) {
      // Only helps to settle a lost answer later, so a problem here does not stop the deletion.
      const listed = await findInList(session, list, { fields: "id" }, args.post_id, 5).catch(() => undefined);
      return listed ? { listedIn: list } : {};
    },
    // Gone means: it cannot be read any more, and the list that showed it before the request no longer does.
    isGone: async (session, error, { listedIn }) =>
      isUnreadable(error) && listedIn !== undefined && await findInList(session, listedIn, { fields: "id" }, args.post_id).catch(() => undefined) === false,
    request: ["DELETE", {}],
  });
}

export function manageComment(context: Context, open: () => Promise<Session>, args: z.infer<typeof changeSchemas.manage_comment>): Promise<Json> {
  const { mode, preview_id, ...content } = args;
  const { action } = args;
  return change(context, open, { mode, preview_id }, {
    operation: "manage_comment",
    content,
    asked: { action },
    targetId: args.comment_id,
    scopes: ["pages_manage_engagement", "pages_read_user_content"],
    deletes: action === "delete",
    async read(session) {
      const comment = await readComment(session, args.post_id, args.comment_id);
      const { is_hidden: hidden, message } = comment;
      if (action === "hide" && refOf(comment["from"]) === session.pageId) throw invalid("Facebook does not let a Page hide its own comments. They can be deleted.");
      if (action === "hide" && hidden !== true && comment["can_hide"] === false) throw invalid("Facebook does not allow this comment to be hidden.");
      const effect = {
        hide: "Only its author and their friends will still see this comment. It can be undone with unhide.",
        unhide: "Shows this comment to everyone again.",
        delete: PERMANENT,
      }[action];
      const done = action !== "delete" && hidden === (action === "hide");
      return { shown: { comment, effect: done ? "None. The comment already has this status." : effect }, version: { message, hidden }, done };
    },
    // Gone means: the list that showed it for the preview was read to its end without it, and it cannot be read by itself.
    isGone: async (session, error) => error instanceof ToolError && error.code === "OUTSIDE_ACCOUNT_OR_INVALID_TARGET" &&
      await graph("GET", args.comment_id, { fields: "id" }, session).then(() => false, isUnreadable),
    request: action === "delete" ? ["DELETE", {}] : ["POST", { is_hidden: String(action === "hide") }],
  });
}

const finished = (item: Change, receipt: Receipt, already: boolean): Json => ({
  completed: true,
  [item.deletes ? "already_deleted" : "already_done"]: already,
  confirmed_ids: [item.targetId],
  recorded_at: new Date(receipt.updatedAt).toISOString(),
});

async function change(
  context: Context, open: () => Promise<Session>, given: { mode: string | undefined; preview_id: string | undefined }, item: Change,
): Promise<Json> {
  const { config, store } = context;
  const { operation, content, targetId } = item;
  const request = { page_id: config.pageId, operation, arguments: content };
  const scope = canonical({ profile: config.profile, ...request, operation: `facebook_${operation}` });
  checkReadable(scope);
  const fingerprint = sha256(canonical({ operation, target: targetId }));
  /** Each finished change starts a new round, so an old preview cannot undo a newer change. */
  const idFor = (version: Json) => sha256(canonical({ ...request, version, round: store.latestReceipt(fingerprint, "done")?.id ?? 0 }));

  if (given.mode === "execute") {
    if (!given.preview_id) throw mismatch();
    const session = await open();
    return store.withLock("manage", CHANGE_LOCK_WAIT, () => execute(context, session, item, given.preview_id!, fingerprint, idFor));
  }
  if (given.preview_id !== undefined) throw invalid("preview_id goes with mode=execute.");
  const session = await open();
  requireScopes(session, ...item.scopes);
  const preview = { locked: true, page_name: session.name, scope, executed: false, ...accountFields("Facebook", session.name, session.pageId), target_id: targetId, ...item.asked };
  try {
    const { shown, version } = await item.read(session);
    return { ...preview, preview_id: idFor(version), ...shown };
  } catch (error) {
    const last = store.latestReceipt(fingerprint);
    if (!last || !item.deletes || !last.parts[0]!.deleting || !(isUnreadable(error) || (error as ToolError).code === "OUTSIDE_ACCOUNT_OR_INVALID_TARGET")) throw error;
    if (last.outcome === "done") return { preview_id: last.previewId, executed: false, ...finished(item, last, true), completed: undefined };
    return { ...preview, preview_id: last.previewId, next_step: "An earlier deletion was not confirmed, and the item can no longer be read. Execute to find out if it is gone." };
  }
}

const mismatch = () => new ToolError(
  "LOCKED_MATCHING_PREVIEW_REQUIRED",
  "preview_id does not match this request, or the item was changed since the preview. Preview it again and check what would change.",
);

async function execute(
  { store, clock }: Context, session: Session, item: Change, previewId: string, fingerprint: string, idFor: (version: Json) => string,
): Promise<Json> {
  const save = (receipt: Receipt, outcome: Receipt["outcome"]) => {
    receipt.outcome = outcome;
    receipt.updatedAt = clock.now();
    store.updateReceipt(receipt);
  };
  const what = item.deletes ? "DELETE" : item.operation === "edit_post" ? "EDIT" : "MANAGE";
  const problem = (outcome: "failed" | "uncertain", error: unknown): Json => ({
    completed: false,
    confirmed_ids: [],
    error: `${what}_${outcome === "failed" ? "FAILED" : "UNCERTAIN"}`,
    cause: causeOf(error),
    next_step: outcome === "failed"
      ? "Facebook refused, and nothing changed. Correct the cause, then repeat this exact call."
      : "The change may or may not have been made. Repeat this exact call to find out and finish. If that does not settle it, look at the Page.",
  });

  const last = store.latestReceipt(fingerprint);
  const lastDone = store.latestReceipt(fingerprint, "done");
  if (lastDone?.previewId === previewId) return finished(item, lastDone, true);
  let receipt = last?.previewId === previewId ? last : undefined;

  let current: Awaited<ReturnType<Change["read"]>>;
  try {
    current = await item.read(session);
  } catch (error) {
    if (!receipt) throw error;
    if (item.isGone && await item.isGone(session, error, receipt.parts[0]!)) {
      save(receipt, "done");
      return finished(item, receipt, true);
    }
    if (receipt.outcome === "failed") throw error;
    return problem("uncertain", error);
  }
  // After a lost answer the target can already be as wanted. Otherwise it must still be what the preview showed.
  if (!(receipt && current.done) && idFor(current.version) !== previewId) throw mismatch();
  requireScopes(session, ...item.scopes);

  const now = clock.now();
  // The durable record exists before the request.
  const state: PartState = { postId: item.targetId, ...(item.deletes ? { deleting: true, ...await item.trace?.(session) } : {}) };
  if (receipt) receipt.parts = [state];
  else {
    receipt = store.addReceipt({
      fingerprint, previewId, operation: item.operation, outcome: "in_progress",
      day: new Date(now).toISOString().slice(0, 10), createdAt: now, updatedAt: now, parts: [state],
    });
  }
  if (!current.done) {
    save(receipt, "in_progress");
    try {
      const [method, params] = item.request;
      const { success } = await graph(method, item.targetId, params, session);
      if (success !== true) throw new ApiError("UNEXPECTED_META_RESPONSE", "Facebook did not confirm the change.", success === false);
    } catch (error) {
      const outcome = error instanceof ApiError && error.rejected && !(item.deletes && isUnreadable(error)) ? "failed" : "uncertain";
      save(receipt, outcome);
      return problem(outcome, error);
    }
  }
  save(receipt, "done");
  return finished(item, receipt, current.done);
}
