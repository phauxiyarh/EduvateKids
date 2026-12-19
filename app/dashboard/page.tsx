'use client'

import Image from 'next/image'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { onAuthStateChanged, signOut } from 'firebase/auth'
import {
  collection,
  doc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  getDoc,
  onSnapshot,
  serverTimestamp,
  increment,
  arrayUnion,
  runTransaction,
  FieldPath,
  deleteField,
  query,
  where
} from 'firebase/firestore'
import * as XLSX from 'xlsx'
import { ImageSlider } from '../components/ImageSlider'
import { BookFairStockModal } from '../components/BookFairStockModal'
import { CashierSourcesPanel } from '../components/CashierSourcesPanel'
import { MySalesCard, emptyTotals, type SellerSales } from '../components/MySalesCard'
import { BookCreditModal } from '../components/BookCreditModal'
import { computeBookCredit, DEFAULT_CREDIT_RATES, type CreditRates } from '../../lib/bookCredit'
import { PaymentMethodPicker, PaymentQrPanel } from '../components/PosPayment'
import { ClearCartDialog } from '../components/ClearCartDialog'
import { PAYMENT_LABEL_ORDER, paymentChoiceOf, paymentLabel, paymentOption, paymentTypeFor, type PaymentChoice, type PosPaymentMethod } from '../../lib/posPayment'
import { normalizeShelf, shelfSlug, sortShelves, type Shelf } from '../../lib/shelves'
import {
  blogSlug,
  deriveExcerpt,
  normalizeBlogPost,
  readingMinutes,
  renderMarkdown,
  sortPosts,
  type BlogPost
} from '../../lib/blog'
import {
  averageRating,
  clampRating,
  normalizeReview,
  ratingBreakdown,
  sortReviews,
  MAX_NAME,
  MAX_QUOTE,
  MAX_ROLE,
  type Review
} from '../../lib/reviews'
import { uploadBlogImage, uploadFreebieCover } from '../../lib/uploadImage'
import {
  freebieSlug,
  isUsableUrl,
  normalizeFreebie,
  sortFreebies,
  type Freebie
} from '../../lib/freebies'
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell, Legend,
  AreaChart, Area, CartesianGrid
} from 'recharts'
import { httpsCallable } from 'firebase/functions'
import { barcodeSvgDataUrl, barcodePngDataUrl, barcodePrintSizeMm, makeStoreCode, LABEL_MAX_MM } from '../../lib/barcodeLabel'
import { auth, db, functions } from '../../lib/firebase'
import { isAdminHostAllowed } from '../../lib/adminAccess'
import { uploadCatalogImage } from '../../lib/uploadImage'
import {
  DEFAULT_REMINDER_CONTENT,
  normalizeReminderContent,
  buildReminderEmail,
  type ReminderContent
} from '../../lib/summerReminderEmail'
import { BarcodeScanner } from '../components/BarcodeScanner'
import { BookPlaceholder } from '../components/BookPlaceholder'
import { NewArrivalBadge } from '../components/NewArrivalBadge'
import { isNewArrival, newArrivalOverride, toMillis, NEW_ARRIVAL_DAYS } from '../../lib/newArrival'
import logo from '../../assets/logo.png'
import bg1 from '../../assets/bg1.png'
import design1 from '../../assets/design1.png'
import design2 from '../../assets/design2.png'

type InventoryCategory = 'Books' | 'Activity Books' | 'Cards' | 'Crafts' | 'Puzzles' | 'Games' | 'Gifts' | 'Others'

const ALL_CATALOG_CATEGORIES: InventoryCategory[] = ['Books', 'Activity Books', 'Cards', 'Crafts', 'Puzzles', 'Games', 'Gifts', 'Others']

type InventoryItem = {
  id: string
  title: string
  category: InventoryCategory
  publisher: string
  /**
   * The item's single scannable identifier — an ISBN-13 for books, a UPC for
   * non-book stock, or an internal EK- code. Replaces the old sku/isbn pair,
   * which split one concept across two fields and let the same book land in
   * two rows depending on which field an upload happened to fill.
   */
  code: string
  /** Secondary identifier kept so an older printed label still resolves. */
  altCode: string
  /**
   * Legacy mirrors of `code`. Still written on every save so the orders Cloud
   * Function (which queries inventory by sku/isbn) keeps resolving until it is
   * redeployed. Never read for display — read `code`.
   */
  sku: string
  isbn: string
  rrp: number
  discount: number
  quantity: number
  sellingPrice: number
  weight: number
}

/** An ISBN-13 / EAN barcode: exactly 13 digits once separators are stripped. */
const isIsbn13 = (value: string) => /^\d{13}$/.test(value.replace(/[\s-]/g, ''))

/**
 * Pick the single best identifier from a record that may carry the legacy
 * sku/isbn pair. A real 13-digit barcode wins over an internal code, because
 * it is what actually scans off the physical item.
 */
const resolveItemCode = (data: { code?: string; sku?: string; isbn?: string }) => {
  const candidates = [data.code, data.isbn, data.sku]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean)
  if (!candidates.length) return { code: '', altCode: '' }
  const scannable = candidates.find(isIsbn13)
  const code = scannable ?? candidates[0]
  // Anything else that is genuinely different is preserved, not discarded.
  const altCode = candidates.find((c) => c !== code) ?? ''
  return { code, altCode }
}

type Sale = {
  id: string
  itemId: string
  title: string
  quantity: number
  paymentType: 'Cash' | 'Card' | 'Transfer'
  /** Zelle, Cash App, Cash or the Square card device. Absent on older sales. */
  paymentMethod?: PosPaymentMethod
  total: number
  timestamp: string
  rrp: number
  sellingPrice: number
}

type OrderItem = {
  itemId: string
  title: string
  price: number
  quantity: number
  lineTotal: number
}

type Order = {
  id: string
  items: OrderItem[]
  subtotal: number
  discount: number
  discountType: 'percentage' | 'amount'
  discountValue: number
  convenienceFee: number
  paymentType: 'Cash' | 'Card' | 'Transfer'
  /** Zelle, Cash App, Cash or the Square card device. Absent on older orders. */
  paymentMethod?: PosPaymentMethod
  total: number
  timestamp: string
  eventId: string
  /** Set when the copies came out of an event's own stock (a book fair) rather
   *  than main inventory; deleting the order puts them back there. Kept apart
   *  from eventId because Move can re-file the order under another event. */
  stockEventId?: string
  /** Account that rang the sale up, so each cashier's takings can be totalled.
   *  Orders from before this field existed have none. */
  soldBy?: string
  soldByName?: string
}

type CartItem = {
  itemId: string
  title: string
  price: number
  quantity: number
}

/** Online store order (written by the Stripe webhook to the `orders` collection). */
type OnlineOrderItem = { id: string; inventoryId?: string; sku?: string; title: string; quantity: number; unitPrice: number; lineTotal: number }
type OnlineOrder = {
  id: string
  items: OnlineOrderItem[]
  subtotal: number
  shippingFee: number
  shipWeightGrams?: number
  shipZone?: number
  tax?: number
  total: number
  currency: string
  customer: { name: string; email: string; phone?: string }
  shippingAddress: { line1: string; line2?: string; city: string; state: string; postalCode: string; country: string }
  /** 'pickup': no shipping; staff contact the customer to arrange it. Absent = shipped. */
  fulfillment?: 'ship' | 'pickup'
  discount?: number
  paymentProvider: string
  paymentRef: string
  status: 'paid' | 'shipped' | 'delivered' | 'cancelled' | 'pending' | 'failed'
  // Live-mode flag. finalizeOrder writes it as `_live`; `live` kept for any
  // older docs. true = real (live-mode) Stripe payment; false/undefined = test.
  _live?: boolean
  live?: boolean
  stockRestored?: boolean // true once this order's stock has been returned to inventory
  createdAt?: { seconds: number } | null
  paidAt?: { seconds: number } | null
  shippedAt?: { seconds: number } | null
  deliveredAt?: { seconds: number } | null
}

/**
 * Build the customer purchase-confirmation email HTML for previewing in the
 * dashboard. Mirrors the server template in functions/src/email.ts
 * (buildCustomerPurchaseEmailHtml) so "View email draft" shows what will send.
 * The actual send is done server-side from the order record.
 */
function buildPurchaseEmailHtml(order: OnlineOrder): string {
  const esc = (s: unknown) =>
    String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const money = (n: number) => `$${(Number(n) || 0).toFixed(2)}`
  const cur = String(order.currency || 'usd').toUpperCase()
  const a = order.shippingAddress || { line1: '', city: '', state: '', postalCode: '', country: '' }
  const firstName = String(order.customer?.name || '').trim().split(/\s+/)[0] || 'there'
  const rows = (order.items || [])
    .map(
      (i) =>
        `<tr><td style="padding:8px 10px;border-bottom:1px solid #eee">${esc(i.title)}</td>` +
        `<td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:center">${i.quantity}</td>` +
        `<td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right">${money(i.lineTotal)}</td></tr>`
    )
    .join('')
  return `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
    <div style="background:linear-gradient(135deg,#1a7a3c,#7c3aed);color:#fff;padding:26px 24px;border-radius:14px 14px 0 0;text-align:center">
      <img src="https://eduvatekids.com/email-logo.png" alt="Eduvate Kids" width="60" height="86" style="display:block;margin:0 auto 12px;width:60px;height:86px;background:#fff;border-radius:14px;padding:8px 12px;object-fit:contain" />
      <h1 style="margin:0;font-size:22px">Thank you for your order!</h1>
      <p style="margin:8px 0 0;opacity:.92;font-size:14px">Order ${esc(order.id)}</p>
    </div>
    <div style="border:1px solid #eee;border-top:none;border-radius:0 0 14px 14px;padding:26px;font-size:14px;line-height:1.6">
      <p style="margin:0 0 14px"><strong>Assalamu alaikum ${esc(firstName)},</strong></p>
      <p style="margin:0 0 18px">JazakAllahu khayran for shopping with Eduvate Kids! We've received your order and are getting it ready. Here's your summary:</p>
      <table style="width:100%;border-collapse:collapse">
        <thead><tr style="text-align:left;color:#6b7280;font-size:12px;text-transform:uppercase">
          <th style="padding:6px 10px">Item</th><th style="padding:6px 10px;text-align:center">Qty</th><th style="padding:6px 10px;text-align:right">Total</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <table style="width:100%;border-collapse:collapse;margin-top:12px">
        <tr><td style="padding:3px 10px;color:#6b7280">Subtotal</td><td style="padding:3px 10px;color:#6b7280;text-align:right">${money(order.subtotal)}</td></tr>
        ${order.fulfillment === 'pickup'
          ? `<tr><td style="padding:3px 10px;color:#6b7280">Local pickup</td><td style="padding:3px 10px;color:#6b7280;text-align:right">Free</td></tr>`
          : `<tr><td style="padding:3px 10px;color:#6b7280">Shipping</td><td style="padding:3px 10px;color:#6b7280;text-align:right">${money(order.shippingFee)}</td></tr>`}
        <tr><td style="padding:3px 10px;color:#6b7280">Tax</td><td style="padding:3px 10px;color:#6b7280;text-align:right">${money(order.tax || 0)}</td></tr>
        <tr><td style="padding:8px 10px 3px;font-weight:bold">Total paid</td><td style="padding:8px 10px 3px;font-weight:bold;text-align:right">${money(order.total)} ${cur}</td></tr>
      </table>
      ${order.fulfillment === 'pickup'
        ? `<h3 style="margin:22px 0 6px;font-size:14px">Local pickup</h3>
      <p style="margin:0;font-size:14px">There's no shipping on this order. We'll reach out to you shortly to arrange pickup or delivery, insha'Allah.</p>
      <p style="margin:22px 0 0">If you have any questions, just reply to this email.</p>`
        : `<h3 style="margin:22px 0 6px;font-size:14px">Shipping to</h3>
      <p style="margin:0;font-size:14px">
        ${esc(order.customer?.name)}<br>
        ${esc(a.line1)}${a.line2 ? '<br>' + esc(a.line2) : ''}<br>
        ${esc(a.city)}, ${esc(a.state)} ${esc(a.postalCode)}<br>${esc(a.country)}
      </p>
      <p style="margin:22px 0 0">We'll be in touch when your order ships, insha'Allah. If you have any questions, just reply to this email.</p>`}
      <p style="margin:18px 0 0">With gratitude,<br><strong>The Eduvate Kids Team</strong></p>
      <p style="margin:16px 0 0;font-size:12px;color:#9ca3af;border-top:1px solid #eee;padding-top:14px">Rooted in Faith. Growing in Knowledge.</p>
    </div>
  </div>`
}


/** Summer Reading Program registration (written to the `summerReads` collection). */
// `valid` is an admin's silent review flag: only valid books (valid !== false)
// count towards the reading goal / raffle eligibility.
type SummerBookLog = { title: string; author?: string; rating?: number; review?: string; dateFinished?: string; dateLogged?: string; valid?: boolean }
type SummerReader = {
  id: string
  code: string
  childName: string
  dateOfBirth?: string
  childAge?: number
  parentName: string
  parentEmail: string
  parentPhone?: string
  booksCount: number
  // `tier` mirrors the chosen level (kept for back-compat); `level` is the
  // fixed, chosen category and `goal`/`goalMet` track completion.
  tier: 'seedling' | 'reader' | 'scholar' | 'none' | string
  level?: 'seedling' | 'reader' | 'scholar' | 'none' | string
  goal?: number
  goalMet?: boolean
  country?: string
  state?: string
  city?: string
  raffleEligible?: boolean
  // Admin override: when set, forces eligibility regardless of country. Absent =
  // fall back to the country-derived default.
  raffleEligibleOverride?: boolean
  consent?: boolean
  booksLogged?: SummerBookLog[]
  createdAt?: { seconds: number } | null
}

const LEVEL_GOAL: Record<string, number> = { seedling: 4, reader: 6, scholar: 10 }
/** A reader's fixed level (prefers `level`, falls back to legacy `tier`). */
function readerLevel(r: { level?: string; tier?: string }): string {
  const v = (r.level || r.tier || 'none') as string
  return v === 'none' ? 'seedling' : v
}
/** Count of a reader's VALID logged books (valid !== false), used as a fallback. */
function readerValidBooksCount(r: SummerReader): number {
  if (Array.isArray(r.booksLogged)) return r.booksLogged.filter((b) => b.valid !== false).length
  return r.booksCount ?? 0
}
/** Whether a reader has reached their chosen goal (valid books only). */
function readerGoalMet(r: SummerReader): boolean {
  if (typeof r.goalMet === 'boolean') return r.goalMet
  const g = r.goal ?? LEVEL_GOAL[readerLevel(r)] ?? 3
  return readerValidBooksCount(r) >= g
}
// Raffle draw is currently open only to USA / Nigeria / Canada residents.
const RAFFLE_COUNTRIES = ['united states of america', 'united states', 'usa', 'us', 'nigeria', 'ng', 'canada', 'ca']
/**
 * Whether a reader is eligible for the prize raffle. An explicit admin override
 * wins; otherwise the stored flag; otherwise the country-derived default.
 */
function readerRaffleEligible(r: SummerReader): boolean {
  if (typeof r.raffleEligibleOverride === 'boolean') return r.raffleEligibleOverride
  if (typeof r.raffleEligible === 'boolean') return r.raffleEligible
  return RAFFLE_COUNTRIES.includes(String(r.country ?? '').trim().toLowerCase())
}

/** Dashboard navigation items, in sidebar order. `title`/`subtitle` drive the page header. */
const NAV_ITEMS: { id: string; label: string; title: string; subtitle: string }[] = [
  { id: 'home', label: 'Home', title: 'Admin Home', subtitle: 'Monitor restock needs, best sellers, and event performance at a glance.' },
  { id: 'inventory', label: 'Inventory', title: 'Inventory Management', subtitle: 'Upload, update, and manage your complete inventory with ease.' },
  { id: 'events', label: 'Events', title: 'Event Management', subtitle: 'Create events, manage dates and fees, and review event performance summaries.' },
  { id: 'cashiers', label: 'Cashiers', title: 'Cashiers', subtitle: 'Choose the event each cashier sells at, and see what each one has sold.' },
  { id: 'pos', label: 'POS', title: 'Point of Sale', subtitle: 'Record sales for events or general transactions. Search products, manage cart, and process payments.' },
  { id: 'catalog', label: 'Catalog', title: 'Catalog Management', subtitle: 'Create, manage, and showcase your product catalog with images and details.' },
  { id: 'orders', label: 'Orders', title: 'Online Orders', subtitle: 'Online store orders paid via Stripe. Review details and mark items as shipped.' },
  { id: 'summer', label: 'Summer Reads', title: 'Summer Reads', subtitle: 'Registrations and reading progress for the Summer Reads program.' },
  { id: 'bookRequests', label: 'Book Requests', title: 'Book Requests', subtitle: 'Out-of-stock pre-orders reserved by shoppers. Follow up when items are back in stock.' },
  { id: 'website', label: 'Website', title: 'Website Content', subtitle: 'Manage the shelves, blog posts and freebies that appear on the public site.' },
]

type WebsiteTab = 'shelves' | 'blog' | 'reviews' | 'freebies' | 'submissions'

/** Sub-tabs inside the Website section. */
const WEBSITE_TABS: { id: WebsiteTab; label: string; blurb: string }[] = [
  { id: 'shelves', label: 'Shelves', blurb: 'Curated collections of books shown on the /shelves page.' },
  { id: 'blog', label: 'Blog', blurb: 'Articles and reading guides shown on the /blog page.' },
  { id: 'reviews', label: 'Reviews', blurb: 'Customer reviews. Approve what visitors send in, or write one yourself. Approved reviews appear on /reviews and in the home page testimonials.' },
  { id: 'freebies', label: 'Freebies', blurb: 'Free downloads unlocked when a visitor subscribes.' },
  { id: 'submissions', label: 'Submissions', blurb: 'Everything visitors send in: subscribers, messages, book requests and event enquiries.' },
]

/** The visitor-submitted collections, shown under Website > Submissions. */
type SubmissionKind = 'subscribers' | 'contactMessages' | 'bookRequests' | 'eventBookings'

const SUBMISSION_SOURCES: {
  id: SubmissionKind
  label: string
  collection: string
  empty: string
}[] = [
  { id: 'subscribers', label: 'Subscribers', collection: 'subscribers', empty: 'No one has subscribed for a freebie yet.' },
  { id: 'contactMessages', label: 'Messages', collection: 'contactMessages', empty: 'No contact messages yet.' },
  { id: 'bookRequests', label: 'Book requests', collection: 'bookRequests', empty: 'No out-of-stock requests yet.' },
  { id: 'eventBookings', label: 'Event enquiries', collection: 'eventBookings', empty: 'No event enquiries yet.' },
]

/** The icon path(s) for a nav item id. */
function NavIcon({ id, className }: { id: string; className?: string }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
      {id === 'home' && <path strokeLinecap="round" strokeLinejoin="round" d="M3 12l9-9 9 9M5 10v10a1 1 0 001 1h3v-6h6v6h3a1 1 0 001-1V10" />}
      {id === 'inventory' && <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />}
      {id === 'events' && <path strokeLinecap="round" strokeLinejoin="round" d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6" />}
      {id === 'pos' && <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h18M3 7a2 2 0 012-2h14a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />}
      {id === 'catalog' && <path strokeLinecap="round" strokeLinejoin="round" d="M4 5a2 2 0 012-2h9a2 2 0 012 2v14l-6-3-6 3V5z" />}
      {id === 'orders' && <path strokeLinecap="round" strokeLinejoin="round" d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" />}
      {id === 'summer' && <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.746 0 3.332.477 4.5 1.253v13C19.832 18.477 18.246 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />}
      {id === 'bookRequests' && <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />}
      {id === 'website' && <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0zM3.6 9h16.8M3.6 15h16.8M12 3a15 15 0 010 18 15 15 0 010-18z" />}
    </svg>
  )
}

/** Out-of-stock pre-order request (written by the submitBookRequest function). */
type BookRequest = {
  id: string
  bookId?: string
  bookTitle: string
  name: string
  email: string
  phone?: string
  quantity: number
  status?: string
  createdAt?: { seconds: number } | null
}

type EventStatus = 'active' | 'closed'

type Expense = {
  id: string
  description: string
  amount: number
  category: 'Transport' | 'Supplies' | 'Food' | 'Printing' | 'Decoration' | 'Other'
  date: string
}

type EventRecord = {
  id: string
  name: string
  cost: number
  startDate: string
  endDate: string
  location: string
  type: 'Bazaar' | 'Bookfair' | 'Jummah Boot'
  status: EventStatus
  sales: Sale[]
  orders: Order[]
  expenses: Expense[]
  /** Book fair stock: inventory id -> copies on hand at the event. Present
   *  only once the admin has moved stock to the event; from then on the POS
   *  sells there from this map instead of main inventory. */
  stock?: Record<string, number>
  /** Orders/sales deleted or moved out. A phone's stale localStorage backup
   *  must not resurrect them during load-time recovery. */
  removedOrderIds?: string[]
  removedSaleIds?: string[]
  /** Book credit rates (percent of sales) the school gets at this book fair:
   *  one for Learning Roots books, one for everything else. */
  creditRates?: CreditRates
}

const byNewestTimestamp = <T extends { timestamp: string }>(a: T, b: T) =>
  String(b.timestamp).localeCompare(String(a.timestamp))

/** When an event happened, for "most recent first" lists. Events carry no
 *  created date, so: start date, else end date, else its latest sale. Undated
 *  events with no sales sort last. */
const eventRecency = (event: EventRecord): number => {
  const date = event.startDate || event.endDate
  if (date) {
    const t = new Date(date).getTime()
    if (Number.isFinite(t)) return t
  }
  const latest = event.orders[0]?.timestamp || event.sales[0]?.timestamp
  const t = latest ? new Date(latest).getTime() : NaN
  return Number.isFinite(t) ? t : 0
}

const byMostRecentEvent = (a: EventRecord, b: EventRecord) =>
  eventRecency(b) - eventRecency(a) || (b.endDate || '').localeCompare(a.endDate || '') || a.name.localeCompare(b.name)

/** Firestore map -> clean { inventoryId: whole number } (negatives kept: they
 *  mean two tills oversold and the count needs a look). */
const normalizeStockMap = (raw: unknown): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const [id, qty] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const n = Math.round(Number(qty))
    if (Number.isFinite(n)) out[id] = n
  }
  return out
}

/** Apply [inventoryId, delta] pairs to a fair's stock map (local mirror of
 *  the increment() writes). */
const adjustStock = (stock: Record<string, number>, deltas: [string, number][]) => {
  const next = { ...stock }
  for (const [id, delta] of deltas) next[id] = (next[id] ?? 0) + delta
  return next
}

/** True once an event carries its own stock (a book fair). */
const hasEventStock = (event?: EventRecord | null): event is EventRecord & { stock: Record<string, number> } =>
  !!event && !!event.stock

type AgeCategory = '0+' | '3+' | '6+' | '10+' | 'Adult'

const AGE_CATEGORIES: Record<AgeCategory, { range: string; title: string }> = {
  '0+': { range: '0+ years', title: 'Tiny Sprouts' },
  '3+': { range: '3+ years', title: 'Little Imaan Explorers' },
  '6+': { range: '6+ years', title: 'Deen Explorers' },
  '10+': { range: '10+ years', title: 'Young Scholars' },
  'Adult': { range: 'Adult', title: 'Wisdom Seekers' }
}

// Simple lower-bound "N+" label for an age category (public catalog style).
const AGE_SHORT_LABEL: Record<AgeCategory, string> = {
  '0+': '0+',
  '3+': '3+',
  '6+': '6+',
  '10+': '10+',
  'Adult': 'Adult'
}
const ageShortLabel = (age: string): string =>
  AGE_SHORT_LABEL[age as AgeCategory] || age

// Migration map for old age categories to the current set. Older items used
// ranges (0-5 displayed as 3+, 6-9 as 6+); map them to the matching new key.
const MIGRATE_AGE_CATEGORY = (oldCategory: string): AgeCategory => {
  const migrations: Record<string, AgeCategory> = {
    '0-3': '0+',
    '0-5': '3+',
    '4-6': '6+',
    '6-9': '6+',
    '7-9': '6+',
    '10-12': '10+',
    '13+': '10+'
  }
  return (migrations[oldCategory] as AgeCategory) || (oldCategory as AgeCategory)
}

type CatalogItem = {
  id: string
  title: string
  description: string
  category: InventoryCategory[]
  ageCategory: AgeCategory[]
  price: number
  publisher: string
  showPublisher?: boolean
  images: string[]
  createdAt: string
  sku?: string
  // Mirrored stock count so the storefront knows in/out of stock. Kept in sync
  // with the linked inventory item's quantity from the catalog form.
  stock?: number
  /**
   * Slugs of the shelves this product appears on. Held on the product rather
   * than the shelf so a book can sit on several shelves and assignment is one
   * field edit in the catalog form.
   */
  shelves?: string[]
  /** "New" tag override: true always, false never, undefined automatic. */
  newArrival?: boolean
}

type NewArrivalMode = 'auto' | 'on' | 'off'

const defaultInventory: InventoryItem[] = [
  {
    id: 'inv-1',
    title: 'My First Quran Stories',
    category: 'Books',
    publisher: 'Noor Press',
    code: '',
    altCode: '',
    sku: '',
    isbn: '',
    rrp: 22,
    discount: 10,
    quantity: 14,
    sellingPrice: 19.8,
    weight: 320
  },
  {
    id: 'inv-2',
    title: 'Ramadan Activity Kit',
    category: 'Crafts',
    publisher: 'Little Lanterns',
    code: '',
    altCode: '',
    sku: '',
    isbn: '',
    rrp: 35,
    discount: 5,
    quantity: 9,
    sellingPrice: 33.25,
    weight: 600
  },
  {
    id: 'inv-3',
    title: 'Hajj Adventure Puzzle',
    category: 'Puzzles',
    publisher: 'Kite & Compass',
    code: '',
    altCode: '',
    sku: '',
    isbn: '',
    rrp: 28,
    discount: 0,
    quantity: 12,
    sellingPrice: 28,
    weight: 450
  },
  {
    id: 'inv-4',
    title: 'Eid Gift Bundle',
    category: 'Gifts',
    publisher: 'Barakah Box',
    code: '',
    altCode: '',
    sku: '',
    isbn: '',
    rrp: 40,
    discount: 12,
    quantity: 6,
    sellingPrice: 35.2,
    weight: 800
  }
]

const defaultEvents: EventRecord[] = [
  {
    id: 'event-1',
    name: 'Masjid Book Fair',
    cost: 120,
    startDate: '2026-02-02',
    endDate: '2026-02-03',
    location: 'Downtown Masjid',
    type: 'Bookfair',
    status: 'active',
    sales: [],
    orders: [],
    expenses: []
  },
  {
    id: 'event-2',
    name: 'School Literacy Night',
    cost: 80,
    startDate: '2026-01-12',
    endDate: '2026-01-12',
    location: 'Greenwood School',
    type: 'Bazaar',
    status: 'closed',
    sales: [],
    orders: [],
    expenses: []
  }
]


const restockThreshold = 10

const parseNumber = (value: unknown) => {
  if (typeof value === 'number') return value
  const cleaned = String(value ?? '').replace(/[^0-9.-]/g, '')
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Loose text key for matching the "same" item across spreadsheet uploads.
 * Collapses case, internal whitespace, punctuation and unicode variants so
 * "Allah Loves  Me!" and "allah loves me" resolve to the same key.
 */
const normalizeText = (value: unknown) =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/**
 * Canonical form of a scannable code, so "978-1-0681500-0-5" and
 * "9781068150005" are one key. Digit-ish codes keep only digits and X;
 * internal codes (EK-…) fall back to loose text normalization.
 */
const normalizeCode = (value: unknown) => {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const digits = raw.replace(/[^0-9xX]/g, '').toLowerCase()
  // Treat as a barcode only if stripping separators leaves a plausible one.
  if (digits.length >= 8 && /^[0-9]/.test(raw.replace(/[\s-]/g, ''))) return digits
  return normalizeText(raw)
}

/**
 * Identity keys for an item, most-authoritative first: its code (including any
 * legacy sku/isbn still on the record), then normalized title+publisher. Two
 * items are "the same" if they share ANY key. Used by both the upload merge
 * and the duplicate finder so the two always agree.
 */
const itemMatchKeys = (
  item: Partial<Pick<InventoryItem, 'code' | 'altCode' | 'sku' | 'isbn'>> &
    Pick<InventoryItem, 'title' | 'publisher'>
): string[] => {
  const keys: string[] = []
  // One namespace for every identifier: a value that used to live in `sku` now
  // matches the same value living in `code`, which is what collapsed the 136
  // duplicate groups in the first place.
  const codes = [item.code, item.altCode, item.sku, item.isbn]
    .map(normalizeCode)
    .filter(Boolean)
  new Set(codes).forEach((c) => keys.push(`code:${c}`))
  const title = normalizeText(item.title)
  if (title) keys.push(`tp:${title}|${normalizeText(item.publisher)}`)
  return keys
}

/**
 * Does a scanned/typed value identify this item? Checks the unified code, the
 * preserved alternate code, the legacy sku/isbn mirrors, and the doc id — all
 * in canonical form, so a hyphenated ISBN still matches its bare digits.
 */
const itemMatchesCode = (
  item: Partial<Pick<InventoryItem, 'code' | 'altCode' | 'sku' | 'isbn'>> & { id?: string },
  raw: string
) => {
  const wanted = normalizeCode(raw)
  if (!wanted) return false
  if (item.id && item.id.toLowerCase() === raw.trim().toLowerCase()) return true
  return [item.code, item.altCode, item.sku, item.isbn]
    .map(normalizeCode)
    .filter(Boolean)
    .includes(wanted)
}

/**
 * True when a row's cost fields are placeholders rather than real data: no
 * discount, and an RRP that merely echoes the selling price. This is the
 * signature of a sheet imported without a Discount column — RRP got filled
 * with the sale price. Such a row's rrp/discount/weight carry no information,
 * so a merge must never let them win over a row that has genuine trade data.
 */
const isPlaceholderPriced = (i: InventoryItem) =>
  i.discount === 0 && i.rrp > 0 && Math.abs(i.rrp - i.sellingPrice) < 0.005

/** Resolve a free-text category against the full category list (not a subset). */
const resolveCategory = (input: unknown): InventoryCategory => {
  const wanted = normalizeText(input)
  if (!wanted) return 'Books'
  const exact = ALL_CATALOG_CATEGORIES.find((c) => normalizeText(c) === wanted)
  if (exact) return exact
  // Tolerate singular/plural drift from hand-typed sheets ("Card", "Puzzle").
  const loose = ALL_CATALOG_CATEGORIES.find(
    (c) => normalizeText(c) === `${wanted}s` || `${normalizeText(c)}s` === wanted
  )
  return loose ?? 'Books'
}

const normalizeInventoryItem = (data: Partial<InventoryItem>, id: string): InventoryItem => {
  const title = String(data.title ?? '').trim()
  const category = resolveCategory(data.category ?? 'Books')
  const rrp = parseNumber(data.rrp)
  const discount = parseNumber(data.discount)
  const quantity = Math.max(0, Math.round(parseNumber(data.quantity)))
  const sellingPriceRaw = parseNumber(data.sellingPrice)
  const sellingPrice = sellingPriceRaw || Number((rrp * (1 - discount / 100)).toFixed(2))
  const weight = Math.max(0, parseNumber(data.weight))

  // Older docs carry sku/isbn instead of code; resolve them to the one field.
  const { code, altCode } = resolveItemCode(data)

  return {
    id,
    title,
    category,
    publisher: String(data.publisher ?? '').trim(),
    code,
    altCode: String(data.altCode ?? '').trim() || altCode,
    // Legacy mirrors, kept in sync so the orders function still resolves.
    sku: code,
    isbn: isIsbn13(code) ? code : '',
    rrp,
    discount,
    quantity,
    sellingPrice,
    weight
  }
}

const normalizeSale = (data: Partial<Sale>): Sale | null => {
  const title = String(data.title ?? '').trim()
  if (!title) return null
  const quantity = Math.max(1, Math.round(parseNumber(data.quantity)))
  const total = parseNumber(data.total)
  const paymentType =
    data.paymentType === 'Card' || data.paymentType === 'Transfer' ? data.paymentType : 'Cash'

  return {
    id: String(data.id ?? `sale-${Date.now()}`),
    itemId: String(data.itemId ?? ''),
    title,
    quantity,
    paymentType,
    ...(data.paymentMethod ? { paymentMethod: paymentChoiceOf(data) as PosPaymentMethod } : {}),
    total: Number.isFinite(total) ? total : 0,
    timestamp: String(data.timestamp ?? new Date().toISOString()),
    rrp: parseNumber((data as any).rrp),
    sellingPrice: parseNumber((data as any).sellingPrice)
  }
}

/** One events/{id} doc -> EventRecord. Shared by the first load and the live
 *  listener so both read the same shape. */
const normalizeEventDoc = (id: string, data: Partial<EventRecord>): EventRecord => {
  const sales = Array.isArray(data.sales)
    ? (data.sales as Partial<Sale>[]).map((sale) => normalizeSale(sale)).filter((sale): sale is Sale => Boolean(sale))
    : []
  return {
    id,
    name: String(data.name ?? ''),
    cost: Number(data.cost ?? 0),
    startDate: String(data.startDate ?? ''),
    endDate: String(data.endDate ?? ''),
    location: String(data.location ?? ''),
    type: (data.type ?? 'Bazaar') as EventRecord['type'],
    status: (data.status ?? 'closed') as EventStatus,
    // Sales are appended with arrayUnion, so stored order is oldest-first;
    // the UI reads newest-first.
    sales: sales.sort(byNewestTimestamp),
    orders: Array.isArray(data.orders) ? [...(data.orders as Order[])].sort(byNewestTimestamp) : [],
    expenses: Array.isArray(data.expenses) ? (data.expenses as Expense[]) : [],
    ...(data.stock && typeof data.stock === 'object' ? { stock: normalizeStockMap(data.stock) } : {}),
    removedOrderIds: Array.isArray(data.removedOrderIds) ? data.removedOrderIds.map(String) : [],
    removedSaleIds: Array.isArray(data.removedSaleIds) ? data.removedSaleIds.map(String) : [],
    ...(data.creditRates && Number.isFinite(Number(data.creditRates.lr)) && Number.isFinite(Number(data.creditRates.other))
      ? { creditRates: { lr: Number(data.creditRates.lr), other: Number(data.creditRates.other) } }
      : {})
  }
}

// A book fair: typed as one, or it has held or sold its own stock.
const isBookFairEvent = (event: EventRecord) =>
  event.type === 'Bookfair' || hasEventStock(event) || event.orders.some((o) => o.stockEventId === event.id)

const normalizeHeader = (value: string) =>
  value
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

// NOTE: keys here are the output of normalizeHeader() — lowercased, bracketed
// text stripped, non-alphanumerics collapsed to single spaces. So "Weight (g)"
// and "Weight g" and "WEIGHT_G" all arrive as "weight g".
const headerMap: Record<string, keyof InventoryItem> = {
  title: 'title',
  name: 'title',
  'item': 'title',
  'item name': 'title',
  'product': 'title',
  'product name': 'title',
  'book title': 'title',
  category: 'category',
  cat: 'category',
  type: 'category',
  publisher: 'publisher',
  brand: 'publisher',
  supplier: 'publisher',
  vendor: 'publisher',
  // Every identifier column lands in the single `code` field. Which header a
  // sheet happens to use no longer decides whether a row matches existing stock.
  code: 'code',
  'alt code': 'code',
  'alternate code': 'code',
  sku: 'code',
  'sku code': 'code',
  'product code': 'code',
  'item code': 'code',
  'stock code': 'code',
  ref: 'code',
  isbn: 'code',
  'isbn 13': 'code',
  isbn13: 'code',
  'isbn 10': 'code',
  'barcode': 'code',
  'bar code': 'code',
  ean: 'code',
  upc: 'code',
  rrp: 'rrp',
  'rrp price': 'rrp',
  'list price': 'rrp',
  'retail price': 'rrp',
  'recommended retail price': 'rrp',
  'cover price': 'rrp',
  msrp: 'rrp',
  discount: 'discount',
  disc: 'discount',
  'disc percent': 'discount',
  'discount percent': 'discount',
  'discount percentage': 'discount',
  'discount rate': 'discount',
  'discount %': 'discount',
  quantity: 'quantity',
  qty: 'quantity',
  stock: 'quantity',
  'stock qty': 'quantity',
  'stock quantity': 'quantity',
  'in stock': 'quantity',
  'on hand': 'quantity',
  count: 'quantity',
  units: 'quantity',
  'selling price': 'sellingPrice',
  'sellingprice': 'sellingPrice',
  'sale price': 'sellingPrice',
  'sell price': 'sellingPrice',
  price: 'sellingPrice',
  'our price': 'sellingPrice',
  'net price': 'sellingPrice',
  weight: 'weight',
  wt: 'weight',
  'weight g': 'weight',
  'weight gr': 'weight',
  'weight gram': 'weight',
  'weight grams': 'weight',
  'item weight': 'weight',
  'shipping weight': 'weight',
  'ship weight': 'weight',
  'weight kg': 'weight',
  'weight kgs': 'weight'
}

/**
 * Headers whose unit is kilograms rather than grams. Inventory stores weight in
 * grams throughout (shipping-zone maths in lib/geo.ts assumes grams), so these
 * columns are scaled on import instead of being silently 1000x too small.
 */
const KG_WEIGHT_HEADERS = new Set(['weight kg', 'weight kgs'])

export default function DashboardPage() {
  const router = useRouter()
  const [user, setUser] = useState<any>(null)
  const [userRole, setUserRole] = useState<string>('admin')
  const [loading, setLoading] = useState(true)
  const [dataLoading, setDataLoading] = useState(true)
  const [demoMode, setDemoMode] = useState(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('eduvate-demo-mode')
      return saved !== null ? saved === 'true' : true
    }
    return true
  })
  const [activeView, setActiveView] = useState<'home' | 'inventory' | 'events' | 'cashiers' | 'pos' | 'catalog' | 'orders' | 'summer' | 'bookRequests' | 'website'>(
    'home'
  )
  const [websiteTab, setWebsiteTab] = useState<WebsiteTab>('shelves')

  // Shelves: curated collections rendered on /shelves. Membership is stored on
  // each catalog product, so creating a shelf here only defines the container.
  const [shelves, setShelves] = useState<Shelf[]>([])
  const [shelvesLoading, setShelvesLoading] = useState(false)
  const [shelfName, setShelfName] = useState('')
  const [shelfDescription, setShelfDescription] = useState('')
  const [shelfOrder, setShelfOrder] = useState('')
  const [editingShelf, setEditingShelf] = useState<Shelf | null>(null)
  const [shelfMessage, setShelfMessage] = useState('')
  const [isSavingShelf, setIsSavingShelf] = useState(false)
  // Full-screen shelf editor: details plus the books on the shelf, so curating
  // does not mean hopping between the Website tab and the Catalog tab.
  const [shelfEditorOpen, setShelfEditorOpen] = useState(false)
  const [shelfBookSearch, setShelfBookSearch] = useState('')
  const [shelfPendingBooks, setShelfPendingBooks] = useState<string[]>([])
  const [isSavingShelfBooks, setIsSavingShelfBooks] = useState(false)

  // Blog posts. Body is Markdown, typed directly or pasted from a .md file.
  const [blogPosts, setBlogPosts] = useState<BlogPost[]>([])
  const [blogLoading, setBlogLoading] = useState(false)
  const [editingPost, setEditingPost] = useState<BlogPost | null>(null)
  const [showPostEditor, setShowPostEditor] = useState(false)
  const [postTitle, setPostTitle] = useState('')
  const [postExcerpt, setPostExcerpt] = useState('')
  const [postBody, setPostBody] = useState('')
  const [postAuthor, setPostAuthor] = useState('Eduvate Kids')
  const [postTags, setPostTags] = useState('')
  const [postPublished, setPostPublished] = useState(true)
  const [postPublishedAt, setPostPublishedAt] = useState('')
  const [postLikes, setPostLikes] = useState('0')
  const [postExistingImages, setPostExistingImages] = useState<string[]>([])
  const [postNewImages, setPostNewImages] = useState<File[]>([])
  const [postImagePreviews, setPostImagePreviews] = useState<string[]>([])
  const [blogMessage, setBlogMessage] = useState('')
  const [isSavingPost, setIsSavingPost] = useState(false)
  const [postPreview, setPostPreview] = useState(false)

  // Customer reviews. Visitors submit through the createReview function and land
  // here unapproved; nothing reaches the site until an admin approves it.
  const [reviews, setReviews] = useState<Review[]>([])
  const [reviewsLoading, setReviewsLoading] = useState(false)
  // Whether the one-time testimonial import has been run. Read from the
  // function's own ledger rather than inferred from the list, so deleting an
  // imported testimonial does not offer to import it all over again.
  //
  // Starts false so the button is reachable even if that read never resolves.
  // The cost of showing it once too often is a no-op click; the cost of hiding
  // it is an admin who cannot run the import at all.
  const [reviewsSeeded, setReviewsSeeded] = useState(false)
  const [reviewMessage, setReviewMessage] = useState('')
  const [reviewFilter, setReviewFilter] = useState<'pending' | 'approved' | 'all'>('pending')
  const [showReviewEditor, setShowReviewEditor] = useState(false)
  const [editingReview, setEditingReview] = useState<Review | null>(null)
  const [reviewName, setReviewName] = useState('')
  const [reviewRole, setReviewRole] = useState('')
  const [reviewQuote, setReviewQuote] = useState('')
  const [reviewStars, setReviewStars] = useState(5)
  const [reviewApproved, setReviewApproved] = useState(true)
  const [reviewFeatured, setReviewFeatured] = useState(false)
  const [isSavingReview, setIsSavingReview] = useState(false)

  // Freebies. The resource is a Google Drive link the admin pastes in; only
  // the cover image is hosted here.
  const [freebies, setFreebies] = useState<Freebie[]>([])
  const [freebiesLoading, setFreebiesLoading] = useState(false)
  const [editingFreebie, setEditingFreebie] = useState<Freebie | null>(null)
  const [freebieTitle, setFreebieTitle] = useState('')
  const [freebieDescription, setFreebieDescription] = useState('')
  const [freebieUrl, setFreebieUrl] = useState('')
  const [freebieFileLabel, setFreebieFileLabel] = useState('')
  const [freebieOrder, setFreebieOrder] = useState('')
  const [freebieCover, setFreebieCover] = useState('')
  const [freebieCoverFile, setFreebieCoverFile] = useState<File | null>(null)
  const [freebieMessage, setFreebieMessage] = useState('')
  const [isSavingFreebie, setIsSavingFreebie] = useState(false)
  const [subscriberCount, setSubscriberCount] = useState<number | null>(null)

  // Submissions: the four visitor-facing collections, loaded on demand.
  const [submissionKind, setSubmissionKind] = useState<SubmissionKind>('subscribers')
  const [submissionRows, setSubmissionRows] = useState<Record<string, unknown>[]>([])
  const [submissionsLoading, setSubmissionsLoading] = useState(false)
  const [submissionMessage, setSubmissionMessage] = useState('')
  const [openSubmission, setOpenSubmission] = useState<Record<string, unknown> | null>(null)
  const [orders, setOrders] = useState<OnlineOrder[]>([])
  const [ordersLoading, setOrdersLoading] = useState(false)
  const [orderStatusFilter, setOrderStatusFilter] = useState<'all' | 'paid' | 'shipped' | 'delivered' | 'cancelled'>('all')
  const [onlineOrderSearch, setOnlineOrderSearch] = useState('')
  const [expandedOrder, setExpandedOrder] = useState<OnlineOrder | null>(null)
  // Purchase-email controls for the open order: preview draft + manual send.
  const [purchaseEmailPreview, setPurchaseEmailPreview] = useState<OnlineOrder | null>(null)
  const [purchaseEmailSending, setPurchaseEmailSending] = useState(false)
  const [purchaseEmailSentId, setPurchaseEmailSentId] = useState<string | null>(null)
  const [summerReaders, setSummerReaders] = useState<SummerReader[]>([])
  const [summerLoading, setSummerLoading] = useState(false)
  const [expandedReader, setExpandedReader] = useState<SummerReader | null>(null)
  // Tracks the "Resend welcome email" button state for the open reader modal.
  const [welcomeSending, setWelcomeSending] = useState(false)
  const [welcomeSent, setWelcomeSent] = useState<string | null>(null)
  // Per-book validity toggle in-flight index (in the open reader modal).
  const [bookValidityBusy, setBookValidityBusy] = useState<number | null>(null)
  // Eligibility override toggle in-flight (open reader modal).
  const [eligibilityBusy, setEligibilityBusy] = useState(false)
  // Reminder-broadcast modal: open state, sending state, and last result.
  const [reminderOpen, setReminderOpen] = useState(false)
  const [reminderSending, setReminderSending] = useState(false)
  const [reminderResult, setReminderResult] = useState<{ sent: number; failed: number; recipients: number; test?: boolean } | null>(null)
  // Test-send: a custom recipient to preview the email in a real inbox before
  // the full broadcast, and its own in-flight flag.
  const [reminderTestEmail, setReminderTestEmail] = useState('')
  const [reminderTestSending, setReminderTestSending] = useState(false)
  // The editable reminder email. Loaded from emailTemplates/summerReminder so
  // the editor opens on the saved wording, not the built-in default.
  const [reminderContent, setReminderContent] = useState<ReminderContent>(DEFAULT_REMINDER_CONTENT)
  const [reminderEditing, setReminderEditing] = useState(false)
  const [reminderSaving, setReminderSaving] = useState(false)
  const [reminderTemplateMessage, setReminderTemplateMessage] = useState('')
  // Set once the saved copy has been read, so the editor never shows defaults
  // over a saved template that simply had not loaded yet.
  const [reminderLoaded, setReminderLoaded] = useState(false)
  const [bookRequests, setBookRequests] = useState<BookRequest[]>([])
  const [bookRequestsLoading, setBookRequestsLoading] = useState(false)
  // Daily Pulse figures are hidden by default (privacy on a shared screen);
  // the admin reveals them with the eye toggle in the section header.
  const [pulseVisible, setPulseVisible] = useState(false)
  // Inventory Health: show the top restock items, expand for the full list.
  const [restockExpanded, setRestockExpanded] = useState(false)
  const [inventory, setInventory] = useState<InventoryItem[]>(() => demoMode ? defaultInventory : [])
  const [events, setEvents] = useState<EventRecord[]>(() => demoMode ? defaultEvents : [])
  const [generalSales, setGeneralSales] = useState<Sale[]>([])
  const [uploadMessage, setUploadMessage] = useState<string>('')
  // Inventory item that has no matching catalog entry; prompts the admin to add images/description.
  const [noCatalogPrompt, setNoCatalogPrompt] = useState<InventoryItem | null>(null)
  const [catalogLinkMessage, setCatalogLinkMessage] = useState('')
  const [inventorySortKey, setInventorySortKey] = useState<keyof InventoryItem | ''>('')
  const [inventorySortDir, setInventorySortDir] = useState<'asc' | 'desc'>('asc')
  const [inventorySearch, setInventorySearch] = useState('')
  // How an upload treats the Quantity column for items that already exist:
  //  'add'     — new arrivals; quantity is added to what's on the shelf
  //  'replace' — a stocktake; quantity becomes the sheet's number
  const [uploadMode, setUploadMode] = useState<'add' | 'replace'>('add')
  // Duplicate review panel (grouped by shared SKU / ISBN / title+publisher).
  const [showDuplicates, setShowDuplicates] = useState(false)
  const [mergingGroup, setMergingGroup] = useState<string | null>(null)
  // Resizable Current Stock columns. Widths are in px, keyed by column id, and
  // persisted so a layout tuned for one screen survives a reload.
  const [colWidths, setColWidths] = useState<Record<string, number>>(() => {
    if (typeof window === 'undefined') return {}
    try {
      const saved = localStorage.getItem('eduvate-inv-col-widths')
      return saved ? (JSON.parse(saved) as Record<string, number>) : {}
    } catch {
      return {}
    }
  })
  const [eventMessage, setEventMessage] = useState('')
  const [newEventName, setNewEventName] = useState('')
  const [newEventCost, setNewEventCost] = useState('')
  const [newEventStart, setNewEventStart] = useState('')
  const [newEventEnd, setNewEventEnd] = useState('')
  const [newEventLocation, setNewEventLocation] = useState('')
  const [newEventType, setNewEventType] =
    useState<EventRecord['type']>('Bazaar')
  const [showCreateEvent, setShowCreateEvent] = useState(false)
  const [eventTypeFilter, setEventTypeFilter] = useState<'All' | EventRecord['type']>(
    'All'
  )
  const [eventDateStart, setEventDateStart] = useState('')
  const [eventDateEnd, setEventDateEnd] = useState('')
  const [eventSearch, setEventSearch] = useState('')
  const [selectedEventId, setSelectedEventId] = useState('general')
  // This user's POS stock source, set by an admin on users/{uid}.posEventId.
  // '' = main inventory at any active event; an event id locks a cashier's
  // POS to that book fair and sells from its own stock.
  const [posAssignment, setPosAssignment] = useState('')
  const [posAssignmentLoaded, setPosAssignmentLoaded] = useState(false)
  // Admin: cashier accounts and their assignments, for the Book Fair panel.
  const [cashiers, setCashiers] = useState<{ uid: string; email: string; name: string; posEventId: string }[]>([])
  const [cashiersLoading, setCashiersLoading] = useState(false)
  // Event whose book fair stock is being managed (admin).
  const [fairStockEventId, setFairStockEventId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [cartItems, setCartItems] = useState<CartItem[]>([])
  const [addQuantity, setAddQuantity] = useState(1)
  // POS "Scan to cart": camera scanner + a confirmation for the matched bound book.
  const [posScannerOpen, setPosScannerOpen] = useState(false)
  // Phone: the cart opens as a sheet over the product list instead of a long scroll down.
  const [posCartSheetOpen, setPosCartSheetOpen] = useState(false)
  // An emptied cart closes the sheet, so it doesn't pop back up on the next add.
  useEffect(() => { if (cartItems.length === 0) setPosCartSheetOpen(false) }, [cartItems.length])
  const [scanCartConfirm, setScanCartConfirm] = useState<InventoryItem | null>(null)
  // Inventory "scan to restock": a matched bound book is confirmed with a
  // quantity to add to its stock (rather than opening the full edit form).
  const [scanStockConfirm, setScanStockConfirm] = useState<InventoryItem | null>(null)
  const [scanStockQty, setScanStockQty] = useState(1)
  const [paymentMethod, setPaymentMethod] = useState<PosPaymentMethod>('Cash')
  const paymentType: Sale['paymentType'] = paymentTypeFor(paymentMethod)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  // Left sidebar: collapsed to an icon-only rail on desktop; slide-in on mobile.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [showConfirmSale, setShowConfirmSale] = useState(false)
  const [showClearCart, setShowClearCart] = useState(false)
  const [isSubmittingSale, setIsSubmittingSale] = useState(false)
  const [isSavingInventory, setIsSavingInventory] = useState(false)
  const [discount, setDiscount] = useState(0)
  const [discountType, setDiscountType] = useState<'percentage' | 'amount'>('percentage')
  const [editingEvent, setEditingEvent] = useState<EventRecord | null>(null)
  const [viewingEventTransactions, setViewingEventTransactions] = useState<EventRecord | null>(null)
  const [editEventName, setEditEventName] = useState('')
  const [editEventCost, setEditEventCost] = useState('')
  const [editEventStart, setEditEventStart] = useState('')
  const [editEventEnd, setEditEventEnd] = useState('')
  const [editEventLocation, setEditEventLocation] = useState('')
  const [editEventType, setEditEventType] = useState<EventRecord['type']>('Bazaar')
  const [editEventStatus, setEditEventStatus] = useState<EventStatus>('active')
  const [viewingOrderHistory, setViewingOrderHistory] = useState<EventRecord | null>(null)
  const [historyOpenOrderId, setHistoryOpenOrderId] = useState<string | null>(null)
  const [historySearch, setHistorySearch] = useState('')
  // A new history starts unfiltered, so an old search can't hide its orders.
  useEffect(() => { setHistorySearch('') }, [viewingOrderHistory?.id])
  const [creditEventId, setCreditEventId] = useState<string | null>(null)
  const [editingOrder, setEditingOrder] = useState<Order | null>(null)
  // Re-filing POS orders saved under the wrong group. byDate picks up every
  // order (and stray sale) the source recorded on moveDate, local time.
  const [moveRequest, setMoveRequest] = useState<{ fromId: string; orders: Order[]; byDate: boolean } | null>(null)
  const [moveTargetId, setMoveTargetId] = useState('')
  const [moveDate, setMoveDate] = useState('')
  const [isMovingOrders, setIsMovingOrders] = useState(false)
  const [editOrderItems, setEditOrderItems] = useState<OrderItem[]>([])
  const [editOrderMethod, setEditOrderMethod] = useState<PaymentChoice>('Cash')
  const editOrderPaymentType: Sale['paymentType'] = paymentTypeFor(editOrderMethod)
  const [generalOrders, setGeneralOrders] = useState<Order[]>([])

  // Expense state
  const [viewingExpenses, setViewingExpenses] = useState<EventRecord | null>(null)
  const [showAddExpense, setShowAddExpense] = useState(false)
  const [expenseDescription, setExpenseDescription] = useState('')
  const [expenseAmount, setExpenseAmount] = useState('')
  const [expenseCategory, setExpenseCategory] = useState<Expense['category']>('Other')
  const [expenseDate, setExpenseDate] = useState('')
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null)

  // Inventory edit state
  const [editingInventoryItem, setEditingInventoryItem] = useState<InventoryItem | null>(null)
  const [showAddInventoryItem, setShowAddInventoryItem] = useState(false)
  const [inventoryScannerOpen, setInventoryScannerOpen] = useState(false)
  // QR bind + label workflow (inventory)
  const [bindTargetItem, setBindTargetItem] = useState<InventoryItem | null>(null)
  const [labelItem, setLabelItem] = useState<InventoryItem | null>(null)
  const [labelSvg, setLabelSvg] = useState('')
  const [invEditTitle, setInvEditTitle] = useState('')
  const [invEditCategory, setInvEditCategory] = useState<InventoryCategory>('Books')
  const [invEditPublisher, setInvEditPublisher] = useState('')
  const [invEditCode, setInvEditCode] = useState('')
  const [invEditAltCode, setInvEditAltCode] = useState('')
  const [invEditRrp, setInvEditRrp] = useState('')
  const [invEditDiscount, setInvEditDiscount] = useState('')
  const [invEditQuantity, setInvEditQuantity] = useState('')
  const [invEditSellingPrice, setInvEditSellingPrice] = useState('')
  const [invEditWeight, setInvEditWeight] = useState('')

  // Catalog state
  const [catalogItems, setCatalogItems] = useState<CatalogItem[]>([])
  const [showCreateCatalog, setShowCreateCatalog] = useState(false)
  const [editingCatalogItem, setEditingCatalogItem] = useState<CatalogItem | null>(null)
  const [catalogTitle, setCatalogTitle] = useState('')
  const [catalogDescription, setCatalogDescription] = useState('')
  const [catalogCategories, setCatalogCategories] = useState<InventoryCategory[]>(['Books'])
  const [catalogAge, setCatalogAge] = useState<AgeCategory[]>(['0+'])
  const [catalogPrice, setCatalogPrice] = useState('')
  const [catalogPublisher, setCatalogPublisher] = useState('')
  // Whether the publisher name is shown to shoppers on the storefront.
  const [catalogShowPublisher, setCatalogShowPublisher] = useState(true)
  const [catalogNewArrival, setCatalogNewArrival] = useState<NewArrivalMode>('auto')
  /** Shelf slugs this product belongs to. A product may sit on several. */
  const [catalogShelves, setCatalogShelves] = useState<string[]>([])
  const [catalogSku, setCatalogSku] = useState('')
  const [catalogQty, setCatalogQty] = useState('')
  const [catalogSellingPrice, setCatalogSellingPrice] = useState('')
  const [catalogImages, setCatalogImages] = useState<File[]>([])
  const [catalogImagePreviews, setCatalogImagePreviews] = useState<string[]>([])
  const [catalogExistingImages, setCatalogExistingImages] = useState<string[]>([])
  const [catalogSearch, setCatalogSearch] = useState('')
  const [catalogCategoryFilter, setCatalogCategoryFilter] = useState<'All' | InventoryCategory>('All')
  const [catalogNewOnly, setCatalogNewOnly] = useState(false)
  // Static /book/<slug> pages are generated at build time, so catalog edits
  // are not on the public site until a rebuild runs. This mirrors
  // system/publishState so the admin can see whether one is pending.
  const [publishState, setPublishState] = useState<{
    lastCatalogChangeAt?: number
    lastDispatchAt?: number
    lastError?: string | null
  }>({})
  const [isPublishing, setIsPublishing] = useState(false)
  const [publishMessage, setPublishMessage] = useState('')
  const [isUploadingCatalog, setIsUploadingCatalog] = useState(false)
  const [catalogMessage, setCatalogMessage] = useState('')
  const [catalogSliderIndex, setCatalogSliderIndex] = useState<Record<string, number>>({})
  // When adding a catalog item, an inventory item can be selected to auto-fill
  // publisher, category, price and SKU (stock lives in inventory, so quantity and
  // the secondary selling price are not shown on the catalog form).
  const [catalogFromInventoryId, setCatalogFromInventoryId] = useState('')

  // Fill the catalog form from a chosen inventory item.
  const selectInventoryForCatalog = (invId: string) => {
    setCatalogFromInventoryId(invId)
    const inv = inventory.find((i) => i.id === invId)
    if (!inv) return
    setCatalogTitle(inv.title)
    setCatalogPublisher(inv.publisher)
    setCatalogCategories([inv.category])
    // Main price = the item's selling price (fallback to RRP).
    setCatalogPrice(String(inv.sellingPrice || inv.rrp || ''))
    setCatalogSellingPrice(String(inv.sellingPrice || ''))
    setCatalogQty(String(inv.quantity ?? ''))
    // Prefer the item's SKU; if none, its ISBN, so the catalog links to stock.
    setCatalogSku((inv.code || inv.sku || inv.isbn || '').trim())
  }

  useEffect(() => {
    // Admin backend only permitted from the canonical host; bounce others home.
    if (!isAdminHostAllowed()) {
      router.push('/')
      return
    }
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      if (currentUser) {
        setUser(currentUser)
        // Fetch user role from Firestore
        try {
          const userDoc = await getDoc(doc(db, 'users', currentUser.uid))
          if (userDoc.exists()) {
            const role = userDoc.data().role || 'admin'
            setUserRole(role)
            // Redirect cashiers to POS view. Demo mode defaults on for a new
            // browser, which on a cashier's phone would ring sales up against
            // sample data and never save them, so cashiers are always live.
            if (role === 'cashier') {
              setActiveView('pos')
              setDemoMode(false)
              try { localStorage.setItem('eduvate-demo-mode', 'false') } catch { /* ignore */ }
            }
          }
        } catch (error) {
          console.error('Error fetching user role:', error)
        }
        setLoading(false)
      } else {
        router.push('/auth/login')
      }
    })

    return () => unsubscribe()
  }, [router])

  const handleToggleDemoMode = () => {
    const newMode = !demoMode
    setDemoMode(newMode)
    localStorage.setItem('eduvate-demo-mode', String(newMode))
  }

  useEffect(() => {
    if (!user) return

    let cancelled = false

    const loadData = async () => {
      try {
        if (demoMode) {
          // Demo mode: use hardcoded sample data
          if (!cancelled) {
            setInventory(defaultInventory)
            setEvents(defaultEvents)
            setGeneralSales([])
          }
        } else {
          // Live mode: load real data from Firestore
          const inventoryRef = collection(db, 'inventory')
          const eventsRef = collection(db, 'events')
          const generalSalesRef = collection(db, 'generalSales')
          const generalOrdersRef = collection(db, 'generalOrders')
          const [inventorySnap, eventsSnap, generalSalesSnap, generalOrdersSnap] = await Promise.all([
            getDocs(inventoryRef),
            getDocs(eventsRef),
            getDocs(generalSalesRef),
            getDocs(generalOrdersRef)
          ])

          // Check for a flag that indicates the user has real data
          // Items created/uploaded in live mode are tagged with _live: true
          if (!cancelled) {
            const loadedInventory = inventorySnap.docs
              .filter((snap) => snap.data()._live === true)
              .map((snap) => normalizeInventoryItem(snap.data() as Partial<InventoryItem>, snap.id))
              .filter((item) => item.title)
            setInventory(loadedInventory)

            const loadedEvents = eventsSnap.docs
              .filter((snap) => snap.data()._live === true)
              .map((snap) => normalizeEventDoc(snap.id, snap.data() as Partial<EventRecord>))

            // ── Recover orders/sales this phone saved but the cloud lacks ──
            // Several phones sell at once (a book fair beside other events), so
            // recovery may only ADD what is missing, by id, never replace the
            // cloud list with this phone's copy: that wiped every order another
            // phone had taken since. Deleted or moved orders are skipped too.
            // Only the last week: recovery exists for a sale that failed to sync
            // at an event, and an older backup may still hold orders that were
            // deleted before deletions were recorded in removedOrderIds.
            const recoverSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
            const recoveredEvents: EventRecord[] = []
            const toResync: { event: EventRecord; orders: Order[]; sales: Sale[] }[] = []
            for (const event of loadedEvents) {
              try {
                const backupOrders = (JSON.parse(localStorage.getItem(`eduvate-orders-${event.id}`) || '[]') as Order[])
                  .filter((o) => String(o?.timestamp ?? '') >= recoverSince)
                const backupSales = (JSON.parse(localStorage.getItem(`eduvate-sales-${event.id}`) || '[]') as Sale[])
                  .filter((s) => String(s?.timestamp ?? '') >= recoverSince)
                const haveOrders = new Set(event.orders.map((o) => o.id))
                const haveSales = new Set(event.sales.map((s) => s.id))
                const goneOrders = new Set(event.removedOrderIds ?? [])
                const goneSales = new Set(event.removedSaleIds ?? [])
                const missingOrders = backupOrders.filter((o) => o?.id && !haveOrders.has(o.id) && !goneOrders.has(o.id))
                const missingSales = backupSales.filter((s) => s?.id && !haveSales.has(s.id) && !goneSales.has(s.id))
                if (missingOrders.length || missingSales.length) {
                  console.warn(`[Recovery] Event "${event.name}": restoring ${missingOrders.length} order(s) and ${missingSales.length} sale(s) from this device.`)
                  const merged = {
                    ...event,
                    orders: [...event.orders, ...missingOrders].sort(byNewestTimestamp),
                    sales: [...event.sales, ...missingSales].sort(byNewestTimestamp)
                  }
                  recoveredEvents.push(merged)
                  toResync.push({ event: merged, orders: missingOrders, sales: missingSales })
                  continue
                }
              } catch { /* ignore */ }
              recoveredEvents.push(event)
            }
            setEvents(recoveredEvents)

            // Push only the recovered entries; arrayUnion leaves everything
            // other phones wrote untouched.
            for (const { event, orders, sales } of toResync) {
              try {
                const fields: unknown[] = ['_live', true]
                if (orders.length) fields.push('orders', arrayUnion(...orders))
                if (sales.length) fields.push('sales', arrayUnion(...sales))
                // The lost write carried the fair's stock decrement too (one
                // atomic batch), so a recovered fair order must re-apply it or
                // the fair's count stays too high.
                // Summed per title: one update may not name the same field twice.
                const soldFromFair = new Map<string, number>()
                for (const o of orders) {
                  if (o.stockEventId !== event.id || !hasEventStock(event)) continue
                  for (const it of o.items) soldFromFair.set(it.itemId, (soldFromFair.get(it.itemId) ?? 0) + it.quantity)
                }
                soldFromFair.forEach((q, id) => fields.push(new FieldPath('stock', id), increment(-q)))
                await updateDoc(doc(db, 'events', event.id), fields[0] as string, fields[1], ...fields.slice(2))
                console.log(`[Recovery] Re-synced "${event.name}" (${orders.length} orders, ${sales.length} sales).`)
              } catch (err) {
                console.error(`[Recovery] Failed to re-sync "${event.name}":`, err)
              }
            }

            const loadedGeneralSales = generalSalesSnap.docs
              .filter((snap) => snap.data()._live === true)
              .map((snap) => normalizeSale(snap.data() as Partial<Sale>))
              .filter((sale): sale is Sale => Boolean(sale))
            setGeneralSales(loadedGeneralSales)

            const loadedGeneralOrders = generalOrdersSnap.docs
              .filter((snap) => snap.data()._live === true)
              .map((snap) => snap.data() as Order)
            setGeneralOrders(loadedGeneralOrders)
          }
        }

        // Always load catalog items from Firestore (not affected by demo mode)
        const catalogSnap = await getDocs(collection(db, 'catalog'))
        if (!cancelled) {
          if (!catalogSnap.empty) {
            const loadedCatalog = await Promise.all(catalogSnap.docs.map(async (snap) => {
              const data = snap.data() as Partial<CatalogItem>
              // Handle both array and single category for backward compatibility
              const categoryData = data.category
              const categoryArray: InventoryCategory[] = Array.isArray(categoryData)
                ? categoryData
                : categoryData
                ? [categoryData as InventoryCategory]
                : ['Books']
              
              // Handle age category as array or single value
              const ageData = data.ageCategory
              let ageArray: AgeCategory[]
              
              if (Array.isArray(ageData)) {
                // Already an array, migrate any old values
                ageArray = ageData.map(age => MIGRATE_AGE_CATEGORY(String(age)))
              } else {
                // Single value, migrate and convert to array
                const migratedAge = MIGRATE_AGE_CATEGORY(String(ageData ?? '0-5'))
                ageArray = [migratedAge]
                
                // Update Firestore to array format
                try {
                  await updateDoc(doc(db, 'catalog', snap.id), {
                    ageCategory: ageArray
                  })
                } catch (err) {
                  console.error('Failed to migrate age category for', snap.id, err)
                }
              }
              
              return {
                id: snap.id,
                title: String(data.title ?? ''),
                description: String(data.description ?? ''),
                category: categoryArray,
                ageCategory: ageArray,
                price: Number(data.price ?? 0),
                publisher: String(data.publisher ?? ''),
                showPublisher: data.showPublisher !== false, // default visible
                stock: data.stock ?? (data as { quantity?: number }).quantity,
                shelves: Array.isArray((data as { shelves?: unknown }).shelves)
                  ? ((data as { shelves: unknown[] }).shelves.map(String))
                  : [],
                sku: data.sku ? String(data.sku) : undefined,
                images: Array.isArray(data.images) ? data.images : [],
                createdAt: String(data.createdAt ?? new Date().toISOString()),
                newArrival: newArrivalOverride((data as { newArrival?: unknown }).newArrival)
              } as CatalogItem
            }))
            setCatalogItems(loadedCatalog)

            // Auto-mirror inventory → catalog stock: inventory is the source of
            // truth, but the public storefront can only read the catalog doc.
            // On load, push each item's live inventory quantity onto its matching
            // catalog doc's `stock` wherever they differ, so out-of-stock (incl.
            // items already at 0) is always accurate without a manual sync.
            try {
              const norm = (s: unknown) => String(s ?? '').trim().toLowerCase()
              // Live inventory (SKU, title, quantity), fetched here so it's in
              // scope regardless of demo/live branch above.
              const invSnap = await getDocs(collection(db, 'inventory'))
              const invList = invSnap.docs
                .filter((snap) => snap.data()._live === true)
                .map((snap) => {
                  const d = snap.data() as { sku?: unknown; title?: unknown; quantity?: unknown }
                  return { sku: String(d.sku ?? ''), title: String(d.title ?? ''), quantity: Math.max(0, Math.round(Number(d.quantity) || 0)) }
                })
              const stockFor = (c: { sku?: string; title: string }): number | null => {
                const cSku = norm(c.sku)
                const inv = invList.find((i) => (cSku && norm(i.sku) === cSku) || norm(i.title) === norm(c.title))
                return inv ? inv.quantity : null
              }
              const reconcile = writeBatch(db)
              let mirrored = 0
              for (const c of loadedCatalog) {
                const qty = stockFor(c)
                if (qty !== null && c.stock !== qty) {
                  reconcile.update(doc(db, 'catalog', c.id), { stock: qty })
                  mirrored += 1
                }
              }
              if (mirrored > 0) {
                await reconcile.commit()
                setCatalogItems((prev) =>
                  prev.map((c) => {
                    const qty = stockFor(c)
                    return qty !== null ? { ...c, stock: qty } : c
                  })
                )
              }
            } catch (mirrorErr) {
              console.error('Stock reconcile (inventory → catalog) failed:', mirrorErr)
            }
          } else {
            setCatalogItems([])
          }
        }
      } catch (error) {
        console.error('Firestore load error:', error)
      } finally {
        if (!cancelled) setDataLoading(false)
      }
    }

    loadData()

    return () => {
      cancelled = true
    }
  }, [user, demoMode])

  useEffect(() => {
    if (userRole === 'cashier') return
    const activeEvent = events.find((event) => event.status === 'active')
    if (activeEvent && !selectedEventId) {
      setSelectedEventId(activeEvent.id)
    }
  }, [events, selectedEventId, userRole])

  // ── POS stock source ──
  // Follow this user's assignment live, so an admin moving a cashier to or
  // from a book fair takes effect on their phone without a reload.
  useEffect(() => {
    if (!user || demoMode) return
    return onSnapshot(
      doc(db, 'users', user.uid),
      (snap) => {
        setPosAssignment(String(snap.data()?.posEventId ?? ''))
        setPosAssignmentLoaded(true)
      },
      (error) => console.error('POS assignment listener error:', error)
    )
  }, [user, demoMode])

  // Events stay live. With a book fair running beside other events, a phone
  // must see the admin stocking, closing or deleting a fair, and the other
  // tills' sales and counts, without a reload; a one-off read left phones
  // selling against stale stock. Pending local writes are included, so an
  // optimistic sale on this phone is never flickered away.
  useEffect(() => {
    if (!user || demoMode) return
    return onSnapshot(
      collection(db, 'events'),
      (snap) => {
        setEvents(
          snap.docs
            .filter((d) => d.data()._live === true)
            .map((d) => normalizeEventDoc(d.id, d.data() as Partial<EventRecord>))
        )
      },
      (error) => console.error('Events listener error:', error)
    )
  }, [user, demoMode])

  // Admin: load cashier accounts when the Events view (where they're assigned) opens.
  useEffect(() => {
    if (userRole !== 'admin' || (activeView !== 'events' && activeView !== 'cashiers') || demoMode) return
    let cancelled = false
    setCashiersLoading(true)
    getDocs(query(collection(db, 'users'), where('role', '==', 'cashier')))
      .then((snap) => {
        if (cancelled) return
        setCashiers(
          snap.docs
            .map((d) => ({
              uid: d.id,
              email: String(d.data().email ?? ''),
              name: String(d.data().displayName ?? d.data().name ?? ''),
              posEventId: String(d.data().posEventId ?? '')
            }))
            .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email))
        )
      })
      .catch((error) => console.error('Load cashiers error:', error))
      .finally(() => { if (!cancelled) setCashiersLoading(false) })
    return () => { cancelled = true }
  }, [userRole, activeView, demoMode])

  const setCashierSource = async (uid: string, posEventId: string): Promise<string | null> => {
    try {
      await updateDoc(doc(db, 'users', uid), { posEventId })
      setCashiers((current) => current.map((c) => (c.uid === uid ? { ...c, posEventId } : c)))
      return null
    } catch (error) {
      console.error('Set cashier source error:', error)
      return 'Could not save that change. Check the connection and try again.'
    }
  }

  // Cashiers don't choose where a sale is recorded. The admin assigns each one
  // an event (or General Sales) on the Cashiers page, and it holds until the
  // admin changes it. If that event closes or is deleted, the POS stops rather
  // than falling back to General Sales: picking the wrong group, or being left
  // on General Sales, is how event sales used to end up in the wrong place.
  const isCashier = userRole === 'cashier'
  const cashierReady = posAssignmentLoaded && !dataLoading
  const cashierEvent = isCashier && posAssignment ? events.find((e) => e.id === posAssignment) ?? null : null
  const cashierBlocked = isCashier && cashierReady && Boolean(posAssignment) && cashierEvent?.status !== 'active'
  // Where this cashier's sales go: an event id, 'general', or '' while it
  // can't sell (still loading, or its event closed). null for admins.
  const cashierTarget = !isCashier ? null : !cashierReady || cashierBlocked ? '' : posAssignment || 'general'
  const lockedPosEvent = cashierEvent && !cashierBlocked ? cashierEvent : null
  const posEventAllowed = (event: EventRecord) => !isCashier || event.id === cashierTarget
  useEffect(() => {
    if (cashierTarget !== null && selectedEventId !== cashierTarget) setSelectedEventId(cashierTarget)
  }, [cashierTarget, selectedEventId])

  // Selling at an event with its own stock draws from that stock, so the POS
  // lists only the fair's books, at the fair's counts. Everywhere else it is
  // main inventory, exactly as before.
  const posFair = useMemo(() => {
    const event = events.find((e) => e.id === selectedEventId)
    return hasEventStock(event) ? event : null
  }, [events, selectedEventId])
  const posInventory = useMemo(() => {
    if (!posFair) return inventory
    return inventory
      .filter((item) => item.id in posFair.stock)
      .map((item) => ({ ...item, quantity: Math.max(0, posFair.stock[item.id] ?? 0) }))
  }, [inventory, posFair])

  // Counts differ between sources, so a cart built against one source must
  // not be checked out against another.
  const posSourceKey = posFair ? `fair:${posFair.id}` : 'main'
  const prevPosSourceKey = useRef(posSourceKey)
  useEffect(() => {
    if (prevPosSourceKey.current === posSourceKey) return
    prevPosSourceKey.current = posSourceKey
    if (!cartItems.length) return
    setCartItems([])
    setEventMessage(posFair ? `Cart cleared: ${posFair.name} sells from its own book fair stock.` : 'Cart cleared: now selling from main inventory.')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posSourceKey])

  const filteredInventory = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) return posInventory
    return posInventory.filter((item) =>
      // code/altCode so a cashier can type the ISBN off a book whose barcode won't scan
      [item.title, item.publisher, item.category, item.code, item.altCode].some((field) =>
        (field || '').toLowerCase().includes(query)
      )
    )
  }, [posInventory, searchQuery])

  // Where the POS will record the next sale. A sale rung up against the wrong
  // group is the most common correction, so the checkout states it and warns
  // when General Sales is picked while an event is running.
  const activePosEvents = events.filter((e) => e.status === 'active' && posEventAllowed(e))
  const posGroupName = selectedEventId === 'general'
    ? 'General Sales'
    : events.find((e) => e.id === selectedEventId)?.name ?? 'No event selected'
  const posGeneralWhileEventActive = selectedEventId === 'general' && activePosEvents.length > 0

  // Remember the POS group on this device. It used to reset to General Sales
  // on every reload, so a phone that refreshed mid-event quietly started
  // recording event sales as general ones.
  useEffect(() => {
    try {
      const saved = localStorage.getItem('eduvate-pos-event')
      if (saved) setSelectedEventId(saved)
    } catch { /* storage unavailable */ }
  }, [])
  useEffect(() => {
    try { localStorage.setItem('eduvate-pos-event', selectedEventId) } catch { /* ignore */ }
  }, [selectedEventId])
  useEffect(() => {
    // Routine POS confirmations clear themselves so the toast never parks over
    // the cart; warnings (⚠️) stay until the cashier dismisses them.
    if (activeView !== 'pos' || !eventMessage || eventMessage.startsWith('⚠️')) return
    const timer = setTimeout(() => setEventMessage(''), 5000)
    return () => clearTimeout(timer)
  }, [activeView, eventMessage])
  useEffect(() => {
    // Once events have loaded, drop a remembered event that has since closed.
    // Never for a cashier: their event is the admin's call, not a fallback.
    if (isCashier || !events.length || selectedEventId === 'general' || selectedEventId === '') return
    if (!activePosEvents.some((e) => e.id === selectedEventId)) setSelectedEventId('general')
  }, [events.length, activePosEvents, selectedEventId, isCashier])

  const cartTotal = useMemo(
    () => cartItems.reduce((sum, item) => sum + item.price * item.quantity, 0),
    [cartItems]
  )

  const discountAmount = useMemo(() => {
    if (discount <= 0) return 0
    if (discountType === 'percentage') {
      const percentage = Math.min(100, Math.max(0, discount))
      return Number((cartTotal * (percentage / 100)).toFixed(2))
    }
    return Math.min(cartTotal, Math.max(0, discount))
  }, [cartTotal, discount, discountType])

  const subtotalAfterDiscount = Number((cartTotal - discountAmount).toFixed(2))
  const convenienceFeeRate = paymentType === 'Card' ? 0.03 : 0
  const convenienceFee = Number((subtotalAfterDiscount * convenienceFeeRate).toFixed(2))
  const totalWithFee = Number((subtotalAfterDiscount + convenienceFee).toFixed(2))

  const allSales = useMemo(
    () =>
      [
        ...events.flatMap((event) =>
          event.sales.map((sale) => ({
            ...sale,
            eventId: event.id,
            eventName: event.name
          }))
        ),
        ...generalSales.map((sale) => ({
          ...sale,
          eventId: 'general',
          eventName: 'General Sales'
        }))
      ],
    [events, generalSales]
  )

  // Units sold per item across POS/event sales AND fulfilled online orders,
  // keyed by BOTH itemId and title so we can tell "sold before" regardless of
  // which key a record used. Used to prioritise restock: an item that has SOLD
  // and is now out of stock is the urgent case; a 0-qty item that never sold is
  // just dead stock and shouldn't crowd the restock radar.
  const unitsSold = useMemo(() => {
    const m = new Map<string, number>()
    const add = (k: string | undefined, q: number) => {
      if (!k) return
      const key = k.toString().toLowerCase()
      m.set(key, (m.get(key) ?? 0) + q)
    }
    allSales.forEach((s) => { add(s.itemId, s.quantity); add(s.title, s.quantity) })
    orders
      .filter((o) => o.status === 'paid' || o.status === 'shipped' || o.status === 'delivered')
      .forEach((o) => (o.items || []).forEach((it) => { add(it.inventoryId, it.quantity); add(it.sku, it.quantity); add(it.title, it.quantity) }))
    return m
  }, [allSales, orders])

  const soldUnits = (item: InventoryItem) =>
    (unitsSold.get(item.id.toLowerCase()) ?? 0) +
    (item.code ? (unitsSold.get(item.code.toLowerCase()) ?? 0) : 0) +
    (unitsSold.get(item.title.toLowerCase()) ?? 0)

  // Restock radar, split into groups by urgency:
  //  1) urgentOut  : out of stock AND sold before (needs reordering now)
  //  2) lowStock   : still has stock but at/under the threshold
  //  3) deadOut    : out of stock but never sold (dead stock, lowest priority)
  const restockGroups = useMemo(() => {
    const urgentOut: InventoryItem[] = []
    const lowStock: InventoryItem[] = []
    const deadOut: InventoryItem[] = []
    inventory.forEach((item) => {
      const qty = item.quantity || 0
      if (qty <= 0) {
        if (soldUnits(item) > 0) urgentOut.push(item)
        else deadOut.push(item)
      } else if (qty <= restockThreshold) {
        lowStock.push(item)
      }
    })
    urgentOut.sort((a, b) => soldUnits(b) - soldUnits(a))
    lowStock.sort((a, b) => a.quantity - b.quantity)
    deadOut.sort((a, b) => a.title.localeCompare(b.title))
    return { urgentOut, lowStock, deadOut }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inventory, unitsSold])

  // Flat list kept for the "Low Stock Items" summary card count (all items needing
  // attention: urgent out-of-stock + low stock; dead stock excluded from the count).
  const restockItems = useMemo(
    () => [...restockGroups.urgentOut, ...restockGroups.lowStock],
    [restockGroups]
  )

  const bestSellers = useMemo(() => {
    const tally = new Map<string, { title: string; quantity: number; revenue: number }>()
    allSales.forEach((sale) => {
      const current = tally.get(sale.title) ?? {
        title: sale.title,
        quantity: 0,
        revenue: 0
      }
      current.quantity += sale.quantity
      current.revenue += sale.total
      tally.set(sale.title, current)
    })

    return Array.from(tally.values())
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, 5)
  }, [allSales])

  const categoryMix = useMemo(() => {
    // Tally quantity across EVERY inventory category (books + non-book items like
    // Activity Books, Cards, Games, Others). The previous version only counted
    // 4 hardcoded categories, so non-book stock was silently dropped and the mix
    // was wrong. Bucket any category actually present, in the canonical order.
    const buckets = new Map<InventoryCategory, number>()
    inventory.forEach((item) => {
      const cat = (item.category || 'Others') as InventoryCategory
      buckets.set(cat, (buckets.get(cat) ?? 0) + (item.quantity || 0))
    })
    const present = ALL_CATALOG_CATEGORIES.filter((cat) => (buckets.get(cat) ?? 0) > 0)
    const labels = present.map((cat) => String(cat))
    const values = present.map((cat) => buckets.get(cat) ?? 0)
    return { labels, values }
  }, [inventory])

  const eventTypeBadgeClasses: Record<EventRecord['type'], string> = {
    Bazaar: 'bg-gradient-to-r from-amber-100 to-amber-50 text-amber-700 border border-amber-200',
    Bookfair: 'bg-gradient-to-r from-emerald-100 to-emerald-50 text-emerald-700 border border-emerald-200',
    'Jummah Boot': 'bg-gradient-to-r from-indigo-100 to-indigo-50 text-indigo-700 border border-indigo-200'
  }

  const filteredEvents = useMemo(() => {
    const matchesType = (event: EventRecord) =>
      eventTypeFilter === 'All' || event.type === eventTypeFilter

    const matchesDate = (event: EventRecord) => {
      if (!eventDateStart && !eventDateEnd) return true
      const start = event.startDate ? new Date(event.startDate) : null
      const end = event.endDate ? new Date(event.endDate) : null
      const filterStart = eventDateStart ? new Date(eventDateStart) : null
      const filterEnd = eventDateEnd ? new Date(eventDateEnd) : null

      if (!start || !end) return false
      const rangeStart = filterStart ?? start
      const rangeEnd = filterEnd ?? end
      return start <= rangeEnd && end >= rangeStart
    }

    const query = eventSearch.trim().toLowerCase()
    const matchesSearch = (event: EventRecord) =>
      !query ||
      [event.name, event.location, event.type, event.status, event.startDate, event.endDate]
        .some((field) => (field || '').toLowerCase().includes(query))

    return events
      .filter((event) => matchesType(event) && matchesDate(event) && matchesSearch(event))
      .sort(byMostRecentEvent)
  }, [events, eventTypeFilter, eventDateStart, eventDateEnd, eventSearch])

  // General Sales sits under the event list; a search hides it unless it matches.
  const showGeneralSalesCard =
    generalSales.length > 0 &&
    (!eventSearch.trim() || 'general sales no event'.includes(eventSearch.trim().toLowerCase()))

  // Event pickers list the newest events first, like the Events page.
  const eventsNewestFirst = useMemo(() => [...events].sort(byMostRecentEvent), [events])

  const bestEvent = useMemo(() => {
    if (!events.length) return null
    const ranked = events
      .map((event) => {
        const totalSales = event.sales.reduce((sum, sale) => sum + sale.total, 0)
        return { ...event, totalSales }
      })
      .sort((a, b) => b.totalSales - a.totalSales)

    return ranked[0]
  }, [events])

  const salesTrend = useMemo(() => {
    const days = Array.from({ length: 7 }, (_, index) => {
      const date = new Date()
      date.setDate(date.getDate() - (6 - index))
      date.setHours(0, 0, 0, 0)
      return date
    })

    const labels = days.map((day) =>
      day.toLocaleDateString('en-US', { weekday: 'short' })
    )

    const values = days.map((day) => {
      const start = new Date(day)
      const end = new Date(day)
      end.setHours(23, 59, 59, 999)
      return allSales
        .filter((sale) => {
          const timestamp = new Date(sale.timestamp)
          return timestamp >= start && timestamp <= end
        })
        .reduce((sum, sale) => sum + sale.total, 0)
    })

    return { labels, values }
  }, [allSales])

  const paymentBreakdown = useMemo(() => {
    const buckets: Record<string, number> = {}
    allSales.forEach((sale) => {
      const type = paymentLabel(sale)
      buckets[type] = (buckets[type] ?? 0) + sale.total
    })
    return Object.entries(buckets).map(([name, value]) => ({ name, value }))
  }, [allSales])

  const eventRevenue = useMemo(() => {
    return events
      .map((event) => {
        const totalExpenses = event.expenses.reduce((s, e) => s + e.amount, 0)
        const totalCost = event.cost + totalExpenses
        const revenue = event.sales.reduce((sum, sale) => sum + sale.total, 0)
        const markup = event.sales.reduce((sum, sale) => sum + (sale.sellingPrice - sale.rrp) * sale.quantity, 0)
        return {
          name: event.name.length > 15 ? event.name.slice(0, 15) + '…' : event.name,
          revenue,
          cost: totalCost,
          profit: markup - totalCost
        }
      })
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 6)
  }, [events])

  // Online store orders (Stripe) revenue + count. Paid, shipped or delivered
  // orders count as revenue (a fulfilled sale); cancelled/failed do not.
  const onlineOrderStats = useMemo(() => {
    const countable = orders.filter((o) => o.status === 'paid' || o.status === 'shipped' || o.status === 'delivered')
    const revenue = countable.reduce((sum, o) => sum + (o.total || 0), 0)
    return { count: orders.length, revenue }
  }, [orders])

  // All POS/event order records (each carries subtotal / discount / card fee), so
  // we can separate product revenue from passthrough card fees reliably.
  const allPosOrders = useMemo(
    () => [...events.flatMap((e) => e.orders ?? []), ...generalOrders],
    [events, generalOrders]
  )

  // Takings per seller account, today and overall. Only orders that carry
  // soldBy count; older ones are reported as unattributed.
  const salesBySeller = useMemo(() => {
    const d = new Date()
    const today = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
    const isToday = (iso: string) => {
      const t = new Date(iso)
      return `${t.getFullYear()}-${t.getMonth()}-${t.getDate()}` === today
    }
    const out: Record<string, SellerSales> = {}
    for (const o of allPosOrders) {
      const key = o.soldBy || ''
      const entry = (out[key] ??= { today: emptyTotals(), all: emptyTotals() })
      const copies = (o.items ?? []).reduce((sum, i) => sum + (i.quantity || 0), 0)
      for (const bucket of isToday(o.timestamp) ? [entry.today, entry.all] : [entry.all]) {
        bucket.orders += 1
        bucket.copies += copies
        bucket.total += o.total || 0
        const label = paymentLabel(o)
        bucket.byPayment[label] = (bucket.byPayment[label] ?? 0) + (o.total || 0)
      }
    }
    return out
  }, [allPosOrders])

  // Reliable revenue breakdown. "Product revenue (net)" is what we actually earned
  // selling items (sellingPrice×qty minus discounts) and EXCLUDES passthroughs
  // (card fees, shipping, sales tax) that we collect but don't keep. The passthrough
  // parts are surfaced separately so the headline number isn't inflated by them.
  const revenueBreakdown = useMemo(() => {
    // POS/event: order.subtotal is the product total before discount/fee.
    const posProductNet = allPosOrders.reduce((s, o) => s + ((o.subtotal || 0) - (o.discount || 0)), 0)
    const posCardFees = allPosOrders.reduce((s, o) => s + (o.convenienceFee || 0), 0)

    // Online (Stripe), fulfilled orders only (paid/shipped/delivered).
    const countable = orders.filter((o) => o.status === 'paid' || o.status === 'shipped' || o.status === 'delivered')
    const onlineProductNet = countable.reduce((s, o) => s + (o.subtotal || 0), 0)
    const onlineShipping = countable.reduce((s, o) => s + (o.shippingFee || 0), 0)
    const onlineTax = countable.reduce((s, o) => s + (o.tax || 0), 0)

    const productNet = posProductNet + onlineProductNet
    const shipping = onlineShipping
    const tax = onlineTax
    const cardFees = posCardFees
    const collected = productNet + shipping + tax + cardFees
    return { productNet, shipping, tax, cardFees, collected, onlineProductNet, posProductNet }
  }, [allPosOrders, orders])

  const summaryCards = useMemo(() => {
    const transactionCount = allSales.length
    // Headline = product revenue (net). Passthroughs shown separately on the card.
    const totalSales = revenueBreakdown.productNet

    return [
      {
        label: 'Total Sales',
        value: totalSales,
        note: `${transactionCount} POS/event + ${onlineOrderStats.count} online · net of tax/shipping/fees`,
        prefix: '$',
        icon: 'sales'
      },
      {
        label: 'Online Orders',
        value: revenueBreakdown.onlineProductNet,
        note: `${onlineOrderStats.count} orders · $${onlineOrderStats.revenue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} collected`,
        prefix: '$',
        icon: 'orders'
      },
      {
        label: 'Needs Restock',
        value: restockItems.length,
        note: `${restockGroups.urgentOut.length} sold out · ${restockGroups.lowStock.length} low (≤${restockThreshold})`,
        icon: 'stock'
      },
      {
        label: 'Active Events',
        value: events.filter((event) => event.status === 'active').length,
        note: `${events.length} total events`,
        icon: 'events'
      },
      {
        label: 'Catalog Size',
        value: inventory.length,
        note: 'Books & kits',
        icon: 'catalog'
      }
    ]
  }, [allSales, events, inventory.length, restockItems.length, restockGroups, onlineOrderStats, revenueBreakdown])

  const formatNumber = (value: number) => value.toLocaleString('en-US')

  // ── TXT Receipt Reference File ──────────────────────────────────
  const generateEventTxt = (eventName: string, orders: Order[]) => {
    const lines: string[] = []
    lines.push('═'.repeat(60))
    lines.push(`  EDUVATE KIDS - ${eventName.toUpperCase()}`)
    lines.push(`  Generated: ${new Date().toLocaleString()}`)
    lines.push('═'.repeat(60))
    lines.push('')

    if (orders.length === 0) {
      lines.push('No orders recorded.')
    } else {
      orders.forEach((order, idx) => {
        lines.push(`── Order #${orders.length - idx} ${'─'.repeat(40)}`)
        lines.push(`  Date/Time : ${new Date(order.timestamp).toLocaleString()}`)
        lines.push(`  Payment   : ${paymentLabel(order)}`)
        lines.push(`  Items:`)
        order.items.forEach((item) => {
          lines.push(`    ${item.quantity}× ${item.title}  -  $${item.lineTotal.toFixed(2)}`)
        })
        lines.push(`  Subtotal      : $${order.subtotal.toFixed(2)}`)
        if (order.discount > 0) {
          lines.push(`  Discount (${order.discountType === 'percentage' ? `${order.discountValue}%` : `$${order.discountValue}`}) : -$${order.discount.toFixed(2)}`)
        }
        if (order.convenienceFee > 0) {
          lines.push(`  Card Fee (3%) : +$${order.convenienceFee.toFixed(2)}`)
        }
        lines.push(`  TOTAL         : $${order.total.toFixed(2)}`)
        lines.push('')
      })

      lines.push('═'.repeat(60))
      lines.push('  SUMMARY')
      lines.push('═'.repeat(60))
      const totalRevenue = orders.reduce((s, o) => s + o.total, 0)
      const totalItems = orders.reduce((s, o) => s + o.items.reduce((x, i) => x + i.quantity, 0), 0)
      lines.push(`  Total Orders  : ${orders.length}`)
      lines.push(`  Total Revenue : $${totalRevenue.toFixed(2)}`)
      lines.push(`  Items Sold    : ${totalItems}`)
      lines.push(`  Avg. Order    : $${(orders.length > 0 ? totalRevenue / orders.length : 0).toFixed(2)}`)
    }
    lines.push('')
    lines.push('═'.repeat(60))
    return lines.join('\n')
  }

  const downloadEventTxt = (eventName: string, orders: Order[]) => {
    const content = generateEventTxt(eventName, orders)
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    const safeName = eventName.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase()
    link.download = `eduvate-orders-${safeName}-${new Date().toISOString().slice(0, 10)}.txt`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }

  const handleLogout = async () => {
    try {
      await signOut(auth)
      router.push('/auth/login')
    } catch (error) {
      console.error('Logout error:', error)
    }
  }

  const persistInventory = async (items: InventoryItem[]) => {
    try {
      const inventoryRef = collection(db, 'inventory')
      const batch = writeBatch(db)
      items.forEach((item) => {
        batch.set(doc(inventoryRef, item.id), { ...item, _live: true })
      })
      await batch.commit()
    } catch (error) {
      console.error('Inventory sync error:', error)
      setUploadMessage('Saved locally, but failed to sync to Firestore.')
    }
  }

  const handleDownloadTemplate = () => {
    const rows = [
      ['Title', 'Category', 'Publisher', 'Code', 'RRP', 'Discount %', 'Quantity', 'Selling Price', 'Weight (g)'],
      ['Sample Title', 'Books', 'Sample Publisher', '9781234567897', 20, 10, 5, 18, 350]
    ]

    const worksheet = XLSX.utils.aoa_to_sheet(rows)
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Inventory')

    const output = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' })
    const blob = new Blob([output], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'eduvate-inventory-template.xlsx'
    link.click()
    URL.revokeObjectURL(url)
  }

  const handleExportStock = () => {
    if (inventory.length === 0) {
      setUploadMessage('No inventory data to export.')
      return
    }
    const header = ['Title', 'Category', 'Publisher', 'Code', 'Alt Code', 'RRP', 'Discount %', 'Quantity', 'Selling Price', 'Weight (g)']
    const rows = inventory.map((item) => [
      item.title, item.category, item.publisher, item.code || '', item.altCode || '', item.rrp, item.discount, item.quantity, item.sellingPrice, item.weight
    ])
    const worksheet = XLSX.utils.aoa_to_sheet([header, ...rows])
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Stock')
    const output = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' })
    const blob = new Blob([output], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    const date = new Date().toISOString().slice(0, 10)
    link.download = `eduvate-stock-export-${date}.xlsx`
    link.click()
    URL.revokeObjectURL(url)
  }

  const saveCreditRates = async (eventId: string, rates: CreditRates): Promise<string | null> => {
    setEvents((current) => current.map((e) => (e.id === eventId ? { ...e, creditRates: rates } : e)))
    if (demoMode) return null
    try {
      await updateDoc(doc(db, 'events', eventId), { creditRates: rates, _live: true })
      return null
    } catch (error) {
      console.error('Save credit rates error:', error)
      return 'Could not save the rates. Check the connection and try again.'
    }
  }

  // A book fair's own stock as a formatted spreadsheet, for counting the boxes
  // at the fair. The builder (and ExcelJS) loads only when it's asked for.
  const handleExportFairStock = async (event: EventRecord) => {
    const byId = new Map(inventory.map((item) => [item.id, item]))
    const rows = Object.entries(event.stock ?? {})
      .map(([id, qty]) => ({ item: byId.get(id), qty: Math.max(0, qty) }))
      .filter((row): row is { item: InventoryItem; qty: number } => Boolean(row.item))
      .sort((x, y) => x.item.title.localeCompare(y.item.title))
      .map(({ item, qty }) => ({
        title: item.title,
        code: item.code || '',
        category: String(item.category ?? ''),
        publisher: item.publisher || '',
        sellingPrice: item.sellingPrice,
        atFair: qty
      }))
    if (rows.length === 0) return
    try {
      const { buildFairStockWorkbook } = await import('../../lib/fairStockSheet')
      const blob = await buildFairStockWorkbook(
        { eventName: event.name, location: event.location, startDate: event.startDate, endDate: event.endDate },
        rows
      )
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      const slug = event.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'book-fair'
      link.download = `${slug}-stock-${new Date().toISOString().slice(0, 10)}.xlsx`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      console.error('Fair stock export error:', error)
      alert('Could not create the spreadsheet. Please try again.')
    }
  }

  const handleInventoryUpload = async (
    event: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = event.target.files?.[0]
    if (!file) return

    try {
      const buffer = await file.arrayBuffer()
      const workbook = XLSX.read(buffer, { type: 'array' })
      const sheetName = workbook.SheetNames[0]
      const worksheet = workbook.Sheets[sheetName]
      const rows = XLSX.utils.sheet_to_json(worksheet, {
        header: 1,
        defval: ''
      }) as Array<Array<string | number>>

      if (!rows.length) {
        setUploadMessage('No rows found in the file.')
        return
      }

      const headerRow = rows[0].map((value) => String(value))
      const normalizedHeaders = headerRow.map(normalizeHeader)
      const mappedHeaders = normalizedHeaders.filter((header) => headerMap[header])
      // A real header row must identify the item AND at least one data column.
      // The old bar (any 3 matches) let a data row masquerade as a header, which
      // silently switched the whole file to positional parsing.
      const hasTitleHeader = mappedHeaders.some((h) => headerMap[h] === 'title')
      const hasHeader = hasTitleHeader && mappedHeaders.length >= 3

      if (!hasHeader) {
        // Positional parsing is a guess about column order. Refuse rather than
        // shredding a sheet into wrong columns (the old behaviour, and the
        // reason uploaded rows arrived with blank weight/discount).
        setUploadMessage(
          '⚠️ Could not read the column headers. Make sure row 1 has a "Title" column plus at least two of: Category, Publisher, Code, RRP, Discount %, Quantity, Selling Price, Weight (g). Download the template for the expected format.'
        )
        event.target.value = ''
        return
      }

      // Which fields the sheet actually carries. Columns that are absent must
      // never overwrite existing values on merge — that is separate from a
      // column that is present but blank for a given row.
      const presentFields = new Set<keyof InventoryItem>(
        mappedHeaders.map((h) => headerMap[h])
      )

      const parsedItems: InventoryItem[] = []
      let skippedRows = 0

      rows.slice(1).forEach((row, index) => {
        const rowValues = row.map((cell) => (cell ?? '').toString())
        const rowData: Partial<InventoryItem> = {}
        let weightIsKg = false

        // A sheet may carry several identifier columns (SKU and ISBN and
        // Barcode) that all map to `code`. Collect them all rather than letting
        // the last column win, then pick the best one below.
        const codeCandidates: string[] = []

        normalizedHeaders.forEach((header, colIndex) => {
          const key = headerMap[header]
          if (!key) return
          const raw = rowValues[colIndex]
          if (key === 'code') {
            const v = String(raw ?? '').trim()
            if (v) codeCandidates.push(v)
            return
          }
          // Don't let a trailing blank column clobber a value already read from
          // an earlier alias of the same field (e.g. both "Price" and "Selling Price").
          if (rowData[key] !== undefined && !String(raw ?? '').trim()) return
          rowData[key] = raw as never
          if (key === 'weight' && KG_WEIGHT_HEADERS.has(header)) weightIsKg = true
        })

        const title = String(rowData.title ?? '').trim()
        if (!title) {
          if (rowValues.some((v) => v.trim())) skippedRows += 1
          return
        }

        // Prefer a scannable barcode; keep any other identifier as altCode.
        const uniqueCodes = [...new Set(codeCandidates)]
        const code = uniqueCodes.find(isIsbn13) ?? uniqueCodes[0] ?? ''
        const altCode = uniqueCodes.find((c) => c !== code) ?? ''

        const rrp = parseNumber(rowData.rrp)
        const discount = parseNumber(rowData.discount)
        const quantity = Math.max(0, Math.round(parseNumber(rowData.quantity)))
        const sellingPriceRaw = parseNumber(rowData.sellingPrice)
        const sellingPrice =
          sellingPriceRaw || Number((rrp * (1 - discount / 100)).toFixed(2))
        const weightRaw = Math.max(0, parseNumber(rowData.weight))
        const weight = weightIsKg ? Math.round(weightRaw * 1000) : weightRaw

        parsedItems.push({
          id: `inv-${Date.now()}-${index}`,
          title,
          category: resolveCategory(rowData.category ?? 'Books'),
          publisher: String(rowData.publisher ?? '').trim(),
          code,
          altCode,
          sku: code,
          isbn: isIsbn13(code) ? code : '',
          rrp,
          discount,
          quantity,
          sellingPrice,
          weight
        })
      })

      if (!parsedItems.length) {
        setUploadMessage('No valid rows found. Every row needs a Title.')
        event.target.value = ''
        return
      }

      const addToStock = uploadMode === 'add'
      let added = 0
      let updated = 0
      let mergedWithinFile = 0
      const currentInventory = [...inventory]

      // Index every identity key of every existing item so a match on ANY of
      // code (any identifier) or normalized title+publisher finds the same row. Rebuilt
      // incrementally as items are appended, so duplicates inside one file
      // collapse together too.
      const keyIndex = new Map<string, number>()
      currentInventory.forEach((existing, idx) => {
        itemMatchKeys(existing).forEach((key) => {
          if (!keyIndex.has(key)) keyIndex.set(key, idx)
        })
      })

      const indexItem = (item: InventoryItem, idx: number) => {
        itemMatchKeys(item).forEach((key) => {
          if (!keyIndex.has(key)) keyIndex.set(key, idx)
        })
      }

      // Which incoming rows have already been folded into a given existing row
      // this upload. First touch replaces/sets the quantity; later touches of
      // the SAME target add to it, so a sheet listing one book on two rows sums
      // correctly even in Replace mode.
      const touched = new Set<number>()

      parsedItems.forEach((item) => {
        // Priority order: SKU beats ISBN beats title+publisher.
        const matchIndex = itemMatchKeys(item)
          .map((key) => keyIndex.get(key))
          .find((idx) => idx !== undefined)

        if (matchIndex === undefined) {
          currentInventory.push(item)
          indexItem(item, currentInventory.length - 1)
          touched.add(currentInventory.length - 1)
          added += 1
          return
        }

        const existing = currentInventory[matchIndex]
        const alreadyTouched = touched.has(matchIndex)

        // Only overwrite a field when the sheet actually supplies a value for
        // it. A missing column, or a blank cell, leaves the existing value
        // alone — this is what stops a partial sheet wiping weight/discount.
        const keep = <K extends keyof InventoryItem>(
          field: K,
          incoming: InventoryItem[K],
          isBlank: (v: InventoryItem[K]) => boolean
        ): InventoryItem[K] =>
          presentFields.has(field) && !isBlank(incoming) ? incoming : existing[field]

        const blankStr = (v: string) => !String(v ?? '').trim()
        const blankNum = (v: number) => !Number.isFinite(v) || v === 0

        const nextQuantity = presentFields.has('quantity')
          ? addToStock || alreadyTouched
            ? existing.quantity + item.quantity
            : item.quantity
          : existing.quantity

        const rrp = keep('rrp', item.rrp, blankNum)
        const discount = presentFields.has('discount') ? item.discount : existing.discount
        // Selling price: take the sheet's if given, else recompute from the
        // resulting rrp/discount, else keep what was there.
        const sellingPrice = presentFields.has('sellingPrice') && !blankNum(item.sellingPrice)
          ? item.sellingPrice
          : rrp > 0 && discount > 0
          ? Number((rrp * (1 - discount / 100)).toFixed(2))
          : existing.sellingPrice || item.sellingPrice

        const nextCode = keep('code', item.code, blankStr)
        // A second, different identifier is preserved rather than dropped.
        const nextAltCode =
          [existing.altCode, existing.code, item.altCode, item.code]
            .map((v) => String(v ?? '').trim())
            .find((v) => v && normalizeCode(v) !== normalizeCode(nextCode)) ?? ''

        currentInventory[matchIndex] = {
          ...existing,
          title: keep('title', item.title, blankStr),
          category: presentFields.has('category') ? item.category : existing.category,
          publisher: keep('publisher', item.publisher, blankStr),
          code: nextCode,
          altCode: nextAltCode,
          sku: nextCode,
          isbn: isIsbn13(nextCode) ? nextCode : '',
          rrp,
          discount,
          sellingPrice,
          weight: keep('weight', item.weight, blankNum),
          quantity: nextQuantity
        }
        // Newly supplied codes become match keys for later rows in this file.
        indexItem(currentInventory[matchIndex], matchIndex)

        if (alreadyTouched) mergedWithinFile += 1
        else updated += 1
        touched.add(matchIndex)
      })

      setInventory(currentInventory)
      const notes = [
        `Added ${added}`,
        `${addToStock ? 'stock added to' : 'updated'} ${updated}`
      ]
      if (mergedWithinFile) notes.push(`${mergedWithinFile} duplicate row${mergedWithinFile === 1 ? '' : 's'} merged`)
      if (skippedRows) notes.push(`${skippedRows} row${skippedRows === 1 ? '' : 's'} skipped (no title)`)
      setUploadMessage(`✅ Upload complete. ${notes.join(', ')}.`)
      await persistInventory(currentInventory)
    } catch (error) {
      console.error('Upload error:', error)
      setUploadMessage('Upload failed. Please check the .xlsx file and try again.')
    } finally {
      // Allow re-selecting the same file (e.g. after fixing headers).
      event.target.value = ''
    }
  }

  const handleCreateEvent = async () => {
    if (!newEventName.trim()) return
    const costValue = parseNumber(newEventCost)
    if (!newEventStart || !newEventEnd) {
      setEventMessage('Please add start and end dates for the event.')
      return
    }
    if (!newEventLocation.trim()) {
      setEventMessage('Please add an event location.')
      return
    }

    const newEvent: EventRecord = {
      id: `event-${Date.now()}`,
      name: newEventName.trim(),
      cost: costValue,
      startDate: newEventStart,
      endDate: newEventEnd,
      location: newEventLocation.trim(),
      type: newEventType,
      status: 'active',
      sales: [],
      orders: [],
      expenses: []
    }

    setEvents((current) => [newEvent, ...current])
    setNewEventName('')
    setNewEventCost('')
    setNewEventStart('')
    setNewEventEnd('')
    setNewEventLocation('')
    setNewEventType('Bazaar')
    setSelectedEventId(newEvent.id)
    setShowCreateEvent(false)

    try {
      await setDoc(doc(db, 'events', newEvent.id), { ...newEvent, _live: true })
    } catch (error) {
      console.error('Create event error:', error)
      setEventMessage('Event saved locally, but failed to sync.')
    }
  }

  const handleToggleEventStatus = async (eventId: string) => {
    const targetEvent = events.find((event) => event.id === eventId)
    if (!targetEvent) return

    // Closed events cannot be reopened via toggle - must edit the event
    if (targetEvent.status === 'closed') {
      setEventMessage('Closed events can only be re-activated by editing the event.')
      return
    }

    const nextStatus: EventStatus = 'closed'
    if (!(await offerReturnBeforeClosing(targetEvent, 'close the event'))) return

    setEvents((current) =>
      current.map((event) =>
        event.id === eventId ? { ...event, status: nextStatus } : event
      )
    )

    try {
      await updateDoc(doc(db, 'events', eventId), { status: nextStatus, _live: true })
    } catch (error) {
      console.error('Update event status error:', error)
      setEventMessage('Status updated locally, but failed to sync.')
    }
  }

  const handleDeleteEvent = async (eventId: string) => {
    const targetEvent = events.find((e) => e.id === eventId)
    if (!targetEvent) return
    if (!confirm(`Delete event "${targetEvent.name}"? This will remove all its sales and orders. This cannot be undone.`)) return
    // Deleting the doc would destroy the fair's stock count outright.
    if (!(await offerReturnBeforeClosing(targetEvent, 'delete the event'))) return
    setEvents((current) => current.filter((e) => e.id !== eventId))
    try {
      await deleteDoc(doc(db, 'events', eventId))
    } catch (error) {
      console.error('Delete event error:', error)
      setEventMessage('Failed to delete event from server.')
    }
  }

  const openEditEvent = (event: EventRecord) => {
    setEditingEvent(event)
    setEditEventName(event.name)
    setEditEventCost(String(event.cost))
    setEditEventStart(event.startDate)
    setEditEventEnd(event.endDate)
    setEditEventLocation(event.location)
    setEditEventType(event.type)
    setEditEventStatus(event.status)
  }

  const handleEditEvent = async () => {
    if (!editingEvent) return
    if (!editEventName.trim()) return
    const costValue = parseNumber(editEventCost)
    if (!editEventStart || !editEventEnd) {
      setEventMessage('Please add start and end dates for the event.')
      return
    }
    if (!editEventLocation.trim()) {
      setEventMessage('Please add an event location.')
      return
    }

    const updatedFields = {
      name: editEventName.trim(),
      cost: costValue,
      startDate: editEventStart,
      endDate: editEventEnd,
      location: editEventLocation.trim(),
      type: editEventType,
      status: editEventStatus
    }
    const liveEvent = events.find((ev) => ev.id === editingEvent.id)
    if (editEventStatus === 'closed' && liveEvent?.status === 'active' &&
        !(await offerReturnBeforeClosing(liveEvent, 'close the event'))) return

    setEvents((current) =>
      current.map((ev) =>
        ev.id === editingEvent.id ? { ...ev, ...updatedFields } : ev
      )
    )
    setEditingEvent(null)

    try {
      await updateDoc(doc(db, 'events', editingEvent.id), { ...updatedFields, _live: true })
    } catch (error) {
      console.error('Edit event error:', error)
      setEventMessage('Event updated locally, but failed to sync.')
    }
  }

  // Expense handlers
  const openExpenses = (event: EventRecord) => {
    setViewingExpenses(event)
    setShowAddExpense(false)
    resetExpenseForm()
  }

  const resetExpenseForm = () => {
    setExpenseDescription('')
    setExpenseAmount('')
    setExpenseCategory('Other')
    setExpenseDate(new Date().toISOString().slice(0, 10))
    setEditingExpense(null)
  }

  const openEditExpense = (expense: Expense) => {
    setEditingExpense(expense)
    setExpenseDescription(expense.description)
    setExpenseAmount(String(expense.amount))
    setExpenseCategory(expense.category)
    setExpenseDate(expense.date)
    setShowAddExpense(true)
  }

  const handleSaveExpense = async () => {
    if (!viewingExpenses) return
    if (!expenseDescription.trim()) return
    const amount = parseNumber(expenseAmount)
    if (amount <= 0) return

    const expense: Expense = {
      id: editingExpense?.id ?? `exp-${Date.now()}`,
      description: expenseDescription.trim(),
      amount,
      category: expenseCategory,
      date: expenseDate || new Date().toISOString().slice(0, 10)
    }

    let updatedExpenses: Expense[]
    if (editingExpense) {
      updatedExpenses = viewingExpenses.expenses.map((e) => e.id === editingExpense.id ? expense : e)
    } else {
      updatedExpenses = [expense, ...viewingExpenses.expenses]
    }

    setEvents((current) =>
      current.map((ev) =>
        ev.id === viewingExpenses.id ? { ...ev, expenses: updatedExpenses } : ev
      )
    )
    setViewingExpenses({ ...viewingExpenses, expenses: updatedExpenses })
    setShowAddExpense(false)
    resetExpenseForm()

    try {
      await updateDoc(doc(db, 'events', viewingExpenses.id), { expenses: updatedExpenses, _live: true })
    } catch (error) {
      console.error('Save expense error:', error)
    }
  }

  const handleDeleteExpense = async (expenseId: string) => {
    if (!viewingExpenses) return
    if (!confirm('Delete this expense?')) return

    const updatedExpenses = viewingExpenses.expenses.filter((e) => e.id !== expenseId)

    setEvents((current) =>
      current.map((ev) =>
        ev.id === viewingExpenses.id ? { ...ev, expenses: updatedExpenses } : ev
      )
    )
    setViewingExpenses({ ...viewingExpenses, expenses: updatedExpenses })

    try {
      await updateDoc(doc(db, 'events', viewingExpenses.id), { expenses: updatedExpenses, _live: true })
    } catch (error) {
      console.error('Delete expense error:', error)
    }
  }

  // Catalog handlers
  const resetCatalogForm = () => {
    setCatalogTitle('')
    setCatalogDescription('')
    setCatalogCategories(['Books'])
    setCatalogAge(['0+'])
    setCatalogPrice('')
    setCatalogPublisher('')
    setCatalogShowPublisher(true)
    setCatalogNewArrival('auto')
    setCatalogSku('')
    setCatalogQty('')
    setCatalogSellingPrice('')
    setCatalogImages([])
    setCatalogImagePreviews([])
    setCatalogExistingImages([])
    setCatalogFromInventoryId('')
    setCatalogShelves([])
  }

  // Open the catalog create form prefilled from an inventory item that lacks a
  // catalog entry, so an admin can add an image and description for it.
  const openCatalogFormFromInventory = (item: InventoryItem) => {
    resetCatalogForm()
    setEditingCatalogItem(null)
    setCatalogTitle(item.title)
    setCatalogPublisher(item.publisher)
    setCatalogPrice(item.rrp ? String(item.rrp) : String(item.sellingPrice || ''))
    setCatalogCategories([item.category])
    setCatalogSku(item.sku || '')
    setCatalogQty(String(item.quantity ?? ''))
    setCatalogSellingPrice(item.sellingPrice ? String(item.sellingPrice) : '')
    setShowCreateCatalog(true)
  }

  const handleCatalogImageSelect = (files: FileList | null) => {
    if (!files) return
    const currentCount = catalogImages.length + catalogExistingImages.length
    const remaining = 5 - currentCount
    if (remaining <= 0) {
      setCatalogMessage('Maximum 5 images allowed.')
      return
    }
    const newFiles = Array.from(files).slice(0, remaining)
    const newPreviews = newFiles.map((file) => URL.createObjectURL(file))
    setCatalogImages((prev) => [...prev, ...newFiles])
    setCatalogImagePreviews((prev) => [...prev, ...newPreviews])
  }

  const handleRemoveCatalogNewImage = (index: number) => {
    setCatalogImages((prev) => prev.filter((_, i) => i !== index))
    setCatalogImagePreviews((prev) => {
      URL.revokeObjectURL(prev[index])
      return prev.filter((_, i) => i !== index)
    })
  }

  const handleRemoveCatalogExistingImage = (index: number) => {
    setCatalogExistingImages((prev) => prev.filter((_, i) => i !== index))
  }

  const fileToBase64 = (file: File, maxWidth = 800, quality = 0.7): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = (e) => {
        const img = document.createElement('img')
        img.onload = () => {
          const canvas = document.createElement('canvas')
          let { width, height } = img
          if (width > maxWidth) {
            height = (height * maxWidth) / width
            width = maxWidth
          }
          canvas.width = width
          canvas.height = height
          const ctx = canvas.getContext('2d')
          if (!ctx) { reject(new Error('Canvas not supported')); return }
          ctx.drawImage(img, 0, 0, width, height)
          resolve(canvas.toDataURL('image/webp', quality))
        }
        img.onerror = reject
        img.src = e.target?.result as string
      }
      reader.onerror = reject
      reader.readAsDataURL(file)
    })
  }

  const convertFilesToBase64 = async (files: File[]): Promise<string[]> => {
    const results: string[] = []
    for (const file of files) {
      const base64 = await fileToBase64(file)
      results.push(base64)
    }
    return results
  }

  // Upload each file to Firebase Storage and return its download URL. If an
  // upload throws (e.g. Storage not yet configured), fall back to base64 for
  // that one file so catalog images still work.
  const uploadCatalogFiles = async (files: File[], keyPrefix: string): Promise<string[]> => {
    const results: string[] = []
    for (const file of files) {
      try {
        const url = await uploadCatalogImage(file, keyPrefix)
        results.push(url)
      } catch (err) {
        console.error('Storage upload failed, falling back to base64:', err)
        const [b64] = await convertFilesToBase64([file])
        if (b64) results.push(b64)
      }
    }
    return results
  }

  // Upsert an inventory doc keyed by SKU from catalog form values. Updates the
  // local inventory state and Firestore. Returns the resolved inventory id.
  const upsertInventoryFromCatalog = async (opts: {
    title: string
    publisher: string
    category: InventoryCategory
    price: number
    sku: string
    quantity: number
    sellingPrice: number
  }): Promise<string> => {
    const sku = opts.sku.trim()
    // The catalog's "sku" is just an item code; match it against the unified
    // code field (falling back to the legacy mirror on not-yet-migrated docs).
    const existing = inventory.find(
      (i) => sku && normalizeCode(i.code || i.sku) === normalizeCode(sku)
    )
    const invId = existing ? existing.id : `inv-${Date.now()}`
    const invItem: InventoryItem = existing
      ? {
          ...existing,
          title: opts.title,
          publisher: opts.publisher,
          category: opts.category,
          code: sku || existing.code,
          sku: sku || existing.sku,
          isbn: isIsbn13(sku) ? sku : existing.isbn,
          quantity: opts.quantity,
          sellingPrice: opts.sellingPrice || opts.price
        }
      : {
          id: invId,
          title: opts.title,
          category: opts.category,
          publisher: opts.publisher,
          code: sku,
          altCode: '',
          sku,
          isbn: isIsbn13(sku) ? sku : '',
          rrp: opts.price,
          discount: 0,
          quantity: opts.quantity,
          sellingPrice: opts.sellingPrice || opts.price,
          weight: 0
        }
    setInventory((current) =>
      existing ? current.map((i) => (i.id === invId ? invItem : i)) : [...current, invItem]
    )
    await setDoc(doc(db, 'inventory', invId), { ...invItem, _live: true })
    return invId
  }

  const handleCreateCatalogItem = async () => {
    if (!catalogTitle.trim()) { setCatalogMessage('Title is required.'); return }
    if (!catalogDescription.trim()) { setCatalogMessage('Description is required.'); return }
    if (!catalogPublisher.trim()) { setCatalogMessage('Publisher is required.'); return }
    if (catalogCategories.length === 0) { setCatalogMessage('At least 1 category is required.'); return }
    // Images are optional: an item can be added now and given images later.
    // Until then, a book placeholder is shown wherever the item appears.

    setIsUploadingCatalog(true)
    setCatalogMessage('')
    const itemId = `catalog-${Date.now()}`

    try {
      const skuVal = catalogSku.trim()
      const price = parseNumber(catalogPrice)
      const imageUrls = await uploadCatalogFiles(catalogImages, skuVal || itemId)
      // Stock: written whenever the admin provides a quantity (0 = out of stock).
      // Left off entirely when blank so untracked items stay "available".
      const stockVal = catalogQty.trim() === '' ? undefined : Math.max(0, Math.round(parseNumber(catalogQty)))
      const newItem: CatalogItem = {
        id: itemId,
        title: catalogTitle.trim(),
        description: catalogDescription.trim(),
        category: catalogCategories,
        ageCategory: catalogAge,
        price,
        publisher: catalogPublisher.trim(),
        showPublisher: catalogShowPublisher,
        images: imageUrls,
        createdAt: new Date().toISOString(),
        sku: skuVal,
        shelves: catalogShelves,
        ...(stockVal !== undefined ? { stock: stockVal } : {}),
        ...(catalogNewArrival !== 'auto' ? { newArrival: catalogNewArrival === 'on' } : {})
      }

      setCatalogItems((prev) => [newItem, ...prev])
      resetCatalogForm()
      setShowCreateCatalog(false)

      await setDoc(doc(db, 'catalog', itemId), newItem)

      // Linked upsert: if a SKU is provided, mirror this into inventory.
      if (skuVal) {
        try {
          await upsertInventoryFromCatalog({
            title: newItem.title,
            publisher: newItem.publisher,
            category: catalogCategories[0] || 'Books',
            price,
            sku: skuVal,
            quantity: Number(catalogQty) || 0,
            sellingPrice: Number(catalogSellingPrice) || 0
          })
        } catch (invErr) {
          console.error('Inventory upsert from catalog failed:', invErr)
        }
      }
    } catch (error) {
      console.error('Create catalog item error:', error)
      setCatalogMessage('Failed to create catalog item. Please try again.')
    } finally {
      setIsUploadingCatalog(false)
    }
  }

  const openEditCatalogItem = (item: CatalogItem) => {
    setEditingCatalogItem(item)
    setCatalogShelves(item.shelves || [])
    setCatalogTitle(item.title)
    setCatalogDescription(item.description)
    setCatalogCategories(Array.isArray(item.category) ? item.category : [item.category])
    setCatalogAge(item.ageCategory)
    setCatalogPrice(String(item.price))
    setCatalogPublisher(item.publisher)
    setCatalogShowPublisher(item.showPublisher !== false)
    setCatalogNewArrival(item.newArrival === true ? 'on' : item.newArrival === false ? 'off' : 'auto')
    // Prefer sku from the catalog item; else fall back to a linked inventory item by title.
    const linkedInv = inventory.find(
      (i) => (item.sku && (i.sku || '') === item.sku) ||
        i.title.trim().toLowerCase() === item.title.trim().toLowerCase()
    )
    setCatalogSku(item.sku || linkedInv?.sku || '')
    setCatalogQty(linkedInv ? String(linkedInv.quantity ?? '') : (typeof item.stock === 'number' ? String(item.stock) : ''))
    setCatalogSellingPrice(linkedInv && linkedInv.sellingPrice ? String(linkedInv.sellingPrice) : '')
    setCatalogExistingImages([...item.images])
    setCatalogImages([])
    setCatalogImagePreviews([])
  }

  const handleEditCatalogItem = async () => {
    if (!editingCatalogItem) return
    if (!catalogTitle.trim()) { setCatalogMessage('Title is required.'); return }
    if (!catalogDescription.trim()) { setCatalogMessage('Description is required.'); return }
    if (!catalogPublisher.trim()) { setCatalogMessage('Publisher is required.'); return }
    // Images are optional; a placeholder is shown until they are added.

    setIsUploadingCatalog(true)
    setCatalogMessage('')

    try {
      const skuVal = catalogSku.trim()
      const price = parseNumber(catalogPrice)
      let newImageUrls: string[] = []
      if (catalogImages.length > 0) {
        newImageUrls = await uploadCatalogFiles(catalogImages, skuVal || editingCatalogItem.id)
      }

      const allImages = [...catalogExistingImages, ...newImageUrls]
      const stockVal = catalogQty.trim() === '' ? undefined : Math.max(0, Math.round(parseNumber(catalogQty)))
      const updatedFields = {
        title: catalogTitle.trim(),
        description: catalogDescription.trim(),
        category: catalogCategories,
        ageCategory: catalogAge,
        price,
        publisher: catalogPublisher.trim(),
        showPublisher: catalogShowPublisher,
        images: allImages,
        sku: skuVal,
        shelves: catalogShelves,
        ...(stockVal !== undefined ? { stock: stockVal } : {})
      }
      const newArrival = catalogNewArrival === 'auto' ? undefined : catalogNewArrival === 'on'

      setCatalogItems((prev) =>
        prev.map((item) =>
          item.id === editingCatalogItem.id ? { ...item, ...updatedFields, newArrival } : item
        )
      )
      setEditingCatalogItem(null)
      resetCatalogForm()

      // "Automatic" removes the override so the date decides again.
      await updateDoc(doc(db, 'catalog', editingCatalogItem.id), {
        ...updatedFields,
        newArrival: newArrival === undefined ? deleteField() : newArrival
      })

      // Linked upsert: if a SKU is provided, mirror this into inventory.
      if (skuVal) {
        try {
          await upsertInventoryFromCatalog({
            title: updatedFields.title,
            publisher: updatedFields.publisher,
            category: catalogCategories[0] || 'Books',
            price,
            sku: skuVal,
            quantity: Number(catalogQty) || 0,
            sellingPrice: Number(catalogSellingPrice) || 0
          })
        } catch (invErr) {
          console.error('Inventory upsert from catalog failed:', invErr)
        }
      }
    } catch (error) {
      console.error('Edit catalog item error:', error)
      setCatalogMessage('Failed to update catalog item. Please try again.')
    } finally {
      setIsUploadingCatalog(false)
    }
  }

  // One-time reconcile: link catalog items to inventory items by SKU. For each
  // catalog item without a SKU, find an inventory item with the same (trimmed,
  // case-insensitive) title. If found, copy its SKU to the catalog item; if that
  // inventory item also lacks a SKU, generate one and write it to BOTH. Runs only
  // on click. Batches all writes and updates local state.
  const [isLinkingCatalog, setIsLinkingCatalog] = useState(false)
  // Live view of publish state, so the Catalog tab can say whether the public
  // product pages are behind the catalog.
  useEffect(() => {
    if (userRole !== 'admin' || demoMode) return
    // Watched for both the Catalog banner and the Website tab, since either can
    // leave the static pages behind.
    const unsub = onSnapshot(
      doc(db, 'system', 'publishState'),
      (snap) => {
        const d = snap.data() as
          | {
              lastCatalogChangeAt?: { toMillis: () => number }
              lastDispatchAt?: { toMillis: () => number }
              lastError?: string | null
            }
          | undefined
        setPublishState({
          lastCatalogChangeAt: d?.lastCatalogChangeAt?.toMillis(),
          lastDispatchAt: d?.lastDispatchAt?.toMillis(),
          lastError: d?.lastError ?? null
        })
      },
      // A missing doc or a rules denial should not break the Catalog tab.
      () => setPublishState({})
    )
    return () => unsub()
  }, [userRole, demoMode])

  /** True when the catalog changed after the most recent site build. */
  const publishPending =
    !!publishState.lastCatalogChangeAt &&
    publishState.lastCatalogChangeAt > (publishState.lastDispatchAt ?? 0)

  const handlePublishNow = async () => {
    setIsPublishing(true)
    setPublishMessage('')
    try {
      const callable = httpsCallable<
        Record<string, never>,
        { status: 'dispatched' | 'throttled'; retryAfterSeconds?: number }
      >(functions, 'requestPublish')
      const { data } = await callable({})
      if (data.status === 'throttled') {
        const mins = Math.ceil((data.retryAfterSeconds ?? 0) / 60)
        setPublishMessage(
          `A build ran very recently. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`
        )
      } else {
        setPublishMessage(
          '✅ Publishing started. The product pages go live in about 2 minutes.'
        )
      }
    } catch (error) {
      console.error('Publish error:', error)
      setPublishMessage('⚠️ Could not start publishing. Please try again.')
    } finally {
      setIsPublishing(false)
    }
  }

  // ── Shelves ────────────────────────────────────────────────────────────────
  // Loaded for the Website tab and for the catalog form's shelf picker.
  useEffect(() => {
    if ((activeView !== 'website' && activeView !== 'catalog') || demoMode) return
    let cancelled = false
    setShelvesLoading(true)
    getDocs(collection(db, 'shelves'))
      .then((snap) => {
        if (cancelled) return
        setShelves(
          snap.docs.map((d) => normalizeShelf(d.data() as Record<string, unknown>, d.id)).sort(sortShelves)
        )
      })
      .catch((error) => {
        console.error('Load shelves error:', error)
        if (!cancelled) setShelfMessage('Could not load shelves.')
      })
      .finally(() => !cancelled && setShelvesLoading(false))
    return () => {
      cancelled = true
    }
  }, [activeView, demoMode])

  const resetShelfForm = () => {
    setEditingShelf(null)
    setShelfName('')
    setShelfDescription('')
    setShelfOrder('')
  }

  const handleSaveShelf = async () => {
    const name = shelfName.trim()
    if (!name) {
      setShelfMessage('Give the shelf a name.')
      return
    }
    // The slug is the key products store, so it must stay stable once created.
    // Renaming an existing shelf keeps its original slug to avoid orphaning
    // every product already assigned to it.
    const slug = editingShelf ? editingShelf.slug : shelfSlug(name)
    if (!slug) {
      setShelfMessage('That name cannot be turned into a web address. Try adding a letter or number.')
      return
    }
    const clash = shelves.find((s) => s.slug === slug && s.id !== editingShelf?.id)
    if (clash) {
      setShelfMessage(`"${clash.name}" already uses that web address. Pick a different name.`)
      return
    }

    setIsSavingShelf(true)
    setShelfMessage('')
    const id = editingShelf ? editingShelf.id : `shelf-${Date.now()}`
    const record: Shelf = {
      id,
      name,
      slug,
      description: shelfDescription.trim(),
      order: shelfOrder.trim() === '' ? shelves.length : Math.round(parseNumber(shelfOrder)),
      active: editingShelf ? editingShelf.active : true,
      createdAt: editingShelf?.createdAt || new Date().toISOString()
    }

    try {
      await setDoc(doc(db, 'shelves', id), record)
      setShelves((prev) =>
        (editingShelf ? prev.map((s) => (s.id === id ? record : s)) : [...prev, record]).sort(sortShelves)
      )
      setShelfMessage(editingShelf ? `Updated "${name}".` : `Created "${name}".`)
      resetShelfForm()
    } catch (error) {
      console.error('Save shelf error:', error)
      setShelfMessage('Could not save the shelf. Please try again.')
    } finally {
      setIsSavingShelf(false)
    }
  }

  const handleToggleShelfActive = async (shelf: Shelf) => {
    const next = { ...shelf, active: !shelf.active }
    setShelves((prev) => prev.map((s) => (s.id === shelf.id ? next : s)))
    try {
      await updateDoc(doc(db, 'shelves', shelf.id), { active: next.active })
    } catch (error) {
      console.error('Toggle shelf error:', error)
      setShelves((prev) => prev.map((s) => (s.id === shelf.id ? shelf : s)))
      setShelfMessage('Could not change visibility. Please try again.')
    }
  }

  const handleDeleteShelf = async (shelf: Shelf) => {
    const assigned = catalogItems.filter((c) => (c.shelves || []).includes(shelf.slug))
    const warning = assigned.length
      ? `\n\n${assigned.length} book${assigned.length === 1 ? ' is' : 's are'} on this shelf. ` +
        `They will stay in the catalog but lose this shelf.`
      : ''
    if (!confirm(`Delete the shelf "${shelf.name}"?${warning}`)) return

    try {
      const batch = writeBatch(db)
      batch.delete(doc(db, 'shelves', shelf.id))
      // Strip the slug from every product that referenced it, so no product is
      // left pointing at a shelf that no longer exists.
      assigned.forEach((c) => {
        batch.update(doc(db, 'catalog', c.id), {
          shelves: (c.shelves || []).filter((s) => s !== shelf.slug)
        })
      })
      await batch.commit()
      setShelves((prev) => prev.filter((s) => s.id !== shelf.id))
      setCatalogItems((prev) =>
        prev.map((c) =>
          (c.shelves || []).includes(shelf.slug)
            ? { ...c, shelves: (c.shelves || []).filter((s) => s !== shelf.slug) }
            : c
        )
      )
      setShelfMessage(`Deleted "${shelf.name}".`)
    } catch (error) {
      console.error('Delete shelf error:', error)
      setShelfMessage('Could not delete the shelf. Please try again.')
    }
  }

  /** How many catalog products sit on a given shelf. */
  const shelfBookCount = (slug: string) =>
    catalogItems.filter((c) => (c.shelves || []).includes(slug)).length

  /**
   * Open the full editor for a shelf. Book membership is staged locally so the
   * admin can add and remove several before committing, rather than each click
   * writing to Firestore.
   */
  const openShelfEditor = (shelf: Shelf | null) => {
    if (shelf) {
      setEditingShelf(shelf)
      setShelfName(shelf.name)
      setShelfDescription(shelf.description)
      setShelfOrder(String(shelf.order))
      setShelfPendingBooks(
        catalogItems.filter((c) => (c.shelves || []).includes(shelf.slug)).map((c) => c.id)
      )
    } else {
      resetShelfForm()
      setShelfPendingBooks([])
    }
    setShelfBookSearch('')
    setShelfMessage('')
    setShelfEditorOpen(true)
  }

  const closeShelfEditor = () => {
    setShelfEditorOpen(false)
    resetShelfForm()
    setShelfPendingBooks([])
    setShelfBookSearch('')
  }

  /**
   * Save the shelf and its book list together.
   *
   * Membership lives on each product, so changing a shelf's contents means
   * editing the products that joined or left. Only those are written; a shelf
   * of 200 books does not rewrite 200 documents to add one.
   */
  const handleSaveShelfWithBooks = async () => {
    const name = shelfName.trim()
    if (!name) {
      setShelfMessage('Give the shelf a name.')
      return
    }
    const slug = editingShelf ? editingShelf.slug : shelfSlug(name)
    if (!slug) {
      setShelfMessage('That name cannot be turned into a web address. Add a letter or number.')
      return
    }
    const clash = shelves.find((s) => s.slug === slug && s.id !== editingShelf?.id)
    if (clash) {
      setShelfMessage(`"${clash.name}" already uses that web address. Pick a different name.`)
      return
    }

    setIsSavingShelfBooks(true)
    setShelfMessage('')
    const id = editingShelf ? editingShelf.id : `shelf-${Date.now()}`
    const record: Shelf = {
      id,
      name,
      slug,
      description: shelfDescription.trim(),
      order: shelfOrder.trim() === '' ? shelves.length : Math.round(parseNumber(shelfOrder)),
      active: editingShelf ? editingShelf.active : true,
      createdAt: editingShelf?.createdAt || new Date().toISOString()
    }

    const wasOn = new Set(
      catalogItems.filter((c) => (c.shelves || []).includes(slug)).map((c) => c.id)
    )
    const nowOn = new Set(shelfPendingBooks)
    const added = [...nowOn].filter((cid) => !wasOn.has(cid))
    const removed = [...wasOn].filter((cid) => !nowOn.has(cid))

    try {
      const batch = writeBatch(db)
      batch.set(doc(db, 'shelves', id), record)
      added.forEach((cid) => {
        const item = catalogItems.find((c) => c.id === cid)
        if (!item) return
        batch.update(doc(db, 'catalog', cid), {
          shelves: [...new Set([...(item.shelves || []), slug])]
        })
      })
      removed.forEach((cid) => {
        const item = catalogItems.find((c) => c.id === cid)
        if (!item) return
        batch.update(doc(db, 'catalog', cid), {
          shelves: (item.shelves || []).filter((s) => s !== slug)
        })
      })
      await batch.commit()

      setShelves((prev) =>
        (editingShelf ? prev.map((s) => (s.id === id ? record : s)) : [...prev, record]).sort(sortShelves)
      )
      setCatalogItems((prev) =>
        prev.map((c) => {
          if (added.includes(c.id)) return { ...c, shelves: [...new Set([...(c.shelves || []), slug])] }
          if (removed.includes(c.id)) return { ...c, shelves: (c.shelves || []).filter((s) => s !== slug) }
          return c
        })
      )
      const parts = [editingShelf ? `Updated "${name}"` : `Created "${name}"`]
      if (added.length) parts.push(`${added.length} added`)
      if (removed.length) parts.push(`${removed.length} removed`)
      setShelfMessage(`${parts.join(', ')}.`)
      closeShelfEditor()
    } catch (error) {
      console.error('Save shelf error:', error)
      setShelfMessage('Could not save the shelf. Please try again.')
    } finally {
      setIsSavingShelfBooks(false)
    }
  }

  // ── Blog ───────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (activeView !== 'website' || demoMode) return
    let cancelled = false
    setBlogLoading(true)
    getDocs(collection(db, 'blog'))
      .then((snap) => {
        if (cancelled) return
        setBlogPosts(
          snap.docs.map((d) => normalizeBlogPost(d.data() as Record<string, unknown>, d.id)).sort(sortPosts)
        )
      })
      .catch((error) => {
        console.error('Load blog error:', error)
        if (!cancelled) setBlogMessage('Could not load posts.')
      })
      .finally(() => !cancelled && setBlogLoading(false))
    return () => {
      cancelled = true
    }
  }, [activeView, demoMode])

  // Object URLs for newly picked images, revoked when they change so the
  // browser does not hold on to blobs for images the admin swapped out.
  useEffect(() => {
    const urls = postNewImages.map((f) => URL.createObjectURL(f))
    setPostImagePreviews(urls)
    return () => urls.forEach((u) => URL.revokeObjectURL(u))
  }, [postNewImages])

  const resetPostForm = () => {
    setEditingPost(null)
    setPostTitle('')
    setPostExcerpt('')
    setPostBody('')
    setPostAuthor('Eduvate Kids')
    setPostTags('')
    setPostPublished(true)
    setPostPublishedAt(new Date().toISOString().slice(0, 10))
    setPostLikes('0')
    setPostExistingImages([])
    setPostNewImages([])
    setPostPreview(false)
  }

  const openNewPost = () => {
    resetPostForm()
    setShowPostEditor(true)
    setBlogMessage('')
  }

  const openEditPost = (post: BlogPost) => {
    setEditingPost(post)
    setPostTitle(post.title)
    setPostExcerpt(post.excerpt)
    setPostBody(post.body)
    setPostAuthor(post.author)
    setPostTags(post.tags.join(', '))
    setPostPublished(post.published)
    setPostPublishedAt((post.publishedAt || '').slice(0, 10))
    setPostLikes(String(post.likes))
    setPostExistingImages([...post.images])
    setPostNewImages([])
    setPostPreview(false)
    setShowPostEditor(true)
    setBlogMessage('')
  }

  /**
   * Accept a dropped or picked .md file by reading it straight into the body.
   * The text stays fully editable afterwards; nothing is stored as an opaque
   * attachment.
   */
  const handleMarkdownFile = async (file: File | undefined) => {
    if (!file) return
    if (!/\.(md|markdown|txt)$/i.test(file.name)) {
      setBlogMessage('That is not a Markdown file. Pick a .md, .markdown or .txt file.')
      return
    }
    const text = await file.text()
    setPostBody(text)
    // A leading "# Heading" is the document's title; lift it into the title
    // field rather than repeating it at the top of the article body.
    const heading = text.match(/^\s*#\s+(.+)$/m)
    if (heading && !postTitle.trim()) setPostTitle(heading[1].trim())
    setBlogMessage(`Loaded ${file.name}. Edit it below as normal.`)
  }

  const handleSavePost = async () => {
    const title = postTitle.trim()
    if (!title) {
      setBlogMessage('Give the post a title.')
      return
    }
    if (!postBody.trim()) {
      setBlogMessage('The post has no content yet.')
      return
    }
    // Slug is fixed at creation: it is the public URL, and changing it on
    // rename would break every link already shared.
    const slug = editingPost ? editingPost.slug : blogSlug(title)
    if (!slug) {
      setBlogMessage('That title cannot be turned into a web address. Add a letter or number.')
      return
    }
    const clash = blogPosts.find((p) => p.slug === slug && p.id !== editingPost?.id)
    if (clash) {
      setBlogMessage(`"${clash.title}" already uses that web address. Pick a different title.`)
      return
    }

    setIsSavingPost(true)
    setBlogMessage('')
    const id = editingPost ? editingPost.id : `post-${Date.now()}`

    try {
      const uploaded: string[] = []
      for (const file of postNewImages) {
        uploaded.push(await uploadBlogImage(file, id))
      }
      const now = new Date().toISOString()
      const record: BlogPost = {
        id,
        title,
        slug,
        excerpt: postExcerpt.trim() || deriveExcerpt(postBody),
        body: postBody,
        author: postAuthor.trim() || 'Eduvate Kids',
        publishedAt: postPublishedAt ? new Date(postPublishedAt).toISOString() : now,
        published: postPublished,
        images: [...postExistingImages, ...uploaded],
        tags: postTags.split(',').map((t) => t.trim()).filter(Boolean),
        likes: Math.max(0, Math.round(parseNumber(postLikes))),
        createdAt: editingPost?.createdAt || now,
        updatedAt: now
      }

      await setDoc(doc(db, 'blog', id), record)
      setBlogPosts((prev) =>
        (editingPost ? prev.map((p) => (p.id === id ? record : p)) : [...prev, record]).sort(sortPosts)
      )
      // Saving writes to Firestore, but /blog is generated at build time, so
      // the post is not on the site until a rebuild runs. Say so, rather than
      // letting the admin refresh the site and conclude nothing happened.
      setBlogMessage(
        `${editingPost ? 'Updated' : 'Created'} "${title}". ` +
          (record.published
            ? 'It goes live on the site within about 10 minutes, or press Publish now above.'
            : 'It stays a draft until you publish it.')
      )
      setShowPostEditor(false)
      resetPostForm()
    } catch (error) {
      console.error('Save post error:', error)
      setBlogMessage('Could not save the post. Please try again.')
    } finally {
      setIsSavingPost(false)
    }
  }

  const handleTogglePostPublished = async (post: BlogPost) => {
    const next = { ...post, published: !post.published }
    setBlogPosts((prev) => prev.map((p) => (p.id === post.id ? next : p)))
    try {
      await updateDoc(doc(db, 'blog', post.id), { published: next.published })
    } catch (error) {
      console.error('Toggle post error:', error)
      setBlogPosts((prev) => prev.map((p) => (p.id === post.id ? post : p)))
      setBlogMessage('Could not change visibility. Please try again.')
    }
  }

  const handleDeletePost = async (post: BlogPost) => {
    if (!confirm(`Delete "${post.title}"? This cannot be undone.`)) return
    const previous = blogPosts
    setBlogPosts((prev) => prev.filter((p) => p.id !== post.id))
    try {
      await deleteDoc(doc(db, 'blog', post.id))
      setBlogMessage(`Deleted "${post.title}".`)
    } catch (error) {
      console.error('Delete post error:', error)
      setBlogPosts(previous)
      setBlogMessage('Could not delete the post. Please try again.')
    }
  }

  // ── Customer reviews ───────────────────────────────────────────────────────
  // Live rather than a one-shot read: a review submitted while the admin has
  // this tab open should appear without a refresh.
  useEffect(() => {
    if (activeView !== 'website' || demoMode) return
    setReviewsLoading(true)
    const unsub = onSnapshot(
      collection(db, 'reviews'),
      (snap) => {
        setReviews(
          snap.docs
            .map((d) => normalizeReview(d.data() as Record<string, unknown>, d.id))
            .sort(sortReviews)
        )
        setReviewsLoading(false)
      },
      (error) => {
        console.error('Load reviews error:', error)
        setReviewMessage('Could not load reviews.')
        setReviewsLoading(false)
      }
    )
    return () => unsub()
  }, [activeView, demoMode])

  // Has the one-time testimonial import already run?
  //
  // Read from the function's ledger, but a FAILED read must not hide the
  // button: system/* is admin-gated, and an earlier version defaulted this to
  // "already seeded" on any error, which silently hid the import from the one
  // person allowed to press it. The import is idempotent and keeps its own
  // ledger server-side, so showing the button when we are unsure is safe;
  // hiding it is not.
  useEffect(() => {
    if (activeView !== 'website' || demoMode) return
    let cancelled = false
    getDoc(doc(db, 'system', 'seededReviews'))
      .then((snap) => {
        if (cancelled) return
        const ids = (snap.get('ids') as string[] | undefined) ?? []
        setReviewsSeeded(ids.length > 0)
      })
      .catch((error) => {
        console.warn('Could not read the seed ledger; offering the import anyway.', error)
        if (!cancelled) setReviewsSeeded(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeView, demoMode])

  const resetReviewForm = () => {
    setEditingReview(null)
    setReviewName('')
    setReviewRole('')
    setReviewQuote('')
    setReviewStars(5)
    setReviewApproved(true)
    setReviewFeatured(false)
  }

  const openNewReview = () => {
    resetReviewForm()
    setReviewMessage('')
    setShowReviewEditor(true)
  }

  const openEditReview = (review: Review) => {
    setEditingReview(review)
    setReviewName(review.name)
    setReviewRole(review.role)
    setReviewQuote(review.quote)
    setReviewStars(review.rating)
    setReviewApproved(review.approved)
    setReviewFeatured(review.featured)
    setReviewMessage('')
    setShowReviewEditor(true)
  }

  /**
   * Save a review the admin typed or edited. An admin-written review is marked
   * `source: 'admin'` so the list can tell it apart from a customer submission;
   * an edited customer review keeps its original source.
   */
  const handleSaveReview = async () => {
    const name = reviewName.trim()
    const quote = reviewQuote.trim()
    if (name.length < 2) {
      setReviewMessage('Give the reviewer a name.')
      return
    }
    if (quote.length < 10) {
      setReviewMessage('The review needs a little more text.')
      return
    }

    setIsSavingReview(true)
    setReviewMessage('')
    const now = new Date().toISOString()
    try {
      if (editingReview) {
        const patch = {
          name,
          role: reviewRole.trim().slice(0, MAX_ROLE),
          quote: quote.slice(0, MAX_QUOTE),
          rating: clampRating(reviewStars),
          approved: reviewApproved,
          featured: reviewFeatured,
          updatedAt: now
        }
        await updateDoc(doc(db, 'reviews', editingReview.id), patch)
        setReviewMessage(`Updated the review from ${name}.`)
      } else {
        const id = `review-${Date.now()}`
        await setDoc(doc(db, 'reviews', id), {
          name: name.slice(0, MAX_NAME),
          role: reviewRole.trim().slice(0, MAX_ROLE),
          quote: quote.slice(0, MAX_QUOTE),
          rating: clampRating(reviewStars),
          approved: reviewApproved,
          featured: reviewFeatured,
          source: 'admin',
          createdAt: now,
          updatedAt: now
        })
        setReviewMessage(
          reviewApproved
            ? `Added the review from ${name}. It goes live within about 10 minutes, or press Publish now above.`
            : `Saved the review from ${name} as pending.`
        )
      }
      setShowReviewEditor(false)
      resetReviewForm()
    } catch (error) {
      console.error('Save review error:', error)
      setReviewMessage('Could not save the review. Please try again.')
    } finally {
      setIsSavingReview(false)
    }
  }

  /** Approve or unapprove. This is the switch that puts a review on the site. */
  const handleToggleReviewApproved = async (review: Review) => {
    try {
      await updateDoc(doc(db, 'reviews', review.id), {
        approved: !review.approved,
        updatedAt: new Date().toISOString()
      })
      setReviewMessage(
        review.approved
          ? `Hid the review from ${review.name}.`
          : `Approved the review from ${review.name}. It goes live within about 10 minutes, or press Publish now above.`
      )
    } catch (error) {
      console.error('Toggle review error:', error)
      setReviewMessage('Could not change that review. Please try again.')
    }
  }

  /** Pin a review to the front of the carousel and the reviews page. */
  const handleToggleReviewFeatured = async (review: Review) => {
    try {
      await updateDoc(doc(db, 'reviews', review.id), {
        featured: !review.featured,
        updatedAt: new Date().toISOString()
      })
    } catch (error) {
      console.error('Feature review error:', error)
      setReviewMessage('Could not change that review. Please try again.')
    }
  }

  /**
   * One-time import of the six testimonials that used to be hardcoded on the
   * home page. They rendered publicly but existed nowhere in Firestore, so they
   * could not be edited or deleted here. Idempotent: a second run skips rows
   * that already exist, and never resurrects one that has been deleted.
   */
  const handleSeedReviews = async () => {
    if (
      !confirm(
        'Import the six original home page testimonials as reviews you can edit and delete?'
      )
    ) {
      return
    }
    setReviewMessage('Importing...')
    try {
      const callable = httpsCallable<undefined, { created: number; skipped: number }>(
        functions,
        'seedInitialReviews'
      )
      const { data } = await callable()
      // The ledger is now written, so the offer is done either way.
      setReviewsSeeded(true)
      // created 0 / skipped 0 means every original has been imported and then
      // deleted. Saying "imported 0" would read as a failure, so say what
      // actually happened: there is nothing left to bring in.
      if (!data.created && !data.skipped) {
        setReviewMessage(
          'Nothing to import: these testimonials were already imported and then deleted. ' +
            'The home page still shows the built-in copy when no reviews are approved.'
        )
        return
      }
      setReviewMessage(
        `Imported ${data.created} testimonial${data.created === 1 ? '' : 's'}` +
          (data.skipped ? `, skipped ${data.skipped} already present` : '') +
          '. They go live within about 10 minutes, or press Publish now above.'
      )
    } catch (error) {
      console.error('Seed reviews error:', error)
      setReviewMessage('Could not import the testimonials. Please try again.')
    }
  }

  const handleDeleteReview = async (review: Review) => {
    if (!confirm(`Delete the review from ${review.name}? This cannot be undone.`)) return
    try {
      await deleteDoc(doc(db, 'reviews', review.id))
      setReviewMessage(`Deleted the review from ${review.name}.`)
    } catch (error) {
      console.error('Delete review error:', error)
      setReviewMessage('Could not delete that review. Please try again.')
    }
  }

  // ── Freebies ───────────────────────────────────────────────────────────────
  useEffect(() => {
    if (activeView !== 'website' || demoMode) return
    let cancelled = false
    setFreebiesLoading(true)
    Promise.all([getDocs(collection(db, 'freebies')), getDocs(collection(db, 'subscribers'))])
      .then(([freebieSnap, subSnap]) => {
        if (cancelled) return
        setFreebies(
          freebieSnap.docs
            .map((d) => normalizeFreebie(d.data() as Record<string, unknown>, d.id))
            .sort(sortFreebies)
        )
        setSubscriberCount(subSnap.size)
      })
      .catch((error) => {
        console.error('Load freebies error:', error)
        if (!cancelled) setFreebieMessage('Could not load freebies.')
      })
      .finally(() => !cancelled && setFreebiesLoading(false))
    return () => {
      cancelled = true
    }
  }, [activeView, demoMode])

  const resetFreebieForm = () => {
    setEditingFreebie(null)
    setFreebieTitle('')
    setFreebieDescription('')
    setFreebieUrl('')
    setFreebieFileLabel('')
    setFreebieOrder('')
    setFreebieCover('')
    setFreebieCoverFile(null)
  }

  const handleSaveFreebie = async () => {
    const title = freebieTitle.trim()
    if (!title) {
      setFreebieMessage('Give the freebie a title.')
      return
    }
    if (!isUsableUrl(freebieUrl)) {
      setFreebieMessage('Paste the full share link, starting with https://')
      return
    }
    // Slug is fixed at creation: it identifies the freebie to the download
    // function and appears in subscriber records.
    const slug = editingFreebie ? editingFreebie.slug : freebieSlug(title)
    if (!slug) {
      setFreebieMessage('That title cannot be turned into an identifier. Add a letter or number.')
      return
    }
    const clash = freebies.find((f) => f.slug === slug && f.id !== editingFreebie?.id)
    if (clash) {
      setFreebieMessage(`"${clash.title}" already uses that identifier. Pick a different title.`)
      return
    }

    setIsSavingFreebie(true)
    setFreebieMessage('')
    const id = editingFreebie ? editingFreebie.id : `freebie-${Date.now()}`

    try {
      let coverImage = freebieCover
      if (freebieCoverFile) coverImage = await uploadFreebieCover(freebieCoverFile, id)

      const record: Freebie = {
        id,
        title,
        slug,
        description: freebieDescription.trim(),
        fileUrl: freebieUrl.trim(),
        fileLabel: freebieFileLabel.trim(),
        coverImage,
        order: freebieOrder.trim() === '' ? freebies.length : Math.round(parseNumber(freebieOrder)),
        active: editingFreebie ? editingFreebie.active : true,
        downloads: editingFreebie?.downloads ?? 0,
        createdAt: editingFreebie?.createdAt || new Date().toISOString()
      }

      await setDoc(doc(db, 'freebies', id), record)
      setFreebies((prev) =>
        (editingFreebie ? prev.map((f) => (f.id === id ? record : f)) : [...prev, record]).sort(sortFreebies)
      )
      setFreebieMessage(editingFreebie ? `Updated "${title}".` : `Created "${title}".`)
      resetFreebieForm()
    } catch (error) {
      console.error('Save freebie error:', error)
      setFreebieMessage('Could not save. Please try again.')
    } finally {
      setIsSavingFreebie(false)
    }
  }

  const handleToggleFreebieActive = async (freebie: Freebie) => {
    const next = { ...freebie, active: !freebie.active }
    setFreebies((prev) => prev.map((f) => (f.id === freebie.id ? next : f)))
    try {
      await updateDoc(doc(db, 'freebies', freebie.id), { active: next.active })
    } catch (error) {
      console.error('Toggle freebie error:', error)
      setFreebies((prev) => prev.map((f) => (f.id === freebie.id ? freebie : f)))
      setFreebieMessage('Could not change visibility. Please try again.')
    }
  }

  const handleDeleteFreebie = async (freebie: Freebie) => {
    if (!confirm(`Delete "${freebie.title}"? This cannot be undone.`)) return
    const previous = freebies
    setFreebies((prev) => prev.filter((f) => f.id !== freebie.id))
    try {
      await deleteDoc(doc(db, 'freebies', freebie.id))
      setFreebieMessage(`Deleted "${freebie.title}".`)
    } catch (error) {
      console.error('Delete freebie error:', error)
      setFreebies(previous)
      setFreebieMessage('Could not delete. Please try again.')
    }
  }

  // ── Submissions ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (activeView !== 'website' || websiteTab !== 'submissions' || demoMode) return
    const source = SUBMISSION_SOURCES.find((s) => s.id === submissionKind)
    if (!source) return
    let cancelled = false
    setSubmissionsLoading(true)
    setSubmissionMessage('')
    getDocs(collection(db, source.collection))
      .then((snap) => {
        if (cancelled) return
        const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
        // Newest first, tolerating both Firestore timestamps and ISO strings.
        rows.sort((a, b) => submissionDate(b) - submissionDate(a))
        setSubmissionRows(rows)
      })
      .catch((error) => {
        console.error('Load submissions error:', error)
        if (!cancelled) setSubmissionMessage('Could not load these submissions.')
      })
      .finally(() => !cancelled && setSubmissionsLoading(false))
    return () => {
      cancelled = true
    }
  }, [activeView, websiteTab, submissionKind, demoMode])

  /** Milliseconds for sorting, from whichever date field a collection uses. */
  function submissionDate(row: Record<string, unknown>): number {
    const candidates = [row.createdAt, row.subscribedAt, row.requestedAt, row.submittedAt]
    for (const value of candidates) {
      if (!value) continue
      const ts = value as { toMillis?: () => number }
      if (typeof ts.toMillis === 'function') return ts.toMillis()
      const parsed = new Date(String(value)).getTime()
      if (Number.isFinite(parsed)) return parsed
    }
    return 0
  }

  /** Human-readable date for display. */
  const submissionDateLabel = (row: Record<string, unknown>) => {
    const ms = submissionDate(row)
    return ms ? new Date(ms).toLocaleString() : ''
  }

  /** Download the currently shown submissions as a spreadsheet. */
  const handleExportSubmissions = () => {
    const source = SUBMISSION_SOURCES.find((s) => s.id === submissionKind)
    if (!source || !submissionRows.length) {
      setSubmissionMessage('Nothing to export.')
      return
    }
    // Union of keys across rows, so a field only some records carry is kept.
    const keys = [...new Set(submissionRows.flatMap((r) => Object.keys(r)))].filter((k) => k !== 'id')
    const cell = (value: unknown): string => {
      if (value === null || value === undefined) return ''
      const ts = value as { toDate?: () => Date }
      if (typeof ts.toDate === 'function') {
        try {
          return ts.toDate().toISOString().slice(0, 19).replace('T', ' ')
        } catch {
          return ''
        }
      }
      if (Array.isArray(value)) return value.map(String).join(' | ')
      if (typeof value === 'object') return JSON.stringify(value)
      return String(value)
    }
    const rows = [keys, ...submissionRows.map((r) => keys.map((k) => cell(r[k])))]
    const worksheet = XLSX.utils.aoa_to_sheet(rows)
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, source.label.slice(0, 31))
    const output = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' })
    const blob = new Blob([output], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `eduvate-${source.id}-${new Date().toISOString().slice(0, 10)}.xlsx`
    link.click()
    URL.revokeObjectURL(url)
    setSubmissionMessage(`Exported ${submissionRows.length} row${submissionRows.length === 1 ? '' : 's'}.`)
  }

  /** Export collected emails as CSV so they can go into a mailing list. */
  const handleExportSubscribers = async () => {
    try {
      const snap = await getDocs(collection(db, 'subscribers'))
      if (snap.empty) {
        setFreebieMessage('No subscribers yet.')
        return
      }
      const rows = [
        ['Email', 'Subscribed', 'Last download', 'Freebies'],
        ...snap.docs.map((d) => {
          const x = d.data() as {
            email?: string
            subscribedAt?: { toDate?: () => Date }
            lastDownloadAt?: { toDate?: () => Date }
            freebies?: string[]
          }
          const when = (t?: { toDate?: () => Date }) => {
            try {
              return t?.toDate?.()?.toISOString().slice(0, 10) ?? ''
            } catch {
              return ''
            }
          }
          return [
            x.email ?? '',
            when(x.subscribedAt),
            when(x.lastDownloadAt),
            (x.freebies ?? []).join(' | ')
          ]
        })
      ]
      const worksheet = XLSX.utils.aoa_to_sheet(rows)
      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Subscribers')
      const output = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' })
      const blob = new Blob([output], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `eduvate-subscribers-${new Date().toISOString().slice(0, 10)}.xlsx`
      link.click()
      URL.revokeObjectURL(url)
      setFreebieMessage(`Exported ${snap.size} subscriber${snap.size === 1 ? '' : 's'}.`)
    } catch (error) {
      console.error('Export subscribers error:', error)
      setFreebieMessage('Could not export subscribers.')
    }
  }

  /** Set the like count outright. Public hearts increment it via a function. */
  const handleSetPostLikes = async (post: BlogPost, likes: number) => {
    const safe = Math.max(0, Math.round(likes))
    const next = { ...post, likes: safe }
    setBlogPosts((prev) => prev.map((p) => (p.id === post.id ? next : p)))
    try {
      await updateDoc(doc(db, 'blog', post.id), { likes: safe })
    } catch (error) {
      console.error('Set likes error:', error)
      setBlogPosts((prev) => prev.map((p) => (p.id === post.id ? post : p)))
      setBlogMessage('Could not update likes. Please try again.')
    }
  }

  const handleLinkCatalogInventory = async () => {
    setIsLinkingCatalog(true)
    setCatalogLinkMessage('')
    try {
      const batch = writeBatch(db)
      const catalogUpdates = new Map<string, string>() // catalogId -> sku
      const inventoryUpdates = new Map<string, string>() // inventoryId -> sku
      const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)

      let linked = 0
      // Mirror the live inventory quantity onto each matched catalog doc's
      // `stock` so the storefront's in/out-of-stock state is always correct
      // (including 0 = out of stock). Match by SKU first, then by title.
      const stockUpdates = new Map<string, number>() // catalogId -> stock
      for (const c of catalogItems) {
        const cSku = (c.sku || '').trim()
        const match = inventory.find(
          (i) => (cSku && (i.sku || '').trim() === cSku) ||
                 i.title.trim().toLowerCase() === c.title.trim().toLowerCase()
        )
        if (!match) continue

        // Link SKUs for items that don't have one yet.
        if (!cSku) {
          let sku = (match.sku || '').trim()
          if (!sku) {
            sku = `EK-${slugify(c.title) || match.id}`
            inventoryUpdates.set(match.id, sku)
          }
          catalogUpdates.set(c.id, sku)
          linked += 1
        }

        // Mirror stock when the catalog doc is missing/out of sync.
        const qty = Math.max(0, Math.round(match.quantity ?? 0))
        if (c.stock !== qty) stockUpdates.set(c.id, qty)
      }

      catalogUpdates.forEach((sku, id) => batch.update(doc(db, 'catalog', id), { sku }))
      inventoryUpdates.forEach((sku, id) => batch.update(doc(db, 'inventory', id), { sku }))
      stockUpdates.forEach((stock, id) => batch.update(doc(db, 'catalog', id), { stock }))

      if (catalogUpdates.size > 0 || inventoryUpdates.size > 0 || stockUpdates.size > 0) {
        await batch.commit()
        setCatalogItems((prev) =>
          prev.map((c) => ({
            ...c,
            ...(catalogUpdates.has(c.id) ? { sku: catalogUpdates.get(c.id) } : {}),
            ...(stockUpdates.has(c.id) ? { stock: stockUpdates.get(c.id) } : {}),
          }))
        )
        setInventory((prev) =>
          prev.map((i) => (inventoryUpdates.has(i.id) ? { ...i, sku: inventoryUpdates.get(i.id) as string } : i))
        )
      }
      setCatalogLinkMessage(`Linked ${linked} product${linked === 1 ? '' : 's'}; synced stock for ${stockUpdates.size}.`)
    } catch (error) {
      console.error('Link catalog and inventory error:', error)
      setCatalogLinkMessage('Failed to link. Please try again.')
    } finally {
      setIsLinkingCatalog(false)
    }
  }

  const handleDeleteCatalogItem = async (itemId: string) => {
    const item = catalogItems.find((i) => i.id === itemId)
    if (!item) return

    setCatalogItems((prev) => prev.filter((i) => i.id !== itemId))

    try {
      await deleteDoc(doc(db, 'catalog', itemId))
    } catch (error) {
      console.error('Delete catalog item error:', error)
      setCatalogMessage('Item removed locally, but failed to sync deletion.')
    }
  }

  const filteredCatalogItems = useMemo(() => {
    const list = catalogItems.filter((item) => {
      const matchesSearch = !catalogSearch ||
        item.title.toLowerCase().includes(catalogSearch.toLowerCase()) ||
        item.publisher.toLowerCase().includes(catalogSearch.toLowerCase())
      const itemCategories = Array.isArray(item.category) ? item.category : [item.category]
      const matchesCategory = catalogCategoryFilter === 'All' || itemCategories.includes(catalogCategoryFilter)
      const matchesNew = !catalogNewOnly || isNewArrival(item)
      return matchesSearch && matchesCategory && matchesNew
    })
    // New arrivals read newest first; otherwise keep the existing order.
    return catalogNewOnly ? list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt)) : list
  }, [catalogItems, catalogSearch, catalogCategoryFilter, catalogNewOnly])

  const catalogNewCount = useMemo(() => catalogItems.filter((i) => isNewArrival(i)).length, [catalogItems])

  // One-tap "New" tag from the catalog list: sets an explicit override.
  const setCatalogItemNewArrival = async (item: CatalogItem, value: boolean | undefined) => {
    const previous = item.newArrival
    setCatalogItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, newArrival: value } : i)))
    try {
      await updateDoc(doc(db, 'catalog', item.id), { newArrival: value === undefined ? deleteField() : value })
    } catch (err) {
      console.error('Failed to update New tag', err)
      setCatalogItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, newArrival: previous } : i)))
      setCatalogMessage('Could not update the New tag. Please try again.')
    }
  }

  const inventoryTitles = useMemo(() =>
    [...new Set(inventory.map((i) => i.title).filter(Boolean))].sort(),
    [inventory]
  )
  const inventoryPublishers = useMemo(() =>
    [...new Set(inventory.map((i) => i.publisher).filter(Boolean))].sort(),
    [inventory]
  )
  const inventoryCategories = useMemo(() =>
    [...new Set(inventory.map((i) => i.category).filter(Boolean))].sort(),
    [inventory]
  )
  // Inventory items that are NOT yet represented in the catalog (matched by
  // shared SKU or by title). These are the only items offered in the "Add from
  // inventory" picker, so a book already in the catalog can't be added twice.
  // Deleting a catalog item makes its inventory item eligible again.
  const inventoryNotInCatalog = useMemo(() => {
    const catSkus = new Set(
      catalogItems.map((c) => (c.sku || '').trim().toLowerCase()).filter(Boolean)
    )
    const catTitles = new Set(
      catalogItems.map((c) => c.title.trim().toLowerCase()).filter(Boolean)
    )
    return inventory.filter((i) => {
      const sku = (i.sku || '').trim().toLowerCase()
      const title = i.title.trim().toLowerCase()
      const inCatalog = (sku && catSkus.has(sku)) || (title && catTitles.has(title))
      return !inCatalog
    })
  }, [inventory, catalogItems])

  const handleAddToCart = (itemId: string, qtyOverride?: number) => {
    const item = posInventory.find((stock) => stock.id === itemId)
    if (!item) return

    const quantity = Math.max(1, Math.round(qtyOverride ?? addQuantity))
    const existing = cartItems.find((cartItem) => cartItem.itemId === itemId)
    const currentQty = existing?.quantity ?? 0
    const available = item.quantity - currentQty

    if (available <= 0) {
      setEventMessage('No remaining stock available for this item.')
      return
    }

    if (quantity > available) {
      setEventMessage(`Only ${available} left for ${item.title}.`)
      return
    }

    setCartItems((current) => {
      if (!existing) {
        return [
          ...current,
          { itemId: item.id, title: item.title, price: item.sellingPrice, quantity }
        ]
      }
      return current.map((cartItem) =>
        cartItem.itemId === itemId
          ? { ...cartItem, quantity: cartItem.quantity + quantity }
          : cartItem
      )
    })

    setAddQuantity(1)
    setEventMessage(`${item.title} added to cart.`)
  }

  // POS scan-to-cart: a scanned/typed code is matched to a bound inventory item.
  // Since the same QR/ISBN is shared by all copies of the same book, a match
  // means "add one of this book", so we surface a confirmation before it hits the
  // cart. Actual stock is deducted when the sale is completed (handleRecordSale),
  // so adding to cart reserves one unit against remaining stock.
  const handlePosScan = (raw: string) => {
    const code = raw.trim().toLowerCase()
    if (!code) return
    const match = posInventory.find((i) => itemMatchesCode(i, raw))
    if (!match) {
      const elsewhere = posFair && inventory.find((i) => itemMatchesCode(i, raw))
      setEventMessage(elsewhere
        ? `${elsewhere.title} is not in ${posFair.name}'s book fair stock.`
        : `No bound book matches "${raw.trim()}". Bind it to an item in Inventory first.`)
      return
    }
    setPosScannerOpen(false)
    setScanCartConfirm(match)
  }

  // Confirm the scanned book → add one unit to the cart (respecting stock).
  const confirmScanToCart = () => {
    const item = scanCartConfirm
    setScanCartConfirm(null)
    if (!item) return
    handleAddToCart(item.id, 1)
  }

  const handleUpdateCartQuantity = (itemId: string, nextValue: number) => {
    const item = posInventory.find((stock) => stock.id === itemId)
    if (!item) return

    const quantity = Math.max(0, Math.round(nextValue))
    const clamped = Math.min(quantity, item.quantity)

    if (quantity > item.quantity) {
      setEventMessage(`Only ${item.quantity} available for ${item.title}.`)
    }

    setCartItems((current) => {
      if (clamped <= 0) {
        return current.filter((cartItem) => cartItem.itemId !== itemId)
      }
      return current.map((cartItem) =>
        cartItem.itemId === itemId ? { ...cartItem, quantity: clamped } : cartItem
      )
    })
  }

  const handleRemoveFromCart = (itemId: string) => {
    setCartItems((current) => current.filter((cartItem) => cartItem.itemId !== itemId))
  }

  const handleClearCart = () => {
    setCartItems([])
    setDiscount(0)
  }

  // ── localStorage backup helpers ──────────────────────────────
  const saveOrderBackupToLocal = (eventKey: string, orders: Order[], sales?: Sale[]) => {
    try {
      localStorage.setItem(`eduvate-orders-${eventKey}`, JSON.stringify(orders))
      if (sales) localStorage.setItem(`eduvate-sales-${eventKey}`, JSON.stringify(sales))
    } catch { /* quota exceeded - ignore */ }
  }

  const handleRecordSale = async () => {
    if (cashierTarget !== null && (!cashierTarget || selectedEventId !== cashierTarget)) return
    const isGeneralSale = selectedEventId === 'general'
    const eventRecord = events.find((event) => event.id === selectedEventId)
    if ((!eventRecord && !isGeneralSale) || cartItems.length === 0) return
    if (!isGeneralSale && eventRecord?.status !== 'active') return

    setIsSubmittingSale(true)
    // Checked against the source the sale draws from: the fair's own stock at
    // a book fair, main inventory everywhere else.
    const fair = posFair && posFair.id === eventRecord?.id ? posFair : null
    const stockMap = new Map(posInventory.map((item) => [item.id, item]))

    for (const cartItem of cartItems) {
      const stockItem = stockMap.get(cartItem.itemId)
      if (!stockItem || cartItem.quantity > stockItem.quantity) {
        setEventMessage(
          `Not enough stock for ${cartItem.title}. Please adjust the cart.`
        )
        setIsSubmittingSale(false)
        return
      }
    }

    const timestamp = new Date().toISOString()
    const feeMultiplier = paymentType === 'Card' ? 1.03 : 1
    
    // Calculate discount ratio to apply proportionally to each item
    const discountRatio = cartTotal > 0 ? (1 - (discountAmount / cartTotal)) : 1
    
    const salesToAdd: Sale[] = cartItems.map((cartItem) => {
      const itemSubtotal = cartItem.price * cartItem.quantity
      const itemAfterDiscount = itemSubtotal * discountRatio
      const itemTotal = Number((itemAfterDiscount * feeMultiplier).toFixed(2))
      const inventoryItem = inventory.find((item) => item.id === cartItem.itemId)
      
      return {
        // Random suffix, as for orders: two tills can sell the same book in
        // the same millisecond.
        id: `sale-${Date.now()}-${cartItem.itemId}-${Math.random().toString(36).slice(2, 7)}`,
        itemId: cartItem.itemId,
        title: cartItem.title,
        quantity: cartItem.quantity,
        paymentType,
        paymentMethod,
        total: itemTotal,
        timestamp,
        rrp: inventoryItem?.rrp ?? 0,
        sellingPrice: cartItem.price
      }
    })

    // Create Order record for this transaction
    const orderRecord: Order = {
      // Random suffix: several tills can check out in the same millisecond.
      id: `order-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      items: cartItems.map((cartItem) => ({
        itemId: cartItem.itemId,
        title: cartItem.title,
        price: cartItem.price,
        quantity: cartItem.quantity,
        lineTotal: Number((cartItem.price * cartItem.quantity).toFixed(2))
      })),
      subtotal: cartTotal,
      discount: discountAmount,
      discountType,
      discountValue: discount,
      convenienceFee: paymentType === 'Card' ? convenienceFee : 0,
      paymentType,
      paymentMethod,
      total: totalWithFee,
      timestamp,
      eventId: selectedEventId,
      ...(fair ? { stockEventId: fair.id } : {}),
      ...(user?.uid ? { soldBy: user.uid, soldByName: user.email ?? '' } : {})
    }

    const updatedSales = eventRecord ? [...salesToAdd, ...eventRecord.sales] : salesToAdd
    const updatedOrders = eventRecord ? [orderRecord, ...eventRecord.orders] : [orderRecord]
    // A book fair sale leaves main inventory alone: those copies already left
    // it when the admin moved them to the fair.
    const nextInventory = fair ? inventory : inventory.map((item) => {
      const cartItem = cartItems.find((entry) => entry.itemId === item.id)
      if (!cartItem) return item
      return {
        ...item,
        quantity: Math.max(0, item.quantity - cartItem.quantity)
      }
    })
    // Track only items whose quantity actually changed
    const changedInventoryItems = nextInventory.filter((item) => {
      const original = inventory.find((i) => i.id === item.id)
      return original && original.quantity !== item.quantity
    })

    // 1️⃣ Update local state immediately (optimistic)
    if (eventRecord) {
      setEvents((current) =>
        current.map((event) =>
          event.id === eventRecord.id
            ? {
                ...event,
                sales: updatedSales,
                orders: updatedOrders,
                ...(fair ? { stock: adjustStock(event.stock ?? {}, cartItems.map((c) => [c.itemId, -c.quantity])) } : {})
              }
            : event
        )
      )
    } else {
      setGeneralSales((current) => [...salesToAdd, ...current])
      setGeneralOrders((current) => [orderRecord, ...current])
    }

    setInventory(nextInventory)
    setCartItems([])
    setDiscount(0)

    // 2️⃣ Save order + TXT data to localStorage BEFORE cloud write
    const eventKey = eventRecord ? eventRecord.id : 'general'
    const eventName = eventRecord?.name ?? 'General Sales'
    saveOrderBackupToLocal(eventKey, updatedOrders, updatedSales)
    try {
      localStorage.setItem(`eduvate-txt-${eventKey}`, generateEventTxt(eventName, updatedOrders))
    } catch { /* ignore */ }

    // 3️⃣ Close modal & reset immediately - no waiting for Firebase
    setIsSubmittingSale(false)
    setShowConfirmSale(false)
    setEventMessage(`✅ Sale recorded (${salesToAdd.length} items). Syncing to cloud…`)

    // 4️⃣ Write to Firebase with retry (background - no await blocking UI)
    ;(async () => {
      const MAX_RETRIES = 2
      let writeSuccess = false

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
          // Batch 1: Save orders/sales
          const orderBatch = writeBatch(db)
          if (eventRecord) {
            // Append, never rewrite: other phones may be selling at this event
            // at the same moment, and writing back this phone's whole list
            // wiped whatever they had saved since it last loaded.
            const fields: unknown[] = ['sales', arrayUnion(...salesToAdd), 'orders', arrayUnion(orderRecord), '_live', true]
            if (fair) {
              // FieldPath, not a dotted string: an inventory id is not
              // guaranteed to be a safe single path segment.
              cartItems.forEach((c) => fields.push(new FieldPath('stock', c.itemId), increment(-c.quantity)))
            }
            orderBatch.update(doc(db, 'events', eventRecord.id), fields[0] as string, fields[1], ...fields.slice(2))
          } else {
            salesToAdd.forEach((sale) => {
              orderBatch.set(doc(db, 'generalSales', sale.id), { ...sale, _live: true })
            })
            orderBatch.set(doc(db, 'generalOrders', orderRecord.id), { ...orderRecord, _live: true })
          }
          await orderBatch.commit()
          writeSuccess = true
          break
        } catch (error) {
          console.error(`Order save error (attempt ${attempt}/${MAX_RETRIES}):`, error)
          if (attempt < MAX_RETRIES) {
            await new Promise((r) => setTimeout(r, 1500))
          }
        }
      }

      // Batch 2: Update inventory quantities separately, using atomic decrements
      // (increment) so a concurrent write (e.g. an online-order finalize) cannot
      // clobber the count.
      if (changedInventoryItems.length > 0) {
        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
          try {
            const invBatch = writeBatch(db)
            changedInventoryItems.forEach((item) => {
              const sold = cartItems.find((c) => c.itemId === item.id)?.quantity ?? 0
              invBatch.update(doc(db, 'inventory', item.id), { quantity: increment(-sold), _live: true })
            })
            await invBatch.commit()
            // Mirror the new counts onto the storefront catalog.
            await Promise.all(changedInventoryItems.map((item) => mirrorStockToCatalog(item)))
            break
          } catch (error) {
            console.error(`Inventory update error (attempt ${attempt}/${MAX_RETRIES}):`, error)
            if (attempt < MAX_RETRIES) {
              await new Promise((r) => setTimeout(r, 1500))
            } else {
              setEventMessage('⚠️ Orders saved but inventory failed to sync. Quantities may be stale in cloud.')
            }
          }
        }
      }

      // 5️⃣ Verify the save in Firebase
      let verified = false
      if (writeSuccess) {
        try {
          if (eventRecord) {
            const verifySnap = await getDoc(doc(db, 'events', eventRecord.id))
            const verifyData = verifySnap.data()
            verified = ((verifyData?.orders as Order[] | undefined) ?? []).some((o) => o.id === orderRecord.id)
          } else {
            const verifySnap = await getDoc(doc(db, 'generalOrders', orderRecord.id))
            verified = verifySnap.exists()
          }
        } catch {
          verified = false
        }
      }

      // 6️⃣ Update notification with final result
      if (verified) {
        setEventMessage(`✅ Sale confirmed & verified in cloud (${salesToAdd.length} items).`)
      } else if (writeSuccess) {
        setEventMessage('⚠️ Sale written but cloud verification failed. Data is saved locally. You can download a backup from Order History.')
      } else {
        setEventMessage('⚠️ Cloud sync failed after retries. Data is saved locally. You can download a backup from Order History.')
      }
    })()
  }

  // ── Event order lists: read-modify-write in a transaction ──
  // Admin edits (delete, edit, move) used to write back the admin's whole local
  // copy of an event's orders, wiping any sale another phone had saved since
  // the dashboard loaded. These read the current cloud copy instead and change
  // only the targeted entries; Firestore retries if a sale lands mid-edit.
  type EventLists = {
    orders: Order[]
    sales: Sale[]
    stock?: Record<string, number>
    removedOrderIds: string[]
    removedSaleIds: string[]
  }
  const updateEventInCloud = (
    eventId: string,
    change: (current: EventLists) => Partial<EventLists>,
    alsoWrite?: (tx: Parameters<Parameters<typeof runTransaction>[1]>[0]) => void
  ): Promise<EventLists> => {
    // Demo events aren't in Firestore; apply the change to local state only.
    if (demoMode) {
      const e = events.find((ev) => ev.id === eventId)
      const current: EventLists = {
        orders: e?.orders ?? [],
        sales: e?.sales ?? [],
        ...(e?.stock ? { stock: e.stock } : {}),
        removedOrderIds: e?.removedOrderIds ?? [],
        removedSaleIds: e?.removedSaleIds ?? []
      }
      return Promise.resolve({ ...current, ...change(current) })
    }
    return runTransaction(db, async (tx) => {
      const ref = doc(db, 'events', eventId)
      const snap = await tx.get(ref)
      const data = snap.data() ?? {}
      const current: EventLists = {
        orders: Array.isArray(data.orders) ? (data.orders as Order[]) : [],
        sales: Array.isArray(data.sales) ? (data.sales as Sale[]) : [],
        ...(data.stock ? { stock: normalizeStockMap(data.stock) } : {}),
        removedOrderIds: Array.isArray(data.removedOrderIds) ? data.removedOrderIds.map(String) : [],
        removedSaleIds: Array.isArray(data.removedSaleIds) ? data.removedSaleIds.map(String) : []
      }
      const next = change(current)
      alsoWrite?.(tx)
      tx.update(ref, { ...next, _live: true })
      return { ...current, ...next }
    })
  }

  // Bring local state, open modals and this phone's backup in line with what
  // the cloud now holds for an event (which may include other phones' sales).
  const applyEventLists = (eventId: string, lists: EventLists) => {
    const orders = [...lists.orders].sort(byNewestTimestamp)
    const sales = lists.sales
      .map((s) => normalizeSale(s as Partial<Sale>))
      .filter((s): s is Sale => Boolean(s))
      .sort(byNewestTimestamp)
    const patch = {
      orders,
      sales,
      removedOrderIds: lists.removedOrderIds,
      removedSaleIds: lists.removedSaleIds,
      ...(lists.stock ? { stock: lists.stock } : {})
    }
    setEvents((current) => current.map((e) => (e.id === eventId ? { ...e, ...patch } : e)))
    setViewingOrderHistory((v) => (v && v.id === eventId ? { ...v, ...patch } : v))
    setViewingEventTransactions((v) => (v && v.id === eventId ? { ...v, ...patch } : v))
    saveOrderBackupToLocal(eventId, orders, sales)
  }

  // ── Book fair stock transfers ──
  // delta > 0 moves copies from main inventory to the fair; delta < 0 returns
  // them. Both counts are read inside the transaction, so a sale another phone
  // makes meanwhile can't push either side negative or double-count a return.
  // Resolves to an error message, or null on success.
  const transferFairStock = async (eventId: string, itemId: string, delta: number): Promise<string | null> => {
    const qty = Math.round(delta)
    if (!qty) return null
    const item = inventory.find((i) => i.id === itemId)
    if (!item) return 'That item is no longer in inventory.'
    try {
      const result = await runTransaction(db, async (tx) => {
        const invRef = doc(db, 'inventory', itemId)
        const eventRef = doc(db, 'events', eventId)
        const [invSnap, eventSnap] = await Promise.all([tx.get(invRef), tx.get(eventRef)])
        if (!invSnap.exists() || !eventSnap.exists()) throw new Error('missing')
        const mainQty = Number(invSnap.data().quantity ?? 0)
        const fairQty = Number(normalizeStockMap(eventSnap.data().stock)[itemId] ?? 0)
        if (qty > 0 && qty > mainQty) return { error: `Only ${mainQty} of ${item.title} left in main inventory.` }
        if (qty < 0 && -qty > fairQty) return { error: `Only ${Math.max(0, fairQty)} of ${item.title} at the fair to return.` }
        tx.update(invRef, { quantity: increment(-qty), _live: true })
        tx.update(eventRef, new FieldPath('stock', itemId), increment(qty), '_live', true)
        return { mainQty: mainQty - qty, fairQty: fairQty + qty }
      })
      if ('error' in result) return result.error ?? 'Transfer refused.'
      setInventory((current) => current.map((i) => (i.id === itemId ? { ...i, quantity: result.mainQty } : i)))
      setEvents((current) => current.map((e) => (e.id === eventId ? { ...e, stock: { ...(e.stock ?? {}), [itemId]: result.fairQty } } : e)))
      void mirrorStockToCatalog(item, result.mainQty)
      return null
    } catch (error) {
      console.error('Book fair transfer error:', error)
      return 'Could not move the stock. Check the connection and try again.'
    }
  }

  // Send every unsold copy at a fair back to main inventory. One transaction
  // (max 500 writes): a fair of up to ~240 titles, far beyond a real one.
  // endFair also removes the stock map, so the event stops being a book fair
  // (used when it closes): otherwise reopening it later would leave its POS
  // listing only the fair's titles, all at 0.
  const returnAllFairStock = async (eventId: string, endFair = false): Promise<string | null> => {
    try {
      const returned = await runTransaction(db, async (tx) => {
        const eventRef = doc(db, 'events', eventId)
        const eventSnap = await tx.get(eventRef)
        const stock = normalizeStockMap(eventSnap.data()?.stock)
        const back = Object.entries(stock).filter(([id, q]) => q > 0 && inventory.some((i) => i.id === id))
        if (back.length > 240) throw new Error('too many titles for one transaction')
        // Read the true main counts (all reads before any write) so the local
        // copy and the storefront mirror reflect other tills' sales too.
        const mainSnaps = await Promise.all(back.map(([id]) => tx.get(doc(db, 'inventory', id))))
        back.forEach(([id, q]) => tx.update(doc(db, 'inventory', id), { quantity: increment(q), _live: true }))
        const cleared = { ...stock }
        back.forEach(([id]) => { cleared[id] = 0 })
        tx.update(eventRef, { stock: endFair ? deleteField() : cleared, _live: true })
        const newMain = new Map(back.map(([id, q], i) => [id, Number(mainSnaps[i].data()?.quantity ?? 0) + q]))
        return { newMain, cleared }
      })
      const nextInventory = inventory.map((i) => (returned.newMain.has(i.id) ? { ...i, quantity: returned.newMain.get(i.id) as number } : i))
      setInventory(nextInventory)
      setEvents((current) => current.map((e) => {
        if (e.id !== eventId) return e
        if (!endFair) return { ...e, stock: returned.cleared }
        const { stock: _ended, ...rest } = e
        void _ended
        return rest
      }))
      nextInventory.filter((i) => returned.newMain.has(i.id)).forEach((i) => void mirrorStockToCatalog(i, i.quantity))
      return null
    } catch (error) {
      console.error('Book fair return-all error:', error)
      return 'Could not return the stock. Check the connection and try again.'
    }
  }

  const fairCopiesOnHand = (event?: EventRecord | null) =>
    hasEventStock(event) ? Object.values(event.stock).reduce((sum, q) => sum + Math.max(0, q), 0) : 0

  // Closing or deleting a fair with copies still there offers to bring them
  // home first, so they don't sit stranded outside main inventory. Resolves
  // false when the admin cancels.
  const offerReturnBeforeClosing = async (event: EventRecord, action: string): Promise<boolean> => {
    if (!hasEventStock(event) || demoMode) return true
    const onHand = fairCopiesOnHand(event)
    // Nothing left to bring home: just end the fair so a reopened event sells
    // from main inventory again.
    if (!onHand) return (await returnAllFairStock(event.id, true)) === null
    if (confirm(`${event.name} still holds ${onHand} unsold cop${onHand === 1 ? 'y' : 'ies'} of book fair stock.\n\nOK: return them to main inventory, then ${action}.\nCancel: stop and decide later.`)) {
      const error = await returnAllFairStock(event.id, true)
      if (error) {
        setEventMessage(`⚠️ ${error}`)
        return false
      }
      return true
    }
    return false
  }

  const handleDeleteOrder = async (order: Order) => {
    // Copies sold from a book fair's own stock go back to that fair, not to
    // main inventory, as long as the fair still exists.
    // Once the fair has closed (and so ended), the copies come home to main.
    const fairEvent = order.stockEventId
      ? events.find((e) => e.id === order.stockEventId && hasEventStock(e) && e.status === 'active')
      : undefined
    const restoreTo = fairEvent ? `${fairEvent.name}'s book fair stock` : 'inventory'
    if (!confirm(`Delete this order from ${new Date(order.timestamp).toLocaleString()}? Its copies go back into ${restoreTo} and its sales records are removed. Continue?`)) return

    // Per-item add-back delta so the cloud write can use atomic increment().
    const restoreDeltas = new Map<string, number>() // inventoryId -> qty to add back
    for (const oi of order.items) {
      if (fairEvent || inventory.some((i) => i.id === oi.itemId)) {
        restoreDeltas.set(oi.itemId, (restoreDeltas.get(oi.itemId) ?? 0) + oi.quantity)
      }
    }
    const fairDeltas: [string, number][] = fairEvent ? Array.from(restoreDeltas.entries()) : []
    const restoreMainInventory = () => {
      if (fairEvent) return
      const restoredInventory = inventory.map((item) =>
        restoreDeltas.has(item.id) ? { ...item, quantity: item.quantity + (restoreDeltas.get(item.id) as number) } : item
      )
      setInventory(restoredInventory)
      // Mirror the restored counts onto the storefront catalog.
      void Promise.all(
        restoredInventory
          .filter((it) => restoreDeltas.has(it.id))
          .map((it) => mirrorStockToCatalog(it, it.quantity))
      )
    }

    const isGeneralOrder = order.eventId === 'general'
    if (isGeneralOrder) {
      restoreMainInventory()
      if (fairEvent) {
        setEvents((current) => current.map((e) => (e.id === fairEvent.id ? { ...e, stock: adjustStock(e.stock ?? {}, fairDeltas) } : e)))
      }
      // Remove order
      const updatedGeneralOrders = generalOrders.filter((o) => o.id !== order.id)
      setGeneralOrders(updatedGeneralOrders)
      // Remove matching sales (same timestamp)
      const salesToRemove = generalSales.filter((s) => s.timestamp === order.timestamp)
      setGeneralSales((current) => current.filter((s) => s.timestamp !== order.timestamp))
      // Update localStorage backup
      saveOrderBackupToLocal('general', updatedGeneralOrders)
      try {
        const batch = writeBatch(db)
        batch.delete(doc(db, 'generalOrders', order.id))
        salesToRemove.forEach((sale) => {
          batch.delete(doc(db, 'generalSales', sale.id))
        })
        if (fairEvent) {
          fairDeltas.forEach(([id, qty]) => batch.update(doc(db, 'events', fairEvent.id), new FieldPath('stock', id), increment(qty)))
        } else {
          restoreDeltas.forEach((qty, id) => {
            batch.update(doc(db, 'inventory', id), { quantity: increment(qty), _live: true })
          })
        }
        await batch.commit()
      } catch (error) {
        console.error('Delete order error:', error)
      }
    } else {
      if (!events.some((e) => e.id === order.eventId)) return
      const fairIsThisEvent = fairEvent?.id === order.eventId
      try {
        const lists = await updateEventInCloud(
          order.eventId,
          (cur) => {
            // Sales link to their order by timestamp, as everywhere else.
            const goneSales = cur.sales.filter((s) => s.timestamp === order.timestamp)
            return {
              orders: cur.orders.filter((o) => o.id !== order.id),
              sales: cur.sales.filter((s) => s.timestamp !== order.timestamp),
              removedOrderIds: Array.from(new Set([...cur.removedOrderIds, order.id])),
              removedSaleIds: Array.from(new Set([...cur.removedSaleIds, ...goneSales.map((s) => s.id)])),
              ...(fairIsThisEvent && cur.stock ? { stock: adjustStock(cur.stock, fairDeltas) } : {})
            }
          },
          (tx) => {
            if (fairEvent && !fairIsThisEvent) {
              // Order was moved here from the fair: its copies go back there.
              fairDeltas.forEach(([id, qty]) => tx.update(doc(db, 'events', fairEvent.id), new FieldPath('stock', id), increment(qty)))
            } else if (!fairEvent) {
              restoreDeltas.forEach((qty, id) => tx.update(doc(db, 'inventory', id), { quantity: increment(qty), _live: true }))
            }
          }
        )
        applyEventLists(order.eventId, lists)
        restoreMainInventory()
        if (fairEvent && !fairIsThisEvent) {
          setEvents((current) => current.map((e) => (e.id === fairEvent.id ? { ...e, stock: adjustStock(e.stock ?? {}, fairDeltas) } : e)))
        }
      } catch (error) {
        console.error('Delete order error:', error)
        setEventMessage('⚠️ Could not delete the order. Nothing was changed. Check the connection and try again.')
      }
    }
  }

  const localDateKey = (iso: string) => {
    const d = new Date(iso)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  // Re-files POS orders rung up under the wrong group, e.g. an event sale saved
  // to General Sales. Inventory is untouched: the stock left the shelf either
  // way, only the ledger it is recorded in changes. Sales follow their order by
  // timestamp, the same link delete relies on; extraSales carries sales that
  // have no order of their own.
  const moveOrders = async (fromId: string, toId: string, ordersToMove: Order[], extraSales: Sale[] = []) => {
    if (fromId === toId || (ordersToMove.length === 0 && extraSales.length === 0)) return false
    const source = fromId === 'general' ? null : events.find((e) => e.id === fromId)
    const target = toId === 'general' ? null : events.find((e) => e.id === toId)
    if ((fromId !== 'general' && !source) || (toId !== 'general' && !target)) return false

    const sourceOrders = source ? source.orders : generalOrders
    const sourceSales = source ? source.sales : generalSales
    const movingOrderIds = new Set(ordersToMove.map((o) => o.id))
    const movingStamps = new Set(ordersToMove.map((o) => o.timestamp))
    const extraSaleIds = new Set(extraSales.map((s) => s.id))
    const movingSales = sourceSales.filter((s) => movingStamps.has(s.timestamp) || extraSaleIds.has(s.id))
    const movingSaleIds = new Set(movingSales.map((s) => s.id))
    // Orders read from generalOrders carry the _live flag; it belongs on the
    // document, not on an entry inside an event's orders array.
    const movedOrders = ordersToMove.map((o) => {
      const { _live, ...rest } = o as Order & { _live?: boolean }
      void _live
      return { ...rest, eventId: toId }
    })
    const remainingOrders = sourceOrders.filter((o) => !movingOrderIds.has(o.id))
    const remainingSales = sourceSales.filter((s) => !movingSaleIds.has(s.id))
    const targetOrders = [...movedOrders, ...(target ? target.orders : generalOrders)].sort(byNewestTimestamp)
    const targetSales = [...movingSales, ...(target ? target.sales : generalSales)].sort(byNewestTimestamp)

    // The destination is written first, so a failure part-way leaves a
    // duplicate to delete rather than a sale missing from both groups. Event
    // lists change inside transactions against the cloud copy, so sales other
    // phones are taking at either event right now are kept.
    let targetLists: EventLists | null = null
    let sourceLists: EventLists | null = null
    try {
      if (target) {
        targetLists = await updateEventInCloud(target.id, (cur) => {
          const haveOrders = new Set(cur.orders.map((o) => o.id))
          const haveSales = new Set(cur.sales.map((s) => s.id))
          return {
            orders: [...cur.orders, ...movedOrders.filter((o) => !haveOrders.has(o.id))],
            sales: [...cur.sales, ...movingSales.filter((s) => !haveSales.has(s.id))]
          }
        })
      } else {
        const ops: ((b: ReturnType<typeof writeBatch>) => void)[] = []
        movedOrders.forEach((o) => ops.push((b) => b.set(doc(db, 'generalOrders', o.id), { ...o, _live: true })))
        movingSales.forEach((s) => ops.push((b) => b.set(doc(db, 'generalSales', s.id), { ...s, _live: true })))
        for (let i = 0; i < ops.length; i += 450) {
          const batch = writeBatch(db)
          ops.slice(i, i + 450).forEach((op) => op(batch))
          await batch.commit()
        }
      }
      if (source) {
        sourceLists = await updateEventInCloud(source.id, (cur) => ({
          orders: cur.orders.filter((o) => !movingOrderIds.has(o.id)),
          sales: cur.sales.filter((s) => !movingSaleIds.has(s.id)),
          // Recorded so a phone's stale backup can't put them back here.
          removedOrderIds: Array.from(new Set([...cur.removedOrderIds, ...movingOrderIds])),
          removedSaleIds: Array.from(new Set([...cur.removedSaleIds, ...movingSaleIds]))
        }))
      } else {
        const ops: ((b: ReturnType<typeof writeBatch>) => void)[] = []
        ordersToMove.forEach((o) => ops.push((b) => b.delete(doc(db, 'generalOrders', o.id))))
        movingSales.forEach((s) => ops.push((b) => b.delete(doc(db, 'generalSales', s.id))))
        for (let i = 0; i < ops.length; i += 450) {
          const batch = writeBatch(db)
          ops.slice(i, i + 450).forEach((op) => op(batch))
          await batch.commit()
        }
      }
    } catch (error) {
      console.error('Move order error:', error)
      setEventMessage('⚠️ Move failed part-way. Reload and check both groups before retrying.')
      return false
    }

    // Local state and backups only change once the cloud has the move.
    if (sourceLists && source) {
      applyEventLists(source.id, sourceLists)
    } else {
      setGeneralOrders(remainingOrders)
      setGeneralSales(remainingSales)
      saveOrderBackupToLocal('general', remainingOrders)
      setViewingOrderHistory((v) => (v && v.id === 'general' ? { ...v, orders: remainingOrders, sales: remainingSales } : v))
      setViewingEventTransactions((v) => (v && v.id === 'general' ? { ...v, orders: remainingOrders, sales: remainingSales } : v))
    }
    if (targetLists && target) {
      applyEventLists(target.id, targetLists)
    } else {
      setGeneralOrders(targetOrders)
      setGeneralSales(targetSales)
      saveOrderBackupToLocal('general', targetOrders)
    }
    const targetName = target?.name ?? 'General Sales'
    const movedTotal = ordersToMove.reduce((sum, o) => sum + o.total, 0)
    setEventMessage(`✅ Moved ${ordersToMove.length} order${ordersToMove.length !== 1 ? 's' : ''} ($${formatNumber(movedTotal)}) to ${targetName}.`)
    return true
  }

  // Orders and sales the open move request covers, resolved against live state
  // so a by-date move always sees what the source holds right now.
  const moveSelection = (() => {
    if (!moveRequest) return { orders: [] as Order[], strays: [] as Sale[] }
    if (!moveRequest.byDate) return { orders: moveRequest.orders, strays: [] as Sale[] }
    if (!moveDate) return { orders: [] as Order[], strays: [] as Sale[] }
    const source = moveRequest.fromId === 'general' ? null : events.find((e) => e.id === moveRequest.fromId)
    const orders = (source ? source.orders : generalOrders).filter((o) => localDateKey(o.timestamp) === moveDate)
    const stamps = new Set(orders.map((o) => o.timestamp))
    const strays = (source ? source.sales : generalSales).filter(
      (s) => localDateKey(s.timestamp) === moveDate && !stamps.has(s.timestamp)
    )
    return { orders, strays }
  })()

  const openMoveOrders = (fromId: string, orders: Order[], byDate: boolean) => {
    setMoveRequest({ fromId, orders, byDate })
    setMoveTargetId('')
    setMoveDate(byDate && orders[0] ? localDateKey(orders[0].timestamp) : '')
  }

  const handleConfirmMove = async () => {
    if (!moveRequest || !moveTargetId || isMovingOrders) return
    setIsMovingOrders(true)
    const moved = await moveOrders(moveRequest.fromId, moveTargetId, moveSelection.orders, moveSelection.strays)
    setIsMovingOrders(false)
    if (moved) setMoveRequest(null)
  }

  const handleSaveEditOrder = async () => {
    if (!editingOrder) return
    const updatedOrder: Order = {
      ...editingOrder,
      items: editOrderItems,
      subtotal: editOrderItems.reduce((sum, item) => sum + item.lineTotal, 0),
      paymentType: editOrderPaymentType,
      ...(editOrderMethod === 'Transfer' ? {} : { paymentMethod: editOrderMethod }),
      total: (() => {
        const sub = editOrderItems.reduce((sum, item) => sum + item.lineTotal, 0)
        const discAmt = editingOrder.discountType === 'percentage'
          ? sub * (editingOrder.discountValue / 100)
          : Math.min(sub, editingOrder.discountValue)
        const afterDiscount = sub - discAmt
        const fee = editOrderPaymentType === 'Card' ? afterDiscount * 0.03 : 0
        return Number((afterDiscount + fee).toFixed(2))
      })(),
      discount: (() => {
        const sub = editOrderItems.reduce((sum, item) => sum + item.lineTotal, 0)
        // An amount discount can't exceed what's left once items are removed,
        // or the edited order would total less than zero.
        return editingOrder.discountType === 'percentage'
          ? Number((sub * (editingOrder.discountValue / 100)).toFixed(2))
          : Math.min(sub, editingOrder.discountValue)
      })(),
      convenienceFee: (() => {
        const sub = editOrderItems.reduce((sum, item) => sum + item.lineTotal, 0)
        const discAmt = editingOrder.discountType === 'percentage'
          ? sub * (editingOrder.discountValue / 100)
          : Math.min(sub, editingOrder.discountValue)
        const afterDiscount = sub - discAmt
        return editOrderPaymentType === 'Card' ? Number((afterDiscount * 0.03).toFixed(2)) : 0
      })()
    }

    const isGeneralOrder = updatedOrder.eventId === 'general'
    if (isGeneralOrder) {
      const updatedGeneralOrders = generalOrders.map((o) => o.id === updatedOrder.id ? updatedOrder : o)
      setGeneralOrders(updatedGeneralOrders)
      // Update localStorage backup
      saveOrderBackupToLocal('general', updatedGeneralOrders)
      try {
        await updateDoc(doc(db, 'generalOrders', updatedOrder.id), { ...updatedOrder, _live: true })
      } catch (error) {
        console.error('Edit order error:', error)
      }
    } else {
      if (!events.some((e) => e.id === updatedOrder.eventId)) return
      try {
        const lists = await updateEventInCloud(updatedOrder.eventId, (cur) => ({
          orders: cur.orders.map((o) => (o.id === updatedOrder.id ? updatedOrder : o))
        }))
        applyEventLists(updatedOrder.eventId, lists)
      } catch (error) {
        console.error('Edit order error:', error)
        setEventMessage('⚠️ Could not save the order edit. Check the connection and try again.')
        return
      }
    }
    setEditingOrder(null)
    setEditOrderItems([])
  }

  const openEditOrder = (order: Order) => {
    setEditingOrder(order)
    setEditOrderItems(order.items.map((item) => ({ ...item })))
    setEditOrderMethod(paymentChoiceOf(order))
  }

  const renderHome = () => (
    <div className="space-y-8">
      <section className="fade-up relative overflow-hidden rounded-3xl bg-gradient-to-br from-purple-50 via-blue-50 to-emerald-50 p-8 shadow-xl border border-primary/10">
        <div className="absolute -right-16 -top-16 h-64 w-64 rounded-full bg-gradient-to-br from-primary/30 to-accentThree/20 blur-3xl animate-pulse" />
        <div className="absolute -left-14 bottom-0 h-56 w-56 rounded-full bg-gradient-to-tr from-secondary/25 to-primary/20 blur-3xl animate-pulse" style={{ animationDelay: '1s' }} />
        <div className="relative z-10 flex flex-wrap items-center justify-between gap-6">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full bg-gradient-to-r from-primary/20 to-secondary/20 px-4 py-2 mb-3 border border-primary/10">
              <span className="h-2 w-2 rounded-full bg-green-500 animate-pulse" />
              <span className="text-xs font-bold uppercase tracking-wider text-primaryDark">Live Dashboard</span>
            </div>
            <h2 className="font-display text-3xl gradient-text">Daily Pulse</h2>
            <p className="mt-3 text-sm text-muted max-w-xl">
              Real-time snapshot of sales momentum, inventory health, and top performing events.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setPulseVisible((v) => !v)}
              aria-pressed={pulseVisible}
              className="inline-flex items-center gap-2 rounded-2xl bg-white/90 backdrop-blur px-4 py-3 shadow-soft border border-primary/10 text-sm font-bold text-primaryDark transition hover:bg-white hover:-translate-y-0.5"
              title={pulseVisible ? 'Hide the figures' : 'Show the figures'}
            >
              {pulseVisible ? (
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
              ) : (
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
              )}
              {pulseVisible ? 'Hide figures' : 'Show figures'}
            </button>
            <div className="rounded-2xl bg-white/90 backdrop-blur px-5 py-3 shadow-soft border border-primary/10">
              <p className="text-xs font-semibold text-muted">Last updated</p>
              <p className="text-sm font-bold text-primaryDark">Moments ago</p>
            </div>
          </div>
        </div>
        <div className="relative z-10 mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {summaryCards.map((card, index) => (
            <div
              key={card.label}
              className="home-card group relative overflow-hidden rounded-2xl bg-white/90 backdrop-blur-sm p-6 shadow-xl border border-primary/5 hover:shadow-2xl hover:-translate-y-1 transition-all duration-300"
              style={{ animationDelay: `${index * 80}ms` }}
            >
              <div className="absolute inset-0 bg-gradient-to-br from-primary/5 to-secondary/5 opacity-0 group-hover:opacity-100 transition-opacity duration-300" />
              <div className="relative z-10">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">{card.label}</p>
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-primary/15 to-secondary/15 text-primaryDark" aria-hidden="true">
                    <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
                      {card.icon === 'sales' && <path strokeLinecap="round" strokeLinejoin="round" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8V6m0 10v2m0-10c1.11 0 2.08.402 2.599 1M12 16c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />}
                      {card.icon === 'stock' && <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />}
                      {card.icon === 'events' && <path strokeLinecap="round" strokeLinejoin="round" d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6" />}
                      {card.icon === 'catalog' && <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5s3.332.477 4.5 1.253v13C19.832 18.477 18.246 18 16.5 18s-3.332.477-4.5 1.253" />}
                      {card.icon === 'orders' && <path strokeLinecap="round" strokeLinejoin="round" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" />}
                    </svg>
                  </span>
                </div>
                <h2 className="mt-4 font-display text-2xl sm:text-3xl xl:text-[1.75rem] 2xl:text-4xl gradient-text leading-tight break-words">
                  {pulseVisible ? (
                    <>
                      {'prefix' in card ? card.prefix : ''}
                      {'prefix' in card && card.prefix === '$'
                        ? card.value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                        : formatNumber(card.value)}
                    </>
                  ) : (
                    <span className="tracking-widest text-muted/70" aria-label="Hidden">••••</span>
                  )}
                </h2>
                <p className="mt-3 text-xs text-muted flex items-center gap-2">
                  <span className="h-1 w-1 rounded-full bg-primary" />
                  {card.note}
                </p>
              </div>
            </div>
          ))}
        </div>

        {/* Revenue breakdown: the headline "Total Sales" is product revenue (net).
            These are the passthroughs we collect but don't keep, shown separately
            so the numbers are transparent and reconcile to what was charged. */}
        {pulseVisible && (
          <div className="relative z-10 mt-5 rounded-2xl bg-white/80 backdrop-blur-sm p-5 shadow-soft border border-primary/10">
            <p className="text-xs font-bold uppercase tracking-wider text-muted">Revenue breakdown</p>
            <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
              <span className="font-semibold text-primaryDark">
                Product revenue (net): <span className="gradient-text font-bold">${revenueBreakdown.productNet.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
              </span>
              <span className="text-muted">+ Shipping collected: <strong className="text-ink">${revenueBreakdown.shipping.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></span>
              <span className="text-muted">+ Sales tax collected: <strong className="text-ink">${revenueBreakdown.tax.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></span>
              <span className="text-muted">+ Card fees collected: <strong className="text-ink">${revenueBreakdown.cardFees.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></span>
              <span className="ml-auto rounded-full bg-primary/10 px-4 py-1.5 font-bold text-primaryDark">
                Total collected: ${revenueBreakdown.collected.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
            </div>
            <p className="mt-2 text-[11px] text-muted">Tax and shipping are passthroughs (remitted / cover postage); card fees offset processing. They aren&apos;t product earnings, so they&apos;re excluded from the headline figure.</p>
          </div>
        )}
      </section>

      <section className="grid gap-6 lg:grid-cols-[1.2fr_0.8fr]">
        <div className="fade-up panel-card rounded-3xl bg-gradient-to-br from-white to-primary/5 p-6 shadow-xl border border-primary/10" style={{ animationDelay: '100ms' }}>
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-display text-xl gradient-text">Weekly Sales Trend</h3>
            <span className="text-xs font-semibold text-muted bg-primary/10 px-3 py-1 rounded-full">Last 7 days</span>
          </div>
          {salesTrend.labels.length ? (
            <>
              <div className="flex items-end gap-2 mt-1 mb-4">
                <span className="text-3xl font-bold gradient-text">${formatNumber(salesTrend.values.reduce((a, b) => a + b, 0))}</span>
                <span className="text-xs text-muted pb-1">total this week</span>
              </div>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={salesTrend.labels.map((label, i) => ({ day: label, sales: salesTrend.values[i] ?? 0 }))} margin={{ top: 5, right: 10, left: -10, bottom: 0 }}>
                    <defs>
                      <linearGradient id="salesGradient" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#7c3aed" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="#7c3aed" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
                    <XAxis dataKey="day" tick={{ fontSize: 12, fill: '#6b7280' }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 12, fill: '#6b7280' }} axisLine={false} tickLine={false} tickFormatter={(v) => `$${v}`} />
                    <Tooltip
                      contentStyle={{ borderRadius: '16px', border: '1px solid #e5e7eb', boxShadow: '0 10px 40px rgba(0,0,0,0.1)', fontSize: '13px' }}
                      formatter={(value: any) => [`$${formatNumber(Number(value))}`, 'Sales']}
                    />
                    <Area type="monotone" dataKey="sales" stroke="#7c3aed" strokeWidth={3} fill="url(#salesGradient)" dot={{ r: 5, fill: '#7c3aed', strokeWidth: 2, stroke: '#fff' }} activeDot={{ r: 7, fill: '#5b21b6', stroke: '#fff', strokeWidth: 3 }} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <svg className="h-12 w-12 mb-3 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 3v18h18M7 15l4-4 3 3 5-6" />
              </svg>
              <p className="text-sm text-muted">No sales data yet. Record a sale to see trends.</p>
            </div>
          )}
        </div>

        <div className="grid gap-6">
          <div className="fade-up panel-card rounded-3xl bg-gradient-to-br from-white to-secondary/5 p-6 shadow-xl border border-secondary/10" style={{ animationDelay: '150ms' }}>
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-display text-xl gradient-text">Category Mix</h3>
              <span className="text-xs font-semibold text-muted bg-secondary/10 px-3 py-1 rounded-full">Current inventory</span>
            </div>
            {categoryMix.labels.some((_, i) => categoryMix.values[i] > 0) ? (
              <div className="h-52 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={categoryMix.labels.map((label, i) => ({ name: label, value: categoryMix.values[i] ?? 0 })).filter(d => d.value > 0)}
                      cx="50%" cy="50%"
                      innerRadius={45} outerRadius={75}
                      paddingAngle={4}
                      dataKey="value"
                      stroke="none"
                    >
                      {categoryMix.labels.map((_, i) => (
                        <Cell key={i} fill={['#7c3aed', '#ec4899', '#10b981', '#f59e0b', '#3b82f6', '#8b5cf6', '#06b6d4', '#f43e5e'][i % 8]} />
                      ))}
                    </Pie>
                    <Tooltip contentStyle={{ borderRadius: '12px', border: '1px solid #e5e7eb', boxShadow: '0 8px 30px rgba(0,0,0,0.08)', fontSize: '13px' }} formatter={(value: any) => [`${formatNumber(Number(value))} items`, '']} />
                    <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: '12px', fontWeight: 500 }} />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <svg className="h-12 w-12 mb-3 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
                </svg>
                <p className="text-sm text-muted">No inventory data yet.</p>
              </div>
            )}
          </div>

          <div className="fade-up panel-card rounded-3xl bg-gradient-to-br from-white to-primary/5 p-6 shadow-xl border border-primary/10" style={{ animationDelay: '200ms' }}>
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-display text-xl gradient-text">Best Sellers</h3>
              <span className="text-xs font-semibold text-muted bg-primary/10 px-3 py-1 rounded-full">Across all events</span>
            </div>
            {bestSellers.length ? (
              <div className="h-52 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={bestSellers.map((item) => ({ name: item.title.length > 18 ? item.title.slice(0, 18) + '…' : item.title, qty: item.quantity, revenue: item.revenue, fullName: item.title }))}
                    layout="vertical"
                    margin={{ top: 5, right: 15, left: 5, bottom: 5 }}
                  >
                    <defs>
                      <linearGradient id="bestSellerGradient" x1="0" y1="0" x2="1" y2="0">
                        <stop offset="0%" stopColor="#7c3aed" />
                        <stop offset="100%" stopColor="#ec4899" />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" horizontal={false} />
                    <XAxis type="number" tick={{ fontSize: 11, fill: '#6b7280' }} axisLine={false} tickLine={false} />
                    <YAxis dataKey="name" type="category" tick={{ fontSize: 11, fill: '#6b7280' }} axisLine={false} tickLine={false} width={110} />
                    <Tooltip
                      contentStyle={{ borderRadius: '12px', border: '1px solid #e5e7eb', boxShadow: '0 8px 30px rgba(0,0,0,0.08)', fontSize: '13px' }}
                      formatter={(value: any, name: any) => [name === 'qty' ? `${Number(value)} sold` : `$${formatNumber(Number(value))}`, name === 'qty' ? 'Quantity' : 'Revenue']}
                    />
                    <Bar dataKey="qty" fill="url(#bestSellerGradient)" radius={[0, 8, 8, 0]} barSize={16} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <svg className="h-12 w-12 mb-3 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 21h8m-4-4v4m7-17H5v5a7 7 0 0014 0V4zM5 8H3a2 2 0 002 2m14-2h2a2 2 0 01-2 2" />
                </svg>
                <p className="text-sm text-muted">No sales yet. Record a sale to see top items.</p>
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="grid gap-6 lg:grid-cols-2">
        <div className="fade-up panel-card rounded-3xl bg-gradient-to-br from-white to-accentThree/5 p-6 shadow-xl border border-accentThree/10" style={{ animationDelay: '250ms' }}>
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-accentThree/20 to-primary/20 text-primaryDark"><svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6M15 19V9M4 21h16M12 21V5" /></svg></span>
              <h3 className="font-display text-xl gradient-text">Event Revenue</h3>
            </div>
            <span className="text-xs font-semibold text-muted bg-accentThree/10 px-3 py-1 rounded-full">Top events</span>
          </div>
          {eventRevenue.length ? (
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={eventRevenue} margin={{ top: 5, right: 10, left: -10, bottom: 5 }}>
                  <defs>
                    <linearGradient id="revenueBarGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#3b82f6" />
                      <stop offset="100%" stopColor="#7c3aed" />
                    </linearGradient>
                    <linearGradient id="profitBarGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#10b981" />
                      <stop offset="100%" stopColor="#059669" />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
                  <XAxis dataKey="name" tick={{ fontSize: 10, fill: '#6b7280' }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} axisLine={false} tickLine={false} tickFormatter={(v) => `$${v}`} />
                  <Tooltip
                    contentStyle={{ borderRadius: '12px', border: '1px solid #e5e7eb', boxShadow: '0 8px 30px rgba(0,0,0,0.08)', fontSize: '13px' }}
                    formatter={(value: any, name: any) => [`$${formatNumber(Number(value))}`, name === 'revenue' ? 'Revenue' : name === 'cost' ? 'Total Costs' : 'Profit']}
                  />
                  <Bar dataKey="revenue" fill="url(#revenueBarGrad)" radius={[6, 6, 0, 0]} barSize={18} />
                  <Bar dataKey="profit" fill="url(#profitBarGrad)" radius={[6, 6, 0, 0]} barSize={18} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <svg className="h-12 w-12 mb-3 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6" />
              </svg>
              <p className="text-sm text-muted">No events created yet.</p>
            </div>
          )}
        </div>

        <div className="fade-up panel-card rounded-3xl bg-gradient-to-br from-white to-pink-50/50 p-6 shadow-xl border border-secondary/10" style={{ animationDelay: '300ms' }}>
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-secondary/20 to-primary/20 text-primaryDark"><svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 10h18M3 7a2 2 0 012-2h14a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" /></svg></span>
              <h3 className="font-display text-xl gradient-text">Payment Split</h3>
            </div>
            <span className="text-xs font-semibold text-muted bg-secondary/10 px-3 py-1 rounded-full">By type</span>
          </div>
          {paymentBreakdown.length ? (
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={paymentBreakdown}
                    cx="50%" cy="50%"
                    innerRadius={50} outerRadius={80}
                    paddingAngle={4}
                    dataKey="value"
                    stroke="none"
                    label={({ name, percent }: any) => `${name} ${((percent ?? 0) * 100).toFixed(0)}%`}
                  >
                    {paymentBreakdown.map((_, i) => (
                      <Cell key={i} fill={['#10b981', '#3b82f6', '#f59e0b', '#ec4899'][i % 4]} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={{ borderRadius: '12px', border: '1px solid #e5e7eb', boxShadow: '0 8px 30px rgba(0,0,0,0.08)', fontSize: '13px' }} formatter={(value: any) => [`$${formatNumber(Number(value))}`, '']} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <svg className="h-12 w-12 mb-3 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h18M3 7a2 2 0 012-2h14a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
              </svg>
              <p className="text-sm text-muted">No sales data yet.</p>
            </div>
          )}
        </div>
      </section>

      <section className="grid gap-6 lg:grid-cols-[0.8fr_1.2fr]">
        <div className="fade-up panel-card rounded-3xl bg-gradient-to-br from-white to-accentThree/5 p-6 shadow-xl border border-accentThree/10" style={{ animationDelay: '350ms' }}>
          <div className="flex items-center gap-3 mb-4">
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-accentThree/20 to-primary/20 text-amber-500"><svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M8 21h8m-4-4v4m5-16v3a5 5 0 01-10 0V5a1 1 0 011-1h8a1 1 0 011 1zm0 0h3a2 2 0 01-2 4m-12-4H4a2 2 0 002 4" /></svg></span>
            <h3 className="font-display text-xl gradient-text">Best Event</h3>
          </div>
          {bestEvent ? (
            <div className="space-y-4">
              <div className="rounded-2xl bg-gradient-to-br from-primary/5 to-secondary/5 p-4 border border-primary/10">
                <div className="flex items-center justify-between mb-3">
                  <span className="font-bold text-lg text-primaryDark">{bestEvent.name}</span>
                  <span className="text-xl font-bold gradient-text">
                    ${formatNumber(bestEvent.sales.reduce((sum, sale) => sum + sale.total, 0))}
                  </span>
                </div>
                <div className="space-y-2 text-xs text-muted">
                  <div className="flex items-center gap-2">
                    <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                    <span>{bestEvent.startDate || 'TBD'} - {bestEvent.endDate || 'TBD'}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17.657 16.657L13.414 20.9a2 2 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                    <span>{bestEvent.location || 'Location TBD'}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6" /></svg>
                    <span>{bestEvent.type}</span>
                  </div>
                  <div className="flex items-center justify-between pt-2 border-t border-black/10">
                    <span className="flex items-center gap-2">
                      <span className={`h-2 w-2 rounded-full ${bestEvent.status === 'active' ? 'bg-green-500 animate-pulse' : 'bg-gray-400'}`} />
                      {bestEvent.status === 'active' ? 'Active' : 'Closed'}
                    </span>
                    <span>Vendor fee: ${formatNumber(bestEvent.cost)}</span>
                  </div>
                  {bestEvent.expenses.length > 0 && (
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-2">
                        <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                        {bestEvent.expenses.length} expense{bestEvent.expenses.length !== 1 ? 's' : ''}
                      </span>
                      <span>${formatNumber(bestEvent.expenses.reduce((s, e) => s + e.amount, 0))}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted text-center py-8">No events created yet.</p>
          )}
        </div>

        <div className="fade-up panel-card rounded-3xl bg-gradient-to-br from-white to-amber-50/50 p-6 shadow-xl border border-amber-200/50" style={{ animationDelay: '400ms' }}>
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-amber-100 to-orange-100 text-amber-600"><svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" /></svg></span>
              <h3 className="font-display text-xl gradient-text">Inventory Health</h3>
            </div>
            <span className="text-xs font-semibold text-muted bg-amber-100 px-3 py-1 rounded-full border border-amber-200">Restock radar</span>
          </div>
          {(() => {
            // A single restock row (progress bar + qty/sold badges).
            const Row = (item: InventoryItem, opts: { out?: boolean } = {}) => {
              const sold = soldUnits(item)
              const out = opts.out ?? item.quantity <= 0
              return (
                <div key={item.id} className="group hover:bg-amber-50/50 p-3 rounded-xl transition-colors">
                  <div className="flex items-center justify-between gap-2 text-sm mb-2">
                    <span className="font-medium min-w-0 truncate">{item.title}</span>
                    <span className="flex items-center gap-2 flex-shrink-0">
                      {sold > 0 && (
                        <span className="text-[11px] font-semibold text-muted whitespace-nowrap">{sold} sold</span>
                      )}
                      <span className={`text-xs font-bold px-3 py-1 rounded-full whitespace-nowrap ${
                        out ? 'bg-red-100 text-red-700 border border-red-200'
                          : item.quantity <= 5 ? 'bg-orange-100 text-orange-700 border border-orange-200'
                          : 'bg-amber-100 text-amber-700 border border-amber-200'
                      }`}>
                        {out ? 'Out of stock' : `${item.quantity} left`}
                      </span>
                    </span>
                  </div>
                  <div className="h-2.5 rounded-full bg-gradient-to-r from-gray-200 to-gray-100 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${
                        out || item.quantity <= 5 ? 'bg-gradient-to-r from-red-500 to-orange-500' : 'bg-gradient-to-r from-amber-400 to-orange-400'
                      }`}
                      style={{ width: `${out ? 4 : Math.max(15, Math.min(100, (item.quantity / restockThreshold) * 100))}%` }}
                    />
                  </div>
                </div>
              )
            }

            const { urgentOut, lowStock, deadOut } = restockGroups
            const needAttention = urgentOut.length + lowStock.length
            if (!needAttention && !deadOut.length) {
              return (
                <div className="text-center py-8 flex flex-col items-center">
                  <svg className="h-12 w-12 mb-3 text-emerald-500" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <p className="text-sm text-muted">All items are healthy on stock.</p>
                </div>
              )
            }

            // Top priority: out-of-stock items that sold before (reorder now).
            // If there are none, fall back to showing the lowest-stock items.
            const topList = urgentOut.length ? urgentOut : lowStock
            const topShown = topList.slice(0, 5)
            const restUrgent = urgentOut.length ? urgentOut.slice(5) : []
            const restLow = urgentOut.length ? lowStock : lowStock.slice(5)
            const hiddenCount = restUrgent.length + restLow.length + deadOut.length

            return (
              <div className="space-y-4">
                {urgentOut.length > 0 && (
                  <p className="text-xs font-bold uppercase tracking-wider text-red-600">Sold out, reorder first</p>
                )}
                {topShown.map((item) => Row(item))}

                {hiddenCount > 0 && (
                  <>
                    {restockExpanded && (
                      <div className="space-y-4 pt-1">
                        {restUrgent.map((item) => Row(item, { out: true }))}
                        {restLow.length > 0 && (
                          <p className="text-xs font-bold uppercase tracking-wider text-amber-600 pt-1">Running low</p>
                        )}
                        {restLow.map((item) => Row(item))}
                        {deadOut.length > 0 && (
                          <p className="text-xs font-bold uppercase tracking-wider text-muted pt-1">Out of stock · no sales yet</p>
                        )}
                        {deadOut.map((item) => Row(item, { out: true }))}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => setRestockExpanded((v) => !v)}
                      className="flex w-full items-center justify-center gap-2 rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-2.5 text-sm font-semibold text-amber-700 transition hover:bg-amber-100"
                    >
                      {restockExpanded ? 'Show less' : `Show all ${needAttention + deadOut.length} items`}
                      <svg className={`h-4 w-4 transition-transform ${restockExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" /></svg>
                    </button>
                  </>
                )}
              </div>
            )
          })()}
        </div>
      </section>
      <style jsx>{`
        .home-card {
          animation: float-in 0.6s ease forwards;
          opacity: 0;
          transform: translateY(10px);
        }

        @keyframes float-in {
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
      `}</style>
    </div>
  )

  /**
   * Group inventory into duplicate clusters using the same identity keys the
   * upload merge uses (SKU, then ISBN, then normalized title+publisher).
   * Union-find, because A can match B by SKU while B matches C by title — all
   * three belong in one group.
   */
  const duplicateGroups = useMemo(() => {
    const parent = inventory.map((_, i) => i)
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]]
        i = parent[i]
      }
      return i
    }
    const union = (a: number, b: number) => {
      const ra = find(a)
      const rb = find(b)
      if (ra !== rb) parent[rb] = ra
    }

    const seen = new Map<string, number>()
    inventory.forEach((item, idx) => {
      itemMatchKeys(item).forEach((key) => {
        const prev = seen.get(key)
        if (prev === undefined) seen.set(key, idx)
        else union(prev, idx)
      })
    })

    const clusters = new Map<number, InventoryItem[]>()
    inventory.forEach((item, idx) => {
      const root = find(idx)
      const bucket = clusters.get(root)
      if (bucket) bucket.push(item)
      else clusters.set(root, [item])
    })

    return Array.from(clusters.entries())
      .filter(([, items]) => items.length > 1)
      .map(([root, items]) => ({
        // Stable per-cluster id so the merge button survives re-renders.
        id: items.map((i) => i.id).sort().join('|'),
        root,
        items,
        // What actually tied them together — shown so the admin can sanity-check
        // before merging (a title-only match is weaker than a SKU match).
        reason: (() => {
          const codes = new Set(
            items.flatMap((i) => [i.code, i.altCode, i.sku, i.isbn]).map(normalizeCode).filter(Boolean)
          )
          if (codes.size === 1 && items.length > 1) return 'Same code'
          return 'Same title & publisher'
        })()
      }))
      .sort((a, b) => b.items.length - a.items.length)
  }, [inventory])

  /** Ids of every item that sits in a duplicate cluster — for the row badge. */
  const duplicateIds = useMemo(
    () => new Set(duplicateGroups.flatMap((g) => g.items.map((i) => i.id))),
    [duplicateGroups]
  )

  /**
   * Compute the single row a duplicate cluster collapses into: quantities are
   * summed, and every other field takes the first non-empty value found
   * (preferring the row that already has the most data filled in). The survivor
   * keeps the oldest id so existing catalog links and sale records still resolve.
   */
  const computeMerge = (items: InventoryItem[]): { merged: InventoryItem; removeIds: string[] } => {
    // Richest row first: most non-empty fields wins ties for each field below.
    // Placeholder-priced rows sort last regardless of score, so a real trade
    // RRP always beats an RRP that is just a copy of the selling price.
    const score = (i: InventoryItem) =>
      [i.code, i.publisher, i.title].filter((v) => String(v ?? '').trim()).length +
      [i.rrp, i.discount, i.sellingPrice, i.weight].filter((v) => Number(v) > 0).length
    const ranked = [...items].sort(
      (a, b) =>
        Number(isPlaceholderPriced(a)) - Number(isPlaceholderPriced(b)) || score(b) - score(a)
    )
    // Keep the oldest id (ids are `inv-<timestamp>`), not the richest row's, so
    // anything already pointing at this item keeps working.
    const survivorId = [...items].sort((a, b) => a.id.localeCompare(b.id))[0].id

    const firstStr = (pick: (i: InventoryItem) => string) =>
      ranked.map(pick).find((v) => String(v ?? '').trim())?.trim() ?? ''
    const firstNum = (pick: (i: InventoryItem) => number) =>
      ranked.map(pick).find((v) => Number(v) > 0) ?? 0

    const totalQty = items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0)
    const rrp = firstNum((i) => i.rrp)
    const discount = firstNum((i) => i.discount)

    // Gather every identifier the cluster carries, prefer a scannable barcode,
    // and keep one genuinely different survivor as altCode so a printed label
    // that used the old code still resolves.
    const allCodes = [
      ...new Set(
        ranked
          .flatMap((i) => [i.code, i.altCode, i.sku, i.isbn])
          .map((v) => String(v ?? '').trim())
          .filter(Boolean)
      )
    ]
    const code = allCodes.find(isIsbn13) ?? allCodes[0] ?? ''
    const altCode = allCodes.find((c) => normalizeCode(c) !== normalizeCode(code)) ?? ''

    const merged: InventoryItem = {
      id: survivorId,
      title: firstStr((i) => i.title) || items[0].title,
      // Prefer a real category over the 'Books' fallback when the rows disagree.
      category: ranked.find((i) => i.category && i.category !== 'Books')?.category ?? items[0].category,
      publisher: firstStr((i) => i.publisher),
      code,
      altCode,
      sku: code,
      isbn: isIsbn13(code) ? code : '',
      rrp,
      discount,
      sellingPrice:
        firstNum((i) => i.sellingPrice) ||
        (rrp > 0 ? Number((rrp * (1 - discount / 100)).toFixed(2)) : 0),
      quantity: totalQty,
      weight: firstNum((i) => i.weight)
    }

    return { merged, removeIds: items.map((i) => i.id).filter((id) => id !== survivorId) }
  }

  /**
   * A cluster is "safe" to merge unattended only when collapsing it loses no
   * information: every row agrees on selling price, and no field holds two
   * DIFFERENT real values across rows. Anything else (two genuine prices, two
   * different ISBNs) needs a human.
   */
  const isSafeMerge = (items: InventoryItem[]): boolean => {
    const distinctStr = (list: InventoryItem[], pick: (i: InventoryItem) => string) =>
      new Set(list.map((i) => normalizeText(pick(i))).filter(Boolean)).size
    const distinctNum = (list: InventoryItem[], pick: (i: InventoryItem) => number) =>
      new Set(list.map((i) => Number(pick(i))).filter((v) => v > 0)).size

    // Price must be unanimous among rows that state one at all.
    if (distinctNum(items, (i) => i.sellingPrice) > 1) return false
    // No conflicting identities. Codes are compared in canonical form, so a
    // hyphenated ISBN and its bare digits are not treated as a conflict.
    if (new Set(items.map((i) => normalizeCode(i.code)).filter(Boolean)).size > 1) return false
    if (distinctStr(items, (i) => i.publisher) > 1) return false
    // Differing real categories (ignoring the 'Books' default) is a judgment call.
    if (new Set(items.map((i) => i.category).filter((c) => c && c !== 'Books')).size > 1) return false

    // Cost fields are judged only against rows that actually carry cost data.
    // A placeholder row states no discount and an RRP that merely echoes the
    // selling price — the signature of a sheet imported without a discount
    // column. Its rrp/weight hold no information, so they cannot conflict.
    const real = items.filter((i) => !isPlaceholderPriced(i))
    const judge = real.length > 0 ? real : items
    if (distinctNum(judge, (i) => i.rrp) > 1) return false
    if (distinctNum(judge, (i) => i.discount) > 1) return false
    if (distinctNum(judge, (i) => i.weight) > 1) return false
    return true
  }

  const handleMergeDuplicates = async (group: { id: string; items: InventoryItem[] }) => {
    const { items } = group
    const { merged, removeIds } = computeMerge(items)
    const totalQty = merged.quantity
    if (
      !confirm(
        `Merge ${items.length} entries of "${merged.title}" into one?\n\n` +
          `• Combined quantity: ${totalQty}\n` +
          `• Keeps: code ${merged.code || '—'}${merged.altCode ? ` (+ ${merged.altCode})` : ''}, ` +
          `weight ${merged.weight || '—'}g, discount ${merged.discount || 0}%\n` +
          `• Deletes ${removeIds.length} duplicate row${removeIds.length === 1 ? '' : 's'}\n\n` +
          `This cannot be undone.`
      )
    )
      return

    setMergingGroup(group.id)
    setInventory((current) => [
      ...current.filter((i) => !removeIds.includes(i.id) && i.id !== merged.id),
      merged
    ])
    try {
      const batch = writeBatch(db)
      batch.set(doc(db, 'inventory', merged.id), { ...merged, _live: true })
      removeIds.forEach((id) => batch.delete(doc(db, 'inventory', id)))
      await batch.commit()
      await mirrorStockToCatalog(merged, merged.quantity)
      setUploadMessage(`✅ Merged ${items.length} entries of "${merged.title}" (quantity ${totalQty}).`)
    } catch (error) {
      console.error('Merge duplicates error:', error)
      setUploadMessage(`⚠️ "${merged.title}" merged locally but failed to sync to cloud.`)
    } finally {
      setMergingGroup(null)
    }
  }

  /** Clusters that collapse without losing information — see isSafeMerge. */
  const safeDuplicateGroups = useMemo(
    () => duplicateGroups.filter((g) => isSafeMerge(g.items)),
    [duplicateGroups]
  )

  /**
   * Merge every safe cluster in one pass. Groups needing a judgment call are
   * left untouched for manual review. Firestore caps a batch at 500 writes, so
   * this chunks conservatively; a failed chunk aborts before local state is
   * committed, leaving the remaining groups for a retry.
   */
  /**
   * Items whose Firestore doc predates the unified `code` field, or whose
   * mirrors have drifted out of sync with it. Backfilling these is what lets
   * the orders Cloud Function and any older reader keep resolving stock.
   */
  const itemsNeedingCodeMigration = useMemo(
    () =>
      inventory.filter((i) => {
        const code = (i.code || '').trim()
        const expectedIsbn = isIsbn13(code) ? code : ''
        return (i.sku || '') !== code || (i.isbn || '') !== expectedIsbn
      }),
    [inventory]
  )

  /**
   * One-time backfill: write `code` (and its sku/isbn mirrors) onto every
   * inventory doc. Safe to re-run — it only touches docs that are actually out
   * of sync, and the value written is already what the UI is displaying.
   */
  const handleMigrateCodes = async () => {
    const targets = itemsNeedingCodeMigration
    if (!targets.length) return
    if (
      !confirm(
        `Save the unified code field to ${targets.length} item${targets.length === 1 ? '' : 's'}?\n\n` +
          `• Writes each item's code, plus sku/isbn mirrors so online orders keep resolving\n` +
          `• Values are exactly what the dashboard already shows — nothing is recalculated\n` +
          `• Safe to run more than once`
      )
    )
      return

    setMergingGroup('__migrate__')
    try {
      const CHUNK = 400
      for (let start = 0; start < targets.length; start += CHUNK) {
        const batch = writeBatch(db)
        targets.slice(start, start + CHUNK).forEach((item) => {
          const code = (item.code || '').trim()
          batch.update(doc(db, 'inventory', item.id), {
            code,
            altCode: (item.altCode || '').trim(),
            sku: code,
            isbn: isIsbn13(code) ? code : '',
            _live: true
          })
        })
        await batch.commit()
      }
      // Mirror local state so the banner clears without a reload.
      setInventory((current) =>
        current.map((i) => {
          const code = (i.code || '').trim()
          return { ...i, code, sku: code, isbn: isIsbn13(code) ? code : '' }
        })
      )
      setUploadMessage(`✅ Saved the code field to ${targets.length} item${targets.length === 1 ? '' : 's'}.`)
    } catch (error) {
      console.error('Code migration error:', error)
      setUploadMessage('⚠️ Code migration failed partway. Reload and try again — it is safe to re-run.')
    } finally {
      setMergingGroup(null)
    }
  }

  const handleMergeAllSafe = async () => {
    const groups = safeDuplicateGroups
    if (!groups.length) return

    const rowsRemoved = groups.reduce((n, g) => n + g.items.length - 1, 0)
    const skipped = duplicateGroups.length - groups.length
    if (
      !confirm(
        `Merge ${groups.length} duplicate group${groups.length === 1 ? '' : 's'} automatically?\n\n` +
          `• ${rowsRemoved} duplicate row${rowsRemoved === 1 ? '' : 's'} will be deleted\n` +
          `• Quantities are summed; every other field keeps its first non-empty value\n` +
          `• Only groups that lose no information are included` +
          (skipped
            ? `\n• ${skipped} group${skipped === 1 ? '' : 's'} left for manual review (conflicting values)`
            : '') +
          `\n\nThis cannot be undone.`
      )
    )
      return

    setMergingGroup('__all__')
    const results = groups.map((g) => computeMerge(g.items))
    const allRemoved = new Set(results.flatMap((r) => r.removeIds))
    const mergedById = new Map(results.map((r) => [r.merged.id, r.merged]))

    try {
      // Chunk by writes, not groups: each group costs 1 set + N deletes.
      const CHUNK = 400
      let batch = writeBatch(db)
      let writes = 0
      for (const { merged, removeIds } of results) {
        const cost = 1 + removeIds.length
        if (writes + cost > CHUNK) {
          await batch.commit()
          batch = writeBatch(db)
          writes = 0
        }
        batch.set(doc(db, 'inventory', merged.id), { ...merged, _live: true })
        removeIds.forEach((id) => batch.delete(doc(db, 'inventory', id)))
        writes += cost
      }
      if (writes > 0) await batch.commit()

      setInventory((current) =>
        current
          .filter((i) => !allRemoved.has(i.id))
          .map((i) => mergedById.get(i.id) ?? i)
      )

      // Push the new combined quantities to the storefront. Sequential and
      // best-effort: a catalog mirror failure must not undo a committed merge.
      let mirrorFailures = 0
      for (const { merged } of results) {
        try {
          await mirrorStockToCatalog(merged, merged.quantity)
        } catch {
          mirrorFailures += 1
        }
      }

      setUploadMessage(
        `✅ Merged ${groups.length} group${groups.length === 1 ? '' : 's'}, removed ${rowsRemoved} duplicate row${rowsRemoved === 1 ? '' : 's'}.` +
          (skipped ? ` ${skipped} left for manual review.` : '') +
          (mirrorFailures ? ` (${mirrorFailures} catalog stock mirror${mirrorFailures === 1 ? '' : 's'} failed.)` : '')
      )
    } catch (error) {
      console.error('Merge all duplicates error:', error)
      setUploadMessage('⚠️ Bulk merge failed partway. Reload the page to see the current state, then try again.')
    } finally {
      setMergingGroup(null)
    }
  }

  // ---- Current Stock column layout -------------------------------------
  // Default widths in px. A fixed table-layout plus explicit widths is what
  // makes dragging feel stable — with auto layout the browser re-flows every
  // column as content changes.
  const INVENTORY_COLUMNS = useMemo(
    () =>
      [
        { id: 'title', label: 'Item', sortKey: 'title' as keyof InventoryItem, align: 'left', width: 280, min: 160 },
        { id: 'category', label: 'Category', sortKey: 'category' as keyof InventoryItem, align: 'left', width: 130, min: 90 },
        { id: 'publisher', label: 'Publisher', sortKey: 'publisher' as keyof InventoryItem, align: 'left', width: 160, min: 90 },
        { id: 'rrp', label: 'RRP', sortKey: 'rrp' as keyof InventoryItem, align: 'right', width: 100, min: 70 },
        { id: 'discount', label: 'Discount %', sortKey: 'discount' as keyof InventoryItem, align: 'center', width: 110, min: 80 },
        { id: 'sellingPrice', label: 'Selling Price', sortKey: 'sellingPrice' as keyof InventoryItem, align: 'right', width: 120, min: 80 },
        { id: 'quantity', label: 'Stock', sortKey: 'quantity' as keyof InventoryItem, align: 'center', width: 90, min: 70 },
        { id: 'weight', label: 'Weight', sortKey: 'weight' as keyof InventoryItem, align: 'right', width: 100, min: 70 }
      ] as const,
    []
  )
  const ACTION_COLUMNS = useMemo(
    () =>
      [
        { id: 'code', label: 'Code', width: 150, min: 110 },
        { id: 'manage', label: 'Manage', width: 130, min: 110 }
      ] as const,
    []
  )

  const columnWidth = (id: string, fallback: number) => colWidths[id] ?? fallback

  // Two scrollbars drive the same table: one pinned above the header (always
  // reachable without scrolling to the bottom of a 300-row table) and the
  // native one under the rows. Each mirrors the other's scrollLeft, with a
  // guard so the echoed scroll event doesn't bounce back.
  const tableScrollRef = useRef<HTMLDivElement | null>(null)
  const topScrollRef = useRef<HTMLDivElement | null>(null)
  const syncingScroll = useRef(false)
  const syncScroll = (from: 'top' | 'table') => () => {
    if (syncingScroll.current) {
      syncingScroll.current = false
      return
    }
    const src = from === 'top' ? topScrollRef.current : tableScrollRef.current
    const dst = from === 'top' ? tableScrollRef.current : topScrollRef.current
    if (!src || !dst || src.scrollLeft === dst.scrollLeft) return
    syncingScroll.current = true
    dst.scrollLeft = src.scrollLeft
  }

  /**
   * Sum of the current column widths. Setting this on the table (rather than
   * w-full) is what produces a genuine horizontal scrollbar once the columns
   * are widened past the container.
   */
  const totalTableWidth = useMemo(() => {
    const cols = [...INVENTORY_COLUMNS, ...(userRole === 'admin' ? ACTION_COLUMNS : [])]
    return cols.reduce((sum, c) => sum + (colWidths[c.id] ?? c.width), 0)
  }, [colWidths, INVENTORY_COLUMNS, ACTION_COLUMNS, userRole])

  /** Persist widths (debounced by React's batching — one write per drag end). */
  const saveColWidths = (next: Record<string, number>) => {
    setColWidths(next)
    try {
      localStorage.setItem('eduvate-inv-col-widths', JSON.stringify(next))
    } catch {
      /* storage unavailable (private mode) — resizing still works this session */
    }
  }

  const resetColWidths = () => {
    setColWidths({})
    try {
      localStorage.removeItem('eduvate-inv-col-widths')
    } catch {
      /* ignore */
    }
  }

  /**
   * Drag handle sitting on a header's right edge. Tracks pointer movement on
   * the window so the drag survives the cursor leaving the thin handle, and
   * commits to localStorage once on release rather than on every mousemove.
   */
  const ColumnResizer = ({ col }: { col: string }) => {
    const all = [...INVENTORY_COLUMNS, ...ACTION_COLUMNS]
    const def = all.find((c) => c.id === col)
    const minWidth = def?.min ?? 70
    const startWidth = columnWidth(col, def?.width ?? 120)

    const beginResize = (startX: number) => {
      let latest = startWidth
      const onMove = (clientX: number) => {
        latest = Math.max(minWidth, Math.round(startWidth + (clientX - startX)))
        // Live feedback without a state write per pixel.
        setColWidths((prev) => ({ ...prev, [col]: latest }))
      }
      const onMouseMove = (e: MouseEvent) => onMove(e.clientX)
      const onTouchMove = (e: TouchEvent) => onMove(e.touches[0].clientX)
      const stop = () => {
        window.removeEventListener('mousemove', onMouseMove)
        window.removeEventListener('mouseup', stop)
        window.removeEventListener('touchmove', onTouchMove)
        window.removeEventListener('touchend', stop)
        document.body.style.userSelect = ''
        document.body.style.cursor = ''
        setColWidths((prev) => {
          const next = { ...prev, [col]: latest }
          try {
            localStorage.setItem('eduvate-inv-col-widths', JSON.stringify(next))
          } catch {
            /* ignore */
          }
          return next
        })
      }
      // Suppress text selection while dragging.
      document.body.style.userSelect = 'none'
      document.body.style.cursor = 'col-resize'
      window.addEventListener('mousemove', onMouseMove)
      window.addEventListener('mouseup', stop)
      window.addEventListener('touchmove', onTouchMove)
      window.addEventListener('touchend', stop)
    }

    return (
      <span
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${def?.label ?? col} column`}
        title="Drag to resize · double-click to reset"
        onMouseDown={(e) => {
          e.preventDefault()
          e.stopPropagation()
          beginResize(e.clientX)
        }}
        onTouchStart={(e) => {
          e.stopPropagation()
          beginResize(e.touches[0].clientX)
        }}
        onDoubleClick={(e) => {
          e.stopPropagation()
          setColWidths((prev) => {
            const next = { ...prev }
            delete next[col]
            try {
              localStorage.setItem('eduvate-inv-col-widths', JSON.stringify(next))
            } catch {
              /* ignore */
            }
            return next
          })
        }}
        className="group absolute right-0 top-0 z-10 hidden [@media(pointer:fine)]:flex h-full w-3 translate-x-1/2 cursor-col-resize items-center justify-center touch-none"
      >
        <span className="h-1/2 w-0.5 rounded bg-primaryDark/15 transition-colors group-hover:bg-primary" />
      </span>
    )
  }

  const sortedInventory = useMemo(() => {
    const query = inventorySearch.trim().toLowerCase()
    const base = query
      ? inventory.filter((item) =>
          [item.title, item.publisher, item.category, item.code, item.altCode]
            .some((field) => (field ?? '').toString().toLowerCase().includes(query))
        )
      : inventory
    if (!inventorySortKey) return base
    return [...base].sort((a, b) => {
      const aVal = a[inventorySortKey]
      const bVal = b[inventorySortKey]
      if (typeof aVal === 'string' && typeof bVal === 'string') {
        return inventorySortDir === 'asc' ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal)
      }
      return inventorySortDir === 'asc' ? (aVal as number) - (bVal as number) : (bVal as number) - (aVal as number)
    })
  }, [inventory, inventorySortKey, inventorySortDir, inventorySearch])

  const handleInventorySort = (key: keyof InventoryItem) => {
    if (inventorySortKey === key) {
      if (inventorySortDir === 'asc') setInventorySortDir('desc')
      else { setInventorySortKey(''); setInventorySortDir('asc') }
    } else {
      setInventorySortKey(key)
      setInventorySortDir('asc')
    }
  }

  const SortIcon = ({ col }: { col: keyof InventoryItem }) => {
    const isActive = inventorySortKey === col
    const isAsc = isActive && inventorySortDir === 'asc'
    const isDesc = isActive && inventorySortDir === 'desc'
    return (
      <span className="inline-flex flex-col ml-1 align-middle -space-y-1" aria-hidden="true">
        <svg className={`h-2.5 w-2.5 ${isAsc ? 'text-primary' : 'text-primaryDark/25'}`} viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 6l6 8H6z" />
        </svg>
        <svg className={`h-2.5 w-2.5 ${isDesc ? 'text-primary' : 'text-primaryDark/25'}`} viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 18l-6-8h12z" />
        </svg>
      </span>
    )
  }

  const openEditInventoryItem = (item: InventoryItem) => {
    setEditingInventoryItem(item)
    setInvEditTitle(item.title)
    setInvEditCategory(item.category)
    setInvEditPublisher(item.publisher)
    setInvEditCode(item.code ?? '')
    setInvEditAltCode(item.altCode ?? '')
    setInvEditRrp(String(item.rrp))
    setInvEditDiscount(String(item.discount))
    setInvEditQuantity(String(item.quantity))
    setInvEditSellingPrice(String(item.sellingPrice))
    setInvEditWeight(item.weight ? String(item.weight) : '')
  }

  const openAddInventoryItem = () => {
    setShowAddInventoryItem(true)
    setInvEditTitle('')
    setInvEditCategory('Books')
    setInvEditPublisher('')
    setInvEditCode('')
    setInvEditAltCode('')
    setInvEditRrp('')
    setInvEditDiscount('0')
    setInvEditQuantity('')
    setInvEditSellingPrice('')
    setInvEditWeight('')
  }

  const handleInventoryScan = (raw: string) => {
    const code = raw.trim().toLowerCase()
    if (!code) return
    const exact = inventory.find((i) => itemMatchesCode(i, raw))
    if (exact) {
      // Matched a bound book → confirm how many to add to its stock.
      setInventoryScannerOpen(false)
      setScanStockQty(1)
      setScanStockConfirm(exact)
      return
    }
    const titleMatches = inventory.filter((i) => i.title.toLowerCase().includes(code))
    if (titleMatches.length === 1) {
      setInventoryScannerOpen(false)
      setScanStockQty(1)
      setScanStockConfirm(titleMatches[0])
      return
    }
    // No or ambiguous match → open the Add form pre-filled with the scanned code.
    openAddInventoryItem()
    setInvEditCode(raw.trim())
    setUploadMessage(`No item matched "${raw.trim()}". Add it as a new item.`)
    setInventoryScannerOpen(false)
  }

  // Confirm a scanned book → add the chosen quantity to its stock and persist.
  const confirmScanToInventory = async () => {
    const item = scanStockConfirm
    const addQty = Math.max(1, Math.round(scanStockQty))
    setScanStockConfirm(null)
    if (!item) return
    const updatedItem: InventoryItem = { ...item, quantity: item.quantity + addQty }
    setInventory((current) => current.map((i) => (i.id === updatedItem.id ? updatedItem : i)))
    setUploadMessage(`Added ${addQty} to "${item.title}" (now ${updatedItem.quantity} in stock).`)
    try {
      // Atomic add so a concurrent sale can't clobber the restock.
      await updateDoc(doc(db, 'inventory', updatedItem.id), { quantity: increment(addQty), _live: true })
      await mirrorStockToCatalog(updatedItem, updatedItem.quantity)
    } catch (error) {
      console.error('Scan restock error:', error)
      setUploadMessage(`"${item.title}" updated locally but failed to sync to cloud.`)
    }
  }

  const handleSaveInventoryItem = async () => {
    if (!invEditTitle.trim() || !invEditQuantity) return
    setIsSavingInventory(true)
    const updatedItem: InventoryItem = {
      id: editingInventoryItem ? editingInventoryItem.id : `inv-${Date.now()}`,
      title: invEditTitle.trim(),
      category: invEditCategory,
      publisher: invEditPublisher.trim(),
      code: invEditCode.trim(),
      altCode: invEditAltCode.trim(),
      // Legacy mirrors so the orders Cloud Function still resolves this item.
      sku: invEditCode.trim(),
      isbn: isIsbn13(invEditCode.trim()) ? invEditCode.trim() : '',
      rrp: Number(invEditRrp) || 0,
      discount: Number(invEditDiscount) || 0,
      quantity: Number(invEditQuantity) || 0,
      sellingPrice: Number(invEditSellingPrice) || 0,
      weight: Number(invEditWeight) || 0
    }
    if (editingInventoryItem) {
      setInventory((current) => current.map((i) => i.id === updatedItem.id ? updatedItem : i))
    } else {
      setInventory((current) => [...current, updatedItem])
    }
    // Close modal immediately and show confirmation
    setEditingInventoryItem(null)
    setShowAddInventoryItem(false)
    setIsSavingInventory(false)
    setUploadMessage(editingInventoryItem ? `✅ "${updatedItem.title}" updated.` : `✅ "${updatedItem.title}" added.`)
    // Reverse link: if this item has a SKU but no catalog entry exists for it,
    // prompt the admin to add images and description (do not fabricate anything).
    if (updatedItem.sku) {
      const hasCatalog = catalogItems.some(
        (c) =>
          (c.sku && c.sku.trim() === updatedItem.sku.trim()) ||
          c.title.trim().toLowerCase() === updatedItem.title.trim().toLowerCase()
      )
      setNoCatalogPrompt(hasCatalog ? null : updatedItem)
    } else {
      setNoCatalogPrompt(null)
    }
    // Sync to Firebase in the background
    try {
      await setDoc(doc(db, 'inventory', updatedItem.id), { ...updatedItem, _live: true })
      await mirrorStockToCatalog(updatedItem)
    } catch (error) {
      console.error('Save inventory item error:', error)
      setUploadMessage(`⚠️ "${updatedItem.title}" saved locally but failed to sync to cloud.`)
    }
  }

  const handleDeleteInventoryItem = async (item: InventoryItem) => {
    if (!confirm(`Delete "${item.title}" from inventory?`)) return
    setInventory((current) => current.filter((i) => i.id !== item.id))
    try {
      await deleteDoc(doc(db, 'inventory', item.id))
    } catch (error) {
      console.error('Delete inventory item error:', error)
    }
  }

  // Bind a scanned/typed code to an existing inventory item. Everything lands
  // in the one `code` field; any code already on the item is kept as altCode so
  // a previously printed label still scans.
  const handleBindCode = async (item: InventoryItem, rawValue: string) => {
    const value = rawValue.trim()
    if (!value) return
    const priorCode = (item.code || '').trim()
    const updatedItem: InventoryItem = {
      ...item,
      code: value,
      altCode: priorCode && normalizeCode(priorCode) !== normalizeCode(value) ? priorCode : item.altCode,
      sku: value,
      isbn: isIsbn13(value) ? value : ''
    }
    setInventory((current) => current.map((i) => (i.id === updatedItem.id ? updatedItem : i)))
    setBindTargetItem(null)
    setUploadMessage(`Bound code "${value}" to "${item.title}".`)
    try {
      await setDoc(doc(db, 'inventory', updatedItem.id), { ...updatedItem, _live: true })
    } catch (error) {
      console.error('Bind code error:', error)
      setUploadMessage(`"${item.title}" bound locally but failed to sync to cloud.`)
    }
  }

  // Clear the code bound to an item so a mistaken one can be corrected
  // (then re-bind). Persists via the same setDoc path.
  const handleUnbindCode = async (item: InventoryItem) => {
    if (!item.code && !item.altCode) return
    if (!confirm(`Unbind the code from "${item.title}"? You can re-bind a new QR/barcode afterwards.`)) return
    const updatedItem: InventoryItem = { ...item, code: '', altCode: '', sku: '', isbn: '' }
    setInventory((current) => current.map((i) => (i.id === updatedItem.id ? updatedItem : i)))
    setLabelItem((cur) => (cur && cur.id === updatedItem.id ? updatedItem : cur))
    setUploadMessage(`Unbound the code from "${item.title}".`)
    try {
      await setDoc(doc(db, 'inventory', updatedItem.id), { ...updatedItem, _live: true })
    } catch (error) {
      console.error('Unbind code error:', error)
      setUploadMessage(`"${item.title}" unbound locally but failed to sync to cloud.`)
    }
  }

  // Draw a barcode for an item's code (or id if it has none) and open the label
  // modal. Same value the old QR labels held, so the scanner matches it the same way.
  const openBarcodeLabel = (item: InventoryItem) => {
    setLabelItem(item)
    setLabelSvg(barcodeSvgDataUrl((item.code || item.id).trim()))
  }

  // Print only the label, not the dashboard behind it (see #label-print-root in globals.css).
  const printLabel = () => {
    const label = document.getElementById('print-label')
    if (!label) return
    document.getElementById('label-print-root')?.remove()
    const copy = document.createElement('div')
    copy.id = 'label-print-root'
    copy.innerHTML = label.innerHTML
    // True size, not screen size: a small label for small items.
    const size = barcodePrintSizeMm(labelSvg)
    if (size) {
      copy.style.width = `${size.width}mm`
      const img = copy.querySelector('img')
      if (img) img.style.width = `${size.width}mm`
    }
    document.body.appendChild(copy)
    const root = document.documentElement
    root.classList.add('label-printing')
    const done = () => {
      root.classList.remove('label-printing')
      copy.remove()
      window.removeEventListener('afterprint', done)
    }
    window.addEventListener('afterprint', done)
    window.print()
  }

  // Swap a long code (a title-based EK- code, or the item id) for a short
  // in-store barcode so the label fits a small item. The old code stays on as
  // altCode, so anything already labelled with it still scans.
  const [assigningStoreCode, setAssigningStoreCode] = useState(false)
  const assignStoreCode = async (item: InventoryItem) => {
    if (assigningStoreCode) return
    const taken = new Set(inventory.flatMap((i) => [i.code, i.altCode].map((c) => (c || '').trim())).filter(Boolean))
    const code = makeStoreCode(taken)
    const priorCode = (item.code || '').trim()
    // sku and isbn are left as they were: online orders and the catalog stock
    // mirror find the item through them, so changing them could unlink the
    // website listing. The scanner matches code, altCode, sku and isbn alike.
    const updatedItem: InventoryItem = { ...item, code, altCode: priorCode || item.altCode }
    setAssigningStoreCode(true)
    try {
      await setDoc(doc(db, 'inventory', updatedItem.id), { ...updatedItem, _live: true })
      setInventory((current) => current.map((i) => (i.id === updatedItem.id ? updatedItem : i)))
      setLabelItem(updatedItem)
      setLabelSvg(barcodeSvgDataUrl(code))
      setUploadMessage(`"${item.title}" now has store code ${code}${priorCode ? `; its old code ${priorCode} still scans` : ''}.`)
    } catch (error) {
      console.error('Assign store code error:', error)
      alert('Could not save the new code. Check the connection and try again.')
    } finally {
      setAssigningStoreCode(false)
    }
  }

  const saveLabelImage = (item: InventoryItem) => {
    const value = (item.code || item.id).trim()
    const url = barcodePngDataUrl(value)
    if (!url) return
    const a = document.createElement('a')
    a.href = url
    a.download = `barcode-${value.replace(/[^\w-]+/g, '_')}.png`
    a.click()
  }

  const handleClearInventory = async () => {
    if (!confirm('Are you sure you want to clear ALL inventory? This will remove every item from stock. Events and catalog will not be affected.')) return
    if (!confirm('This action cannot be undone. Type OK to confirm you want to delete all inventory items.')) return
    const oldInventory = [...inventory]
    setInventory([])
    setUploadMessage('Inventory cleared successfully.')
    try {
      const batch = writeBatch(db)
      oldInventory.forEach((item) => {
        batch.delete(doc(db, 'inventory', item.id))
      })
      await batch.commit()
    } catch (error) {
      console.error('Clear inventory error:', error)
      setInventory(oldInventory)
      setUploadMessage('Failed to clear inventory. Restored locally.')
    }
  }

  // ─── Online orders (Stripe) ───
  const loadOrders = async () => {
    setOrdersLoading(true)
    try {
      const snap = await getDocs(collection(db, 'orders'))
      const all = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<OnlineOrder, 'id'>) }))
      // Separate live from test-mode orders. finalizeOrder stamps `_live` from
      // pi.livemode on each order (older docs may use `live`). In demo mode we
      // show test orders; in live mode we show only real (live-mode) orders, so
      // test orders never appear alongside genuine sales.
      const isLiveOrder = (o: OnlineOrder) => (o._live ?? o.live) === true
      const rows = all.filter((o) => (demoMode ? !isLiveOrder(o) : isLiveOrder(o)))
      // Newest first by createdAt seconds (fallback: keep order).
      rows.sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0))
      setOrders(rows)
    } catch (error) {
      console.error('Failed to load orders:', error)
    } finally {
      setOrdersLoading(false)
    }
  }

  // Fetch orders when the Orders or Home view opens (admin only).
  // Home reuses the same `orders` state so its summary reflects online orders.
  useEffect(() => {
    if ((activeView === 'orders' || activeView === 'home') && userRole === 'admin') {
      loadOrders()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeView, userRole, demoMode])

  // ─── Summer Reading Program registrations ───
  const loadSummerReaders = async () => {
    setSummerLoading(true)
    try {
      const snap = await getDocs(collection(db, 'summerReads'))
      const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SummerReader, 'id'>) }))
      // Newest first by createdAt seconds.
      rows.sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0))
      setSummerReaders(rows)
    } catch (error) {
      console.error('Failed to load summer readers:', error)
    } finally {
      setSummerLoading(false)
    }
  }

  // Fetch summer readers when the Summer Reads view opens (admin only).
  useEffect(() => {
    if (activeView === 'summer' && userRole === 'admin') {
      loadSummerReaders()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeView, userRole])

  // ─── Book requests (out-of-stock pre-orders) ───
  const loadBookRequests = async () => {
    setBookRequestsLoading(true)
    try {
      const snap = await getDocs(collection(db, 'bookRequests'))
      const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<BookRequest, 'id'>) }))
      rows.sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0))
      setBookRequests(rows)
    } catch (error) {
      console.error('Failed to load book requests:', error)
    } finally {
      setBookRequestsLoading(false)
    }
  }

  // Fetch book requests when that view opens (admin only).
  useEffect(() => {
    if (activeView === 'bookRequests' && userRole === 'admin') {
      loadBookRequests()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeView, userRole])

  // Manually send the customer their purchase-confirmation email. Not automatic
  // on payment; the admin triggers it from the order record.
  const sendPurchaseEmailToCustomer = async (order: OnlineOrder) => {
    if (!order.customer?.email) { alert('This order has no customer email.'); return }
    if (!confirm(`Send the purchase email to ${order.customer.email}?`)) return
    setPurchaseEmailSending(true)
    try {
      const callable = httpsCallable<{ orderId: string }, { ok: boolean; to: string }>(functions, 'sendPurchaseEmail')
      await callable({ orderId: order.id })
      setPurchaseEmailSentId(order.id)
    } catch (err) {
      console.error('sendPurchaseEmail failed', err)
      alert('Could not send the purchase email. Please try again.')
    } finally {
      setPurchaseEmailSending(false)
    }
  }

  const markOrderShipped = async (order: OnlineOrder) => {
    try {
      await updateDoc(doc(db, 'orders', order.id), { status: 'shipped', shippedAt: serverTimestamp() })
      setOrders((prev) => prev.map((o) => (o.id === order.id ? { ...o, status: 'shipped' } : o)))
      setExpandedOrder((cur) => (cur && cur.id === order.id ? { ...cur, status: 'shipped' } : cur))
    } catch (error) {
      console.error('Failed to mark order shipped:', error)
      alert('Could not update the order. Please try again.')
    }
  }

  const markOrderDelivered = async (order: OnlineOrder) => {
    try {
      await updateDoc(doc(db, 'orders', order.id), { status: 'delivered', deliveredAt: serverTimestamp() })
      setOrders((prev) => prev.map((o) => (o.id === order.id ? { ...o, status: 'delivered' } : o)))
      setExpandedOrder((cur) => (cur && cur.id === order.id ? { ...cur, status: 'delivered' } : cur))
    } catch (error) {
      console.error('Failed to mark order delivered:', error)
      alert('Could not update the order. Please try again.')
    }
  }

  const deleteOnlineOrder = async (order: OnlineOrder) => {
    // Return stock only if this order reduced it (paid/shipped) AND it hasn't
    // already been restored (e.g. it was cancelled first).
    const willRestore = (order.status === 'paid' || order.status === 'shipped') && !order.stockRestored
    if (!confirm(`Delete order ${order.id}?${willRestore ? ' Its items will be returned to inventory.' : ''} This cannot be undone.`)) return
    const restore = willRestore ? restoreInventoryForOnlineOrder(order) : new Map<string, number>()
    try {
      await deleteDoc(doc(db, 'orders', order.id))
      setOrders((prev) => prev.filter((o) => o.id !== order.id))
      setExpandedOrder(null)
      await syncInventoryDeltas(restore)
    } catch (error) {
      console.error('Failed to delete order:', error)
      alert('Could not delete the order. Please try again.')
    }
  }

  // Resolve which inventory item an online-order line corresponds to. New orders
  // carry inventoryId/sku (set server-side); older ones fall back to sku, ISBN,
  // then exact title (mirroring the server's resolution order).
  const findInventoryForOrderItem = (it: OnlineOrderItem): InventoryItem | undefined => {
    if (it.inventoryId) {
      const byId = inventory.find((i) => i.id === it.inventoryId)
      if (byId) return byId
    }
    if (it.sku && it.sku.trim()) {
      const bySku = inventory.find((i) => (i.sku || '').trim() === it.sku!.trim())
      if (bySku) return bySku
    }
    return inventory.find((i) => i.title.trim().toLowerCase() === it.title.trim().toLowerCase())
  }

  // Add an online order's quantities back to inventory (on cancel/delete of a
  // previously-paid order). Returns a map of inventoryId -> quantity to add back,
  // and applies the change to local state. The cloud write uses increment() so it
  // merges safely with any concurrent decrement (e.g. a racing online finalize).
  const restoreInventoryForOnlineOrder = (order: OnlineOrder): Map<string, number> => {
    const deltas = new Map<string, number>() // inventoryId -> qty to add back (positive)
    let unmatched = 0
    for (const it of order.items ?? []) {
      const inv = findInventoryForOrderItem(it)
      if (inv) deltas.set(inv.id, (deltas.get(inv.id) ?? 0) + it.quantity)
      else unmatched += 1
    }
    if (unmatched > 0) {
      alert(`Note: ${unmatched} item(s) on this order could not be matched to an inventory record, so their stock was not restored. Adjust those items manually.`)
    }
    if (deltas.size === 0) return deltas
    setInventory((current) =>
      current.map((i) => (deltas.has(i.id) ? { ...i, quantity: i.quantity + (deltas.get(i.id) as number) } : i))
    )
    return deltas
  }

  // Apply inventory quantity CHANGES atomically. `deltas` maps inventoryId to a
  // signed change (negative = sold, positive = restored). Uses Firestore
  // increment() so concurrent writers never clobber each other's counts, then
  // mirrors the resulting count onto the storefront catalog.
  const syncInventoryDeltas = async (deltas: Map<string, number>) => {
    const entries = [...deltas.entries()].filter(([, d]) => d !== 0)
    if (entries.length === 0) return
    try {
      const batch = writeBatch(db)
      entries.forEach(([id, d]) => batch.update(doc(db, 'inventory', id), { quantity: increment(d), _live: true }))
      await batch.commit()
    } catch (error) {
      console.error('Inventory delta sync error:', error)
    }
    // Mirror to catalog using the post-change quantity (snapshot + delta).
    await Promise.all(
      entries.map(([id, d]) => {
        const it = inventory.find((i) => i.id === id)
        return it ? mirrorStockToCatalog(it, it.quantity + d) : Promise.resolve()
      })
    )
  }

  // Inventory is the single stock source of truth; the catalog carries a
  // mirrored display count so the storefront shows correct availability. Push an
  // inventory item's current quantity onto its linked catalog doc (matched by
  // SKU, else title). Best-effort and non-blocking.
  const mirrorStockToCatalog = async (item: InventoryItem, quantityOverride?: number) => {
    const sku = (item.sku || '').trim()
    const match = catalogItems.find(
      (c) => (sku && (c.sku || '').trim() === sku) ||
             c.title.trim().toLowerCase() === item.title.trim().toLowerCase()
    )
    if (!match) return
    const qty = quantityOverride ?? item.quantity
    try {
      await updateDoc(doc(db, 'catalog', match.id), { stock: Math.max(0, qty) })
    } catch (error) {
      console.error('Catalog stock mirror error:', error)
    }
  }

  const updateOnlineOrderStatus = async (order: OnlineOrder, status: OnlineOrder['status']) => {
    if (status === order.status) return
    // Cancelling/failing a paid or shipped order returns its stock to inventory,
    // but only ONCE (guarded by the stockRestored flag) so toggling status can't
    // inflate stock. Once restored, the flag stays set for the order's life.
    const nowCancelled = status === 'cancelled' || status === 'failed'
    const shouldRestore = nowCancelled && !order.stockRestored
    const restore = shouldRestore ? restoreInventoryForOnlineOrder(order) : new Map<string, number>()
    const didRestore = restore.size > 0
    try {
      await updateDoc(doc(db, 'orders', order.id), {
        status,
        ...(didRestore ? { stockRestored: true } : {}),
      })
      setOrders((prev) => prev.map((o) => (o.id === order.id ? { ...o, status, ...(didRestore ? { stockRestored: true } : {}) } : o)))
      setExpandedOrder((cur) => (cur && cur.id === order.id ? { ...cur, status, ...(didRestore ? { stockRestored: true } : {}) } : cur))
      await syncInventoryDeltas(restore)
    } catch (error) {
      console.error('Failed to update order status:', error)
      alert('Could not update the order status. Please try again.')
    }
  }

  // Recompute an order's items/totals (admin edit): quantities and line removals.
  // Keeps the order's original tax rate; re-applies free shipping over $80.
  const recomputeOrder = (order: OnlineOrder, items: OnlineOrderItem[]): OnlineOrder => {
    const round2 = (n: number) => Math.round(n * 100) / 100
    const nextItems = items.map((it) => ({ ...it, lineTotal: round2(it.unitPrice * it.quantity) }))
    const subtotal = round2(nextItems.reduce((s, it) => s + it.lineTotal, 0))
    const taxRate = order.subtotal > 0 ? (order.tax ?? 0) / order.subtotal : 0
    const tax = round2(subtotal * taxRate)
    const shippingFee = subtotal >= 80 ? 0 : (subtotal > 0 ? 5.99 : 0)
    const total = round2(subtotal + tax + shippingFee)
    return { ...order, items: nextItems, subtotal, tax, shippingFee, total }
  }

  const [savingOrder, setSavingOrder] = useState(false)
  const saveOrderItems = async (order: OnlineOrder) => {
    setSavingOrder(true)
    try {
      await updateDoc(doc(db, 'orders', order.id), {
        items: order.items,
        subtotal: order.subtotal,
        tax: order.tax,
        shippingFee: order.shippingFee,
        total: order.total,
      })
      setOrders((prev) => prev.map((o) => (o.id === order.id ? order : o)))
    } catch (error) {
      console.error('Failed to save order items:', error)
      alert('Could not save the order changes. Please try again.')
    } finally {
      setSavingOrder(false)
    }
  }

  const deleteReaderRegistration = async (reader: SummerReader) => {
    if (!confirm(`Delete registration for ${reader.childName}? This cannot be undone.`)) return
    try {
      await deleteDoc(doc(db, 'summerReads', reader.id))
      setSummerReaders((prev) => prev.filter((r) => r.id !== reader.id))
      setExpandedReader(null)
    } catch (error) {
      console.error('Failed to delete registration:', error)
      alert('Could not delete the registration. Please try again.')
    }
  }

  // Re-send the Summer Reads welcome email to a reader's parent (for signups made
  // before the welcome email existed, or that never arrived). Server re-sends from
  // the record on file; requires the code + parent email to match.
  const resendReaderWelcome = async (reader: SummerReader) => {
    if (!reader.parentEmail) { alert('This reader has no parent email on file.'); return }
    if (!confirm(`Send the welcome email to ${reader.parentEmail}?`)) return
    setWelcomeSending(true)
    setWelcomeSent(null)
    try {
      const callable = httpsCallable<
        { code: string; parentEmail: string },
        { sent: boolean; parentEmail: string }
      >(functions, 'resendSummerWelcome')
      await callable({ code: reader.code, parentEmail: reader.parentEmail })
      setWelcomeSent(reader.id)
    } catch (err) {
      console.error('resendSummerWelcome failed', err)
      alert('Could not send the welcome email. Please try again.')
    } finally {
      setWelcomeSending(false)
    }
  }

  const deleteReaderBook = async (reader: SummerReader, index: number) => {
    if (!confirm('Delete this logged book?')) return
    try {
      const callable = httpsCallable<
        { code: string; index: number; parentEmail: string },
        { booksLogged?: SummerBookLog[]; booksCount?: number; level?: string; goal?: number; goalMet?: boolean }
      >(functions, 'deleteSummerBook')
      const res = await callable({ code: reader.code, index, parentEmail: reader.parentEmail })
      const data = res.data || {}
      // The callable returns counts/level but NOT the array, so remove the entry
      // locally by index (server already removed it from Firestore).
      const removeAt = (arr?: SummerBookLog[]) => (arr ? arr.filter((_, i) => i !== index) : arr)
      setSummerReaders((prev) =>
        prev.map((r) =>
          r.id === reader.id
            ? {
                ...r,
                booksLogged: removeAt(r.booksLogged),
                booksCount: data.booksCount ?? r.booksCount,
                level: data.level ?? r.level,
                goal: data.goal ?? r.goal,
                goalMet: data.goalMet ?? r.goalMet,
                tier: data.level ?? r.tier,
              }
            : r
        )
      )
      setExpandedReader((cur) =>
        cur && cur.id === reader.id
          ? {
              ...cur,
              booksLogged: removeAt(cur.booksLogged),
              booksCount: data.booksCount ?? cur.booksCount,
              level: data.level ?? cur.level,
              goal: data.goal ?? cur.goal,
              goalMet: data.goalMet ?? cur.goalMet,
              tier: data.level ?? cur.tier,
            }
          : cur
      )
    } catch (error) {
      console.error('Failed to delete logged book:', error)
      alert('Could not delete the book. Please try again.')
    }
  }

  // Admin: silently mark a logged book valid/invalid. Only valid books count
  // toward the goal & raffle eligibility (recomputed server-side).
  const setReaderBookValidity = async (reader: SummerReader, index: number, valid: boolean) => {
    setBookValidityBusy(index)
    try {
      const callable = httpsCallable<
        { code: string; index: number; valid: boolean },
        { booksCount?: number; level?: string; goal?: number; goalMet?: boolean; valid?: boolean }
      >(functions, 'setSummerBookValidity')
      const res = await callable({ code: reader.code, index, valid })
      const data = res.data || {}
      const applyValid = (arr?: SummerBookLog[]) => (arr ? arr.map((b, i) => (i === index ? { ...b, valid } : b)) : arr)
      const patch = (r: SummerReader): SummerReader => ({
        ...r,
        booksLogged: applyValid(r.booksLogged),
        booksCount: data.booksCount ?? r.booksCount,
        level: data.level ?? r.level,
        goal: data.goal ?? r.goal,
        goalMet: data.goalMet ?? r.goalMet,
        tier: data.level ?? r.tier,
      })
      setSummerReaders((prev) => prev.map((r) => (r.id === reader.id ? patch(r) : r)))
      setExpandedReader((cur) => (cur && cur.id === reader.id ? patch(cur) : cur))
    } catch (error) {
      console.error('Failed to set book validity:', error)
      alert('Could not update the book. Please try again.')
    } finally {
      setBookValidityBusy(null)
    }
  }

  // Admin: override a reader's raffle eligibility. `eligible` = true/false to
  // force, or null to clear the override (revert to country-derived default).
  const setReaderEligibilityOverride = async (reader: SummerReader, eligible: boolean | null) => {
    setEligibilityBusy(true)
    try {
      const callable = httpsCallable<
        { code: string; eligible: boolean | null },
        { raffleEligible: boolean; overridden: boolean }
      >(functions, 'setSummerReaderEligibility')
      const res = await callable({ code: reader.code, eligible })
      const data = res.data
      const patch = (r: SummerReader): SummerReader => ({
        ...r,
        raffleEligible: data.raffleEligible,
        raffleEligibleOverride: data.overridden ? data.raffleEligible : undefined,
      })
      setSummerReaders((prev) => prev.map((r) => (r.id === reader.id ? patch(r) : r)))
      setExpandedReader((cur) => (cur && cur.id === reader.id ? patch(cur) : cur))
    } catch (error) {
      console.error('Failed to set eligibility:', error)
      alert('Could not update eligibility. Please try again.')
    } finally {
      setEligibilityBusy(false)
    }
  }

  // Admin: send the Summer Reads reminder. With no args it broadcasts to every
  // registered parent (recipients gathered server-side); with a testEmail it
  // sends only to that address so the admin can preview it in a real inbox.
  // Load the saved reminder template when the dialog opens, so the editor and
  // the preview both start from what will actually send.
  useEffect(() => {
    if (!reminderOpen || reminderLoaded || demoMode) return
    let cancelled = false
    getDoc(doc(db, 'emailTemplates', 'summerReminder'))
      .then((snap) => {
        if (cancelled) return
        // normalize fills any missing field from the defaults, so a partially
        // saved document still opens a complete editor.
        setReminderContent(normalizeReminderContent(snap.exists() ? snap.data() : null))
        setReminderLoaded(true)
      })
      .catch((error) => {
        // Keep the defaults on screen rather than blocking the dialog; the
        // admin can still edit and save, which overwrites cleanly.
        console.warn('Could not load the reminder template; showing the default.', error)
        if (!cancelled) setReminderLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [reminderOpen, reminderLoaded, demoMode])

  /** Persist the edited template. This is what every future broadcast renders. */
  const saveReminderTemplate = async () => {
    setReminderSaving(true)
    setReminderTemplateMessage('')
    try {
      const callable = httpsCallable<{ content: ReminderContent }, { ok: boolean; content: ReminderContent }>(
        functions,
        'saveReminderTemplate'
      )
      const { data } = await callable({ content: reminderContent })
      // Show the server's normalised copy, so what is on screen is exactly what
      // was stored rather than the unvalidated draft.
      if (data?.content) setReminderContent(normalizeReminderContent(data.content))
      setReminderEditing(false)
      setReminderTemplateMessage('Saved. Every future reminder uses this wording.')
    } catch (error) {
      console.error('Save reminder template error:', error)
      setReminderTemplateMessage('Could not save the template. Your edits are still here, so try again.')
    } finally {
      setReminderSaving(false)
    }
  }

  /** Restore the built-in wording. */
  const resetReminderTemplate = async () => {
    if (!confirm('Discard the saved wording and go back to the built-in reminder email?')) return
    setReminderSaving(true)
    setReminderTemplateMessage('')
    try {
      const callable = httpsCallable<undefined, { ok: boolean; content: ReminderContent }>(
        functions,
        'resetReminderTemplate'
      )
      const { data } = await callable()
      setReminderContent(normalizeReminderContent(data?.content ?? null))
      setReminderTemplateMessage('Reset to the built-in wording.')
    } catch (error) {
      console.error('Reset reminder template error:', error)
      setReminderTemplateMessage('Could not reset the template. Please try again.')
    } finally {
      setReminderSaving(false)
    }
  }

  const sendReminder = async (opts?: { testEmail?: string }) => {
    const isTest = Boolean(opts?.testEmail)
    if (isTest) setReminderTestSending(true)
    else setReminderSending(true)
    setReminderResult(null)
    try {
      const callable = httpsCallable<
        { testEmail?: string },
        { sent: number; failed: number; recipients: number; skipped?: boolean; test?: boolean }
      >(functions, 'sendSummerReminder')
      const res = await callable(isTest ? { testEmail: opts!.testEmail } : {})
      const data = res.data
      setReminderResult({ sent: data.sent ?? 0, failed: data.failed ?? 0, recipients: data.recipients ?? 0, test: data.test })
    } catch (error) {
      console.error('Failed to send reminder:', error)
      const msg = (error as { message?: string })?.message
      alert(msg && /email/i.test(msg) ? msg : 'Could not send the reminder. Please try again.')
    } finally {
      if (isTest) setReminderTestSending(false)
      else setReminderSending(false)
    }
  }

  const orderStatusBadge = (status: OnlineOrder['status']) => {
    const map: Record<OnlineOrder['status'], string> = {
      paid: 'bg-emerald-100 text-emerald-700 border-emerald-200',
      shipped: 'bg-blue-100 text-blue-700 border-blue-200',
      delivered: 'bg-green-100 text-green-800 border-green-300',
      pending: 'bg-amber-100 text-amber-700 border-amber-200',
      failed: 'bg-red-100 text-red-700 border-red-200',
      cancelled: 'bg-gray-100 text-gray-600 border-gray-200',
    }
    return `rounded-full border px-2.5 py-0.5 text-[11px] font-bold capitalize ${map[status] ?? map.pending}`
  }

  const fmtDate = (ts?: { seconds: number } | null) =>
    ts?.seconds ? new Date(ts.seconds * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'N/A'

  const renderOrders = () => {
    const q = onlineOrderSearch.trim().toLowerCase()
    const filtered = orders.filter((o) => {
      if (orderStatusFilter !== 'all' && o.status !== orderStatusFilter) return false
      if (!q) return true
      return [
        o.id,
        o.customer?.name,
        o.customer?.email,
        o.customer?.phone,
        o.shippingAddress?.city,
        o.shippingAddress?.state,
        o.shippingAddress?.postalCode,
        o.paymentRef,
        o.total?.toFixed(2),
        fmtDate(o.createdAt),
        ...(o.items ?? []).map((i) => i.title)
      ].some((field) => (field || '').toLowerCase().includes(q))
    })
    const paidCount = orders.filter((o) => o.status === 'paid').length
    const revenue = orders.filter((o) => o.status === 'paid' || o.status === 'shipped' || o.status === 'delivered').reduce((s, o) => s + o.total, 0)
    return (
      <div className="fade-up space-y-6">
        {/* Summary */}
        <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-3">
          {[
            { label: 'Total Orders', value: String(orders.length) },
            { label: 'Awaiting Shipment', value: String(paidCount) },
            { label: 'Revenue (paid)', value: `$${revenue.toFixed(2)}` },
          ].map((s) => (
            <div key={s.label} className="rounded-2xl bg-white p-5 shadow-xl border border-primary/5">
              <p className="text-xs font-bold uppercase tracking-wider text-muted">{s.label}</p>
              <p className="mt-2 font-display text-2xl gradient-text">{s.value}</p>
            </div>
          ))}
        </div>

        <div className="rounded-3xl bg-white p-5 sm:p-6 shadow-xl border border-primary/10">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {(['all', 'paid', 'shipped', 'delivered', 'cancelled'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setOrderStatusFilter(f)}
                  className={`min-h-[40px] rounded-full px-4 py-2 text-xs font-bold capitalize transition-all duration-300 ${
                    orderStatusFilter === f ? 'bg-gradient-to-r from-primary to-secondary text-white shadow' : 'bg-primary/5 text-primaryDark hover:bg-primary/10'
                  }`}
                >
                  {f === 'all' ? 'All' : f}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={loadOrders}
              className="flex min-h-[40px] items-center gap-1.5 rounded-full border border-primary/20 px-4 py-1.5 text-xs font-bold text-primaryDark transition hover:bg-primary/5"
            >
              <svg className={`h-4 w-4 ${ordersLoading ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
              Refresh
            </button>
          </div>

          <div className="relative mb-4">
            <input
              type="search"
              enterKeyHint="search"
              autoComplete="off"
              value={onlineOrderSearch}
              onChange={(e) => setOnlineOrderSearch(e.target.value)}
              placeholder="Search name, email, order ID, book or city..."
              aria-label="Search orders"
              className="w-full min-h-[48px] rounded-xl border-2 border-primary/20 py-3 pl-11 pr-4 text-base sm:text-sm hover:border-primary/40 focus:border-primary focus:outline-none"
            />
            <svg className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-primary/50" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
          </div>
          {q && !ordersLoading && (
            <p className="mb-3 text-xs font-semibold text-muted">{filtered.length} order{filtered.length === 1 ? '' : 's'} match &ldquo;{onlineOrderSearch.trim()}&rdquo;</p>
          )}

          {ordersLoading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-muted">
              <svg className="h-6 w-6 animate-spin" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>
              Loading orders…
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/5 text-primary/40">
                <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" /></svg>
              </div>
              <p className="text-muted">{q ? 'No orders match your search.' : `No ${orderStatusFilter === 'all' ? '' : orderStatusFilter} orders yet.`}</p>
              {q && (
                <button type="button" onClick={() => setOnlineOrderSearch('')} className="min-h-[40px] rounded-full border border-primary/20 px-4 text-xs font-bold text-primaryDark">Clear search</button>
              )}
            </div>
          ) : (
            <>
            {/* Phone: one tappable card per order instead of a sideways-scrolling table. */}
            <ul className="space-y-2 sm:hidden">
              {filtered.map((o) => (
                <li key={o.id}>
                  <button
                    type="button"
                    onClick={() => setExpandedOrder(o)}
                    className="flex w-full items-start gap-3 rounded-2xl border border-black/5 bg-white p-3 text-left active:bg-primary/5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-ink">{o.customer?.name || 'Customer'}{o.fulfillment === 'pickup' && <span className="ml-1.5 inline-block rounded-full bg-amber-100 px-2 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-amber-800">Pickup</span>}</p>
                      <p className="truncate text-xs text-muted">{o.customer?.email}</p>
                      <p className="mt-1 text-xs text-muted">
                        <span className="font-mono">{o.id.slice(0, 8)}…</span> · {fmtDate(o.createdAt)}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-bold text-primaryDark">${o.total?.toFixed(2)}</p>
                      <span className={`mt-1 inline-block ${orderStatusBadge(o.status)}`}>{o.status}</span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead>
                  <tr className="border-b border-black/5 text-xs uppercase tracking-wider text-muted">
                    <th className="pb-3 pr-4 font-semibold">Order</th>
                    <th className="pb-3 pr-4 font-semibold">Customer</th>
                    <th className="pb-3 pr-4 font-semibold">Date</th>
                    <th className="pb-3 pr-4 font-semibold">Total</th>
                    <th className="pb-3 pr-4 font-semibold">Status</th>
                    <th className="pb-3 font-semibold"></th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((o) => (
                    <tr key={o.id} onClick={() => setExpandedOrder(o)} className="cursor-pointer border-b border-black/5 transition hover:bg-primary/5">
                      <td className="py-3 pr-4 font-mono text-xs text-muted">{o.id.slice(0, 8)}…</td>
                      <td className="py-3 pr-4"><span className="font-medium text-ink">{o.customer?.name}</span>{o.fulfillment === 'pickup' && <span className="ml-1.5 inline-block rounded-full bg-amber-100 px-2 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-amber-800">Pickup</span>}<br /><span className="text-xs text-muted">{o.customer?.email}</span></td>
                      <td className="py-3 pr-4 text-muted">{fmtDate(o.createdAt)}</td>
                      <td className="py-3 pr-4 font-bold text-primaryDark">${o.total?.toFixed(2)}</td>
                      <td className="py-3 pr-4"><span className={orderStatusBadge(o.status)}>{o.status}</span></td>
                      <td className="py-3 text-right">
                        <button type="button" onClick={() => setExpandedOrder(o)} className="rounded-full bg-primary/10 px-4 py-2 text-xs font-semibold text-primaryDark transition hover:bg-primary/20">View</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
        </div>
      </div>
    )
  }

  const summerTierBadge = (tier: SummerReader['tier']) => {
    const map: Record<string, string> = {
      seedling: 'bg-emerald-100 text-emerald-700 border-emerald-200',
      reader: 'bg-primary/10 text-primaryDark border-primary/20',
      scholar: 'bg-secondary/10 text-secondary border-secondary/20',
      none: 'bg-gray-100 text-gray-600 border-gray-200',
    }
    return `rounded-full border px-2.5 py-0.5 text-[11px] font-bold capitalize ${map[tier] ?? map.none}`
  }

  const exportSummerCsv = () => {
    const header = ['Code', 'Child Name', 'Child Age', 'Parent Name', 'Parent Email', 'Parent Phone', 'Country', 'Valid Books', 'Invalid Books', 'Total Logged', 'Level', 'Goal', 'Goal Met', 'Raffle Eligible', 'Eligibility Override']
    const escape = (v: unknown) => {
      const s = v === undefined || v === null ? '' : String(v)
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const rows = summerReaders.map((r) => {
      const lvl = readerLevel(r)
      const g = r.goal ?? LEVEL_GOAL[lvl] ?? 3
      const validBooks = readerValidBooksCount(r)
      const totalLogged = Array.isArray(r.booksLogged) ? r.booksLogged.length : (r.booksCount ?? 0)
      const invalidBooks = totalLogged - validBooks
      const override = typeof r.raffleEligibleOverride === 'boolean' ? (r.raffleEligibleOverride ? 'Eligible' : 'Not eligible') : ''
      return [r.code, r.childName, r.childAge, r.parentName, r.parentEmail, r.parentPhone, r.country, validBooks, invalidBooks, totalLogged, lvl, g, readerGoalMet(r) ? 'Yes' : 'No', readerRaffleEligible(r) ? 'Yes' : 'No', override].map(escape).join(',')
    })
    const csv = [header.join(','), ...rows].join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `eduvate-summer-reads-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }

  const renderSummer = () => {
    const goalsMet = summerReaders.filter((r) => readerGoalMet(r)).length
    // Total valid books logged (only valid books count towards the record).
    const totalValidBooks = summerReaders.reduce((s, r) => s + readerValidBooksCount(r), 0)
    const totalInvalidBooks = summerReaders.reduce(
      (s, r) => s + (Array.isArray(r.booksLogged) ? r.booksLogged.filter((b) => b.valid === false).length : 0),
      0
    )
    // Eligible for the prize draw = goal met AND raffle-eligible (country/override).
    const raffleEntries = summerReaders.filter((r) => readerGoalMet(r) && readerRaffleEligible(r)).length

    // ── Chart data ──
    // Reader distribution by level.
    const LEVEL_LABEL: Record<string, string> = { seedling: 'Early Readers', reader: 'Growing Readers', scholar: 'Confident Readers' }
    const levelData = (['seedling', 'reader', 'scholar'] as const).map((lvl) => ({
      name: LEVEL_LABEL[lvl],
      level: lvl,
      readers: summerReaders.filter((r) => readerLevel(r) === lvl).length,
      met: summerReaders.filter((r) => readerLevel(r) === lvl && readerGoalMet(r)).length,
    }))
    // Reader distribution by country (top 6, rest grouped as "Other").
    const countryCounts = new Map<string, number>()
    summerReaders.forEach((r) => {
      const c = (r.country || '').trim() || 'Unknown'
      countryCounts.set(c, (countryCounts.get(c) ?? 0) + 1)
    })
    const countrySorted = Array.from(countryCounts.entries()).sort((a, b) => b[1] - a[1])
    const countryTop = countrySorted.slice(0, 6).map(([name, readers]) => ({ name, readers }))
    const countryOther = countrySorted.slice(6).reduce((s, [, n]) => s + n, 0)
    const countryData = countryOther > 0 ? [...countryTop, { name: 'Other', readers: countryOther }] : countryTop
    // Raffle eligibility split.
    const eligibleCount = summerReaders.filter((r) => readerRaffleEligible(r)).length
    const eligibilityData = [
      { name: 'Eligible', value: eligibleCount },
      { name: 'Not eligible', value: summerReaders.length - eligibleCount },
    ]
    // Book validity split.
    const bookStatusData = [
      { name: 'Valid (counted)', value: totalValidBooks },
      { name: 'Invalid (off-list)', value: totalInvalidBooks },
    ]
    // Palette (CVD-validated): green, purple, pink, amber.
    const CAT = ['#1a7a3c', '#7c3aed', '#ec4899', '#f59e0b']
    const ELIG_COLORS = ['#1a7a3c', '#cbd5e1']
    const BOOK_COLORS = ['#1a7a3c', '#ec4899']
    const hasData = summerReaders.length > 0

    return (
      <div className="fade-up space-y-6">
        {/* Summary */}
        <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-3 lg:grid-cols-5">
          {[
            { label: 'Total Registered', value: String(summerReaders.length) },
            { label: 'Goals Met', value: String(goalsMet) },
            { label: 'Raffle Entries', value: String(raffleEntries) },
            { label: 'Valid Books', value: String(totalValidBooks) },
            { label: 'Invalid Books', value: String(totalInvalidBooks) },
          ].map((s) => (
            <div key={s.label} className="rounded-2xl bg-white p-5 shadow-xl border border-primary/5">
              <p className="text-xs font-bold uppercase tracking-wider text-muted">{s.label}</p>
              <p className="mt-2 font-display text-2xl gradient-text">{s.value}</p>
            </div>
          ))}
        </div>

        {/* Program insights (charts) */}
        {hasData && (
          <div className="rounded-3xl bg-white p-5 sm:p-6 shadow-xl border border-primary/10">
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-primary/15 to-secondary/15 text-primaryDark">
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M3 3v18h18M7 15l3-4 3 3 4-6" /></svg>
              </span>
              <div>
                <p className="font-display text-base font-bold text-primaryDark">Program insights</p>
                <p className="text-xs text-muted">Reader participation, distribution, and book validity at a glance</p>
              </div>
            </div>

            {/* Group 1: Readers */}
            <p className="mt-6 mb-3 text-[11px] font-bold uppercase tracking-wider text-muted">Readers</p>
            <div className="grid gap-6 lg:grid-cols-2">
              <div className="rounded-2xl border border-black/5 bg-gray-50/60 p-4">
                <p className="text-sm font-bold text-primaryDark">Distribution by level</p>
                <p className="text-xs text-muted">Registered readers and how many have met their goal</p>
                <div className="mt-4 h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={levelData} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e9e9ef" vertical={false} />
                      <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} />
                      <Tooltip cursor={{ fill: 'rgba(0,0,0,0.03)' }} />
                      <Legend wrapperStyle={{ fontSize: 12 }} />
                      <Bar dataKey="readers" name="Registered" fill={CAT[0]} radius={[4, 4, 0, 0]} />
                      <Bar dataKey="met" name="Goal met" fill={CAT[1]} radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="rounded-2xl border border-black/5 bg-gray-50/60 p-4">
                <p className="text-sm font-bold text-primaryDark">Distribution by country</p>
                <p className="text-xs text-muted">Where our readers are joining from</p>
                <div className="mt-4 h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={countryData} layout="vertical" margin={{ top: 8, right: 16, left: 8, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e9e9ef" horizontal={false} />
                      <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} />
                      <YAxis type="category" dataKey="name" width={90} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} />
                      <Tooltip cursor={{ fill: 'rgba(0,0,0,0.03)' }} />
                      <Bar dataKey="readers" name="Readers" fill={CAT[1]} radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>

            {/* Group 2: Books & eligibility */}
            <p className="mt-8 mb-3 text-[11px] font-bold uppercase tracking-wider text-muted">Books &amp; eligibility</p>
            <div className="grid gap-6 lg:grid-cols-2">
              <div className="rounded-2xl border border-black/5 bg-gray-50/60 p-4">
                <p className="text-sm font-bold text-primaryDark">Raffle eligibility</p>
                <p className="text-xs text-muted">Eligible for the draw (US / Nigeria / Canada or admin override)</p>
                <div className="mt-4 h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={eligibilityData} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={50} outerRadius={80} paddingAngle={2} label={(e) => `${e.name}: ${e.value}`} labelLine={false} style={{ fontSize: 11 }}>
                        {eligibilityData.map((_, i) => <Cell key={i} fill={ELIG_COLORS[i]} stroke="#fff" strokeWidth={2} />)}
                      </Pie>
                      <Tooltip />
                      <Legend wrapperStyle={{ fontSize: 12 }} />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="rounded-2xl border border-black/5 bg-gray-50/60 p-4">
                <p className="text-sm font-bold text-primaryDark">Books logged: valid vs invalid</p>
                <p className="text-xs text-muted">Only books from the recommended list count towards the record</p>
                <div className="mt-4 h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={bookStatusData} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={50} outerRadius={80} paddingAngle={2} label={(e) => `${e.name}: ${e.value}`} labelLine={false} style={{ fontSize: 11 }}>
                        {bookStatusData.map((_, i) => <Cell key={i} fill={BOOK_COLORS[i]} stroke="#fff" strokeWidth={2} />)}
                      </Pie>
                      <Tooltip />
                      <Legend wrapperStyle={{ fontSize: 12 }} />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="rounded-3xl bg-white p-5 sm:p-6 shadow-xl border border-primary/10">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={exportSummerCsv}
                disabled={summerReaders.length === 0}
                className="flex items-center gap-1.5 rounded-full border border-primary/20 px-4 py-1.5 text-xs font-bold text-primaryDark transition hover:bg-primary/5 disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M12 10v6m0 0l-3-3m3 3l3-3M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2" /></svg>
                Export CSV
              </button>
              <button
                type="button"
                onClick={() => { setReminderResult(null); setReminderOpen(true) }}
                disabled={summerReaders.length === 0}
                className="flex items-center gap-1.5 rounded-full border border-secondary/30 px-4 py-1.5 text-xs font-bold text-secondary transition hover:bg-secondary/5 disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>
                Reminder Email
              </button>
            </div>
            <button
              type="button"
              onClick={loadSummerReaders}
              className="flex items-center gap-1.5 rounded-full border border-primary/20 px-4 py-1.5 text-xs font-bold text-primaryDark transition hover:bg-primary/5"
            >
              <svg className={`h-4 w-4 ${summerLoading ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
              Refresh
            </button>
          </div>

          {summerLoading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-muted">
              <svg className="h-6 w-6 animate-spin" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>
              Loading registrations…
            </div>
          ) : summerReaders.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/5 text-primary/40">
                <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.746 0 3.332.477 4.5 1.253v13C19.832 18.477 18.246 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" /></svg>
              </div>
              <p className="text-muted">No registrations yet.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-sm">
                <thead>
                  <tr className="border-b border-black/5 text-xs uppercase tracking-wider text-muted">
                    <th className="pb-3 pr-4 font-semibold">Code</th>
                    <th className="pb-3 pr-4 font-semibold">Child</th>
                    <th className="pb-3 pr-4 font-semibold">Parent</th>
                    <th className="pb-3 pr-4 font-semibold">Books</th>
                    <th className="pb-3 pr-4 font-semibold">Level</th>
                    <th className="pb-3 pr-4 font-semibold">Raffle</th>
                    <th className="pb-3 font-semibold"></th>
                  </tr>
                </thead>
                <tbody>
                  {summerReaders.map((r) => {
                    const lvl = readerLevel(r)
                    const g = r.goal ?? LEVEL_GOAL[lvl] ?? 3
                    const met = readerGoalMet(r)
                    const eligible = readerRaffleEligible(r)
                    return (
                    <tr key={r.id} onClick={() => setExpandedReader(r)} className="cursor-pointer border-b border-black/5 transition hover:bg-primary/5">
                      <td className="py-3 pr-4 font-mono text-xs text-muted">{r.code}</td>
                      <td className="py-3 pr-4"><span className="font-medium text-ink">{r.childName}</span>{r.childAge != null && <><br /><span className="text-xs text-muted">Age {r.childAge}</span></>}</td>
                      <td className="py-3 pr-4"><span className="font-medium text-ink">{r.parentName}</span><br /><span className="text-xs text-muted">{r.parentEmail}</span></td>
                      <td className="py-3 pr-4 font-bold text-primaryDark">{readerValidBooksCount(r)}<span className="font-normal text-muted"> / {g}</span></td>
                      <td className="py-3 pr-4">
                        <span className={summerTierBadge(lvl)}>{lvl}</span>
                        {met && <span className="ml-1.5 inline-flex items-center gap-0.5 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700" title="Goal met"><svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={3} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg></span>}
                      </td>
                      <td className="py-3 pr-4">
                        {eligible
                          ? <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700" title={r.country || 'USA / Nigeria / Canada'}>Eligible</span>
                          : <span className="rounded-full border border-gray-200 bg-gray-50 px-2 py-0.5 text-[11px] font-semibold text-gray-500" title={r.country || 'Country not on file'}>Not eligible</span>}
                      </td>
                      <td className="py-3 text-right">
                        <button type="button" onClick={() => setExpandedReader(r)} className="rounded-full bg-primary/10 px-4 py-2 text-xs font-semibold text-primaryDark transition hover:bg-primary/20">View</button>
                      </td>
                    </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    )
  }

  const exportBookRequestsCsv = () => {
    const header = ['Date', 'Book', 'Name', 'Email', 'Phone', 'Quantity', 'Status']
    const escape = (v: unknown) => {
      const s = v === undefined || v === null ? '' : String(v)
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const rows = bookRequests.map((r) => [
      r.createdAt?.seconds ? new Date(r.createdAt.seconds * 1000).toISOString().slice(0, 10) : '',
      r.bookTitle, r.name, r.email, r.phone, r.quantity, r.status || 'requested',
    ].map(escape).join(','))
    const csv = [header.join(','), ...rows].join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `eduvate-book-requests-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }

  const renderBookRequests = () => {
    const totalCopies = bookRequests.reduce((s, r) => s + (r.quantity ?? 0), 0)
    return (
      <div className="fade-up space-y-6">
        <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-3">
          {[
            { label: 'Total Requests', value: String(bookRequests.length) },
            { label: 'Copies Requested', value: String(totalCopies) },
            { label: 'Unique Books', value: String(new Set(bookRequests.map((r) => r.bookTitle)).size) },
          ].map((s) => (
            <div key={s.label} className="rounded-2xl bg-white p-5 shadow-xl border border-primary/5">
              <p className="text-xs font-bold uppercase tracking-wider text-muted">{s.label}</p>
              <p className="mt-2 font-display text-2xl gradient-text">{s.value}</p>
            </div>
          ))}
        </div>

        <div className="rounded-3xl bg-white p-5 sm:p-6 shadow-xl border border-primary/10">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={exportBookRequestsCsv}
              disabled={bookRequests.length === 0}
              className="flex items-center gap-1.5 rounded-full border border-primary/20 px-4 py-1.5 text-xs font-bold text-primaryDark transition hover:bg-primary/5 disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M12 10v6m0 0l-3-3m3 3l3-3M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2" /></svg>
              Export CSV
            </button>
            <button
              type="button"
              onClick={loadBookRequests}
              className="flex items-center gap-1.5 rounded-full border border-primary/20 px-4 py-1.5 text-xs font-bold text-primaryDark transition hover:bg-primary/5"
            >
              <svg className={`h-4 w-4 ${bookRequestsLoading ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
              Refresh
            </button>
          </div>

          {bookRequestsLoading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-muted">
              <svg className="h-6 w-6 animate-spin" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>
              Loading requests…
            </div>
          ) : bookRequests.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/5 text-primary/40">
                <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.746 0 3.332.477 4.5 1.253v13C19.832 18.477 18.246 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" /></svg>
              </div>
              <p className="text-muted">No book requests yet.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-sm">
                <thead>
                  <tr className="border-b border-black/5 text-xs uppercase tracking-wider text-muted">
                    <th className="pb-3 pr-4 font-semibold">Date</th>
                    <th className="pb-3 pr-4 font-semibold">Book</th>
                    <th className="pb-3 pr-4 font-semibold">Requested By</th>
                    <th className="pb-3 pr-4 font-semibold">Phone</th>
                    <th className="pb-3 pr-4 font-semibold">Qty</th>
                  </tr>
                </thead>
                <tbody>
                  {bookRequests.map((r) => (
                    <tr key={r.id} className="border-b border-black/5 transition hover:bg-primary/5">
                      <td className="py-3 pr-4 text-xs text-muted">{r.createdAt?.seconds ? new Date(r.createdAt.seconds * 1000).toLocaleDateString() : '-'}</td>
                      <td className="py-3 pr-4"><span className="font-medium text-ink">{r.bookTitle}</span></td>
                      <td className="py-3 pr-4"><span className="font-medium text-ink">{r.name}</span><br /><span className="text-xs text-muted">{r.email}</span></td>
                      <td className="py-3 pr-4 text-xs text-muted">{r.phone || '-'}</td>
                      <td className="py-3 pr-4 font-bold text-primaryDark">{r.quantity ?? 1}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    )
  }

  const renderInventory = () => (
    <div className="fade-up space-y-6">
      <div className="panel-card rounded-3xl bg-gradient-to-br from-white to-purple-50/50 p-8 shadow-xl border border-purple-200/50">
        <div className="flex items-center gap-4 mb-4">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-primary/20 to-secondary/20 text-primaryDark shadow-soft">
            <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" /></svg>
          </span>
          <div>
            <h2 className="font-display text-2xl gradient-text">Inventory Upload</h2>
            <p className="text-xs text-muted">Add new arrivals or update existing stock</p>
          </div>
        </div>
        <p className="text-sm text-muted mb-4 p-4 bg-primary/5 rounded-xl border border-primary/10">
          <span className="font-semibold text-primaryDark">💡 Tip:</span> Upload an .xlsx file with columns: Title, Category, Publisher, Code, RRP, Discount %, Quantity, Selling Price, Weight (g).
          <span className="block mt-1">Rows are matched to existing stock by <strong>code</strong> (ISBN, barcode, or your own), then title + publisher. Columns you leave out are never overwritten.</span>
        </p>

        {/* How the Quantity column is applied to items that already exist. */}
        <div className="mb-6 rounded-2xl border-2 border-primary/15 bg-white p-4">
          <p className="text-xs font-bold uppercase tracking-wider text-primaryDark mb-3">
            For items already in stock, the Quantity column should:
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {([
              ['add', 'Add to stock', 'New arrivals — quantities are added to what is on the shelf.'],
              ['replace', 'Replace stock count', 'A stocktake — quantities become exactly what the sheet says.']
            ] as const).map(([mode, label, help]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setUploadMode(mode)}
                aria-pressed={uploadMode === mode}
                className={`rounded-xl border-2 p-3 text-left transition-all ${
                  uploadMode === mode
                    ? 'border-primary bg-primary/5 shadow-sm'
                    : 'border-black/10 bg-white hover:border-primary/40'
                }`}
              >
                <span className="flex items-center gap-2">
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${
                      uploadMode === mode ? 'border-primary' : 'border-black/25'
                    }`}
                  >
                    {uploadMode === mode && <span className="h-2 w-2 rounded-full bg-primary" />}
                  </span>
                  <span className="text-sm font-bold text-primaryDark">{label}</span>
                </span>
                <span className="mt-1 block pl-6 text-xs text-muted">{help}</span>
              </button>
            ))}
          </div>
          {uploadMode === 'replace' && (
            <p className="mt-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs font-medium text-amber-800">
              Replace mode overwrites stock counts. Export your stock first if you need a backup.
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <label className="cursor-pointer">
            <input
              type="file"
              accept=".xlsx"
              onChange={handleInventoryUpload}
              className="hidden"
            />
            <span className="inline-flex items-center gap-2 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-semibold text-white shadow-soft hover:shadow-lg hover:-translate-y-0.5 transition-all">
              <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
              </svg>
              Upload File
            </span>
          </label>
          <button
            onClick={handleDownloadTemplate}
            className="rounded-full border-2 border-primary/30 bg-white px-6 py-3 text-sm font-semibold text-primaryDark hover:bg-primary/5 hover:-translate-y-0.5 transition-all shadow-sm"
            type="button"
          >
            Download Template
          </button>
          <button
            onClick={handleExportStock}
            className="rounded-full border-2 border-green-300 bg-white px-6 py-3 text-sm font-semibold text-green-700 hover:bg-green-50 hover:-translate-y-0.5 transition-all shadow-sm"
            type="button"
          >
            <span className="inline-flex items-center gap-2">
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              Export Stock
            </span>
          </button>
          {userRole === 'admin' && (
            <button
              onClick={() => setInventoryScannerOpen(true)}
              className="rounded-full border-2 border-primary/30 bg-white px-6 py-3 text-sm font-semibold text-primaryDark hover:bg-primary/5 hover:-translate-y-0.5 transition-all shadow-sm"
              type="button"
            >
              <span className="inline-flex items-center gap-2">
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M4 12h16" /></svg>
                Scan
              </span>
            </button>
          )}
          {userRole === 'admin' && inventory.length > 0 && (
            <button
              onClick={handleClearInventory}
              className="rounded-full border-2 border-red-300 bg-white px-6 py-3 text-sm font-semibold text-red-700 hover:bg-red-50 hover:-translate-y-0.5 transition-all shadow-sm"
              type="button"
            >
              <span className="inline-flex items-center gap-2">
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
                Clear Inventory
              </span>
            </button>
          )}
          {uploadMessage && (
            <span className="rounded-full bg-green-50 px-4 py-2 text-sm font-medium text-green-700 border border-green-200">
              {uploadMessage}
            </span>
          )}
        </div>
      </div>

      {noCatalogPrompt && (
        <div className="panel-card rounded-2xl bg-amber-50 border border-amber-200 p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm text-amber-800">
            <svg className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M4.93 19h14.14A2 2 0 0021 16.7L13.7 5.3a2 2 0 00-3.4 0L3 16.7A2 2 0 004.93 19z" /></svg>
            <span>No catalog entry for &quot;{noCatalogPrompt.title}&quot;.</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => { const item = noCatalogPrompt; setNoCatalogPrompt(null); openCatalogFormFromInventory(item) }}
              className="rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2 text-sm font-bold text-white shadow-md hover:shadow-lg hover:-translate-y-0.5 transition-all"
            >
              Add images &amp; description
            </button>
            <button
              type="button"
              onClick={() => setNoCatalogPrompt(null)}
              className="rounded-full border-2 border-amber-300 px-4 py-2 text-sm font-bold text-amber-800 hover:bg-amber-100 transition-colors"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* One-time backfill of the unified code field onto older docs. */}
      {userRole === 'admin' && itemsNeedingCodeMigration.length > 0 && (
        <div className="panel-card rounded-2xl border-2 border-blue-300 bg-blue-50 p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-200 text-blue-800">
              <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M4 12h16" />
              </svg>
            </span>
            <div>
              <p className="text-sm font-bold text-blue-900">
                {itemsNeedingCodeMigration.length} item{itemsNeedingCodeMigration.length === 1 ? '' : 's'} still store the old SKU/ISBN pair
              </p>
              <p className="text-xs text-blue-800">
                SKU and ISBN are now one <strong>Code</strong> field. Save it to these items so scanning and online orders resolve consistently.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleMigrateCodes}
            disabled={mergingGroup !== null}
            className="shrink-0 rounded-full bg-blue-600 px-5 py-2.5 text-xs font-bold text-white shadow-soft transition-all hover:bg-blue-700 hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
          >
            {mergingGroup === '__migrate__' ? 'Saving…' : 'Save code field'}
          </button>
        </div>
      )}

      {/* Duplicate review: groups sharing a code or title+publisher. */}
      {userRole === 'admin' && duplicateGroups.length > 0 && (
        <div id="inventory-duplicates" className="panel-card overflow-hidden rounded-3xl bg-white shadow-xl border-2 border-amber-300 scroll-mt-24">
          <div className="flex flex-wrap items-center justify-between gap-3 bg-amber-50 px-6 py-5">
            <button
              type="button"
              onClick={() => setShowDuplicates((v) => !v)}
              aria-expanded={showDuplicates}
              aria-controls="inventory-duplicates-list"
              className="flex flex-1 items-center gap-3 text-left"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-amber-200 text-amber-800">
                <svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
              </span>
              <div className="flex-1">
                <h3 className="font-display text-xl text-amber-900">
                  {duplicateGroups.length} possible duplicate{duplicateGroups.length === 1 ? '' : ' groups'}
                </h3>
                <p className="text-xs font-medium text-amber-800">
                  {duplicateGroups.reduce((n, g) => n + g.items.length, 0)} entries share a code or title
                  {safeDuplicateGroups.length > 0 && (
                    <> · <strong>{safeDuplicateGroups.length}</strong> can be merged automatically</>
                  )}
                  {duplicateGroups.length - safeDuplicateGroups.length > 0 && (
                    <> · <strong>{duplicateGroups.length - safeDuplicateGroups.length}</strong> need review</>
                  )}
                </p>
              </div>
              <svg
                className={`h-5 w-5 shrink-0 text-amber-800 transition-transform ${showDuplicates ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {safeDuplicateGroups.length > 0 && (
              <button
                type="button"
                onClick={handleMergeAllSafe}
                disabled={mergingGroup !== null}
                className="shrink-0 rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2.5 text-xs font-bold text-white shadow-soft transition-all hover:shadow-lg hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
              >
                {mergingGroup === '__all__'
                  ? 'Merging…'
                  : `Merge ${safeDuplicateGroups.length} safe group${safeDuplicateGroups.length === 1 ? '' : 's'}`}
              </button>
            )}
          </div>

          {showDuplicates && (
            <div id="inventory-duplicates-list" className="divide-y divide-amber-200/60">
              {duplicateGroups.map((group) => {
                const totalQty = group.items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0)
                const safe = isSafeMerge(group.items)
                return (
                  <div key={group.id} className="px-6 py-5">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-primaryDark">{group.items[0].title}</span>
                        <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800 border border-amber-300">
                          {group.reason}
                        </span>
                        <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-[11px] font-bold text-gray-600 border border-gray-200">
                          {group.items.length} entries · {totalQty} total qty
                        </span>
                        {safe ? (
                          <span
                            title="No field holds two different real values, so merging loses nothing."
                            className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700 border border-emerald-200"
                          >
                            Safe to merge
                          </span>
                        ) : (
                          <span
                            title="These rows disagree on a selling price, code, publisher, or category. Check which is correct before merging."
                            className="rounded-full bg-red-50 px-2.5 py-0.5 text-[11px] font-bold text-red-700 border border-red-200"
                          >
                            Needs review
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleMergeDuplicates(group)}
                        disabled={mergingGroup !== null}
                        className="rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2 text-xs font-bold text-white shadow-soft transition-all hover:shadow-lg hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
                      >
                        {mergingGroup === group.id ? 'Merging…' : 'Merge into one'}
                      </button>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[720px] text-xs">
                        <thead>
                          <tr className="text-left text-[10px] font-bold uppercase tracking-wider text-muted">
                            <th className="py-2 pr-3">Title</th>
                            <th className="py-2 pr-3">Publisher</th>
                            <th className="py-2 pr-3">Category</th>
                            <th className="py-2 pr-3">Code</th>
                            <th className="py-2 pr-3">Alt code</th>
                            <th className="py-2 pr-3 text-right">Qty</th>
                            <th className="py-2 pr-3 text-right">Disc %</th>
                            <th className="py-2 pr-3 text-right">Weight</th>
                            <th className="py-2 text-right">Price</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-black/5">
                          {group.items.map((item) => {
                            // Grey out what this row is missing — makes it obvious
                            // which entry is the thin duplicate.
                            const missing = 'text-red-500 font-semibold'
                            const placeholder = isPlaceholderPriced(item)
                            return (
                              <tr key={item.id} className={placeholder ? 'opacity-70' : ''}>
                                <td className="py-2 pr-3 font-medium">
                                  {item.title}
                                  {placeholder && (
                                    <span
                                      title="No discount and RRP equals the selling price — imported without cost data. The other row's values win."
                                      className="ml-1.5 rounded-full bg-gray-100 px-1.5 py-0.5 text-[9px] font-bold text-gray-500 border border-gray-200 align-middle"
                                    >
                                      no cost data
                                    </span>
                                  )}
                                </td>
                                <td className={`py-2 pr-3 ${item.publisher ? 'text-muted' : missing}`}>{item.publisher || 'missing'}</td>
                                <td className="py-2 pr-3 text-muted">{item.category}</td>
                                <td className={`py-2 pr-3 ${item.code ? 'text-muted' : missing}`}>{item.code || 'missing'}</td>
                                <td className={`py-2 pr-3 ${item.altCode ? 'text-muted' : 'text-muted/40'}`}>{item.altCode || '—'}</td>
                                <td className="py-2 pr-3 text-right font-bold">{item.quantity}</td>
                                <td className={`py-2 pr-3 text-right ${item.discount > 0 ? '' : missing}`}>{item.discount > 0 ? `${item.discount}%` : 'missing'}</td>
                                <td className={`py-2 pr-3 text-right ${item.weight > 0 ? '' : missing}`}>{item.weight > 0 ? `${formatNumber(item.weight)} g` : 'missing'}</td>
                                <td className="py-2 text-right font-bold text-primaryDark">${formatNumber(item.sellingPrice)}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                    <p className="mt-2 text-[11px] text-muted">
                      Merging sums the quantities and keeps the first non-empty value for every other field.
                    </p>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="panel-card overflow-hidden rounded-3xl bg-white shadow-xl border border-primary/10">
        <div className="bg-gradient-to-r from-primary/5 to-secondary/5 px-6 py-5 border-b border-primary/10">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <h3 className="font-display text-2xl gradient-text">Current Stock</h3>
            <div className="flex items-center gap-3">
              <span className="text-xs font-bold uppercase tracking-wider text-muted">Total items:</span>
              <span className="rounded-full bg-white px-4 py-2 text-sm font-bold text-primaryDark shadow-sm border border-primary/10">{inventory.length}</span>
              {userRole === 'admin' && (
                <button
                  onClick={openAddInventoryItem}
                  className="rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2 text-xs font-bold text-white shadow-soft hover:shadow-lg hover:-translate-y-0.5 transition-all"
                  type="button"
                >
                  + Add Item
                </button>
              )}
            </div>
          </div>
          <div className="mt-4 flex items-center gap-3">
            <div className="relative flex-1">
              <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-primary/40">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </span>
              <input
                type="text"
                value={inventorySearch}
                onChange={(event) => setInventorySearch(event.target.value)}
                placeholder="Search stock by title, publisher, category, or code..."
                className="w-full rounded-2xl border-2 border-primary/20 bg-white pl-11 pr-11 py-3 text-sm font-medium hover:border-primary/40 focus:border-primary focus:outline-none transition-colors shadow-sm"
              />
              {inventorySearch && (
                <button
                  type="button"
                  onClick={() => setInventorySearch('')}
                  aria-label="Clear search"
                  className="absolute right-3 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full text-muted transition hover:bg-primary/10 hover:text-primaryDark"
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              )}
            </div>
            {inventorySearch.trim() && (
              <span className="whitespace-nowrap text-xs font-semibold text-muted">
                {sortedInventory.length} match{sortedInventory.length === 1 ? '' : 'es'}
              </span>
            )}
          </div>
          <p className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-muted">
            <svg className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M8 9l-4 3 4 3m8-6l4 3-4 3" />
            </svg>
            Scroll sideways with the bar above the table · drag a divider between headers to resize · double-click a divider to reset it
            {Object.keys(colWidths).length > 0 && (
              <button
                type="button"
                onClick={resetColWidths}
                className="rounded-full border border-primary/30 px-2.5 py-0.5 text-[11px] font-bold text-primaryDark transition-colors hover:bg-primary/5"
              >
                Reset widths
              </button>
            )}
          </p>
        </div>
        {/* Phones get cards: the table is ~1,450px wide, so on a 360px screen
            the title scrolled away from its price, stock and buttons. */}
        <ul className="md:hidden divide-y divide-black/5">
          {sortedInventory.map((item) => (
            <li key={item.id} className="px-4 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold text-sm text-gray-800 line-clamp-2">{item.title}</p>
                  <p className="mt-0.5 text-xs text-muted truncate">
                    {item.category}{item.publisher ? ` · ${item.publisher}` : ''}
                  </p>
                  <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                    {item.code ? (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 font-bold text-emerald-700 border border-emerald-200">{item.code}</span>
                    ) : (
                      <span className="rounded-full bg-gray-100 px-2 py-0.5 font-bold text-gray-500 border border-gray-200">No code</span>
                    )}
                    {duplicateIds.has(item.id) && (
                      <span className="rounded-full bg-red-50 px-2 py-0.5 font-bold text-red-700 border border-red-200">Duplicate</span>
                    )}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="font-bold text-primaryDark">${formatNumber(item.sellingPrice)}</p>
                  {item.discount > 0 && <p className="text-[11px] text-muted line-through">${formatNumber(item.rrp)}</p>}
                  <span className={`mt-1 inline-block rounded-full px-2.5 py-0.5 text-xs font-bold ${
                    item.quantity <= 5
                      ? 'bg-red-100 text-red-700 border border-red-200'
                      : item.quantity <= restockThreshold
                      ? 'bg-amber-100 text-amber-700 border border-amber-200'
                      : 'bg-green-100 text-green-700 border border-green-200'
                  }`}>
                    {item.quantity} in stock
                  </span>
                </div>
              </div>
              {userRole === 'admin' && (
                <div className="mt-2 grid grid-cols-4 gap-2">
                  <button type="button" onClick={() => openEditInventoryItem(item)} className="min-h-[40px] rounded-xl bg-blue-50 text-xs font-bold text-blue-700 border border-blue-200">Edit</button>
                  {item.code ? (
                    <button type="button" onClick={() => handleUnbindCode(item)} className="min-h-[40px] rounded-xl bg-amber-50 text-xs font-bold text-amber-700 border border-amber-200">Unbind</button>
                  ) : (
                    <button type="button" onClick={() => setBindTargetItem(item)} className="min-h-[40px] rounded-xl bg-purple-50 text-xs font-bold text-primaryDark border border-primary/30">Bind</button>
                  )}
                  <button type="button" onClick={() => openBarcodeLabel(item)} className="min-h-[40px] rounded-xl bg-pink-50 text-xs font-bold text-secondary border border-secondary/30" aria-label={`Print barcode label for ${item.title}`}>Label</button>
                  <button type="button" onClick={() => handleDeleteInventoryItem(item)} className="min-h-[40px] rounded-xl bg-red-50 text-xs font-bold text-red-700 border border-red-200" aria-label={`Delete ${item.title}`}>Delete</button>
                </div>
              )}
            </li>
          ))}
          {sortedInventory.length === 0 && (
            <li className="px-6 py-10 text-center text-sm text-muted">
              {inventorySearch.trim() ? <>No items match &ldquo;{inventorySearch.trim()}&rdquo;.</> : 'No inventory items yet.'}
            </li>
          )}
        </ul>

        {/* Scrollbar above the header, mirroring the table's. Without it the
            only horizontal scrollbar sits below ~350 rows, off-screen. */}
        <div
          ref={topScrollRef}
          onScroll={syncScroll('top')}
          className="hidden md:block inv-scroll overflow-x-auto overflow-y-hidden border-b border-primary/10"
          aria-hidden="true"
        >
          <div style={{ width: totalTableWidth, minWidth: '100%', height: 1 }} />
        </div>

        {/* Horizontal scroller. table-fixed + an explicit colgroup is what lets
            the drag handles set real widths; without it the browser re-flows
            every column whenever cell content changes. */}
        <div
          ref={tableScrollRef}
          onScroll={syncScroll('table')}
          className="hidden md:block inv-scroll overflow-x-auto overscroll-x-contain"
        >
          <table className="text-sm table-fixed" style={{ width: totalTableWidth, minWidth: '100%' }}>
            <colgroup>
              {INVENTORY_COLUMNS.map((c) => (
                <col key={c.id} style={{ width: columnWidth(c.id, c.width) }} />
              ))}
              {userRole === 'admin' &&
                ACTION_COLUMNS.map((c) => (
                  <col key={c.id} style={{ width: columnWidth(c.id, c.width) }} />
                ))}
            </colgroup>
            <thead className="sticky top-0 z-20 bg-gradient-to-r from-purple-50 to-pink-50 text-left shadow-sm">
              <tr>
                {INVENTORY_COLUMNS.map((c) => (
                  <th
                    key={c.id}
                    className={`relative px-3 sm:px-4 py-3 sm:py-4 ${
                      c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : 'text-left'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleInventorySort(c.sortKey)}
                      className="inline-flex max-w-full items-center truncate text-xs font-bold uppercase tracking-wider text-primaryDark hover:text-primary transition-colors cursor-pointer select-none"
                    >
                      <span className="truncate">{c.label}</span>
                      <SortIcon col={c.sortKey} />
                    </button>
                    <ColumnResizer col={c.id} />
                  </th>
                ))}
                {userRole === 'admin' && (
                  <>
                    {/* Actions split by intent so the column stops wrapping into
                        an unpredictable pile of pills. */}
                    <th className="relative px-3 sm:px-4 py-3 sm:py-4 text-center">
                      <span className="text-xs font-bold uppercase tracking-wider text-primaryDark">Code</span>
                      <ColumnResizer col="code" />
                    </th>
                    <th className="relative px-3 sm:px-4 py-3 sm:py-4 text-center">
                      <span className="text-xs font-bold uppercase tracking-wider text-primaryDark">Manage</span>
                      <ColumnResizer col="manage" />
                    </th>
                  </>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5">
              {sortedInventory.map((item, index) => (
                <tr key={item.id} className={`hover:bg-primary/5 transition-colors ${index % 2 === 0 ? 'bg-white' : 'bg-gray-50/50'}`}>
                  <td className="px-3 sm:px-4 py-3 sm:py-4 font-medium">
                    <span className="block truncate" title={item.title}>{item.title}</span>
                    <span className="mt-1 flex flex-wrap items-center gap-1">
                      {item.code ? (
                        <span
                          title={item.altCode ? `Also recognised: ${item.altCode}` : undefined}
                          className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700 border border-emerald-200"
                        >
                          <svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M4 12h16" /></svg>
                          {item.code}
                          {item.altCode && <span className="opacity-60">+1</span>}
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-bold text-gray-500 border border-gray-200">
                          No code
                        </span>
                      )}
                      {duplicateIds.has(item.id) && (
                        <button
                          type="button"
                          onClick={() => { setShowDuplicates(true); document.getElementById('inventory-duplicates')?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }}
                          title="This item shares a code or title with another entry. Click to review."
                          className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-bold text-red-700 border border-red-200 hover:bg-red-100 transition-colors"
                        >
                          <svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
                          Duplicate
                        </button>
                      )}
                    </span>
                  </td>
                  <td className="px-3 sm:px-4 py-3 sm:py-4">
                    <span className="rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-primaryDark border border-primary/20 whitespace-nowrap">
                      {item.category}
                    </span>
                  </td>
                  <td className="px-3 sm:px-4 py-3 sm:py-4 text-muted truncate">{item.publisher || <span className="text-red-400">—</span>}</td>
                  <td className="px-3 sm:px-4 py-3 sm:py-4 text-right font-semibold whitespace-nowrap">${formatNumber(item.rrp)}</td>
                  <td className="px-3 sm:px-4 py-3 sm:py-4 text-center">
                    {item.discount > 0 ? (
                      <span className="rounded-full bg-green-100 px-3 py-1 text-xs font-bold text-green-700 border border-green-200">
                        {item.discount}%
                      </span>
                    ) : (
                      <span className="text-muted">-</span>
                    )}
                  </td>
                  <td className="px-3 sm:px-4 py-3 sm:py-4 text-right font-bold text-primaryDark whitespace-nowrap">${formatNumber(item.sellingPrice)}</td>
                  <td className="px-3 sm:px-4 py-3 sm:py-4 text-center">
                    <span className={`inline-block rounded-full px-3 py-1 text-xs font-bold ${
                      item.quantity <= 5
                        ? 'bg-red-100 text-red-700 border border-red-200'
                        : item.quantity <= restockThreshold
                        ? 'bg-amber-100 text-amber-700 border border-amber-200'
                        : 'bg-green-100 text-green-700 border border-green-200'
                    }`}>
                      {item.quantity}
                    </span>
                  </td>
                  <td className="px-3 sm:px-4 py-3 sm:py-4 text-right text-muted whitespace-nowrap">
                    {item.weight ? `${formatNumber(item.weight)} g` : <span className="text-red-400">—</span>}
                  </td>
                  {userRole === 'admin' && (
                    <>
                      {/* Code: everything that touches the item's identity. */}
                      <td className="px-3 sm:px-4 py-3 sm:py-4">
                        <div className="flex items-center justify-center gap-1.5">
                          {item.code ? (
                            <button
                              onClick={() => handleUnbindCode(item)}
                              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200 hover:bg-amber-100 transition-colors whitespace-nowrap"
                              type="button"
                              aria-label={`Unbind code from ${item.title}`}
                            >
                              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1M4 4l16 16" />
                              </svg>
                              Unbind
                            </button>
                          ) : (
                            <button
                              onClick={() => setBindTargetItem(item)}
                              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px] font-bold bg-purple-50 text-primaryDark border border-primary/30 hover:bg-purple-100 transition-colors whitespace-nowrap"
                              type="button"
                              aria-label={`Bind a code to ${item.title}`}
                            >
                              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M4 12h16" />
                              </svg>
                              Bind
                            </button>
                          )}
                          <button
                            onClick={() => openBarcodeLabel(item)}
                            className="inline-flex items-center justify-center rounded-full p-1.5 bg-pink-50 text-secondary border border-secondary/30 hover:bg-pink-100 transition-colors"
                            type="button"
                            title="Print barcode label"
                            aria-label={`Print barcode label for ${item.title}`}
                          >
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                              <path strokeLinecap="round" d="M4 5v14M7 5v14M10 5v14M14 5v14M16 5v14M20 5v14" />
                            </svg>
                          </button>
                        </div>
                      </td>

                      {/* Manage: full record edit and removal. */}
                      <td className="px-3 sm:px-4 py-3 sm:py-4">
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            onClick={() => openEditInventoryItem(item)}
                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px] font-bold bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 transition-colors"
                            type="button"
                            aria-label={`Edit ${item.title}`}
                          >
                            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                            </svg>
                            Edit
                          </button>
                          <button
                            onClick={() => handleDeleteInventoryItem(item)}
                            className="inline-flex items-center justify-center rounded-full p-1.5 bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 transition-colors"
                            type="button"
                            title="Delete item"
                            aria-label={`Delete ${item.title}`}
                          >
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                            </svg>
                          </button>
                        </div>
                      </td>
                    </>
                  )}
                </tr>
              ))}
              {sortedInventory.length === 0 && (
                <tr>
                  <td
                    colSpan={INVENTORY_COLUMNS.length + (userRole === 'admin' ? ACTION_COLUMNS.length : 0)}
                    className="px-6 py-10 text-center text-sm text-muted"
                  >
                    {inventorySearch.trim()
                      ? <>No items match &ldquo;{inventorySearch.trim()}&rdquo;.</>
                      : 'No inventory items yet.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )

  const renderPosCartLines = () =>
    cartItems.map((item) => (
    <div key={item.itemId} className="p-3 rounded-xl bg-gradient-to-r from-purple-50/30 to-pink-50/30 border border-primary/10">
      <div className="flex items-start justify-between mb-3">
        <div className="flex-1 min-w-0 pr-2">
          <h4 className="font-bold text-sm text-gray-800 mb-1">{item.title}</h4>
          <p className="text-xs text-muted">${formatNumber(item.price)} each</p>
        </div>
        <button
          onClick={() => handleRemoveFromCart(item.itemId)}
          className="-mr-1 -mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 transition-colors"
          type="button"
          aria-label={`Remove ${item.title}`}
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {/* − stops at 1: removing a line is the × button's job, so a
              mis-tap can't silently drop a book from the sale. */}
          <button
            onClick={() => handleUpdateCartQuantity(item.itemId, item.quantity - 1)}
            className="flex h-10 w-10 items-center justify-center rounded-lg bg-white border-2 border-primary/20 hover:border-primary/40 transition-colors disabled:opacity-40"
            type="button"
            disabled={item.quantity <= 1}
            aria-label={`One fewer ${item.title}`}
          >
            <span className="text-sm font-bold">−</span>
          </button>
          <span className="w-8 text-center font-bold text-sm">{item.quantity}</span>
          <button
            onClick={() => handleUpdateCartQuantity(item.itemId, item.quantity + 1)}
            className="flex h-10 w-10 items-center justify-center rounded-lg bg-white border-2 border-primary/20 hover:border-primary/40 transition-colors"
            type="button"
            aria-label={`One more ${item.title}`}
          >
            <span className="text-sm font-bold">+</span>
          </button>
        </div>
        <span className="text-base font-bold text-primary">
          ${formatNumber(item.price * item.quantity)}
        </span>
      </div>
    </div>
  ))

  // Payment method, discount and totals: shown in the cart card and in the phone cart sheet.
  const renderPosCheckoutDetails = () => (
    <>
    {/* Payment Method */}
    <div className="mb-6">
      <p className="block text-sm font-bold text-gray-700 mb-3">Payment Method</p>
      <PaymentMethodPicker value={paymentMethod} onChange={setPaymentMethod} />
      <PaymentQrPanel method={paymentMethod} amount={totalWithFee} />
    </div>

    {/* Discount */}
    <div className="mb-6">
      <label className="block text-sm font-bold text-gray-700 mb-3">Discount (Optional)</label>
      <div className="grid grid-cols-2 gap-2 mb-3">
        <button
          onClick={() => setDiscountType('percentage')}
          className={`py-3 rounded-xl text-xs font-bold border-2 transition-all ${
            discountType === 'percentage'
              ? 'bg-gradient-to-r from-primary to-secondary text-white border-transparent shadow-md'
              : 'bg-white text-gray-700 border-primary/20 hover:border-primary/40'
          }`}
          type="button"
        >
          % Percentage
        </button>
        <button
          onClick={() => setDiscountType('amount')}
          className={`py-3 rounded-xl text-xs font-bold border-2 transition-all ${
            discountType === 'amount'
              ? 'bg-gradient-to-r from-primary to-secondary text-white border-transparent shadow-md'
              : 'bg-white text-gray-700 border-primary/20 hover:border-primary/40'
          }`}
          type="button"
        >
          $ Amount
        </button>
      </div>
      <div className="relative">
        <input
          type="number"
          min={0}
          max={discountType === 'percentage' ? 100 : cartTotal}
          step={discountType === 'percentage' ? 1 : 0.01}
          inputMode="decimal"
          value={discount || ''}
          onChange={(e) => {
            // Clamp as typed so the label never reads "150%" while the
            // maths quietly caps it at 100.
            const raw = Math.max(0, Number(e.target.value) || 0)
            setDiscount(discountType === 'percentage' ? Math.min(100, raw) : Math.min(cartTotal, raw))
          }}
          placeholder={discountType === 'percentage' ? 'Enter percentage (0-100)' : 'Enter amount'}
          className="w-full rounded-xl border-2 border-primary/20 px-4 py-2.5 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors pr-10"
        />
        <span className="absolute right-4 top-1/2 -translate-y-1/2 text-sm font-bold text-muted">
          {discountType === 'percentage' ? '%' : '$'}
        </span>
      </div>
      {discount > 0 && (
        <p className="text-xs text-green-600 mt-2 font-medium">
          💰 Discount: -${formatNumber(discountAmount)}
        </p>
      )}
    </div>

    {/* Totals */}
    <div className="space-y-3 mb-6 p-4 rounded-2xl bg-gradient-to-br from-purple-50 to-pink-50">
      <div className="flex justify-between text-sm text-gray-700">
        <span>Subtotal</span>
        <span className="font-semibold">${formatNumber(cartTotal)}</span>
      </div>
      {discount > 0 && (
        <div className="flex justify-between text-sm text-green-600">
          <span>Discount ({discountType === 'percentage' ? `${discount}%` : `$${formatNumber(discount)}`})</span>
          <span className="font-semibold">-${formatNumber(discountAmount)}</span>
        </div>
      )}
      {paymentType === 'Card' && (
        <div className="flex justify-between text-sm text-amber-600">
          <span>Card Fee (3%)</span>
          <span className="font-semibold">${formatNumber(convenienceFee)}</span>
        </div>
      )}
      <div className="flex justify-between text-xl font-bold text-gray-800 pt-3 border-t-2 border-primary/20">
        <span>Total</span>
        <span className="gradient-text">${formatNumber(totalWithFee)}</span>
      </div>
    </div>
    </>
  )

  const renderPOS = () => (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 pb-28 lg:pb-0">
      {/* Left Column: Search & Browse */}
      <div className="lg:col-span-2 space-y-6">
        {/* Event Selection Card */}
        <div className="panel-card rounded-3xl bg-white p-6 shadow-xl border border-primary/10">
          <div className="flex items-center gap-3 mb-4">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-purple-100 to-pink-100 text-primaryDark">
              <svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M12 3a9 9 0 100 18 9 9 0 000-18zm0 5a4 4 0 100 8 4 4 0 000-8zm0 3a1 1 0 100 2 1 1 0 000-2z" /></svg>
            </div>
            {isCashier ? (
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-gray-700">Selling at</p>
                <p id="pos-event" tabIndex={-1} className="truncate font-display text-lg text-primaryDark">
                  {!cashierReady ? 'Loading…' : cashierBlocked ? 'No open event' : posGroupName}
                </p>
                <p className="text-xs text-muted">Set by your admin</p>
              </div>
            ) : (
            <div className="flex-1">
              <label htmlFor="pos-event" className="block text-sm font-bold text-gray-700 mb-1">Select Event</label>
              <select
                id="pos-event"
                value={selectedEventId}
                onChange={(event) => setSelectedEventId(event.target.value)}
                className="w-full rounded-xl border-2 border-primary/20 px-4 py-2.5 text-sm font-medium hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
              >
                <option value="">Choose an event...</option>
                <option value="general">💰 General Sales (No Event)</option>
                {eventsNewestFirst
                  .filter((event) => event.status === 'active' && posEventAllowed(event))
                  .map((event) => (
                    <option key={event.id} value={event.id}>
                      🎪 {event.name}{hasEventStock(event) ? ' (book fair stock)' : ''}
                    </option>
                  ))}
              </select>
            </div>
            )}
          </div>
          {/* Which stock this sale comes out of, so nobody wonders why the
              list changed: a book fair sells only what was moved to it. */}
          {cashierBlocked ? (
            <p role="alert" className="mb-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-red-700">
              {cashierEvent ? `${cashierEvent.name} is closed` : 'Your event was removed'}, so sales can&apos;t be recorded.
              Ask your admin to assign you to an open event.
            </p>
          ) : (
            <p className={`mb-2 rounded-xl border px-3 py-2 text-xs font-semibold ${posFair ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-primary/10 bg-primary/5 text-primaryDark'}`}>
              {posFair
                ? `Selling from ${posFair.name}'s book fair stock (${fairCopiesOnHand(posFair)} copies left).`
                : 'Selling from main inventory.'}
            </p>
          )}
          {posGeneralWhileEventActive && !isCashier && (
            <p className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
              {activePosEvents.map((e) => e.name).join(', ')} {activePosEvents.length === 1 ? 'is' : 'are'} running, but sales are going to General Sales. Pick the event above if you are selling there.
            </p>
          )}
          {selectedEventId && selectedEventId !== 'general' && (
            <button
              onClick={() => {
                const ev = events.find((e) => e.id === selectedEventId)
                if (ev) setViewingOrderHistory(ev)
              }}
              className="mt-3 w-full inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-50 to-orange-50 px-4 py-2.5 text-xs font-bold text-amber-700 border border-amber-200 hover:shadow-md transition-all"
              type="button"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01" /></svg>
              View Order History
            </button>
          )}
        </div>

        {!demoMode && user?.uid && (
          <MySalesCard
            sales={salesBySeller[user.uid] ?? { today: emptyTotals(), all: emptyTotals() }}
            recent={allPosOrders
              .filter((o) => o.soldBy === user.uid)
              .sort(byNewestTimestamp)
              .slice(0, 8)
              .map((o) => ({
                id: o.id,
                timestamp: o.timestamp,
                total: o.total || 0,
                copies: (o.items ?? []).reduce((sum, i) => sum + (i.quantity || 0), 0),
                paymentType: paymentLabel(o),
                group: o.eventId === 'general' ? 'General Sales' : events.find((e) => e.id === o.eventId)?.name ?? 'Event'
              }))}
          />
        )}

        {/* Search & Catalog Card */}
        <div className="panel-card rounded-3xl bg-white p-4 sm:p-6 shadow-xl border border-primary/10">
          {/* Pinned under the header while the product list scrolls, so Search
              and Scan are always in reach without scrolling back to the top. */}
          <div className="sticky top-[71px] z-30 -mx-4 -mt-4 mb-4 flex items-stretch gap-2 rounded-t-3xl border-b border-primary/10 bg-white/95 px-4 py-3 backdrop-blur sm:-mx-6 sm:-mt-6 sm:mb-6 sm:gap-3 sm:px-6 sm:py-4">
            <div className="relative min-w-0 flex-1">
              <input
                id="pos-search"
                type="search"
                enterKeyHint="search"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                aria-label="Search products"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Search title, ISBN, publisher..."
                className="w-full h-full min-h-[52px] rounded-2xl border-2 border-primary/20 px-4 py-3 pr-11 text-base sm:text-sm font-medium hover:border-primary/40 focus:border-primary focus:outline-none transition-colors shadow-sm"
              />
              <div className="absolute right-4 top-1/2 -translate-y-1/2 text-primary/40">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </div>
            </div>
            {/* Scan to cart: an alternative to typing a search. Scans a bound
                QR/ISBN and, after confirmation, adds that book to the cart. */}
            <button
              type="button"
              onClick={() => setPosScannerOpen(true)}
              title="Scan a book's QR/barcode to add it to the cart"
              aria-label="Scan to cart"
              className="flex min-w-[64px] flex-col items-center justify-center gap-1 whitespace-nowrap rounded-2xl bg-gradient-to-r from-primary to-secondary px-3 text-white shadow-md transition-all hover:-translate-y-0.5 hover:shadow-lg sm:px-5"
            >
              <svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M4 12h16" /></svg>
              <span className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wide">Scan<span className="hidden sm:inline"> to cart</span></span>
            </button>
          </div>

          {/* Product Grid */}
          {/* Bounded scroll box on desktop only: on a phone a nested scroller
              traps the thumb, so the list just flows with the page. */}
          <div className="space-y-3 lg:max-h-[500px] lg:overflow-y-auto lg:pr-2 custom-scrollbar">
            {filteredInventory.length ? (
              filteredInventory.map((item) => (
                <div
                  key={item.id}
                  className="group flex items-center gap-3 sm:gap-4 p-3 sm:p-4 rounded-2xl bg-gradient-to-r from-purple-50/50 to-pink-50/50 hover:from-purple-50 hover:to-pink-50 border border-primary/10 hover:border-primary/20 hover:shadow-md transition-all duration-200"
                >
                  <div className="flex-1 min-w-0">
                    <h4 className="font-bold text-gray-800 text-sm mb-1 line-clamp-2 sm:truncate">{item.title}</h4>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                      <span className="px-2 py-1 rounded-full bg-white/80 border border-primary/10">
                        {item.category}
                      </span>
                      <span className={`font-semibold ${item.quantity <= 5 ? 'text-red-600' : 'text-green-600'}`}>
                        {item.quantity > 0 ? `${item.quantity} in stock` : 'Out of stock'}
                      </span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-lg sm:text-xl font-bold text-primary mb-2">${formatNumber(item.sellingPrice)}</p>
                    <button
                      onClick={() => handleAddToCart(item.id)}
                      className="min-h-[44px] rounded-xl bg-gradient-to-r from-primary to-secondary px-5 py-2.5 text-sm font-bold text-white hover:shadow-lg hover:-translate-y-0.5 transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed disabled:transform-none"
                      type="button"
                      disabled={item.quantity === 0}
                    >
                      <span className="mr-1">+</span> Add
                    </button>
                  </div>
                </div>
              ))
            ) : (
              <div className="text-center py-16 flex flex-col items-center">
                <svg className="h-14 w-14 mb-4 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                  {searchQuery ? (
                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                  ) : (
                    <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
                  )}
                </svg>
                <p className="text-gray-500 font-medium">
                  {searchQuery ? 'No products found' : 'Start searching to browse products'}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Right Column: Cart & Checkout */}
      <div className="space-y-6">
        {/* Shopping Cart Card */}
        <div id="pos-cart" className="panel-card scroll-mt-24 rounded-3xl bg-white p-5 sm:p-6 shadow-xl border border-primary/10 lg:sticky lg:top-24">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-purple-100 to-pink-100 text-primaryDark">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
              </div>
              <h3 className="text-lg font-bold text-gray-800">Cart</h3>
            </div>
            {cartItems.length > 0 && (
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-gradient-to-r from-primary to-secondary text-xs font-bold text-white shadow-md">
                {cartItems.length}
              </span>
            )}
          </div>

          {/* Cart Items */}
          <div className="space-y-3 mb-6 lg:max-h-[300px] lg:overflow-y-auto lg:pr-2 custom-scrollbar">
            {cartItems.length ? (
              renderPosCartLines()
            ) : (
              <div className="text-center py-12 flex flex-col items-center">
                <svg className="h-12 w-12 mb-3 text-primary/30" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" />
                </svg>
                <p className="text-sm text-gray-400">Your cart is empty</p>
              </div>
            )}
          </div>

          {cartItems.length > 0 && (
            <>
              {renderPosCheckoutDetails()}

              {/* Action Buttons */}
              <div className="space-y-3">
                <button
                  onClick={() => setShowConfirmSale(true)}
                  className="w-full rounded-2xl bg-gradient-to-r from-primary to-secondary px-6 py-4 text-sm font-bold text-white shadow-xl hover:shadow-2xl hover:-translate-y-0.5 transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none"
                  type="button"
                  disabled={!selectedEventId || cartItems.length === 0}
                >
                  <span className="inline-flex items-center justify-center gap-2">
                    <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                    Complete Sale
                  </span>
                </button>
                {!selectedEventId && (
                  <p className="text-center text-xs font-semibold text-red-600">Select an event above to complete the sale.</p>
                )}
                <button
                  onClick={() => setShowClearCart(true)}
                  className="w-full min-h-[44px] rounded-xl border-2 border-red-200 py-3 text-xs font-bold text-red-600 hover:bg-red-50 transition-colors"
                  type="button"
                >
                  Clear Cart
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Status toast. It used to sit at the foot of the cart, out of sight on a
          phone and missing entirely while the cart was empty. Hidden while the
          confirm sheet is up, where it would cover the Confirm button. */}
      {eventMessage && !showConfirmSale && (
        <div
          role="status"
          className="fixed inset-x-4 bottom-[calc(6rem+env(safe-area-inset-bottom))] z-[70] flex items-start gap-2 rounded-2xl border border-blue-200 bg-white/95 px-4 py-3 shadow-xl backdrop-blur lg:inset-x-auto lg:bottom-6 lg:right-6 lg:max-w-sm"
        >
          <p className="flex-1 text-sm font-medium text-blue-800">{eventMessage}</p>
          <button
            type="button"
            onClick={() => setEventMessage('')}
            aria-label="Dismiss message"
            className="-m-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-blue-700 hover:bg-blue-50"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>
      )}

      {/* Phone checkout bar: the cart and total sit below the whole product
          list on a phone, so keep the total and Checkout under the thumb. */}
      {cartItems.length > 0 && (
        <div className="lg:hidden fixed inset-x-0 bottom-0 z-40 border-t border-primary/15 bg-white/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-8px_30px_rgba(124,58,237,0.12)] backdrop-blur">
          <div className="mb-2 flex items-center justify-between gap-3 text-xs">
            <span className={`truncate font-bold ${posGeneralWhileEventActive || !selectedEventId ? 'text-amber-700' : 'text-primaryDark'}`}>
              {selectedEventId ? `→ ${posGroupName}` : 'No event selected'}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setPosScannerOpen(true)}
                className="min-h-[36px] rounded-full border border-primary/25 px-3 font-bold text-primaryDark"
              >
                Scan
              </button>
              <button
                type="button"
                onClick={() => setPosCartSheetOpen(true)}
                className="min-h-[36px] rounded-full bg-primary/10 px-3 font-bold text-primaryDark"
              >
                Edit cart
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              if (!selectedEventId) {
                document.getElementById('pos-event')?.focus()
                return
              }
              setShowConfirmSale(true)
            }}
            className="flex min-h-[52px] w-full items-center justify-between rounded-2xl bg-gradient-to-r from-primary to-secondary px-5 text-white shadow-lg"
          >
            <span className="text-sm font-bold">
              {cartItems.reduce((sum, item) => sum + item.quantity, 0)} item{cartItems.reduce((sum, item) => sum + item.quantity, 0) !== 1 ? 's' : ''} · Checkout
            </span>
            <span className="text-lg font-bold">${formatNumber(totalWithFee)}</span>
          </button>
        </div>
      )}

      {/* Phone cart sheet: edit quantities, payment and discount right here,
          instead of scrolling past the whole product list to the cart. */}
      {posCartSheetOpen && cartItems.length > 0 && (
        <div className="lg:hidden fixed inset-0 z-[55] flex items-end bg-black/50 backdrop-blur-sm animate-fadeIn" onClick={() => setPosCartSheetOpen(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Cart"
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[92dvh] w-full flex-col rounded-t-3xl bg-white shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 border-b border-black/5 px-4 pt-4 pb-3">
              <div className="min-w-0">
                <h3 className="text-lg font-bold text-gray-800">
                  Cart · {cartItems.reduce((sum, item) => sum + item.quantity, 0)} item{cartItems.reduce((sum, item) => sum + item.quantity, 0) !== 1 ? 's' : ''}
                </h3>
                <p className="truncate text-xs text-muted">{selectedEventId ? `Recording to ${posGroupName}` : 'No event selected'}</p>
              </div>
              <button
                type="button"
                onClick={() => setPosCartSheetOpen(false)}
                aria-label="Close cart"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 border-primary/20 text-primaryDark"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-4">
              <div className="mb-6 space-y-3">{renderPosCartLines()}</div>
              {renderPosCheckoutDetails()}
              <button
                type="button"
                onClick={() => { setPosCartSheetOpen(false); setShowClearCart(true) }}
                className="w-full min-h-[44px] rounded-xl border-2 border-red-200 py-3 text-xs font-bold text-red-600"
              >
                Clear Cart
              </button>
            </div>
            <div className="border-t border-black/5 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <button
                type="button"
                onClick={() => {
                  setPosCartSheetOpen(false)
                  if (!selectedEventId) {
                    document.getElementById('pos-event')?.focus()
                    return
                  }
                  setShowConfirmSale(true)
                }}
                className="flex min-h-[52px] w-full items-center justify-between rounded-2xl bg-gradient-to-r from-primary to-secondary px-5 text-white shadow-lg"
              >
                <span className="text-sm font-bold">{selectedEventId ? 'Checkout' : 'Select an event first'}</span>
                <span className="text-lg font-bold">${formatNumber(totalWithFee)}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )

  const renderCashiers = () => {
    const unattributed = salesBySeller['']
    return (
      <div className="space-y-6">
        <CashierSourcesPanel
          sales={salesBySeller}
          cashiers={cashiers}
          loading={cashiersLoading}
          events={eventsNewestFirst
            .map((e) => ({ id: e.id, name: e.name, active: e.status === 'active', bookFair: hasEventStock(e) }))}
          onChange={setCashierSource}
        />
        <p className="text-xs text-muted">
          Only open events can be picked. To have a cashier sell only a book fair&apos;s books, stock the fair first in Events, then Book fair stock.
          {unattributed && unattributed.all.orders > 0 &&
            ` ${unattributed.all.orders} older sale${unattributed.all.orders === 1 ? '' : 's'} were recorded before sales were tagged with a cashier, so they aren't counted against anyone.`}
        </p>
      </div>
    )
  }

  const renderEvents = () => (
    <div className="fade-up space-y-6">
      <div className="panel-card rounded-3xl bg-gradient-to-br from-white to-blue-50/50 p-5 sm:p-6 shadow-xl border border-blue-200/50">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-100 to-indigo-100 text-accentThree shadow-soft">
              <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6" /></svg>
            </span>
            <div>
              <h2 className="font-display text-2xl gradient-text">Event Management</h2>
              <p className="text-xs text-muted">Schedule events with dates and vendor fees</p>
            </div>
          </div>
          <button
            onClick={() => setShowCreateEvent(true)}
            className="rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-semibold text-white shadow-soft hover:shadow-lg hover:-translate-y-0.5 transition-all"
            type="button"
          >
            + New Event
          </button>
        </div>
      </div>

      {userRole === 'admin' && (
        <CashierSourcesPanel
          sales={salesBySeller}
          cashiers={cashiers}
          loading={cashiersLoading}
          events={eventsNewestFirst
            .map((e) => ({ id: e.id, name: e.name, active: e.status === 'active', bookFair: hasEventStock(e) }))}
          onChange={setCashierSource}
        />
      )}

      <div>
        <div className="panel-card rounded-3xl bg-white p-4 sm:p-6 shadow-xl border border-primary/10">
          <div className="flex items-center justify-between mb-4 sm:mb-6">
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-primary/20 to-secondary/20 text-primaryDark">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
              </span>
              <div>
                <h3 className="font-display text-xl gradient-text">All Events</h3>
                <span className="text-xs font-semibold text-muted">
                  {filteredEvents.length === events.length ? `${events.length} total · newest first` : `${filteredEvents.length} of ${events.length} shown · newest first`}
                </span>
              </div>
            </div>
          </div>
          <div className="mb-4 space-y-3">
            <div className="relative">
              <input
                type="search"
                enterKeyHint="search"
                autoComplete="off"
                value={eventSearch}
                onChange={(event) => setEventSearch(event.target.value)}
                placeholder="Search events by name, location or date..."
                aria-label="Search events"
                className="w-full min-h-[48px] rounded-xl border-2 border-primary/20 py-3 pl-11 pr-4 text-sm font-medium hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
              />
              <svg className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-primary/50" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <select
                value={eventTypeFilter}
                onChange={(event) =>
                  setEventTypeFilter(event.target.value as typeof eventTypeFilter)
                }
                aria-label="Event type"
                className="col-span-2 sm:col-span-1 w-full min-h-[48px] rounded-xl border-2 border-primary/20 px-4 py-3 text-sm font-medium hover:border-primary/40 transition-colors"
              >
                <option value="All">All types</option>
                <option value="Bazaar">Bazaar</option>
                <option value="Bookfair">Bookfair</option>
                <option value="Jummah Boot">Jummah Boot</option>
              </select>
              <label className="block min-w-0">
                <span className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-muted">From</span>
                <input
                  type="date"
                  value={eventDateStart}
                  onChange={(event) => setEventDateStart(event.target.value)}
                  className="w-full min-w-0 min-h-[48px] rounded-xl border-2 border-primary/20 px-3 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </label>
              <label className="block min-w-0">
                <span className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-muted">To</span>
                <input
                  type="date"
                  value={eventDateEnd}
                  onChange={(event) => setEventDateEnd(event.target.value)}
                  className="w-full min-w-0 min-h-[48px] rounded-xl border-2 border-primary/20 px-3 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </label>
            </div>
            {(eventSearch || eventTypeFilter !== 'All' || eventDateStart || eventDateEnd) && (
              <button
                type="button"
                onClick={() => { setEventSearch(''); setEventTypeFilter('All'); setEventDateStart(''); setEventDateEnd('') }}
                className="min-h-[40px] rounded-full border border-primary/20 px-4 text-xs font-bold text-primaryDark hover:bg-primary/5"
              >
                Clear search and filters
              </button>
            )}
          </div>
          <div className="space-y-4 lg:max-h-[70vh] lg:overflow-y-auto lg:pr-2">
            {filteredEvents.length === 0 && !showGeneralSalesCard && (
              <div className="rounded-2xl border border-dashed border-primary/20 py-10 text-center">
                <p className="text-sm font-semibold text-gray-700">No events match</p>
                <p className="mt-1 text-xs text-muted">Try a different search or clear the filters.</p>
              </div>
            )}
            {filteredEvents.map((event) => {
              const totalSales = event.sales.reduce((sum, sale) => sum + sale.total, 0)
              return (
                <div key={event.id} className="group rounded-2xl border-2 border-primary/10 p-5 hover:border-primary/30 hover:shadow-lg transition-all bg-gradient-to-br from-white to-primary/5">
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between mb-3 gap-2">
                    <div className="flex-1">
                      <p className="font-bold text-base sm:text-lg text-primaryDark mb-1">{event.name}</p>
                      <div className="flex flex-wrap gap-2 items-center">
                        <span
                          className={`rounded-full px-3 py-1.5 text-[11px] font-bold ${eventTypeBadgeClasses[event.type]}`}
                        >
                          {event.type}
                        </span>
                        {hasEventStock(event) && (
                          <span className="rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-[11px] font-bold text-emerald-700">
                            Fair stock: {fairCopiesOnHand(event)}
                          </span>
                        )}
                        <button
                          onClick={() => handleToggleEventStatus(event.id)}
                          className={`rounded-full px-3 py-1.5 text-xs font-bold transition-all ${
                            event.status === 'active'
                              ? 'bg-gradient-to-r from-green-100 to-emerald-100 text-green-700 border border-green-200 hover:scale-105 cursor-pointer'
                              : 'bg-gray-100 text-gray-500 border border-gray-200 cursor-not-allowed opacity-70'
                          }`}
                          type="button"
                          title={event.status === 'closed' ? 'Edit event to reactivate' : 'Click to close event'}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {event.status === 'active' ? (
                              <span className="h-2 w-2 rounded-full bg-green-500 animate-pulse" aria-hidden="true" />
                            ) : (
                              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
                            )}
                            {event.status === 'active' ? 'Active' : 'Closed'}
                          </span>
                        </button>
                        <button
                          onClick={() => openEditEvent(event)}
                          className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-blue-50 to-indigo-50 text-blue-700 border border-blue-200 transition-all hover:scale-105"
                          type="button"
                          aria-label={`Edit ${event.name}`}
                        >
                          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                          Edit
                        </button>
                        <button
                          onClick={() => setViewingEventTransactions(event)}
                          className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-purple-50 to-pink-50 text-purple-700 border border-purple-200 transition-all hover:scale-105"
                          type="button"
                        >
                          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6m4 6V9m4 10v-3M5 21h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                          View Transactions
                        </button>
                        <button
                          onClick={() => setViewingOrderHistory(event)}
                          className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-amber-50 to-orange-50 text-amber-700 border border-amber-200 transition-all hover:scale-105"
                          type="button"
                        >
                          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01" /></svg>
                          Order History
                        </button>
                        <button
                          onClick={() => openExpenses(event)}
                          className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-teal-50 to-cyan-50 text-teal-700 border border-teal-200 transition-all hover:scale-105"
                          type="button"
                        >
                          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                          Expenses{event.expenses.length > 0 ? ` (${event.expenses.length})` : ''}
                        </button>
                        {userRole === 'admin' && !demoMode && (event.status === 'active' || hasEventStock(event)) && (
                          <button
                            onClick={() => setFairStockEventId(event.id)}
                            className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-emerald-50 to-green-50 text-emerald-700 border border-emerald-200 transition-all hover:scale-105"
                            type="button"
                          >
                            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" /></svg>
                            Book fair stock
                          </button>
                        )}
                        {userRole === 'admin' && isBookFairEvent(event) && (
                          <button
                            onClick={() => setCreditEventId(event.id)}
                            className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-lime-50 to-emerald-50 text-emerald-800 border border-emerald-300 transition-all hover:scale-105"
                            type="button"
                          >
                            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2z" /></svg>
                            Book credit
                          </button>
                        )}
                        {userRole === 'admin' && (
                          <button
                            onClick={() => handleDeleteEvent(event.id)}
                            className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-red-50 to-red-100 text-red-700 border border-red-200 transition-all hover:scale-105"
                            type="button"
                            aria-label={`Delete ${event.name}`}
                          >
                            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="text-right">
                      <p className="text-2xl font-bold gradient-text">${formatNumber(totalSales)}</p>
                      <p className="text-xs text-muted">{event.sales.length} transactions</p>
                      {(event.expenses.length > 0 || event.cost > 0) && (
                        <p className="text-xs text-muted mt-1">
                          Costs: ${formatNumber(event.cost + event.expenses.reduce((s, e) => s + e.amount, 0))}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="space-y-1 text-xs text-muted bg-white/50 rounded-xl p-3 border border-primary/5">
                    <div className="flex items-center gap-2">
                      <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17.657 16.657L13.414 20.9a2 2 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                      <span>{event.location || 'Location TBD'}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                      <span>{event.startDate || 'TBD'} - {event.endDate || 'TBD'}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                      <span>Vendor fee: ${formatNumber(event.cost)}</span>
                    </div>
                    {event.expenses.length > 0 && (
                      <div className="flex items-center gap-2">
                        <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                        <span>{event.expenses.length} expense{event.expenses.length !== 1 ? 's' : ''}: ${formatNumber(event.expenses.reduce((s, e) => s + e.amount, 0))}</span>
                      </div>
                    )}
                  </div>
                </div>
              )
            })}

            {/* General Sales Card */}
            {showGeneralSalesCard && (
              <div className="group rounded-2xl border-2 border-emerald-200 p-5 hover:border-emerald-300 hover:shadow-lg transition-all bg-gradient-to-br from-white to-emerald-50/50">
                <div className="flex items-start justify-between mb-3">
                  <div className="flex-1">
                    <p className="font-bold text-lg text-primaryDark mb-1">💰 General Sales</p>
                    <div className="flex flex-wrap gap-2 items-center">
                      <span className="rounded-full px-3 py-1 text-[11px] font-bold bg-gradient-to-r from-emerald-100 to-green-100 text-emerald-700 border border-emerald-200">
                        No Event
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold bg-green-100 text-green-700 border border-green-200">
                        <span className="h-2 w-2 rounded-full bg-green-500 animate-pulse" aria-hidden="true" />
                        Always Active
                      </span>
                      <button
                        onClick={() => setViewingEventTransactions({
                          id: 'general', name: 'General Sales', type: 'Bazaar', location: 'Various',
                          startDate: '', endDate: '', cost: 0, status: 'active', sales: generalSales, orders: generalOrders, expenses: []
                        })}
                        className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-purple-50 to-pink-50 text-purple-700 border border-purple-200 transition-all hover:scale-105"
                        type="button"
                      >
                        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6m4 6V9m4 10v-3M5 21h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                        View Transactions
                      </button>
                      <button
                        onClick={() => setViewingOrderHistory({
                          id: 'general', name: 'General Sales', type: 'Bazaar', location: 'Various',
                          startDate: '', endDate: '', cost: 0, status: 'active', sales: generalSales, orders: generalOrders, expenses: []
                        })}
                        className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs font-bold bg-gradient-to-r from-amber-50 to-orange-50 text-amber-700 border border-amber-200 transition-all hover:scale-105"
                        type="button"
                      >
                        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01" /></svg>
                        Order History
                      </button>
                    </div>
                  </div>
                  <div className="text-right">
                    <p className="text-2xl font-bold gradient-text">${formatNumber(generalSales.reduce((sum, s) => sum + s.total, 0))}</p>
                    <p className="text-xs text-muted">{generalSales.length} transactions</p>
                  </div>
                </div>
                <div className="space-y-1 text-xs text-muted bg-white/50 rounded-xl p-3 border border-emerald-100">
                  <div className="flex items-center gap-2">
                    <svg className="h-4 w-4 text-emerald-600 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                    <span>Sales made outside of any specific event</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <svg className="h-4 w-4 text-emerald-600 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" /></svg>
                    <span>{generalOrders.length} order{generalOrders.length !== 1 ? 's' : ''} recorded</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {showCreateEvent && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn">
          <div className="w-full max-w-2xl max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-primary/20 animate-fadeIn">
            <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
              <div>
                <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">Create New Event</h4>
                <p className="mt-2 text-sm text-muted">
                  Add dates, vendor fee, and keep the event active.
                </p>
              </div>
              <button
                onClick={() => setShowCreateEvent(false)}
                className="inline-flex items-center gap-1.5 rounded-full border-2 border-primary/20 px-4 py-2 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Close"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                <span>Close</span>
              </button>
            </div>

            <div className="grid gap-5 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Event name *</label>
                <input
                  type="text"
                  value={newEventName}
                  onChange={(event) => setNewEventName(event.target.value)}
                  placeholder="e.g., Masjid Book Fair"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div className="md:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Location *</label>
                <input
                  type="text"
                  value={newEventLocation}
                  onChange={(event) => setNewEventLocation(event.target.value)}
                  placeholder="e.g., Downtown Community Center"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Start date *</label>
                <input
                  type="date"
                  value={newEventStart}
                  onChange={(event) => setNewEventStart(event.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">End date *</label>
                <input
                  type="date"
                  value={newEventEnd}
                  onChange={(event) => setNewEventEnd(event.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Event type *</label>
                <select
                  value={newEventType}
                  onChange={(event) =>
                    setNewEventType(event.target.value as EventRecord['type'])
                  }
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                >
                  <option value="Bazaar">Bazaar</option>
                  <option value="Bookfair">Bookfair</option>
                  <option value="Jummah Boot">Jummah Boot</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Vendor fee ($) *</label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={newEventCost}
                  onChange={(event) => setNewEventCost(event.target.value)}
                  placeholder="e.g., 120"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
            </div>

            <div className="mt-8 flex items-center justify-end gap-3">
              <button
                onClick={() => setShowCreateEvent(false)}
                className="rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
              >
                Cancel
              </button>
              <button
                onClick={handleCreateEvent}
                className="rounded-full bg-gradient-to-r from-primary to-secondary px-8 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all"
                type="button"
              >
                Create Event
              </button>
            </div>
          </div>
        </div>
      )}

      {editingEvent && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn">
          <div className="w-full max-w-2xl max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-primary/20 animate-fadeIn">
            <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
              <div>
                <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">Edit Event</h4>
                <p className="mt-2 text-sm text-muted">
                  Update event details. Changes sync to Firebase.
                </p>
              </div>
              <button
                onClick={() => setEditingEvent(null)}
                className="inline-flex items-center gap-1.5 rounded-full border-2 border-primary/20 px-4 py-2 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Close"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                <span>Close</span>
              </button>
            </div>

            <div className="grid gap-5 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Event name *</label>
                <input
                  type="text"
                  value={editEventName}
                  onChange={(e) => setEditEventName(e.target.value)}
                  placeholder="e.g., Masjid Book Fair"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div className="md:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Location *</label>
                <input
                  type="text"
                  value={editEventLocation}
                  onChange={(e) => setEditEventLocation(e.target.value)}
                  placeholder="e.g., Downtown Community Center"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Start date *</label>
                <input
                  type="date"
                  value={editEventStart}
                  onChange={(e) => setEditEventStart(e.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">End date *</label>
                <input
                  type="date"
                  value={editEventEnd}
                  onChange={(e) => setEditEventEnd(e.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Event type *</label>
                <select
                  value={editEventType}
                  onChange={(e) => setEditEventType(e.target.value as EventRecord['type'])}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                >
                  <option value="Bazaar">Bazaar</option>
                  <option value="Bookfair">Bookfair</option>
                  <option value="Jummah Boot">Jummah Boot</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Vendor fee ($) *</label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={editEventCost}
                  onChange={(e) => setEditEventCost(e.target.value)}
                  placeholder="e.g., 120"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Event status *</label>
                <select
                  value={editEventStatus}
                  onChange={(e) => setEditEventStatus(e.target.value as EventStatus)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                >
                  <option value="active">● Active</option>
                  <option value="closed">○ Closed</option>
                </select>
                <p className="text-[10px] text-muted mt-1">
                  {editEventStatus === 'active'
                    ? 'Event is active and accepting transactions.'
                    : 'Event is closed. No new transactions will be accepted.'}
                </p>
              </div>
            </div>

            <div className="mt-8 flex items-center justify-end gap-3">
              <button
                onClick={() => setEditingEvent(null)}
                className="rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
              >
                Cancel
              </button>
              <button
                onClick={handleEditEvent}
                className="rounded-full bg-gradient-to-r from-primary to-secondary px-8 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all"
                type="button"
              >
                Save Changes
              </button>
            </div>
          </div>
        </div>
      )}

      {viewingEventTransactions && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn">
          <div className="w-full max-w-5xl max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-primary/20 animate-fadeIn">
            <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
              <div>
                <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">{viewingEventTransactions.name} - Sales Record</h4>
                <p className="mt-2 text-sm text-muted">
                  {viewingEventTransactions.sales.length} total sales · ${formatNumber(viewingEventTransactions.sales.reduce((sum, sale) => sum + sale.total, 0))} total revenue
                </p>
              </div>
              <button
                onClick={() => setViewingEventTransactions(null)}
                className="inline-flex items-center gap-1.5 rounded-full border-2 border-primary/20 px-4 py-2 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Close"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                <span>Close</span>
              </button>
            </div>

            {viewingEventTransactions.sales.length === 0 ? (
              <div className="text-center py-16 bg-gradient-to-br from-purple-50 to-pink-50 rounded-2xl flex flex-col items-center">
                <svg className="h-14 w-14 mb-4 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6m4 6V9m4 10v-3M5 21h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                <p className="text-lg font-semibold text-gray-700">No transactions yet</p>
                <p className="text-sm text-muted mt-2">Sales will appear here once the event goes live</p>
              </div>
            ) : (
              <ul className="divide-y divide-primary/10 rounded-2xl border border-primary/10">
                {(() => {
                  // Group sales by itemId
                  const groupedSales = viewingEventTransactions.sales.reduce((acc, sale) => {
                    const key = sale.itemId || sale.title;
                    if (!acc[key]) {
                      acc[key] = {
                        itemId: sale.itemId,
                        title: sale.title,
                        totalQuantity: 0,
                        totalAmount: 0,
                        transactions: 0,
                        paymentTypes: new Set<string>(),
                        firstTimestamp: sale.timestamp
                      };
                    }
                    acc[key].totalQuantity += sale.quantity;
                    acc[key].totalAmount += sale.total;
                    acc[key].transactions += 1;
                    acc[key].paymentTypes.add(paymentLabel(sale));
                    return acc;
                  }, {} as Record<string, {
                    itemId: string;
                    title: string;
                    totalQuantity: number;
                    totalAmount: number;
                    transactions: number;
                    paymentTypes: Set<string>;
                    firstTimestamp: string;
                  }>);

                  // Best sellers first: on a phone that is what gets looked for.
                  return Object.values(groupedSales).sort((a, b) => b.totalAmount - a.totalAmount).map((item) => (
                    <li key={item.itemId || item.title} className="flex items-start gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-2 text-sm font-semibold text-gray-800">{item.title}</p>
                        <p className="text-xs text-muted">
                          {item.totalQuantity} cop{item.totalQuantity === 1 ? 'y' : 'ies'} · {Array.from(item.paymentTypes).join(', ')} · {item.transactions} sale{item.transactions === 1 ? '' : 's'}
                        </p>
                      </div>
                      <span className="shrink-0 text-sm font-bold text-primaryDark">${formatNumber(item.totalAmount)}</span>
                    </li>
                  ));
                })()}
              </ul>
            )}

            <div className="mt-4 p-2 sm:p-4 rounded-xl bg-gradient-to-r from-primary/10 to-secondary/10 border border-primary/20">
              <div className="grid grid-cols-4 gap-1 sm:gap-4 text-center">
                <div>
                  <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-muted mb-1">Total Sales</p>
                  <p className="truncate text-sm sm:text-2xl font-bold gradient-text">{viewingEventTransactions.sales.length}</p>
                </div>
                <div>
                  <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-muted mb-1">Total Revenue</p>
                  <p className="truncate text-sm sm:text-2xl font-bold gradient-text">
                    ${formatNumber(viewingEventTransactions.sales.reduce((sum, sale) => sum + sale.total, 0))}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-muted mb-1">Items Sold</p>
                  <p className="truncate text-sm sm:text-2xl font-bold gradient-text">
                    {viewingEventTransactions.sales.reduce((sum, sale) => sum + sale.quantity, 0)}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-muted mb-1">Avg. Sale</p>
                  <p className="truncate text-sm sm:text-2xl font-bold gradient-text">
                    ${formatNumber(viewingEventTransactions.sales.length > 0 
                      ? viewingEventTransactions.sales.reduce((sum, sale) => sum + sale.total, 0) / viewingEventTransactions.sales.length 
                      : 0
                    )}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Expenses Modal */}
      {viewingExpenses && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn">
          <div className="w-full max-w-3xl max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-teal-200/50 animate-fadeIn">
            <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">{viewingExpenses.name} - Expenses</h4>
                <p className="mt-2 text-sm text-muted">
                  {viewingExpenses.expenses.length} expense{viewingExpenses.expenses.length !== 1 ? 's' : ''} · ${formatNumber(viewingExpenses.expenses.reduce((sum, e) => sum + e.amount, 0))} total
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => { resetExpenseForm(); setShowAddExpense(true) }}
                  className="rounded-full bg-gradient-to-r from-teal-500 to-cyan-500 px-5 py-2 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all"
                  type="button"
                >
                  + Add Expense
                </button>
                <button
                  onClick={() => { setViewingExpenses(null); resetExpenseForm(); setShowAddExpense(false) }}
                  className="inline-flex items-center gap-1.5 rounded-full border-2 border-primary/20 px-4 py-2 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                  type="button"
                  aria-label="Close"
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                  <span>Close</span>
                </button>
              </div>
            </div>

            {/* Summary cards */}
            <div className="grid gap-4 sm:grid-cols-3 mb-6">
              <div className="rounded-2xl bg-gradient-to-br from-teal-50 to-cyan-50 p-4 border border-teal-200/50 text-center">
                <p className="text-xs font-bold uppercase tracking-wider text-muted mb-1">Total Expenses</p>
                <p className="text-2xl font-bold text-teal-700">${formatNumber(viewingExpenses.expenses.reduce((s, e) => s + e.amount, 0))}</p>
              </div>
              <div className="rounded-2xl bg-gradient-to-br from-blue-50 to-indigo-50 p-4 border border-blue-200/50 text-center">
                <p className="text-xs font-bold uppercase tracking-wider text-muted mb-1">+ Vendor Fee</p>
                <p className="text-2xl font-bold text-blue-700">${formatNumber(viewingExpenses.cost)}</p>
              </div>
              <div className="rounded-2xl bg-gradient-to-br from-purple-50 to-pink-50 p-4 border border-purple-200/50 text-center">
                <p className="text-xs font-bold uppercase tracking-wider text-muted mb-1">Total Costs</p>
                <p className="text-2xl font-bold gradient-text">${formatNumber(viewingExpenses.cost + viewingExpenses.expenses.reduce((s, e) => s + e.amount, 0))}</p>
              </div>
            </div>

            {/* Add / Edit Expense Form */}
            {showAddExpense && (
              <div className="mb-6 rounded-2xl bg-gradient-to-br from-teal-50/50 to-cyan-50/30 p-5 border border-teal-200/30">
                <h5 className="font-display text-lg gradient-text mb-4">{editingExpense ? 'Edit Expense' : 'Add New Expense'}</h5>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="text-xs font-bold uppercase tracking-wider text-muted mb-1 block">Description *</label>
                    <input
                      type="text"
                      value={expenseDescription}
                      onChange={(e) => setExpenseDescription(e.target.value)}
                      placeholder="e.g., Uber to venue"
                      className="w-full rounded-xl border-2 border-teal-200 px-4 py-3 text-sm hover:border-teal-400 transition-colors focus:border-teal-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-bold uppercase tracking-wider text-muted mb-1 block">Amount ($) *</label>
                    <input
                      type="number"
                      inputMode="decimal"
                      value={expenseAmount}
                      onChange={(e) => setExpenseAmount(e.target.value)}
                      placeholder="0.00"
                      min="0"
                      step="0.01"
                      className="w-full rounded-xl border-2 border-teal-200 px-4 py-3 text-sm hover:border-teal-400 transition-colors focus:border-teal-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-bold uppercase tracking-wider text-muted mb-1 block">Category</label>
                    <select
                      value={expenseCategory}
                      onChange={(e) => setExpenseCategory(e.target.value as Expense['category'])}
                      className="w-full rounded-xl border-2 border-teal-200 px-4 py-3 text-sm hover:border-teal-400 transition-colors focus:border-teal-500 focus:outline-none"
                    >
                      <option value="Transport">🚗 Transport</option>
                      <option value="Supplies">🛒 Supplies</option>
                      <option value="Food">🍔 Food</option>
                      <option value="Printing">🖨️ Printing</option>
                      <option value="Decoration">🎨 Decoration</option>
                      <option value="Other">📌 Other</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-xs font-bold uppercase tracking-wider text-muted mb-1 block">Date</label>
                    <input
                      type="date"
                      value={expenseDate}
                      onChange={(e) => setExpenseDate(e.target.value)}
                      className="w-full rounded-xl border-2 border-teal-200 px-4 py-3 text-sm hover:border-teal-400 transition-colors focus:border-teal-500 focus:outline-none"
                    />
                  </div>
                  <div className="flex items-end gap-3">
                    <button
                      onClick={handleSaveExpense}
                      disabled={!expenseDescription.trim() || parseNumber(expenseAmount) <= 0}
                      className="flex-1 rounded-full bg-gradient-to-r from-teal-500 to-cyan-500 px-6 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                      type="button"
                    >
                      <span className="inline-flex items-center justify-center gap-1.5">
                        {editingExpense ? (
                          <><svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>Update</>
                        ) : (
                          <><svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" /></svg>Add</>
                        )}
                      </span>
                    </button>
                    <button
                      onClick={() => { setShowAddExpense(false); resetExpenseForm() }}
                      className="rounded-full border-2 border-teal-200 px-4 py-3 text-sm font-bold text-teal-700 hover:bg-teal-50 transition-colors"
                      type="button"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Expense List */}
            {viewingExpenses.expenses.length > 0 ? (
              <div className="space-y-3 max-h-[400px] overflow-y-auto pr-1">
                {viewingExpenses.expenses.map((expense) => {
                  const categoryIcons: Record<Expense['category'], string> = {
                    Transport: '🚗', Supplies: '🛒', Food: '🍔', Printing: '🖨️', Decoration: '🎨', Other: '📌'
                  }
                  return (
                    <div key={expense.id} className="group flex items-center justify-between rounded-2xl border border-teal-100 bg-gradient-to-br from-white to-teal-50/30 p-4 hover:border-teal-200 hover:shadow-md transition-all">
                      <div className="flex items-center gap-4 flex-1 min-w-0">
                        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-teal-100 to-cyan-100 text-lg shrink-0">
                          {categoryIcons[expense.category] || '📌'}
                        </span>
                        <div className="min-w-0">
                          <p className="font-semibold text-sm text-primaryDark truncate">{expense.description}</p>
                          <div className="flex items-center gap-2 text-xs text-muted mt-0.5">
                            <span className="rounded-full bg-teal-100 px-2 py-0.5 text-teal-700 font-medium">{expense.category}</span>
                            <span>{expense.date}</span>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 ml-3">
                        <span className="text-lg font-bold text-teal-700">${formatNumber(expense.amount)}</span>
                        <button
                          onClick={() => openEditExpense(expense)}
                          className="flex h-9 w-9 items-center justify-center rounded-full text-blue-600 hover:bg-blue-50 transition-colors"
                          type="button"
                          title="Edit"
                          aria-label="Edit expense"
                        >
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                        </button>
                        <button
                          onClick={() => handleDeleteExpense(expense.id)}
                          className="flex h-9 w-9 items-center justify-center rounded-full text-red-600 hover:bg-red-50 transition-colors"
                          type="button"
                          title="Delete"
                          aria-label="Delete expense"
                        >
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="text-center py-12 flex flex-col items-center">
                <svg className="h-12 w-12 mb-3 text-teal-500/50" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                <p className="text-sm text-muted">No expenses recorded for this event yet.</p>
                <p className="text-xs text-muted mt-1">Click &quot;+ Add Expense&quot; to track costs.</p>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="panel-card rounded-3xl bg-gradient-to-br from-white to-indigo-50/50 p-6 shadow-xl border border-indigo-200/50">
        <div className="flex items-center gap-3 mb-6">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-100 to-purple-100 text-primaryDark shadow-soft">
            <svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6M15 19V9M4 21h16M12 21V5" /></svg>
          </span>
          <h3 className="font-display text-2xl gradient-text">Event Summaries</h3>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {/* General Sales Summary */}
          {generalSales.length > 0 && (() => {
            const totalSales = generalSales.reduce((sum, sale) => sum + sale.total, 0)
            const transactions = generalSales.length
            const bestSeller = generalSales
              .reduce((acc, sale) => {
                acc[sale.title] = (acc[sale.title] ?? 0) + sale.quantity
                return acc
              }, {} as Record<string, number>)
            const bestSellerName = Object.entries(bestSeller)
              .sort(([, a], [, b]) => b - a)
              .map(([name]) => name)[0]
            return (
              <div className="rounded-2xl border-2 border-emerald-200/50 p-5 bg-gradient-to-br from-white to-emerald-50/30 hover:border-emerald-300 hover:shadow-lg transition-all">
                <div className="flex items-center justify-between mb-4">
                  <p className="font-bold text-lg text-primaryDark">💰 General Sales</p>
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1 rounded-full bg-green-100 text-green-700 border border-green-200">
                    <span className="h-2 w-2 rounded-full bg-green-500 animate-pulse" aria-hidden="true" />
                    Always Active
                  </span>
                </div>
                <div className="space-y-2 text-xs">
                  <div className="flex items-center gap-2 text-muted">
                    <svg className="h-4 w-4 text-emerald-600 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                    <span>Sales outside events · {generalOrders.length} orders</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 pt-3 mt-3 border-t border-emerald-200/50">
                    <div className="rounded-xl bg-white/80 p-3 border border-emerald-200/50">
                      <p className="text-[10px] uppercase tracking-wider text-muted font-bold">Total Sales</p>
                      <p className="text-lg font-bold gradient-text">${formatNumber(totalSales)}</p>
                    </div>
                    <div className="rounded-xl bg-white/80 p-3 border border-emerald-200/50">
                      <p className="text-[10px] uppercase tracking-wider text-muted font-bold">Transactions</p>
                      <p className="text-lg font-bold text-primaryDark">{transactions}</p>
                    </div>
                  </div>
                  <div className="mt-3 pt-3 border-t border-emerald-200/50">
                    <p className="text-[10px] uppercase tracking-wider text-muted font-bold mb-1">Best Seller</p>
                    <p className="font-semibold text-primaryDark">{bestSellerName ?? 'No sales yet'}</p>
                  </div>
                </div>
              </div>
            )
          })()}
          {events.map((event) => {
            const totalSales = event.sales.reduce((sum, sale) => sum + sale.total, 0)
            const transactions = event.sales.length
            const bestSeller = event.sales
              .reduce((acc, sale) => {
                acc[sale.title] = (acc[sale.title] ?? 0) + sale.quantity
                return acc
              }, {} as Record<string, number>)

            const bestSellerName = Object.entries(bestSeller)
              .sort(([, a], [, b]) => b - a)
              .map(([name]) => name)[0]

            return (
              <div key={event.id} className="rounded-2xl border-2 border-indigo-200/50 p-5 bg-gradient-to-br from-white to-indigo-50/30 hover:border-indigo-300 hover:shadow-lg transition-all">
                <div className="flex items-center justify-between mb-4">
                  <p className="font-bold text-lg text-primaryDark">{event.name}</p>
                  <span className={`text-xs font-bold px-3 py-1 rounded-full ${
                    event.status === 'active'
                      ? 'bg-green-100 text-green-700 border border-green-200'
                      : 'bg-gray-100 text-gray-600 border border-gray-200'
                  }`}>
                    <span className="inline-flex items-center gap-1.5">
                      <span className={`h-2 w-2 rounded-full ${event.status === 'active' ? 'bg-green-500 animate-pulse' : 'bg-gray-400'}`} aria-hidden="true" />
                      {event.status === 'active' ? 'Active' : 'Closed'}
                    </span>
                  </span>
                </div>
                <div className="space-y-2 text-xs">
                  <div className="flex items-center gap-2 text-muted">
                    <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6" /></svg>
                    <span>{event.type} · {event.location || 'Location TBD'}</span>
                  </div>
                  <div className="flex items-center gap-2 text-muted">
                    <svg className="h-4 w-4 text-primary shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                    <span>{event.startDate || 'TBD'} - {event.endDate || 'TBD'}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 pt-3 mt-3 border-t border-indigo-200/50">
                    <div className="rounded-xl bg-white/80 p-3 border border-indigo-200/50">
                      <p className="text-[10px] uppercase tracking-wider text-muted font-bold">Total Sales</p>
                      <p className="text-lg font-bold gradient-text">${formatNumber(totalSales)}</p>
                    </div>
                    <div className="rounded-xl bg-white/80 p-3 border border-indigo-200/50">
                      <p className="text-[10px] uppercase tracking-wider text-muted font-bold">Transactions</p>
                      <p className="text-lg font-bold text-primaryDark">{transactions}</p>
                    </div>
                    <div className="rounded-xl bg-white/80 p-3 border border-indigo-200/50">
                      <p className="text-[10px] uppercase tracking-wider text-muted font-bold">Total Costs</p>
                      <p className="text-lg font-bold text-red-600">${formatNumber(event.cost + event.expenses.reduce((s, e) => s + e.amount, 0))}</p>
                    </div>
                    <div className="rounded-xl bg-white/80 p-3 border border-indigo-200/50">
                      <p className="text-[10px] uppercase tracking-wider text-muted font-bold">Net Profit</p>
                      <p className={`text-lg font-bold ${(() => {
                        const markup = event.sales.reduce((s, sale) => s + (sale.sellingPrice - sale.rrp) * sale.quantity, 0)
                        const expenses = event.expenses.reduce((s, e) => s + e.amount, 0) + event.cost
                        return markup - expenses >= 0 ? 'text-green-600' : 'text-red-600'
                      })()}`}>
                        ${formatNumber((() => {
                          const markup = event.sales.reduce((s, sale) => s + (sale.sellingPrice - sale.rrp) * sale.quantity, 0)
                          const expenses = event.expenses.reduce((s, e) => s + e.amount, 0) + event.cost
                          return markup - expenses
                        })())}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 pt-3 border-t border-indigo-200/50">
                    <p className="text-[10px] uppercase tracking-wider text-muted font-bold mb-1">Best Seller</p>
                    <p className="font-semibold text-primaryDark">{bestSellerName ?? 'No sales yet'}</p>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )

  const catalogAgeBadgeClasses: Record<AgeCategory, string> = {
    '0+': 'bg-gradient-to-r from-rose-100 to-rose-50 text-rose-700 border border-rose-200',
    '3+': 'bg-gradient-to-r from-pink-100 to-pink-50 text-pink-700 border border-pink-200',
    '6+': 'bg-gradient-to-r from-blue-100 to-blue-50 text-blue-700 border border-blue-200',
    '10+': 'bg-gradient-to-r from-purple-100 to-purple-50 text-purple-700 border border-purple-200',
    'Adult': 'bg-gradient-to-r from-gray-100 to-gray-50 text-gray-700 border border-gray-200'
  }

  const catalogCategoryBadgeClasses: Record<InventoryCategory, string> = {
    Books: 'bg-gradient-to-r from-emerald-100 to-emerald-50 text-emerald-700 border border-emerald-200',
    'Activity Books': 'bg-gradient-to-r from-teal-100 to-teal-50 text-teal-700 border border-teal-200',
    Cards: 'bg-gradient-to-r from-sky-100 to-sky-50 text-sky-700 border border-sky-200',
    Crafts: 'bg-gradient-to-r from-amber-100 to-amber-50 text-amber-700 border border-amber-200',
    Puzzles: 'bg-gradient-to-r from-indigo-100 to-indigo-50 text-indigo-700 border border-indigo-200',
    Games: 'bg-gradient-to-r from-orange-100 to-orange-50 text-orange-700 border border-orange-200',
    Gifts: 'bg-gradient-to-r from-rose-100 to-rose-50 text-rose-700 border border-rose-200',
    Others: 'bg-gradient-to-r from-gray-100 to-gray-50 text-gray-700 border border-gray-200'
  }

  const renderCatalogFormModal = (isEdit: boolean) => (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm px-4 animate-fadeIn">
      <div className="w-full max-w-3xl max-h-[90dvh] overflow-y-auto rounded-3xl bg-white px-5 sm:px-8 pb-5 sm:pb-8 shadow-2xl border-2 border-primary/20 animate-fadeIn">
        <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
          <div>
            <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">{isEdit ? 'Edit Catalog Item' : 'New Catalog Item'}</h4>
            <p className="mt-2 text-sm text-muted">
              {isEdit ? 'Update item details and images.' : 'Add a new item to your catalog.'}
            </p>
          </div>
          <button
            onClick={() => { isEdit ? setEditingCatalogItem(null) : setShowCreateCatalog(false); resetCatalogForm() }}
            className="inline-flex items-center gap-1.5 rounded-full border-2 border-primary/20 px-4 py-2 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
            type="button"
            aria-label="Close"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
            <span>Close</span>
          </button>
        </div>

        {catalogMessage && (
          <div className="mb-4 rounded-xl bg-red-50 border border-red-200 p-3 text-xs text-red-600">
            {catalogMessage}
          </div>
        )}

        <div className="grid gap-5 md:grid-cols-2">
          {!isEdit && inventoryNotInCatalog.length > 0 && (
            <div className="md:col-span-2 rounded-2xl border-2 border-dashed border-primary/25 bg-primary/5 p-4">
              <label className="text-xs font-bold uppercase tracking-wider text-primaryDark mb-2 block">Add from inventory</label>
              <select
                value={catalogFromInventoryId}
                onChange={(e) => selectInventoryForCatalog(e.target.value)}
                className="w-full rounded-xl border-2 border-primary/20 bg-white px-4 py-3 text-sm hover:border-primary/40 transition-colors"
              >
                <option value="">Select an inventory item to auto-fill…</option>
                {[...inventoryNotInCatalog]
                  .sort((a, b) => a.title.localeCompare(b.title))
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.title}{i.publisher ? ` (${i.publisher})` : ''}{i.code ? ` (${i.code})` : ''}
                    </option>
                  ))}
              </select>
              <p className="mt-1.5 text-[11px] text-muted">Only inventory items not already in the catalog are listed. Fills title, publisher, category, price and SKU; you still add the description and images.</p>
            </div>
          )}
          {!isEdit && inventory.length > 0 && inventoryNotInCatalog.length === 0 && (
            <div className="md:col-span-2 rounded-2xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700">
              Every inventory item is already in the catalog. Add a new inventory item first, or fill this form manually.
            </div>
          )}
          <div className="md:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Title *</label>
            <input
              type="text"
              list="catalog-titles-list"
              value={catalogTitle}
              onChange={(e) => setCatalogTitle(e.target.value)}
              placeholder="e.g., My First Quran Stories"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
            />
            <datalist id="catalog-titles-list">
              {inventoryTitles.map((t) => <option key={t} value={t} />)}
            </datalist>
          </div>
          <div className="md:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Description *</label>
            <textarea
              value={catalogDescription}
              onChange={(e) => setCatalogDescription(e.target.value)}
              placeholder="Describe the item..."
              rows={3}
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors resize-none"
            />
          </div>
          <div className="md:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Categories * (Select one or more)</label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {ALL_CATALOG_CATEGORIES.map((cat) => (
                <label
                  key={cat}
                  className={`flex items-center gap-2 rounded-xl border-2 px-3 py-2.5 cursor-pointer transition-all ${
                    catalogCategories.includes(cat)
                      ? 'border-primary bg-primary/10 shadow-sm'
                      : 'border-primary/20 hover:border-primary/40'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={catalogCategories.includes(cat)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setCatalogCategories((prev) => [...prev, cat])
                      } else {
                        setCatalogCategories((prev) => prev.filter((c) => c !== cat))
                      }
                    }}
                    className="h-4 w-4 rounded border-primary/30 text-primary focus:ring-primary/50"
                  />
                  <span className="text-xs font-semibold text-primaryDark">{cat}</span>
                </label>
              ))}
            </div>
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Age Category * (Select multiple)</label>
            <div className="grid grid-cols-2 gap-2">
              {(Object.keys(AGE_CATEGORIES) as AgeCategory[]).map((age) => (
                <label
                  key={age}
                  className={`flex items-center gap-2 rounded-xl border-2 px-3 py-2.5 cursor-pointer transition-all ${
                    catalogAge.includes(age)
                      ? 'border-primary bg-primary/5'
                      : 'border-primary/20 hover:border-primary/40'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={catalogAge.includes(age)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setCatalogAge((prev) => [...prev, age])
                      } else {
                        setCatalogAge((prev) => prev.filter((a) => a !== age))
                      }
                    }}
                    className="h-4 w-4 rounded border-primary/30 text-primary focus:ring-primary/50"
                  />
                  <span className="text-xs font-semibold text-primaryDark">
                    {ageShortLabel(age)} <span className="font-normal text-muted">({AGE_CATEGORIES[age].title})</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          {/* Shelves: optional, and a book may sit on several. Shelves are
              created under Website > Shelves. */}
          <div className="sm:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
              Shelves <span className="normal-case font-medium">(optional, select any)</span>
            </label>
            {shelves.length === 0 ? (
              <p className="rounded-xl border-2 border-dashed border-primary/20 bg-primary/5 px-4 py-3 text-xs text-muted">
                No shelves yet. Create one under <span className="font-semibold text-primaryDark">Website &rsaquo; Shelves</span>, then come back to assign this book.
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {shelves.map((shelf) => (
                  <label
                    key={shelf.id}
                    className={`flex items-center gap-2 rounded-xl border-2 px-3 py-2.5 cursor-pointer transition-all ${
                      catalogShelves.includes(shelf.slug)
                        ? 'border-primary bg-primary/5'
                        : 'border-primary/20 hover:border-primary/40'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={catalogShelves.includes(shelf.slug)}
                      onChange={(e) =>
                        setCatalogShelves((prev) =>
                          e.target.checked
                            ? [...prev, shelf.slug]
                            : prev.filter((s) => s !== shelf.slug)
                        )
                      }
                      className="h-4 w-4 rounded border-primary/30 text-primary focus:ring-primary/50"
                    />
                    <span className="text-xs font-semibold text-primaryDark truncate">
                      {shelf.name}
                      {!shelf.active && <span className="ml-1 font-normal text-muted">(hidden)</span>}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div>
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Price ($) *</label>
            <input
              type="number"
              inputMode="decimal"
              value={catalogPrice}
              onChange={(e) => setCatalogPrice(e.target.value)}
              placeholder="e.g., 12.99"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
            />
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Publisher *</label>
            <input
              type="text"
              list="catalog-publishers-list"
              value={catalogPublisher}
              onChange={(e) => setCatalogPublisher(e.target.value)}
              placeholder="e.g., Learning Roots"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
            />
            <datalist id="catalog-publishers-list">
              {inventoryPublishers.map((p) => <option key={p} value={p} />)}
            </datalist>
            {/* Toggle: show the publisher name on the public storefront or hide it. */}
            <label className="mt-2.5 flex cursor-pointer items-center gap-2.5 rounded-xl border border-primary/15 bg-primary/5 px-3 py-2.5">
              <button
                type="button"
                role="switch"
                aria-checked={catalogShowPublisher}
                onClick={() => setCatalogShowPublisher((v) => !v)}
                className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors ${catalogShowPublisher ? 'bg-gradient-to-r from-primary to-secondary' : 'bg-black/20'}`}
              >
                <span className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${catalogShowPublisher ? 'translate-x-5' : 'translate-x-0.5'}`} />
              </button>
              <span className="text-xs font-semibold text-primaryDark">
                {catalogShowPublisher ? 'Publisher shown on storefront' : 'Publisher hidden from storefront'}
              </span>
            </label>
          </div>

          {/* "New" tag on the storefront: automatic by date, or forced on/off. */}
          <div className="md:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 flex items-center gap-2">
              New arrival tag
              {(() => {
                const showsNow = isNewArrival({
                  createdAt: editingCatalogItem?.createdAt ?? new Date().toISOString(),
                  newArrival: catalogNewArrival === 'auto' ? undefined : catalogNewArrival === 'on'
                })
                return showsNow ? <NewArrivalBadge variant="inline" /> : <span className="rounded-full bg-black/5 px-2 py-0.5 text-[10px] font-bold normal-case tracking-normal text-muted">Not shown</span>
              })()}
            </label>
            <div role="radiogroup" aria-label="New arrival tag" className="grid grid-cols-3 gap-1 rounded-xl bg-primary/5 p-1">
              {([
                ['auto', 'Automatic'],
                ['on', 'Always show'],
                ['off', 'Never show']
              ] as [NewArrivalMode, string][]).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={catalogNewArrival === mode}
                  onClick={() => setCatalogNewArrival(mode)}
                  className={`min-h-[40px] rounded-lg px-2 text-xs font-bold transition ${
                    catalogNewArrival === mode
                      ? mode === 'on'
                        ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow'
                        : 'bg-white text-primaryDark shadow'
                      : 'text-muted hover:text-primaryDark'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-[11px] text-muted">
              {catalogNewArrival === 'auto'
                ? (() => {
                    const added = toMillis(editingCatalogItem?.createdAt)
                    if (!editingCatalogItem || !added) return `Tagged "New" for ${NEW_ARRIVAL_DAYS} days after it is added, then the tag comes off by itself.`
                    const until = new Date(added + NEW_ARRIVAL_DAYS * 86400000).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
                    return `Added ${new Date(added).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}. Tagged "New" until ${until}.`
                  })()
                : catalogNewArrival === 'on'
                  ? 'Shows the New tag and appears under New Arrivals until you change this.'
                  : 'Never tagged New, even if it was added recently.'}
            </p>
          </div>

          <div>
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">SKU</label>
            <input
              type="text"
              value={catalogSku}
              onChange={(e) => setCatalogSku(e.target.value)}
              placeholder="e.g., EK-1024 (links to inventory)"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
            />
            <p className="mt-1 text-[11px] text-muted">Shared SKU links this product to an inventory stock record.</p>
          </div>

          {/* Stock: controls in/out-of-stock on the storefront. 0 = out of stock
              (shoppers get the reserve prompt). Blank = untracked (always available).
              Auto-filled from the linked inventory item when there is one. */}
          <div>
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Stock</label>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              value={catalogQty}
              onChange={(e) => setCatalogQty(e.target.value)}
              placeholder="e.g., 12  (0 = out of stock)"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
            />
            <p className="mt-1 text-[11px] text-muted">Set to <span className="font-semibold">0</span> to mark out of stock, and shoppers then get the reserve/pre-order prompt. Leave blank to keep it always available.</p>
          </div>
          {/* Secondary selling price is carried from the linked inventory item. */}

          <div className="md:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
              Images (optional, up to 5) - {catalogExistingImages.length + catalogImages.length}/5 selected. You can add images later; a book placeholder shows until then.
            </label>

            {/* Existing images (edit mode) */}
            {catalogExistingImages.length > 0 && (
              <div className="flex flex-wrap gap-3 mb-3">
                {catalogExistingImages.map((url, index) => (
                  <div key={`existing-${index}`} className="relative group">
                    <img
                      src={url}
                      alt={`Image ${index + 1}`}
                      className="h-24 w-24 rounded-xl object-cover border-2 border-primary/20"
                    />
                    <button
                      type="button"
                      onClick={() => handleRemoveCatalogExistingImage(index)}
                      aria-label={`Remove image ${index + 1}`}
                      className="absolute -top-2 -right-2 h-6 w-6 rounded-full bg-red-500 text-white flex items-center justify-center opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity shadow-md"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* New image previews */}
            {catalogImagePreviews.length > 0 && (
              <div className="flex flex-wrap gap-3 mb-3">
                {catalogImagePreviews.map((url, index) => (
                  <div key={`new-${index}`} className="relative group">
                    <img
                      src={url}
                      alt={`New image ${index + 1}`}
                      className="h-24 w-24 rounded-xl object-cover border-2 border-green-300"
                    />
                    <button
                      type="button"
                      onClick={() => handleRemoveCatalogNewImage(index)}
                      aria-label={`Remove new image ${index + 1}`}
                      className="absolute -top-2 -right-2 h-6 w-6 rounded-full bg-red-500 text-white flex items-center justify-center opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity shadow-md"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Upload button */}
            {(catalogExistingImages.length + catalogImages.length) < 5 && (
              <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/30 px-4 py-6 text-sm text-muted hover:border-primary/50 hover:bg-primary/5 transition-colors">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                </svg>
                Click to upload images
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={(e) => handleCatalogImageSelect(e.target.files)}
                  className="hidden"
                />
              </label>
            )}
          </div>
        </div>

        <div className="mt-8 flex items-center justify-end gap-3">
          <button
            onClick={() => { isEdit ? setEditingCatalogItem(null) : setShowCreateCatalog(false); resetCatalogForm() }}
            className="rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
            type="button"
            disabled={isUploadingCatalog}
          >
            Cancel
          </button>
          <button
            onClick={isEdit ? handleEditCatalogItem : handleCreateCatalogItem}
            className="rounded-full bg-gradient-to-r from-primary to-secondary px-8 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all disabled:opacity-50"
            type="button"
            disabled={isUploadingCatalog}
          >
            {isUploadingCatalog ? 'Uploading...' : isEdit ? 'Save Changes' : 'Create Item'}
          </button>
        </div>
      </div>
    </div>
  )

  /** Shelves manager: create, reorder, hide and delete curated collections. */
  /** Shelves manager: a list, with a full editor opened per shelf. */
  const renderShelvesTab = () => (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">
          {shelvesLoading
            ? 'Loading shelves...'
            : `${shelves.length} shelf${shelves.length === 1 ? '' : 'ves'} on the public /shelves page`}
        </p>
        <button
          type="button"
          onClick={() => openShelfEditor(null)}
          className="rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-lg transition-all hover:shadow-xl hover:-translate-y-0.5"
        >
          + New shelf
        </button>
      </div>

      {shelfMessage && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-xs font-medium text-primaryDark">
          {shelfMessage}
        </div>
      )}

      <div className="panel-card overflow-hidden rounded-3xl bg-white shadow-xl border border-primary/10">
        {shelvesLoading ? (
          <p className="px-6 py-10 text-center text-sm text-muted">Loading shelves...</p>
        ) : shelves.length === 0 ? (
          <p className="px-6 py-10 text-center text-sm text-muted">
            No shelves yet. Create your first one above.
          </p>
        ) : (
          <ul className="divide-y divide-black/5">
            {shelves.map((shelf) => {
              const books = catalogItems.filter((c) => (c.shelves || []).includes(shelf.slug))
              const covers = books
                .map((b) => (b.images || [])[0])
                .filter(Boolean)
                .slice(0, 5)
              return (
                <li key={shelf.id} className="flex flex-wrap items-center justify-between gap-4 px-6 py-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-primaryDark">{shelf.name}</span>
                      <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-[11px] font-bold text-gray-600 border border-gray-200">
                        {books.length} {books.length === 1 ? 'book' : 'books'}
                      </span>
                      {!shelf.active && (
                        <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-bold text-amber-700 border border-amber-200">
                          Hidden
                        </span>
                      )}
                      {shelf.active && books.length === 0 && (
                        <span
                          title="A shelf with no books is skipped on the public page."
                          className="rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-bold text-blue-700 border border-blue-200"
                        >
                          Not shown yet
                        </span>
                      )}
                    </div>
                    {shelf.description && <p className="mt-1 text-xs text-muted">{shelf.description}</p>}
                    {covers.length > 0 && (
                      <div className="mt-2 flex -space-x-2">
                        {covers.map((src, i) => (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            key={`${shelf.id}-${i}`}
                            src={src}
                            alt=""
                            className="h-9 w-7 rounded object-cover ring-2 ring-white shadow-sm"
                          />
                        ))}
                        {books.length > covers.length && (
                          <span className="flex h-9 w-7 items-center justify-center rounded bg-primary/10 text-[9px] font-bold text-primaryDark ring-2 ring-white">
                            +{books.length - covers.length}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => openShelfEditor(shelf)}
                      className="rounded-full bg-gradient-to-r from-primary to-secondary px-4 py-2 text-[11px] font-bold text-white shadow-sm transition hover:shadow-md hover:-translate-y-0.5"
                    >
                      Edit shelf &amp; books
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleShelfActive(shelf)}
                      className="rounded-full bg-amber-50 px-3 py-1.5 text-[11px] font-bold text-amber-700 border border-amber-200 hover:bg-amber-100 transition-colors"
                    >
                      {shelf.active ? 'Hide' : 'Show'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteShelf(shelf)}
                      className="rounded-full bg-red-50 px-3 py-1.5 text-[11px] font-bold text-red-700 border border-red-200 hover:bg-red-100 transition-colors"
                    >
                      Delete
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )

  /** Full-screen shelf editor: details on the left, book picker on the right. */
  const renderShelfEditor = () => {
    if (!shelfEditorOpen) return null

    const query = shelfBookSearch.trim().toLowerCase()
    const onShelf = catalogItems.filter((c) => shelfPendingBooks.includes(c.id))
    const available = catalogItems
      .filter((c) => !shelfPendingBooks.includes(c.id))
      .filter(
        (c) =>
          !query ||
          c.title.toLowerCase().includes(query) ||
          (c.publisher || '').toLowerCase().includes(query)
      )
      .slice(0, 60)

    const cover = (item: CatalogItem) => (item.images || [])[0]

    return (
      <div
        className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
        onClick={closeShelfEditor}
        role="dialog"
        aria-modal="true"
        aria-label={editingShelf ? `Edit ${editingShelf.name}` : 'New shelf'}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex max-h-[92dvh] w-full max-w-5xl flex-col overflow-hidden rounded-3xl bg-white shadow-2xl"
        >
          <div className="flex items-center justify-between gap-3 border-b border-black/5 bg-gradient-to-r from-primary/5 to-secondary/5 px-6 py-4">
            <div>
              <h3 className="font-display text-xl gradient-text">
                {editingShelf ? `Edit "${editingShelf.name}"` : 'New shelf'}
              </h3>
              <p className="text-xs text-muted">
                {shelfPendingBooks.length} {shelfPendingBooks.length === 1 ? 'book' : 'books'} on this shelf
              </p>
            </div>
            <button
              type="button"
              onClick={closeShelfEditor}
              aria-label="Close"
              className="flex h-9 w-9 items-center justify-center rounded-full text-muted transition hover:bg-black/5"
            >
              <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div className="grid flex-1 gap-6 overflow-y-auto p-6 lg:grid-cols-[320px_1fr]">
            {/* Shelf details */}
            <div className="space-y-4">
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Shelf name *</label>
                <input
                  type="text"
                  value={shelfName}
                  onChange={(e) => setShelfName(e.target.value)}
                  placeholder="e.g. Ramadan Picks"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
                {editingShelf ? (
                  <p className="mt-1.5 text-[11px] text-muted">
                    Address stays <span className="font-mono">{editingShelf.slug}</span> so assigned books keep their link.
                  </p>
                ) : (
                  shelfName.trim() && (
                    <p className="mt-1.5 text-[11px] text-muted">
                      Address: <span className="font-mono">{shelfSlug(shelfName) || '(needs a letter or number)'}</span>
                    </p>
                  )
                )}
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Short description</label>
                <textarea
                  value={shelfDescription}
                  onChange={(e) => setShelfDescription(e.target.value)}
                  rows={3}
                  placeholder="One line shown under the shelf name"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Order</label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={shelfOrder}
                  onChange={(e) => setShelfOrder(e.target.value)}
                  placeholder="0"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
                <p className="mt-1.5 text-[11px] text-muted">Lower numbers appear first.</p>
              </div>

              {/* Books currently on the shelf */}
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-muted mb-2">
                  On this shelf ({onShelf.length})
                </p>
                {onShelf.length === 0 ? (
                  <p className="rounded-xl border-2 border-dashed border-primary/20 bg-primary/5 px-3 py-4 text-[11px] text-muted">
                    No books yet. Pick some from the catalog list.
                  </p>
                ) : (
                  <ul className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                    {onShelf.map((item) => (
                      <li
                        key={item.id}
                        className="flex items-center gap-2 rounded-xl border border-primary/15 bg-primary/5 p-2"
                      >
                        {cover(item) ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={cover(item)} alt="" className="h-10 w-8 shrink-0 rounded object-cover" />
                        ) : (
                          <span className="h-10 w-8 shrink-0 rounded bg-primary/10" />
                        )}
                        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-primaryDark">
                          {item.title}
                        </span>
                        <button
                          type="button"
                          onClick={() => setShelfPendingBooks((prev) => prev.filter((id) => id !== item.id))}
                          aria-label={`Remove ${item.title} from this shelf`}
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-100 text-xs font-bold text-red-700 transition hover:bg-red-200"
                        >
                          &times;
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* Book picker */}
            <div className="min-w-0">
              <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
                Add books from the catalog
              </label>
              <input
                type="search"
                enterKeyHint="search"
                value={shelfBookSearch}
                onChange={(e) => setShelfBookSearch(e.target.value)}
                placeholder="Search by title or publisher..."
                className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
              />
              <p className="mt-1.5 text-[11px] text-muted">
                {catalogItems.length - shelfPendingBooks.length} books not on this shelf
                {available.length === 60 && ', showing the first 60. Search to narrow it down.'}
              </p>

              <div className="mt-3 grid max-h-[52dvh] grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-3">
                {available.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setShelfPendingBooks((prev) => [...prev, item.id])}
                    className="group flex flex-col items-start gap-2 rounded-xl border-2 border-black/5 bg-white p-2 text-left transition hover:border-primary/40 hover:shadow-md"
                  >
                    <span className="relative w-full overflow-hidden rounded-lg bg-primary/5">
                      {cover(item) ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={cover(item)} alt="" className="h-24 w-full object-cover" />
                      ) : (
                        <span className="flex h-24 w-full items-center justify-center text-[10px] text-muted">
                          No cover
                        </span>
                      )}
                      <span className="absolute inset-0 hidden items-center justify-center bg-primary/70 text-xs font-bold text-white opacity-0 transition group-hover:opacity-100 [@media(hover:hover)]:flex">
                        + Add
                      </span>
                      {/* Touch screens never see the hover overlay, so the tile needs a visible cue. */}
                      <span className="absolute right-1 top-1 rounded-full bg-primary px-2 py-0.5 text-[10px] font-bold text-white shadow [@media(hover:hover)]:hidden">+ Add</span>
                    </span>
                    <span className="line-clamp-2 text-[11px] font-semibold leading-snug text-primaryDark">
                      {item.title}
                    </span>
                  </button>
                ))}
                {available.length === 0 && (
                  <p className="col-span-full rounded-xl border-2 border-dashed border-primary/20 bg-primary/5 p-6 text-center text-xs text-muted">
                    {query ? 'No books match that search.' : 'Every book is already on this shelf.'}
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-black/5 bg-gray-50 px-6 py-4">
            <span className="text-xs text-muted">
              {shelfMessage || 'Changes are saved when you press Save.'}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={closeShelfEditor}
                className="rounded-full border-2 border-primary/20 px-5 py-2.5 text-sm font-bold text-primaryDark transition hover:bg-primary/5"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveShelfWithBooks}
                disabled={isSavingShelfBooks}
                className="rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-2.5 text-sm font-bold text-white shadow-lg transition hover:shadow-xl hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
              >
                {isSavingShelfBooks ? 'Saving...' : editingShelf ? 'Save changes' : 'Create shelf'}
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }


  /** Blog manager: write, edit, publish and delete posts. */
  const renderBlogTab = () => (
    <div className="space-y-6">
      {!showPostEditor ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted">
            {blogLoading ? 'Loading posts...' : `${blogPosts.length} post${blogPosts.length === 1 ? '' : 's'}`}
          </p>
          <button
            type="button"
            onClick={openNewPost}
            className="rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-lg transition-all hover:shadow-xl hover:-translate-y-0.5"
          >
            + Write a post
          </button>
        </div>
      ) : (
        <div className="panel-card rounded-3xl bg-gradient-to-br from-white to-purple-50/50 p-6 shadow-xl border border-purple-200/50">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-display text-xl gradient-text">
              {editingPost ? `Edit "${editingPost.title}"` : 'New post'}
            </h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPostPreview((v) => !v)}
                className="rounded-full border-2 border-primary/20 px-4 py-2 text-xs font-bold text-primaryDark hover:bg-primary/5 transition-colors"
              >
                {postPreview ? 'Back to editing' : 'Preview'}
              </button>
              <button
                type="button"
                onClick={() => { setShowPostEditor(false); resetPostForm() }}
                className="rounded-full border-2 border-primary/20 px-4 py-2 text-xs font-bold text-primaryDark hover:bg-primary/5 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>

          {postPreview ? (
            /* Mirrors the real article layout, including the image slider and
               the like button, so what the admin approves is what ships. */
            <div className="rounded-2xl border-2 border-primary/10 bg-gradient-to-b from-cream via-white to-white p-6 sm:p-10">
              <p className="mb-6 rounded-xl bg-primary/5 px-3 py-2 text-center text-[11px] font-semibold text-primaryDark">
                Preview of how this reads at{' '}
                <span className="font-mono">
                  /blog/{editingPost ? editingPost.slug : blogSlug(postTitle) || 'your-post'}
                </span>
              </p>

              <div className="mx-auto max-w-2xl">
                <header className="text-center">
                  {postTags.trim() && (
                    <div className="mb-4 flex flex-wrap justify-center gap-1.5">
                      {postTags.split(',').map((t) => t.trim()).filter(Boolean).map((tag) => (
                        <span key={tag} className="rounded-full bg-primary/10 px-3 py-1 text-[10px] font-bold uppercase tracking-[0.12em] text-primaryDark">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                  <h1 className="font-display text-3xl font-bold leading-tight text-primaryDark sm:text-4xl">
                    {postTitle || 'Untitled'}
                  </h1>
                  {(postExcerpt.trim() || postBody.trim()) && (
                    <p className="mx-auto mt-4 max-w-xl text-base leading-relaxed text-muted">
                      {postExcerpt.trim() || deriveExcerpt(postBody)}
                    </p>
                  )}
                  <div className="mt-5 flex flex-wrap items-center justify-center gap-2 text-sm text-muted">
                    <span className="font-semibold text-primaryDark">{postAuthor || 'Eduvate Kids'}</span>
                    <span aria-hidden="true">&middot;</span>
                    <span>
                      {postPublishedAt
                        ? new Date(postPublishedAt).toLocaleDateString('en-US', {
                            year: 'numeric',
                            month: 'long',
                            day: 'numeric'
                          })
                        : 'today'}
                    </span>
                    <span aria-hidden="true">&middot;</span>
                    <span>{readingMinutes(postBody)} min read</span>
                  </div>
                  <div className="mx-auto mt-7 h-px w-20 bg-gradient-to-r from-transparent via-primary/40 to-transparent" />
                </header>

                {/* Saved images plus any picked in this session, so a new post
                    previews its slider before the first save. */}
                {[...postExistingImages, ...postImagePreviews].length > 0 && (
                  <ImageSlider
                    images={[...postExistingImages, ...postImagePreviews]}
                    alt={postTitle || 'Post image'}
                    // Matches the live article, so the preview is honest about
                    // how much of the image a reader will actually see.
                    fit="contain"
                    className="mt-8 aspect-[16/9] w-full rounded-[1.75rem] bg-gradient-to-br from-primary/5 via-cream to-secondary/5 shadow-lg"
                  />
                )}

                <div
                  className="article-body mt-10"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(postBody) }}
                />

                <div className="mt-10 flex flex-wrap items-center justify-between gap-4 border-t border-black/5 pt-6">
                  {/* Inert on purpose: this is a preview, not the live post. */}
                  <span
                    title="Readers tap this on the published article"
                    className="inline-flex items-center gap-2 rounded-full border-2 border-primary/20 bg-white px-5 py-2.5 text-sm font-bold text-primaryDark opacity-70"
                  >
                    <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 21s-7.5-4.35-9.6-8.4A5.4 5.4 0 0112 5.6a5.4 5.4 0 019.6 7C19.5 16.65 12 21 12 21z" />
                    </svg>
                    <span>{Math.max(0, Math.round(parseNumber(postLikes)))}</span>
                    <span>Like</span>
                  </span>
                  <span className="text-[11px] text-muted">Readers can like this once each.</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Title *</label>
                <input
                  type="text"
                  value={postTitle}
                  onChange={(e) => setPostTitle(e.target.value)}
                  placeholder="How to Start a Ramadan Reading Routine"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
                {editingPost ? (
                  <p className="mt-1.5 text-[11px] text-muted">
                    Address stays <span className="font-mono">/blog/{editingPost.slug}</span> so shared links keep working.
                  </p>
                ) : (
                  postTitle.trim() && (
                    <p className="mt-1.5 text-[11px] text-muted">
                      Address: <span className="font-mono">/blog/{blogSlug(postTitle) || '(needs a letter or number)'}</span>
                    </p>
                  )
                )}
              </div>

              <div className="sm:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
                  Summary <span className="normal-case font-medium">(optional, taken from the first lines if blank)</span>
                </label>
                <input
                  type="text"
                  value={postExcerpt}
                  onChange={(e) => setPostExcerpt(e.target.value)}
                  placeholder="One line shown on the blog card and in search results"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
              </div>

              <div className="sm:col-span-2">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted">Content * (Markdown)</label>
                  <label className="cursor-pointer rounded-full border-2 border-primary/20 px-3 py-1.5 text-[11px] font-bold text-primaryDark hover:bg-primary/5 transition-colors">
                    <input
                      type="file"
                      accept=".md,.markdown,.txt"
                      className="hidden"
                      onChange={(e) => { handleMarkdownFile(e.target.files?.[0]); e.target.value = '' }}
                    />
                    Load a .md file
                  </label>
                </div>
                <textarea
                  value={postBody}
                  onChange={(e) => setPostBody(e.target.value)}
                  rows={16}
                  placeholder={'# A heading\n\nWrite here, or paste a whole Markdown document.\n\n- bullet points\n- **bold** and *italic*\n- [links](https://example.com)'}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 font-mono text-xs leading-relaxed hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
                <p className="mt-1.5 text-[11px] text-muted">
                  {readingMinutes(postBody)} min read &middot; supports headings, bold, italic, lists, quotes, links, images and code.
                </p>
              </div>

              <div className="sm:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
                  Images <span className="normal-case font-medium">(more than one becomes a slider)</span>
                </label>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={(e) => setPostNewImages(Array.from(e.target.files || []))}
                  className="w-full rounded-xl border-2 border-dashed border-primary/25 px-4 py-3 text-xs"
                />
                {(postExistingImages.length > 0 || postImagePreviews.length > 0) && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {postExistingImages.map((src) => (
                      <span key={src} className="relative">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={src} alt="" className="h-20 w-20 rounded-xl object-cover ring-1 ring-black/10" />
                        <button
                          type="button"
                          onClick={() => setPostExistingImages((prev) => prev.filter((s) => s !== src))}
                          aria-label="Remove image"
                          className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-red-600 text-xs font-bold text-white shadow"
                        >
                          x
                        </button>
                      </span>
                    ))}
                    {postImagePreviews.map((src, i) => (
                      <span key={src} className="relative">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={src} alt="" className="h-20 w-20 rounded-xl object-cover ring-2 ring-primary/40" />
                        <span className="absolute bottom-0 inset-x-0 rounded-b-xl bg-primary/80 text-center text-[9px] font-bold text-white">new</span>
                        <button
                          type="button"
                          onClick={() => setPostNewImages((prev) => prev.filter((_, n) => n !== i))}
                          aria-label="Remove image"
                          className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-red-600 text-xs font-bold text-white shadow"
                        >
                          x
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Author</label>
                <input
                  type="text"
                  value={postAuthor}
                  onChange={(e) => setPostAuthor(e.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Date</label>
                <input
                  type="date"
                  value={postPublishedAt}
                  onChange={(e) => setPostPublishedAt(e.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
                  Tags <span className="normal-case font-medium">(comma separated)</span>
                </label>
                <input
                  type="text"
                  value={postTags}
                  onChange={(e) => setPostTags(e.target.value)}
                  placeholder="ramadan, reading habits"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Likes</label>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  value={postLikes}
                  onChange={(e) => setPostLikes(e.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                />
                <p className="mt-1.5 text-[11px] text-muted">Readers add to this by tapping the heart.</p>
              </div>

              <label className="sm:col-span-2 flex items-center gap-3 rounded-xl border-2 border-primary/20 px-4 py-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={postPublished}
                  onChange={(e) => setPostPublished(e.target.checked)}
                  className="h-4 w-4 rounded border-primary/30 text-primary focus:ring-primary/50"
                />
                <span className="text-sm font-semibold text-primaryDark">
                  Published
                  <span className="ml-1 font-normal text-muted">
                    (unpublished posts stay here as drafts and never appear on the site)
                  </span>
                </span>
              </label>
            </div>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleSavePost}
              disabled={isSavingPost}
              className="rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-lg transition-all hover:shadow-xl hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
            >
              {isSavingPost ? 'Saving...' : editingPost ? 'Save changes' : 'Create post'}
            </button>
            {blogMessage && (
              <span className="rounded-full bg-primary/5 border border-primary/20 px-4 py-2 text-xs font-medium text-primaryDark">
                {blogMessage}
              </span>
            )}
          </div>
        </div>
      )}

      {!showPostEditor && blogMessage && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-xs font-medium text-primaryDark">
          {blogMessage}
        </div>
      )}

      {!showPostEditor && (
        <div className="panel-card overflow-hidden rounded-3xl bg-white shadow-xl border border-primary/10">
          {blogLoading ? (
            <p className="px-6 py-10 text-center text-sm text-muted">Loading posts...</p>
          ) : blogPosts.length === 0 ? (
            <p className="px-6 py-10 text-center text-sm text-muted">
              No posts yet. Write your first one above.
            </p>
          ) : (
            <ul className="divide-y divide-black/5">
              {blogPosts.map((post) => (
                <li key={post.id} className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-primaryDark">{post.title}</span>
                      {!post.published && (
                        <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-bold text-amber-700 border border-amber-200">
                          Draft
                        </span>
                      )}
                      <span className="rounded-full bg-pink-50 px-2.5 py-0.5 text-[11px] font-bold text-pink-700 border border-pink-200">
                        {post.likes} {post.likes === 1 ? 'like' : 'likes'}
                      </span>
                      {post.images.length > 1 && (
                        <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-[11px] font-bold text-gray-600 border border-gray-200">
                          {post.images.length} images
                        </span>
                      )}
                    </div>
                    {post.excerpt && <p className="mt-1 line-clamp-1 text-xs text-muted">{post.excerpt}</p>}
                    <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted">
                      <span>{post.publishedAt ? new Date(post.publishedAt).toLocaleDateString() : 'no date'}</span>
                      <span aria-hidden="true">&middot;</span>
                      <span>{post.author}</span>
                      <span aria-hidden="true">&middot;</span>
                      {post.published ? (
                        <a
                          href={`https://eduvatekids.com/blog/${post.slug}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-primary underline hover:no-underline"
                        >
                          /blog/{post.slug}
                        </a>
                      ) : (
                        <span className="font-mono">/blog/{post.slug}</span>
                      )}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleSetPostLikes(post, post.likes + 1)}
                      title="Add a like"
                      className="rounded-full bg-pink-50 px-2.5 py-1.5 text-[11px] font-bold text-pink-700 border border-pink-200 hover:bg-pink-100 transition-colors"
                    >
                      +1
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSetPostLikes(post, post.likes - 1)}
                      disabled={post.likes <= 0}
                      title="Remove a like"
                      className="rounded-full bg-pink-50 px-2.5 py-1.5 text-[11px] font-bold text-pink-700 border border-pink-200 hover:bg-pink-100 transition-colors disabled:opacity-40"
                    >
                      -1
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditPost(post)}
                      className="rounded-full bg-blue-50 px-3 py-1.5 text-[11px] font-bold text-blue-700 border border-blue-200 hover:bg-blue-100 transition-colors"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => handleTogglePostPublished(post)}
                      className="rounded-full bg-amber-50 px-3 py-1.5 text-[11px] font-bold text-amber-700 border border-amber-200 hover:bg-amber-100 transition-colors"
                    >
                      {post.published ? 'Unpublish' : 'Publish'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeletePost(post)}
                      className="rounded-full bg-red-50 px-3 py-1.5 text-[11px] font-bold text-red-700 border border-red-200 hover:bg-red-100 transition-colors"
                    >
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )

  /**
   * Reviews manager.
   *
   * Defaults to the Pending filter: the job that actually needs doing here is
   * clearing new submissions, and an approved-heavy list would bury them.
   */
  const renderReviewsTab = () => {
    const pending = reviews.filter((r) => !r.approved)
    const approved = reviews.filter((r) => r.approved)
    const shown =
      reviewFilter === 'pending' ? pending : reviewFilter === 'approved' ? approved : reviews
    const average = averageRating(approved)
    const breakdown = ratingBreakdown(approved)

    const FILTERS: { id: typeof reviewFilter; label: string; count: number }[] = [
      { id: 'pending', label: 'Pending', count: pending.length },
      { id: 'approved', label: 'Approved', count: approved.length },
      { id: 'all', label: 'All', count: reviews.length }
    ]

    return (
      <div className="space-y-6">
        {/* Summary: what is live, and how the ratings sit. */}
        <div className="panel-card grid gap-6 rounded-3xl bg-gradient-to-br from-white to-purple-50/50 p-6 shadow-xl border border-purple-200/50 sm:grid-cols-[auto,1fr,auto]">
          <div className="text-center sm:text-left">
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-muted">Live average</p>
            <p className="mt-1 font-display text-4xl gradient-text">
              {average ? average.toFixed(1) : '-'}
            </p>
            <p className="text-xs text-muted">
              from {approved.length} approved {approved.length === 1 ? 'review' : 'reviews'}
            </p>
          </div>

          <div className="space-y-1.5">
            {[5, 4, 3, 2, 1].map((star) => {
              const count = breakdown[star - 1]
              const pct = approved.length ? (count / approved.length) * 100 : 0
              return (
                <div key={star} className="flex items-center gap-2">
                  <span className="w-10 shrink-0 text-[11px] font-bold text-primaryDark">{star}★</span>
                  <span className="h-2 flex-1 overflow-hidden rounded-full bg-black/5">
                    <span
                      className="block h-full rounded-full bg-gradient-to-r from-amber-300 to-amber-400"
                      style={{ width: `${pct}%` }}
                    />
                  </span>
                  <span className="w-6 shrink-0 text-right text-[11px] text-muted">{count}</span>
                </div>
              )
            })}
          </div>

          <div className="flex flex-col justify-center gap-2">
            <button
              type="button"
              onClick={openNewReview}
              className="rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2.5 text-xs font-bold text-white shadow-lg transition-all hover:shadow-xl hover:-translate-y-0.5"
            >
              + Write a review
            </button>
            <a
              href="https://eduvatekids.com/reviews/new"
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-full border-2 border-primary/20 px-5 py-2.5 text-center text-xs font-bold text-primaryDark transition-colors hover:bg-primary/5"
            >
              Open the public form
            </a>
            <p className="text-center text-[10px] leading-tight text-muted">
              Share <span className="font-mono">/reviews/new</span> with customers
            </p>
          </div>
        </div>

        {/* Shown until the import has been run. Not gated on an empty list: a
            real customer review would otherwise hide the button before the
            originals were ever imported. The function keeps its own ledger, so
            pressing this twice cannot duplicate anything or bring back a
            testimonial that has since been deleted. */}
        {!reviewsLoading && !reviewsSeeded && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-primary/20 bg-primary/5 p-4">
            <p className="text-xs font-medium text-primaryDark">
              <span className="font-bold">Import the original testimonials.</span> The six quotes on
              the home page are built into the page as a fallback, so they cannot be edited or
              deleted here. Import them once and you get an editable copy of each; from then on the
              imported reviews are what the home page shows.
            </p>
            <button
              type="button"
              onClick={handleSeedReviews}
              className="shrink-0 rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2 text-xs font-bold text-white shadow-soft transition-all hover:-translate-y-0.5 hover:shadow-lg"
            >
              Import them
            </button>
          </div>
        )}

        {pending.length > 0 && reviewFilter !== 'pending' && (
          <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-xs font-bold text-amber-900">
            {pending.length} {pending.length === 1 ? 'review is' : 'reviews are'} waiting for approval.
          </div>
        )}

        {showReviewEditor && (
          <div className="panel-card rounded-3xl bg-gradient-to-br from-white to-purple-50/50 p-6 shadow-xl border border-purple-200/50">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <h3 className="font-display text-xl gradient-text">
                {editingReview ? `Edit the review from ${editingReview.name}` : 'New review'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowReviewEditor(false)
                  resetReviewForm()
                }}
                className="rounded-full border-2 border-primary/20 px-4 py-2 text-xs font-bold text-primaryDark hover:bg-primary/5 transition-colors"
              >
                Cancel
              </button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1.5 block text-xs font-bold text-primaryDark">Name</span>
                <input
                  type="text"
                  value={reviewName}
                  onChange={(e) => setReviewName(e.target.value)}
                  maxLength={MAX_NAME}
                  placeholder="Amina M."
                  className="w-full rounded-xl border-2 border-primary/15 px-4 py-2.5 text-sm outline-none focus:border-primary/40"
                />
              </label>

              <label className="block">
                <span className="mb-1.5 block text-xs font-bold text-primaryDark">
                  Role <span className="font-medium text-muted">(optional)</span>
                </span>
                <input
                  type="text"
                  value={reviewRole}
                  onChange={(e) => setReviewRole(e.target.value)}
                  maxLength={MAX_ROLE}
                  placeholder="Parent of a 6-year-old"
                  className="w-full rounded-xl border-2 border-primary/15 px-4 py-2.5 text-sm outline-none focus:border-primary/40"
                />
              </label>

              <label className="block sm:col-span-2">
                <span className="mb-1.5 block text-xs font-bold text-primaryDark">Review</span>
                <textarea
                  value={reviewQuote}
                  onChange={(e) => setReviewQuote(e.target.value)}
                  maxLength={MAX_QUOTE}
                  rows={5}
                  placeholder="What did they say?"
                  className="w-full resize-y rounded-xl border-2 border-primary/15 px-4 py-2.5 text-sm outline-none focus:border-primary/40"
                />
                <span className="mt-1 block text-right text-[11px] text-muted">
                  {reviewQuote.length}/{MAX_QUOTE}
                </span>
              </label>

              <div className="sm:col-span-2">
                <span className="mb-1.5 block text-xs font-bold text-primaryDark">Rating</span>
                <div className="flex items-center gap-1">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => setReviewStars(n)}
                      aria-label={`${n} ${n === 1 ? 'star' : 'stars'}`}
                      aria-pressed={reviewStars === n}
                      className={`text-3xl leading-none transition-transform hover:scale-110 ${
                        n <= reviewStars ? 'text-amber-400' : 'text-black/15'
                      }`}
                    >
                      ★
                    </button>
                  ))}
                  <span className="ml-2 text-xs font-semibold text-muted">{reviewStars} of 5</span>
                </div>
              </div>

              <label className="flex items-center gap-2 text-sm font-semibold text-primaryDark">
                <input
                  type="checkbox"
                  checked={reviewApproved}
                  onChange={(e) => setReviewApproved(e.target.checked)}
                  className="h-4 w-4 rounded border-primary/30"
                />
                Approved (shown on the site)
              </label>

              <label className="flex items-center gap-2 text-sm font-semibold text-primaryDark">
                <input
                  type="checkbox"
                  checked={reviewFeatured}
                  onChange={(e) => setReviewFeatured(e.target.checked)}
                  className="h-4 w-4 rounded border-primary/30"
                />
                Featured (shown first)
              </label>
            </div>

            <button
              type="button"
              onClick={handleSaveReview}
              disabled={isSavingReview}
              className="mt-5 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-lg transition-all hover:shadow-xl hover:-translate-y-0.5 disabled:opacity-50"
            >
              {isSavingReview ? 'Saving...' : editingReview ? 'Save changes' : 'Add review'}
            </button>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setReviewFilter(f.id)}
              className={`rounded-full px-4 py-2 text-xs font-bold transition-all ${
                reviewFilter === f.id
                  ? 'bg-gradient-to-r from-primary to-secondary text-white shadow-md'
                  : 'border-2 border-primary/15 bg-white text-primaryDark hover:border-primary/35 hover:bg-primary/5'
              }`}
            >
              {f.label} ({f.count})
            </button>
          ))}
        </div>

        {reviewMessage && (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-xs font-medium text-primaryDark">
            {reviewMessage}
          </div>
        )}

        <div className="panel-card overflow-hidden rounded-3xl bg-white shadow-xl border border-primary/10">
          {reviewsLoading ? (
            <p className="px-6 py-10 text-center text-sm text-muted">Loading reviews...</p>
          ) : shown.length === 0 ? (
            <p className="px-6 py-10 text-center text-sm text-muted">
              {reviewFilter === 'pending'
                ? 'Nothing waiting for approval.'
                : reviewFilter === 'approved'
                  ? 'No approved reviews yet.'
                  : 'No reviews yet. Write one above, or share the public form with a customer.'}
            </p>
          ) : (
            <ul className="divide-y divide-black/5">
              {shown.map((review) => (
                <li key={review.id} className="flex flex-wrap items-start justify-between gap-3 px-6 py-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-amber-400" aria-label={`${review.rating} of 5 stars`}>
                        {'★'.repeat(review.rating)}
                        <span className="text-black/15">{'★'.repeat(5 - review.rating)}</span>
                      </span>
                      <span className="font-bold text-primaryDark">{review.name}</span>
                      {!review.approved && (
                        <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-bold text-amber-700">
                          Pending
                        </span>
                      )}
                      {review.featured && (
                        <span className="rounded-full border border-purple-200 bg-purple-50 px-2.5 py-0.5 text-[11px] font-bold text-purple-700">
                          Featured
                        </span>
                      )}
                      {review.source === 'admin' && (
                        <span className="rounded-full border border-gray-200 bg-gray-100 px-2.5 py-0.5 text-[11px] font-bold text-gray-600">
                          Written by us
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 whitespace-pre-line text-xs leading-relaxed text-muted">
                      {review.quote}
                    </p>
                    <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted">
                      {review.role && (
                        <>
                          <span>{review.role}</span>
                          <span aria-hidden="true">&middot;</span>
                        </>
                      )}
                      <span>
                        {review.createdAt ? new Date(review.createdAt).toLocaleString() : 'no date'}
                      </span>
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleToggleReviewApproved(review)}
                      className={`rounded-full px-3 py-1.5 text-[11px] font-bold border transition-colors ${
                        review.approved
                          ? 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100'
                          : 'bg-green-50 text-green-700 border-green-200 hover:bg-green-100'
                      }`}
                    >
                      {review.approved ? 'Unapprove' : 'Approve'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleReviewFeatured(review)}
                      title={review.featured ? 'Stop featuring' : 'Show this one first'}
                      className="rounded-full border border-purple-200 bg-purple-50 px-3 py-1.5 text-[11px] font-bold text-purple-700 transition-colors hover:bg-purple-100"
                    >
                      {review.featured ? 'Unfeature' : 'Feature'}
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditReview(review)}
                      className="rounded-full border border-blue-200 bg-blue-50 px-3 py-1.5 text-[11px] font-bold text-blue-700 transition-colors hover:bg-blue-100"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteReview(review)}
                      className="rounded-full border border-red-200 bg-red-50 px-3 py-1.5 text-[11px] font-bold text-red-700 transition-colors hover:bg-red-100"
                    >
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    )
  }

  /** Freebies manager: Drive links revealed after a visitor subscribes. */
  const renderFreebiesTab = () => (
    <div className="space-y-6">
      <div className="panel-card rounded-3xl bg-gradient-to-br from-white to-purple-50/50 p-6 shadow-xl border border-purple-200/50">
        <h3 className="font-display text-xl gradient-text">
          {editingFreebie ? `Edit "${editingFreebie.title}"` : 'Add a freebie'}
        </h3>
        <p className="mt-1 text-xs text-muted">
          Host the file on Google Drive and paste its share link here. Visitors enter their email
          to reveal it, and the address is saved to your subscriber list.
        </p>

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Title *</label>
            <input
              type="text"
              value={freebieTitle}
              onChange={(e) => setFreebieTitle(e.target.value)}
              placeholder="Ramadan Reading Chart"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Description</label>
            <input
              type="text"
              value={freebieDescription}
              onChange={(e) => setFreebieDescription(e.target.value)}
              placeholder="A printable chart for tracking daily reading through Ramadan"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
              Google Drive link *
            </label>
            <input
              type="url"
              value={freebieUrl}
              onChange={(e) => setFreebieUrl(e.target.value)}
              placeholder="https://drive.google.com/file/d/..."
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
            />
            <p className="mt-1.5 text-[11px] text-muted">
              In Drive, set sharing to <span className="font-semibold">Anyone with the link</span>,
              otherwise subscribers will hit a permission wall.
            </p>
          </div>

          <div>
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
              File details <span className="normal-case font-medium">(shown on the button)</span>
            </label>
            <input
              type="text"
              value={freebieFileLabel}
              onChange={(e) => setFreebieFileLabel(e.target.value)}
              placeholder="PDF, 4 pages"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
            />
          </div>

          <div>
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Order</label>
            <input
              type="number"
              inputMode="decimal"
              value={freebieOrder}
              onChange={(e) => setFreebieOrder(e.target.value)}
              placeholder="0"
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Cover image</label>
            <input
              type="file"
              accept="image/*"
              onChange={(e) => setFreebieCoverFile(e.target.files?.[0] ?? null)}
              className="w-full rounded-xl border-2 border-dashed border-primary/25 px-4 py-3 text-xs"
            />
            {(freebieCover || freebieCoverFile) && (
              <div className="mt-3 flex items-center gap-3">
                {freebieCover && !freebieCoverFile && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={freebieCover} alt="" className="h-20 w-20 rounded-xl object-cover ring-1 ring-black/10" />
                )}
                {freebieCoverFile && (
                  <span className="text-xs font-semibold text-primaryDark">
                    {freebieCoverFile.name} will be uploaded on save
                  </span>
                )}
                {freebieCover && !freebieCoverFile && (
                  <button
                    type="button"
                    onClick={() => setFreebieCover('')}
                    className="text-xs font-bold text-red-600 underline"
                  >
                    Remove
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleSaveFreebie}
            disabled={isSavingFreebie}
            className="rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-lg transition-all hover:shadow-xl hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
          >
            {isSavingFreebie ? 'Saving...' : editingFreebie ? 'Save changes' : 'Add freebie'}
          </button>
          {editingFreebie && (
            <button
              type="button"
              onClick={resetFreebieForm}
              className="rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
            >
              Cancel
            </button>
          )}
          {freebieMessage && (
            <span className="rounded-full bg-primary/5 border border-primary/20 px-4 py-2 text-xs font-medium text-primaryDark">
              {freebieMessage}
            </span>
          )}
        </div>
      </div>

      <div className="panel-card overflow-hidden rounded-3xl bg-white shadow-xl border border-primary/10">
        <div className="flex flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-primary/5 to-secondary/5 px-6 py-5 border-b border-primary/10">
          <h3 className="font-display text-xl gradient-text">
            Freebies ({freebies.length})
          </h3>
          <div className="flex items-center gap-3">
            {subscriberCount !== null && (
              <span className="rounded-full bg-white px-4 py-2 text-xs font-bold text-primaryDark shadow-sm border border-primary/10">
                {subscriberCount} subscriber{subscriberCount === 1 ? '' : 's'}
              </span>
            )}
            <button
              type="button"
              onClick={handleExportSubscribers}
              className="rounded-full border-2 border-green-300 bg-white px-4 py-2 text-xs font-bold text-green-700 hover:bg-green-50 transition-colors"
            >
              Export emails
            </button>
          </div>
        </div>

        {freebiesLoading ? (
          <p className="px-6 py-10 text-center text-sm text-muted">Loading...</p>
        ) : freebies.length === 0 ? (
          <p className="px-6 py-10 text-center text-sm text-muted">
            No freebies yet. Add your first one above.
          </p>
        ) : (
          <ul className="divide-y divide-black/5">
            {freebies.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  {f.coverImage ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={f.coverImage} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover ring-1 ring-black/10" />
                  ) : (
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primaryDark">
                      <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                      </svg>
                    </span>
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-primaryDark">{f.title}</span>
                      {!f.active && (
                        <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-bold text-amber-700 border border-amber-200">
                          Hidden
                        </span>
                      )}
                      <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-[11px] font-bold text-gray-600 border border-gray-200">
                        {f.downloads} download{f.downloads === 1 ? '' : 's'}
                      </span>
                    </div>
                    {f.description && <p className="mt-0.5 line-clamp-1 text-xs text-muted">{f.description}</p>}
                    <a
                      href={f.fileUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-0.5 block truncate text-[11px] text-primary underline"
                    >
                      {f.fileUrl}
                    </a>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingFreebie(f)
                      setFreebieTitle(f.title)
                      setFreebieDescription(f.description)
                      setFreebieUrl(f.fileUrl)
                      setFreebieFileLabel(f.fileLabel)
                      setFreebieOrder(String(f.order))
                      setFreebieCover(f.coverImage)
                      setFreebieCoverFile(null)
                      setFreebieMessage('')
                    }}
                    className="rounded-full bg-blue-50 px-3 py-1.5 text-[11px] font-bold text-blue-700 border border-blue-200 hover:bg-blue-100 transition-colors"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleFreebieActive(f)}
                    className="rounded-full bg-amber-50 px-3 py-1.5 text-[11px] font-bold text-amber-700 border border-amber-200 hover:bg-amber-100 transition-colors"
                  >
                    {f.active ? 'Hide' : 'Show'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteFreebie(f)}
                    className="rounded-full bg-red-50 px-3 py-1.5 text-[11px] font-bold text-red-700 border border-red-200 hover:bg-red-100 transition-colors"
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )

  /** Submissions: everything visitors send in, in one place. */
  const renderSubmissionsTab = () => {
    const source = SUBMISSION_SOURCES.find((s) => s.id === submissionKind)

    /** The two or three fields worth showing in the list for each collection. */
    const summarise = (row: Record<string, unknown>) => {
      const str = (k: string) => String(row[k] ?? '').trim()
      switch (submissionKind) {
        case 'subscribers':
          return {
            primary: str('email') || '(no email)',
            secondary: Array.isArray(row.freebies) ? `Took: ${(row.freebies as string[]).join(', ')}` : ''
          }
        case 'contactMessages':
          return {
            primary: `${str('name') || 'Someone'} — ${str('subject') || 'No subject'}`,
            secondary: str('message')
          }
        case 'bookRequests':
          return {
            primary: str('title') || str('bookTitle') || '(untitled request)',
            secondary: [str('name'), str('email')].filter(Boolean).join(' · ')
          }
        default:
          return {
            primary: str('name') || str('organisation') || str('organization') || '(enquiry)',
            secondary: [str('email'), str('eventType'), str('location')].filter(Boolean).join(' · ')
          }
      }
    }

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2">
            {SUBMISSION_SOURCES.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSubmissionKind(s.id)}
                className={`rounded-full px-4 py-2 text-xs font-bold transition ${
                  submissionKind === s.id
                    ? 'bg-gradient-to-r from-primary to-secondary text-white shadow-md'
                    : 'border-2 border-primary/20 bg-white text-primaryDark hover:bg-primary/5'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={handleExportSubmissions}
            disabled={!submissionRows.length}
            className="rounded-full border-2 border-green-300 bg-white px-4 py-2 text-xs font-bold text-green-700 transition hover:bg-green-50 disabled:opacity-40"
          >
            Export to Excel
          </button>
        </div>

        {submissionMessage && (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-xs font-medium text-primaryDark">
            {submissionMessage}
          </div>
        )}

        <div className="panel-card overflow-hidden rounded-3xl bg-white shadow-xl border border-primary/10">
          <div className="flex flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-primary/5 to-secondary/5 px-6 py-4 border-b border-primary/10">
            <h3 className="font-display text-lg gradient-text">
              {source?.label} {!submissionsLoading && `(${submissionRows.length})`}
            </h3>
            <p className="text-[11px] text-muted">Newest first. Click a row for the full details.</p>
          </div>

          {submissionsLoading ? (
            <p className="px-6 py-10 text-center text-sm text-muted">Loading...</p>
          ) : submissionRows.length === 0 ? (
            <p className="px-6 py-10 text-center text-sm text-muted">{source?.empty}</p>
          ) : (
            <ul className="divide-y divide-black/5">
              {submissionRows.map((row) => {
                const { primary, secondary } = summarise(row)
                const status = String(row.status ?? '').trim()
                return (
                  <li key={String(row.id)}>
                    <button
                      type="button"
                      onClick={() => setOpenSubmission(row)}
                      className="flex w-full flex-wrap items-center justify-between gap-3 px-6 py-4 text-left transition hover:bg-primary/5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-primaryDark">{primary}</span>
                          {status && (
                            <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-bold text-blue-700 border border-blue-200">
                              {status}
                            </span>
                          )}
                        </div>
                        {secondary && <p className="mt-1 line-clamp-1 text-xs text-muted">{secondary}</p>}
                      </div>
                      <span className="shrink-0 text-[11px] text-muted">{submissionDateLabel(row)}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {/* Detail view: every stored field, since these vary per collection. */}
        {openSubmission && (
          <div
            className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
            onClick={() => setOpenSubmission(null)}
            role="dialog"
            aria-modal="true"
            aria-label="Submission details"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="max-h-[85dvh] w-full max-w-lg overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl"
            >
              <div className="mb-4 flex items-center justify-between gap-3">
                <h3 className="font-display text-lg gradient-text">Details</h3>
                <button
                  type="button"
                  onClick={() => setOpenSubmission(null)}
                  aria-label="Close"
                  className="flex h-9 w-9 items-center justify-center rounded-full text-muted transition hover:bg-black/5"
                >
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <dl className="space-y-3 text-sm">
                {Object.entries(openSubmission)
                  .filter(([k]) => k !== 'id')
                  .map(([key, value]) => {
                    const ts = value as { toDate?: () => Date }
                    let display: string
                    if (typeof ts?.toDate === 'function') {
                      try {
                        display = ts.toDate().toLocaleString()
                      } catch {
                        display = ''
                      }
                    } else if (Array.isArray(value)) {
                      display = value.map(String).join(', ')
                    } else if (value && typeof value === 'object') {
                      display = JSON.stringify(value, null, 2)
                    } else {
                      display = String(value ?? '')
                    }
                    return (
                      <div key={key} className="border-b border-black/5 pb-3 last:border-0">
                        <dt className="text-[11px] font-bold uppercase tracking-wider text-muted">{key}</dt>
                        <dd className="mt-1 whitespace-pre-wrap break-words text-primaryDark">
                          {display || <span className="text-muted">(empty)</span>}
                        </dd>
                      </div>
                    )
                  })}
              </dl>
              {typeof openSubmission.email === 'string' && openSubmission.email && (
                <a
                  href={`mailto:${openSubmission.email}`}
                  className="mt-5 inline-flex w-full items-center justify-center rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-soft transition hover:-translate-y-0.5 hover:shadow-lg"
                >
                  Reply by email
                </a>
              )}
            </div>
          </div>
        )}
      </div>
    )
  }

  /** Website content: tabbed shell over shelves, blog and freebies. */
  const renderWebsite = () => (
    <div className="fade-up space-y-6">
      <div className="panel-card rounded-3xl bg-white p-2 shadow-xl border border-primary/10">
        <div className="flex flex-wrap gap-1">
          {WEBSITE_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setWebsiteTab(tab.id)}
              aria-current={websiteTab === tab.id ? 'page' : undefined}
              className={`flex-1 min-w-[120px] rounded-2xl px-5 py-3 text-sm font-bold transition-all ${
                websiteTab === tab.id
                  ? 'bg-gradient-to-r from-primary to-secondary text-white shadow-md'
                  : 'text-primaryDark hover:bg-primary/5'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <p className="text-sm text-muted">
        {WEBSITE_TABS.find((t) => t.id === websiteTab)?.blurb}
      </p>

      {/* The public pages are generated at build time, so content edits are not
          live until the site rebuilds. Say so plainly and offer the shortcut. */}
      {!demoMode && (
        <div
          className={`panel-card flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 p-4 ${
            publishPending ? 'border-amber-300 bg-amber-50' : 'border-primary/15 bg-primary/5'
          }`}
        >
          <p className={`text-xs font-medium ${publishPending ? 'text-amber-900' : 'text-muted'}`}>
            {publishPending ? (
              <>
                <span className="font-bold">Changes are not on the public site yet.</span>{' '}
                They publish automatically about 10 minutes after your last edit, or publish now.
              </>
            ) : (
              <>
                Public pages are up to date
                {publishState.lastDispatchAt
                  ? ` (last published ${new Date(publishState.lastDispatchAt).toLocaleString()})`
                  : ''}
                .
              </>
            )}
          </p>
          <button
            type="button"
            onClick={handlePublishNow}
            disabled={isPublishing}
            className="shrink-0 rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2 text-xs font-bold text-white shadow-soft transition-all hover:shadow-lg hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
          >
            {isPublishing ? 'Starting...' : 'Publish now'}
          </button>
        </div>
      )}
      {publishMessage && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-xs font-medium text-primaryDark">
          {publishMessage}
        </div>
      )}

      {/* Publishing dispatches a GitHub Actions build; if that build fails, or
          builds a branch without this content, the dashboard would otherwise
          report success while the site never changes. Link the run log so the
          admin can see what actually happened. */}
      {!demoMode && (
        <p className="text-[11px] text-muted">
          Publishing rebuilds the public site.{' '}
          <a
            href="https://github.com/phauxiyarh/EduvateKids/actions"
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-primaryDark underline hover:no-underline"
          >
            Check the build log
          </a>{' '}
          if a change has not appeared after about 15 minutes.
        </p>
      )}

      {demoMode ? (
        <div className="panel-card rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 text-sm text-amber-900">
          Website content is only editable in <strong>Live</strong> mode. Switch modes using the toggle in the header.
        </div>
      ) : websiteTab === 'shelves' ? (
        renderShelvesTab()
      ) : websiteTab === 'blog' ? (
        renderBlogTab()
      ) : websiteTab === 'reviews' ? (
        renderReviewsTab()
      ) : websiteTab === 'freebies' ? (
        renderFreebiesTab()
      ) : (
        renderSubmissionsTab()
      )}

      {renderShelfEditor()}
    </div>
  )

  const renderCatalog = () => (
    <div className="fade-up space-y-6">
      {/* Header */}
      <div className="panel-card rounded-3xl bg-gradient-to-br from-white to-purple-50/50 p-6 shadow-xl border border-purple-200/50">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl gradient-text">Product Catalog</h2>
            <p className="mt-1 text-sm text-muted">{catalogItems.length} items in catalog</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={handleLinkCatalogInventory}
              disabled={isLinkingCatalog}
              className="inline-flex items-center gap-2 rounded-full border-2 border-primary/20 px-5 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors disabled:opacity-50"
              type="button"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 010 5.656l-3 3a4 4 0 01-5.656-5.656l1.5-1.5m8.656-2.828a4 4 0 00-5.656 0l-3 3a4 4 0 000 5.656" /></svg>
              {isLinkingCatalog ? 'Linking...' : 'Link Catalog & Inventory'}
            </button>
            <button
              onClick={() => { resetCatalogForm(); setShowCreateCatalog(true) }}
              className="rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all"
              type="button"
            >
              + New Item
            </button>
          </div>
        </div>
        {catalogLinkMessage && (
          <div className="mt-3 rounded-xl bg-green-50 border border-green-200 p-3 text-xs font-medium text-green-700">
            {catalogLinkMessage}
          </div>
        )}

        {/* Each book also has a static /book/<slug> page built from this
            catalog. Those only refresh when the site rebuilds, so surface
            whether the public pages are currently behind. */}
        {!demoMode && (
          <div
            className={`mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 p-4 ${
              publishPending ? 'border-amber-300 bg-amber-50' : 'border-primary/15 bg-primary/5'
            }`}
          >
            <div className="flex items-start gap-3">
              <span
                className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
                  publishPending ? 'bg-amber-200 text-amber-800' : 'bg-primary/15 text-primaryDark'
                }`}
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0h6" />
                </svg>
              </span>
              <div>
                <p className={`text-sm font-bold ${publishPending ? 'text-amber-900' : 'text-primaryDark'}`}>
                  {publishPending
                    ? 'Catalog changes are not on the public site yet'
                    : 'Public product pages are up to date'}
                </p>
                <p className={`text-xs ${publishPending ? 'text-amber-800' : 'text-muted'}`}>
                  {publishPending
                    ? 'Each book has its own page for Google and AI search. These rebuild automatically about 10 minutes after your last edit, or publish now.'
                    : `Last published ${
                        publishState.lastDispatchAt
                          ? new Date(publishState.lastDispatchAt).toLocaleString()
                          : 'not yet'
                      }.`}
                </p>
                {publishState.lastError && (
                  <p className="mt-1 text-xs font-semibold text-red-600">
                    Last publish attempt failed. Try again, or check the deploy logs.
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={handlePublishNow}
              disabled={isPublishing}
              className="shrink-0 rounded-full bg-gradient-to-r from-primary to-secondary px-5 py-2.5 text-xs font-bold text-white shadow-soft transition-all hover:shadow-lg hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
            >
              {isPublishing ? 'Starting…' : 'Publish now'}
            </button>
          </div>
        )}
        {publishMessage && (
          <div className="mt-3 rounded-xl bg-primary/5 border border-primary/20 p-3 text-xs font-medium text-primaryDark">
            {publishMessage}
          </div>
        )}
      </div>

      {catalogMessage && (
        <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-xs text-red-600">
          {catalogMessage}
        </div>
      )}

      {/* Search & Filters */}
      <div className="panel-card rounded-3xl bg-white p-6 shadow-xl border border-primary/10">
        <div className="flex flex-wrap gap-4">
          <div className="flex-1 min-w-[200px]">
            <input
              type="text"
              value={catalogSearch}
              onChange={(e) => setCatalogSearch(e.target.value)}
              placeholder="Search by title or publisher..."
              className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
            />
          </div>
          <select
            value={catalogCategoryFilter}
            onChange={(e) => setCatalogCategoryFilter(e.target.value as 'All' | InventoryCategory)}
            className="rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
          >
            <option value="All">All Categories</option>
            {ALL_CATALOG_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>{cat}</option>
            ))}
          </select>
          <button
            type="button"
            aria-pressed={catalogNewOnly}
            onClick={() => setCatalogNewOnly((v) => !v)}
            className={`inline-flex min-h-[48px] items-center gap-1.5 rounded-xl border-2 px-4 text-sm font-bold transition ${
              catalogNewOnly
                ? 'border-transparent bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow'
                : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:border-emerald-300'
            }`}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9z" /></svg>
            New arrivals
            <span className={`rounded-full px-1.5 text-[11px] ${catalogNewOnly ? 'bg-white/25' : 'bg-emerald-600/10'}`}>{catalogNewCount}</span>
          </button>
        </div>
      </div>

      {/* Catalog Grid */}
      {filteredCatalogItems.length === 0 ? (
        <div className="panel-card rounded-3xl bg-white p-12 shadow-xl border border-primary/10 text-center flex flex-col items-center">
          <svg className="h-14 w-14 mb-4 text-primary/40" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M4 5a2 2 0 012-2h9a2 2 0 012 2v14l-6-3-6 3V5z" /></svg>
          <p className="text-lg font-semibold text-muted">No catalog items found</p>
          <p className="mt-2 text-sm text-muted">Click &quot;+ New Item&quot; to add your first product.</p>
        </div>
      ) : (
        <div className="grid gap-4 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4">
          {filteredCatalogItems.map((item) => (
            <div
              key={item.id}
              className="group relative flex flex-col rounded-2xl bg-white shadow-[0_4px_24px_rgba(124,58,237,0.08)] border border-primary/5 overflow-hidden hover:shadow-[0_8px_40px_rgba(124,58,237,0.16)] hover:-translate-y-1 transition-all duration-500"
            >
              {/* Image Slider - book covers show fully (object-contain, no cropping) */}
              <div className="relative aspect-[3/4] bg-gradient-to-br from-purple-50 via-blue-50 to-pink-50 overflow-hidden">
                {isNewArrival(item) && <NewArrivalBadge />}
                {item.images.length > 0 ? (
                  <>
                    <div className="relative h-full w-full">
                      {item.images.map((img, imgIdx) => (
                        <img
                          key={imgIdx}
                          src={img}
                          alt={`${item.title} ${imgIdx + 1}`}
                          className={`absolute inset-0 h-full w-full object-contain p-2 transition-all duration-700 ease-out ${
                            imgIdx === (catalogSliderIndex[item.id] ?? 0)
                              ? 'opacity-100 scale-100'
                              : 'opacity-0 scale-110'
                          }`}
                        />
                      ))}
                    </div>
                    {item.images.length > 1 && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            const cur = catalogSliderIndex[item.id] ?? 0
                            setCatalogSliderIndex((prev) => ({ ...prev, [item.id]: cur === 0 ? item.images.length - 1 : cur - 1 }))
                          }}
                          aria-label="Previous image"
                          className="absolute left-2 top-1/2 -translate-y-1/2 flex h-9 w-9 items-center justify-center rounded-full bg-white/90 backdrop-blur-sm text-primaryDark shadow-md opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-all duration-300 hover:scale-110"
                        >
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M15 19l-7-7 7-7" /></svg>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            const cur = catalogSliderIndex[item.id] ?? 0
                            setCatalogSliderIndex((prev) => ({ ...prev, [item.id]: cur === item.images.length - 1 ? 0 : cur + 1 }))
                          }}
                          aria-label="Next image"
                          className="absolute right-2 top-1/2 -translate-y-1/2 flex h-9 w-9 items-center justify-center rounded-full bg-white/90 backdrop-blur-sm text-primaryDark shadow-md opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-all duration-300 hover:scale-110"
                        >
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9 5l7 7-7 7" /></svg>
                        </button>
                        <div className="absolute bottom-1 left-1/2 -translate-x-1/2 flex items-center gap-0.5">
                          {item.images.map((_, dotIdx) => (
                            <button
                              key={dotIdx}
                              type="button"
                              aria-label={`Go to image ${dotIdx + 1}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                setCatalogSliderIndex((prev) => ({ ...prev, [item.id]: dotIdx }))
                              }}
                              className="flex items-center justify-center h-6 w-4 group/dot"
                            >
                              <span className={`block h-1.5 rounded-full transition-all duration-300 ${
                                dotIdx === (catalogSliderIndex[item.id] ?? 0)
                                  ? 'w-5 bg-white shadow-sm'
                                  : 'w-1.5 bg-white/50 group-hover/dot:bg-white/80'
                              }`} />
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <BookPlaceholder title={item.title} className="h-full w-full" />
                )}
              </div>

              {/* Content */}
              <div className="flex flex-1 flex-col p-3.5">
                {/* Badges row */}
                <div className="flex flex-wrap items-center gap-1 mb-2">
                  {(Array.isArray(item.category) ? item.category : [item.category]).map((cat) => (
                    <span key={cat} className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${catalogCategoryBadgeClasses[cat] || catalogCategoryBadgeClasses.Others}`}>
                      {cat}
                    </span>
                  ))}
                  {(Array.isArray(item.ageCategory) ? item.ageCategory : [item.ageCategory]).map((age) => (
                    <span
                      key={age}
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${catalogAgeBadgeClasses[age as AgeCategory]}`}
                      title={AGE_CATEGORIES[age as AgeCategory]?.range || age}
                    >
                      {ageShortLabel(age)}
                    </span>
                  ))}
                </div>

                <h3 className="font-display text-sm font-bold text-primaryDark leading-snug line-clamp-2 min-h-[2.5rem]">{item.title}</h3>
                <p className="mt-1 text-xs text-muted leading-relaxed line-clamp-2 min-h-[2rem]">{item.description}</p>

                <div className="mt-auto pt-3 space-y-2.5">
                  {/* Price and publisher row */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-lg font-extrabold gradient-text">${formatNumber(item.price)}</span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-purple-50 border border-purple-200/60 px-2 py-0.5 min-w-0">
                      <svg className="h-3 w-3 shrink-0 text-purple-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21l-7-5-7 5V5a2 2 0 012-2h10a2 2 0 012 2z" /></svg>
                      <span className="text-[11px] font-semibold text-purple-700 max-w-[80px] truncate">{item.publisher}</span>
                    </span>
                  </div>

                  {/* Actions */}
                  <div className="flex gap-1.5">
                    <button
                      onClick={() => openEditCatalogItem(item)}
                      className="flex-1 flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-bold bg-gradient-to-r from-blue-500 to-indigo-500 text-white shadow-sm transition-all duration-300 hover:shadow-md hover:-translate-y-0.5 active:scale-95"
                      type="button"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                      Edit
                    </button>
                    <button
                      onClick={() => setCatalogItemNewArrival(item, !isNewArrival(item))}
                      title={isNewArrival(item) ? 'Remove the New tag' : 'Tag as New arrival'}
                      aria-label={isNewArrival(item) ? `Remove the New tag from ${item.title}` : `Tag ${item.title} as a new arrival`}
                      aria-pressed={isNewArrival(item)}
                      className={`flex items-center justify-center rounded-lg px-2 py-1.5 text-xs font-bold border transition-all duration-300 hover:-translate-y-0.5 active:scale-95 ${
                        isNewArrival(item) ? 'border-emerald-300 bg-emerald-50 text-emerald-600' : 'border-black/10 text-muted hover:text-emerald-600'
                      }`}
                      type="button"
                    >
                      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill={isNewArrival(item) ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.8} aria-hidden="true"><path strokeLinejoin="round" d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9z" /></svg>
                    </button>
                    <button
                      onClick={() => { if (confirm('Delete this item? This cannot be undone.')) handleDeleteCatalogItem(item.id) }}
                      className="flex items-center justify-center rounded-lg px-2 py-1.5 text-xs font-bold text-red-500 border border-red-200 transition-all duration-300 hover:bg-red-50 hover:-translate-y-0.5 active:scale-95"
                      type="button"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-purple-50 via-blue-50 to-emerald-50">
        <div className="text-center">
          <div className="h-16 w-16 mx-auto mb-4 rounded-full border-4 border-primary/20 border-t-primary animate-spin" />
          <p className="text-lg font-semibold text-primaryDark">Loading dashboard...</p>
        </div>
      </div>
    )
  }

  return (
    <div className="relative min-h-screen text-ink bg-gradient-to-br from-gray-50 via-blue-50/30 to-purple-50/30">
      <div
        className="hero-svg-bg absolute inset-0 opacity-10"
        style={{
          backgroundImage: `url(${bg1.src})`,
          backgroundSize: '75% auto',
          backgroundRepeat: 'repeat'
        }}
      />
      {[
        { src: design1, classes: 'left-6 top-12 h-16 w-16 opacity-20' },
        { src: design2, classes: 'right-10 top-10 h-20 w-20 opacity-15' },
        { src: design1, classes: 'left-1/4 top-64 h-14 w-14 opacity-10' },
        { src: design2, classes: 'right-1/3 top-56 h-16 w-16 opacity-15' },
        { src: design1, classes: 'left-16 bottom-20 h-20 w-20 opacity-10' },
        { src: design2, classes: 'right-20 bottom-16 h-16 w-16 opacity-15' },
        { src: design1, classes: 'left-1/2 top-24 h-24 w-24 opacity-10' },
        { src: design2, classes: 'right-1/2 bottom-24 h-14 w-14 opacity-10' },
        { src: design1, classes: 'left-10 bottom-1/3 h-12 w-12 opacity-15' },
        { src: design2, classes: 'right-10 bottom-1/2 h-14 w-14 opacity-10' }
      ].map((item, index) => (
        <Image
          key={`dash-design-${index}`}
          src={item.src}
          alt=""
          width={160}
          height={160}
          priority={index === 0}
          className={`hero-drift ${index % 2 === 0 ? '' : 'delay'} pointer-events-none absolute z-0 ${item.classes}`}
        />
      ))}

      {/* Slim top bar: brand at the left, Live indicator + Settings + Logout at the right. */}
      <header className="sticky top-0 z-50 border-b border-primary/10 bg-white/80 backdrop-blur-xl shadow-[0_8px_30px_rgba(124,58,237,0.06)] animate-fadeIn">
        <div className="h-[3px] w-full bg-gradient-to-r from-primary via-secondary to-accentOne" aria-hidden="true" />
        <div className="w-full px-4">
          <div className="flex items-center justify-between py-3.5">
            {/* Left: mobile menu toggle + logo */}
            <div className="flex items-center gap-2.5">
              <button
                onClick={() => setMobileMenuOpen(true)}
                className="md:hidden flex h-10 w-10 items-center justify-center rounded-xl border-2 border-primary/30 text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Open menu"
                aria-expanded={mobileMenuOpen}
              >
                <svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" /></svg>
              </button>
              <a className="flex items-center gap-3 group" href="/">
                <Image
                  src={logo}
                  alt="Eduvate Kids logo"
                  width={32}
                  height={32}
                  className="group-hover:scale-110 transition-transform duration-300"
                />
                <div className="hidden sm:block">
                  <span className="font-display text-xl font-bold gradient-text">Eduvate Kids</span>
                  <p className="text-xs text-muted">Admin Dashboard</p>
                </div>
              </a>
            </div>

            {/* Right: Live indicator + Settings + Logout */}
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-gradient-to-r from-amber-50 to-green-50 border border-primary/20">
                <span className={`h-2 w-2 rounded-full ${demoMode ? 'bg-amber-500' : 'bg-green-500'}`} />
                <span className="text-[11px] font-bold text-primaryDark">{demoMode ? 'Demo' : 'Live'}</span>
              </div>
              {userRole === 'admin' && (
                <button
                  onClick={() => router.push('/settings')}
                  className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-primary/30 bg-white hover:bg-primary/5 hover:-translate-y-0.5 transition-all duration-300"
                  type="button"
                  aria-label="Settings"
                >
                  <svg className="h-5 w-5 text-primaryDark" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                </button>
              )}
              <button
                onClick={handleLogout}
                className="flex h-10 items-center justify-center gap-2 rounded-full border-2 border-red-200 bg-white px-3 sm:px-4 text-sm font-bold text-red-600 hover:bg-red-50 hover:-translate-y-0.5 transition-all duration-300"
                type="button"
                aria-label="Log out"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                </svg>
                <span className="hidden sm:inline">Log out</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* No z-index on the wrapper below or on <main>: either one makes a
          stacking context below the z-50 header, which then covered the top of
          every full-screen modal and the mobile menu drawer rendered inside it. */}
      {(() => {
        const navItems = NAV_ITEMS.filter((item) => userRole === 'admin' || item.id === 'pos')
        const current = NAV_ITEMS.find((n) => n.id === activeView) ?? NAV_ITEMS[0]
        return (
      <div className="relative flex">
        {/* ── Left sidebar (desktop): collapsible icon rail ── */}
        <aside
          className={`sticky top-[71px] hidden md:flex h-[calc(100vh-71px)] flex-col border-r border-primary/10 bg-white/70 backdrop-blur-xl transition-all duration-300 ${sidebarCollapsed ? 'w-[74px]' : 'w-60'}`}
        >
          <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1.5">
            {navItems.map((item) => (
              <button
                key={item.id}
                onClick={() => setActiveView(item.id as typeof activeView)}
                type="button"
                aria-current={activeView === item.id ? 'page' : undefined}
                title={sidebarCollapsed ? item.label : undefined}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-bold transition-all duration-200 ${sidebarCollapsed ? 'justify-center' : ''} ${
                  activeView === item.id
                    ? 'bg-gradient-to-r from-primary to-secondary text-white shadow-md'
                    : 'text-primaryDark hover:bg-primary/10'
                }`}
              >
                <NavIcon id={item.id} className="h-5 w-5 flex-shrink-0" />
                {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
              </button>
            ))}
          </nav>
          {/* collapse toggle */}
          <div className="border-t border-primary/10 p-3">
            <button
              onClick={() => setSidebarCollapsed((v) => !v)}
              type="button"
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold text-muted hover:bg-primary/5 transition-colors ${sidebarCollapsed ? 'justify-center' : ''}`}
            >
              <svg className={`h-5 w-5 flex-shrink-0 transition-transform duration-300 ${sidebarCollapsed ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
              </svg>
              {!sidebarCollapsed && <span>Collapse</span>}
            </button>
          </div>
        </aside>

        {/* ── Mobile slide-in sidebar ── */}
        {mobileMenuOpen && (
          <div className="md:hidden fixed inset-0 z-[60]">
            <div className="absolute inset-0 bg-ink/40 backdrop-blur-sm animate-fadeIn" onClick={() => setMobileMenuOpen(false)} aria-hidden="true" />
            <aside className="absolute left-0 top-0 h-full w-72 max-w-[82%] bg-white shadow-2xl animate-slideInLeft flex flex-col">
              <div className="flex items-center justify-between border-b border-primary/10 px-4 py-4">
                <span className="font-display text-lg font-bold gradient-text">Menu</span>
                <button onClick={() => setMobileMenuOpen(false)} type="button" aria-label="Close menu" className="flex h-11 w-11 items-center justify-center rounded-xl border border-primary/20 text-primaryDark hover:bg-primary/5">
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
              <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1.5">
                {navItems.map((item) => (
                  <button
                    key={item.id}
                    onClick={() => { setActiveView(item.id as typeof activeView); setMobileMenuOpen(false) }}
                    type="button"
                    aria-current={activeView === item.id ? 'page' : undefined}
                    className={`flex w-full items-center gap-3 rounded-xl px-3 py-3 text-sm font-bold transition-all duration-200 ${
                      activeView === item.id
                        ? 'bg-gradient-to-r from-primary to-secondary text-white shadow-md'
                        : 'text-primaryDark hover:bg-primary/10'
                    }`}
                  >
                    <NavIcon id={item.id} className="h-5 w-5 flex-shrink-0" />
                    <span>{item.label}</span>
                  </button>
                ))}
              </nav>
            </aside>
          </div>
        )}

        {/* ── Main content ── */}
        <main className="relative min-w-0 flex-1 px-4 py-8 md:px-8 md:py-10">
          <div className="mx-auto max-w-6xl">
            <section className="flex-1 space-y-8">
              <div className="fade-up">
                <h1 className="font-display text-3xl md:text-4xl gradient-text">{current.title}</h1>
                <p className="mt-3 text-sm text-muted max-w-2xl">{current.subtitle}</p>
              </div>

              {activeView === 'home' && renderHome()}
              {activeView === 'inventory' && renderInventory()}
              {activeView === 'events' && renderEvents()}
              {activeView === 'cashiers' && userRole === 'admin' && renderCashiers()}
              {activeView === 'catalog' && renderCatalog()}
              {activeView === 'pos' && renderPOS()}
              {activeView === 'orders' && renderOrders()}
              {activeView === 'summer' && renderSummer()}
              {activeView === 'bookRequests' && renderBookRequests()}
              {activeView === 'website' && renderWebsite()}
            </section>
          </div>
        </main>
      </div>
        )
      })()}

      {/* Global Modals - rendered outside page views */}
      {creditEventId && (() => {
        const creditEvent = events.find((e) => e.id === creditEventId)
        if (!creditEvent) return null
        const byId = new Map(inventory.map((i) => [i.id, i]))
        const byTitle = new Map(inventory.map((i) => [i.title.trim().toLowerCase(), i]))
        const credit = computeBookCredit(
          creditEvent.orders,
          // By id, then by title for an item re-created under a new id;
          // undefined when it's gone, so the popup can say so.
          (line) => (byId.get(line.itemId) ?? byTitle.get(String(line.title || '').trim().toLowerCase()))?.publisher,
          creditEvent.creditRates ?? DEFAULT_CREDIT_RATES
        )
        return (
          <BookCreditModal
            key={creditEvent.id}
            eventName={creditEvent.name}
            credit={credit}
            canEditRates={userRole === 'admin'}
            onSaveRates={(rates) => saveCreditRates(creditEvent.id, rates)}
            onClose={() => setCreditEventId(null)}
          />
        )
      })()}
      {fairStockEventId && (() => {
        const fairEvent = events.find((e) => e.id === fairStockEventId)
        if (!fairEvent) return null
        const soldHere: Record<string, number> = {}
        for (const order of [...events.flatMap((e) => e.orders), ...generalOrders]) {
          if (order.stockEventId !== fairEvent.id) continue
          for (const it of order.items) soldHere[it.itemId] = (soldHere[it.itemId] ?? 0) + it.quantity
        }
        return (
          <BookFairStockModal
            eventName={fairEvent.name}
            eventActive={fairEvent.status === 'active'}
            stock={fairEvent.stock ?? {}}
            inventory={inventory}
            soldHere={soldHere}
            onTransfer={(itemId, delta) => transferFairStock(fairEvent.id, itemId, delta)}
            onReturnAll={() => returnAllFairStock(fairEvent.id)}
            onDownload={() => handleExportFairStock(fairEvent)}
            onClose={() => setFairStockEventId(null)}
          />
        )
      })()}

      {/* Order history, edit and move are reachable from the POS view as well as
          Events, so they live here rather than inside renderEvents(). */}
      {/* Order History Modal */}
      {viewingOrderHistory && (() => {
        const h = viewingOrderHistory
        // Orders are newest first, so #1 is the oldest. Numbers are fixed before
        // filtering, so a search result keeps the number it has in the full list.
        const numbered = h.orders.map((order, idx) => ({ order, num: h.orders.length - idx }))
        const q = historySearch.trim().toLowerCase().replace(/^#/, '')
        const results = !q ? numbered : numbered.filter(({ order, num }) => {
          const when = new Date(order.timestamp)
          return [
            String(num),
            paymentLabel(order),
            order.soldByName ?? '',
            formatNumber(order.total),
            String(order.total),
            when.toLocaleDateString([], { month: 'short', day: 'numeric' }),
            when.toLocaleDateString(),
            ...order.items.map((i) => i.title)
          ].some((field) => field.toLowerCase().includes(q))
        })
        const shownOrders = results.map((r) => r.order)
        const revenue = shownOrders.reduce((sum, o) => sum + o.total, 0)
        const copies = shownOrders.reduce((sum, o) => sum + o.items.reduce((s, i) => s + i.quantity, 0), 0)
        // Takings per payment method for the orders shown, so the till can be
        // checked against cash in hand, Zelle, Cash App and card statements.
        const byPayment: Record<string, { amount: number; count: number }> = {}
        for (const o of shownOrders) {
          const label = paymentLabel(o)
          const entry = (byPayment[label] ??= { amount: 0, count: 0 })
          entry.amount += o.total
          entry.count += 1
        }
        const paymentRows = [
          ...PAYMENT_LABEL_ORDER,
          ...Object.keys(byPayment).filter((l) => !PAYMENT_LABEL_ORDER.includes(l)).sort()
        ].filter((l) => byPayment[l]?.count)
        return (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => setViewingOrderHistory(null)}>
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`${h.name} order history`}
              className="w-full max-w-3xl max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-amber-200/50 animate-fadeIn"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Kept short and pinned: on a phone the list is the point. */}
              <div className="sticky top-0 z-10 -mx-4 sm:-mx-8 px-4 sm:px-8 pt-4 sm:pt-6 pb-3 mb-3 bg-white border-b border-black/5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-amber-700">Order history</p>
                    <h4 className="font-display text-lg sm:text-2xl text-primaryDark leading-tight break-words">{h.name}</h4>
                  </div>
                  <button
                    onClick={() => setViewingOrderHistory(null)}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 border-primary/20 text-primaryDark hover:bg-primary/5 transition-colors"
                    type="button"
                    aria-label="Close"
                  >
                    <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                  </button>
                </div>
                {h.orders.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {userRole === 'admin' && (
                      <button
                        onClick={() => openMoveOrders(h.id, h.orders, true)}
                        className="min-h-[36px] rounded-full border border-amber-200 bg-amber-50 px-3 text-xs font-bold text-amber-700"
                        type="button"
                      >
                        Move by date
                      </button>
                    )}
                    <button
                      onClick={() => downloadEventTxt(h.name, h.orders)}
                      className="min-h-[36px] rounded-full border border-green-200 bg-green-50 px-3 text-xs font-bold text-green-700"
                      type="button"
                    >
                      Download TXT
                    </button>
                  </div>
                )}
                {h.orders.length > 0 && (
                  <div className="relative mt-3">
                    <input
                      type="search"
                      enterKeyHint="search"
                      autoComplete="off"
                      value={historySearch}
                      onChange={(e) => setHistorySearch(e.target.value)}
                      placeholder="Search book, cashier, payment, amount or #"
                      aria-label="Search orders"
                      className="w-full min-h-[44px] rounded-xl border-2 border-amber-200 py-2.5 pl-10 pr-3 text-sm focus:border-amber-400 focus:outline-none"
                    />
                    <svg className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-amber-600/70" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
                  </div>
                )}
              </div>

              {h.orders.length === 0 ? (
                <div className="text-center py-12 bg-gradient-to-br from-amber-50 to-orange-50 rounded-2xl">
                  <p className="text-lg font-semibold text-gray-700">No orders yet</p>
                  <p className="text-sm text-muted mt-2">Orders will appear here once sales are confirmed</p>
                </div>
              ) : (
                <>
                  {q && (
                    <p className="mb-2 text-xs font-semibold text-amber-800">
                      {results.length} of {h.orders.length} order{h.orders.length === 1 ? '' : 's'} match &ldquo;{historySearch.trim()}&rdquo;. Totals below are for these orders.
                    </p>
                  )}
                  <div className="mb-3 grid grid-cols-4 gap-1.5 text-center">
                    {[
                      { label: 'Orders', value: String(shownOrders.length) },
                      { label: 'Revenue', value: `$${formatNumber(revenue)}` },
                      { label: 'Books', value: String(copies) },
                      { label: 'Avg.', value: `$${formatNumber(shownOrders.length ? revenue / shownOrders.length : 0)}` }
                    ].map((s) => (
                      <div key={s.label} className="min-w-0 rounded-xl bg-amber-50 border border-amber-100 px-1 py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted">{s.label}</p>
                        <p className="truncate text-sm sm:text-lg font-bold text-primaryDark">{s.value}</p>
                      </div>
                    ))}
                  </div>

                  {paymentRows.length > 0 && (
                    <div className="mb-3 rounded-xl border border-amber-100 px-3 py-2.5">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-muted">By payment</p>
                      <ul className="mt-1.5 grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1.5">
                        {paymentRows.map((label) => {
                          const { amount, count } = byPayment[label]
                          const pct = revenue > 0 ? Math.round((amount / revenue) * 100) : 0
                          return (
                            <li key={label} className="min-w-0">
                              <div className="flex items-baseline justify-between gap-2 text-sm">
                                <span className="truncate font-semibold text-gray-700">{label}</span>
                                <span className="shrink-0 font-bold text-primaryDark">${formatNumber(amount)}</span>
                              </div>
                              <p className="text-[11px] text-muted">
                                {count} order{count === 1 ? '' : 's'} · {pct}%
                              </p>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}

                  {/* One line per order; tap to see the items and the admin actions. */}
                  {results.length === 0 && (
                    <div className="rounded-2xl border border-dashed border-amber-200 py-10 text-center">
                      <p className="text-sm font-semibold text-gray-700">No orders match</p>
                      <button type="button" onClick={() => setHistorySearch('')} className="mt-2 min-h-[40px] rounded-full border border-amber-200 px-4 text-xs font-bold text-amber-700">
                        Clear search
                      </button>
                    </div>
                  )}
                  {results.length > 0 && (
                  <ul className="divide-y divide-amber-100 rounded-2xl border border-amber-100">
                    {results.map(({ order, num }) => {
                      const open = historyOpenOrderId === order.id
                      return (
                        <li key={order.id}>
                          <button
                            type="button"
                            onClick={() => setHistoryOpenOrderId(open ? null : order.id)}
                            aria-expanded={open}
                            className="flex w-full items-start gap-3 px-3 py-2.5 text-left"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="text-xs text-muted">
                                <span className="font-bold text-gray-700">#{num}</span>
                                {' · '}{new Date(order.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                                {' · '}{paymentLabel(order)}
                                {order.soldByName ? ` · ${order.soldByName}` : ''}
                              </p>
                              <p className={`text-sm text-gray-800 ${open ? '' : 'truncate'}`}>
                                {order.items.map((i) => `${i.quantity}× ${i.title}`).join(', ')}
                              </p>
                            </div>
                            <span className="shrink-0 text-sm font-bold text-primaryDark">${formatNumber(order.total)}</span>
                          </button>
                          {open && (
                            <div className="px-3 pb-3">
                              <div className="space-y-1 rounded-xl bg-gray-50 px-3 py-2 text-sm">
                                {order.items.map((item, i) => (
                                  <div key={i} className="flex justify-between gap-3">
                                    <span className="min-w-0">{item.quantity}× {item.title}</span>
                                    <span className="shrink-0 font-semibold">${formatNumber(item.lineTotal)}</span>
                                  </div>
                                ))}
                                <div className="flex justify-between border-t border-black/5 pt-1 text-muted">
                                  <span>Subtotal</span><span>${formatNumber(order.subtotal)}</span>
                                </div>
                                {order.discount > 0 && (
                                  <div className="flex justify-between text-red-600">
                                    <span>Discount ({order.discountType === 'percentage' ? `${order.discountValue}%` : `$${order.discountValue}`})</span>
                                    <span>-${formatNumber(order.discount)}</span>
                                  </div>
                                )}
                                {order.convenienceFee > 0 && (
                                  <div className="flex justify-between text-amber-600">
                                    <span>Card fee (3%)</span><span>+${formatNumber(order.convenienceFee)}</span>
                                  </div>
                                )}
                                <div className="flex justify-between font-bold">
                                  <span>Total</span><span>${formatNumber(order.total)}</span>
                                </div>
                              </div>
                              {userRole === 'admin' && (
                                <div className="mt-2 grid grid-cols-3 gap-2">
                                  <button onClick={() => openEditOrder(order)} type="button" className="min-h-[40px] rounded-xl border border-blue-200 bg-blue-50 text-xs font-bold text-blue-700">Edit</button>
                                  <button onClick={() => openMoveOrders(h.id, [order], false)} type="button" className="min-h-[40px] rounded-xl border border-amber-200 bg-amber-50 text-xs font-bold text-amber-700">Move</button>
                                  <button onClick={() => handleDeleteOrder(order)} type="button" className="min-h-[40px] rounded-xl border border-red-200 bg-red-50 text-xs font-bold text-red-700">Delete</button>
                                </div>
                              )}
                            </div>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                  )}
                </>
              )}
            </div>
          </div>
        )
      })()}

      {/* Edit Order Modal (Admin Only) */}
      {editingOrder && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn">
          <div className="w-full max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-blue-200/50 animate-fadeIn">
            <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
              <div>
                <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">Edit Order</h4>
                <p className="mt-2 text-sm text-muted">
                  {new Date(editingOrder.timestamp).toLocaleString()}
                </p>
              </div>
              <button
                onClick={() => { setEditingOrder(null); setEditOrderItems([]); }}
                className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-primary/20 text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Close"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="space-y-3 mb-4">
              <label className="text-xs font-bold uppercase tracking-wider text-muted">Items</label>
              {editOrderItems.map((item, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-gradient-to-r from-primary/5 to-secondary/5 border border-primary/10">
                  <div className="min-w-0 basis-full sm:basis-auto sm:flex-1">
                    <p className="font-semibold text-sm">{item.title}</p>
                    <p className="text-xs text-muted">${formatNumber(item.price)} each</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        setEditOrderItems((prev) =>
                          prev.map((it, idx) => idx === i && it.quantity > 1
                            ? { ...it, quantity: it.quantity - 1, lineTotal: Number(((it.quantity - 1) * it.price).toFixed(2)) }
                            : it
                          )
                        )
                      }}
                      className="h-10 w-10 rounded-full bg-white border-2 border-primary/20 text-sm font-bold hover:bg-primary/10 transition-colors"
                      type="button"
                    >
                      −
                    </button>
                    <span className="w-8 text-center font-bold">{item.quantity}</span>
                    <button
                      onClick={() => {
                        setEditOrderItems((prev) =>
                          prev.map((it, idx) => idx === i
                            ? { ...it, quantity: it.quantity + 1, lineTotal: Number(((it.quantity + 1) * it.price).toFixed(2)) }
                            : it
                          )
                        )
                      }}
                      className="h-10 w-10 rounded-full bg-white border-2 border-primary/20 text-sm font-bold hover:bg-primary/10 transition-colors"
                      type="button"
                    >
                      +
                    </button>
                  </div>
                  <span className="ml-auto font-bold text-primaryDark min-w-[70px] text-right">${formatNumber(item.quantity * item.price)}</span>
                  <button
                    onClick={() => setEditOrderItems((prev) => prev.filter((_, idx) => idx !== i))}
                    className="flex items-center justify-center h-10 w-10 rounded-full bg-red-50 border border-red-200 text-red-600 hover:bg-red-100 transition-colors"
                    type="button"
                    aria-label="Remove item"
                  >
                    <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>

            <div className="mb-4">
              <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Payment Type</label>
              <select
                value={editOrderMethod}
                onChange={(e) => setEditOrderMethod(e.target.value as PaymentChoice)}
                className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
              >
                <option value="Cash">💵 Cash</option>
                <option value="Zelle">Zelle</option>
                <option value="Cash App">Cash App</option>
                <option value="Square">💳 Card (Square, 3% fee)</option>
                {editOrderMethod === 'Transfer' && <option value="Transfer">🏦 Transfer (app not recorded)</option>}
              </select>
            </div>

            <div className="p-3 rounded-xl bg-gradient-to-r from-gray-50 to-primary/5 border border-primary/10 text-sm space-y-1 mb-6">
              <div className="flex justify-between text-muted">
                <span>Subtotal</span>
                <span>${formatNumber(editOrderItems.reduce((sum, it) => sum + it.quantity * it.price, 0))}</span>
              </div>
              {editingOrder.discountValue > 0 && (
                <div className="flex justify-between text-red-600">
                  <span>Discount ({editingOrder.discountType === 'percentage' ? `${editingOrder.discountValue}%` : `$${editingOrder.discountValue}`})</span>
                  <span>-${formatNumber(
                    editingOrder.discountType === 'percentage'
                      ? editOrderItems.reduce((sum, it) => sum + it.quantity * it.price, 0) * (editingOrder.discountValue / 100)
                      : Math.min(editOrderItems.reduce((sum, it) => sum + it.quantity * it.price, 0), editingOrder.discountValue)
                  )}</span>
                </div>
              )}
              <div className="flex justify-between font-bold text-lg pt-1 border-t border-primary/10">
                <span>Total</span>
                <span className="gradient-text">${formatNumber((() => {
                  const sub = editOrderItems.reduce((sum, it) => sum + it.quantity * it.price, 0)
                  const disc = editingOrder.discountType === 'percentage' ? sub * (editingOrder.discountValue / 100) : Math.min(sub, editingOrder.discountValue)
                  const after = sub - disc
                  const fee = editOrderPaymentType === 'Card' ? after * 0.03 : 0
                  return after + fee
                })())}</span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3">
              <button
                onClick={() => { setEditingOrder(null); setEditOrderItems([]); }}
                className="rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveEditOrder}
                className="rounded-full bg-gradient-to-r from-primary to-secondary px-8 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all"
                type="button"
                disabled={editOrderItems.length === 0}
              >
                <span className="inline-flex items-center justify-center gap-2">
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                  Save Changes
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Move Orders Modal (Admin Only) */}
      {moveRequest && (() => {
        const sourceName = moveRequest.fromId === 'general'
          ? 'General Sales'
          : events.find((e) => e.id === moveRequest.fromId)?.name ?? 'this event'
        const { orders: selected, strays } = moveSelection
        const selectedTotal = selected.reduce((sum, o) => sum + o.total, 0) + strays.reduce((sum, s) => sum + s.total, 0)
        const destinations = [
          ...(moveRequest.fromId === 'general' ? [] : [{ id: 'general', label: '💰 General Sales' }]),
          ...[...events]
            .filter((e) => e.id !== moveRequest.fromId)
            .sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''))
            .map((e) => ({
              id: e.id,
              label: `${e.name}${e.startDate ? ` · ${e.startDate}${e.endDate && e.endDate !== e.startDate ? ` – ${e.endDate}` : ''}` : ''}${e.status === 'closed' ? ' (closed)' : ''}`
            }))
        ]
        return (
          <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn">
            <div className="w-full max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-amber-200/50 animate-fadeIn">
              <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
                <div>
                  <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">
                    {moveRequest.byDate ? 'Move Sales by Date' : 'Move Order'}
                  </h4>
                  <p className="mt-2 text-sm text-muted">
                    From {sourceName}. Inventory is not changed, only where the sale is recorded.
                  </p>
                </div>
                <button
                  onClick={() => setMoveRequest(null)}
                  className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-primary/20 text-primaryDark hover:bg-primary/5 transition-colors"
                  type="button"
                  aria-label="Close"
                >
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {moveRequest.byDate && (
                <div className="mb-4">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Sales made on</label>
                  <input
                    type="date"
                    value={moveDate}
                    onChange={(e) => setMoveDate(e.target.value)}
                    className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                  />
                </div>
              )}

              <div className="mb-4">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Move to</label>
                <select
                  value={moveTargetId}
                  onChange={(e) => setMoveTargetId(e.target.value)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                >
                  <option value="">Choose an event…</option>
                  {destinations.map((d) => (
                    <option key={d.id} value={d.id}>{d.label}</option>
                  ))}
                </select>
              </div>

              <div className="p-3 rounded-xl bg-gradient-to-r from-gray-50 to-amber-50/50 border border-primary/10 text-sm mb-4">
                {selected.length === 0 && strays.length === 0 ? (
                  <p className="text-muted">{moveRequest.byDate && !moveDate ? 'Pick a date.' : `No orders in ${sourceName} on this date.`}</p>
                ) : (
                  <div className="flex justify-between font-semibold">
                    <span>
                      {selected.length} order{selected.length !== 1 ? 's' : ''}
                      {strays.length > 0 && ` + ${strays.length} sale record${strays.length !== 1 ? 's' : ''} without an order`}
                    </span>
                    <span className="gradient-text">${formatNumber(selectedTotal)}</span>
                  </div>
                )}
              </div>

              {eventMessage.startsWith('⚠️ Move') && (
                <p className="mb-4 text-sm font-semibold text-red-600">{eventMessage}</p>
              )}

              <div className="flex items-center justify-end gap-3">
                <button
                  onClick={() => setMoveRequest(null)}
                  className="rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                  type="button"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmMove}
                  className="rounded-full bg-gradient-to-r from-primary to-secondary px-8 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all disabled:opacity-50 disabled:hover:translate-y-0"
                  type="button"
                  disabled={!moveTargetId || isMovingOrders || (selected.length === 0 && strays.length === 0)}
                >
                  {isMovingOrders ? 'Moving…' : 'Move'}
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {showCreateCatalog && renderCatalogFormModal(false)}
      {editingCatalogItem && renderCatalogFormModal(true)}

      {/* Inventory barcode / QR scanner */}
      <BarcodeScanner
        open={inventoryScannerOpen}
        onClose={() => setInventoryScannerOpen(false)}
        onDetected={handleInventoryScan}
        title="Scan to add / find stock"
        hint="Scan a book barcode or QR code to find it in inventory or add it as new."
      />

      {/* Bind-mode scanner: attach a scanned/typed code to a specific inventory item */}
      <BarcodeScanner
        open={bindTargetItem !== null}
        onClose={() => setBindTargetItem(null)}
        onDetected={(value) => { if (bindTargetItem) handleBindCode(bindTargetItem, value) }}
        title={bindTargetItem ? `Bind a code to "${bindTargetItem.title}"` : 'Bind a code'}
        hint="Scan or type a barcode/QR. A 13-digit value is saved as ISBN, anything else as SKU."
      />

      {/* POS scan-to-cart scanner */}
      <BarcodeScanner
        open={posScannerOpen}
        onClose={() => setPosScannerOpen(false)}
        onDetected={handlePosScan}
        title="Scan to cart"
        hint="Scan a book's QR or barcode to add it to the sale. The book must already be bound in Inventory."
      />

      {/* Scan-to-cart confirmation: same QR/ISBN = same book, so confirm before adding a unit */}
      {scanCartConfirm && (() => {
        const inCart = cartItems.find((c) => c.itemId === scanCartConfirm.id)?.quantity ?? 0
        const remaining = scanCartConfirm.quantity - inCart
        return (
          <div className="fixed inset-0 z-[95] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => setScanCartConfirm(null)}>
            <div className="w-full sm:max-w-sm max-h-[92dvh] overflow-y-auto overscroll-contain pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-6 rounded-t-3xl sm:rounded-3xl bg-white p-6 shadow-2xl border-2 border-primary/20" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-start gap-3">
                <span className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                  <svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M4 12h16" /></svg>
                </span>
                <div className="min-w-0">
                  <h4 className="font-display text-lg font-bold text-primaryDark">Add to cart?</h4>
                  <p className="mt-1 text-sm text-muted">This book is already bound. Add one unit to the current sale?</p>
                </div>
              </div>
              <div className="mt-4 rounded-2xl bg-gray-50 border border-black/5 p-4">
                <p className="font-semibold text-ink">{scanCartConfirm.title}</p>
                <p className="mt-1 font-mono text-xs text-muted">{scanCartConfirm.isbn ? `ISBN ${scanCartConfirm.isbn}` : scanCartConfirm.sku ? `SKU ${scanCartConfirm.sku}` : scanCartConfirm.id}</p>
                <div className="mt-2 flex items-center justify-between text-sm">
                  <span className="text-muted">Price</span>
                  <span className="font-bold text-primaryDark">${formatNumber(scanCartConfirm.sellingPrice)}</span>
                </div>
                <div className="mt-1 flex items-center justify-between text-sm">
                  <span className="text-muted">In cart / stock</span>
                  <span className="font-semibold text-ink">{inCart} / {scanCartConfirm.quantity}</span>
                </div>
              </div>
              {remaining <= 0 && (
                <p className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">No remaining stock for this book.</p>
              )}
              {/* Add & scan next is the primary action: ringing up a pile of books
                  otherwise took scan, confirm, reopen the camera, per book. */}
              <button
                type="button"
                onClick={() => { confirmScanToCart(); setPosScannerOpen(true) }}
                disabled={remaining <= 0}
                className="mt-5 w-full min-h-[48px] rounded-full bg-gradient-to-r from-primary to-secondary px-4 py-3 text-sm font-bold text-white shadow-md transition hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0"
              >
                Add &amp; scan next
              </button>
              <div className="mt-3 flex gap-3">
                <button
                  type="button"
                  onClick={() => setScanCartConfirm(null)}
                  className="flex-1 min-h-[44px] rounded-full border-2 border-primary/20 px-4 py-2.5 text-sm font-bold text-primaryDark transition hover:bg-primary/5"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={confirmScanToCart}
                  disabled={remaining <= 0}
                  className="flex-1 min-h-[44px] rounded-full border-2 border-primary/30 px-4 py-2.5 text-sm font-bold text-primaryDark transition hover:bg-primary/5 disabled:opacity-50"
                >
                  Add &amp; finish
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Scan-to-inventory confirmation: add a chosen quantity to a matched book's stock */}
      {scanStockConfirm && (
        <div className="fixed inset-0 z-[95] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => setScanStockConfirm(null)}>
          <div className="w-full sm:max-w-sm max-h-[92dvh] overflow-y-auto overscroll-contain pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-6 rounded-t-3xl sm:rounded-3xl bg-white p-6 shadow-2xl border-2 border-primary/20" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-3">
              <span className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                <svg className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M4 12h16" /></svg>
              </span>
              <div className="min-w-0">
                <h4 className="font-display text-lg font-bold text-primaryDark">Add to inventory?</h4>
                <p className="mt-1 text-sm text-muted">This book is already in stock. Choose how many to add.</p>
              </div>
            </div>
            <div className="mt-4 rounded-2xl bg-gray-50 border border-black/5 p-4">
              <p className="font-semibold text-ink">{scanStockConfirm.title}</p>
              <p className="mt-1 font-mono text-xs text-muted">{scanStockConfirm.isbn ? `ISBN ${scanStockConfirm.isbn}` : scanStockConfirm.sku ? `SKU ${scanStockConfirm.sku}` : scanStockConfirm.id}</p>
              <div className="mt-2 flex items-center justify-between text-sm">
                <span className="text-muted">Current stock</span>
                <span className="font-semibold text-ink">{scanStockConfirm.quantity}</span>
              </div>
            </div>
            <div className="mt-4">
              <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Quantity to add</label>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  aria-label="Decrease quantity"
                  onClick={() => setScanStockQty((q) => Math.max(1, q - 1))}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-primary/20 text-primaryDark transition hover:bg-primary/5"
                >
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 12H4" /></svg>
                </button>
                <input
                  type="number"
                  inputMode="decimal"
                  min={1}
                  value={scanStockQty}
                  onChange={(e) => setScanStockQty(Math.max(1, Math.round(Number(e.target.value) || 1)))}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-2.5 text-center text-lg font-bold text-primaryDark focus:border-primary focus:outline-none"
                />
                <button
                  type="button"
                  aria-label="Increase quantity"
                  onClick={() => setScanStockQty((q) => q + 1)}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-primary/20 text-primaryDark transition hover:bg-primary/5"
                >
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
                </button>
              </div>
              <p className="mt-2 text-xs text-muted">New stock will be <span className="font-semibold text-primaryDark">{scanStockConfirm.quantity + Math.max(1, Math.round(scanStockQty))}</span>.</p>
            </div>
            <div className="mt-5 flex gap-3">
              <button
                type="button"
                onClick={() => setScanStockConfirm(null)}
                className="flex-1 rounded-full border-2 border-primary/20 px-4 py-2.5 text-sm font-bold text-primaryDark transition hover:bg-primary/5"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmScanToInventory}
                className="flex-1 rounded-full bg-gradient-to-r from-primary to-secondary px-4 py-2.5 text-sm font-bold text-white shadow-md transition hover:-translate-y-0.5"
              >
                Add to inventory
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Barcode label modal: draw + print a barcode for an item's code (or id) */}
      {labelItem && (
        <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => { setLabelItem(null); setLabelSvg('') }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Barcode label for ${labelItem.title}`}
            className="w-full sm:max-w-sm max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-2xl border-2 border-primary/20"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between mb-4">
              <div>
                <h4 className="font-display text-xl gradient-text">Barcode Label</h4>
                <p className="mt-1 text-xs text-muted">Print it, or save the image for a label printer app.</p>
              </div>
              <button
                onClick={() => { setLabelItem(null); setLabelSvg('') }}
                className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-primary/20 text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Close"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            {/* The only part printed: title over the barcode, its digits underneath. */}
            <div id="print-label" className="flex flex-col items-center text-center">
              <p className="mb-2 line-clamp-2 font-display text-sm font-bold text-primaryDark">{labelItem.title}</p>
              {labelSvg ? (
                <>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={labelSvg} alt={`Barcode ${labelItem.code || labelItem.id}`} className="h-auto w-full max-w-[280px]" />
                  {(() => {
                    const size = barcodePrintSizeMm(labelSvg)
                    if (!size) return null
                    return (
                      <>
                        <p className="mt-2 text-xs text-muted">Prints about {Math.round(size.width)} × {Math.round(size.height) + 3} mm</p>
                        {size.width > LABEL_MAX_MM + 1 && !demoMode && (
                          <div className="mt-3 w-full rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-left text-xs text-amber-800">
                            <p className="font-semibold">This code is long, so the label is too wide for a small item.</p>
                            <button
                              type="button"
                              onClick={() => assignStoreCode(labelItem)}
                              disabled={assigningStoreCode}
                              className="mt-2 min-h-[40px] w-full rounded-full bg-amber-500 px-3 text-xs font-bold text-white disabled:opacity-50"
                            >
                              {assigningStoreCode ? 'Saving…' : 'Use a short store code'}
                            </button>
                            <p className="mt-1">Labels already printed with the old code keep working.</p>
                          </div>
                        )}
                      </>
                    )
                  })()}
                </>
              ) : (
                <p className="rounded-xl border border-dashed border-red-300 px-4 py-6 text-sm text-red-700">This code can&apos;t be drawn as a barcode. Edit the item&apos;s code and try again.</p>
              )}
            </div>
            {labelSvg && (
              <div className="mt-5 grid grid-cols-2 gap-2">
                <button
                  onClick={printLabel}
                  className="min-h-[48px] rounded-full bg-gradient-to-r from-primary to-secondary px-4 text-sm font-semibold text-white shadow-md"
                  type="button"
                >
                  Print
                </button>
                <button
                  onClick={() => saveLabelImage(labelItem)}
                  className="min-h-[48px] rounded-full border-2 border-primary/25 px-4 text-sm font-semibold text-primaryDark"
                  type="button"
                >
                  Save image
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Inventory Edit/Add Modal */}
      {(editingInventoryItem || showAddInventoryItem) && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:px-4 animate-fadeIn">
          <div className="w-full sm:max-w-2xl max-h-[92dvh] overflow-y-auto overscroll-contain pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-8 rounded-t-3xl sm:rounded-3xl bg-white px-5 sm:px-8 shadow-2xl border-2 border-primary/20 animate-fadeIn">
            <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
              <div>
                <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">
                  {editingInventoryItem ? 'Edit Inventory Item' : 'Add New Item'}
                </h4>
                <p className="mt-2 text-sm text-muted">
                  {editingInventoryItem ? 'Update the details below' : 'Fill in the details to add a new inventory item'}
                </p>
              </div>
              <button
                onClick={() => { setEditingInventoryItem(null); setShowAddInventoryItem(false); }}
                className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-primary/20 text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Close"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="grid gap-5 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Title *</label>
                <input
                  type="text"
                  value={invEditTitle}
                  onChange={(e) => setInvEditTitle(e.target.value)}
                  placeholder="e.g., ABC of Allah Loves Me"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Category *</label>
                <select
                  value={invEditCategory}
                  onChange={(e) => setInvEditCategory(e.target.value as InventoryCategory)}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                >
                  {['Books', 'Activity Books', 'Cards', 'Crafts', 'Puzzles', 'Games', 'Gifts', 'Others'].map((cat) => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Publisher</label>
                <input
                  type="text"
                  value={invEditPublisher}
                  onChange={(e) => setInvEditPublisher(e.target.value)}
                  placeholder="e.g., Learning Roots"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              {/* One identifier field. Books use their ISBN, other stock a
                  barcode or internal code — splitting this across SKU and ISBN
                  is what let the same item be entered twice. */}
              <div className="sm:col-span-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">
                  Code <span className="normal-case text-[10px] font-medium">(ISBN, barcode, or your own)</span>
                </label>
                <input
                  type="text"
                  value={invEditCode}
                  onChange={(e) => setInvEditCode(e.target.value)}
                  placeholder="e.g., 9781234567890 or EK-my-item"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
                {invEditAltCode.trim() && (
                  <p className="mt-1.5 text-[11px] text-muted">
                    Also recognised: <span className="font-semibold">{invEditAltCode}</span>{' '}
                    <button
                      type="button"
                      onClick={() => setInvEditAltCode('')}
                      className="text-red-600 underline hover:no-underline"
                    >
                      remove
                    </button>
                  </p>
                )}
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">RRP ($)</label>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={0.01}
                  value={invEditRrp}
                  onChange={(e) => setInvEditRrp(e.target.value)}
                  placeholder="0.00"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Discount %</label>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={100}
                  step={1}
                  value={invEditDiscount}
                  onChange={(e) => setInvEditDiscount(e.target.value)}
                  placeholder="0"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Quantity *</label>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={1}
                  value={invEditQuantity}
                  onChange={(e) => setInvEditQuantity(e.target.value)}
                  placeholder="0"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Selling Price ($) *</label>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={0.01}
                  value={invEditSellingPrice}
                  onChange={(e) => setInvEditSellingPrice(e.target.value)}
                  placeholder="0.00"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-wider text-muted mb-2 block">Weight (grams)</label>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={1}
                  value={invEditWeight}
                  onChange={(e) => setInvEditWeight(e.target.value)}
                  placeholder="e.g., 350"
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-3 text-sm hover:border-primary/40 transition-colors"
                />
              </div>
            </div>

            <div className="mt-8 flex items-center justify-end gap-3">
              <button
                onClick={() => { setEditingInventoryItem(null); setShowAddInventoryItem(false); }}
                className="rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveInventoryItem}
                className="rounded-full bg-gradient-to-r from-primary to-secondary px-8 py-3 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all disabled:opacity-50"
                type="button"
                disabled={!invEditTitle.trim() || !invEditQuantity || isSavingInventory}
              >
                <span className="inline-flex items-center justify-center gap-2">
                  {isSavingInventory ? (
                    <>
                      <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" /></svg>
                      Saving...
                    </>
                  ) : editingInventoryItem ? (
                    <>
                      <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                      Save Changes
                    </>
                  ) : '+ Add Item'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* POS Confirm Sale Modal */}
      <ClearCartDialog
        open={showClearCart}
        items={cartItems}
        total={totalWithFee}
        onCancel={() => setShowClearCart(false)}
        onConfirm={() => { handleClearCart(); setShowClearCart(false) }}
      />

      {showConfirmSale && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm sm:p-4 animate-fadeIn">
          <div className="w-full max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-white px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-8 shadow-2xl border-2 border-primary/20 animate-fadeIn">
            <div className="sticky top-0 z-10 -mx-5 sm:-mx-8 px-5 sm:px-8 pt-5 sm:pt-8 pb-3 mb-4 bg-white border-b border-black/5 flex items-start justify-between">
              <div>
                <h4 className="font-display text-lg sm:text-2xl leading-tight gradient-text break-words">Confirm Sale</h4>
                <p className="mt-2 text-sm text-muted">
                  Recording to{' '}
                  <span className="font-bold text-primaryDark">{posGroupName}</span>
                </p>
              </div>
              <button
                onClick={() => setShowConfirmSale(false)}
                className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-primary/20 text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
                aria-label="Close"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {posGeneralWhileEventActive && (
              <p className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-800">
                {activePosEvents.map((e) => e.name).join(', ')} {activePosEvents.length === 1 ? 'is' : 'are'} running. Is this sale really for General Sales?
              </p>
            )}

            <div className="space-y-3 mb-6 sm:max-h-[300px] sm:overflow-y-auto sm:pr-1">
              {cartItems.map((item) => (
                <div key={item.itemId} className="flex items-center justify-between gap-3 p-4 rounded-xl bg-gradient-to-r from-primary/5 to-secondary/5 border border-primary/10">
                  <div className="min-w-0">
                    <p className="font-semibold">{item.title}</p>
                    <p className="text-xs text-muted mt-1">
                      {item.quantity} x ${formatNumber(item.price)}
                    </p>
                  </div>
                  <span className="text-lg font-bold gradient-text">
                    ${formatNumber(item.price * item.quantity)}
                  </span>
                </div>
              ))}
            </div>

            <div className="space-y-2 p-4 rounded-xl bg-gradient-to-r from-gray-50 to-primary/5 border border-primary/10">
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted">Subtotal</span>
                <span className="font-semibold">${formatNumber(cartTotal)}</span>
              </div>
              {discountAmount > 0 && (
                <div className="flex items-center justify-between text-sm text-green-600">
                  <span>Discount ({discountType === 'percentage' ? `${discount}%` : `$${formatNumber(discount)}`})</span>
                  <span className="font-semibold">-${formatNumber(discountAmount)}</span>
                </div>
              )}
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted">Payment</span>
                <span className="font-semibold">{paymentMethod === 'Square' ? 'Card (Square)' : paymentOption(paymentMethod).label}</span>
              </div>
              {paymentType === 'Card' && (
                <div className="flex items-center justify-between text-sm text-amber-600">
                  <span>Convenience fee (3%)</span>
                  <span className="font-semibold">${formatNumber(convenienceFee)}</span>
                </div>
              )}
              <div className="flex items-center justify-between text-xl font-bold pt-2 border-t border-primary/10">
                <span className="gradient-text">Total</span>
                <span className="gradient-text">${formatNumber(totalWithFee)}</span>
              </div>
              {paymentType === 'Card' && (
                <p className="text-[11px] text-amber-600 bg-amber-50 px-3 py-2 rounded-lg border border-amber-200">
                  💳 Card payments include a 3% convenience fee.
                </p>
              )}
            </div>

            <div className="mt-8 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-end">
              <button
                onClick={() => setShowConfirmSale(false)}
                className="w-full sm:w-auto rounded-full border-2 border-primary/20 px-6 py-3 text-sm font-bold text-primaryDark hover:bg-primary/5 transition-colors"
                type="button"
              >
                Cancel
              </button>
              <button
                onClick={() => handleRecordSale()}
                className="w-full sm:w-auto rounded-full bg-gradient-to-r from-primary to-secondary px-8 py-3.5 text-sm font-bold text-white shadow-lg hover:shadow-xl hover:-translate-y-0.5 transition-all disabled:opacity-50"
                type="button"
                disabled={isSubmittingSale}
              >
                <span className="inline-flex items-center justify-center gap-2">
                  {isSubmittingSale ? (
                    <>
                      <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" /></svg>
                      Processing...
                    </>
                  ) : (
                    <>
                      <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                      Confirm Sale
                    </>
                  )}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      <style jsx global>{`
        .panel-card {
          transition: transform 0.35s ease, box-shadow 0.35s ease;
        }

        /* Hover only where there is a real pointer: on touch, :hover sticks after
           a tap, so cards jumped on every tap. Any transform also turns the card
           into the containing block for position:fixed, trapping its modals. */
        @media (hover: hover) {
          .panel-card:hover {
            transform: translateY(-4px);
          }
        }

        /* backwards, not both: a fill that outlives the animation keeps a
           transform on the view root, which traps its fixed modals inside it. */
        .fade-up {
          animation: fade-up 0.6s ease backwards;
        }

        @keyframes fade-up {
          from {
            opacity: 0;
            transform: translateY(20px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }

        .animate-fadeIn {
          animation: fade-in 0.3s ease both;
        }

        @keyframes fade-in {
          from {
            opacity: 0;
          }
          to {
            opacity: 1;
          }
        }

        .animate-fadeIn {
          animation: scale-in 0.3s ease both;
        }

        @keyframes scale-in {
          from {
            opacity: 0;
            transform: scale(0.9);
          }
          to {
            opacity: 1;
            transform: scale(1);
          }
        }

        /* Custom Scrollbar Styles */
        .custom-scrollbar::-webkit-scrollbar {
          width: 8px;
        }

        .custom-scrollbar::-webkit-scrollbar-track {
          background: #f1f1f1;
          border-radius: 10px;
        }

        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: linear-gradient(to bottom, #7c3aed, #ec4899);
          border-radius: 10px;
        }

        .custom-scrollbar::-webkit-scrollbar-thumb:hover {
          background: linear-gradient(to bottom, #6d28d9, #db2777);
        }

        .gradient-text {
          background: linear-gradient(135deg, #7c3aed 0%, #ec4899 100%);
          -webkit-background-clip: text;
          -webkit-text-fill-color: transparent;
          background-clip: text;
        }
      `}</style>

      {/* Online order detail modal */}
      {expandedOrder && (
        <div className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => setExpandedOrder(null)}>
          <div className="relative w-full sm:max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)] sm:pb-0 rounded-t-3xl sm:rounded-3xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="sticky top-0 z-10 bg-white flex items-center justify-between border-b border-black/10 px-5 py-4">
              <div>
                <h3 className="font-display text-lg font-bold text-primaryDark">Order Details</h3>
                <p className="font-mono text-xs text-muted">{expandedOrder.id}</p>
              </div>
              <button type="button" onClick={() => setExpandedOrder(null)} aria-label="Close" className="flex h-10 w-10 items-center justify-center rounded-full text-muted transition hover:bg-gray-100 hover:text-ink">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="space-y-5 p-5">
              <div className="flex items-center justify-between">
                <span className={orderStatusBadge(expandedOrder.status)}>{expandedOrder.status}</span>
                <span className="text-xs text-muted">Paid {fmtDate(expandedOrder.paidAt)}</span>
              </div>

              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-muted">Items <span className="font-normal normal-case">(editable)</span></p>
                <ul className="mt-2 space-y-2">
                  {expandedOrder.items?.map((it, idx) => (
                    <li key={idx} className="flex items-center justify-between gap-2 rounded-xl border border-gray-100 p-2 text-sm">
                      <span className="min-w-0 flex-1 truncate text-ink" title={it.title}>{it.title}</span>
                      <div className="flex items-center gap-1 rounded-full border border-gray-200">
                        <button type="button" aria-label={`Decrease ${it.title}`} onClick={() => setExpandedOrder((cur) => cur ? recomputeOrder(cur, cur.items.map((x, i) => i === idx ? { ...x, quantity: Math.max(1, x.quantity - 1) } : x)) : cur)} className="flex h-10 w-10 items-center justify-center rounded-full text-muted transition hover:bg-gray-100">
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 12H4" /></svg>
                        </button>
                        <span className="min-w-[1.5rem] text-center font-semibold">{it.quantity}</span>
                        <button type="button" aria-label={`Increase ${it.title}`} onClick={() => setExpandedOrder((cur) => cur ? recomputeOrder(cur, cur.items.map((x, i) => i === idx ? { ...x, quantity: x.quantity + 1 } : x)) : cur)} className="flex h-10 w-10 items-center justify-center rounded-full text-muted transition hover:bg-gray-100">
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
                        </button>
                      </div>
                      <span className="w-16 text-right font-semibold text-primaryDark">${it.lineTotal?.toFixed(2)}</span>
                      <button type="button" aria-label={`Remove ${it.title}`} onClick={() => setExpandedOrder((cur) => cur ? recomputeOrder(cur, cur.items.filter((_, i) => i !== idx)) : cur)} className="flex h-10 w-10 items-center justify-center rounded-full text-muted transition hover:bg-red-50 hover:text-red-500">
                        <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="mt-3 space-y-1 border-t border-black/5 pt-3 text-sm">
                  <div className="flex justify-between text-muted"><span>Subtotal</span><span>${expandedOrder.subtotal?.toFixed(2)}</span></div>
                  <div className="flex justify-between text-muted"><span>Shipping{expandedOrder.shipWeightGrams ? ` (${(expandedOrder.shipWeightGrams / 1000).toFixed(2)} kg${expandedOrder.shipZone ? `, zone ${expandedOrder.shipZone}` : ''})` : ''}</span><span>${expandedOrder.shippingFee?.toFixed(2)}</span></div>
                  <div className="flex justify-between text-muted"><span>Tax</span><span>${(expandedOrder.tax ?? 0).toFixed(2)}</span></div>
                  <div className="flex justify-between pt-1 text-base font-bold text-primaryDark"><span>Total</span><span>${expandedOrder.total?.toFixed(2)}</span></div>
                </div>
                <button
                  type="button"
                  onClick={() => saveOrderItems(expandedOrder)}
                  disabled={savingOrder}
                  className="btn-shine mt-3 flex w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-2.5 text-sm font-semibold text-white shadow-md transition-all duration-300 hover:-translate-y-0.5 disabled:opacity-60 disabled:hover:translate-y-0"
                >
                  {savingOrder ? 'Saving…' : 'Save item changes'}
                </button>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Customer</p>
                  <p className="mt-1 text-sm font-medium text-ink">{expandedOrder.customer?.name}</p>
                  <p className="text-sm text-muted">{expandedOrder.customer?.email}</p>
                  {expandedOrder.customer?.phone && <p className="text-sm text-muted">{expandedOrder.customer.phone}</p>}
                </div>
                {expandedOrder.fulfillment === 'pickup' ? (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
                    <p className="text-xs font-bold uppercase tracking-wider text-amber-800">Local pickup</p>
                    <p className="mt-1 text-sm text-amber-900">No shipping. Contact the customer to arrange pickup or delivery.</p>
                    {expandedOrder.customer?.phone && (
                      <a href={`tel:${expandedOrder.customer.phone}`} className="mt-2 inline-flex min-h-[36px] items-center rounded-full bg-amber-600 px-3 text-xs font-bold text-white">
                        Call {expandedOrder.customer.phone}
                      </a>
                    )}
                  </div>
                ) : (
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Ship To</p>
                  <p className="mt-1 text-sm text-ink">{expandedOrder.shippingAddress?.line1}</p>
                  {expandedOrder.shippingAddress?.line2 && <p className="text-sm text-ink">{expandedOrder.shippingAddress.line2}</p>}
                  <p className="text-sm text-muted">{expandedOrder.shippingAddress?.city}, {expandedOrder.shippingAddress?.state} {expandedOrder.shippingAddress?.postalCode}</p>
                  <p className="text-sm text-muted">{expandedOrder.shippingAddress?.country}</p>
                </div>
                )}
              </div>

              <div className="rounded-xl bg-gray-50 p-3 text-xs text-muted">
                <span className="font-semibold">Payment:</span> {expandedOrder.paymentProvider} · <span className="font-mono">{expandedOrder.paymentRef}</span>
              </div>

              {/* Purchase email (manual): preview the draft, or send it to the customer. */}
              <div className="rounded-xl border border-primary/10 bg-primary/5 p-3">
                <p className="text-xs font-bold uppercase tracking-wider text-muted">Customer purchase email</p>
                <p className="mt-1 text-xs text-muted break-all">To: {expandedOrder.customer?.email || 'no email on file'}</p>
                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setPurchaseEmailPreview(expandedOrder)}
                    className="flex items-center justify-center gap-2 rounded-full border-2 border-primary/20 bg-white px-4 py-2.5 text-sm font-semibold text-primaryDark transition-all hover:bg-primary/5 hover:-translate-y-0.5"
                  >
                    <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                    View email draft
                  </button>
                  <button
                    type="button"
                    onClick={() => sendPurchaseEmailToCustomer(expandedOrder)}
                    disabled={purchaseEmailSending || !expandedOrder.customer?.email}
                    className="flex items-center justify-center gap-2 rounded-full bg-gradient-to-r from-primary to-secondary px-4 py-2.5 text-sm font-semibold text-white shadow-md transition-all hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0"
                  >
                    {purchaseEmailSending ? (
                      <><svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>Sending…</>
                    ) : purchaseEmailSentId === expandedOrder.id ? (
                      <><svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>Email sent</>
                    ) : (
                      <><svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>Send purchase email</>
                    )}
                  </button>
                </div>
              </div>

              {expandedOrder.status === 'paid' && (
                <button
                  type="button"
                  onClick={() => markOrderShipped(expandedOrder)}
                  className="btn-shine flex w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3.5 text-sm font-semibold text-white shadow-md transition-all duration-300 hover:-translate-y-0.5"
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M5 8h14M5 8a2 2 0 100-4h14a2 2 0 100 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8" /></svg>
                  Mark as Shipped
                </button>
              )}
              {expandedOrder.status === 'shipped' && (
                <button
                  type="button"
                  onClick={() => markOrderDelivered(expandedOrder)}
                  className="btn-shine flex w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-emerald-500 to-green-600 px-6 py-3.5 text-sm font-semibold text-white shadow-md transition-all duration-300 hover:-translate-y-0.5"
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                  Mark as Delivered
                </button>
              )}
              {expandedOrder.status === 'delivered' && (
                <div className="flex items-center justify-center gap-2 rounded-full bg-emerald-50 px-6 py-3 text-sm font-semibold text-emerald-700">
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                  Delivered {fmtDate(expandedOrder.deliveredAt)}
                </div>
              )}

              {/* Admin controls: change status + delete */}
              <div className="flex flex-col gap-3 border-t border-black/5 pt-4">
                <label className="text-xs font-bold uppercase tracking-wider text-muted">Update Status</label>
                <select
                  value={expandedOrder.status}
                  onChange={(e) => updateOnlineOrderStatus(expandedOrder, e.target.value as OnlineOrder['status'])}
                  className="w-full rounded-xl border-2 border-primary/20 px-4 py-2.5 text-sm font-medium hover:border-primary/40 focus:border-primary focus:outline-none transition-colors"
                >
                  <option value="paid">Paid</option>
                  <option value="shipped">Shipped</option>
                  <option value="delivered">Delivered</option>
                  <option value="cancelled">Cancelled</option>
                </select>
                <button
                  type="button"
                  onClick={() => deleteOnlineOrder(expandedOrder)}
                  className="flex w-full items-center justify-center gap-2 rounded-full border-2 border-red-200 bg-white px-6 py-3 text-sm font-semibold text-red-700 transition-all hover:bg-red-50 hover:-translate-y-0.5"
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                  Delete order
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Purchase-email draft preview */}
      {purchaseEmailPreview && (
        <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => setPurchaseEmailPreview(null)}>
          <div className="relative w-full sm:max-w-2xl max-h-[92dvh] overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)] sm:pb-0 rounded-t-3xl sm:rounded-3xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-black/10 bg-white/95 backdrop-blur px-5 py-4">
              <div>
                <h3 className="font-display text-lg font-bold text-primaryDark">Email draft</h3>
                <p className="text-xs text-muted break-all">To: {purchaseEmailPreview.customer?.email || '-'} · Subject: Your Eduvate Kids order, ${formatNumber(purchaseEmailPreview.total)} {String(purchaseEmailPreview.currency || 'usd').toUpperCase()}</p>
              </div>
              <button type="button" onClick={() => setPurchaseEmailPreview(null)} aria-label="Close" className="flex h-9 w-9 items-center justify-center rounded-full text-muted transition hover:bg-gray-100 hover:text-ink">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="p-4 sm:p-6 bg-gray-50">
              <div className="rounded-2xl bg-white p-3 shadow-inner" dangerouslySetInnerHTML={{ __html: buildPurchaseEmailHtml(purchaseEmailPreview) }} />
            </div>
            <div className="sticky bottom-0 flex items-center justify-end gap-3 border-t border-black/10 bg-white px-5 py-4">
              <button
                type="button"
                onClick={() => setPurchaseEmailPreview(null)}
                className="rounded-full border-2 border-primary/20 px-5 py-2.5 text-sm font-semibold text-primaryDark transition hover:bg-primary/5"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => { const o = purchaseEmailPreview; setPurchaseEmailPreview(null); if (o) sendPurchaseEmailToCustomer(o) }}
                disabled={purchaseEmailSending || !purchaseEmailPreview.customer?.email}
                className="inline-flex items-center gap-2 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-2.5 text-sm font-semibold text-white shadow-md transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>
                Send purchase email
              </button>
            </div>
          </div>
        </div>
      )}

      {expandedReader && (
        <div className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => setExpandedReader(null)}>
          <div className="relative w-full sm:max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)] sm:pb-0 rounded-t-3xl sm:rounded-3xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="sticky top-0 z-10 bg-white flex items-center justify-between border-b border-black/10 px-5 py-4">
              <div>
                <h3 className="font-display text-lg font-bold text-primaryDark">{expandedReader.childName}</h3>
                <p className="font-mono text-xs text-muted">{expandedReader.code}</p>
              </div>
              <button type="button" onClick={() => setExpandedReader(null)} aria-label="Close" className="flex h-10 w-10 items-center justify-center rounded-full text-muted transition hover:bg-gray-100 hover:text-ink">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="space-y-5 p-5">
              <div className="flex items-center justify-between">
                <span className={summerTierBadge(readerLevel(expandedReader))}>{readerLevel(expandedReader)}</span>
                {readerGoalMet(expandedReader) && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                    <svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={3} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                    Goal met
                  </span>
                )}
                <span className="text-xs text-muted">{readerValidBooksCount(expandedReader)} of {expandedReader.goal ?? LEVEL_GOAL[readerLevel(expandedReader)] ?? 3} valid book{(expandedReader.goal ?? LEVEL_GOAL[readerLevel(expandedReader)] ?? 3) === 1 ? '' : 's'} goal</span>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Child</p>
                  <p className="mt-1 text-sm font-medium text-ink">{expandedReader.childName}</p>
                  {expandedReader.childAge != null && <p className="text-sm text-muted">Age {expandedReader.childAge}</p>}
                  {expandedReader.dateOfBirth && <p className="text-sm text-muted">DOB {expandedReader.dateOfBirth}</p>}
                </div>
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Parent / Guardian</p>
                  <p className="mt-1 text-sm font-medium text-ink">{expandedReader.parentName}</p>
                  <p className="text-sm text-muted break-all">{expandedReader.parentEmail}</p>
                  {expandedReader.parentPhone && <p className="text-sm text-muted">{expandedReader.parentPhone}</p>}
                </div>
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Location</p>
                  {(expandedReader.city || expandedReader.state || expandedReader.country) ? (
                    <p className="mt-1 text-sm font-medium text-ink">
                      {[expandedReader.city, expandedReader.state, expandedReader.country].filter(Boolean).join(', ')}
                    </p>
                  ) : (
                    <p className="mt-1 text-sm text-muted">Not provided</p>
                  )}
                  <p className="mt-1 text-xs">
                    {readerRaffleEligible(expandedReader)
                      ? <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 font-bold text-emerald-700">Raffle eligible</span>
                      : <span className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 font-semibold text-gray-500">Not raffle eligible</span>}
                    {typeof expandedReader.raffleEligibleOverride === 'boolean' && (
                      <span className="ml-1 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-700" title="Manually set by an admin">Admin override</span>
                    )}
                  </p>
                  {/* Admin override of raffle eligibility. */}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setReaderEligibilityOverride(expandedReader, true)}
                      disabled={eligibilityBusy}
                      className="rounded-full border border-emerald-200 px-2.5 py-1 text-[11px] font-bold text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-50"
                    >
                      Set eligible
                    </button>
                    <button
                      type="button"
                      onClick={() => setReaderEligibilityOverride(expandedReader, false)}
                      disabled={eligibilityBusy}
                      className="rounded-full border border-red-200 px-2.5 py-1 text-[11px] font-bold text-red-700 transition hover:bg-red-50 disabled:opacity-50"
                    >
                      Set not eligible
                    </button>
                    {typeof expandedReader.raffleEligibleOverride === 'boolean' && (
                      <button
                        type="button"
                        onClick={() => setReaderEligibilityOverride(expandedReader, null)}
                        disabled={eligibilityBusy}
                        className="rounded-full border border-gray-200 px-2.5 py-1 text-[11px] font-semibold text-gray-600 transition hover:bg-gray-50 disabled:opacity-50"
                      >
                        Clear override
                      </button>
                    )}
                  </div>
                </div>
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Reading Level</p>
                  <p className="mt-1 text-sm font-medium capitalize text-ink">{readerLevel(expandedReader)}</p>
                  <p className="text-sm text-muted">Goal: {expandedReader.goal ?? LEVEL_GOAL[readerLevel(expandedReader)] ?? 3} books · {readerValidBooksCount(expandedReader)} valid{readerGoalMet(expandedReader) ? ' · goal met' : ''}</p>
                </div>
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Registered</p>
                  <p className="mt-1 text-sm font-medium text-ink">
                    {expandedReader.createdAt?.seconds ? new Date(expandedReader.createdAt.seconds * 1000).toLocaleString() : '-'}
                  </p>
                  <p className="text-sm text-muted">Consent: {expandedReader.consent ? 'Given' : 'Not recorded'}</p>
                </div>
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Code</p>
                  <p className="mt-1 font-mono text-sm font-medium text-ink">{expandedReader.code}</p>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between">
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">Books Logged</p>
                  <p className="text-[11px] text-muted">{readerValidBooksCount(expandedReader)} valid · only valid books count</p>
                </div>
                {expandedReader.booksLogged && expandedReader.booksLogged.length > 0 ? (
                  <ul className="mt-2 space-y-3">
                    {expandedReader.booksLogged.map((b, idx) => {
                      const invalid = b.valid === false
                      return (
                      <li key={idx} className={`rounded-xl border p-3 transition ${invalid ? 'border-red-200 bg-red-50/60' : 'border-black/5 bg-gray-50'}`}>
                        <div className="flex items-start justify-between gap-2">
                          <div className={invalid ? 'opacity-60' : ''}>
                            <p className="text-sm font-medium text-ink">{b.title}</p>
                            {b.author && <p className="text-xs text-muted">by {b.author}</p>}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {b.rating != null && (
                              <div className="flex items-center gap-0.5">
                                {[1, 2, 3, 4, 5].map((n) => (
                                  <svg key={n} className={`h-3.5 w-3.5 ${n <= (b.rating ?? 0) ? 'text-amber-400' : 'text-gray-300'}`} fill="currentColor" viewBox="0 0 20 20"><path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.286 3.957a1 1 0 00.95.69h4.162c.969 0 1.371 1.24.588 1.81l-3.367 2.446a1 1 0 00-.364 1.118l1.287 3.957c.3.921-.755 1.688-1.54 1.118l-3.366-2.446a1 1 0 00-1.176 0l-3.366 2.446c-.784.57-1.838-.197-1.539-1.118l1.287-3.957a1 1 0 00-.364-1.118L2.098 9.384c-.783-.57-.38-1.81.588-1.81h4.162a1 1 0 00.95-.69l1.286-3.957z" /></svg>
                                ))}
                              </div>
                            )}
                            <button
                              type="button"
                              onClick={() => deleteReaderBook(expandedReader, idx)}
                              className="flex h-7 w-7 items-center justify-center rounded-full border border-red-200 bg-white text-red-600 transition hover:bg-red-50"
                              aria-label={`Delete logged book ${b.title}`}
                            >
                              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                            </button>
                          </div>
                        </div>
                        {b.dateFinished && <p className={`mt-1 text-xs text-muted ${invalid ? 'opacity-60' : ''}`}>Finished {b.dateFinished}</p>}
                        {b.review && <p className={`mt-2 text-sm text-ink ${invalid ? 'opacity-60' : ''}`}>{b.review}</p>}
                        {/* Admin silent review: toggle whether this book counts. */}
                        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-black/5 pt-2.5">
                          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${invalid ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
                            {invalid ? 'Invalid, not counted' : 'Valid, counts'}
                          </span>
                          <button
                            type="button"
                            onClick={() => setReaderBookValidity(expandedReader, idx, invalid)}
                            disabled={bookValidityBusy === idx}
                            className={`rounded-full border px-3 py-1 text-[11px] font-bold transition disabled:opacity-50 ${invalid ? 'border-emerald-200 text-emerald-700 hover:bg-emerald-50' : 'border-red-200 text-red-700 hover:bg-red-50'}`}
                          >
                            {bookValidityBusy === idx ? 'Saving…' : invalid ? 'Mark valid' : 'Mark invalid'}
                          </button>
                        </div>
                      </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="mt-2 text-sm text-muted">No books logged yet.</p>
                )}
              </div>

              <div className="space-y-3 border-t border-black/5 pt-4">
                <button
                  type="button"
                  onClick={() => resendReaderWelcome(expandedReader)}
                  disabled={welcomeSending || !expandedReader.parentEmail}
                  className="flex w-full items-center justify-center gap-2 rounded-full border-2 border-primary/30 bg-white px-6 py-3 text-sm font-semibold text-primaryDark transition-all hover:bg-primary/5 hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0"
                >
                  {welcomeSending ? (
                    <><svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>Sending…</>
                  ) : welcomeSent === expandedReader.id ? (
                    <><svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>Welcome email sent</>
                  ) : (
                    <><svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>Resend welcome email</>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => deleteReaderRegistration(expandedReader)}
                  className="flex w-full items-center justify-center gap-2 rounded-full border-2 border-red-200 bg-white px-6 py-3 text-sm font-semibold text-red-700 transition-all hover:bg-red-50 hover:-translate-y-0.5"
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                  Delete registration
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Summer Reads reminder broadcast: preview + send to all registered parents */}
      {reminderOpen && (
        <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm sm:p-4 animate-fadeIn" onClick={() => !reminderSending && setReminderOpen(false)}>
          <div className="relative w-full sm:max-w-2xl max-h-[92vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-black/10 px-5 py-4">
              <div>
                <h3 className="font-display text-lg font-bold text-primaryDark">Reminder email</h3>
                <p className="text-xs text-muted">Broadcast to every registered parent · {summerReaders.length} registration{summerReaders.length === 1 ? '' : 's'}</p>
              </div>
              <button type="button" onClick={() => !reminderSending && setReminderOpen(false)} aria-label="Close" className="flex h-9 w-9 items-center justify-center rounded-full text-muted transition hover:bg-gray-100 hover:text-ink">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="space-y-4 p-5">
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                This sends one email to each unique parent email on file. Recipients are gathered on the server, so each parent sees only their own address.
              </div>
              {/* Subject line: part of the template, so it is edited here too. */}
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-xs font-bold uppercase tracking-wider text-muted">
                    {reminderEditing ? 'Edit the email' : 'Preview'}
                  </p>
                  <div className="flex items-center gap-2">
                    {reminderEditing && (
                      <button
                        type="button"
                        onClick={resetReminderTemplate}
                        disabled={reminderSaving}
                        className="rounded-full border border-black/10 bg-white px-3 py-1.5 text-[11px] font-bold text-muted transition hover:bg-gray-50 hover:text-ink disabled:opacity-50"
                      >
                        Reset to default
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setReminderEditing((v) => !v)}
                      disabled={reminderSaving}
                      className="rounded-full border-2 border-primary/25 bg-white px-4 py-1.5 text-[11px] font-bold text-primaryDark transition hover:bg-primary/5 disabled:opacity-50"
                    >
                      {reminderEditing ? 'Done editing' : 'Edit email'}
                    </button>
                  </div>
                </div>

                {reminderTemplateMessage && (
                  <p className="mb-2 rounded-xl bg-primary/5 px-3 py-2 text-xs font-medium text-primaryDark">
                    {reminderTemplateMessage}
                  </p>
                )}

                {reminderEditing ? (
                  /* Field-by-field editing. The branded shell (logo, gradient
                     header, palette) is deliberately not editable: inline CSS
                     is what makes an email render across Gmail, Outlook and
                     Apple Mail, and a free-text HTML box invites a stray tag
                     that breaks the send for every parent at once. */
                  <div className="space-y-3 rounded-2xl border border-black/10 bg-gray-50 p-3">
                    <p className="text-[11px] leading-relaxed text-muted">
                      Basic HTML is allowed in the body copy: <code className="rounded bg-black/5 px-1">&lt;strong&gt;</code>,{' '}
                      <code className="rounded bg-black/5 px-1">&lt;a href&gt;</code>. Use{' '}
                      <code className="rounded bg-black/5 px-1">{'{{child}}'}</code> for the child&rsquo;s name and{' '}
                      <code className="rounded bg-black/5 px-1">{'{{parent}}'}</code> for the parent&rsquo;s; each
                      recipient gets their own.
                    </p>

                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Subject</span>
                      <input
                        type="text"
                        value={reminderContent.subject}
                        onChange={(e) => setReminderContent((c) => ({ ...c, subject: e.target.value }))}
                        className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                      />
                    </label>

                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-muted">
                        Greeting (follows &ldquo;Assalamu alaikum&rdquo;)
                      </span>
                      <input
                        type="text"
                        value={reminderContent.greeting}
                        onChange={(e) => setReminderContent((c) => ({ ...c, greeting: e.target.value }))}
                        className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                      />
                      <span className="mt-1 block text-[11px] text-muted">
                        Replaced by the parent&rsquo;s own name when one is on file.
                      </span>
                    </label>

                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Opening paragraph</span>
                      <textarea
                        rows={4}
                        value={reminderContent.intro}
                        onChange={(e) => setReminderContent((c) => ({ ...c, intro: e.target.value }))}
                        className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm leading-relaxed text-ink outline-none focus:border-primary/50"
                      />
                    </label>

                    {/* Reminder bullets */}
                    <div className="rounded-xl border border-black/10 bg-white p-3">
                      <label className="block">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Reminder box heading</span>
                        <input
                          type="text"
                          value={reminderContent.remindersTitle}
                          onChange={(e) => setReminderContent((c) => ({ ...c, remindersTitle: e.target.value }))}
                          className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                        />
                      </label>
                      <div className="mt-3 space-y-2">
                        {reminderContent.bullets.map((b, i) => (
                          <div key={i} className="flex items-start gap-2">
                            <span className="mt-2 text-[11px] font-bold text-muted">{i + 1}</span>
                            <textarea
                              rows={3}
                              value={b}
                              onChange={(e) =>
                                setReminderContent((c) => ({
                                  ...c,
                                  bullets: c.bullets.map((x, j) => (j === i ? e.target.value : x))
                                }))
                              }
                              className="flex-1 rounded-xl border border-black/10 bg-white px-3 py-2 text-sm leading-relaxed text-ink outline-none focus:border-primary/50"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                setReminderContent((c) => ({
                                  ...c,
                                  bullets: c.bullets.filter((_, j) => j !== i)
                                }))
                              }
                              aria-label={`Remove bullet ${i + 1}`}
                              className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted transition hover:bg-red-50 hover:text-red-600"
                            >
                              <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                            </button>
                          </div>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => setReminderContent((c) => ({ ...c, bullets: [...c.bullets, ''] }))}
                        className="mt-2 rounded-full border border-primary/20 bg-white px-3 py-1.5 text-[11px] font-bold text-primaryDark transition hover:bg-primary/5"
                      >
                        + Add bullet
                      </button>
                      {reminderContent.bullets.length === 0 && (
                        <p className="mt-2 text-[11px] text-muted">
                          With no bullets the whole reminder box is left out of the email.
                        </p>
                      )}
                    </div>

                    {/* Deadline */}
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="block">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Deadline label</span>
                        <input
                          type="text"
                          value={reminderContent.deadlineLabel}
                          onChange={(e) => setReminderContent((c) => ({ ...c, deadlineLabel: e.target.value }))}
                          className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Deadline date</span>
                        <input
                          type="text"
                          value={reminderContent.deadlineValue}
                          onChange={(e) => setReminderContent((c) => ({ ...c, deadlineValue: e.target.value }))}
                          className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                        />
                      </label>
                    </div>
                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Note under the deadline</span>
                      <input
                        type="text"
                        value={reminderContent.deadlineNote}
                        onChange={(e) => setReminderContent((c) => ({ ...c, deadlineNote: e.target.value }))}
                        className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                      />
                    </label>

                    {/* FAQs */}
                    <div className="rounded-xl border border-black/10 bg-white p-3">
                      <label className="block">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">FAQ section heading</span>
                        <input
                          type="text"
                          value={reminderContent.faqsTitle}
                          onChange={(e) => setReminderContent((c) => ({ ...c, faqsTitle: e.target.value }))}
                          className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                        />
                      </label>
                      <div className="mt-3 space-y-3">
                        {reminderContent.faqs.map((f, i) => (
                          <div key={i} className="rounded-xl border border-black/10 bg-gray-50 p-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Q{i + 1}</span>
                              <div className="flex items-center gap-1">
                                {/* Order is the reading order in the email, so
                                    moving a question matters. */}
                                <button
                                  type="button"
                                  onClick={() =>
                                    setReminderContent((c) => {
                                      if (i === 0) return c
                                      const faqs = [...c.faqs]
                                      ;[faqs[i - 1], faqs[i]] = [faqs[i], faqs[i - 1]]
                                      return { ...c, faqs }
                                    })
                                  }
                                  disabled={i === 0}
                                  aria-label={`Move question ${i + 1} up`}
                                  className="flex h-6 w-6 items-center justify-center rounded-full text-muted transition hover:bg-white hover:text-ink disabled:opacity-30"
                                >
                                  <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M5 15l7-7 7 7" /></svg>
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setReminderContent((c) => {
                                      if (i === c.faqs.length - 1) return c
                                      const faqs = [...c.faqs]
                                      ;[faqs[i], faqs[i + 1]] = [faqs[i + 1], faqs[i]]
                                      return { ...c, faqs }
                                    })
                                  }
                                  disabled={i === reminderContent.faqs.length - 1}
                                  aria-label={`Move question ${i + 1} down`}
                                  className="flex h-6 w-6 items-center justify-center rounded-full text-muted transition hover:bg-white hover:text-ink disabled:opacity-30"
                                >
                                  <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" /></svg>
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setReminderContent((c) => ({ ...c, faqs: c.faqs.filter((_, j) => j !== i) }))
                                  }
                                  aria-label={`Remove question ${i + 1}`}
                                  className="flex h-6 w-6 items-center justify-center rounded-full text-muted transition hover:bg-red-50 hover:text-red-600"
                                >
                                  <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                                </button>
                              </div>
                            </div>
                            <input
                              type="text"
                              value={f.q}
                              placeholder="Question"
                              onChange={(e) =>
                                setReminderContent((c) => ({
                                  ...c,
                                  faqs: c.faqs.map((x, j) => (j === i ? { ...x, q: e.target.value } : x))
                                }))
                              }
                              className="mt-1.5 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm font-semibold text-ink outline-none focus:border-primary/50"
                            />
                            <textarea
                              rows={3}
                              value={f.a}
                              placeholder="Answer"
                              onChange={(e) =>
                                setReminderContent((c) => ({
                                  ...c,
                                  faqs: c.faqs.map((x, j) => (j === i ? { ...x, a: e.target.value } : x))
                                }))
                              }
                              className="mt-1.5 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm leading-relaxed text-ink outline-none focus:border-primary/50"
                            />
                          </div>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => setReminderContent((c) => ({ ...c, faqs: [...c.faqs, { q: '', a: '' }] }))}
                        className="mt-2 rounded-full border border-primary/20 bg-white px-3 py-1.5 text-[11px] font-bold text-primaryDark transition hover:bg-primary/5"
                      >
                        + Add question
                      </button>
                      <p className="mt-2 text-[11px] text-muted">
                        A question with an empty box is dropped when saved, so a half-filled row cannot reach a parent.
                      </p>
                    </div>

                    {/* Closing */}
                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Button label</span>
                      <input
                        type="text"
                        value={reminderContent.ctaLabel}
                        onChange={(e) => setReminderContent((c) => ({ ...c, ctaLabel: e.target.value }))}
                        className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                      />
                    </label>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="block">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Sign-off</span>
                        <input
                          type="text"
                          value={reminderContent.signOff}
                          onChange={(e) => setReminderContent((c) => ({ ...c, signOff: e.target.value }))}
                          className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Signature</span>
                        <input
                          type="text"
                          value={reminderContent.signature}
                          onChange={(e) => setReminderContent((c) => ({ ...c, signature: e.target.value }))}
                          className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-primary/50"
                        />
                      </label>
                    </div>
                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-muted">Footer note</span>
                      <textarea
                        rows={2}
                        value={reminderContent.footerNote}
                        onChange={(e) => setReminderContent((c) => ({ ...c, footerNote: e.target.value }))}
                        className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm leading-relaxed text-ink outline-none focus:border-primary/50"
                      />
                    </label>

                    {/* Live preview under the fields, so an edit can be judged
                        without leaving the editor. */}
                    <div>
                      <p className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-muted">Live preview</p>
                      <div className="rounded-2xl border border-black/10 bg-white p-2">
                        <div
                          className="overflow-hidden rounded-xl bg-white"
                          dangerouslySetInnerHTML={{ __html: buildReminderEmail(reminderContent) }}
                        />
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={saveReminderTemplate}
                      disabled={reminderSaving}
                      className="flex w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow-soft transition-all hover:-translate-y-0.5 disabled:opacity-60"
                    >
                      {reminderSaving ? 'Saving…' : 'Save this wording'}
                    </button>
                  </div>
                ) : (
                  <>
                    <p className="mb-2 text-[11px] text-muted">
                      Subject: <span className="font-semibold text-ink">{reminderContent.subject}</span>
                    </p>
                    <div className="rounded-2xl border border-black/10 bg-gray-50 p-3">
                      <div
                        className="overflow-hidden rounded-xl bg-white"
                        dangerouslySetInnerHTML={{ __html: buildReminderEmail(reminderContent) }}
                      />
                    </div>
                  </>
                )}
              </div>

              {/* Test send: preview the exact email in a real inbox first. */}
              <div className="rounded-2xl border border-primary/15 bg-primary/5 p-3">
                <p className="text-xs font-bold uppercase tracking-wider text-muted">Send a test first</p>
                <p className="mt-0.5 text-xs text-muted">Send this exact email to one address to check how it looks. Registered parents are not contacted.</p>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                  <input
                    type="email"
                    value={reminderTestEmail}
                    onChange={(e) => setReminderTestEmail(e.target.value)}
                    placeholder="test@example.com"
                    className="flex-1 rounded-full border border-primary/20 bg-white px-4 py-2 text-sm text-ink outline-none focus:border-primary/50"
                  />
                  <button
                    type="button"
                    onClick={() => sendReminder({ testEmail: reminderTestEmail.trim() })}
                    disabled={reminderTestSending || reminderSending || !reminderTestEmail.trim()}
                    className="flex shrink-0 items-center justify-center gap-2 rounded-full border-2 border-primary/30 bg-white px-5 py-2 text-sm font-bold text-primaryDark transition hover:bg-primary/5 disabled:opacity-50"
                  >
                    {reminderTestSending ? (
                      <><svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>Sending…</>
                    ) : 'Send test'}
                  </button>
                </div>
              </div>
              {reminderResult && (
                <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
                  {reminderResult.test
                    ? <>Test email sent to <strong>{reminderTestEmail.trim()}</strong>{reminderResult.failed > 0 && <span className="text-red-700">, but it failed to send</span>}. Check the inbox, then send the broadcast below.</>
                    : <>Sent to {reminderResult.sent} of {reminderResult.recipients} parent{reminderResult.recipients === 1 ? '' : 's'}{reminderResult.failed > 0 && <span className="text-red-700"> · {reminderResult.failed} failed</span>}.</>}
                </div>
              )}
              <div className="flex flex-col-reverse gap-3 border-t border-black/5 pt-4 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={() => setReminderOpen(false)}
                  disabled={reminderSending || reminderTestSending}
                  className="rounded-full border-2 border-gray-200 bg-white px-6 py-3 text-sm font-semibold text-ink transition hover:bg-gray-50 disabled:opacity-60"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => sendReminder()}
                  disabled={reminderSending || reminderTestSending || summerReaders.length === 0}
                  className="flex items-center justify-center gap-2 rounded-full bg-gradient-to-r from-primary to-secondary px-6 py-3 text-sm font-bold text-white shadow transition hover:-translate-y-0.5 disabled:opacity-60 disabled:hover:translate-y-0"
                >
                  {reminderSending ? (
                    <><svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>Sending…</>
                  ) : (
                    <><svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>{reminderResult && !reminderResult.test ? 'Send again' : `Send to all ${summerReaders.length}`}</>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
