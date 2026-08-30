#!/usr/bin/env node
//
// corp-signals.mjs
//
// Corporate Signal Watcher, Phases 0 and 1.
//
// Collects public trigger events for the corporate lane and writes them to a
// JSON dump and an HTML report. It does not score, it does not rank, and it
// does not write to the CRM. Phase 1 produces files and nothing else.
//
//   node scripts/corp-signals.mjs --plan                 zero calls, projects the run
//   node scripts/corp-signals.mjs --run                  collect, dump, report
//   node scripts/corp-signals.mjs --run --source edgar   one collector
//   node scripts/corp-signals.mjs --probe                record real source shapes
//   node scripts/corp-signals.mjs --render <json>        rebuild report, zero calls
//
// Environment:
//   CORP_SIGNALS_CONTACT   contact address for the User-Agent. SEC requires a
//                          descriptive agent with a contact or it returns 403.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadWatchlist, buildIndex, applySlugDiscoveries } from './corp-signals/watchlist.mjs'
import { hasContactAddress, userAgent, request } from './corp-signals/http.mjs'
import * as edgar from './corp-signals/edgar.mjs'
import * as ats from './corp-signals/ats.mjs'
import * as news from './corp-signals/news.mjs'
import { QUERY_PATTERNS } from './corp-signals/news.mjs'
import { TARGET_COUNTRIES, TARGET_VERTICALS, HEADCOUNT_MIN, HEADCOUNT_MAX } from './corp-signals/normalize.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WATCHLIST_PATH = join(ROOT, 'data', 'corp-watchlist.json')
const REPORT_DIR = join(ROOT, 'reports')

const ALL_SOURCES = ['edgar', 'ats', 'news']

function parseArgs(argv) {
  const args = {
    plan: false,
    run: false,
    probe: false,
    render: null,
    sources: ALL_SOURCES,
    newsLimit: Infinity,
    discover: true
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--plan') args.plan = true
    else if (arg === '--run') args.run = true
    else if (arg === '--probe') args.probe = true
    else if (arg === '--render') args.render = argv[++i]
    else if (arg === '--source') args.sources = [argv[++i]]
    else if (arg === '--news-limit') args.newsLimit = Number(argv[++i])
    else if (arg === '--no-discover') args.discover = false
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`unknown argument ${arg}`)
  }
  return args
}

function usage() {
  return [
    'Corporate Signal Watcher, Phases 0 and 1',
    '',
    '  --plan                 zero external calls, projects the run and its cost',
    '  --run                  collect, write the dump and the report',
    '  --source <name>        one of edgar, ats, news',
    '  --probe                hit each source once and record its real shape',
    '  --render <json>        rebuild the report from a saved dump, zero calls',
    '  --news-limit <n>       cap news queries for this run',
    '  --no-discover          skip ATS slug discovery, poll known slugs only',
    ''
  ].join('\n')
}

function stamp(date) {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

function findPreviousDump() {
  if (!existsSync(REPORT_DIR)) return null
  const dumps = readdirSync(REPORT_DIR)
    .filter(
      (name) =>
        name.startsWith('corp-signals-') &&
        name.endsWith('.data.json') &&
        // Probe dumps share the prefix but carry no collector state, so they
        // are not a previous run to diff against.
        !name.startsWith('corp-signals-probe-')
    )
    .sort()
  if (dumps.length === 0) return null
  try {
    const dump = JSON.parse(readFileSync(join(REPORT_DIR, dumps[dumps.length - 1]), 'utf8'))
    return dump && dump.state ? dump : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- plan

function plan(watchlist) {
  const companies = watchlist.companies
  const withKnownAts = companies.filter((c) => c.ats && c.ats.slug && c.ats.provider !== 'none' && c.ats.provider !== 'unknown')
  const unknownAts = companies.filter((c) => !c.ats || c.ats.provider === 'unknown')
  const noAts = companies.filter((c) => c.ats && c.ats.provider === 'none')
  const nullHeadcount = companies.filter((c) => c.headcount_band === null)

  const newsQueries = companies.length * QUERY_PATTERNS.length
  const edgarRequests = 22 + 40
  const atsRequests = withKnownAts.length + unknownAts.length * 3

  const lines = []
  lines.push('PLAN. No external calls were made.')
  lines.push('')
  lines.push(`Watchlist: ${companies.length} companies from ${WATCHLIST_PATH}`)
  lines.push(`  headcount known : ${companies.length - nullHeadcount.length}`)
  lines.push(`  headcount null  : ${nullHeadcount.length}  (the Daniela queue, gates to unknown)`)
  lines.push(`  ATS slug known  : ${withKnownAts.length}`)
  lines.push(`  ATS unknown     : ${unknownAts.length}  (discovery will be attempted once each)`)
  lines.push(`  ATS none        : ${noAts.length}  (will not be retried)`)
  lines.push('')
  lines.push('Projected requests:')
  lines.push(`  edgar : about ${edgarRequests}  (index or search, plus capped filing detail fetches)`)
  lines.push(`  ats   : about ${atsRequests}  (${withKnownAts.length} known boards, ${unknownAts.length} discovery attempts at up to 3 each)`)
  lines.push(`  news  : ${newsQueries}  (${companies.length} companies times ${QUERY_PATTERNS.length} query patterns)`)
  lines.push(`  total : about ${edgarRequests + atsRequests + newsQueries}`)
  lines.push('')
  lines.push('Projected cost: 0.00 USD. All four sources are keyless and free.')
  lines.push('The cost of this run is wall clock time and the goodwill of the')
  lines.push('rate limits, not money.')
  lines.push('')
  lines.push('Projected elapsed time:')
  lines.push(`  news is the long pole at about ${Math.round((newsQueries * 1.2) / 60)} minutes of polite serial polling.`)
  lines.push('  Use --news-limit to cap it while testing.')
  lines.push('')
  lines.push('Gate that will be applied:')
  lines.push(`  headcount band overlapping ${HEADCOUNT_MIN} to ${HEADCOUNT_MAX}`)
  lines.push(`  country in ${TARGET_COUNTRIES.join(', ')}`)
  lines.push(`  vertical in ${TARGET_VERTICALS.join(', ')}`)
  lines.push('')
  if (!hasContactAddress()) {
    lines.push('WARNING: CORP_SIGNALS_CONTACT is not set. SEC returns 403 without a')
    lines.push('contact address in the User-Agent, so the edgar collector would fail.')
    lines.push(`Current User-Agent would be: ${userAgent()}`)
    lines.push('')
  }
  lines.push('This run writes files only. No CRM write, no outreach_add, no')
  lines.push('set_contact_fields, no scoring.')
  return lines.join('\n')
}

// ---------------------------------------------------------------- probe

async function probe(sources) {
  const results = []

  const probes = {
    edgar: [
      {
        name: 'EDGAR full text search',
        url: 'https://efts.sec.gov/LATEST/search-index?q=%22&forms=D&startdt=2026-08-01&enddt=2026-08-30'
      },
      {
        name: 'EDGAR daily index',
        url: 'https://www.sec.gov/Archives/edgar/daily-index/2026/QTR3/form.20260828.idx'
      }
    ],
    ats: [
      { name: 'Greenhouse board', url: 'https://boards-api.greenhouse.io/v1/boards/vanta/jobs' },
      { name: 'Greenhouse miss', url: 'https://boards-api.greenhouse.io/v1/boards/definitelynotarealboard/jobs' },
      { name: 'Lever board', url: 'https://api.lever.co/v0/postings/leapsome?mode=json' },
      { name: 'Lever miss', url: 'https://api.lever.co/v0/postings/definitelynotarealboard?mode=json' }
    ],
    news: [
      {
        name: 'Google News RSS',
        url:
          'https://news.google.com/rss/search?q=' +
          encodeURIComponent('"Vanta" (CEO OR COO) (appoints OR names OR hires)') +
          '&hl=en-US&gl=US&ceid=US:en'
      }
    ]
  }

  for (const source of sources) {
    for (const target of probes[source] || []) {
      const result = await request(target.url, { accept: '*/*', retries: 1 })
      const body = result.body === null ? '' : String(result.body)
      let shape = null
      if (result.ok || body) {
        try {
          const json = JSON.parse(body)
          shape = {
            kind: Array.isArray(json) ? 'array' : 'object',
            length: Array.isArray(json) ? json.length : undefined,
            topLevelKeys: Array.isArray(json)
              ? Object.keys(json[0] || {})
              : Object.keys(json || {}),
            firstRecordKeys: Array.isArray(json)
              ? Object.keys(json[0] || {})
              : Object.keys((json.jobs && json.jobs[0]) || (json.hits && json.hits.hits && json.hits.hits[0]) || {})
          }
        } catch {
          shape = { kind: 'text', firstLines: body.split('\n').slice(0, 6) }
        }
      }
      results.push({
        source,
        name: target.name,
        url: target.url,
        status: result.status,
        ok: result.ok,
        reason: result.reason || null,
        bytes: body.length,
        shape,
        snippet: body.slice(0, 500)
      })
      console.log(`[probe] ${target.name}: status ${result.status}, ${body.length} bytes${result.reason ? `, ${result.reason}` : ''}`)
      if (shape) console.log(`         shape: ${JSON.stringify(shape).slice(0, 400)}`)
    }
  }

  mkdirSync(REPORT_DIR, { recursive: true })
  const path = join(REPORT_DIR, `corp-signals-probe-${stamp(new Date())}.data.json`)
  writeFileSync(path, JSON.stringify({ probed_at: new Date().toISOString(), user_agent: userAgent(), results }, null, 2) + '\n')
  console.log(`\nProbe dump written to ${path}`)
  console.log('Paste these shapes into the collector headers and replace the candidate path lists.')
  return results
}

// ---------------------------------------------------------------- run

async function run(args) {
  const startedAt = Date.now()
  const observedAt = new Date().toISOString()
  const watchlist = loadWatchlist(WATCHLIST_PATH)
  const index = buildIndex(watchlist.companies)
  const previous = findPreviousDump()

  const results = []
  const warnings = []

  if (args.sources.includes('edgar')) {
    if (!hasContactAddress()) {
      warnings.push('CORP_SIGNALS_CONTACT is not set. SEC may return 403 for every EDGAR request.')
    }
    console.log('[edgar] collecting')
    results.push(await edgar.collect({ index, observedAt }))
  }

  if (args.sources.includes('ats')) {
    console.log('[ats] collecting')
    const result = await ats.collect({
      watchlist,
      observedAt,
      previous: previous && previous.state ? previous.state.ats_boards || {} : {},
      discover: args.discover
    })
    // The one permitted mutation of the watchlist, logged in full.
    const mutations = applySlugDiscoveries(watchlist, result.discoveries || [])
    result.watchlist_mutations = mutations
    for (const mutation of mutations) {
      console.log(
        `[ats] watchlist updated: ${mutation.company} ats ${mutation.before.provider}/${mutation.before.slug} to ${mutation.after.provider}/${mutation.after.slug} (${mutation.evidence})`
      )
    }
    results.push(result)
  }

  if (args.sources.includes('news')) {
    console.log('[news] collecting')
    results.push(
      await news.collect({
        watchlist,
        observedAt,
        previous: previous && previous.state ? previous.state.news || {} : {},
        maxQueries: args.newsLimit
      })
    )
  }

  const signals = results.flatMap((result) => result.signals)
  const discovered = results.flatMap((result) => result.discovered)
  const failures = results.flatMap((result) => result.failures)

  const dump = {
    run: {
      started_at: observedAt,
      finished_at: new Date().toISOString(),
      elapsed_ms: Date.now() - startedAt,
      sources: args.sources,
      user_agent: userAgent(),
      watchlist_count: watchlist.companies.length,
      warnings
    },
    stats: Object.fromEntries(results.map((result) => [result.source, result.stats])),
    signals,
    discovered,
    failures,
    watchlist_mutations: results.flatMap((result) => result.watchlist_mutations || []),
    state: {
      ats_boards: (results.find((result) => result.source === 'ats') || {}).boards || {},
      news: (results.find((result) => result.source === 'news') || {}).state || {}
    }
  }

  mkdirSync(REPORT_DIR, { recursive: true })
  const base = `corp-signals-${stamp(new Date())}`
  const dumpPath = join(REPORT_DIR, `${base}.data.json`)
  const reportPath = join(REPORT_DIR, `${base}.html`)
  writeFileSync(dumpPath, JSON.stringify(dump, null, 2) + '\n')
  writeFileSync(reportPath, renderReport(dump))

  console.log(summarise(dump))
  console.log(`\nDump   : ${dumpPath}`)
  console.log(`Report : ${reportPath}`)
  return dump
}

function summarise(dump) {
  const lines = ['', 'RUN SUMMARY']
  lines.push(`  elapsed        : ${(dump.run.elapsed_ms / 1000).toFixed(1)}s`)
  lines.push(`  sources        : ${dump.run.sources.join(', ')}`)
  lines.push(`  signals        : ${dump.signals.length}`)
  const byGate = (gate) => dump.signals.filter((signal) => signal.icp_gate === gate).length
  lines.push(`    gate pass    : ${byGate('pass')}`)
  lines.push(`    gate unknown : ${byGate('unknown')}  (needs a headcount)`)
  lines.push(`    gate fail    : ${byGate('fail')}`)
  lines.push(`  discovered     : ${dump.discovered.length}`)
  lines.push(`  failures       : ${dump.failures.length}`)
  for (const [source, stats] of Object.entries(dump.stats)) {
    lines.push(`  [${source}] ${JSON.stringify(stats)}`)
  }
  for (const warning of dump.run.warnings) lines.push(`  WARNING: ${warning}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------- report

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function signalRow(signal) {
  const link = signal.source_url
    ? `<a href="${escapeHtml(signal.source_url)}">source</a>`
    : 'no link'
  const stale = signal.stale ? ' <span class="stale">stale</span>' : ''
  return `<tr>
    <td><strong>${escapeHtml(signal.company)}</strong><br><span class="muted">${escapeHtml(signal.domain || 'no domain')}</span></td>
    <td>${escapeHtml(signal.trigger)}<br><span class="muted">${escapeHtml(signal.trigger_strength)}</span></td>
    <td>${escapeHtml(signal.event_date || 'no date')}${stale}</td>
    <td>${escapeHtml(signal.evidence)}</td>
    <td>${escapeHtml(signal.headcount_band || 'null')}</td>
    <td>${escapeHtml(signal.source)} ${link}</td>
  </tr>`
}

function groupByTrigger(signals) {
  const groups = new Map()
  for (const signal of signals) {
    if (!groups.has(signal.trigger)) groups.set(signal.trigger, [])
    groups.get(signal.trigger).push(signal)
  }
  for (const list of groups.values()) {
    list.sort((a, b) => String(b.event_date || '').localeCompare(String(a.event_date || '')))
  }
  return groups
}

export function renderReport(dump) {
  const passing = dump.signals.filter((signal) => signal.icp_gate === 'pass')
  const unknown = dump.signals.filter((signal) => signal.icp_gate === 'unknown')
  const failed = dump.signals.filter((signal) => signal.icp_gate === 'fail')

  const groups = groupByTrigger(passing)

  const statsRows = Object.entries(dump.stats)
    .map(([source, stats]) => `<tr><td>${escapeHtml(source)}</td><td><code>${escapeHtml(JSON.stringify(stats))}</code></td></tr>`)
    .join('')

  const passingHtml =
    passing.length === 0
      ? '<p class="muted">No signal passed the mechanical gate on this run. With every seed headcount null, that is the expected result until the queue in section 3 is worked.</p>'
      : [...groups.entries()]
          .map(
            ([trigger, list]) => `<h3>${escapeHtml(trigger)} (${list.length})</h3>
        <table><thead><tr><th>Company</th><th>Trigger</th><th>Event date</th><th>Evidence</th><th>Headcount</th><th>Source</th></tr></thead>
        <tbody>${list.map(signalRow).join('')}</tbody></table>`
          )
          .join('')

  const unknownHtml =
    unknown.length === 0
      ? '<p class="muted">Empty.</p>'
      : `<table><thead><tr><th>Company</th><th>Trigger</th><th>Event date</th><th>Evidence</th><th>Headcount</th><th>Source</th></tr></thead>
       <tbody>${unknown.map(signalRow).join('')}</tbody></table>`

  const discoveredHtml =
    dump.discovered.length === 0
      ? '<p class="muted">Empty.</p>'
      : `<table><thead><tr><th>Company</th><th>Source</th><th>Event date</th><th>Evidence</th></tr></thead><tbody>${dump.discovered
          .map(
            (item) => `<tr><td><strong>${escapeHtml(item.company)}</strong></td><td>${escapeHtml(item.source)}</td><td>${escapeHtml(item.event_date || 'no date')}</td><td>${escapeHtml(item.evidence)}${item.source_url ? ` <a href="${escapeHtml(item.source_url)}">source</a>` : ''}</td></tr>`
          )
          .join('')}</tbody></table>`

  const failuresHtml =
    dump.failures.length === 0
      ? '<p class="muted">No failures on this run.</p>'
      : `<table><thead><tr><th>Source</th><th>What</th><th>Reason</th></tr></thead><tbody>${dump.failures
          .map(
            (item) => `<tr><td>${escapeHtml(item.source)}</td><td>${escapeHtml(item.what)}</td><td>${escapeHtml(item.reason)}${item.url ? `<br><span class="muted">${escapeHtml(item.url)}</span>` : ''}</td></tr>`
          )
          .join('')}</tbody></table>`

  const mutationsHtml =
    dump.watchlist_mutations.length === 0
      ? '<p class="muted">The watchlist was not modified on this run.</p>'
      : `<table><thead><tr><th>Company</th><th>Before</th><th>After</th><th>Evidence</th></tr></thead><tbody>${dump.watchlist_mutations
          .map(
            (item) => `<tr><td>${escapeHtml(item.company)}</td><td><code>${escapeHtml(item.before.provider)}/${escapeHtml(item.before.slug)}</code></td><td><code>${escapeHtml(item.after.provider)}/${escapeHtml(item.after.slug)}</code></td><td>${escapeHtml(item.evidence)}</td></tr>`
          )
          .join('')}</tbody></table>`

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Corporate Signal Watcher</title>
<style>
  :root { color-scheme: light; }
  body { font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         margin: 0; padding: 32px; background: #faf9f7; color: #1c1b19; }
  .wrap { max-width: 1100px; margin: 0 auto; }
  h1 { font-size: 26px; margin: 0 0 4px; }
  h2 { font-size: 19px; margin: 36px 0 10px; padding-top: 14px; border-top: 1px solid #e2ded7; }
  h3 { font-size: 15px; margin: 20px 0 8px; text-transform: capitalize; }
  .muted { color: #7a746b; }
  .cards { display: flex; flex-wrap: wrap; gap: 12px; margin: 16px 0; }
  .card { background: #fff; border: 1px solid #e2ded7; border-radius: 8px; padding: 12px 16px; min-width: 120px; }
  .card b { display: block; font-size: 22px; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; background: #fff;
          border: 1px solid #e2ded7; border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid #efece7; vertical-align: top; font-size: 13px; }
  th { background: #f4f1ec; font-weight: 600; }
  tr:last-child td { border-bottom: none; }
  code { font-size: 12px; background: #f4f1ec; padding: 1px 5px; border-radius: 4px; }
  .stale { background: #f6e7c8; padding: 1px 6px; border-radius: 4px; font-size: 11px; }
  .note { background: #fff; border-left: 3px solid #c9a227; padding: 12px 16px; margin: 16px 0; border-radius: 0 6px 6px 0; }
  a { color: #2f6f4f; }
</style></head><body><div class="wrap">

<h1>Corporate Signal Watcher</h1>
<p class="muted">Run started ${escapeHtml(dump.run.started_at)}, finished ${escapeHtml(dump.run.finished_at)}.
Phase 1 output. Nothing here is scored and nothing here was written to the CRM.</p>

${dump.run.warnings.map((warning) => `<div class="note"><strong>Warning.</strong> ${escapeHtml(warning)}</div>`).join('')}

<h2>1. Run summary</h2>
<div class="cards">
  <div class="card"><b>${dump.signals.length}</b><span class="muted">signals</span></div>
  <div class="card"><b>${passing.length}</b><span class="muted">gate pass</span></div>
  <div class="card"><b>${unknown.length}</b><span class="muted">gate unknown</span></div>
  <div class="card"><b>${failed.length}</b><span class="muted">gate fail</span></div>
  <div class="card"><b>${dump.discovered.length}</b><span class="muted">discovered</span></div>
  <div class="card"><b>${dump.failures.length}</b><span class="muted">failures</span></div>
  <div class="card"><b>${(dump.run.elapsed_ms / 1000).toFixed(1)}s</b><span class="muted">elapsed</span></div>
</div>
<table><thead><tr><th>Source</th><th>Counts as collected</th></tr></thead><tbody>${statsRows}</tbody></table>
<p class="muted">Sources hit: ${escapeHtml(dump.run.sources.join(', '))}. Watchlist size ${dump.run.watchlist_count}.
User-Agent sent: <code>${escapeHtml(dump.run.user_agent)}</code></p>

<h2>2. Signals passing the mechanical ICP gate</h2>
<p class="muted">Newest first, grouped by trigger. The gate is mechanical only: headcount band in range,
country in the target set, vertical in the target set. It is not a judgement about fit.</p>
${passingHtml}

<h2>3. Needs a headcount, the Daniela queue (${unknown.length})</h2>
<p class="muted">Every one of these is a real signal from a real source that cannot be gated because the
company has no sourced headcount. Find the band, cite where it came from, and it moves into section 2 on
the next run. A guessed number would move it there too, and would corrupt the list.</p>
${unknownHtml}

<h2>4. Newly discovered companies not on the watchlist (${dump.discovered.length})</h2>
<p class="muted">Issuers and entities the collectors saw that are not on the watchlist. Not dropped,
not added automatically. These are candidates for review.</p>
${discoveredHtml}

<h2>5. Failures and skips</h2>
${failuresHtml}

<h2>6. Watchlist mutations</h2>
<p class="muted">The only write this system performs is the ATS slug discovery step. Every change it made
is listed here.</p>
${mutationsHtml}

</div></body></html>
`
}

// ---------------------------------------------------------------- main

async function main() {
  const args = parseArgs(process.argv.slice(2))

  if (args.help || (!args.plan && !args.run && !args.probe && !args.render)) {
    console.log(usage())
    return
  }

  if (args.render) {
    const dump = JSON.parse(readFileSync(args.render, 'utf8'))
    const out = args.render.replace(/\.data\.json$/, '') + '.html'
    writeFileSync(out, renderReport(dump))
    console.log(`Rendered ${out} from ${args.render}. Zero external calls.`)
    return
  }

  if (args.plan) {
    console.log(plan(loadWatchlist(WATCHLIST_PATH)))
    return
  }

  if (args.probe) {
    await probe(args.sources)
    return
  }

  if (args.run) await run(args)
}

main().catch((error) => {
  console.error(`corp-signals failed: ${error.message}`)
  process.exitCode = 1
})
