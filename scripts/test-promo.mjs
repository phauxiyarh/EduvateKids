/**
 * Fails if the storefront and server copies of the sale settings disagree.
 * lib/promo.ts only changes what is displayed; functions/src/promo.ts decides
 * what is charged. Run: node scripts/test-promo.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(root, p), 'utf8')
const pick = (src, key) => (src.match(new RegExp(`${key}:\\s*'?([^',\\n]+)'?`)) || [])[1]

const site = read('lib/promo.ts')
const server = read('functions/src/promo.ts')
let failed = false
for (const key of ['percent', 'endsAt', 'label']) {
  const a = pick(site, key)
  const b = pick(server, key)
  if (!a || a !== b) {
    console.error(`Mismatch for ${key}: lib/promo.ts=${a} functions/src/promo.ts=${b}`)
    failed = true
  } else {
    console.log(`ok   ${key} = ${a}`)
  }
}
process.exit(failed ? 1 : 0)
