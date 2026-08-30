// news.mjs
//
// Collector: Google News RSS, which is the leadership change signal, the
// remote shift signal, and the partial milestone signal.
//
// SHAPE PROBE STATUS: NOT VERIFIED IN THIS ENVIRONMENT.
//
// Outbound access in this build environment is restricted to package registries
// and GitHub, so news.google.com is unreachable and the hand probe the spec
// asks for could not be run. Run this before trusting the output:
//
//   node scripts/corp-signals.mjs --probe --source news
//
// Expected shape, to be confirmed or corrected by that probe:
//
//   GET https://news.google.com/rss/search?q={query}&hl=en-US&gl=US&ceid=US:en
//   Expected: RSS 2.0 XML, rss.channel.item[], each item carrying title, link,
//   pubDate in RFC 822, guid, and source with a url attribute. The title
//   convention is "Headline - Publication Name". The link is a news.google.com
//   redirect rather than the publisher URL, which is fine as a citation but
//   means the same article can appear under two different redirect URLs, so
//   dedupe keys on the guid where present and falls back to the link.
//   Keyless. Rate limit is undocumented and 429 is expected under load, which
//   is why this collector polls serially with a delay and reports throttling
//   as a failure rather than as an absence of news.
//
// VOLUME WARNING, and this is a real finding against the spec: three query
// patterns across the seed watchlist is 369 requests per run. Google News RSS
// is very likely to throttle that. The orchestrator therefore supports a
// per run cap, and the patterns are ordered so the highest value one runs
// first if the run is cut short.

import { request, failure } from './http.mjs'
import { toSignal } from './normalize.mjs'
import { normaliseDomain, normaliseName } from './watchlist.mjs'

const POLITE_INTERVAL_MS = 1200

// Ordered by value. If a run is capped, the ones that matter most have run.
export const QUERY_PATTERNS = [
  {
    key: 'leadership',
    trigger: 'leadership_change',
    build: (name) =>
      `"${name}" (CEO OR COO OR "Chief People Officer") (appoints OR names OR joins OR hires)`
  },
  {
    key: 'remote',
    trigger: 'remote_shift',
    build: (name) => `"${name}" ("remote-first" OR "fully remote" OR "closing offices")`
  },
  {
    key: 'milestone',
    trigger: 'milestone',
    build: (name) => `"${name}" (anniversary OR acquires OR "Series A" OR "Series B")`
  }
]

// Single word brand names that are also ordinary words. A substring match on
// one of these against a news headline is worthless, so they are held to a
// stricter test in mentionsCompany. Length is not the test: Vanta is short and
// perfectly distinctive, while Collective is long and useless. Extend this list
// as companies are added to the watchlist.
const AMBIGUOUS_BRAND_WORDS = new Set([
  'anomaly',
  'article',
  'athletics',
  'barrel',
  'calm',
  'castor',
  'clay',
  'clip',
  'collective',
  'courier',
  'density',
  'factorial',
  'fantasy',
  'form',
  'front',
  'height',
  'heights',
  'instrument',
  'knock',
  'level',
  'levels',
  'linear',
  'mother',
  'oyster',
  'paddle',
  'peak',
  'pilot',
  'pitch',
  'render',
  'rewind',
  'ritual',
  'seed',
  'wild',
  'work'
])

function decodeEntities(text) {
  return String(text)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .trim()
}

function stripTags(text) {
  return decodeEntities(String(text).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function tagValue(itemXml, tag) {
  const match = itemXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'))
  return match ? decodeEntities(match[1]) : null
}

/** Minimal RSS reader. No dependency, and the shape is shallow enough to warrant it. */
export function parseRss(xml) {
  const items = []
  for (const match of String(xml).matchAll(/<item[^>]*>([\s\S]*?)<\/item>/gi)) {
    const itemXml = match[1]
    const title = tagValue(itemXml, 'title')
    const link = tagValue(itemXml, 'link')
    if (!title || !link) continue
    items.push({
      title: stripTags(title),
      link: link.trim(),
      guid: tagValue(itemXml, 'guid'),
      pubDate: tagValue(itemXml, 'pubDate'),
      description: stripTags(tagValue(itemXml, 'description') || ''),
      publication: (() => {
        const source = itemXml.match(/<source[^>]*>([\s\S]*?)<\/source>/i)
        return source ? stripTags(source[1]) : null
      })()
    })
  }
  return items
}

/**
 * Google News matches loosely. A query for one company routinely returns
 * articles about another, so an article whose text does not actually name the
 * company is dropped rather than attributed. Dropped counts are reported.
 *
 * The hard case is the single word brand name. Several companies on the
 * watchlist reduce to an ordinary English word: Calm, Front, Article, Wild,
 * Levels, Height, Clay, Mother. Substring matching those against a news
 * headline produces confident nonsense, so they are held to a stricter test
 * and, when they do match, they are marked weak so a person looks before
 * anyone acts on them.
 *
 * Returns null for no match, otherwise { confidence }.
 */
export function mentionsCompany(item, company) {
  const text = `${item.title} ${item.description}`
  const domain = normaliseDomain(company.domain)

  // The domain appearing in the text is unambiguous, whatever the name is.
  if (domain && text.toLowerCase().includes(domain)) return { confidence: 'strong' }

  const needle = normaliseName(company.name)
  if (!needle) return null

  const haystack = normaliseName(text)
  const tokens = needle.split(' ')
  const ambiguous = tokens.length === 1 && AMBIGUOUS_BRAND_WORDS.has(needle)

  if (!ambiguous) {
    return haystack.includes(needle) ? { confidence: 'strong' } : null
  }

  // Single short word. Require the name as a standalone word in the headline
  // itself, with the original capitalisation, not merely somewhere in the body.
  const standalone = new RegExp(`(^|[^a-zA-Z])${company.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-zA-Z]|$)`)
  return standalone.test(item.title) ? { confidence: 'weak' } : null
}

function evidenceFor(item, pattern) {
  const publication = item.publication ? `, reported by ${item.publication}` : ''
  const dateline = item.pubDate ? ` on ${new Date(item.pubDate).toISOString().slice(0, 10)}` : ''
  return `${pattern.key} query matched the headline "${item.title}"${publication}${dateline}.`
}

export async function collect({
  watchlist,
  observedAt,
  previous = {},
  maxQueries = Infinity,
  patterns = QUERY_PATTERNS
}) {
  const failures = []
  const signals = []
  const seenUrls = new Set(previous.seen_urls || [])
  const newSeenUrls = new Set(seenUrls)

  let queriesRun = 0
  let queriesSkipped = 0
  let articlesSeen = 0
  let droppedNoMention = 0
  let droppedAlreadySeen = 0
  let staleKept = 0
  let weakNameMatches = 0

  for (const pattern of patterns) {
    for (const company of watchlist.companies) {
      if (queriesRun >= maxQueries) {
        queriesSkipped += 1
        continue
      }

      const query = pattern.build(company.name)
      const url =
        'https://news.google.com/rss/search?q=' +
        encodeURIComponent(query) +
        '&hl=en-US&gl=US&ceid=US:en'

      const result = await request(url, {
        accept: 'application/rss+xml, application/xml, text/xml',
        minIntervalMs: POLITE_INTERVAL_MS
      })
      queriesRun += 1

      if (!result.ok) {
        failures.push(
          failure('news', `${pattern.key} query for ${company.name}`, result.reason, { url })
        )
        continue
      }

      const items = parseRss(result.body)
      if (items.length === 0 && !/<rss|<feed/i.test(String(result.body))) {
        failures.push(
          failure('news', `${pattern.key} query for ${company.name}`, 'shape mismatch, response was not rss', {
            url,
            snippet: String(result.body).slice(0, 200)
          })
        )
        continue
      }

      for (const item of items) {
        articlesSeen += 1

        const dedupeKey = item.guid || item.link
        if (seenUrls.has(dedupeKey)) {
          droppedAlreadySeen += 1
          continue
        }
        newSeenUrls.add(dedupeKey)

        const mention = mentionsCompany(item, company)
        if (!mention) {
          droppedNoMention += 1
          continue
        }
        if (mention.confidence === 'weak') weakNameMatches += 1

        const signal = toSignal({
          company: company.name,
          domain: company.domain,
          trigger: pattern.trigger,
          source: 'news',
          sourceUrl: item.link,
          eventDate: item.pubDate,
          evidence:
            mention.confidence === 'weak'
              ? `${evidenceFor(item, pattern)} The company name is a single common word, so this match is by headline only and needs a human read before it is trusted.`
              : evidenceFor(item, pattern),
          eventKey: dedupeKey,
          watchlistEntry: company,
          strength: mention.confidence === 'weak' ? 'weak' : undefined,
          observedAt
        })

        // A signal older than 90 days is stale. It is flagged, not dropped.
        if (signal.stale) staleKept += 1
        signals.push(signal)
      }
    }
  }

  return {
    source: 'news',
    signals,
    discovered: [],
    failures,
    state: { seen_urls: [...newSeenUrls] },
    stats: {
      queries_run: queriesRun,
      queries_skipped_by_cap: queriesSkipped,
      articles_seen: articlesSeen,
      dropped_company_not_mentioned: droppedNoMention,
      dropped_already_seen: droppedAlreadySeen,
      stale_flagged_not_dropped: staleKept,
      weak_single_word_name_matches: weakNameMatches
    }
  }
}
