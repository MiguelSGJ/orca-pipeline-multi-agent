// Provider availability from Orca's own usage readings.
//
// `orca account list --json` returns `rateLimits`: the usage Orca already reads
// for its status bar, per provider and per saved account, with reset times when
// the provider publishes them. The Pipeline never reads credentials or calls a
// provider endpoint; it only interprets Orca's snapshot, and only the reading
// that belongs to the authorised account.

import type { Availability } from './quota-wait'
import type { UsageWindow } from './quota'
import type { ClaudeAccountsSnapshot } from './account-policy'

type Raw = Record<string, unknown>

function record(value: unknown): Raw {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {}
}

/** Orca's plan windows that bound general work; model-specific windows are left out. */
const WINDOWS = ['session', 'weekly', 'monthly'] as const

export function windowsFromReading(reading: unknown): UsageWindow[] {
  const raw = record(reading)
  const observedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : 0
  return WINDOWS.flatMap(id => {
    const window = record(raw[id])
    if (typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return []
    return [{ id, usedPercent: window.usedPercent, ...(typeof window.resetsAt === 'number' ? { resetsAt: window.resetsAt } : {}), observedAt }]
  })
}

/** The reading Orca made with the given account's login; undefined when there is none. */
export function readingForAccount(snapshot: unknown, agent: 'claude' | 'codex', accountId: string | null): Raw | undefined {
  const root = record(snapshot)
  const result = 'result' in root ? record(root.result) : root
  const limits = record(result.rateLimits)
  const active = record(limits[agent])
  const reader = record(record(active.metadata).readingAccount)
  if (Object.keys(active).length && (reader.accountId ?? null) === accountId && (reader.runtime ?? 'host') === 'host') return active
  if (accountId === null) return undefined
  const inactive = limits[agent === 'claude' ? 'inactiveClaudeAccounts' : 'inactiveCodexAccounts']
  const entry = Array.isArray(inactive) ? inactive.map(record).find(item => item.accountId === accountId) : undefined
  return entry && Object.keys(record(entry.rateLimits)).length ? record(entry.rateLimits) : undefined
}

/** Interprets one reading. Anything Orca could not read is unknown, never available. */
export function availabilityFromReading(reading: Raw | undefined, now: number, threshold: number): Availability {
  if (!reading) return { state: 'unknown', detail: 'Orca has no usage reading for this account' }
  if (reading.status !== 'ok') return { state: 'unknown', detail: `Orca usage reading ${String(reading.status ?? 'missing')}${typeof record(reading.metadata).failureKind === 'string' ? ` (${String(record(reading.metadata).failureKind)})` : ''}` }
  if (record(reading.metadata).apiKeyBilling === true) return { state: 'unknown', detail: 'API-key billing has no plan windows' }
  const windows = windowsFromReading(reading)
  if (!windows.length) return { state: 'unknown', detail: 'Orca reported no plan windows' }
  const observedAt = typeof reading.updatedAt === 'number' ? reading.updatedAt : undefined
  const spent = windows.filter(window => window.usedPercent >= threshold && (window.resetsAt === undefined || window.resetsAt > now))
  const describe = (items: UsageWindow[]) => items.map(window => `${window.id} ${Math.round(window.usedPercent)}%`).join(', ')
  if (spent.length) {
    const resets = spent.map(window => window.resetsAt)
    return {
      state: 'exhausted',
      ...(observedAt !== undefined ? { observedAt } : {}),
      // Room returns only when every spent window has reset; with one unknown reset there is no time to give.
      ...(resets.every((value): value is number => value !== undefined) ? { resetsAt: Math.max(...resets) } : {}),
      detail: describe(spent)
    }
  }
  return { state: 'available', ...(observedAt !== undefined ? { observedAt } : {}), detail: describe(windows) }
}

/**
 * `orca account list --json` asks Orca to refresh stale readings, which can
 * include every Claude login Orca can see. It is used for Claude only when the
 * authorised account is the only Claude login visible to Orca.
 */
export function claudeUsageRefreshAllowed(state: ClaudeAccountsSnapshot | undefined, authorised: { accountId?: string; email?: string } | undefined): { ok: boolean; reason?: string } {
  if (!authorised?.accountId || !authorised.email) return { ok: false, reason: 'no authorised Claude account is configured' }
  if (!state) return { ok: false, reason: 'Orca did not list its Claude accounts' }
  const others = state.accounts.filter(account => account.id !== authorised.accountId)
  if (others.length) return { ok: false, reason: 'other Claude logins are saved in Orca; their usage is never refreshed on the Pipeline\'s behalf' }
  if (state.activeAccountId !== authorised.accountId) return { ok: false, reason: 'Orca has another Claude login selected' }
  if (state.systemDefaultEmail && state.systemDefaultEmail.toLowerCase() !== authorised.email.toLowerCase()) return { ok: false, reason: 'the System default Claude login is another account' }
  return { ok: true }
}
