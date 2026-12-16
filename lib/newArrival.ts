/**
 * Which catalog items count as "New arrivals".
 *
 * By default an item is new for NEW_ARRIVAL_DAYS after it was added to the
 * catalog, so the tag comes off by itself. An admin can override any item from
 * the dashboard catalog form: `newArrival: true` always tags it, `false` never
 * does, and no field means "automatic".
 */

export const NEW_ARRIVAL_DAYS = 60

const DAY_MS = 24 * 60 * 60 * 1000

/** Accepts an ISO string, a Firestore Timestamp, or {seconds}. */
export function toMillis(value: unknown): number {
  if (!value) return 0
  if (typeof value === 'string') {
    const t = Date.parse(value)
    return Number.isFinite(t) ? t : 0
  }
  if (typeof value === 'number') return value
  if (typeof value === 'object') {
    const v = value as { toMillis?: () => number; seconds?: number }
    if (typeof v.toMillis === 'function') return v.toMillis()
    if (typeof v.seconds === 'number') return v.seconds * 1000
  }
  return 0
}

/** Reads the admin override from a raw Firestore value. */
export function newArrivalOverride(value: unknown): boolean | undefined {
  return value === true ? true : value === false ? false : undefined
}

export function isNewArrival(
  item: { createdAt?: unknown; newArrival?: boolean },
  now: number = Date.now()
): boolean {
  if (item.newArrival === true) return true
  if (item.newArrival === false) return false
  const added = toMillis(item.createdAt)
  return added > 0 && now - added <= NEW_ARRIVAL_DAYS * DAY_MS
}
