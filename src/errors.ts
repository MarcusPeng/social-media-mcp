/** An error whose code and message are safe to show to the agent. */
export class ToolError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/**
 * A failed Threads request. `rejected` is true only when Meta clearly refused it.
 * When it is false the request may have taken effect.
 */
export class ApiError extends ToolError {
  readonly rejected: boolean;

  constructor(code: string, message: string, rejected: boolean, meta?: Record<string, unknown>) {
    super(code, message, meta ? { meta } : {});
    this.rejected = rejected;
  }
}

/** What went wrong, in the form that write tools report. */
export const causeOf = (error: unknown): Record<string, unknown> =>
  error instanceof ToolError ? { code: error.code, message: error.message, ...error.details } : { code: "LOCAL_ERROR" };

/** Meta uses the same answer for "does not exist" and "no permission", so this alone proves neither. */
export const isMissing = (error: unknown): boolean => {
  const meta = error instanceof ApiError ? (error.details["meta"] as Record<string, unknown> | undefined) : undefined;
  return meta?.["code"] === 100 && meta["subcode"] === 33;
};

/** Remembers the real secrets so they can be removed from anything that leaves the process. */
export class Secrets {
  private readonly values = new Set<string>();

  add(value: string): void {
    this.values.add(value);
    this.values.add(encodeURIComponent(value));
  }

  redact(text: string): string {
    // Longest first, so a secret contained in another one cannot leave a remainder.
    for (const value of [...this.values].sort((a, b) => b.length - a.length)) {
      text = text.replaceAll(value, "[REDACTED]");
    }
    return text;
  }

  isIn(text: string): boolean {
    return this.redact(text) !== text;
  }
}
