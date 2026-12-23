import { type Json, MetaApi, type Params } from "../../meta.ts";

export { isMissing, isObject, type Json, type Params, parseJson, refOf } from "../../meta.ts";

const threads = new MetaApi({ name: "Threads", host: "https://graph.threads.com", throttled: [4, 17, 32, 613] });

export const idOf = (value: unknown): string => threads.idOf(value);
export const rowsOf = (body: Json, key?: string): Json[] => threads.rowsOf(body, key);
export const request = threads.request.bind(threads);

export const graph = (method: "GET" | "POST" | "DELETE", path: string, params: Params, bearer: string) =>
  request(method, `v1.0/${path}`, params, bearer);
