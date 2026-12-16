'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { useCart } from '../../lib/cart'
import { bookPath } from '../../lib/slug'
import { BookPlaceholder } from './BookPlaceholder'
import { PriceTag } from './PriceTag'

export type ShowcaseItem = {
  id: string
  title: string
  description: string
  price: number
  images: string[]
  stock?: number
}

const AUTOPLAY_MS = 4200
const SWIPE_PX = 40

const isOut = (i: ShowcaseItem) => typeof i.stock === 'number' && i.stock <= 0

/** Shortest signed distance from `active` to `index` around a ring of `n`. */
function ringOffset(index: number, active: number, n: number): number {
  let d = index - active
  if (d > n / 2) d -= n
  if (d < -n / 2) d += n
  return d
}

/**
 * New arrivals as a 3D cover-flow stage: auto-advances, pauses on hover, focus,
 * touch or when scrolled away, and can be driven by arrows, swipe, keyboard,
 * the play/pause control or by tapping a neighbouring cover.
 */
export function NewArrivalsShowcase({ items }: { items: ShowcaseItem[] }) {
  const n = items.length
  const { addItem } = useCart()
  const [active, setActive] = useState(0)
  const [playing, setPlaying] = useState(true)
  const [hovering, setHovering] = useState(false)
  const [visible, setVisible] = useState(false)
  const [reduced, setReduced] = useState(false)
  const [tilt, setTilt] = useState({ x: 0, y: 0 })
  const stageRef = useRef<HTMLDivElement>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const drag = useRef<{ x: number; moved: boolean } | null>(null)
  // A swipe ends with a click on whatever cover is under the finger; ignore it.
  const swallowClick = useRef(false)

  const go = useCallback((i: number) => setActive(((i % n) + n) % n), [n])
  const next = useCallback(() => go(active + 1), [active, go])
  const prev = useCallback(() => go(active - 1), [active, go])

  // Respect reduced motion: no autoplay, no tilt.
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => {
      setReduced(mq.matches)
      if (mq.matches) setPlaying(false)
    }
    apply()
    mq.addEventListener?.('change', apply)
    return () => mq.removeEventListener?.('change', apply)
  }, [])

  // Only run while on screen and the tab is visible.
  useEffect(() => {
    const el = sectionRef.current
    if (!el || typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { threshold: 0.25 })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  const [tabVisible, setTabVisible] = useState(true)
  useEffect(() => {
    const on = () => setTabVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])

  const running = playing && !hovering && visible && tabVisible && n > 1

  // The timer restarts on every slide change, so manual moves get a full beat.
  useEffect(() => {
    if (!running) return
    const t = setTimeout(next, AUTOPLAY_MS)
    return () => clearTimeout(t)
  }, [running, active, next])

  if (n < 3) return null
  const current = items[active]

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight') { e.preventDefault(); next() }
    if (e.key === 'ArrowLeft') { e.preventDefault(); prev() }
    if (e.key === ' ' && e.target === stageRef.current) { e.preventDefault(); setPlaying((p) => !p) }
  }

  const onPointerDown = (e: PointerEvent) => { drag.current = { x: e.clientX, moved: false } }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current && Math.abs(e.clientX - drag.current.x) > 8) drag.current.moved = true
    if (reduced || e.pointerType === 'touch' || !stageRef.current) return
    const r = stageRef.current.getBoundingClientRect()
    setTilt({ x: +(((e.clientY - r.top) / r.height - 0.5) * -8).toFixed(2), y: +(((e.clientX - r.left) / r.width - 0.5) * 10).toFixed(2) })
  }
  const onPointerUp = (e: PointerEvent) => {
    const d = drag.current
    drag.current = null
    if (!d) return
    const dx = e.clientX - d.x
    if (d.moved) {
      swallowClick.current = true
      setTimeout(() => { swallowClick.current = false }, 0)
    }
    if (Math.abs(dx) > SWIPE_PX) (dx < 0 ? next : prev)()
  }

  return (
    <section
      ref={sectionRef}
      id="new-arrivals"
      aria-roledescription="carousel"
      aria-label="New arrivals"
      className="relative overflow-hidden bg-[#120a1f] py-14 text-white sm:py-24"
    >
      {/* Ambient backdrop: the current cover, huge and blurred, cross-fading. */}
      <div className="pointer-events-none absolute inset-0" aria-hidden="true">
        {items.map((item, i) =>
          item.images[0] && Math.abs(ringOffset(i, active, n)) <= 1 ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={item.id}
              src={item.images[0]}
              alt=""
              className={`absolute inset-0 h-full w-full scale-125 object-cover blur-3xl saturate-150 transition-opacity duration-1000 ${i === active ? 'opacity-40' : 'opacity-0'}`}
            />
          ) : null
        )}
        <div className="absolute inset-0 bg-gradient-to-b from-[#120a1f]/85 via-[#120a1f]/40 to-[#120a1f]" />
        <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/20 to-transparent" />
      </div>

      <div className="relative mx-auto w-11/12 max-w-6xl">
        {/* Heading */}
        <div className="flex flex-col items-center text-center">
          <p className="text-[11px] font-semibold uppercase tracking-[0.35em] text-white/50">Recently added</p>
          <h2 className="mt-4 font-display text-4xl font-bold tracking-tight text-white sm:text-[3.5rem] sm:leading-none">
            New Arrivals
          </h2>
          <span className="mt-5 block h-px w-16 bg-gradient-to-r from-transparent via-amber-200/70 to-transparent" aria-hidden="true" />
          <p className="mt-5 max-w-lg text-sm leading-relaxed text-white/60 sm:text-base">
            The latest books, kits and gifts to join our collection.
          </p>
        </div>

        {/* Stage */}
        <div
          ref={stageRef}
          tabIndex={0}
          role="group"
          aria-label={`Slide ${active + 1} of ${n}: ${current.title}. Use the left and right arrow keys to browse.`}
          onKeyDown={onKey}
          onPointerEnter={() => setHovering(true)}
          onPointerLeave={() => { setHovering(false); setTilt({ x: 0, y: 0 }); drag.current = null }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onFocus={() => setHovering(true)}
          onBlur={() => setHovering(false)}
          className="relative mx-auto mt-10 h-[330px] touch-pan-y select-none rounded-3xl outline-none focus-visible:ring-2 focus-visible:ring-white/40 sm:mt-8 sm:h-[440px]"
          style={{ perspective: '1400px' }}
        >
          <div className="absolute inset-0" style={{ transformStyle: 'preserve-3d', transform: `rotateX(${tilt.x}deg) rotateY(${tilt.y}deg)`, transition: 'transform 0.3s ease-out' }}>
            {items.map((item, i) => {
              const off = ringOffset(i, active, n)
              const abs = Math.abs(off)
              if (abs > 3) return null
              const isActive = off === 0
              const style: CSSProperties = {
                transform: `translateX(calc(-50% + ${off * 64}%)) translateZ(${-abs * 160}px) rotateY(${off * -38}deg) scale(${isActive ? 1 : 0.9 - abs * 0.04})`,
                opacity: abs === 3 ? 0 : isActive ? 1 : 0.75 - abs * 0.18,
                zIndex: 10 - abs,
                filter: isActive ? 'none' : `brightness(${0.75 - abs * 0.1}) saturate(0.85)`,
              }
              return (
                <div
                  key={item.id}
                  className="absolute left-1/2 top-0 w-[200px] transition-all duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] sm:w-[280px]"
                  style={style}
                  aria-hidden={!isActive}
                >
                  <button
                    type="button"
                    tabIndex={isActive ? 0 : -1}
                    onClick={(e) => {
                      if (swallowClick.current) { e.preventDefault(); return }
                      if (!isActive) go(i)
                      else window.location.href = bookPath(item.title)
                    }}
                    aria-label={isActive ? `View ${item.title}` : `Show ${item.title}`}
                    className="group relative flex aspect-[3/4] w-full items-end justify-center"
                  >
                    {/* The cover itself, sized to its real proportions so the
                        shadow and sheen hug the artwork, not an empty box. */}
                    <span className={`na-cover relative inline-block max-h-full max-w-full overflow-hidden rounded-lg transition-transform duration-700 group-hover:-translate-y-1 ${isActive ? 'na-cover-active' : ''}`}>
                      {item.images[0] ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={item.images[0]}
                          alt={item.title}
                          draggable={false}
                          loading={abs <= 1 ? undefined : 'lazy'}
                          className="block h-auto max-h-[266px] w-auto max-w-full object-contain sm:max-h-[372px]"
                        />
                      ) : (
                        <BookPlaceholder title={item.title} className="block h-[266px] w-[200px] sm:h-[372px] sm:w-[280px]" />
                      )}
                      {isActive && <span className="na-sheen pointer-events-none absolute inset-0" aria-hidden="true" />}
                    </span>
                  </button>
                  {/* Soft floor shadow */}
                  <div className="na-floor pointer-events-none mx-auto mt-3 h-4 w-4/5 rounded-[50%]" aria-hidden="true" />
                </div>
              )
            })}
          </div>

          {/* Arrows */}
          <button
            type="button"
            onClick={prev}
            aria-label="Previous new arrival"
            className="absolute left-0 top-[40%] z-20 flex h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-white/10 text-white backdrop-blur-md transition hover:scale-110 hover:bg-white/20 sm:left-4 sm:h-14 sm:w-14"
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" /></svg>
          </button>
          <button
            type="button"
            onClick={next}
            aria-label="Next new arrival"
            className="absolute right-0 top-[40%] z-20 flex h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-white/10 text-white backdrop-blur-md transition hover:scale-110 hover:bg-white/20 sm:right-4 sm:h-14 sm:w-14"
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
          </button>
        </div>

        {/* Current item details */}
        <div className="mx-auto -mt-2 max-w-xl text-center sm:-mt-4" aria-live="polite">
          <div key={current.id} className="na-details-in">
            <h3 className="line-clamp-2 font-display text-xl font-bold sm:text-2xl">{current.title}</h3>
            <div className="mt-2 flex justify-center">
              <PriceTag price={current.price} size="dark" />
            </div>
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            {current.price > 0 && !isOut(current) ? (
              <button
                type="button"
                onClick={() => addItem({ id: current.id, title: current.title, price: current.price, image: current.images[0] })}
                className="inline-flex min-h-[48px] items-center gap-2 rounded-full bg-white px-7 text-sm font-bold text-[#1f1236] shadow-[0_10px_30px_rgba(0,0,0,0.25)] transition duration-300 hover:-translate-y-0.5 hover:shadow-[0_14px_40px_rgba(0,0,0,0.35)]"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2.2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                Add to cart
              </button>
            ) : (
              <Link href={bookPath(current.title)} className="inline-flex min-h-[48px] items-center rounded-full bg-white px-7 text-sm font-bold text-[#1f1236] transition duration-300 hover:-translate-y-0.5">
                {isOut(current) ? 'Reserve a copy' : 'View details'}
              </Link>
            )}
            <Link
              href={bookPath(current.title)}
              className="inline-flex min-h-[48px] items-center rounded-full border border-white/25 px-6 text-sm font-bold text-white transition hover:bg-white/10"
            >
              Details
            </Link>
          </div>
        </div>

        {/* Controls: progress, counter, play/pause, view all */}
        <div className="mx-auto mt-8 flex max-w-xl items-center gap-4">
          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            aria-label={playing ? 'Pause auto-scroll' : 'Play auto-scroll'}
            aria-pressed={!playing}
            className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full border border-white/20 bg-white/10 transition hover:bg-white/20"
          >
            {playing ? (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
            ) : (
              <svg className="ml-0.5 h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5v14l12-7z" /></svg>
            )}
          </button>
          <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-white/15">
            {/* Position in the collection */}
            <div className="absolute inset-y-0 left-0 rounded-full bg-white/25 transition-all duration-700" style={{ width: `${((active + 1) / n) * 100}%` }} />
            {/* Time until the next slide */}
            <div
              key={`${active}-${running}`}
              className="absolute inset-y-0 left-0 rounded-full bg-white"
              style={running ? { animation: `na-progress ${AUTOPLAY_MS}ms linear forwards` } : { width: 0 }}
            />
          </div>
          <span className="flex-shrink-0 font-display text-sm font-bold tabular-nums text-white/80">
            {String(active + 1).padStart(2, '0')}<span className="text-white/40"> / {String(n).padStart(2, '0')}</span>
          </span>
        </div>
        <div className="mt-6 text-center">
          <Link href="/catalog?filter=new" className="group inline-flex items-center gap-2 text-sm font-semibold text-white/70 transition hover:text-white">
            See all {n} new arrivals
            <svg className="h-4 w-4 transition-transform group-hover:translate-x-1" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17 8l4 4m0 0l-4 4m4-4H3" /></svg>
          </Link>
        </div>
      </div>
    </section>
  )
}
