'use client'

import { useEffect, useRef } from 'react'

type CartLine = { itemId: string; title: string; quantity: number }

type Props = {
  open: boolean
  items: CartLine[]
  total: number
  onCancel: () => void
  onConfirm: () => void
}

const money = (n: number) =>
  `$${(Number.isFinite(n) ? n : 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const PREVIEW = 4

/**
 * Asks before the POS cart is emptied. Focus starts on "Keep cart" so a
 * stray Enter never wipes a customer's basket; Esc or a tap outside cancels.
 */
export function ClearCartDialog({ open, items, total, onCancel, onConfirm }: Props) {
  const keepRef = useRef<HTMLButtonElement>(null)
  // Held in a ref so a parent re-render (a new onCancel each time) does not
  // re-run the effect and pull focus back while the dialog is open.
  const cancelRef = useRef(onCancel)
  cancelRef.current = onCancel

  useEffect(() => {
    if (!open) return
    keepRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  if (!open) return null

  const units = items.reduce((sum, i) => sum + i.quantity, 0)
  const shown = items.slice(0, PREVIEW)
  const more = items.length - shown.length

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4 animate-fadeIn"
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="clear-cart-title"
        aria-describedby="clear-cart-desc"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl bg-white p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-[0_25px_80px_rgba(239,68,68,0.22)] ring-1 ring-red-100 sm:max-w-md sm:rounded-3xl sm:p-8 animate-fadeIn"
        data-testid="clear-cart-dialog"
      >
        <div className="text-center">
          <div className="mx-auto mb-4 inline-flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-red-50 to-rose-100 ring-8 ring-red-50/60">
            <svg className="h-8 w-8 text-red-500" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" />
              <path strokeLinecap="round" strokeWidth={2.2} d="M10 7.5l4 4m0-4l-4 4" />
            </svg>
          </div>
          <h3 id="clear-cart-title" className="font-display text-2xl text-gray-900">Clear the cart?</h3>
          <p id="clear-cart-desc" className="mt-2 text-sm text-muted">
            This removes {units} {units === 1 ? 'item' : 'items'} and any discount. Nothing has been sold yet, so stock is not affected.
          </p>
        </div>

        <div className="mt-5 rounded-2xl border border-red-100 bg-red-50/40 p-4">
          <ul className="space-y-1.5 text-sm">
            {shown.map((item) => (
              <li key={item.itemId} className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate text-gray-700">{item.title}</span>
                <span className="flex-shrink-0 font-semibold tabular-nums text-gray-500">×{item.quantity}</span>
              </li>
            ))}
            {more > 0 && (
              <li className="text-xs font-semibold text-muted">and {more} more {more === 1 ? 'title' : 'titles'}</li>
            )}
          </ul>
          <div className="mt-3 flex items-center justify-between border-t border-red-100 pt-3 text-sm">
            <span className="text-muted">Cart total</span>
            <span className="font-display text-lg font-bold text-gray-900">{money(total)}</span>
          </div>
        </div>

        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row">
          <button
            ref={keepRef}
            type="button"
            onClick={onCancel}
            className="min-h-[48px] flex-1 rounded-full border-2 border-primary/20 px-6 text-sm font-bold text-primaryDark outline-none transition-colors hover:bg-primary/5 focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            Keep cart
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="min-h-[48px] flex-1 rounded-full bg-gradient-to-r from-red-500 to-rose-500 px-6 text-sm font-bold text-white shadow-lg outline-none transition-all hover:-translate-y-0.5 hover:shadow-xl focus-visible:ring-2 focus-visible:ring-red-300 focus-visible:ring-offset-2"
          >
            Yes, clear cart
          </button>
        </div>
      </div>
    </div>
  )
}
