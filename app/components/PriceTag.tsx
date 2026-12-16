'use client'

import { useCart } from '../../lib/cart'

type Size = 'card' | 'detail' | 'bar' | 'line' | 'dark'

const NEW_PRICE: Record<Size, string> = {
  card: 'text-base sm:text-xl font-extrabold bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent',
  detail: 'text-2xl sm:text-3xl font-extrabold bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent',
  bar: 'text-lg font-bold leading-tight text-primaryDark',
  line: 'text-sm font-bold text-primaryDark',
  dark: 'text-lg font-semibold text-white',
}

const OLD_PRICE: Record<Size, string> = {
  card: 'text-[11px] sm:text-sm',
  detail: 'text-base sm:text-lg',
  bar: 'text-xs',
  line: 'text-xs',
  dark: 'text-sm !text-white/45',
}

/**
 * A product price. During the storewide sale it shows the regular price struck
 * through beside the sale price; otherwise just the price. `price` is always
 * the regular price, so the tag reverts by itself when the sale ends.
 */
export function PriceTag({
  price,
  size = 'card',
  showChip = false,
  className = '',
}: {
  price: number
  size?: Size
  /** Show a small "-10%" badge (for roomy layouts). */
  showChip?: boolean
  className?: string
}) {
  const { promoActive, promoPercent, priceOf } = useCart()
  const money = (n: number) => `$${n.toFixed(2)}`

  if (!promoActive || !(price > 0)) {
    return <span className={`${NEW_PRICE[size]} ${className}`}>{money(price)}</span>
  }

  const now = priceOf(price)
  return (
    <span className={`inline-flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 ${className}`}>
      {/* key forces the entrance animation to replay when the price flips */}
      <span key={`n-${now}`} className={`sale-price-in ${NEW_PRICE[size]}`}>
        <span className="sr-only">Sale price </span>
        {money(now)}
      </span>
      <span className={`sale-strike ${OLD_PRICE[size]}`}>
        <span className="sr-only">, regular price </span>
        {money(price)}
      </span>
      {showChip && (
        <span className="sale-chip self-center rounded-full px-2 py-0.5 text-[10px] sm:text-xs font-extrabold uppercase tracking-wide text-white shadow-sm">
          -{promoPercent}%
        </span>
      )}
    </span>
  )
}
