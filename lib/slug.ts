/**
 * Product URL slugs.
 *
 * Lives in its own module because both the build-time page generator and
 * client components need it, and lib/catalogBuild.ts is server-only (it reads
 * Firestore over REST at build time and must never reach the browser bundle).
 *
 * A product has exactly one canonical URL: /book/<slug>. The older
 * /catalog?product=<id> links redirect to it.
 */
export function slugify(value: string): string {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    // Long enough to keep the end of long titles ("... Volume 1" vs "Volume 2"),
    // which an 80-character cut used to drop, giving two books one address.
    .slice(0, 120)
    .replace(/-+$/g, '')
}

/** The canonical path for a product, given its title. */
export const bookPath = (title: string) => `/book/${slugify(title)}`
