/**
 * The "New" tag for new arrivals. `overlay` pins it to the top-left corner of a
 * product image; `inline` sits in a row of text or badges.
 */
export function NewArrivalBadge({ variant = 'overlay', className = '' }: { variant?: 'overlay' | 'inline'; className?: string }) {
  const position = variant === 'overlay' ? 'absolute left-2 top-2 z-10 sm:left-3 sm:top-3' : 'relative'
  return (
    <span
      className={`new-badge ${position} inline-flex items-center gap-1 overflow-hidden rounded-full px-2 py-[3px] text-[10px] font-extrabold uppercase tracking-[0.12em] text-white shadow-[0_6px_18px_rgba(16,185,129,0.35)] ring-1 ring-white/60 sm:px-2.5 sm:py-1 sm:text-[11px] ${className}`}
    >
      <svg className="new-badge-star h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9z" />
        <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" opacity=".8" />
      </svg>
      New
    </span>
  )
}
