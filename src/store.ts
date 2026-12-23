import { closeSync, mkdirSync, openSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertPrivate } from "./config.ts";
import { ToolError } from "./errors.ts";

export interface Credential {
  token: string;
  issuedAt: number;
  expiresAt: number;
}

/**
 * `sending`: a renewal was sent and its result is unknown, so it is never sent again.
 * `staged`: the new token was received but not yet confirmed to belong to the account.
 */
export interface TokenState {
  envTokenHash: string;
  phase: "ready" | "sending" | "staged";
  active: Credential;
  staged?: Credential;
  /** After a refused renewal, do not try again before this time. */
  retryAt?: number;
}

export interface PartState {
  creationId?: string;
  /** Set durably before the publish request, so a crash leaves it visible. */
  publishing?: boolean;
  postId?: string;
  /** For a delete: the list that showed the item just before the request, and when it was posted. */
  listedIn?: string;
  postedAt?: number;
  /** For Facebook: the item is to be deleted, not only changed. */
  deleting?: boolean;
  /** For Facebook and X, set durably before the request: what to look for if the answer is lost. */
  sent?: SentPost;
}

export interface SentPost {
  at: number;
  textHash: string;
  photoIds?: string[];
  /** Unix seconds */
  scheduledFor?: number;
  /** For a comment: the post, and the comments it may be listed under. On X, `parents` holds the post it replies to. */
  postId?: string;
  parents?: string[];
}

export type Outcome = "in_progress" | "published" | "partial" | "failed" | "uncertain" | "deleted" | "done";

export interface Receipt {
  id: number;
  fingerprint: string;
  previewId: string;
  operation: string;
  outcome: Outcome;
  day: string;
  createdAt: number;
  updatedAt: number;
  parts: PartState[];
}

const receiptOf = (row: Record<string, unknown>): Receipt => ({
  id: row["id"] as number,
  fingerprint: row["fingerprint"] as string,
  previewId: row["preview_id"] as string,
  operation: row["operation"] as string,
  outcome: row["outcome"] as Outcome,
  day: row["day"] as string,
  createdAt: row["created_at"] as number,
  updatedAt: row["updated_at"] as number,
  parts: JSON.parse(row["parts"] as string) as PartState[],
});

/** Creates the file as 0600. Never opens an existing one: closing it would drop SQLite's locks. */
function createPrivate(file: string): void {
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Durable state of one profile on one platform. SQLite provides the atomic writes and the cross-process locks. */
export class Store {
  private readonly dir: string;
  private readonly db: DatabaseSync;

  constructor(config: { stateDir: string; userId: string; idName?: string }) {
    this.dir = config.stateDir;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    assertPrivate(this.dir);
    const file = path.join(this.dir, "state.db");
    createPrivate(file);
    for (const name of readdirSync(this.dir)) assertPrivate(path.join(this.dir, name));

    this.db = new DatabaseSync(file, { timeout: 5000 });
    this.db.exec(`
      PRAGMA secure_delete = ON;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL, preview_id TEXT NOT NULL,
        operation TEXT NOT NULL, outcome TEXT NOT NULL, day TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, parts TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS receipts_fingerprint ON receipts (fingerprint, id);
    `);
    this.db.prepare("INSERT OR IGNORE INTO kv VALUES ('user_id', ?)").run(config.userId);
    if (this.get("user_id") !== config.userId) {
      this.close();
      throw new ToolError(
        "STATE_BELONGS_TO_ANOTHER_ACCOUNT",
        `${this.dir} was created for a different ${config.idName ?? "user ID"}. Use another PROFILE_NAME or data folder.`,
      );
    }
  }

  close(): void {
    this.db.close();
  }

  private get(key: string): string | undefined {
    return this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key)?.["value"] as string | undefined;
  }

  /** X stores a login of its own form. */
  token<T = TokenState>(): T | undefined {
    const text = this.get("token");
    return text === undefined ? undefined : (JSON.parse(text) as T);
  }

  saveToken<T = TokenState>(state: T): void {
    this.db.prepare("INSERT OR REPLACE INTO kv VALUES ('token', ?)").run(JSON.stringify(state));
  }

  latestReceipt(fingerprint: string, outcome?: Outcome): Receipt | undefined {
    const row = this.db
      .prepare("SELECT * FROM receipts WHERE fingerprint = ? AND outcome = coalesce(?, outcome) ORDER BY id DESC LIMIT 1")
      .get(fingerprint, outcome ?? null);
    return row && receiptOf(row);
  }

  /** Receipts whose result is not known yet, oldest first. */
  openReceipts(operation: string): Receipt[] {
    return this.db
      .prepare("SELECT * FROM receipts WHERE operation = ? AND outcome IN ('uncertain', 'in_progress') ORDER BY id")
      .all(operation).map(receiptOf);
  }

  /** Whether this post or comment is already the confirmed result of another call. */
  isResult(operation: string, postId: string): boolean {
    return this.db
      .prepare("SELECT 1 FROM receipts, json_each(parts) WHERE operation = ? AND json_extract(json_each.value, '$.postId') = ? LIMIT 1")
      .get(operation, postId) !== undefined;
  }

  addReceipt(receipt: Omit<Receipt, "id">): Receipt {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO receipts (fingerprint, preview_id, operation, outcome, day, created_at, updated_at, parts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(receipt.fingerprint, receipt.previewId, receipt.operation, receipt.outcome, receipt.day,
        receipt.createdAt, receipt.updatedAt, JSON.stringify(receipt.parts));
    return { ...receipt, id: Number(lastInsertRowid) };
  }

  updateReceipt(receipt: Receipt): void {
    this.db
      .prepare("UPDATE receipts SET outcome = ?, day = ?, updated_at = ?, parts = ? WHERE id = ?")
      .run(receipt.outcome, receipt.day, receipt.updatedAt, JSON.stringify(receipt.parts), receipt.id);
  }

  /** Calls that published something, or may have. */
  countReceipts(operation: string, day: string): number {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM receipts WHERE operation = ? AND day = ? AND outcome <> 'failed'")
      .get(operation, day);
    return row!["n"] as number;
  }

  /**
   * Runs `work` while holding a lock shared by every process that uses this folder.
   * The lock is an open SQLite transaction, so the operating system releases it if the holder dies.
   */
  async withLock<T>(name: "token" | "publish" | "delete" | "manage", waitMs: number, work: () => Promise<T>): Promise<T> {
    const file = path.join(this.dir, `${name}.lock`);
    createPrivate(file);
    const lock = new DatabaseSync(file, { timeout: 0 });
    try {
      const deadline = Date.now() + waitMs;
      for (;;) {
        try {
          lock.exec("BEGIN EXCLUSIVE");
          break;
        } catch (error) {
          if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error; // 5 is SQLITE_BUSY
          if (Date.now() >= deadline) {
            throw new ToolError("BUSY", `Another ${name} operation for this account is still running. Nothing was sent. Try again later.`);
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      return await work();
    } finally {
      lock.close();
    }
  }
}
