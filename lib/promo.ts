/**
 * The storewide online sale.
 *
 * One place to change the sale: percent, end time and wording. The server keeps
 * an identical copy in functions/src/promo.ts (the two are separate TypeScript
 * projects), and that copy is what decides the amount charged. Keep them the
 * same; scripts/test-promo.mjs fails if they drift.
 *
 * Prices are stored and carted at their regular price. The sale price is worked
 * out from the clock wherever a price is shown, so everything returns to normal
 * by itself the moment the sale ends, including carts saved in the browser.
 */

export const PROMO = {
  percent: 10,
  /** Last moment of the sale: end of Friday, January 1, 2027, US Eastern time. */
  endsAt: '2027-01-01T23:59:59-05:00',
  name: 'New Year Sale',
  /** Short label for checkout lines and badges. */
  label: 'New Year Sale',
} as const

const ENDS_MS = Date.parse(PROMO.endsAt)

const round2 = (n: number) => Math.round(n * 100) / 100

/** True while the sale is running. */
export function promoActive(now: number = Date.now()): boolean {
  return PROMO.percent > 0 && now <= ENDS_MS
}

/** Milliseconds until the sale ends (0 once it has ended). */
export function promoMsLeft(now: number = Date.now()): number {
  return Math.max(0, ENDS_MS - now)
}

export function promoEndsAtMs(): number {
  return ENDS_MS
}

/**
 * Sale price of one unit, rounded to the cent. The server rounds per unit in
 * exactly the same way, so the cart and the card charge always agree.
 */
export function salePrice(price: number, percent: number = PROMO.percent): number {
  return round2(price * (1 - percent / 100))
}

/** Price to charge for one unit right now. */
export function effectivePrice(price: number, now: number = Date.now()): number {
  return promoActive(now) ? salePrice(price) : price
}
