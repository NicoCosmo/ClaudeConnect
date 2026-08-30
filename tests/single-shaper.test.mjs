// The single shaper guard.
//
// Rule 6: all collectors emit through normalize.mjs. Breaking that rule has
// caused repeated bugs in this codebase, which is why it is a test and not a
// convention. This is the grep guard the spec asks for.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  toSignal,
  icpGate,
  parseHeadcountBand,
  asEventDate,
  ShapeError,
  TRIGGERS
} from '../scripts/corp-signals/normalize.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const COLLECTOR_DIR = join(ROOT, 'scripts', 'corp-signals')

const COLLECTORS = ['edgar.mjs', 'ats.mjs', 'news.mjs']

// Keys that belong to the normalized record. If one of these is being assigned
// as an object literal key outside normalize.mjs, a collector is shaping its
// own record and the single shaper rule is already broken.
const RECORD_KEYS = [
  'signal_id',
  'trigger_strength',
  'watchlist_match',
  'icp_gate',
  'icp_gate_reason',
  'observed_at'
]

test('every collector imports the shaper', () => {
  for (const file of COLLECTORS) {
    const source = readFileSync(join(COLLECTOR_DIR, file), 'utf8')
    assert.match(
      source,
      /from '\.\/normalize\.mjs'/,
      `${file} does not import normalize.mjs, so it cannot be emitting through the shaper`
    )
  }
})

test('no collector constructs a signal record itself', () => {
  for (const file of COLLECTORS) {
    const source = readFileSync(join(COLLECTOR_DIR, file), 'utf8')
    for (const key of RECORD_KEYS) {
      const assigning = new RegExp(`^\\s*${key}\\s*:`, 'm')
      assert.ok(
        !assigning.test(source),
        `${file} assigns ${key} directly. Signal records are built only in normalize.mjs.`
      )
    }
  }
})

test('the shaper is the only file that hashes a signal id', () => {
  const files = readdirSync(COLLECTOR_DIR).filter((name) => name.endsWith('.mjs'))
  for (const file of files) {
    if (file === 'normalize.mjs') continue
    const source = readFileSync(join(COLLECTOR_DIR, file), 'utf8')
    assert.ok(
      !source.includes('createHash'),
      `${file} hashes something. Signal ids are minted only in normalize.mjs.`
    )
  }
})

test('no source file reaches for linkedin', () => {
  // Rule 2. Not in a collector, not in a probe, not as a future idea in a comment.
  const files = [
    ...readdirSync(COLLECTOR_DIR).map((name) => join(COLLECTOR_DIR, name)),
    join(ROOT, 'scripts', 'corp-signals.mjs')
  ].filter((path) => path.endsWith('.mjs'))
  for (const path of files) {
    const source = readFileSync(path, 'utf8').toLowerCase()
    assert.ok(!source.includes('linkedin'), `${path} mentions linkedin`)
  }
})

test('no em dash or en dash in any source file', () => {
  // Rule 4, applied to comments and output strings alike.
  const files = [
    ...readdirSync(COLLECTOR_DIR).map((name) => join(COLLECTOR_DIR, name)),
    join(ROOT, 'scripts', 'corp-signals.mjs'),
    join(ROOT, 'data', 'corp-watchlist.json')
  ].filter((path) => path.endsWith('.mjs') || path.endsWith('.json'))
  for (const path of files) {
    const source = readFileSync(path, 'utf8')
    const found = source.match(/[\u2013\u2014]/g)
    assert.ok(!found, `${path} contains ${found ? found.length : 0} em or en dashes`)
  }
})

test('gate passes only with a sourced headcount in band', () => {
  assert.equal(icpGate({ headcountBand: '51-200', country: 'US', vertical: 'saas' }).gate, 'pass')
  assert.equal(icpGate({ headcountBand: '201-500', country: 'DE', vertical: 'agency' }).gate, 'pass')
})

test('a null headcount is never a pass', () => {
  for (const country of ['US', 'BR', 'NL']) {
    const result = icpGate({ headcountBand: null, country, vertical: 'saas' })
    assert.equal(result.gate, 'unknown')
    assert.match(result.reason, /headcount is null/)
  }
})

test('out of band and out of set are definite failures', () => {
  assert.equal(icpGate({ headcountBand: '1000+', country: 'US', vertical: 'saas' }).gate, 'fail')
  assert.equal(icpGate({ headcountBand: '11-50', country: 'US', vertical: 'saas' }).gate, 'pass')
  assert.equal(icpGate({ headcountBand: '1-10', country: 'US', vertical: 'saas' }).gate, 'fail')
  assert.equal(icpGate({ headcountBand: null, country: 'FR', vertical: 'saas' }).gate, 'fail')
  assert.equal(icpGate({ headcountBand: null, country: 'US', vertical: 'mining' }).gate, 'fail')
})

test('headcount bands parse the forms we actually see', () => {
  assert.deepEqual(parseHeadcountBand('51-200'), { min: 51, max: 200 })
  assert.deepEqual(parseHeadcountBand('50 to 500'), { min: 50, max: 500 })
  assert.deepEqual(parseHeadcountBand('120'), { min: 120, max: 120 })
  assert.equal(parseHeadcountBand(null), null)
  assert.equal(parseHeadcountBand('a few hundred'), null)
})

test('event dates are real dates or null, never a placeholder', () => {
  assert.equal(asEventDate('2026-08-14'), '2026-08-14')
  assert.equal(asEventDate('Thu, 14 Aug 2026 09:00:00 GMT'), '2026-08-14')
  assert.equal(asEventDate('not a date'), null)
  assert.equal(asEventDate(null), null)
  assert.equal(asEventDate(''), null)
})

test('the shaper refuses an unknown trigger or source', () => {
  const base = {
    company: 'Example Co',
    evidence: 'x',
    eventKey: 'k',
    observedAt: '2026-08-30T12:00:00Z'
  }
  assert.throws(() => toSignal({ ...base, trigger: 'vibes', source: 'edgar' }), ShapeError)
  assert.throws(() => toSignal({ ...base, trigger: 'funding', source: 'crystal_ball' }), ShapeError)
  assert.throws(() => toSignal({ ...base, trigger: 'funding', source: 'edgar', evidence: '' }), ShapeError)
})

test('signal ids are stable for the same event and differ across events', () => {
  const base = {
    company: 'Example Co',
    trigger: 'funding',
    source: 'edgar',
    evidence: 'x',
    observedAt: '2026-08-30T12:00:00Z'
  }
  const a = toSignal({ ...base, eventKey: 'accession-1' })
  const b = toSignal({ ...base, eventKey: 'accession-1' })
  const c = toSignal({ ...base, eventKey: 'accession-2' })
  assert.equal(a.signal_id, b.signal_id)
  assert.notEqual(a.signal_id, c.signal_id)
})

test('staleness is flagged and not dropped', () => {
  const old = toSignal({
    company: 'Example Co',
    trigger: 'leadership_change',
    source: 'news',
    evidence: 'x',
    eventKey: 'k',
    eventDate: '2026-01-01',
    observedAt: '2026-08-30T12:00:00Z'
  })
  assert.equal(old.stale, true)
  assert.ok(old.event_age_days > 90)
})

test('every trigger in the spec is accepted by the shaper', () => {
  for (const trigger of TRIGGERS) {
    const signal = toSignal({
      company: 'Example Co',
      trigger,
      source: 'news',
      evidence: 'x',
      eventKey: `k:${trigger}`,
      observedAt: '2026-08-30T12:00:00Z'
    })
    assert.ok(['strong', 'medium', 'weak'].includes(signal.trigger_strength))
  }
})
