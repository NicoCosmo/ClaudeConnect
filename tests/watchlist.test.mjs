// Watchlist loading, matching, and the one permitted mutation.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  loadWatchlist,
  buildIndex,
  matchCompany,
  normaliseName,
  normaliseDomain,
  applySlugDiscoveries
} from '../scripts/corp-signals/watchlist.mjs'
import { TARGET_COUNTRIES, TARGET_VERTICALS } from '../scripts/corp-signals/normalize.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const watchlist = loadWatchlist(join(ROOT, 'data', 'corp-watchlist.json'))

test('the seed watchlist is in the size range the spec asks for', () => {
  assert.ok(watchlist.companies.length >= 100, `only ${watchlist.companies.length} companies`)
  assert.ok(watchlist.companies.length <= 200, `too many at ${watchlist.companies.length}`)
})

test('every seed record has the full shape', () => {
  for (const company of watchlist.companies) {
    for (const field of ['name', 'domain', 'hq_country', 'vertical', 'work_model', 'ats', 'added']) {
      assert.ok(field in company, `${company.name} is missing ${field}`)
    }
    assert.ok('headcount_band' in company)
    assert.ok('headcount_source' in company)
  }
})

test('no seed record carries a guessed headcount', () => {
  // Rule 5. A headcount without a source is a corrupted record, so the pair
  // must always agree: both set, or both null.
  for (const company of watchlist.companies) {
    const hasBand = company.headcount_band !== null
    const hasSource = company.headcount_source !== null
    assert.equal(hasBand, hasSource, `${company.name} has a headcount and source that disagree`)
  }
})

test('every seed company is in a target country and vertical', () => {
  for (const company of watchlist.companies) {
    assert.ok(TARGET_COUNTRIES.includes(company.hq_country), `${company.name} country ${company.hq_country}`)
    assert.ok(TARGET_VERTICALS.includes(company.vertical), `${company.name} vertical ${company.vertical}`)
  }
})

test('domains are unique', () => {
  const seen = new Set()
  for (const company of watchlist.companies) {
    const key = normaliseDomain(company.domain)
    assert.ok(!seen.has(key), `duplicate domain ${key}`)
    seen.add(key)
  }
})

test('legal suffixes are stripped for matching', () => {
  assert.equal(normaliseName('Example Co., Inc.'), 'example')
  assert.equal(normaliseName('Example Technologies GmbH'), 'example')
  assert.equal(normaliseName('The Example Group'), 'example')
})

test('matching finds a company by domain and by fuzzy name', () => {
  const index = buildIndex(watchlist.companies)
  const byDomain = matchCompany(index, { name: 'Something Else Entirely', domain: 'vanta.com' })
  assert.equal(byDomain.entry.name, 'Vanta')
  assert.equal(byDomain.how, 'domain')

  const byName = matchCompany(index, { name: 'VANTA, INC.', domain: null })
  assert.equal(byName.entry.name, 'Vanta')
})

test('matching does not invent a match', () => {
  const index = buildIndex(watchlist.companies)
  assert.equal(matchCompany(index, { name: 'Acme Widgets Holdings', domain: null }), null)
  assert.equal(matchCompany(index, { name: 'Co', domain: null }), null)
})

test('slug discovery logs every mutation and writes nothing on a dry run', () => {
  const fixture = {
    meta: {},
    path: '/dev/null',
    companies: [
      {
        name: 'Example Co',
        domain: 'example.com',
        ats: { provider: 'unknown', slug: null, slug_candidate: 'exampleco', verified: false }
      }
    ]
  }
  const log = applySlugDiscoveries(
    fixture,
    [
      {
        domain: 'example.com',
        provider: 'greenhouse',
        slug: 'exampleco',
        checkedAt: '2026-08-30T12:00:00Z',
        evidence: 'candidate slug answered with 12 open roles'
      }
    ],
    { dryRun: true }
  )
  assert.equal(log.length, 1)
  assert.equal(log[0].before.provider, 'unknown')
  assert.equal(log[0].after.provider, 'greenhouse')
  assert.equal(log[0].after.verified, true)
  assert.ok(log[0].evidence)
})

test('a discovery that changes nothing is not logged as a mutation', () => {
  const fixture = {
    meta: {},
    path: '/dev/null',
    companies: [
      {
        name: 'Example Co',
        domain: 'example.com',
        ats: { provider: 'greenhouse', slug: 'exampleco', verified: true }
      }
    ]
  }
  const log = applySlugDiscoveries(
    fixture,
    [{ domain: 'example.com', provider: 'greenhouse', slug: 'exampleco', checkedAt: 'x', evidence: 'y' }],
    { dryRun: true }
  )
  assert.equal(log.length, 0)
})
