import { assert, test } from 'orca/testing'
import { OrcaUsageReader } from './usage'
import type { ClaudeIdentityPolicy } from '../packages/core/account-policy'

const NOW = Date.parse('2026-12-15T12:00:00Z')
const POLICY: ClaudeIdentityPolicy = { mode: 'enforce', accountId: 'acct_personal', email: 'me@example.com', organizationUuid: 'org' }
const window = (usedPercent: number, resetsInMin: number) => ({ usedPercent, windowMinutes: 300, resetsAt: NOW + resetsInMin * 60_000, resetDescription: null })
const reading = (accountId: string | null, used: number) => ({ session: window(used, 30), weekly: window(10, 5000), updatedAt: NOW, status: 'ok', error: null, metadata: { readingAccount: { accountId, runtime: 'host', wslDistro: null } } })

function fake(options: { claudeAccounts?: object[]; codexActive?: string | null; fail?: () => boolean } = {}) {
  const calls: string[][] = []
  const call = async (args: string[]) => {
    calls.push(args)
    if (options.fail?.()) throw new Error('runtime unavailable')
    if (args.includes('--agent')) return { accounts: options.claudeAccounts ?? [{ id: 'acct_personal', email: 'me@example.com' }], activeAccountId: 'acct_personal' }
    return { claude: {}, codex: { accounts: [], activeAccountId: options.codexActive ?? 'codex_1' }, rateLimits: { claude: reading('acct_personal', 100), codex: reading(options.codexActive === undefined ? 'codex_1' : options.codexActive, 20), inactiveClaudeAccounts: [], inactiveCodexAccounts: [] } }
  }
  return { call, calls }
}

test('Claude and Codex availability come from one cached Orca snapshot', async () => {
  let time = NOW
  const { call, calls } = fake()
  const reader = new OrcaUsageReader(call, () => POLICY, { read: async () => { throw new Error('fallback must not run') } }, () => time)
  const claude = await reader.availability('claude', 95)
  assert.equal(claude.state, 'exhausted')
  assert.equal(claude.resetsAt, NOW + 30 * 60_000)
  assert.equal((await reader.availability('codex', 95)).state, 'available')
  assert.equal(calls.filter(args => !args.includes('--agent')).length, 1, 'one usage snapshot for both agents')
  time += 61_000
  await reader.availability('codex', 95)
  assert.equal(calls.filter(args => !args.includes('--agent')).length, 2, 'refreshed after the cache expires')
})

test('a saved corporate Claude login stops every usage refresh for Claude', async () => {
  const { call, calls } = fake({ claudeAccounts: [{ id: 'acct_personal', email: 'me@example.com' }, { id: 'acct_work', email: 'me@corp.example' }] })
  const reader = new OrcaUsageReader(call, () => POLICY, undefined, () => NOW)
  const claude = await reader.availability('claude')
  assert.equal(claude.state, 'unknown')
  assert.match(claude.detail ?? '', /other Claude logins/)
  assert.equal(calls.some(args => !args.includes('--agent')), false, 'no refreshing list was requested')
  assert.deepEqual(await reader.read('claude'), [])
})

test('a failing Orca read is unknown and backs off', async () => {
  let time = NOW, failing = true
  const { call, calls } = fake({ fail: () => failing })
  const reader = new OrcaUsageReader(call, () => POLICY, { read: async () => [] }, () => time)
  assert.equal((await reader.availability('claude')).state, 'unknown', 'a failed account list blocks Claude reads')
  assert.equal((await reader.availability('codex')).state, 'unknown')
  const snapshots = () => calls.filter(args => !args.includes('--agent')).length
  assert.equal(snapshots(), 1)
  failing = false
  time += 30_000
  assert.equal((await reader.availability('codex')).state, 'unknown', 'still backing off')
  assert.equal(snapshots(), 1, 'no call during the backoff')
  time += 31_000
  assert.equal((await reader.availability('codex')).state, 'available')
  assert.equal(snapshots(), 2)
})

test('codex app-server is used only for the ~/.codex login Orca would use', async () => {
  const readsByFallback: string[] = []
  const fallback = { read: async (agent: string) => { readsByFallback.push(agent); return [{ id: 'primary', usedPercent: 99, resetsAt: NOW + 60_000, observedAt: NOW }] } }
  const managed = new OrcaUsageReader(fake({ codexActive: 'codex_1' }).call, () => POLICY, fallback, () => NOW)
  assert.equal((await managed.availability('codex')).state, 'available')
  assert.deepEqual(readsByFallback, [])
  const failing = fake({ fail: () => true })
  const system = new OrcaUsageReader(failing.call, () => POLICY, fallback, () => NOW)
  assert.equal((await system.availability('codex', 95)).state, 'exhausted')
  assert.deepEqual(readsByFallback, ['codex'])
})
