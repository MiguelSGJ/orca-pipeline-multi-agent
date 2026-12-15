import type { Attempt, ScenarioStep } from './types'

// Waiting for quota instead of failing a step.
//
// A step whose authorised agents are all at a usage limit keeps its progress
// (worktree, checkpoints, attempt history) and waits. It resumes only when an
// agent's availability is confirmed: a usage reading taken after the limit
// shows room, a published reset time has passed, a temporary rate limit's
// backoff has elapsed, or the user resumes it. No prompt is ever sent to an
// agent just to probe for quota.

export type QuotaWaitConfig = {
  /** Longest a step may wait before it fails for good. */
  maxWaitMinutes: number
  /** How often usage is re-read while waiting (cheap Orca reads, never prompts). */
  recheckMinutes: number
}

export type Availability = {
  state: 'available' | 'exhausted' | 'unknown'
  /** Unix ms when the binding window resets, only when the provider published it. */
  resetsAt?: number
  /** Unix ms of the reading. */
  observedAt?: number
  detail?: string
}

export type QuotaWaitState = {
  since: string
  reason: string
  /** Earliest published reset among the waited agents, Unix ms. */
  until?: number
  nextCheckAt: number
  checks: number
  /** Last published reset per agent, kept across re-reads. */
  resets?: Record<string, number>
  /** Set by an explicit user resume: start the first agent not proven exhausted. */
  manual?: boolean
}

export type QuotaDecision =
  | { kind: 'start'; agent: string; reason: string }
  | { kind: 'wait'; reason: string; until?: number; nextCheckAt: number; resets: Record<string, number> }
  | { kind: 'fail'; reason: string }

/** Attempt reasons that mean "the agent had no quota", not "the work failed". */
export const LIMIT_REASONS = new Set(['quota', 'rate-limit'])
const HARD_ATTEMPT_CAP = 20
const RESET_GRACE_MS = 60_000
const MIN_RECHECK_MS = 30_000

export function isLimitAttempt(attempt: Attempt): boolean {
  return attempt.status === 'failed' && LIMIT_REASONS.has(attempt.reason ?? '')
}

/** Attempts that count against the step's maxAttempts: usage limits do not. */
export function attemptBudgetUsed(attempts: Attempt[]): number {
  return attempts.filter(attempt => !isLimitAttempt(attempt)).length
}

/**
 * The step's agents in priority order. An agent that failed the work itself
 * (not a usage limit) is not tried again by quota recovery.
 */
export function quotaCandidates(step: ScenarioStep, attempts: Attempt[], excluded: ReadonlySet<string> = new Set()): string[] {
  const failedWork = new Set(attempts.filter(attempt => attempt.status === 'failed' && !isLimitAttempt(attempt)).map(attempt => attempt.agent))
  return [step.agent, ...step.fallback].filter((agent, index, all) => all.indexOf(agent) === index && !failedWork.has(agent) && !excluded.has(agent))
}

function lastLimit(attempts: Attempt[], agent: string): Attempt | undefined {
  return attempts.filter(attempt => attempt.agent === agent && isLimitAttempt(attempt)).at(-1)
}

function consecutiveRateLimits(attempts: Attempt[], agent: string): number {
  let count = 0
  for (const attempt of attempts.filter(item => item.agent === agent).reverse()) {
    if (attempt.reason !== 'rate-limit') break
    count++
  }
  return count
}

/** Temporary rate limits back off 1, 2, 4, 8 then 15 minutes. */
export function rateLimitBackoffMs(consecutive: number): number {
  return Math.min(15, 2 ** Math.max(0, consecutive - 1)) * 60_000
}

function finishedAt(attempt: Attempt): number {
  const parsed = Date.parse(attempt.finishedAt ?? attempt.startedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

export function quotaConfig(value: { maxWaitMinutes?: number; recheckMinutes?: number } | undefined): QuotaWaitConfig | undefined {
  if (!value) return undefined
  return { maxWaitMinutes: value.maxWaitMinutes ?? 720, recheckMinutes: value.recheckMinutes ?? 5 }
}

export function decideQuotaStart(input: {
  step: ScenarioStep
  attempts: Attempt[]
  availability: Record<string, Availability>
  now: number
  config: QuotaWaitConfig
  wait?: QuotaWaitState
  excluded?: ReadonlySet<string>
}): QuotaDecision {
  const { step, attempts, availability, now, config, wait } = input
  if (attemptBudgetUsed(attempts) >= step.maxAttempts) return { kind: 'fail', reason: `All ${step.maxAttempts} work attempts of this step were used` }
  if (attempts.length >= HARD_ATTEMPT_CAP) return { kind: 'fail', reason: `Stopped after ${HARD_ATTEMPT_CAP} attempts, most of them at usage limits` }
  if (wait && now - Date.parse(wait.since) >= config.maxWaitMinutes * 60_000) {
    return { kind: 'fail', reason: `Waited ${config.maxWaitMinutes} minutes; no authorised agent became available` }
  }
  const candidates = quotaCandidates(step, attempts, input.excluded)
  if (!candidates.length) return { kind: 'fail', reason: 'No authorised agent is left for this step' }
  const resets: Record<string, number> = { ...(wait?.resets ?? {}) }
  const blocked: string[] = []
  let until: number | undefined
  const hold = (agent: string, at: number | undefined, why: string) => {
    blocked.push(`${agent}: ${why}`)
    if (at !== undefined && at > now && (until === undefined || at < until)) until = at
  }
  for (const agent of candidates) {
    const reading = availability[agent] ?? { state: 'unknown' }
    if (reading.resetsAt !== undefined) resets[agent] = reading.resetsAt
    const limited = lastLimit(attempts, agent)
    if (reading.state === 'exhausted') { hold(agent, reading.resetsAt ?? resets[agent], reading.detail ?? 'usage reading shows the limit'); continue }
    if (wait?.manual) return { kind: 'start', agent, reason: `${agent}: resumed by the user` }
    if (!limited) return { kind: 'start', agent, reason: reading.state === 'available' ? `${agent}: usage reading shows room` : `${agent}: not limited in this step` }
    const limitedAt = finishedAt(limited)
    if (limited.reason === 'rate-limit') {
      const ready = limitedAt + rateLimitBackoffMs(consecutiveRateLimits(attempts, agent))
      if (now >= ready) return { kind: 'start', agent, reason: `${agent}: temporary rate limit backoff elapsed` }
      hold(agent, ready, 'temporary rate limit, backing off'); continue
    }
    if (reading.state === 'available' && (reading.observedAt ?? 0) > limitedAt) return { kind: 'start', agent, reason: `${agent}: a usage reading after the limit shows room` }
    const reset = resets[agent]
    if (reset !== undefined && reset > limitedAt && now >= reset + RESET_GRACE_MS) return { kind: 'start', agent, reason: `${agent}: published reset time passed` }
    hold(agent, reset !== undefined && reset > limitedAt ? reset + RESET_GRACE_MS : undefined, reset !== undefined && reset > limitedAt ? 'waiting for the published reset' : 'limit reached; reset time not published')
  }
  const recheck = now + Math.max(MIN_RECHECK_MS, config.recheckMinutes * 60_000)
  return {
    kind: 'wait',
    reason: `Waiting for quota · ${blocked.join(' · ')}`,
    ...(until !== undefined ? { until } : {}),
    nextCheckAt: until !== undefined ? Math.max(now + MIN_RECHECK_MS, Math.min(until, recheck)) : recheck,
    resets
  }
}
