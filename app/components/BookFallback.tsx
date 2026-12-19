'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../../lib/firebase'
import { bookPath, slugify } from '../../lib/slug'
import type { CatalogProduct } from '../../lib/catalogBuild'
import ProductPageClient from '../book/[slug]/ProductPageClient'
import { SiteHeader } from './SiteChrome'

/**
 * Book pages are generated when the site is built. Two kinds of /book/ link can
 * arrive before a page exists for them, and Hosting then serves the homepage:
 *  - a book added since the last build (the rebuild takes a few minutes, or
 *    can fail), and
 *  - an older link whose slug was cut shorter than today's.
 * This renders the real product page from the live catalog instead, and sends
 * an older link on to the book's current address.
 */

const toArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String).filter(Boolean) : v ? [String(v)] : []

function ageLowerBound(tag: string): number {
  const t = tag.trim().toLowerCase()
  if (!t) return Number.POSITIVE_INFINITY
  if (t === 'adult') return 99
  const n = parseInt(t, 10)
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY
}

/** Same wording as lib/catalogBuild.ts ageLabel. */
function ageText(p: CatalogProduct): string {
  const tags = p.ageCategory.filter(Boolean)
  if (!tags.length) return ''
  const kids = tags.filter((a) => a.trim().toLowerCase() !== 'adult')
  if (!kids.length) return 'Adult readers'
  const min = Math.min(...kids.map(ageLowerBound))
  return Number.isFinite(min) ? `Ages ${min}+` : ''
}

type State =
  | { kind: 'loading' }
  | { kind: 'found'; product: CatalogProduct }
  | { kind: 'missing' }

export function BookFallback({ slug }: { slug: string }) {
  const [state, setState] = useState<State>({ kind: 'loading' })

  useEffect(() => {
    let cancelled = false
    getDocs(collection(db, 'catalog'))
      .then((snap) => {
        if (cancelled) return
        const docs = snap.docs
          .map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> }))
          .filter((d) => String(d.data.title ?? '').trim())
        const exact = docs.find((d) => slugify(String(d.data.title)) === slug)
        if (!exact) {
          // An older, shorter slug: the start of a current one.
          const older = slug.length >= 40 ? docs.filter((d) => slugify(String(d.data.title)).startsWith(slug)) : []
          if (older.length === 1) {
            window.location.replace(bookPath(String(older[0].data.title)))
            return
          }
          setState({ kind: 'missing' })
          return
        }
        const d = exact.data
        const images = toArray(d.images)
        const product: CatalogProduct = {
          id: exact.id,
          slug,
          title: String(d.title).trim(),
          description: String(d.description ?? '').trim(),
          category: toArray(d.category),
          ageCategory: toArray(d.ageCategory),
          price: Number(d.price) || 0,
          publisher: String(d.publisher ?? '').trim(),
          showPublisher: d.showPublisher !== false,
          images,
          hostedImages: images.filter((u) => /^https?:\/\//i.test(u)),
          stock: typeof d.stock === 'number' ? d.stock : undefined,
          createdAt: typeof d.createdAt === 'string' ? d.createdAt : '',
          ...(d.newArrival === true || d.newArrival === false ? { newArrival: d.newArrival } : {}),
          shelves: toArray(d.shelves),
        }
        document.title = `${product.title} | Eduvate Kids`
        setState({ kind: 'found', product })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'missing' })
      })
    return () => {
      cancelled = true
    }
  }, [slug])

  if (state.kind === 'found') {
    const p = state.product
    return (
      <ProductPageClient
        product={p}
        inStock={typeof p.stock !== 'number' || p.stock > 0}
        ageText={ageText(p)}
      />
    )
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-purple-50/50 via-white to-pink-50/50 text-ink">
      <SiteHeader current="/catalog" />
      <main className="mx-auto flex min-h-[60vh] w-11/12 max-w-xl flex-col items-center justify-center py-16 text-center">
        {state.kind === 'loading' ? (
          <>
            <span className="h-10 w-10 animate-spin rounded-full border-4 border-primary/20 border-t-primary" aria-hidden="true" />
            <p className="mt-4 text-sm text-muted" role="status">Loading the book…</p>
          </>
        ) : (
          <>
            <h1 className="font-display text-2xl text-primaryDark sm:text-3xl">We couldn&rsquo;t find that book</h1>
            <p className="mt-3 text-sm text-muted">It may have been renamed or removed from our shelves.</p>
            <Link
              href="/catalog"
              className="mt-6 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-semibold text-white shadow-md"
            >
              Browse the catalog
            </Link>
          </>
        )}
      </main>
    </div>
  )
}
