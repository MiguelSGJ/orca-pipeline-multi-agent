import { assert, test } from 'orca/testing'
import { OrcaClient, type CommandResult } from './cli'
import { MemoryMutationJournal } from './mutations'
import { parseScenario } from './scenario'
import { coordinatorFixture, fixtureWorkspace } from './coordinatorFixture'
import type { ClaudeIdentityPolicy } from '../packages/core/account-policy'

const PERSONAL = { id: 'acct_personal', email: 'me@example.com', organizationUuid: '11111111-1111-1111-1111-111111111111', home: '/Users/me/orca/claude/acct_personal', authMethod: 'subscription-oauth', managedAuthRuntime: 'host', lastAuthenticatedAt: 5 }
const CORPORATE = { id: 'acct_work', email: 'me@corp.example', organizationUuid: '22222222-2222-2222-2222-222222222222', home: '/Users/me/orca/claude/acct_work', authMethod: 'subscription-oauth', managedAuthRuntime: 'host', lastAuthenticatedAt: 5 }
const POLICY: ClaudeIdentityPolicy = { mode: 'enforce', accountId: PERSONAL.id, email: PERSONAL.email, organizationUuid: PERSONAL.organizationUuid }

const scenario = (placement = '{ host: local, worktree: current }') => parseScenario(`name: guard
objective: guard
steps:
  - id: build
    title: Build
    spec: Work
    agent: codex
    fallback: [claude]
    acceptance: [test]
    placement: ${placement}
`)

type Fake = {
  accounts?: () => object[] | 'fail'
  agentIdentity?: string
  incarnation?: () => string
}

function fakeOrca(fake: Fake = {}) {
  const calls: string[][] = []
  let terminals = 0, worktrees = 0
  const result = (value: unknown): CommandResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result: value }), stderr: '' })
  const runner = async (_file: string, args: string[]): Promise<CommandResult> => {
    calls.push(args)
    const [group, verb] = args
    if (group === 'account' && verb === 'list') {
      const accounts = fake.accounts?.() ?? [CORPORATE, PERSONAL]
      if (accounts === 'fail') return { code: 1, stdout: JSON.stringify({ ok: false, error: { message: 'runtime unavailable' } }), stderr: '' }
      return result({ accounts, activeAccountId: CORPORATE.id, systemDefaultHome: '/Users/me/.claude' })
    }
    if (group === 'worktree' && verb === 'show') return result({ worktree: { id: 'wt_parent', path: args[3] === 'id:wt_step_1' ? '/work/.wt/step' : '/work', repoId: 'repo_1', head: 'abc123' } })
    if (group === 'worktree' && verb === 'create') { worktrees++; return result({ worktree: { id: `wt_step_${worktrees}`, path: '/work/.wt/step' } }) }
    if (group === 'terminal' && verb === 'create') { terminals++; return result({ terminal: { handle: `term_${terminals}`, worktreeId: 'wt' } }) }
    if (group === 'terminal' && verb === 'show') {
      const handle = args[args.indexOf('--terminal') + 1]
      const path = calls.find(call => call[0] === 'terminal' && call[1] === 'create')?.[3] === 'id:wt_step_1' ? '/work/.wt/step' : '/work'
      const launched = calls.find(call => call[0] === 'agent' && call[1] === 'launch')
      const agentIdentity = handle === 'term_agent' && launched ? launched[launched.indexOf('--agent') + 1] : fake.agentIdentity ?? 'claude'
      return result({ terminal: { handle, incarnationId: fake.incarnation?.() ?? 'inc_1', worktreeId: 'wt', worktreePath: path, agentIdentity, connected: true, writable: true } })
    }
    if (group === 'terminal') return result({ close: { handle: args[3], ptyKilled: true } })
    if (group === 'agent' && verb === 'launch') return result({ outcome: { handle: 'term_agent' } })
    if (group === 'orchestration' && verb === 'worker-start') return result({ dispatch: { id: 'dispatch_1' } })
    return result({})
  }
  return { runner, calls }
}

const run = { runId: 'run_1', coordinatorHandle: 'term_coord', workspacePath: '/work', workspaceSelector: 'id:repo::/work', visibleWorkers: true }

test('the corporate account is never launched, even when Orca has it selected', async () => {
  const { runner, calls } = fakeOrca({ accounts: () => [CORPORATE] })
  const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => POLICY })
  await assert.rejects(client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), (error: unknown) =>
    (error as { startOutcome?: string }).startOutcome === 'rejected' && (error as { identityRefusal?: string }).identityRefusal === 'account-missing')
  assert.equal(calls.some(call => call[0] === 'terminal' || call[0] === 'agent' || call[1] === 'worker-start'), false)
})

test('an unknown identity or a failing account list refuses the launch', async () => {
  for (const accounts of [() => 'fail' as const, () => [{ ...PERSONAL, organizationUuid: null }]]) {
    const { runner, calls } = fakeOrca({ accounts })
    const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => POLICY })
    await assert.rejects(client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), /Claude identity not verified/)
    assert.equal(calls.some(call => call[0] === 'terminal' || call[1] === 'worker-start'), false)
  }
  const incomplete = new OrcaClient(fakeOrca().runner, 'orca', undefined, { claudeIdentity: () => ({ mode: 'enforce' }) })
  await assert.rejects(incomplete.startWorker(run, scenario().steps[0], 'task_1', 'claude'), /policy-incomplete/)
})

test('a verified Claude start pins the personal folder and dispatches into that terminal', async () => {
  const { runner, calls } = fakeOrca()
  const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => POLICY })
  assert.equal(await client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), 'dispatch_1')
  const create = calls.find(call => call[0] === 'terminal' && call[1] === 'create')!
  const command = create[create.indexOf('--command') + 1]
  assert.ok(command.includes(`export CLAUDE_CONFIG_DIR='${PERSONAL.home}'`))
  assert.ok(command.includes('unset CLAUDE_CODE_USE_BEDROCK'))
  assert.ok(!command.includes(CORPORATE.home))
  assert.equal(calls.some(call => call[0] === 'agent' && call[1] === 'launch'), false, 'Orca account routing is bypassed, not trusted')
  assert.equal(calls.filter(call => call[0] === 'account').length, 2, 'identity is checked before and after the agent starts')
  const start = calls.find(call => call[1] === 'worker-start')!
  assert.equal(start[start.indexOf('--terminal') + 1], 'term_1')
  assert.equal(start.includes('--agent'), false)
})

test('Codex keeps the native launcher; Claude with the policy off keeps it too', async () => {
  const codex = fakeOrca()
  await new OrcaClient(codex.runner, 'orca', undefined, { claudeIdentity: () => POLICY }).startWorker(run, scenario().steps[0], 'task_1', 'codex')
  assert.ok(codex.calls.some(call => call[0] === 'agent' && call[1] === 'launch'))
  assert.equal(codex.calls.some(call => call[0] === 'account'), false)
  const off = fakeOrca()
  await new OrcaClient(off.runner, 'orca', undefined, { claudeIdentity: () => ({ mode: 'off' }) }).startWorker(run, scenario().steps[0], 'task_1', 'claude')
  assert.ok(off.calls.some(call => call[0] === 'agent' && call[1] === 'launch'))
})

test('a refused guard leaves no dispatch: Claude never became the terminal agent', async () => {
  const { runner, calls } = fakeOrca({ agentIdentity: 'shell' })
  const journal = new MemoryMutationJournal()
  const client = new OrcaClient(runner, 'orca', journal, { claudeIdentity: () => POLICY })
  await assert.rejects(client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), (error: unknown) => (error as { startOutcome?: string }).startOutcome === 'rejected')
  assert.equal(calls.some(call => call[1] === 'worker-start'), false)
  const receipts = await journal.list()
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].status, 'failed')
  // A later attempt with the same identity does not create a second terminal.
  await assert.rejects(client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), /refused|did not start/)
  assert.equal(calls.filter(call => call[0] === 'terminal' && call[1] === 'create').length, 1)
})

test('an explicit retry forgets the refusal and launches again under the guard', async () => {
  const { runner, calls } = fakeOrca({ agentIdentity: 'shell' })
  const journal = new MemoryMutationJournal()
  const client = new OrcaClient(runner, 'orca', journal, { claudeIdentity: () => POLICY })
  await assert.rejects(client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), /refused|did not start/)
  assert.equal((await journal.list()).length, 1)
  // Only a person's retry forgets the refusal; the launcher still proves the identity.
  await client.clearRefusedLaunch(run.runId, 'task_1', undefined, 'claude')
  assert.deepEqual(await journal.list(), [])
  await assert.rejects(client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), /did not start/)
  assert.equal(calls.filter(call => call[0] === 'terminal' && call[1] === 'create').length, 2)
  assert.equal(calls.some(call => call[1] === 'worker-start'), false)
})

test('an account change while Claude starts closes the terminal and sends no task', async () => {
  let reads = 0
  const { runner, calls } = fakeOrca({ accounts: () => ++reads === 1 ? [PERSONAL] : [{ ...PERSONAL, organizationUuid: CORPORATE.organizationUuid }] })
  const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => POLICY })
  await assert.rejects(client.startWorker(run, scenario().steps[0], 'task_1', 'claude'), /changed while the guarded terminal started/)
  assert.ok(calls.some(call => call[0] === 'terminal' && call[1] === 'close'))
  assert.equal(calls.some(call => call[1] === 'worker-start'), false)
})

test('remote Claude placement is refused before any remote call', async () => {
  const { runner, calls } = fakeOrca()
  const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => POLICY })
  const remote = scenario('{ host: server, worktree: new-top-level, repo: id:repo }').steps[0]
  await assert.rejects(client.startWorker(run, remote, 'task_1', 'claude'), /only for local workers/)
  assert.equal(calls.length, 0)
})

test('a new-child step gets one pipeline worktree that later attempts reuse', async () => {
  const { runner, calls } = fakeOrca()
  const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => POLICY })
  const step = scenario('{ host: local, worktree: new-child }').steps[0]
  const first = await client.stepWorktree(run, step)
  const second = await client.stepWorktree(run, step)
  assert.deepEqual(first, { selector: 'id:wt_step_1', path: '/work/.wt/step' })
  assert.deepEqual(second, first)
  assert.equal(calls.filter(call => call[0] === 'worktree' && call[1] === 'create').length, 1)
  const create = calls.find(call => call[1] === 'create' && call[0] === 'worktree')!
  assert.equal(create[create.indexOf('--parent-worktree') + 1], 'id:repo::/work')
})

test('a restarted guarded terminal is no longer trusted', async () => {
  let incarnation = 'inc_1'
  const { runner } = fakeOrca({ incarnation: () => incarnation })
  const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => POLICY })
  await client.startWorker(run, scenario().steps[0], 'task_1', 'claude')
  assert.deepEqual(await client.verifyGuardedAttempt('run_1', 'task_1'), { ok: true })
  incarnation = 'inc_2'
  const after = await client.verifyGuardedAttempt('run_1', 'task_1')
  assert.equal(after.ok, false)
  assert.match(after.reason ?? '', /restarted/)
})

test('the coordinator stops a guarded worker whose identity is lost and never falls back', async () => {
  for (const verify of [async () => ({ ok: false, reason: 'organization changed' }), async () => { throw new Error('guard crashed') }]) {
    const fixture = coordinatorFixture()
    Object.assign(fixture.client, { guardsAgent: (agent: string) => agent === 'claude', verifyGuardedAttempt: verify })
    const source = parseScenario(`name: g\nobjective: g\nsteps:\n  - id: build\n    title: Build\n    spec: Work\n    agent: claude\n    fallback: [codex]\n    acceptance: [test]\n`)
    const started = await fixture.coordinator.start(fixtureWorkspace, 'term_1', source)
    fixture.state.output = 'working'
    await fixture.coordinator.tick(started.id)
    const run = fixture.coordinator.get(started.id)
    assert.equal(run.status, 'failed')
    assert.equal(run.tasks.build.status, 'failed')
    assert.equal(run.tasks.build.attempts[0].reason, 'identity')
    assert.match(run.tasks.build.error ?? '', /account safety/)
    assert.deepEqual(fixture.stops, ['dispatch_1'])
    assert.deepEqual(fixture.starts.map(start => start.agent), ['claude'], 'no fallback agent was started')
  }
})
