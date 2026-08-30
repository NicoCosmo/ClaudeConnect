// watchlist.mjs
//
// Loading, name matching, and the one place the watchlist file is allowed to
// change. Rule 7: reads never write. The only mutation is the ATS slug
// discovery step, and every mutation it makes is logged and returned so the
// report can itemise it.

import { readFileSync, writeFileSync } from 'node:fs'

const LEGAL_SUFFIXES = [
  'inc',
  'inc.',
  'llc',
  'l.l.c.',
  'corp',
  'corp.',
  'corporation',
  'co',
  'co.',
  'company',
  'ltd',
  'ltd.',
  'limited',
  'plc',
  'gmbh',
  'ag',
  'bv',
  'b.v.',
  'nv',
  'n.v.',
  'sl',
  's.l.',
  'sa',
  's.a.',
  'sas',
  'sapi',
  'sab',
  'srl',
  'ltda',
  'holdings',
  'holding',
  'group',
  'labs',
  'technologies',
  'technology'
]

const STOPWORDS = new Set(['the', 'and', 'of'])

export function loadWatchlist(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  const companies = Array.isArray(parsed) ? parsed : parsed.companies
  if (!Array.isArray(companies)) {
    throw new Error(`watchlist at ${path} has no companies array`)
  }
  return { meta: Array.isArray(parsed) ? {} : parsed.meta || {}, companies, path }
}

/**
 * Reduces a company name to a comparable key. Lowercase, strip punctuation,
 * drop legal suffixes and stopwords.
 */
export function normaliseName(name) {
  const tokens = String(name)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .filter((token) => !STOPWORDS.has(token))

  while (tokens.length > 1 && LEGAL_SUFFIXES.includes(tokens[tokens.length - 1])) {
    tokens.pop()
  }
  return tokens.join(' ')
}

export function normaliseDomain(domain) {
  if (!domain) return null
  return String(domain)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0]
    .trim()
}

export function buildIndex(companies) {
  const byName = new Map()
  const byDomain = new Map()
  for (const company of companies) {
    const nameKey = normaliseName(company.name)
    if (nameKey && !byName.has(nameKey)) byName.set(nameKey, company)
    const domainKey = normaliseDomain(company.domain)
    if (domainKey && !byDomain.has(domainKey)) byDomain.set(domainKey, company)
    // Also index the bare second level domain label, which is often the brand
    // name when the company name and the domain disagree.
    if (domainKey) {
      const label = domainKey.split('.')[0]
      if (label && label.length > 3 && !byName.has(label)) byName.set(label, company)
    }
  }
  return { byName, byDomain }
}

/**
 * Fuzzy match by name, exact match by domain.
 *
 * Deliberately conservative. A false match writes one company's signal onto
 * another company's record, which is worse than a miss: a miss shows up in the
 * discovered list where Daniela sees it, a false match does not show up at all.
 */
export function matchCompany(index, { name, domain }) {
  const domainKey = normaliseDomain(domain)
  if (domainKey && index.byDomain.has(domainKey)) {
    return { entry: index.byDomain.get(domainKey), how: 'domain', confidence: 'exact' }
  }

  const nameKey = normaliseName(name)
  if (!nameKey) return null

  if (index.byName.has(nameKey)) {
    return { entry: index.byName.get(nameKey), how: 'name', confidence: 'exact' }
  }

  // One sided containment, but only when the shorter side is distinctive.
  // A single short token such as "co" or "app" is never distinctive enough.
  const candidateTokens = nameKey.split(' ')
  for (const [key, entry] of index.byName) {
    const keyTokens = key.split(' ')
    const shorter = keyTokens.length <= candidateTokens.length ? keyTokens : candidateTokens
    const longer = shorter === keyTokens ? candidateTokens : keyTokens
    if (shorter.length === 0) continue
    if (shorter.join(' ').length < 6) continue
    const contained = shorter.every((token) => longer.includes(token))
    if (contained) return { entry, how: 'name', confidence: 'fuzzy' }
  }

  return null
}

/**
 * The only writer. Applies discovered ATS slugs and returns a log line per
 * change. Nothing else in this system writes to the watchlist file.
 */
export function applySlugDiscoveries(watchlist, discoveries, { dryRun = false } = {}) {
  const log = []
  const byDomain = new Map(watchlist.companies.map((c) => [normaliseDomain(c.domain), c]))

  for (const discovery of discoveries) {
    const entry = byDomain.get(normaliseDomain(discovery.domain))
    if (!entry) continue
    const before = { provider: entry.ats.provider, slug: entry.ats.slug, verified: entry.ats.verified }
    if (before.provider === discovery.provider && before.slug === discovery.slug) continue

    entry.ats.provider = discovery.provider
    entry.ats.slug = discovery.slug
    entry.ats.verified = discovery.provider !== 'none' && discovery.provider !== 'unknown'
    entry.ats.checked = discovery.checkedAt

    log.push({
      company: entry.name,
      domain: entry.domain,
      before,
      after: { provider: entry.ats.provider, slug: entry.ats.slug, verified: entry.ats.verified },
      evidence: discovery.evidence
    })
  }

  if (log.length > 0 && !dryRun) {
    const payload = { meta: watchlist.meta, companies: watchlist.companies }
    writeFileSync(watchlist.path, JSON.stringify(payload, null, 2) + '\n')
  }

  return log
}
