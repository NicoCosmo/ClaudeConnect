// ATS collector: discovery must not turn a network outage into a permanent
// "this company has no job board" verdict.

import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import { discoverAts } from '../scripts/corp-signals/ats.mjs'
import { applySlugDiscoveries } from '../scripts/corp-signals/watchlist.mjs'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const company = {
  name: 'Example Co',
  domain: 'example.com',
  ats: { provider: 'unknown', slug: null, slug_candidate: 'exampleco', verified: false }
}

test('discovery stays unknown when nothing answers', async () => {
  // Every request fails at the transport layer, exactly as it does behind a
  // blocked egress proxy or during a DNS outage.
  globalThis.fetch = async () => {
    throw new Error('connect ECONNREFUSED')
  }

  const failures = []
  const result = await discoverAts(company, failures)

  assert.equal(
    result.provider,
    'unknown',
    'a failed fetch is the absence of evidence, not evidence of absence'
  )
  assert.ok(failures.length > 0, 'a run where nothing answered must report failures')
  assert.match(result.evidence, /inconclusive/)
})

test('discovery records none only when the sources actually answered', async () => {
  // Real 404s from both APIs and a real careers page with no board link.
  globalThis.fetch = async (url) => {
    if (String(url).includes('greenhouse') || String(url).includes('lever')) {
      return new Response('{"error":"not found"}', { status: 404 })
    }
    return new Response('<html><body>We have no openings.</body></html>', { status: 200 })
  }

  const failures = []
  const result = await discoverAts(company, failures)

  assert.equal(result.provider, 'none')
  assert.equal(failures.length, 0)
})

test('discovery finds a greenhouse board from the candidate slug', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes('greenhouse')) {
      return new Response(
        JSON.stringify({ jobs: [{ id: 1, title: 'Head of People', absolute_url: 'https://x' }] }),
        { status: 200 }
      )
    }
    return new Response('', { status: 404 })
  }

  const result = await discoverAts(company, [])
  assert.equal(result.provider, 'greenhouse')
  assert.equal(result.slug, 'exampleco')
})

test('discovery falls back to a board link on the careers page', async () => {
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('greenhouse') || target.includes('lever.co/v0')) {
      return new Response('', { status: 404 })
    }
    return new Response(
      '<html><a href="https://jobs.lever.co/realslug">See our roles</a></html>',
      { status: 200 }
    )
  }

  const result = await discoverAts(company, [])
  assert.equal(result.provider, 'lever')
  assert.equal(result.slug, 'realslug')
})

test('an inconclusive discovery never mutates the watchlist', async () => {
  const fixture = {
    meta: {},
    path: '/dev/null',
    companies: [JSON.parse(JSON.stringify(company))]
  }
  const log = applySlugDiscoveries(
    fixture,
    [
      {
        domain: 'example.com',
        provider: 'unknown',
        slug: null,
        checkedAt: '2026-08-30T12:00:00Z',
        evidence: 'discovery inconclusive, nothing answered'
      }
    ],
    { dryRun: true }
  )
  assert.equal(log.length, 0, 'unknown to unknown is not a change')
  assert.equal(fixture.companies[0].ats.provider, 'unknown')
})
