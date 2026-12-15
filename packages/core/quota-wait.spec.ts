import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attemptBudgetUsed, decideQuotaStart, quotaCandidates, rateLimitBackoffMs, type QuotaWaitConfig } from './quota-wait'
import { classifyFailure, isLimitKind, liveQuotaMessage } from './failover'
import { availabilityFromWindows } from './quota'
import { parseScenario, serializeScenario } from './scenario'
import type { Attempt } from './types'

const scenario = parseScenario(`name: wait
objective: wait
quotaWait: { maxWaitMinutes: 60, recheckMinutes: 2 }
steps:
  - id: build
    title: Build
    spec: Work
    agent: codex
    fallback: [claude]
    maxAttempts: 2
    acceptance: [test]
`)
const step = scenario.steps[0]
const config: QuotaWaitConfig = scenario.quotaWait!
const T0 = Date.parse('2026-12-15T12:00:00Z')
const at = (minutes: number) => T0 + minutes * 60_000
const iso = (minutes: number) => new Date(at(minutes)).toISOString()
const limited = (agent: string, minute: number, reason = 'quota'): Attempt => ({ dispatchId: `d_${agent}_${minute}`, agent, status: 'failed', reason, startedAt: iso(minute - 1), finishedAt: iso(minute) })

test('quotaWait parses with bounds and survives a YAML roundtrip', () => {
  assert.deepEqual(scenario.quotaWait, { maxWaitMinutes: 60, recheckMinutes: 2 })
  assert.deepEqual(parseScenario(serializeScenario(scenario)).quotaWait, scenario.quotaWait)
  assert.equal(parseScenario(`name: x\nobjective: x\nsteps:\n  - {id: a, title: A, spec: A, agent: codex, acceptance: [t]}\n`).quotaWait, undefined, 'existing scenarios keep failing fast')
  assert.throws(() => parseScenario(`name: x\nobjective: x\nquotaWait: { maxWaitMinutes: 0 }\nsteps:\n  - {id: a, title: A, spec: A, agent: codex, acceptance: [t]}\n`), /quotaWait.maxWaitMinutes/)
})

test('limit classification separates exhaustion, temporary throttles, context, auth and provider trouble', () => {
  assert.equal(classifyFailure("You've hit your usage limit. Upgrade or try again at 3:05 PM."), 'quota')
  assert.equal(classifyFailure('Claude usage limit reached. Your limit will reset at 6pm'), 'quota')
  assert.equal(classifyFailure('HTTP 429 insufficient_quota'), 'quota')
  assert.equal(classifyFailure('weekly limit reached'), 'quota')
  assert.equal(classifyFailure('HTTP 429'), 'rate-limit', 'an isolated 429 is not exhaustion')
  assert.equal(classifyFailure('Rate limited: too many requests, retry later'), 'rate-limit')
  assert.equal(classifyFailure('prompt is too long: 230000 tokens > 200000 maximum'), 'context')
  assert.equal(classifyFailure('context_length_exceeded'), 'context')
  assert.equal(classifyFailure('401 unauthorized'), 'auth')
  assert.equal(classifyFailure('API Error: 529 overloaded'), 'network')
  assert.equal(classifyFailure('tests failed'), 'unknown')
  assert.equal(isLimitKind('context'), false)
  assert.equal(liveQuotaMessage('npm test\n  expected 429 got 200\n>'), undefined, 'a 429 in test output is not a live limit')
})

test('usage limits do not consume the attempt budget', () => {
  const attempts = [limited('codex', 1), limited('claude', 2), { ...limited('codex', 3), reason: 'unknown' }]
  assert.equal(attemptBudgetUsed(attempts), 1)
  assert.deepEqual(quotaCandidates(step, attempts), ['claude'], 'an agent that failed the work is not retried for quota')
})

test('codex limit hands over to claude; both limited waits; unknown data never counts as available', () => {
  const first = decideQuotaStart({ step, attempts: [limited('codex', 0)], availability: {}, now: at(1), config })
  assert.deepEqual(first.kind === 'start' && first.agent, 'claude')
  const both = decideQuotaStart({ step, attempts: [limited('codex', 0), limited('claude', 5)], availability: { codex: { state: 'unknown' }, claude: { state: 'unknown' } }, now: at(6), config })
  assert.equal(both.kind, 'wait')
  assert.equal(both.kind === 'wait' && both.until, undefined, 'no reset time is invented')
  assert.equal(both.kind === 'wait' && both.nextCheckAt, at(8))
})

test('claude limit hands over to codex', () => {
  const reverse = parseScenario(`name: r\nobjective: r\nquotaWait: {}\nsteps:\n  - {id: a, title: A, spec: A, agent: claude, fallback: [codex], acceptance: [t]}\n`)
  const decision = decideQuotaStart({ step: reverse.steps[0], attempts: [limited('claude', 0)], availability: {}, now: at(1), config: reverse.quotaWait! })
  assert.deepEqual(decision.kind === 'start' && decision.agent, 'codex')
})

test('a wait resumes on a fresh reading, on a published reset, or on user resume', () => {
  const attempts = [limited('codex', 0), limited('claude', 5)]
  const resets = { codex: at(30) }
  const stale = decideQuotaStart({ step, attempts, availability: { codex: { state: 'available', observedAt: at(-10) } }, now: at(10), config })
  assert.equal(stale.kind, 'wait', 'a reading older than the limit proves nothing')
  const fresh = decideQuotaStart({ step, attempts, availability: { codex: { state: 'available', observedAt: at(12) } }, now: at(12), config })
  assert.deepEqual(fresh.kind === 'start' && fresh.agent, 'codex', 'the primary agent is preferred once available')
  const waiting = decideQuotaStart({ step, attempts, availability: { codex: { state: 'exhausted', resetsAt: at(30), observedAt: at(9) } }, now: at(10), config })
  assert.equal(waiting.kind === 'wait' && waiting.until, at(30))
  const afterReset = decideQuotaStart({ step, attempts, availability: { codex: { state: 'unknown' } }, now: at(32), config, wait: { since: iso(6), reason: '', nextCheckAt: 0, checks: 1, resets } })
  assert.deepEqual(afterReset.kind === 'start' && afterReset.agent, 'codex')
  const manual = decideQuotaStart({ step, attempts, availability: {}, now: at(11), config, wait: { since: iso(6), reason: '', nextCheckAt: 0, checks: 1, manual: true } })
  assert.deepEqual(manual.kind === 'start' && manual.agent, 'codex')
  const manualExhausted = decideQuotaStart({ step, attempts, availability: { codex: { state: 'exhausted' }, claude: { state: 'exhausted' } }, now: at(11), config, wait: { since: iso(6), reason: '', nextCheckAt: 0, checks: 1, manual: true } })
  assert.equal(manualExhausted.kind, 'wait', 'resume never overrides a reading that shows the limit')
})

test('temporary rate limits back off on the same agent', () => {
  assert.equal(rateLimitBackoffMs(1), 60_000)
  assert.equal(rateLimitBackoffMs(9), 15 * 60_000)
  const solo = parseScenario(`name: s\nobjective: s\nquotaWait: {}\nsteps:\n  - {id: a, title: A, spec: A, agent: codex, acceptance: [t]}\n`)
  const early = decideQuotaStart({ step: solo.steps[0], attempts: [limited('codex', 0, 'rate-limit')], availability: {}, now: at(0.5), config })
  assert.equal(early.kind === 'wait' && early.until, at(1))
  const later = decideQuotaStart({ step: solo.steps[0], attempts: [limited('codex', 0, 'rate-limit')], availability: {}, now: at(1), config })
  assert.deepEqual(later.kind === 'start' && later.agent, 'codex')
})

test('waiting has a limit and failures that are not limits stay final', () => {
  const attempts = [limited('codex', 0), limited('claude', 5)]
  const timeout = decideQuotaStart({ step, attempts, availability: {}, now: at(70), config, wait: { since: iso(6), reason: '', nextCheckAt: 0, checks: 9 } })
  assert.equal(timeout.kind, 'fail')
  const spent = decideQuotaStart({ step, attempts: [{ ...limited('codex', 0), reason: 'unknown' }, { ...limited('claude', 1), reason: 'unknown' }], availability: {}, now: at(2), config })
  assert.equal(spent.kind, 'fail')
})

test('usage windows map to availability without inventing data', () => {
  assert.deepEqual(availabilityFromWindows([], at(0), 95), { state: 'unknown' })
  const exhausted = availabilityFromWindows([{ id: 'session', usedPercent: 100, resetsAt: at(30), observedAt: at(0) }, { id: 'weekly', usedPercent: 40, resetsAt: at(900), observedAt: at(0) }], at(1), 95)
  assert.equal(exhausted.state, 'exhausted')
  assert.equal(exhausted.resetsAt, at(30))
  assert.equal(availabilityFromWindows([{ id: 'session', usedPercent: 10, observedAt: at(0) }], at(1), 95).state, 'available')
})
