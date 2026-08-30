// edgar.mjs
//
// Collector: SEC Form D filings, which is the funding signal.
//
// Form D is what a US private company files for an exempt securities offering.
// Free, structured, keyless, and a genuine funding event rather than a rumour.
//
// SHAPE PROBE STATUS: NOT VERIFIED IN THIS ENVIRONMENT.
//
// The spec asks for a hand probe of each source before any collector is
// written, and it is right to. That probe could not be run here: outbound
// network access in this build environment is restricted to package registries
// and GitHub, so efts.sec.gov and www.sec.gov are both unreachable. Rather than
// write down a shape as if it had been observed, the field paths below are
// declared as candidate lists and any response that matches none of them is
// reported as a shape mismatch failure instead of silently producing empty or
// half filled records.
//
// Run this before trusting a single number out of this collector:
//
//   node scripts/corp-signals.mjs --probe --source edgar
//
// That prints the real response shape from both paths below and writes it to
// the probe dump. Paste the result into this header, replace the candidate
// lists with the one true path, and delete this notice.
//
// TWO PATHS, tried in order, because the enumeration path is the risky one:
//
//   Path A, full text search:
//     https://efts.sec.gov/LATEST/search-index?q=&forms=D&startdt=...&enddt=...
//     Expected to be elasticsearch shaped, hits.hits[]._source. Whether an
//     empty q is accepted alongside a forms filter is exactly the thing that
//     needs probing. If it is rejected, path A fails and path B carries the run.
//
//   Path B, daily index:
//     https://www.sec.gov/Archives/edgar/daily-index/{year}/QTR{q}/form.{yyyymmdd}.idx
//     A plain text table of every filing that day, one row per filing, which is
//     a much older and much more stable interface than the search backend.
//     Slower, one request per business day, but it does not depend on a JSON
//     shape holding still.
//
// Rate limit: SEC asks for no more than 10 requests per second and requires a
// descriptive User-Agent with a contact address or it returns 403. Both are
// handled in http.mjs, and the orchestrator refuses to run EDGAR without
// CORP_SIGNALS_CONTACT set.

import { request, requestJson, pick, failure } from './http.mjs'
import { matchCompany } from './watchlist.mjs'
import { toSignal, toDiscovered } from './normalize.mjs'

const SEC_MIN_INTERVAL_MS = 120 // stays comfortably under 10 requests per second
const DEFAULT_WINDOW_DAYS = 30
const DEFAULT_DETAIL_LIMIT = 40

function ymd(date) {
  return date.toISOString().slice(0, 10)
}

function quarterOf(date) {
  return Math.floor(date.getUTCMonth() / 3) + 1
}

function businessDaysBack(days, from) {
  const out = []
  const cursor = new Date(from)
  for (let i = 0; i < days; i += 1) {
    const day = cursor.getUTCDay()
    if (day !== 0 && day !== 6) out.push(new Date(cursor))
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return out
}

// Path A. Returns { hits, failures, usable }.
async function fullTextSearch({ startDate, endDate, failures }) {
  const url =
    'https://efts.sec.gov/LATEST/search-index?q=%22&forms=D' +
    `&startdt=${startDate}&enddt=${endDate}`

  const result = await requestJson(url, { minIntervalMs: SEC_MIN_INTERVAL_MS })
  if (!result.ok) {
    failures.push(
      failure('edgar', 'full text search', result.reason, { url, snippet: result.snippet })
    )
    return { hits: [], usable: false }
  }

  const rawHits = pick(result.json, ['hits.hits', 'hits'])
  if (!Array.isArray(rawHits)) {
    failures.push(
      failure('edgar', 'full text search', 'shape mismatch, no hits array at any known path', {
        url,
        topLevelKeys: Object.keys(result.json || {}).join(', ')
      })
    )
    return { hits: [], usable: false }
  }

  const hits = []
  for (const hit of rawHits) {
    const source = hit._source || hit
    const names = pick(source, ['display_names', 'displayNames', 'entity'])
    const name = Array.isArray(names) ? names[0] : names
    const fileDate = pick(source, ['file_date', 'filedAt', 'fileDate'])
    const cik = pick(source, ['ciks.0', 'cik', 'ciks'])
    const accession = pick(hit, ['_id']) || pick(source, ['adsh', 'accessionNo'])
    if (!name || !fileDate) {
      failures.push(
        failure('edgar', 'full text search hit', 'shape mismatch, hit had no name or file date', {
          keys: Object.keys(source || {}).join(', ')
        })
      )
      continue
    }
    hits.push({
      // The FTS display name usually carries a trailing CIK in parentheses.
      issuer: String(name).replace(/\s*\(CIK\s*\d+\)\s*$/i, '').trim(),
      cik: Array.isArray(cik) ? String(cik[0]) : cik ? String(cik) : null,
      fileDate: String(fileDate).slice(0, 10),
      accession: accession ? String(accession).split(':')[0] : null,
      path: 'full_text_search'
    })
  }
  return { hits, usable: true }
}

// Path B. One request per business day in the window.
async function dailyIndex({ windowDays, now, failures }) {
  const hits = []
  let anyDayWorked = false

  for (const day of businessDaysBack(windowDays, now)) {
    const stamp = ymd(day).replace(/-/g, '')
    const url =
      `https://www.sec.gov/Archives/edgar/daily-index/${day.getUTCFullYear()}` +
      `/QTR${quarterOf(day)}/form.${stamp}.idx`

    const result = await request(url, {
      accept: 'text/plain',
      minIntervalMs: SEC_MIN_INTERVAL_MS
    })
    if (!result.ok) {
      // A missing day is normal: holidays have no index file at all.
      if (result.status !== 404) {
        failures.push(failure('edgar', `daily index ${ymd(day)}`, result.reason, { url }))
      }
      continue
    }

    anyDayWorked = true
    for (const line of String(result.body).split('\n')) {
      if (!/^D\s{2,}/.test(line)) continue
      const columns = line.split(/\s{2,}/).map((column) => column.trim()).filter(Boolean)
      if (columns.length < 4) continue
      const [formType, issuer, cik, filedAt, fileName] = columns
      if (formType !== 'D') continue
      hits.push({
        issuer,
        cik: cik ? String(Number(cik)) : null,
        fileDate: filedAt,
        accession: fileName ? fileName.split('/').pop().replace(/\.txt$/, '') : null,
        path: 'daily_index'
      })
    }
  }

  if (!anyDayWorked) {
    failures.push(
      failure('edgar', 'daily index', 'no business day in the window returned an index file')
    )
  }
  return { hits, usable: anyDayWorked }
}

// Pulls amount sold and related persons from the filing itself.
// Best effort: a filing without a readable primary_doc is still a funding
// signal, it just carries less detail.
async function fetchFilingDetail(hit, failures) {
  if (!hit.cik || !hit.accession) return null
  const bare = hit.accession.replace(/-/g, '')
  const url = `https://www.sec.gov/Archives/edgar/data/${hit.cik}/${bare}/primary_doc.xml`
  const result = await request(url, { accept: 'application/xml', minIntervalMs: SEC_MIN_INTERVAL_MS })
  if (!result.ok) {
    if (result.status !== 404) {
      failures.push(failure('edgar', `filing detail ${hit.accession}`, result.reason, { url }))
    }
    return null
  }

  const xml = String(result.body)
  const totalAmountSold = xml.match(/<totalAmountSold>([^<]*)<\/totalAmountSold>/)
  const stateOfIncorporation = xml.match(/<stateOrCountryDescription>([^<]*)<\/stateOrCountryDescription>/)
  const relatedPersons = [...xml.matchAll(/<firstName>([^<]*)<\/firstName>\s*<middleName>[^<]*<\/middleName>\s*<lastName>([^<]*)<\/lastName>/g)]
    .map((match) => `${match[1]} ${match[2]}`.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

  return {
    url,
    totalAmountSold: totalAmountSold ? totalAmountSold[1].trim() : null,
    state: stateOfIncorporation ? stateOfIncorporation[1].trim() : null,
    relatedPersons: [...new Set(relatedPersons)].slice(0, 8)
  }
}

function filingUrl(hit) {
  if (!hit.cik || !hit.accession) return 'https://www.sec.gov/cgi-bin/srqsb?text=form-type%3DD'
  const bare = hit.accession.replace(/-/g, '')
  return `https://www.sec.gov/Archives/edgar/data/${hit.cik}/${bare}/`
}

export async function collect({ index, observedAt, windowDays = DEFAULT_WINDOW_DAYS, detailLimit = DEFAULT_DETAIL_LIMIT, now = new Date() }) {
  const failures = []
  const signals = []
  const discovered = []

  const endDate = ymd(now)
  const startDate = ymd(new Date(now.getTime() - windowDays * 86400000))

  const primary = await fullTextSearch({ startDate, endDate, failures })
  let hits = primary.hits
  // Only claim a path worked if it actually answered. A run where both paths
  // failed reports none, so an empty result is never mistaken for a quiet month.
  let pathUsed = primary.usable ? 'full_text_search' : 'none'

  if (!primary.usable || hits.length === 0) {
    const fallback = await dailyIndex({ windowDays, now, failures })
    if (fallback.usable) {
      hits = fallback.hits
      pathUsed = 'daily_index'
    }
  }

  // Deduplicate by accession, since both paths can see the same filing.
  const seen = new Set()
  const unique = hits.filter((hit) => {
    const key = hit.accession || `${hit.issuer}:${hit.fileDate}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  // Matched companies get their filing detail fetched first. The cap exists so
  // a busy filing month cannot turn into a thousand requests.
  const matched = []
  const unmatched = []
  for (const hit of unique) {
    const match = matchCompany(index, { name: hit.issuer, domain: null })
    if (match) matched.push({ hit, match })
    else unmatched.push(hit)
  }

  let detailBudget = detailLimit
  for (const { hit, match } of matched) {
    const detail = detailBudget > 0 ? await fetchFilingDetail(hit, failures) : null
    if (detail) detailBudget -= 1

    const amount = detail && detail.totalAmountSold ? detail.totalAmountSold : null
    const people = detail && detail.relatedPersons.length > 0 ? detail.relatedPersons.join(', ') : null
    const evidence = [
      `Form D filed ${hit.fileDate} by ${hit.issuer}`,
      amount ? `total amount sold ${amount}` : null,
      people ? `related persons ${people}` : null
    ]
      .filter(Boolean)
      .join(', ')

    signals.push(
      toSignal({
        company: match.entry.name,
        domain: match.entry.domain,
        trigger: 'funding',
        source: 'edgar',
        sourceUrl: detail ? detail.url : filingUrl(hit),
        eventDate: hit.fileDate,
        evidence,
        eventKey: hit.accession || `${hit.issuer}:${hit.fileDate}`,
        watchlistEntry: match.entry,
        observedAt
      })
    )
  }

  for (const hit of unmatched) {
    discovered.push(
      toDiscovered({
        company: hit.issuer,
        source: 'edgar',
        sourceUrl: filingUrl(hit),
        eventDate: hit.fileDate,
        evidence: `Form D filed ${hit.fileDate} by ${hit.issuer}, not on the watchlist`,
        observedAt,
        detail: { cik: hit.cik, accession: hit.accession, path: hit.path }
      })
    )
  }

  return {
    source: 'edgar',
    signals,
    discovered,
    failures,
    stats: {
      path_used: pathUsed,
      window_days: windowDays,
      filings_seen: unique.length,
      matched: matched.length,
      unmatched: unmatched.length,
      // Stated plainly rather than papered over: Form D is a US filing, so this
      // collector cannot see funding for the non US companies on the watchlist.
      limitation: 'US only. Form D does not exist outside the United States.'
    }
  }
}
