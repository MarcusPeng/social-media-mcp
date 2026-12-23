import { ApiError } from "../../errors.ts";
import { isMissing, isObject, type Json, MetaApi, type Params } from "../../meta.ts";

export type Method = "GET" | "POST" | "DELETE";
/** An access token and its appsecret_proof, which shows Meta that the caller also knows the app secret. */
export interface Auth {
  token: string;
  proof: string;
}

const VERSION = "v27.0";

/** When Page calls are throttled, Meta says in this header after how many minutes they work again. */
function usage(headers: Headers): Json {
  try {
    const all = Object.values(JSON.parse(headers.get("x-business-use-case-usage") ?? "{}") as Record<string, Json[]>).flat();
    const minutes = Math.max(...all.map((entry) => Number(entry["estimated_time_to_regain_access"] ?? 0)));
    return minutes > 0 ? { retry_after_minutes: minutes } : {};
  } catch {
    return {};
  }
}

export const facebook = new MetaApi({
  name: "Facebook",
  host: "https://graph.facebook.com",
  throttled: [4, 17, 32, 341, 613, 80001],
  unclear: [1, 2], // "possibly temporary", so the request may have taken effect
  usage,
});

export const graph = (method: Method, path: string, params: Params, { token, proof }: Auth, timeoutMs?: number): Promise<Json> =>
  facebook.request(method, `${VERSION}/${path}`, { ...params, appsecret_proof: proof }, token, timeoutMs);

/**
 * The item is gone, or the token may not see it: Meta uses the same answers for both, so this alone proves neither.
 * The real Facebook answers with code 10 for a deleted post, although the documentation names only code 100.
 */
export const isUnreadable = (error: unknown): boolean => {
  if (isMissing(error)) return true;
  const meta = error instanceof ApiError ? error.details["meta"] : undefined;
  return isObject(meta) && meta["code"] === 10 && /object does not exist/i.test(String(meta["message"]));
};
