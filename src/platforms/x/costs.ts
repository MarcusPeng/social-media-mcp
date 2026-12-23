import type { Json } from "../../meta.ts";

/**
 * US dollars per item, read on 2026-12-24 at https://docs.x.com/x-api/getting-started/pricing
 * The page does not say everything:
 * - X staff wrote on 2026-08-31 that each upload counts as creating a post (https://devcommunity.x.com/t/274646).
 * - They announced on 2026-10-23 that items added by expansions are billed too, media at 0.005 (https://devcommunity.x.com/t/279110).
 * - They wrote on 2026-08-15 that users/me is free (https://devcommunity.x.com/t/273290). The list price is used.
 * - A deletion could be "Interaction: Delete" or the cheaper "Content: Manage". The higher price is used.
 */
const PRICES = {
  post: 0.015,
  post_with_link: 0.2,
  image_upload: 0.015,
  alt_text: 0.005,
  deletion: 0.01,
  post_read: 0.005,
  account_check: 0.01,
};

/** What a call will roughly cost. Entries with a count of 0 are left out. */
export function estimate(counts: Partial<Record<keyof typeof PRICES, number>>): Json {
  const items = Object.entries(counts).filter(([, count]) => count > 0)
    .map(([item, count]) => ({ item, count, usd_each: PRICES[item as keyof typeof PRICES] }));
  const total = items.reduce((sum, { count, usd_each }) => sum + count * usd_each, 0);
  return {
    usd: Number(total.toFixed(3)),
    items,
    note: "An estimate from X's price list of 2026-12-24. The X Developer Console shows the real cost. The same post or account is usually billed only once per UTC day for reading.",
  };
}
