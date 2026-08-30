// News collector: RSS parsing and the company attribution guard.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseRss, mentionsCompany, QUERY_PATTERNS } from '../scripts/corp-signals/news.mjs'

const FEED = `<rss version="2.0"><channel><title>Google News</title>
<item>
  <title>Vanta appoints new Chief People Officer - TechCrunch</title>
  <link>https://news.google.com/rss/articles/CBMiAbc</link>
  <guid isPermaLink="false">CBMiAbc</guid>
  <pubDate>Thu, 14 Aug 2026 09:00:00 GMT</pubDate>
  <description>&lt;a href="x"&gt;Vanta&lt;/a&gt; named a new CPO today.</description>
  <source url="https://techcrunch.com">TechCrunch</source>
</item>
<item>
  <title><![CDATA[Some other firm goes remote-first - Reuters]]></title>
  <link>https://news.google.com/rss/articles/CBMiXyz</link>
  <pubDate>Mon, 01 Jun 2026 09:00:00 GMT</pubDate>
  <description>Nothing to do with the watchlist.</description>
</item>
<item>
  <title>Broken item with no link</title>
</item>
</channel></rss>`

test('rss items parse, including cdata and escaped html', () => {
  const items = parseRss(FEED)
  assert.equal(items.length, 2, 'the item with no link is skipped')
  assert.equal(items[0].title, 'Vanta appoints new Chief People Officer - TechCrunch')
  assert.equal(items[0].publication, 'TechCrunch')
  assert.equal(items[0].guid, 'CBMiAbc')
  assert.equal(items[0].description, 'Vanta named a new CPO today.')
  assert.equal(items[1].title, 'Some other firm goes remote-first - Reuters')
})

test('an empty or non rss body yields no items rather than throwing', () => {
  assert.deepEqual(parseRss(''), [])
  assert.deepEqual(parseRss('<html><body>rate limited</body></html>'), [])
})

test('an article naming the company matches strongly', () => {
  const [item] = parseRss(FEED)
  const match = mentionsCompany(item, { name: 'Vanta', domain: 'vanta.com' })
  assert.ok(match)
  assert.equal(match.confidence, 'strong')
})

test('an article not naming the company is dropped', () => {
  const item = parseRss(FEED)[1]
  assert.equal(mentionsCompany(item, { name: 'Vanta', domain: 'vanta.com' }), null)
})

test('the domain alone is enough to attribute an article', () => {
  const item = { title: 'Roundup of the week', description: 'See vanta.com for details.' }
  const match = mentionsCompany(item, { name: 'Vanta', domain: 'vanta.com' })
  assert.equal(match.confidence, 'strong')
})

test('a single common word name does not match on body text alone', () => {
  // This is the case that would otherwise attribute half the internet to Calm.
  const item = {
    title: 'Markets steady as investors stay patient - Reuters',
    description: 'Traders remained calm through the session.'
  }
  assert.equal(mentionsCompany(item, { name: 'Calm', domain: 'calm.com' }), null)
})

test('a single common word name matches on the headline but only weakly', () => {
  const item = {
    title: 'Calm appoints new Chief People Officer - TechCrunch',
    description: 'The meditation app named a new CPO.'
  }
  const match = mentionsCompany(item, { name: 'Calm', domain: 'calm.com' })
  assert.ok(match)
  assert.equal(match.confidence, 'weak')
})

test('a common word inside a longer word is not a match', () => {
  const item = { title: 'Calmness returns to the bond market', description: '' }
  assert.equal(mentionsCompany(item, { name: 'Calm', domain: 'calm.com' }), null)
})

test('a multi word name still matches normally', () => {
  const item = {
    title: 'Red Antler acquires a studio - AdAge',
    description: 'The brand agency expands.'
  }
  const match = mentionsCompany(item, { name: 'Red Antler', domain: 'redantler.com' })
  assert.equal(match.confidence, 'strong')
})

test('a name with regex characters does not break the matcher', () => {
  const item = { title: 'Fly.io raises a round', description: '' }
  assert.doesNotThrow(() => mentionsCompany(item, { name: 'Fly.io', domain: 'fly.io' }))
})

test('the three query patterns from the spec are present and ordered by value', () => {
  assert.equal(QUERY_PATTERNS.length, 3)
  assert.deepEqual(
    QUERY_PATTERNS.map((pattern) => pattern.trigger),
    ['leadership_change', 'remote_shift', 'milestone']
  )
  const leadership = QUERY_PATTERNS[0].build('Example Co')
  assert.match(leadership, /"Example Co"/)
  assert.match(leadership, /Chief People Officer/)
})
