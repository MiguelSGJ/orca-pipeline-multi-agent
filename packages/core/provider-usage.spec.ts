import { test } from 'node:test'
import assert from 'node:assert/strict'
import { availabilityFromReading, claudeUsageRefreshAllowed, readingForAccount, windowsFromReading } from './provider-usage'
import { claudeAccountsFromList } from './account-policy'

const NOW = Date.parse('2026-12-15T12:00:00Z')
const window = (usedPercent: number, resetsInMin: number | null, windowMinutes = 300) => ({ usedPercent, windowMinutes, resetsAt: resetsInMin === null ? null : NOW + resetsInMin * 60_000, resetDescription: null })
const reading = (accountId: string | null, fields: object = {}) => ({ provider: 'claude', session: window(20, 60), weekly: window(40, 3000, 10080), fableWeekly: window(100, 3000, 10080), updatedAt: NOW - 1000, error: null, status: 'ok', metadata: { readingAccount: { accountId, runtime: 'host', wslDistro: null } }, ...fields })
const snapshot = (claude: object | null, inactive: object[] = [], codex: object | null = null) => ({ claude: { accounts: [] }, codex: { accounts: [], activeAccountId: null }, rateLimits: { claude, codex, inactiveClaudeAccounts: inactive, inactiveCodexAccounts: [] } })

test('only the authorised account reading is used, active or inactive', () => {
  assert.equal(readingForAccount(snapshot(reading('acct_personal')), 'claude', 'acct_personal')?.status, 'ok')
  assert.equal(readingForAccount(snapshot(reading('acct_work')), 'claude', 'acct_personal'), undefined, 'another account reading is never borrowed')
  const inactive = snapshot(reading('acct_work'), [{ accountId: 'acct_personal', rateLimits: reading('acct_personal', { session: window(100, 30) }), updatedAt: NOW, isFetching: false }])
  assert.equal(availabilityFromReading(readingForAccount(inactive, 'claude', 'acct_personal'), NOW, 95).state, 'exhausted')
  assert.equal(readingForAccount(snapshot(reading(null)), 'claude', 'acct_personal'), undefined, 'System default is not the authorised account')
})

test('windows, thresholds and published resets', () => {
  assert.deepEqual(windowsFromReading(reading('a')).map(item => item.id), ['session', 'weekly'], 'model-specific windows are left out')
  const ok = availabilityFromReading(reading('a'), NOW, 95)
  assert.equal(ok.state, 'available')
  assert.equal(ok.observedAt, NOW - 1000)
  const spent = availabilityFromReading(reading('a', { session: window(100, 45) }), NOW, 95)
  assert.equal(spent.state, 'exhausted')
  assert.equal(spent.resetsAt, NOW + 45 * 60_000)
  assert.equal(availabilityFromReading(reading('a', { session: window(96, 45) }), NOW, 95).state, 'exhausted', 'the scenario threshold applies')
  assert.equal(availabilityFromReading(reading('a', { session: window(96, 45) }), NOW, 99).state, 'available')
  const noReset = availabilityFromReading(reading('a', { weekly: window(100, null, 10080) }), NOW, 95)
  assert.equal(noReset.state, 'exhausted')
  assert.equal(noReset.resetsAt, undefined, 'no reset time is invented')
  assert.equal(availabilityFromReading(reading('a', { session: window(100, -1) }), NOW, 95).state, 'available', 'a window past its reset has room')
})

test('readings Orca could not make are unknown', () => {
  assert.equal(availabilityFromReading(undefined, NOW, 95).state, 'unknown')
  const failed = availabilityFromReading(reading('a', { status: 'error', metadata: { failureKind: 'rate-limited' } }), NOW, 95)
  assert.deepEqual([failed.state, failed.detail], ['unknown', 'Orca usage reading error (rate-limited)'])
  assert.equal(availabilityFromReading(reading('a', { metadata: { apiKeyBilling: true } }), NOW, 95).state, 'unknown')
  assert.equal(availabilityFromReading(reading('a', { session: null, weekly: null }), NOW, 95).state, 'unknown')
})

test('Claude usage is refreshed only when Orca sees no other Claude login', () => {
  const personal = { id: 'acct_personal', email: 'me@example.com' }
  const state = (accounts: object[], extra: object = {}) => claudeAccountsFromList({ accounts, activeAccountId: 'acct_personal', ...extra })
  const authorised = { accountId: 'acct_personal', email: 'me@example.com' }
  assert.deepEqual(claudeUsageRefreshAllowed(state([personal]), authorised), { ok: true })
  assert.equal(claudeUsageRefreshAllowed(state([personal, { id: 'acct_work', email: 'me@corp.example' }]), authorised).ok, false)
  assert.equal(claudeUsageRefreshAllowed(state([personal], { activeAccountId: null }), authorised).ok, false)
  assert.equal(claudeUsageRefreshAllowed(state([personal], { systemDefaultEmail: 'me@corp.example' }), authorised).ok, false)
  assert.equal(claudeUsageRefreshAllowed(state([personal], { systemDefaultEmail: 'ME@example.com' }), authorised).ok, true)
  assert.equal(claudeUsageRefreshAllowed(state([personal]), undefined).ok, false)
})
