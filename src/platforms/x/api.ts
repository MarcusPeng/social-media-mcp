import { ApiError } from "../../errors.ts";
import { isObject, type Json, type Params, parseJson } from "../../meta.ts";

const TIMEOUT_MS = 30_000;
const MAX_BODY = 4 * 1024 * 1024;

export const LOGIN_COMMAND = "node src/main.ts login --env <env file of this profile>";

export const invalid = (what: string) => new ApiError("UNEXPECTED_X_RESPONSE", `X returned an unexpected response (${what}).`, false);

/** The last part of a problem's type, such as "resource-not-found". */
const kindOf = (problem: Json): string => String(problem["type"] ?? "").split("/").at(-1)!;

/** X says that this item does not exist, which it keeps apart from items that the account may not see. */
export const isMissing = (error: unknown): boolean => error instanceof ApiError && error.code === "NOT_FOUND";

function errorOf(status: number, body: Json, headers: Headers): ApiError {
  const problem = body["type"] === undefined && Array.isArray(body["errors"]) && isObject(body["errors"][0]) ? body["errors"][0] : body;
  const kind = kindOf(problem);
  const text = String(problem["detail"] ?? problem["error_description"] ?? problem["message"] ?? problem["title"] ?? problem["error"] ?? "no message");
  // These two mean that an earlier request with the same key was accepted.
  const unclear = kind === "idempotency-conflict" || kind === "idempotency-response-unavailable";
  const rejected = status >= 400 && status < 500 && status !== 408 && !unclear;
  const retry = Number(problem["retry_after"] ?? headers.get("retry-after"));
  const meta = {
    http_status: status, type: problem["type"], title: problem["title"], error: problem["error"], message: text, request_id: headers.get("x-request-id") ?? undefined,
    ...(retry > 0 ? { retry_after_seconds: retry } : {}), ...(problem["missing_scopes"] ? { missing_scopes: problem["missing_scopes"] } : {}),
  };
  const make = (code: string, message: string) => new ApiError(code, `${message}: ${text}`, rejected, meta);
  if (problem["error"] === "invalid_client" || problem["error"] === "unauthorized_client") {
    return make("APP_NOT_ACCEPTED", "X does not accept X_CLIENT_ID and X_CLIENT_SECRET. An app of the type Native App has no secret, all others need theirs. X said");
  }
  if (kind === "resource-not-found" || status === 404) return make("NOT_FOUND", "X did not find this");
  if (kind === "credits-depleted" || status === 402) return make("CREDITS_DEPLETED", "The X developer account has no credits left. Its owner can add some at https://console.x.com");
  if (kind === "spend-cap-reached") return make("SPENDING_LIMIT_REACHED", "The spending limit set in the X Developer Console is reached");
  if (status === 429) return make("RATE_LIMITED", "X is limiting requests");
  if (status === 401) return make("TOKEN_REJECTED", `X rejected the login. If this happens again, a person must run: ${LOGIN_COMMAND}. X said`);
  if (kind === "missing-scopes") return make("MISSING_PERMISSIONS", "The login lacks a permission");
  return rejected ? make("X_REJECTED_THE_REQUEST", "X rejected the request") : make("X_SERVER_ERROR", "X failed to process the request");
}

/** The connection was never made, so X cannot have received anything. */
function neverSent(error: unknown): boolean {
  const { cause } = error as { cause?: { code?: string; syscall?: string; errors?: { syscall?: string }[] } };
  if (cause?.code === "UND_ERR_CONNECT_TIMEOUT") return true;
  const tries = cause?.errors?.length ? cause.errors : [cause];
  return tries.every((attempt) => attempt?.syscall === "connect" || attempt?.syscall === "getaddrinfo");
}

export interface Options {
  query?: Params;
  /** A JSON body, a form, or a file upload. */
  body?: Json | URLSearchParams | FormData;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** One request to api.x.com, never retried. `authorization` is the whole header. */
export async function request(
  method: "GET" | "POST" | "DELETE", path: string, authorization: string | undefined, { query = {}, body, headers = {}, timeoutMs = TIMEOUT_MS }: Options = {},
): Promise<Json> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) search.set(key, value);
  const isForm = body instanceof URLSearchParams || body instanceof FormData;
  let response: Response;
  let text: string;
  try {
    response = await fetch(`https://api.x.com/2/${path}${search.size ? `?${search}` : ""}`, {
      method,
      headers: {
        "cache-control": "no-store",
        ...(authorization ? { authorization } : {}),
        ...(body && !isForm ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
    });
    text = await response.text();
  } catch (error) {
    // The original error is not passed on, because it can contain the address.
    if (neverSent(error)) throw new ApiError("X_NOT_REACHED", "X could not be reached, so nothing was sent. Check the network connection.", true);
    throw new ApiError("REQUEST_FAILED", "No complete answer from X (network error or timeout).", false);
  }
  const { status } = response;
  if (text.length > MAX_BODY) throw invalid("too large");
  let answer: unknown;
  try {
    answer = parseJson(text);
  } catch {
    if (status >= 400) throw errorOf(status, { title: `HTTP ${status}, not JSON` }, response.headers);
    throw invalid(`HTTP ${status}, not JSON`);
  }
  if (!isObject(answer)) throw invalid(`HTTP ${status}`);
  if (status < 200 || status >= 300) throw status >= 400 ? errorOf(status, answer, response.headers) : invalid(`HTTP ${status}`);
  // X can answer 200 with only errors, for example for a deleted post.
  if (answer["data"] === undefined && Array.isArray(answer["errors"]) && answer["errors"].length) throw errorOf(status, answer, response.headers);
  return answer;
}

/** The `data` object of an answer that must have one. */
export function dataOf(body: Json): Json {
  if (!isObject(body["data"])) throw invalid("no data");
  return body["data"];
}
