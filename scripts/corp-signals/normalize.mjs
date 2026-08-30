// normalize.mjs
//
// The single shaper. Every collector emits signal records through this module and
// no collector builds a record shape of its own. Breaking that rule has caused
// repeated bugs in this codebase, so tests/single-shaper.test.mjs greps for it.
//
// Nothing here performs I/O and nothing here scores. The ICP gate below is a
// mechanical check only: headcount band in range, country in the target set,
// vertical in the target set. Judgement is Phase 2 and is not in this file.

import { createHash } from 'node:crypto'

export const TARGET_COUNTRIES = ['US', 'CA', 'UK', 'DE', 'NL', 'ES', 'MX', 'CO', 'BR']
export const TARGET_VERTICALS = ['saas', 'agency', 'wellness', 'services']

// The retreat seats 20 leaders, so 50 to 500 is a hard gate and not a preference.
export const HEADCOUNT_MIN = 50
export const HEADCOUNT_MAX = 500

export const STALE_AFTER_DAYS = 90

export const TRIGGERS = [
  'funding',
  'people_hire',
  'leadership_change',
  'remote_shift',
  'milestone',
  'team_growth'
]

export const SOURCES = ['edgar', 'greenhouse', 'lever', 'news']

// Default strength per trigger. A collector may lower a strength when it has a
// reason to, but it may not invent a value outside this set.
const STRENGTH_BY_TRIGGER = {
  funding: 'strong',
  people_hire: 'strong',
  leadership_change: 'medium',
  remote_shift: 'medium',
  team_growth: 'weak',
  milestone: 'weak'
}

const STRENGTHS = ['strong', 'medium', 'weak']

export class ShapeError extends Error {
  constructor(message, context) {
    super(message)
    this.name = 'ShapeError'
    this.context = context
  }
}

function signalId(source, company, eventKey) {
  return createHash('sha256')
    .update([source, String(company).toLowerCase().trim(), eventKey].join(' '))
    .digest('hex')
}

// Parses "51-200", "201-500", "1000+" and similar into a numeric range.
// Returns null when the band cannot be read, which the gate treats as unknown.
export function parseHeadcountBand(band) {
  if (band === null || band === undefined) return null
  const text = String(band).trim()
  const range = text.match(/^(\d+)\s*(?:-|to)\s*(\d+)$/)
  if (range) return { min: Number(range[1]), max: Number(range[2]) }
  const openEnded = text.match(/^(\d+)\s*\+$/)
  if (openEnded) return { min: Number(openEnded[1]), max: Infinity }
  const exact = text.match(/^(\d+)$/)
  if (exact) return { min: Number(exact[1]), max: Number(exact[1]) }
  return null
}

// Mechanical gate. Definite failures win over unknowns, because a failure is
// itself evidence. A null headcount can never produce a pass.
export function icpGate({ headcountBand, country, vertical }) {
  const reasons = []

  if (country && !TARGET_COUNTRIES.includes(country)) {
    reasons.push(`country ${country} is outside the target set`)
  }
  if (vertical && !TARGET_VERTICALS.includes(vertical)) {
    reasons.push(`vertical ${vertical} is outside the target set`)
  }

  const parsed = parseHeadcountBand(headcountBand)
  if (parsed && (parsed.max < HEADCOUNT_MIN || parsed.min > HEADCOUNT_MAX)) {
    reasons.push(
      `headcount band ${headcountBand} does not overlap ${HEADCOUNT_MIN} to ${HEADCOUNT_MAX}`
    )
  }

  if (reasons.length > 0) return { gate: 'fail', reason: reasons.join('; ') }

  if (parsed === null) {
    const missing = []
    if (headcountBand === null || headcountBand === undefined) {
      missing.push('headcount is null, needs a sourced band')
    } else {
      missing.push(`headcount band ${headcountBand} could not be parsed`)
    }
    if (!country) missing.push('country is unknown')
    if (!vertical) missing.push('vertical is unknown')
    return { gate: 'unknown', reason: missing.join('; ') }
  }

  if (!country) return { gate: 'unknown', reason: 'country is unknown' }
  if (!vertical) return { gate: 'unknown', reason: 'vertical is unknown' }

  return {
    gate: 'pass',
    reason: `headcount ${headcountBand} in range, country ${country} in set, vertical ${vertical} in set`
  }
}

function daysBetween(fromIso, toIso) {
  const from = Date.parse(fromIso)
  const to = Date.parse(toIso)
  if (Number.isNaN(from) || Number.isNaN(to)) return null
  return Math.floor((to - from) / 86400000)
}

// An ISO date, or null. Never a placeholder, never today as a stand in for a
// date the source did not give us.
export function asEventDate(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toISOString().slice(0, 10)
}

/**
 * The only way a signal record is created.
 *
 * @param {object} input
 * @param {string} input.company        Company name as the source gave it.
 * @param {string|null} input.domain    Domain when known, null otherwise.
 * @param {string} input.trigger        One of TRIGGERS.
 * @param {string} input.source         One of SOURCES.
 * @param {string|null} input.sourceUrl Link to the evidence.
 * @param {string|null} input.eventDate ISO date of the event, or null.
 * @param {string} input.evidence       One factual sentence from the source.
 * @param {string} input.eventKey       Stable per event, used for the id and for dedupe.
 * @param {object|null} input.watchlistEntry The matched watchlist record, or null.
 * @param {string} [input.strength]     Overrides the default strength for the trigger.
 * @param {string} input.observedAt     ISO timestamp of this run.
 */
export function toSignal(input) {
  const {
    company,
    domain = null,
    trigger,
    source,
    sourceUrl = null,
    eventDate = null,
    evidence,
    eventKey,
    watchlistEntry = null,
    strength,
    observedAt
  } = input

  if (!company) throw new ShapeError('company is required', input)
  if (!TRIGGERS.includes(trigger)) throw new ShapeError(`unknown trigger ${trigger}`, input)
  if (!SOURCES.includes(source)) throw new ShapeError(`unknown source ${source}`, input)
  if (!eventKey) throw new ShapeError('eventKey is required', input)
  if (!evidence) throw new ShapeError('evidence is required', input)
  if (!observedAt) throw new ShapeError('observedAt is required', input)

  const triggerStrength = strength || STRENGTH_BY_TRIGGER[trigger]
  if (!STRENGTHS.includes(triggerStrength)) {
    throw new ShapeError(`unknown trigger_strength ${triggerStrength}`, input)
  }

  const headcountBand = watchlistEntry ? watchlistEntry.headcount_band : null
  const country = watchlistEntry ? watchlistEntry.hq_country : null
  const vertical = watchlistEntry ? watchlistEntry.vertical : null

  const { gate, reason } = icpGate({ headcountBand, country, vertical })

  const normalisedEventDate = asEventDate(eventDate)
  const age = normalisedEventDate ? daysBetween(normalisedEventDate, observedAt) : null

  return {
    signal_id: signalId(source, company, eventKey),
    company,
    domain: domain || (watchlistEntry ? watchlistEntry.domain : null),
    trigger,
    trigger_strength: triggerStrength,
    source,
    source_url: sourceUrl,
    event_date: normalisedEventDate,
    observed_at: observedAt,
    evidence,
    watchlist_match: Boolean(watchlistEntry),
    headcount_band: headcountBand === undefined ? null : headcountBand,
    icp_gate: gate,
    icp_gate_reason: reason,
    stale: age === null ? null : age > STALE_AFTER_DAYS,
    event_age_days: age
  }
}

// Discovered companies are issuers or entities a collector saw that are not on
// the watchlist. They are candidates for Daniela to review, never dropped.
export function toDiscovered(input) {
  const {
    company,
    source,
    sourceUrl = null,
    eventDate = null,
    evidence,
    observedAt,
    detail = {}
  } = input
  if (!company) throw new ShapeError('company is required', input)
  if (!SOURCES.includes(source)) throw new ShapeError(`unknown source ${source}`, input)
  return {
    company,
    source,
    source_url: sourceUrl,
    event_date: asEventDate(eventDate),
    observed_at: observedAt,
    evidence,
    detail
  }
}
