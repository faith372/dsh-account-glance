/**
 * Offline acceptance test for the host half of dsh-account-glance.
 *
 * The host modules are the shipped artifact, so this test executes THOSE files
 * against stand-ins for the cordis context, the host fetch and the HTTP
 * request/response objects. It proves, without a running DSH:
 *
 *  1. the DeepSeek peak / off-peak clock and price book (the card's second line
 *     and the ledger's cost column);
 *  2. the ledger fold, day bucketing in Beijing time, retention pruning and
 *     untrusted-JSON revival;
 *  3. the credential resolution order and the balance probe (headers, parse,
 *     failure shapes, the foreign-origin guard);
 *  4. the service: session-event folding, the overview document, persistence
 *     across a restart, and the route trust fence (200 / 403 / 405);
 *  5. the host entry point registers exactly two routes and unregisters them on
 *     dispose.
 *
 * Run with the DSH runtime's Node: `node test/host-verify.mjs`.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Every await in this test resolves in the microtask queue, so the event loop's
 * timer and I/O phases never run on their own. Real file I/O (the persisted
 * ledger read) therefore needs an explicit yield.
 */
const realSetTimeout = globalThis.setTimeout
const settleIo = () => new Promise((resolve) => realSetTimeout(resolve, 20))

/* A throwaway DSH home keeps the ledger writes out of the real one. */
const DSH_HOME = mkdtempSync(join(tmpdir(), 'dsag-host-verify-'))
process.env.DSH_HOME = DSH_HOME

const { apply } = await import(new URL('../lib/index.js', import.meta.url).href)
const { AccountGlanceService } = await import(new URL('../lib/host/service.js', import.meta.url).href)
const {
  beijingDateKey,
  beijingDayStart,
  deepseekModelSpend,
  deepseekPeriodAt,
  isDeepSeekModel,
  isDeepSeekRoute,
  isPublicHoliday,
  pricingSourceFor,
  usageSpend,
} = await import(new URL('../lib/host/pricing.js', import.meta.url).href)
const { loadPricingOverride, resetPricingOverrides } = await import(new URL('../lib/host/pricing-override.js', import.meta.url).href)
const { BUILTIN_HOLIDAYS, holidayDates, loadHolidayOverride, resetHolidays } = await import(new URL('../lib/host/holidays.js', import.meta.url).href)
const { createLedgerDocument, deserializeLedger, emptyTotals, foldUsage, pruneLedger, summarizeDays, totalTokens } = await import(new URL('../lib/host/ledger.js', import.meta.url).href)
const { balanceAppliesToRoute, listDeepSeekRoutes, probeBalance, resolveCredential, routeBaseUrl } = await import(new URL('../lib/host/probe.js', import.meta.url).href)
const { makeOverviewRoute, makeRefreshRoute } = await import(new URL('../lib/host/routes.js', import.meta.url).href)

const realNow = Date.now
const realFetch = globalThis.fetch

/* ------------------------------------------------------------------ *
 * Stand-ins
 * ------------------------------------------------------------------ */

/** A minimal cordis context: service lookup, event bus, effects, webserver. */
function makeCtx(services = {}) {
  const listeners = new Map()
  const routes = []
  const disposers = []
  return {
    get(name) {
      return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== fn))
    },
    effect(fn) {
      disposers.push(fn())
      return () => {}
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    routes,
    disposers,
    listeners,
  }
}

/** A JSON response stand-in. */
function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

/** Install a capturing fetch; returns the recorded calls. */
function stubFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init, calls.length)
  }
  return calls
}

/** A request stand-in with loopback defaults. */
function makeReq({ method = 'GET', remoteAddress = '127.0.0.1', host = '127.0.0.1:3939', origin, secFetchSite } = {}) {
  const headers = { host }
  if (origin !== undefined) headers.origin = origin
  if (secFetchSite !== undefined) headers['sec-fetch-site'] = secFetchSite
  return { method, headers, socket: { remoteAddress } }
}

/** A response stand-in. */
function makeRes() {
  const out = { status: undefined, headers: undefined, body: undefined }
  return {
    writeHead(status, headers) {
      out.status = status
      out.headers = headers
    },
    end(payload) {
      out.body = payload
    },
    out,
  }
}

/* ------------------------------------------------------------------ *
 * 1. Pricing clock and price book
 * ------------------------------------------------------------------ */

const PEAK_AT = Date.parse('2026-10-13T10:00:00+08:00')
const OFF_PEAK_AT = Date.parse('2026-10-13T23:00:00+08:00')

const peak = deepseekPeriodAt(PEAK_AT)
assert.equal(peak.peak, true, 'Tuesday 10:00 Beijing is peak')
assert.equal(peak.boundaryMs, Date.parse('2026-10-13T12:00:00+08:00'), 'the peak period ends at the window close')
const offPeak = deepseekPeriodAt(OFF_PEAK_AT)
assert.equal(offPeak.peak, false, 'Tuesday 23:00 Beijing is off-peak')
assert.equal(offPeak.boundaryMs, Date.parse('2026-10-14T09:00:00+08:00'), 'off-peak waits for the next morning window')
const weekend = deepseekPeriodAt(Date.parse('2026-10-10T10:00:00+08:00'))
assert.equal(weekend.peak, false, 'Saturday is off-peak all day')
assert.equal(deepseekPeriodAt(Date.parse('2026-10-09T17:59:30+08:00')).peak, true, 'the last half minute of a window is still peak')

// Statutory holidays bill the whole day off-peak, and the countdown skips them.
const nationalDay = deepseekPeriodAt(Date.parse('2026-10-06T10:00:00+08:00'))
assert.equal(nationalDay.peak, false, 'Tuesday 10:00 inside the National Day break is off-peak')
assert.equal(nationalDay.boundaryMs, Date.parse('2026-10-08T09:00:00+08:00'), 'the countdown skips the remaining holiday days')
assert.equal(isPublicHoliday(Date.parse('2026-10-06T10:00:00+08:00')), true, 'a National Day date is a holiday')
assert.equal(isPublicHoliday(PEAK_AT), false, 'an ordinary Tuesday is not a holiday')
const springFestival = deepseekPeriodAt(Date.parse('2026-02-17T10:00:00+08:00'))
assert.equal(springFestival.peak, false, 'the Spring Festival break is off-peak all day')
assert.equal(springFestival.boundaryMs, Date.parse('2026-02-24T09:00:00+08:00'), 'the countdown lands on the first working day after the break')
assert.equal(deepseekPeriodAt(Date.parse('2026-02-28T10:00:00+08:00')).peak, false, 'a make-up working Saturday stays off-peak')
// The 2027 rows are provisional: statutory dates come from the lunar calendar,
// bridge days from the 2025/2026 pattern. A weekday outside the table keeps the
// plain weekday rule.
assert.equal(isPublicHoliday(Date.parse('2027-02-08T10:00:00+08:00')), true, '2027 正月初二 is a holiday')
assert.equal(deepseekPeriodAt(Date.parse('2027-02-08T10:00:00+08:00')).peak, false, 'the 2027 Spring Festival break is off-peak')
assert.equal(deepseekPeriodAt(Date.parse('2027-06-09T10:00:00+08:00')).peak, false, '2027 端午 is off-peak')
assert.equal(deepseekPeriodAt(Date.parse('2027-09-15T10:00:00+08:00')).peak, false, '2027 中秋 is off-peak')
assert.equal(deepseekPeriodAt(Date.parse('2027-02-15T10:00:00+08:00')).peak, true, 'the Monday after the 2027 break is peak again')
assert.equal(deepseekPeriodAt(Date.parse('2027-01-05T10:00:00+08:00')).peak, true, 'a 2027 weekday outside the table keeps the weekday rule')

// A profile supplies the next year's notice through its data directory, so a new
// year needs no release. The file is additive; `replace` swaps the built-in table.
const holidayDir = join(DSH_HOME, 'account-glance')
mkdirSync(holidayDir, { recursive: true })
writeFileSync(join(holidayDir, 'holidays.json'), JSON.stringify({ holidays: ['2027-01-05', '2027-01-01', 'not-a-date', '2027-13-40', 7] }))
const override = loadHolidayOverride(holidayDir)
assert.equal(override.added, 2, 'only the two usable dates are applied')
assert.equal(deepseekPeriodAt(Date.parse('2027-01-05T10:00:00+08:00')).peak, false, 'a supplied date is off-peak')
assert.equal(deepseekPeriodAt(Date.parse('2026-10-06T10:00:00+08:00')).peak, false, 'the built-in calendar survives an additive file')
assert.deepEqual(holidayDates(), [...new Set([...BUILTIN_HOLIDAYS, '2027-01-01', '2027-01-05'])].sort(), 'the calendar in effect is what the card receives')
writeFileSync(join(holidayDir, 'holidays.json'), JSON.stringify({ replace: true, holidays: ['2027-01-05'] }))
loadHolidayOverride(holidayDir)
assert.equal(deepseekPeriodAt(Date.parse('2026-10-06T10:00:00+08:00')).peak, true, 'replace drops the built-in dates')
writeFileSync(join(holidayDir, 'holidays.json'), '{ this is not json')
assert.equal(loadHolidayOverride(holidayDir).added, 0, 'a malformed file is ignored instead of breaking the clock')
resetHolidays()
assert.equal(deepseekPeriodAt(Date.parse('2027-01-05T10:00:00+08:00')).peak, true, 'reset restores the built-in calendar')

assert.equal(beijingDateKey(Date.parse('2026-10-13T23:30:00+08:00')), '2026-10-13', 'day keys follow Beijing time, not the host clock')
assert.equal(beijingDateKey(Date.parse('2026-10-13T00:30:00+08:00')), '2026-10-13', 'just after Beijing midnight is the new day')

const millionInput = { ...emptyTotals(), inputTokens: 1_000_000, calls: 1 }
assert.equal(deepseekModelSpend('deepseek-v4.1-flash', millionInput, PEAK_AT), 2, 'a million peak input tokens cost CNY 2')
assert.equal(deepseekModelSpend('deepseek-v4.1-flash', millionInput, OFF_PEAK_AT), 1, 'the same call off-peak is half price')
assert.equal(deepseekModelSpend('deepseek-v4-pro', millionInput, PEAK_AT), 9, 'v4-pro keeps its own published row')
assert.equal(isDeepSeekRoute('deepseek-official'), true, 'the official route is a DeepSeek route')
assert.equal(isDeepSeekRoute('ali'), false, 'a DashScope-compatible route is not')

/* Pricing follows the model id, never the provider route that serves it. */
assert.equal(isDeepSeekModel('deepseek-v4.1-flash-1214'), true, 'a dated flash snapshot is a DeepSeek model')
assert.equal(isDeepSeekModel('deepseek-v4.1-flash-1017'), true, 'an older flash snapshot is a DeepSeek model')
assert.equal(isDeepSeekModel('deepseek-v4.1-flash'), true, 'the plain flash id is a DeepSeek model')
assert.equal(isDeepSeekModel('deepseek-v4-pro-0813'), true, 'a v4-pro id is a DeepSeek model')
assert.equal(isDeepSeekModel('DeepSeek-V4.1-Flash'), true, 'the match is case-insensitive')
assert.equal(isDeepSeekModel('qwen3.8-max-0902'), false, 'qwen is not a DeepSeek model')
assert.equal(isDeepSeekModel('kimi/kimi-k3'), false, 'kimi is not a DeepSeek model')
assert.equal(isDeepSeekModel('gpt-6-astra'), false, 'gpt is not a DeepSeek model')
assert.equal(isDeepSeekModel(undefined), false, 'a missing model is not a DeepSeek model')

const DEC_PEAK = Date.parse('2026-12-15T09:00:00+08:00')
const DEC_NIGHT = Date.parse('2026-12-15T23:00:00+08:00')
assert.equal(beijingDayStart(Date.parse('2026-12-15T00:30:00+08:00')), Date.parse('2026-12-15T00:00:00+08:00'), 'the Beijing day start is midnight Beijing')

const millionOutput = { ...emptyTotals(), outputTokens: 1_000_000, calls: 1 }
const millionCacheRead = { ...emptyTotals(), cacheReadTokens: 1_000_000, calls: 1 }
assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionInput, DEC_PEAK), 2, 'a DeepSeek flash snapshot is priced at the peak list price')
assert.equal(usageSpend('deepseek-v4.1-flash-1017', millionInput, DEC_NIGHT), 1, 'an older DeepSeek flash snapshot is priced the same off-peak')
assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionOutput, DEC_PEAK), 8, 'flash output is CNY 8/M at peak')
assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionCacheRead, DEC_PEAK), 0.04, 'flash cache-hit input is CNY 0.04/M at peak')
assert.equal(usageSpend('deepseek-v4-pro-0813', millionInput, DEC_PEAK), 9, 'a v4-pro model id takes the pro row')
assert.equal(usageSpend('deepseek-v4-pro-0813', millionInput, DEC_NIGHT), 4.5, 'pro off-peak is half price')
assert.equal(usageSpend('qwen3.8-max-0902', millionInput, DEC_PEAK), 0, 'qwen stays unpriced')
assert.equal(usageSpend('kimi/kimi-k3', millionInput, DEC_PEAK), 0, 'kimi stays unpriced')
assert.equal(pricingSourceFor('deepseek-v4.1-flash-1214'), 'deepseek', 'any DeepSeek model resolves to the DeepSeek book with no provider argument')
assert.equal(pricingSourceFor('qwen3.8-max-0902'), undefined, 'a non-DeepSeek model has no book')

/* Model price overrides: <DSH_HOME>/account-glance/pricing.json (CNY / 1M). */
const PRICE_HOME = mkdtempSync(join(tmpdir(), 'dsag-pricing-'))
try {
  const priceFile = join(PRICE_HOME, 'pricing.json')
  writeFileSync(priceFile, JSON.stringify({
    models: {
      'deepseek-v4.1-flash-1214': {
        cacheHit: { offPeak: 0.01, peak: 0.05 },
        inputMiss: { offPeak: 1.5, peak: 3 },
        output: 12,
      },
    },
  }))
  assert.equal(loadPricingOverride(PRICE_HOME).models, 1, 'one override model is loaded')
  assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionInput, DEC_PEAK), 3, 'the override peak input price applies')
  assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionInput, DEC_NIGHT), 1.5, 'the override off-peak input price applies')
  assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionOutput, DEC_PEAK), 12, 'a flat override number applies to both columns')
  assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionCacheRead, DEC_PEAK), 0.05, 'the override cache-hit price applies')
  assert.equal(usageSpend('deepseek-v4.1-flash-1017', millionOutput, DEC_PEAK), 8, 'the override is by exact model id only')

  // A non-DeepSeek model can be added explicitly; its missing fields inherit flash.
  writeFileSync(priceFile, JSON.stringify({ models: { 'qwen3.8-max-0902': { output: 2 } } }))
  assert.equal(loadPricingOverride(PRICE_HOME).models, 1, 'an override for a non-DeepSeek id loads')
  assert.equal(usageSpend('qwen3.8-max-0902', millionOutput, DEC_PEAK), 2, 'the exact overridden model is priced')
  assert.equal(pricingSourceFor('qwen3.8-max-0902'), 'deepseek', 'an overridden model resolves to the CNY book')
  assert.equal(usageSpend('qwen3.8-max-0902', millionInput, DEC_PEAK), 2, 'a missing override field inherits the built-in flash row')

  // Malformed / empty files are rejected without replacing the last valid table.
  writeFileSync(priceFile, '{"models":{"deepseek-v4.1-flash-1214":{"output":{"peak":9}}}}')
  const half = loadPricingOverride(PRICE_HOME)
  assert.equal(half.models, 0, 'a pair missing one half is not usable')
  assert.match(String(half.error), /pricing\.json/, 'the rejection names the file')
  writeFileSync(priceFile, '{not json')
  assert.match(String(loadPricingOverride(PRICE_HOME).error), /not readable JSON/, 'malformed JSON is reported, not thrown')
  assert.equal(usageSpend('qwen3.8-max-0902', millionOutput, DEC_PEAK), 2, 'a rejected file leaves the active override in place')

  resetPricingOverrides()
  assert.equal(usageSpend('qwen3.8-max-0902', millionOutput, DEC_PEAK), 0, 'reset removes overrides')
  assert.equal(usageSpend('deepseek-v4.1-flash-1214', millionOutput, DEC_PEAK), 8, 'reset restores the built-in row')
} finally {
  resetPricingOverrides()
  rmSync(PRICE_HOME, { recursive: true, force: true })
}

/* ------------------------------------------------------------------ *
 * 2. The ledger
 * ------------------------------------------------------------------ */

const doc = createLedgerDocument()
const oneCall = { ...emptyTotals(), inputTokens: 1_000, outputTokens: 100, calls: 1, cost: 0.5 }
foldUsage(doc, PEAK_AT, 'deepseek-official', 'deepseek-v4.1-flash', oneCall)
foldUsage(doc, PEAK_AT + 60_000, 'deepseek-official', 'deepseek-v4.1-flash', oneCall)
assert.equal(doc.days['2026-10-13']['deepseek-official']['deepseek-v4.1-flash'].inputTokens, 2_000, 'folds accumulate')
const folded = summarizeDays([doc.days['2026-10-13']])
assert.equal(folded.totals.calls, 2, 'two calls are summarized')
assert.equal(folded.totals.cost, 1, 'costs sum')
assert.equal(totalTokens(folded.totals), 2_200, 'total tokens count billed input plus output')

foldUsage(doc, PEAK_AT, '__proto__', 'deepseek-v4.1-flash', oneCall)
foldUsage(doc, PEAK_AT, 'deepseek-official', 'constructor', oneCall)
assert.equal(summarizeDays([doc.days['2026-10-13']]).totals.calls, 2, 'prototype-named buckets are refused')
assert.equal(Object.keys(doc.days).length, 1, 'a refused fold creates no day')

foldUsage(doc, Date.parse('2026-01-05T10:00:00+08:00'), 'deepseek-official', 'deepseek-v4.1-flash', oneCall)
assert.equal(Object.keys(doc.days).length, 2, 'an older day lands in its own bucket')
assert.equal(pruneLedger(doc, '2026-10-13', 180), 1, 'retention drops the day outside the window')
assert.deepEqual(Object.keys(doc.days), ['2026-10-13'], 'only the retained day survives')

const revived = deserializeLedger(JSON.parse(JSON.stringify(doc)))
assert.deepEqual(revived.days, doc.days, 'a ledger round-trips through JSON')
const junk = deserializeLedger({
  days: {
    '9999-99-99': { provider: { model: { inputTokens: 5 } } },
    '2026-02-30': { provider: { model: { inputTokens: 5 } } },
    '2026-10-13': { provider: { model: { inputTokens: 7, calls: 'nope', cost: 'x' } } },
  },
})
assert.deepEqual(Object.keys(junk.days), ['2026-10-13'], 'impossible and rollover dates are rejected')
assert.equal(junk.days['2026-10-13'].provider.model.inputTokens, 7, 'a usable row survives')
assert.equal(junk.days['2026-10-13'].provider.model.calls, 0, 'non-numeric counters are coerced')
assert.deepEqual(deserializeLedger(null).days, {}, 'a corrupt document reads as empty')
assert.deepEqual(deserializeLedger({ days: 'nope' }).days, {}, 'an unreadable days map reads as empty')

/* ------------------------------------------------------------------ *
 * 3. Credentials and the balance probe
 * ------------------------------------------------------------------ */

assert.deepEqual(listDeepSeekRoutes(makeCtx()), ['deepseek-official'], 'without the llm registry the official route is still probed')
assert.deepEqual(
  listDeepSeekRoutes(makeCtx({ llm: { listProviders: () => [{ id: 'ali' }, { id: 'deepseek-official', name: 'DeepSeek' }] } })),
  ['deepseek-official'],
  'the live registry decides which DeepSeek routes to probe',
)
assert.deepEqual(
  listDeepSeekRoutes(makeCtx({ llm: { listConfigurableProviders: () => [{ provider: 'deepseek', displayName: 'DeepSeek' }] } })),
  ['deepseek'],
  'without a live route the catalog entry is used',
)

const keyRecordCtx = makeCtx({
  credentials: {
    readRecord: async (key) => (key === 'llm-pi-ai/deepseek-official' ? { kind: 'api-key', key: 'sk-record' } : undefined),
    resolve: async () => ({ value: 'sk-env' }),
  },
})
assert.deepEqual(await resolveCredential(keyRecordCtx, 'deepseek-official'), { kind: 'api-key', key: 'sk-record' }, 'the pi-ai record wins')

const envRefCtx = makeCtx({
  credentials: { readRecord: async () => undefined, resolve: async (ref) => (ref === 'MY_DS_KEY' ? { value: 'sk-env' } : undefined) },
  settings: { get: (ns) => (ns === 'llm-deepseek' ? { apiKeyEnv: 'MY_DS_KEY' } : undefined) },
})
assert.deepEqual(await resolveCredential(envRefCtx, 'deepseek-official'), { kind: 'env', key: 'sk-env' }, 'the configured env reference is resolved')

const emptyRefCtx = makeCtx({ credentials: { readRecord: async () => undefined, resolve: async () => undefined } })
assert.deepEqual(await resolveCredential(emptyRefCtx, 'deepseek-official'), { kind: 'none' }, 'nothing configured reads as none')

process.env.DSH_VERIFY_KEY = 'sk-ambient'
const ambientCtx = makeCtx({})
ambientCtx.get = (name) => (name === 'settings' ? { get: () => ({ apiKeyEnv: 'DSH_VERIFY_KEY' }) } : undefined)
assert.deepEqual(await resolveCredential(ambientCtx, 'deepseek-official'), { kind: 'env', key: 'sk-ambient' }, 'a host without the credentials service still reads the ambient env var')
delete process.env.DSH_VERIFY_KEY

assert.equal(balanceAppliesToRoute(undefined), true, 'no override means the official origin applies')
assert.equal(balanceAppliesToRoute('https://api.deepseek.com/v1'), true, 'the official origin applies')
assert.equal(balanceAppliesToRoute('https://reseller.example/v1'), false, 'a foreign origin must not be probed with the official endpoint')
assert.equal(
  routeBaseUrl(makeCtx({ settings: { get: (ns) => (ns === 'llm-pi-ai' ? { providers: { 'deepseek-official': { baseURL: 'https://reseller.example/v1' } } } : undefined) } }), 'deepseek-official'),
  'https://reseller.example/v1',
  'the route base URL is read from the pi-ai profile',
)

const probeCalls = stubFetch(async () => jsonResponse(200, { balance_infos: [{ currency: 'CNY', total_balance: '10.39' }] }))
const balance = await probeBalance('sk-test')
assert.equal(balance.currency, 'CNY', 'the probe reads the currency')
assert.equal(balance.totalBalance, '10.39', 'the probe keeps the decimal string verbatim')
assert.equal(probeCalls[0].url, 'https://api.deepseek.com/user/balance', 'the official endpoint is called')
assert.equal(probeCalls[0].init.headers.get('authorization'), 'Bearer sk-test', 'the key rides the bearer header')
assert.equal(probeCalls[0].init.headers.get('accept-encoding'), 'identity', 'the host undici quirk is worked around')

stubFetch(async () => jsonResponse(401, { error: 'bad key' }))
await assert.rejects(() => probeBalance('sk-bad'), /HTTP 401/, 'a 401 is reported with its status')
stubFetch(async () => jsonResponse(200, { balance_infos: [] }))
await assert.rejects(() => probeBalance('sk-empty'), /unrecognized response shape/, 'an empty balance list is not a balance')
stubFetch(async () => jsonResponse(200, { nope: true }))
await assert.rejects(() => probeBalance('sk-shape'), /unrecognized response shape/, 'a foreign body is not a balance')
stubFetch(async () => jsonResponse(200, { balance_infos: [{ currency: 'CNY' }] }))
await assert.rejects(() => probeBalance('sk-partial'), /unrecognized response shape/, 'a partial row is not a balance')

/* ------------------------------------------------------------------ *
 * 4. The service: session folding, overview, routes, persistence
 * ------------------------------------------------------------------ */

const PROBE_OK = async () => jsonResponse(200, { balance_infos: [{ currency: 'CNY', total_balance: '10.39' }] })
const services = {
  credentials: { readRecord: async () => ({ kind: 'api-key', key: 'sk-test' }), resolve: async () => undefined },
  settings: { get: (ns) => (ns === 'llm-deepseek' ? { apiKeyEnv: 'DEEPSEEK_API_KEY' } : undefined) },
  llm: { listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'ali', name: 'Ali' }] },
}

const ctx = makeCtx(services)
stubFetch(PROBE_OK)
const service = new AccountGlanceService(ctx)
service.start()
await service.refresh()

const probed = service.overview()
assert.equal(probed.providers.length, 1, 'only the DeepSeek route is probed')
assert.equal(probed.providers[0].provider, 'deepseek-official', 'the probed route id is reported')
assert.equal(probed.providers[0].credential, 'api-key', 'the credential kind is reported')
assert.deepEqual(
  { currency: probed.providers[0].balance.currency, totalBalance: probed.providers[0].balance.totalBalance },
  { currency: 'CNY', totalBalance: '10.39' },
  'the probe balance is reported',
)
assert.equal(probed.usage.today.date, beijingDateKey(realNow()), "today's bucket is keyed by the Beijing date")
assert.deepEqual(probed.usage.today.totals, emptyTotals(), 'a fresh ledger starts at zero')
assert.deepEqual(probed.usage.days, [], 'a fresh ledger has no trend days')
assert.ok(Array.isArray(probed.billing?.holidays) && probed.billing.holidays.length > 0, 'the overview carries the holiday calendar the card clocks with')

const session = {}
Date.now = () => PEAK_AT
ctx.emit('session/event', session, { type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' } } } })
ctx.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 1_000_000, outputTokens: 0 } } })
const peakDay = service.overview().usage.today
assert.equal(peakDay.totals.calls, 1, 'one usage-reporting message is one call')
assert.equal(peakDay.totals.inputTokens, 1_000_000, 'the tokens are folded')
assert.equal(peakDay.totals.cost, 2, 'a DeepSeek call is priced at the peak column')
assert.equal(peakDay.providers[0].provider, 'deepseek-official', "today's provider summary names the route")
assert.deepEqual(service.overview().usage.days.map((day) => day.date), ['2026-10-13'], 'the folded day appears in the trend window')

Date.now = () => OFF_PEAK_AT
ctx.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 1_000_000, outputTokens: 0 } } })
const offPeakDay = service.overview().usage.today
assert.equal(offPeakDay.totals.cost, 3, 'the second call is priced at the off-peak column')

// A delayed event is bucketed and priced by its own time, not by arrival time.
Date.now = () => OFF_PEAK_AT // arrival: 2026-10-13 23:00 (off-peak)
const delayedSession = { id: 'session-delayed-event' }
ctx.emit('session/event', delayedSession, { type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' } } } })
ctx.emit('session/event', delayedSession, { type: 'assistant/message', time: Date.parse('2026-10-14T10:00:00+08:00'), data: { usage: { inputTokens: 1_000_000, outputTokens: 0 } } })
const afterDelayed = service.overview()
const delayedDay = afterDelayed.usage.days.find((day) => day.date === '2026-10-14')
assert.equal(delayedDay?.totals.cost, 2, 'a delayed event is priced by its event time (next-day peak), not by arrival time (off-peak)')
assert.equal(afterDelayed.usage.days.find((day) => day.date === '2026-10-13').totals.calls, 2, 'the delayed event does not land in the wrong Beijing-day bucket')

// A non-DeepSeek model counts tokens but is never priced — the model decides,
// not the route.
ctx.emit('session/event', session, { type: 'request/context', data: { provider: 'ali', model: 'qwen3.8-max-0902' } })
ctx.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 500, outputTokens: 10 } } })
const mixed = service.overview().usage.today
assert.equal(mixed.totals.calls, 3, 'the non-DeepSeek model still counts its call')
assert.equal(mixed.totals.cost, 3, 'the non-DeepSeek model adds no cost')
assert.equal(mixed.unpricedCalls, 1, 'the non-DeepSeek call is reported as unpriced')

// Usage arriving with no route attribution yet is dropped, not guessed.
const unattributed = {}
ctx.emit('session/event', unattributed, { type: 'assistant/message', data: { usage: { inputTokens: 9_999, outputTokens: 9_999 } } })
assert.equal(service.overview().usage.today.totals.calls, 3, 'an unattributed message is dropped')
// A malformed event must not break the loop.
ctx.emit('session/event', session, { type: 'assistant/message', data: null })
ctx.emit('session/event', session, { type: 'request/header', data: { header: null } })
assert.equal(service.overview().usage.today.totals.calls, 3, 'malformed events are dropped')

// The service joins an in-flight cycle instead of starting a second probe.
const joinCalls = stubFetch(PROBE_OK)
await Promise.all([service.pollNow(), service.pollNow()])
assert.equal(joinCalls.length, 1, 'concurrent refreshes join one probe cycle')

// A failing probe keeps the last good number and flags the row.
stubFetch(async () => jsonResponse(401, { error: 'bad key' }))
await service.refresh()
const failedRow = service.overview().providers[0]
assert.equal(failedRow.balance.totalBalance, '10.39', 'a failed probe keeps the last good balance')
assert.match(failedRow.error, /HTTP 401/, 'a failed probe is reported')

// A route pointed at another origin is not probed with the official endpoint.
stubFetch(async () => { throw new Error('must not be called') })
const foreignCtx = makeCtx({
  ...services,
  settings: { get: (ns) => (ns === 'llm-pi-ai' ? { providers: { 'deepseek-official': { baseURL: 'https://reseller.example/v1' } } } : undefined) },
})
const foreignService = new AccountGlanceService(foreignCtx)
foreignService.start()
await foreignService.refresh()
const foreignRow = foreignService.overview().providers[0]
assert.equal(foreignRow.balanceSupported, false, 'a foreign origin reports the balance as unsupported')
assert.equal(foreignRow.balance, undefined, 'a foreign origin shows no official balance')
await foreignService.stop()

// A store with no credential keeps counting usage but shows no balance.
stubFetch(PROBE_OK)
const bareCtx = makeCtx({ credentials: { readRecord: async () => undefined, resolve: async () => undefined } })
const bareService = new AccountGlanceService(bareCtx)
bareService.start()
await bareService.refresh()
const bareRow = bareService.overview().providers[0]
assert.equal(bareRow.balance, undefined, 'no credential means no balance')
assert.equal(bareRow.error, undefined, 'no credential is not a probe failure')
await bareService.stop()

/* The same DeepSeek model is priced the same on every provider route. */
const modelOnlyCtx = makeCtx({ ...services })
stubFetch(PROBE_OK)
const modelOnlyService = new AccountGlanceService(modelOnlyCtx)
modelOnlyService.start()
await modelOnlyService.refresh()
assert.equal(modelOnlyService.overview().billing.clock, 'deepseek', 'the single DeepSeek list-price clock always applies')
const modelOnlySession = { id: 'session-model-only-service' }
Date.now = () => DEC_NIGHT
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'request/header', data: { header: { config: { provider: 'ali', model: 'deepseek-v4.1-flash-1214' } } } })
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'assistant/message', data: { usage: { inputTokens: 1_000_000, outputTokens: 0 } } })
assert.equal(modelOnlyService.overview().usage.today.totals.cost, 1, 'ali + DeepSeek flash at 23:00 is priced off-peak (CNY 1)')
Date.now = () => DEC_PEAK
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'request/header', data: { header: { config: { provider: 'vstec', model: 'deepseek-v4.1-flash-1017' } } } })
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'assistant/message', data: { usage: { inputTokens: 1_000_000, outputTokens: 0 } } })
assert.equal(modelOnlyService.overview().usage.today.totals.cost, 3, 'vstec + DeepSeek flash at 09:00 adds the peak price (CNY 2) without any Bailian base URL')
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'request/header', data: { header: { config: { provider: 'some-relay', model: 'deepseek-v4-pro-0813' } } } })
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'assistant/message', data: { usage: { inputTokens: 1_000_000, outputTokens: 0 } } })
assert.equal(modelOnlyService.overview().usage.today.totals.cost, 12, 'a relayer serving a v4-pro model gets the pro row (CNY 9 at peak)')
assert.equal(modelOnlyService.overview().usage.today.unpricedCalls, 0, 'DeepSeek models on any route count as priced')
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'request/header', data: { header: { config: { provider: 'ali', model: 'qwen3.8-max-0902' } } } })
modelOnlyCtx.emit('session/event', modelOnlySession, { type: 'assistant/message', data: { usage: { inputTokens: 500, outputTokens: 10 } } })
assert.equal(modelOnlyService.overview().usage.today.totals.cost, 12, 'a non-DeepSeek model adds no cost even on ali')
assert.equal(modelOnlyService.overview().usage.today.unpricedCalls, 1, 'the non-DeepSeek call is reported as unpriced')
assert.equal(modelOnlyService.overview().billing.clock, 'deepseek', 'the clock stays the DeepSeek official one regardless of route')
await modelOnlyService.stop()
Date.now = () => OFF_PEAK_AT

/* Routes: fence, verbs, and the payload the browser reads. */

ctx.webServer.register(makeOverviewRoute(ctx, service))
ctx.webServer.register(makeRefreshRoute(ctx, service))
const overviewRoute = ctx.routes.find((route) => route.path === '/api/dsh-account-glance/overview')
const refreshRoute = ctx.routes.find((route) => route.path === '/api/dsh-account-glance/refresh')
assert.ok(overviewRoute !== undefined && refreshRoute !== undefined, 'both routes are registered')

const okRes = makeRes()
await overviewRoute.handler(makeReq(), okRes)
assert.equal(okRes.out.status, 200, 'a loopback read is served')
assert.equal(okRes.out.headers['cache-control'], 'no-store', 'the overview is never cached')
assert.equal(okRes.out.headers['content-type'], 'application/json; charset=utf-8', 'the overview is JSON')
assert.equal(JSON.parse(okRes.out.body).providers.length, 1, 'the served document carries the provider rows')

const lanRes = makeRes()
await overviewRoute.handler(makeReq({ remoteAddress: '192.168.1.20', host: '192.168.1.20:3939' }), lanRes)
assert.equal(lanRes.out.status, 403, 'an unpaired LAN read is refused')
assert.equal(JSON.parse(lanRes.out.body).error, 'forbidden: loopback-only', 'the refusal names the fence')

const crossSiteRes = makeRes()
await overviewRoute.handler(makeReq({ origin: 'https://evil.example', secFetchSite: 'cross-site' }), crossSiteRes)
assert.equal(crossSiteRes.out.status, 403, 'a cross-site browser request is refused')

const pairedCtx = makeCtx({ ...services, remoteWebUiPairing: { isPairedDevice: () => true } })
const pairedService = new AccountGlanceService(pairedCtx)
pairedService.start()
const pairedRoute = makeOverviewRoute(pairedCtx, pairedService)
const pairedRes = makeRes()
await pairedRoute.handler(makeReq({ remoteAddress: '192.168.1.20', host: '192.168.1.20:3939' }), pairedRes)
assert.equal(pairedRes.out.status, 200, 'a live paired device is allowed through the same fence')
await pairedService.stop()

const getRefreshRes = makeRes()
await refreshRoute.handler(makeReq({ method: 'GET' }), getRefreshRes)
assert.equal(getRefreshRes.out.status, 405, 'the refresh route refuses a non-POST verb')

const refreshCalls = stubFetch(PROBE_OK)
const postRes = makeRes()
await refreshRoute.handler(makeReq({ method: 'POST' }), postRes)
assert.equal(postRes.out.status, 200, 'a POST refresh is served')
assert.equal(refreshCalls.length, 1, 'a refresh forces exactly one probe cycle')
assert.equal(JSON.parse(postRes.out.body).providers.length, 1, 'the refresh answers with the fresh overview')

/* Persistence across a restart, and retention of an old day. */

await settleIo()
service.scheduleFlush()
await service.flushLedger()
const ledgerPath = join(DSH_HOME, 'account-glance', 'ledger.json')
assert.equal(existsSync(ledgerPath), true, 'the ledger is written under DSH_HOME')

const raw = JSON.parse(readFileSync(ledgerPath, 'utf8'))
const todayKey = beijingDateKey(PEAK_AT)
assert.equal(raw.days[todayKey]['deepseek-official']['deepseek-v4.1-flash'].calls, 2, 'the DeepSeek calls are filed under their route')
assert.equal(raw.days[todayKey].ali['qwen3.8-max-0902'].calls, 1, 'the non-DeepSeek model on ali keeps its own bucket')
const beforeRestart = service.overview().usage.today.totals
raw.days['2020-01-01'] = { 'deepseek-official': { 'deepseek-v4.1-flash': { ...emptyTotals(), inputTokens: 1, calls: 1 } } }
writeFileSync(ledgerPath, JSON.stringify(raw), 'utf8')

const restarted = new AccountGlanceService(makeCtx(services))
await restarted.loadPersisted()
const reloaded = restarted.overview()
assert.deepEqual(reloaded.usage.today.totals, beforeRestart, 'the ledger survives a restart with the same totals')
assert.equal(reloaded.usage.today.totals.cost, 3, 'the cost column survives a restart')
assert.deepEqual(
  reloaded.usage.days.map((day) => day.date).filter((date) => date === '2020-01-01'),
  [],
  'a day outside retention is pruned on load',
)
await restarted.stop()
await service.stop()

/* Backfill: today's stored-zero DeepSeek usage is repriced from logs; a partial
   read still reprices readable buckets, marks the day and retries. */
const BACKFILL_HOME = mkdtempSync(join(tmpdir(), 'dsag-backfill-'))
const realHome = process.env.DSH_HOME
process.env.DSH_HOME = BACKFILL_HOME
try {
  const backfillNow = Date.parse('2026-12-15T15:00:00+08:00')
  Date.now = () => backfillNow
  for (const name of ['session-backfill-1', 'session-backfill-bad']) {
    const sessionDir = join(BACKFILL_HOME, 'sessions', 'project-x', name)
    mkdirSync(sessionDir, { recursive: true })
    const logPath = join(sessionDir, 'session.v4.jsonl.zstd')
    writeFileSync(logPath, 'not read by the stub')
    utimesSync(logPath, backfillNow / 1000, backfillNow / 1000)
  }
  mkdirSync(join(BACKFILL_HOME, 'account-glance'), { recursive: true })
  writeFileSync(join(BACKFILL_HOME, 'account-glance', 'ledger.json'), JSON.stringify({
    version: 1,
    days: {
      '2026-12-15': {
        ali: {
          'deepseek-v4.1-flash-1214': {
            inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
            reasoningTokens: 0, calls: 2, cost: 0,
          },
        },
        vstec: {
          'deepseek-v4.1-flash-1017': {
            inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
            reasoningTokens: 0, calls: 1, cost: 0,
          },
        },
      },
    },
  }))
  const replayEvents = [
    { type: 'assistant/message', seq: 1, time: Date.parse('2026-12-15T09:00:00+08:00'), data: { message: { source: { kind: 'model', provider: 'ali', model: 'deepseek-v4.1-flash-1214' } }, usage: { inputTokens: 1_000_000 } } },
    { type: 'assistant/message', seq: 2, time: Date.parse('2026-12-15T23:00:00+08:00'), data: { message: { source: { kind: 'model', provider: 'ali', model: 'deepseek-v4.1-flash-1214' } }, usage: { inputTokens: 1_000_000 } } },
    { type: 'assistant/message', seq: 3, time: Date.parse('2026-12-14T23:00:00+08:00'), data: { message: { source: { kind: 'model', provider: 'ali', model: 'deepseek-v4.1-flash-1214' } }, usage: { inputTokens: 9_999_999 } } },
  ]
  const badEvents = [
    { type: 'assistant/message', seq: 1, time: Date.parse('2026-12-15T09:00:00+08:00'), data: { message: { source: { kind: 'model', provider: 'vstec', model: 'deepseek-v4.1-flash-1017' } }, usage: { inputTokens: 1_000_000 } } },
  ]
  let badReadable = false
  const backfillCtx = makeCtx({
    sessionQuery: {
      observeSession: async (id) => {
        if (id === 'session-backfill-1') return { events: replayEvents, dispose() {} }
        if (id === 'session-backfill-bad') {
          if (!badReadable) throw new Error('session log busy')
          return { events: badEvents, dispose() {} }
        }
        return { events: [], dispose() {} }
      },
    },
  })
  stubFetch(PROBE_OK)
  const backfilled = new AccountGlanceService(backfillCtx)
  backfilled.start()
  const partial = await backfilled.refresh()
  assert.equal(partial.usage.today.totals.cost, 3, 'the readable ali bucket is repriced by its own timestamps (peak CNY 2 + off-peak CNY 1)')
  assert.equal(partial.usage.today.totals.calls, 3, 'a partial read keeps the stored vstec call')
  assert.equal(partial.usage.today.totals.inputTokens, 3_000_000, 'the replay does not double-count the stored tokens')
  assert.equal(partial.usage.today.backfill?.complete, false, 'a failed session marks the day partially backfilled')
  assert.equal(partial.usage.today.backfill?.failedSessions, 1, 'the failed session count is reported')
  assert.equal(partial.usage.today.backfill?.attempts, 1, 'the first attempt is recorded')
  assert.ok(backfilled.backfillTimer !== undefined, 'a partial backfill arms a short retry')
  badReadable = true
  await backfilled.backfillTodayCost()
  const recovered = backfilled.overview()
  assert.equal(recovered.usage.today.totals.cost, 5, 'the retry prices the recovered vstec bucket too (CNY 2)')
  assert.equal(recovered.usage.today.totals.calls, 3, 'no calls are double-counted across the retry')
  assert.equal(recovered.usage.today.backfill?.complete, true, 'the day is complete after the retry')
  assert.equal(recovered.usage.today.backfill?.failedSessions, 0, 'no failed sessions remain')
  assert.equal(recovered.usage.today.backfill?.attempts, 2, 'the manual retry is the second attempt')
  assert.equal(backfilled.backfillTimer, undefined, 'the pending retry timer is cleared')
  assert.equal(recovered.billing.clock, 'deepseek', 'the card clock stays the DeepSeek official list-price clock')
  await backfilled.stop()
} finally {
  process.env.DSH_HOME = realHome
  Date.now = realNow
  rmSync(BACKFILL_HOME, { recursive: true, force: true })
}

/* start() applies <DSH_HOME>/account-glance/pricing.json to live calls. */
const OVERRIDE_HOME = mkdtempSync(join(tmpdir(), 'dsag-override-'))
const homeBeforeOverride = process.env.DSH_HOME
process.env.DSH_HOME = OVERRIDE_HOME
try {
  mkdirSync(join(OVERRIDE_HOME, 'account-glance'), { recursive: true })
  writeFileSync(join(OVERRIDE_HOME, 'account-glance', 'pricing.json'), JSON.stringify({ models: { 'deepseek-v4.1-flash-1214': { output: 20 } } }))
  const overrideCtx = makeCtx({})
  stubFetch(PROBE_OK)
  const overridden = new AccountGlanceService(overrideCtx)
  overridden.start()
  await overridden.refresh()
  const overrideSession = { id: 'session-override' }
  Date.now = () => DEC_PEAK
  overrideCtx.emit('session/event', overrideSession, { type: 'request/header', data: { header: { config: { provider: 'ali', model: 'deepseek-v4.1-flash-1214' } } } })
  overrideCtx.emit('session/event', overrideSession, { type: 'assistant/message', data: { usage: { inputTokens: 0, outputTokens: 1_000_000 } } })
  assert.equal(overridden.overview().usage.today.totals.cost, 20, 'start() applies the model override file to live calls')
  await overridden.stop()
} finally {
  resetPricingOverrides()
  process.env.DSH_HOME = homeBeforeOverride
  Date.now = realNow
  rmSync(OVERRIDE_HOME, { recursive: true, force: true })
}

/* ------------------------------------------------------------------ *
 * 5. The host entry point
 * ------------------------------------------------------------------ */

const applyCtx = makeCtx(services)
apply(applyCtx)
assert.deepEqual(
  applyCtx.routes.map((route) => route.path).sort(),
  ['/api/dsh-account-glance/overview', '/api/dsh-account-glance/refresh'],
  'apply() registers exactly the two routes',
)
assert.equal(applyCtx.disposers.length, 1, 'apply() installs one fiber effect')
applyCtx.disposers[0]()
assert.equal(applyCtx.routes.length, 0, 'disposing the fiber unregisters both routes')

/* ------------------------------------------------------------------ *
 * Cleanup
 * ------------------------------------------------------------------ */

Date.now = realNow
globalThis.fetch = realFetch
rmSync(DSH_HOME, { recursive: true, force: true })

console.log('dsh-account-glance host: all checks passed')
console.log('  pricing      peak/off-peak + Beijing day keys')
console.log('  ledger       fold, prune, revival, prototype guard')
console.log('  probe        credentials, parse, failures, origin guard')
console.log('  service      session fold, routes, persistence')
console.log('  entry        lib/index.js apply()')
