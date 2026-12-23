import { ApiError } from "./errors.ts";

export type Json = Record<string, unknown>;
export type Params = Record<string, string | undefined>;

type Method = "GET" | "POST" | "DELETE";

const TIMEOUT_MS = 30_000;
const MAX_BODY = 4 * 1024 * 1024;

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Meta's IDs can exceed 2^53, so whole numbers too large for a JS number stay as text. */
export function parseJson(text: string): unknown {
  const revive = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? "")
      ? context!.source
      : value;
  return JSON.parse(text, revive as (key: string, value: unknown) => unknown);
}

/** An ID field that Meta returns either directly or as { id }. */
export const refOf = (value: unknown): string | undefined => {
  const id = isObject(value) ? value["id"] : value;
  return typeof id === "string" ? id : typeof id === "number" ? String(id) : undefined;
};

/** Meta uses the same answer for "does not exist" and "no permission", so this alone proves neither. */
export const isMissing = (error: unknown): boolean => {
  const meta = error instanceof ApiError ? (error.details["meta"] as Json | undefined) : undefined;
  return meta?.["code"] === 100 && meta["subcode"] === 33;
};

/** One of Meta's Graph API hosts. */
export class MetaApi {
  private readonly name: string;
  private readonly host: string;
  private readonly throttled: readonly number[];
  private readonly unclear: readonly number[];
  private readonly usage: (headers: Headers) => Json;

  /**
   * `throttled` are the error codes for too many requests. `unclear` are codes that do not prove that a request
   * was refused, whatever the HTTP status. `usage` reads what rate-limit headers add to a RATE_LIMITED error.
   */
  constructor(options: { name: string; host: string; throttled: readonly number[]; unclear?: readonly number[]; usage?: (headers: Headers) => Json }) {
    this.name = options.name;
    this.host = options.host;
    this.throttled = options.throttled;
    this.unclear = options.unclear ?? [];
    this.usage = options.usage ?? (() => ({}));
  }

  invalid(what: string): ApiError {
    return new ApiError("UNEXPECTED_META_RESPONSE", `${this.name} returned an unexpected response (${what}).`, false);
  }

  /** Returns the ID as a string, or fails. */
  idOf(value: unknown): string {
    const text = typeof value === "number" ? String(value) : value;
    if (typeof text !== "string" || !/^[1-9][0-9]{0,24}$/.test(text)) throw this.invalid("no valid ID");
    return text;
  }

  rowsOf(body: Json, key = "data"): Json[] {
    const rows = body[key];
    if (!Array.isArray(rows) || !rows.every(isObject)) throw this.invalid(`no ${key} list`);
    return rows;
  }

  private error(status: number, error: Json, headers: Headers): ApiError {
    const code = typeof error["code"] === "number" ? error["code"] : undefined;
    const meta = {
      http_status: status,
      code,
      subcode: error["error_subcode"],
      type: error["type"] ?? error["error_type"],
      message: error["message"] ?? error["error_message"],
      user_message: error["error_user_msg"], // often the real reason, in the language of the account
      trace_id: error["fbtrace_id"],
    };
    const text = typeof meta.message === "string" ? meta.message : "no message";
    const rejected = status >= 400 && status < 500 && status !== 408 && !(code !== undefined && this.unclear.includes(code));
    if (status === 429 || (code !== undefined && this.throttled.includes(code))) {
      return new ApiError("RATE_LIMITED", `Meta is limiting requests: ${text}`, rejected, { ...meta, ...this.usage(headers) });
    }
    if (code === 190) return new ApiError("TOKEN_REJECTED", `Meta rejected the access token: ${text}`, rejected, meta);
    if (code === 10 || (code !== undefined && code >= 200 && code < 300)) {
      return new ApiError("ADVANCED_ACCESS_REQUIRED_OR_DENIED", `Meta denied access: ${text}`, rejected, meta);
    }
    return rejected
      ? new ApiError("META_REJECTED_CHECK_PERMISSIONS_OR_PARAMETERS", `Meta rejected the request: ${text}`, true, meta)
      : new ApiError("META_SERVER_ERROR", `Meta failed to process the request: ${text}`, false, meta);
  }

  /**
   * One request, never retried. `path` starts with a version for normal endpoints.
   * With no bearer, the credential is in `params`, as Meta documents for token endpoints.
   */
  async request(method: Method, path: string, params: Params, bearer?: string, timeoutMs = TIMEOUT_MS): Promise<Json> {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) form.set(key, value);
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (bearer) headers["authorization"] = `Bearer ${bearer}`;

    const query = method === "GET" || (method === "DELETE" && form.size) ? `?${form}` : "";

    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.host}/${path}${query}`, {
        method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        ...(method === "POST" ? { body: form } : {}),
      });
      text = await response.text();
    } catch {
      // The original error is dropped because it can contain the URL.
      throw new ApiError("REQUEST_FAILED", `No complete answer from ${this.name} (network error or timeout).`, false);
    }
    const { status } = response;
    if (text.length > MAX_BODY) throw this.invalid("too large");
    let body: unknown;
    try {
      body = parseJson(text);
    } catch {
      if (status === 429) throw this.error(status, {}, response.headers);
      throw this.invalid(`HTTP ${status}, not JSON`);
    }
    if (!isObject(body)) throw this.invalid(`HTTP ${status}`);
    if (isObject(body["error"])) throw this.error(status, body["error"], response.headers);
    if (body["error_message"] !== undefined || body["error_type"] !== undefined) throw this.error(status, body, response.headers);
    if (status !== 200) throw status >= 400 ? this.error(status, {}, response.headers) : this.invalid(`HTTP ${status}`);
    return body;
  }
}
