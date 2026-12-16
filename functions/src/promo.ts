/**
 * The storewide online sale, server side. This copy decides what is charged.
 *
 * Keep it identical in substance to lib/promo.ts (the storefront copy, which
 * only affects what is displayed). scripts/test-promo.mjs fails if the percent
 * or end time of the two drift apart.
 */

export const PROMO = {
  percent: 10,
  /** Last moment of the sale: end of Friday, January 1, 2027, US Eastern time. */
  endsAt: '2027-01-01T23:59:59-05:00',
  label: 'New Year Sale',
} as const;

const ENDS_MS = Date.parse(PROMO.endsAt);

/** Percent off to apply to an order priced at `now` (0 when no sale is running). */
export function activePromoPercent(now: number = Date.now()): number {
  return PROMO.percent > 0 && now <= ENDS_MS ? PROMO.percent : 0;
}
