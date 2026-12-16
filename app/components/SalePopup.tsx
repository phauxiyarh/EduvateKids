'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { useCart } from '../../lib/cart'
import { PROMO, promoEndsAtMs } from '../../lib/promo'
import { usePromoCountdown } from '../../lib/usePromo'

/** Pages where a sale popup would get in the way of work or of paying. */
const QUIET_PATHS = ['/dashboard', '/pos', '/checkout', '/create-cashier', '/auth', '/order-confirmation', '/settings']

const SEEN_KEY = 'ek-sale-popup-seen-2027'
const OPEN_DELAY_MS = 1200

const CONFETTI_COLORS = ['#fbbf24', '#f472b6', '#a78bfa', '#34d399', '#fde68a', '#fb7185']

// Fixed layouts so server and client agree and nothing jumps between renders.
const SPARKS = [
  { left: '8%', top: '18%', size: 6, d: '3.2s', delay: '0s' },
  { left: '86%', top: '12%', size: 8, d: '3.8s', delay: '0.6s' },
  { left: '74%', top: '58%', size: 5, d: '2.9s', delay: '1.1s' },
  { left: '14%', top: '66%', size: 7, d: '3.5s', delay: '1.6s' },
  { left: '50%', top: '8%', size: 4, d: '2.6s', delay: '0.3s' },
  { left: '93%', top: '40%', size: 5, d: '3.1s', delay: '2s' },
  { left: '30%', top: '30%', size: 4, d: '3.6s', delay: '2.4s' },
]

const CONFETTI = Array.from({ length: 26 }, (_, i) => ({
  left: `${(i * 37) % 100}%`,
  color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
  x: `${((i * 53) % 120) - 60}px`,
  r: `${360 + ((i * 97) % 540)}deg`,
  d: `${2.2 + ((i * 13) % 12) / 10}s`,
  delay: `${((i * 7) % 10) / 20}s`,
  round: i % 3 === 0,
}))

function endsOnLabel(): string {
  return new Date(promoEndsAtMs()).toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/New_York',
  })
}

/**
 * Storewide sale announcement: a popup shortly after the first page load of a
 * visit, then a small pill in the corner that reopens it. Shows only while the
 * sale runs and never on the dashboard, POS or checkout.
 */
export function SalePopup() {
  const { promoActive } = useCart()
  const pathname = usePathname() || '/'
  const quiet = QUIET_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))

  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const [pillReady, setPillReady] = useState(false)

  // First visit in this browser session: open after a short pause so the page
  // has painted. Later visits go straight to the pill.
  useEffect(() => {
    if (!promoActive || quiet) return
    let seen = false
    try { seen = sessionStorage.getItem(SEEN_KEY) === '1' } catch { /* storage blocked */ }
    if (seen) {
      setPillReady(true)
      return
    }
    const t = setTimeout(() => {
      setOpen(true)
      try { sessionStorage.setItem(SEEN_KEY, '1') } catch { /* storage blocked */ }
    }, OPEN_DELAY_MS)
    return () => clearTimeout(t)
    // Only on the first eligible page; navigating does not re-trigger it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promoActive, quiet])

  const close = useCallback(() => {
    setClosing(true)
    setTimeout(() => {
      setOpen(false)
      setClosing(false)
      setPillReady(true)
    }, 240)
  }, [])

  if (!promoActive || quiet) return null

  return (
    <>
      {open && <SaleDialog closing={closing} onClose={close} />}
      {!open && pillReady && <SalePill onOpen={() => setOpen(true)} pathname={pathname} />}
    </>
  )
}

function SaleDialog({ closing, onClose }: { closing: boolean; onClose: () => void }) {
  const { promoPercent } = useCart()
  const countdown = usePromoCountdown()
  const cardRef = useRef<HTMLDivElement>(null)
  const ctaRef = useRef<HTMLAnchorElement>(null)
  const [tilt, setTilt] = useState({ x: 0, y: 0 })

  // Focus the main action, close on Escape, keep Tab inside, lock page scroll.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    ctaRef.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      if (e.key === 'Tab' && cardRef.current) {
        const nodes = cardRef.current.querySelectorAll<HTMLElement>('a[href], button')
        if (!nodes.length) return
        const first = nodes[0]
        const last = nodes[nodes.length - 1]
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
      previous?.focus?.({ preventScroll: true })
    }
  }, [onClose])

  // A gentle 3D tilt that follows the pointer (mouse and pen only).
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || !cardRef.current) return
    const r = cardRef.current.getBoundingClientRect()
    const x = (e.clientX - r.left) / r.width - 0.5
    const y = (e.clientY - r.top) / r.height - 0.5
    setTilt({ x: +(y * -6).toFixed(2), y: +(x * 8).toFixed(2) })
  }

  const units = [
    { label: 'Days', value: countdown.days },
    { label: 'Hours', value: countdown.hours },
    { label: 'Mins', value: countdown.minutes },
    { label: 'Secs', value: countdown.seconds },
  ]

  return (
    <div
      className={`sale-backdrop fixed inset-0 z-[80] flex items-end justify-center bg-[#12062b]/70 p-0 backdrop-blur-md sm:items-center sm:p-6 ${closing ? 'is-closing' : ''}`}
      onClick={onClose}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sale-title"
        aria-describedby="sale-desc"
        onClick={(e) => e.stopPropagation()}
        onPointerMove={onMove}
        onPointerLeave={() => setTilt({ x: 0, y: 0 })}
        style={{ transform: `perspective(1200px) rotateX(${tilt.x}deg) rotateY(${tilt.y}deg)` }}
        className="sale-card relative w-full max-w-lg overflow-hidden rounded-t-[32px] border border-white/15 bg-gradient-to-br from-[#2e1065] via-[#5b21b6] to-[#9d174d] text-white shadow-[0_40px_120px_rgba(76,29,149,0.55)] sm:rounded-[32px]"
      >
        {/* Light and sparkle */}
        <div className="sale-glow pointer-events-none absolute -top-24 left-1/2 h-64 w-64 -translate-x-1/2 rounded-full bg-amber-300/40 blur-3xl" aria-hidden="true" />
        <div className="pointer-events-none absolute -bottom-28 -right-16 h-64 w-64 rounded-full bg-pink-500/30 blur-3xl" aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_20%_0%,rgba(255,255,255,0.14),transparent_45%)]" aria-hidden="true" />
        {SPARKS.map((s, i) => (
          <span
            key={i}
            className="sale-spark"
            aria-hidden="true"
            style={{ left: s.left, top: s.top, width: s.size, height: s.size, '--d': s.d, '--delay': s.delay } as CSSProperties}
          />
        ))}
        {CONFETTI.map((c, i) => (
          <span
            key={i}
            className="sale-confetti"
            aria-hidden="true"
            style={{
              left: c.left, background: c.color, borderRadius: c.round ? 9999 : 2,
              '--x': c.x, '--r': c.r, '--d': c.d, '--delay': c.delay,
            } as CSSProperties}
          />
        ))}

        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-4 top-4 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white/80 ring-1 ring-white/20 backdrop-blur transition hover:rotate-90 hover:bg-white/20 hover:text-white"
        >
          <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
        </button>

        <div className="relative px-6 pb-[max(1.75rem,env(safe-area-inset-bottom))] pt-9 text-center sm:px-10 sm:pb-9 sm:pt-11">
          <span className="inline-flex items-center gap-2 rounded-full border border-amber-200/40 bg-white/10 px-3.5 py-1 text-[11px] font-bold uppercase tracking-[0.2em] text-amber-100">
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l2.4 6.9H22l-6 4.6 2.3 7L12 16.2 5.7 20.5 8 13.5 2 8.9h7.6z" /></svg>
            {PROMO.name}
          </span>

          <h2 id="sale-title" className="mt-5 font-display leading-none">
            <span className="sale-gold block text-[5.5rem] font-black tracking-tight drop-shadow-[0_6px_30px_rgba(251,191,36,0.35)] sm:text-[7rem]">
              {promoPercent}%
            </span>
            <span className="mt-1 block text-2xl font-extrabold tracking-[0.3em] text-white sm:text-3xl">OFF</span>
          </h2>

          <p id="sale-desc" className="mx-auto mt-4 max-w-sm text-[15px] leading-relaxed text-white/85">
            Every book, learning kit and gift in our online store. Your discount is taken off automatically at checkout.
          </p>

          <div className="mt-6" aria-label={`Sale ends ${endsOnLabel()}`}>
            <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-white/60">Ends {endsOnLabel()}</p>
            <div className="mt-2.5 grid grid-cols-4 gap-2 sm:gap-3" aria-hidden="true">
              {units.map((u) => (
                <div key={u.label} className="overflow-hidden rounded-2xl border border-white/15 bg-white/10 px-1 py-2.5 shadow-inner backdrop-blur">
                  <span key={u.value} className="sale-tick block font-display text-2xl font-extrabold tabular-nums sm:text-3xl">
                    {String(u.value).padStart(2, '0')}
                  </span>
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-white/60">{u.label}</span>
                </div>
              ))}
            </div>
          </div>

          <Link
            ref={ctaRef}
            href="/catalog"
            onClick={onClose}
            className="btn-shine group mt-7 flex min-h-[52px] w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-amber-300 via-amber-200 to-yellow-300 px-6 text-base font-extrabold text-[#3b0764] shadow-[0_12px_40px_rgba(251,191,36,0.45)] transition duration-300 hover:-translate-y-0.5 hover:shadow-[0_16px_50px_rgba(251,191,36,0.6)] focus:outline-none focus-visible:ring-4 focus-visible:ring-amber-200/60"
          >
            Shop the sale
            <svg className="h-5 w-5 transition-transform duration-300 group-hover:translate-x-1" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17 8l4 4m0 0l-4 4m4-4H3" /></svg>
          </Link>
          <button
            type="button"
            onClick={onClose}
            className="mt-3 min-h-[44px] px-4 text-sm font-semibold text-white/70 transition hover:text-white"
          >
            Maybe later
          </button>
          <p className="mt-1 text-[11px] text-white/50">Online orders only. No code needed.</p>
        </div>
      </div>
    </div>
  )
}

function SalePill({ onOpen, pathname }: { onOpen: () => void; pathname: string }) {
  const { promoPercent } = useCart()
  const { days, hours, minutes } = usePromoCountdown()
  const left = days > 0 ? `${days}d ${hours}h left` : hours > 0 ? `${hours}h ${minutes}m left` : `${minutes}m left`
  // Product pages have a fixed buy bar on phones; sit above it there.
  const lifted = pathname.startsWith('/book/')

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${PROMO.name}: ${promoPercent}% off, ${left}. Show details`}
      className={`sale-pill fixed left-3 z-40 flex items-center gap-2 rounded-full bg-gradient-to-r from-[#4c1d95] to-[#be185d] py-2 pl-2 pr-4 text-left text-white shadow-[0_12px_36px_rgba(91,33,182,0.45)] ring-1 ring-white/20 transition hover:-translate-y-0.5 sm:left-5 ${lifted ? 'bottom-[88px] lg:bottom-5' : 'bottom-4 sm:bottom-5'}`}
    >
      <span className="relative flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-amber-200 to-amber-400 text-[11px] font-black text-[#3b0764]">
        <span className="sale-pill-ring absolute inset-0 rounded-full ring-4 ring-amber-300/50" aria-hidden="true" />
        {promoPercent}%
      </span>
      <span className="leading-tight">
        <span className="block text-xs font-extrabold">{promoPercent}% off everything</span>
        <span className="block text-[10px] font-semibold text-white/75 tabular-nums">{left}</span>
      </span>
    </button>
  )
}
