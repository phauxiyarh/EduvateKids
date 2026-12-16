'use client'

import { useEffect, useState } from 'react'
import { promoActive, promoMsLeft } from './promo'

/**
 * Whether the sale is running, re-checked the moment it ends, so a page left
 * open across the deadline drops back to regular prices without a reload.
 * Starts false until mounted: pages are statically exported, and rendering sale
 * prices into the HTML would show them after the sale has ended.
 */
export function usePromoActive(): boolean {
  const [active, setActive] = useState(false)
  useEffect(() => {
    if (!promoActive()) return
    setActive(true)
    // setTimeout caps at about 24.8 days; re-arm in steps for longer waits.
    let timer: ReturnType<typeof setTimeout>
    const arm = () => {
      const left = promoMsLeft()
      if (left <= 0) {
        setActive(false)
        return
      }
      timer = setTimeout(arm, Math.min(left + 50, 2 ** 31 - 1))
    }
    arm()
    return () => clearTimeout(timer)
  }, [])
  return active
}

/** Time left in the sale, updated every second while mounted. */
export function usePromoCountdown(): { days: number; hours: number; minutes: number; seconds: number; msLeft: number } {
  const [msLeft, setMsLeft] = useState(0)
  useEffect(() => {
    const tick = () => setMsLeft(promoMsLeft())
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [])
  const total = Math.floor(msLeft / 1000)
  return {
    days: Math.floor(total / 86400),
    hours: Math.floor((total % 86400) / 3600),
    minutes: Math.floor((total % 3600) / 60),
    seconds: total % 60,
    msLeft,
  }
}
