import { ApiError } from "../../errors.ts";

export type Json = Record<string, unknown>;
export type Params = Record<string, string | undefined>;

type Method = "GET" | "POST" | "DELETE";

const HOST = "https://graph.threads.com";
const TIMEOUT_MS = 30_000;
const MAX_BODY = 4 * 1024 * 1024;
const THROTTLED = [4, 17, 32, 613];

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Threads IDs can exceed 2^53, so whole numbers too large for a JS number stay as text. */
export function parseJson(text: string): unknown {
  const revive = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? "")
      ? context!.source
      : value;
  return JSON.parse(text, revive as (key: string, value: unknown) => unknown);
}

const invalid = (what: string) =>
  new ApiError("UNEXPECTED_META_RESPONSE", `Threads returned an unexpected response (${what}).`, false);

/** Returns the ID as a string, or fails. */
export function idOf(value: unknown): string {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^[1-9][0-9]{0,24}$/.test(text)) throw invalid("no valid ID");
  return text;
}

/** An ID field that Meta returns either directly or as { id }. */
export const refOf = (value: unknown): string | undefined => {
  const id = isObject(value) ? value["id"] : value;
  return typeof id === "string" ? id : typeof id === "number" ? String(id) : undefined;
};

export function rowsOf(body: Json, key = "data"): Json[] {
  const rows = body[key];
  if (!Array.isArray(rows) || !rows.every(isObject)) throw invalid(`no ${key} list`);
  return rows;
}

function metaError(status: number, error: Json): ApiError {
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
  const rejected = status >= 400 && status < 500 && status !== 408;
  if (status === 429 || (code !== undefined && THROTTLED.includes(code))) {
    return new ApiError("RATE_LIMITED", `Meta is limiting requests: ${text}`, rejected, meta);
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
export async function request(method: Method, path: string, params: Params, bearer?: string): Promise<Json> {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) form.set(key, value);
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (bearer) headers["authorization"] = `Bearer ${bearer}`;

  let status: number;
  let text: string;
  try {
    const response = await fetch(`${HOST}/${path}${method === "GET" ? `?${form}` : ""}`, {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(method === "POST" ? { body: form } : {}),
    });
    status = response.status;
    text = await response.text();
  } catch {
    // The original error is dropped because it can contain the URL.
    throw new ApiError("REQUEST_FAILED", "No complete answer from Threads (network error or timeout).", false);
  }
  if (text.length > MAX_BODY) throw invalid("too large");
  let body: unknown;
  try {
    body = parseJson(text);
  } catch {
    if (status === 429) throw metaError(status, {});
    throw invalid(`HTTP ${status}, not JSON`);
  }
  if (!isObject(body)) throw invalid(`HTTP ${status}`);
  if (isObject(body["error"])) throw metaError(status, body["error"]);
  if (body["error_message"] !== undefined || body["error_type"] !== undefined) throw metaError(status, body);
  if (status !== 200) throw status >= 400 ? metaError(status, {}) : invalid(`HTTP ${status}`);
  return body;
}

export const graph = (method: Method, path: string, params: Params, bearer: string) =>
  request(method, `v1.0/${path}`, params, bearer);

/** Meta uses the same answer for "does not exist" and "no permission", so this alone proves neither. */
export const isMissing = (error: unknown): boolean => {
  const meta = error instanceof ApiError ? (error.details["meta"] as Record<string, unknown> | undefined) : undefined;
  return meta?.["code"] === 100 && meta["subcode"] === 33;
};
