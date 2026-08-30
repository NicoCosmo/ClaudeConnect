// http.mjs
//
// Shared outbound helper. Not in the original file list, but every collector
// needs the same three things and copying them three times is how the
// User-Agent rule gets quietly dropped from one of them:
//
//   1. A descriptive User-Agent on every request. SEC returns 403 without one
//      and it is correct behaviour everywhere else.
//   2. Timeouts and bounded retries, so one slow host cannot hang a run.
//   3. A failure record for every non ok response, so the report can itemise
//      what did not work instead of showing only the clean results.
//
// Secrets and the contact address are read from the environment, never hardcoded.

const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_RETRIES = 2

export function userAgent() {
  const contact = process.env.CORP_SIGNALS_CONTACT
  const product = 'LunitaCorporateSignalWatcher/0.1'
  if (!contact) {
    // Deliberately still descriptive, but SEC may refuse it. The orchestrator
    // warns about this before any EDGAR call is made.
    return `${product} (contact address not configured)`
  }
  return `${product} (${contact})`
}

export function hasContactAddress() {
  return Boolean(process.env.CORP_SIGNALS_CONTACT)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A single tracked request. Never throws for an http error. Returns a result
 * object so the caller decides whether a miss is fatal or just a miss.
 */
export async function request(url, options = {}) {
  const {
    accept = 'application/json',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = DEFAULT_RETRIES,
    minIntervalMs = 0,
    headers = {}
  } = options

  let lastError = null

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleep(Math.min(8000, 500 * 2 ** attempt))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const startedAt = Date.now()
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          'User-Agent': userAgent(),
          Accept: accept,
          'Accept-Encoding': 'gzip, deflate',
          ...headers
        }
      })
      const body = await response.text()
      clearTimeout(timer)
      if (minIntervalMs > 0) await sleep(minIntervalMs)
      if (!response.ok) {
        // 404 and 410 are a real answer, not a transport failure. Do not retry.
        if (response.status === 404 || response.status === 410) {
          return {
            ok: false,
            status: response.status,
            url,
            body,
            elapsedMs: Date.now() - startedAt,
            reason: `http ${response.status}`
          }
        }
        lastError = `http ${response.status}`
        continue
      }
      return { ok: true, status: response.status, url, body, elapsedMs: Date.now() - startedAt }
    } catch (error) {
      clearTimeout(timer)
      lastError = error.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : error.message
    }
  }

  return { ok: false, status: null, url, body: null, reason: lastError || 'unknown failure' }
}

export async function requestJson(url, options = {}) {
  const result = await request(url, options)
  if (!result.ok) return result
  try {
    return { ...result, json: JSON.parse(result.body) }
  } catch {
    return {
      ...result,
      ok: false,
      reason: 'response was not valid json',
      snippet: String(result.body).slice(0, 300)
    }
  }
}

/**
 * Reads the first path that actually resolves.
 *
 * Collectors are coded against probed shapes, but a source can change its
 * shape without telling anyone. Listing the candidate paths makes the
 * assumption visible in the code, and returning undefined lets the caller
 * raise a shape mismatch rather than emit a record full of holes.
 */
export function pick(object, paths) {
  for (const path of paths) {
    let cursor = object
    let ok = true
    for (const key of path.split('.')) {
      if (cursor === null || cursor === undefined) {
        ok = false
        break
      }
      cursor = cursor[key]
    }
    if (ok && cursor !== undefined && cursor !== null && cursor !== '') return cursor
  }
  return undefined
}

export function failure(source, what, reason, extra = {}) {
  return { source, what, reason, ...extra }
}
