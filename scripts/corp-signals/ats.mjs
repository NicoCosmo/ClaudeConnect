// ats.mjs
//
// Collector: Greenhouse and Lever public job boards, which is the People hire
// signal and the team growth signal.
//
// This is the strongest of the four triggers and the cheapest to run. Most
// companies in the 50 to 500 band post through Greenhouse or Lever, and both
// expose a public JSON endpoint per company listing every open role. No key,
// no scraping, no terms of service problem.
//
// SHAPE PROBE STATUS: NOT VERIFIED IN THIS ENVIRONMENT.
//
// Same situation as edgar.mjs. Outbound access in this build environment is
// restricted to package registries and GitHub, so boards-api.greenhouse.io and
// api.lever.co are both unreachable and the hand probe the spec asks for could
// not be run. The field paths below are candidate lists rather than observed
// truth, and a board that matches none of them is recorded as a shape mismatch
// failure rather than being counted as a company with zero open roles. That
// distinction matters here: zero roles and an unreadable board look identical
// in a naive implementation, and one of them is a silent data loss.
//
// Run this before trusting a single number out of this collector:
//
//   node scripts/corp-signals.mjs --probe --source ats
//
// Expected shapes, to be confirmed or corrected by that probe:
//
//   Greenhouse  GET https://boards-api.greenhouse.io/v1/boards/{slug}/jobs
//     Expected: { jobs: [ { id, title, updated_at, absolute_url,
//                           location: { name } } ], meta: { total } }
//     A miss is expected to be 404 with a json error body.
//     Rate limit is undocumented. Treated as polite serial polling here.
//
//   Lever       GET https://api.lever.co/v0/postings/{slug}?mode=json
//     Expected: a bare top level array of
//               [ { id, text, createdAt, hostedUrl,
//                   categories: { team, location, commitment } } ]
//     Note the differences from Greenhouse that keep catching people out: the
//     title field is text and not title, the payload is an array and not an
//     object, and createdAt is epoch milliseconds and not an ISO string.
//     A miss is expected to be 404, and an unknown slug may return an empty
//     array rather than an error, which is why an empty board is only trusted
//     when the slug has already been verified.

import { request, requestJson, pick, failure } from './http.mjs'
import { toSignal } from './normalize.mjs'
import { normaliseDomain } from './watchlist.mjs'

const POLITE_INTERVAL_MS = 250

// A newly appeared role matching one of these is the People hire signal.
const TITLE_PATTERNS = [
  { label: 'People', re: /\bpeople\b/i },
  { label: 'Culture', re: /\bculture\b/i },
  { label: 'Talent', re: /\btalent\b/i },
  { label: 'Employee Experience', re: /\bemployee\s+experience\b/i },
  { label: 'Chief of Staff', re: /\bchief\s+of\s+staff\b/i },
  { label: 'HR', re: /\bhr\b/i },
  { label: 'Human Resources', re: /\bhuman\s+resources\b/i },
  { label: 'Wellbeing', re: /\bwell[\s-]?being\b/i },
  { label: 'Learning and Development', re: /\b(learning\s+and\s+development|l\s*&\s*d)\b/i }
]

// A jump this large in total open roles is the growing team signal. Weaker
// than a named People role, but real.
const GROWTH_ABSOLUTE = 5
const GROWTH_RATIO = 1.5

function matchTitle(title) {
  const hits = TITLE_PATTERNS.filter((pattern) => pattern.re.test(title))
  return hits.length > 0 ? hits.map((hit) => hit.label) : null
}

// Every fetcher returns an outcome, not just a board or null.
//
//   ok    the board answered and was readable
//   miss  the board genuinely does not exist, a 404
//   error the request never got a usable answer
//
// The distinction is the whole ballgame for discovery. A miss is evidence that
// a company has no board and can be recorded as such. An error is the absence
// of evidence, and treating it as a miss would write "none" into the watchlist
// during a network outage and never look again.
async function fetchGreenhouse(slug, failures, { quiet = false } = {}) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`
  const result = await requestJson(url, { minIntervalMs: POLITE_INTERVAL_MS })
  if (!result.ok) {
    if (result.status === 404) return { outcome: 'miss', url }
    if (!quiet) failures.push(failure('greenhouse', `board ${slug}`, result.reason, { url }))
    return { outcome: 'error', url, reason: result.reason }
  }
  const jobs = pick(result.json, ['jobs'])
  if (!Array.isArray(jobs)) {
    failures.push(
      failure('greenhouse', `board ${slug}`, 'shape mismatch, no jobs array', {
        url,
        topLevelKeys: Object.keys(result.json || {}).join(', ')
      })
    )
    return { outcome: 'error', url, reason: 'shape mismatch' }
  }
  return {
    outcome: 'ok',
    board: {
      provider: 'greenhouse',
      url,
      roles: jobs.map((job) => ({
        id: String(pick(job, ['id', 'internal_job_id']) || ''),
        title: String(pick(job, ['title', 'name']) || ''),
        url: pick(job, ['absolute_url', 'url']) || url,
        postedAt: pick(job, ['updated_at', 'first_published', 'created_at']) || null,
        location: pick(job, ['location.name', 'location', 'offices.0.name']) || null
      }))
    }
  }
}

async function fetchLever(slug, failures, { quiet = false } = {}) {
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`
  const result = await requestJson(url, { minIntervalMs: POLITE_INTERVAL_MS })
  if (!result.ok) {
    if (result.status === 404) return { outcome: 'miss', url }
    if (!quiet) failures.push(failure('lever', `board ${slug}`, result.reason, { url }))
    return { outcome: 'error', url, reason: result.reason }
  }
  const postings = Array.isArray(result.json) ? result.json : pick(result.json, ['postings', 'data'])
  if (!Array.isArray(postings)) {
    failures.push(
      failure('lever', `board ${slug}`, 'shape mismatch, response was not an array of postings', {
        url,
        topLevelKeys: Object.keys(result.json || {}).join(', ')
      })
    )
    return { outcome: 'error', url, reason: 'shape mismatch' }
  }
  return {
    outcome: 'ok',
    board: {
      provider: 'lever',
      url,
      roles: postings.map((posting) => ({
        id: String(pick(posting, ['id']) || ''),
        title: String(pick(posting, ['text', 'title']) || ''),
        url: pick(posting, ['hostedUrl', 'applyUrl']) || url,
        // Lever gives epoch milliseconds where Greenhouse gives an ISO string.
        postedAt: (() => {
          const raw = pick(posting, ['createdAt', 'created_at'])
          if (!raw) return null
          const asNumber = Number(raw)
          return Number.isFinite(asNumber) ? new Date(asNumber).toISOString() : String(raw)
        })(),
        location: pick(posting, ['categories.location', 'location']) || null
      }))
    }
  }
}

/**
 * Discovery, attempted once per company with an unknown provider.
 *
 * Order matters. Testing the candidate slug against the live API is cheaper and
 * far more definitive than parsing a careers page, so that comes first. The
 * careers page is the fallback for companies whose board slug does not resemble
 * their name.
 */
export async function discoverAts(company, failures) {
  const checkedAt = new Date().toISOString()
  const candidate = company.ats && company.ats.slug_candidate

  // Tracks whether anything at all actually answered. If nothing did, this
  // company's provider stays unknown so the next run tries again.
  let gotAnAnswer = false
  let lastError = null

  const note = (result) => {
    if (result.outcome === 'error') lastError = result.reason
    else gotAnAnswer = true
    return result
  }

  if (candidate) {
    const greenhouse = note(await fetchGreenhouse(candidate, failures, { quiet: true }))
    if (greenhouse.outcome === 'ok' && greenhouse.board.roles.length > 0) {
      return {
        domain: company.domain,
        provider: 'greenhouse',
        slug: candidate,
        checkedAt,
        evidence: `candidate slug answered with ${greenhouse.board.roles.length} open roles`
      }
    }
    const lever = note(await fetchLever(candidate, failures, { quiet: true }))
    if (lever.outcome === 'ok' && lever.board.roles.length > 0) {
      return {
        domain: company.domain,
        provider: 'lever',
        slug: candidate,
        checkedAt,
        evidence: `candidate slug answered with ${lever.board.roles.length} open roles`
      }
    }
  }

  // Fallback: read the careers page and look for a board link.
  const domain = normaliseDomain(company.domain)
  if (domain) {
    for (const path of ['/careers', '/jobs', '/']) {
      const url = `https://${domain}${path}`
      const result = await request(url, {
        accept: 'text/html',
        retries: 0,
        timeoutMs: 12000,
        minIntervalMs: POLITE_INTERVAL_MS
      })
      if (!result.ok) {
        // A 404 careers page is an answer. Anything else is a failed fetch.
        if (result.status === 404) gotAnAnswer = true
        else lastError = result.reason
        continue
      }
      gotAnAnswer = true
      const html = String(result.body)
      const greenhouse = html.match(/(?:boards|job-boards)\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9_-]+)/i)
      if (greenhouse) {
        return {
          domain: company.domain,
          provider: 'greenhouse',
          slug: greenhouse[1].toLowerCase(),
          checkedAt,
          evidence: `greenhouse board link found on ${url}`
        }
      }
      const lever = html.match(/jobs\.(?:eu\.)?lever\.co\/([a-z0-9_-]+)/i)
      if (lever) {
        return {
          domain: company.domain,
          provider: 'lever',
          slug: lever[1].toLowerCase(),
          checkedAt,
          evidence: `lever board link found on ${url}`
        }
      }
    }
  }

  // Nothing answered, so there is no evidence either way. Leaving this at
  // unknown costs one retry next run. Recording "none" would be a guess that
  // never gets revisited, which is how a network outage silently deletes the
  // strongest signal in the system.
  if (!gotAnAnswer) {
    failures.push(
      failure('ats', `discovery for ${company.name}`, `no source answered, last error was ${lastError}`, {
        domain: company.domain
      })
    )
    return {
      domain: company.domain,
      provider: 'unknown',
      slug: null,
      checkedAt,
      evidence: `discovery inconclusive, nothing answered. Last error was ${lastError}. Will retry.`
    }
  }

  return {
    domain: company.domain,
    provider: 'none',
    slug: null,
    checkedAt,
    evidence: 'no greenhouse or lever board found by candidate slug or careers page'
  }
}

export async function collect({
  watchlist,
  observedAt,
  previous = {},
  discover = true
}) {
  const failures = []
  const signals = []
  const discoveries = []
  const boards = {}

  let resolved = 0
  let skippedNoAts = 0

  for (const company of watchlist.companies) {
    const ats = company.ats || { provider: 'unknown', slug: null }

    let provider = ats.provider
    let slug = ats.slug

    if (provider === 'unknown' && discover) {
      const discovery = await discoverAts(company, failures)
      discoveries.push(discovery)
      provider = discovery.provider
      slug = discovery.slug
    }

    if (provider === 'none' || provider === 'unknown' || !slug) {
      skippedNoAts += 1
      continue
    }

    const fetched =
      provider === 'greenhouse'
        ? await fetchGreenhouse(slug, failures)
        : await fetchLever(slug, failures)

    if (fetched.outcome !== 'ok') {
      // A known slug that now 404s is worth reporting: the company either
      // changed provider or closed the board.
      if (fetched.outcome === 'miss') {
        failures.push(
          failure(provider, `board ${slug}`, 'known slug returned 404, the board may have moved', {
            company: company.name
          })
        )
      }
      continue
    }
    const board = fetched.board
    resolved += 1

    const key = normaliseDomain(company.domain) || company.name
    boards[key] = {
      provider: board.provider,
      slug,
      total_open_roles: board.roles.length,
      role_ids: board.roles.map((role) => role.id).filter(Boolean)
    }

    const previousBoard = previous[key] || null
    const previousIds = new Set(previousBoard ? previousBoard.role_ids || [] : [])
    const firstSighting = previousBoard === null

    for (const role of board.roles) {
      const labels = matchTitle(role.title)
      if (!labels) continue

      // A role that was already there last run is not a signal. On the very
      // first run there is nothing to diff against, so every matching role is
      // reported once and the evidence says so plainly.
      const isNew = !previousIds.has(role.id)
      if (!isNew) continue

      signals.push(
        toSignal({
          company: company.name,
          domain: company.domain,
          trigger: 'people_hire',
          source: board.provider,
          sourceUrl: role.url,
          eventDate: role.postedAt,
          evidence: firstSighting
            ? `Open role "${role.title}" matching ${labels.join(' and ')}. First run for this board, so this is a current opening rather than a confirmed new one.`
            : `New role "${role.title}" matching ${labels.join(' and ')} appeared since the previous run.`,
          eventKey: `${slug}:${role.id}`,
          watchlistEntry: company,
          strength: firstSighting ? 'medium' : 'strong',
          observedAt
        })
      )
    }

    // Team growth. Only meaningful with a previous run to compare against.
    if (previousBoard && typeof previousBoard.total_open_roles === 'number') {
      const before = previousBoard.total_open_roles
      const after = board.roles.length
      const jumped = after - before >= GROWTH_ABSOLUTE && after >= before * GROWTH_RATIO
      if (jumped) {
        signals.push(
          toSignal({
            company: company.name,
            domain: company.domain,
            trigger: 'team_growth',
            source: board.provider,
            sourceUrl: board.url,
            eventDate: observedAt.slice(0, 10),
            evidence: `Open roles went from ${before} to ${after} since the previous run.`,
            eventKey: `${slug}:growth:${observedAt.slice(0, 10)}`,
            watchlistEntry: company,
            observedAt
          })
        )
      }
    }
  }

  return {
    source: 'ats',
    signals,
    discovered: [],
    failures,
    discoveries,
    boards,
    stats: {
      companies_polled: watchlist.companies.length,
      boards_resolved: resolved,
      skipped_no_ats: skippedNoAts,
      people_hire_signals: signals.filter((signal) => signal.trigger === 'people_hire').length,
      team_growth_signals: signals.filter((signal) => signal.trigger === 'team_growth').length
    }
  }
}
