import { assert, test } from 'orca/testing'
import { coordinatorFixture, fixtureWorkspace } from './coordinatorFixture'
import { Coordinator } from './coordinator'
import { parseScenario } from './scenario'
import { screenQuotaMessage } from '../packages/core/failover'
import type { Availability } from '../packages/core/quota-wait'
import type { PipelineRun } from './types'

const yaml = `name: wait
objective: wait
quotaWait: { maxWaitMinutes: 120, recheckMinutes: 1 }
steps:
  - id: build
    title: Build
    spec: Work
    agent: codex
    fallback: [claude]
    acceptance: [test]
`

function availabilityReader() {
  const readings: Record<string, Availability> = {}
  const reads: string[] = []
  return {
    readings,
    reads,
    usage: {
      read: async () => [],
      availability: async (agent: string) => { reads.push(agent); return readings[agent] ?? { state: 'unknown' as const } }
    }
  }
}

const LIMIT = "Error: You've hit your usage limit. Try again later."

async function limitRunning(h: ReturnType<typeof coordinatorFixture>, id: string) {
  h.state.output = `partial edits saved\n${LIMIT}`
  h.state.activityDone = true
  await h.coordinator.tick(id)
}

// The real Codex screen: curly apostrophe, a wrapped notice and the idle prompt under it.
const CODEX_SCREEN = `• A cobertura está rodando enquanto finalizo
  o detalhe e os testes da Web.
    ▸ 11 tool calls · Ran npm --prefix web run test
■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/
settings/usage to purchase more credits or try again at 6:55 PM.
  2 background terminals running · /ps to view · /stop to close
› Ask Codex to do anything
  GPT-6-Luna medium · ~/workspace · Coordinate worker task`

test('a limit shown only on the codex screen hands over to claude', async () => {
  const h = coordinatorFixture({ usage: availabilityReader().usage })
  let activity = 'working', reads = 0
  Object.assign(h.client, { workerObservation: async () => ({ activity }), observationIntervalMs: () => 0, workerScreen: async () => { reads += 1; return CODEX_SCREEN } })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  h.state.output = 'Script completed'
  await h.coordinator.tick(run.id)
  assert.equal(reads, 0, 'a working agent is not read twice')
  activity = 'done'; h.state.activityDone = true
  await h.coordinator.tick(run.id)
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude'])
  const [first] = h.coordinator.get(run.id).tasks.build.attempts
  assert.equal(first.reason, 'quota')
  assert.match(first.failure?.message ?? '', /hit your usage limit/)
})

test('an old limit notice does not stop an agent that worked again after it', () => {
  assert.match(screenQuotaMessage(CODEX_SCREEN) ?? '', /usage limit/)
  assert.equal(screenQuotaMessage(`${CODEX_SCREEN}\n• Continuei depois que o limite renovou.\n› Ask Codex`), undefined)
})

test('codex limit hands over to claude in the same task, with the partial progress as handoff', async () => {
  const usage = availabilityReader()
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  assert.deepEqual(h.starts.map(start => start.agent), ['codex'])
  await limitRunning(h, run.id)
  const task = h.coordinator.get(run.id).tasks.build
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude'])
  assert.equal(task.attempts[0].reason, 'quota')
  assert.deepEqual(h.stops, ['dispatch_1'], 'the limited worker is stopped before the next starts')
  assert.equal(h.handoffs.length, 1, 'the agent never sent worker_done; the coordinator hands its output over')
  assert.match(h.handoffs[0], /partial edits saved/)
  assert.equal(task.status, 'retrying')
})

test('both agents limited: the step waits with its progress, never fails, and resumes on confirmed availability', async () => {
  const usage = availabilityReader()
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  await limitRunning(h, run.id)
  await limitRunning(h, run.id)
  let current = h.coordinator.get(run.id)
  let task = current.tasks.build
  assert.equal(h.starts.length, 2)
  assert.equal(task.status, 'pending')
  assert.equal(task.activity, 'waiting-quota')
  assert.ok(task.quotaWait)
  assert.equal(task.quotaWait!.until, undefined, 'no reset time was published, none is invented')
  assert.equal(current.status, 'running', 'the run is not failed while it waits')
  assert.equal(task.attempts.length, 2, 'attempt history is preserved')

  // Not due yet: nothing is read or started.
  usage.readings.codex = { state: 'available', observedAt: Date.now() + 1000 }
  await h.coordinator.tick(run.id)
  assert.equal(h.starts.length, 2)

  // Due: codex has a fresh reading with room, so the primary takes over again.
  task.quotaWait!.nextCheckAt = 0
  await h.coordinator.tick(run.id)
  current = h.coordinator.get(run.id); task = current.tasks.build
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude', 'codex'])
  assert.equal(task.quotaWait, undefined)
  assert.equal(task.attempts.at(-1)!.selectionReason, 'codex: a usage reading after the limit shows room')
  assert.equal(h.saved.at(-1)!.tasks.build.attempts.length, 3)
})

test('a renewed primary never interrupts the secondary while it works', async () => {
  const usage = availabilityReader()
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  await limitRunning(h, run.id)
  usage.readings.codex = { state: 'available', observedAt: Date.now() + 1000 }
  h.state.output = 'claude is editing files'
  h.state.activityDone = false
  await h.coordinator.tick(run.id)
  await h.coordinator.tick(run.id)
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude'])
  assert.deepEqual(h.stops, ['dispatch_1'])
  assert.equal(h.coordinator.get(run.id).tasks.build.attempts.at(-1)!.status, 'running')
})

test('cancelling during a quota wait starts nothing and clears the wait', async () => {
  const usage = availabilityReader()
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  await limitRunning(h, run.id)
  await limitRunning(h, run.id)
  await h.coordinator.cancel(run.id)
  const task = h.coordinator.get(run.id).tasks.build
  assert.equal(h.coordinator.get(run.id).status, 'cancelled')
  assert.equal(task.quotaWait, undefined)
  assert.equal(task.status, 'blocked')
  usage.readings.codex = { state: 'available', observedAt: Date.now() + 1000 }
  await h.coordinator.tick(run.id)
  assert.equal(h.starts.length, 2)
})

test('a user resume starts the first agent not proven exhausted', async () => {
  const usage = availabilityReader()
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  await limitRunning(h, run.id)
  await limitRunning(h, run.id)
  usage.readings.codex = { state: 'exhausted', detail: 'weekly 100%' }
  await h.coordinator.resumeQuotaWait(run.id, 'build')
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude', 'claude'])
  await assert.rejects(h.coordinator.resumeQuotaWait(run.id, 'build'), /not waiting/)
})

test('a waiting step survives a plugin restart and resumes from saved state', async () => {
  const usage = availabilityReader()
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  await limitRunning(h, run.id)
  await limitRunning(h, run.id)
  const saved = structuredClone(h.saved.at(-1)!) as PipelineRun
  assert.ok(saved.tasks.build.quotaWait)

  // A new coordinator, as after Orca reopens: only the persisted run is known.
  const lastDispatch = saved.tasks.build.attempts.at(-1)!.dispatchId
  const restarted = coordinatorFixture({ usage: usage.usage })
  const coordinator = restarted.coordinator as Coordinator
  coordinator.restore([saved], { autoResume: false })
  usage.readings.claude = { state: 'available', observedAt: Date.now() + 1000 }
  coordinator.get(saved.id).tasks.build.quotaWait!.nextCheckAt = 0
  await coordinator.tick(saved.id)
  assert.deepEqual(restarted.starts.map(start => start.agent), ['claude'])
  assert.equal(restarted.starts[0].retryOf, lastDispatch, 'the native retry chain continues')
})

test('waiting gives up after maxWaitMinutes with a clear reason', async () => {
  const usage = availabilityReader()
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  await limitRunning(h, run.id)
  await limitRunning(h, run.id)
  const task = h.coordinator.get(run.id).tasks.build
  task.quotaWait!.since = new Date(Date.now() - 121 * 60_000).toISOString()
  task.quotaWait!.nextCheckAt = 0
  await h.coordinator.tick(run.id)
  assert.equal(task.status, 'failed')
  assert.match(task.error ?? '', /Waited 120 minutes/)
  assert.equal(h.starts.length, 2)
})

test('a failing usage read is unknown, never a reason to start a limited agent', async () => {
  const h = coordinatorFixture({ usage: { read: async () => [], availability: async () => { throw new Error('orca unavailable') } } })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  await limitRunning(h, run.id)
  await limitRunning(h, run.id)
  const task = h.coordinator.get(run.id).tasks.build
  task.quotaWait!.nextCheckAt = 0
  await h.coordinator.tick(run.id)
  assert.equal(h.starts.length, 2)
  assert.equal(task.activity, 'waiting-quota')
})

test('a temporary 429 is a backoff, not exhaustion; context limits stay final', async () => {
  const usage = availabilityReader()
  const solo = `name: s\nobjective: s\nquotaWait: {}\nsteps:\n  - {id: build, title: Build, spec: Work, agent: codex, acceptance: [test]}\n`
  const h = coordinatorFixture({ usage: usage.usage })
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(solo))
  h.state.output = 'API Error: 429 Too Many Requests'
  h.statuses.set('task_build', 'failed')
  await h.coordinator.tick(run.id)
  const task = h.coordinator.get(run.id).tasks.build
  assert.equal(task.attempts[0].reason, 'rate-limit')
  assert.equal(task.activity, 'waiting-quota')
  assert.match(task.waitReason ?? '', /temporary rate limit/)

  const c = coordinatorFixture({ usage: usage.usage })
  const other = await c.coordinator.start(fixtureWorkspace, 'term_1', parseScenario(yaml))
  c.state.output = 'prompt is too long: 230000 tokens > 200000 maximum'
  c.statuses.set('task_build', 'failed')
  await c.coordinator.tick(other.id)
  assert.equal(c.coordinator.get(other.id).tasks.build.status, 'failed')
  assert.equal(c.starts.length, 1, 'switching agents does not fix an oversized context')
})

test('a new-child step keeps one worktree across agents and its checkpoint lands there', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { OrcaClient } = await import('./cli')
  const stepPath = mkdtempSync(join(tmpdir(), 'step-worktree-'))
  const calls: string[][] = []
  const runner = async (_file: string, args: string[]) => {
    calls.push(args)
    const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
    if (args[0] === 'worktree' && args[1] === 'show') return ok({ worktree: { id: args[3] === 'id:wt_1' ? 'wt_1' : 'parent', path: args[3] === 'id:wt_1' ? stepPath : '/work', repoId: 'repo', head: 'abc' } })
    if (args[0] === 'worktree' && args[1] === 'create') return ok({ worktree: { id: 'wt_1', path: stepPath } })
    if (args[0] === 'agent' && args[1] === 'launch') return ok({ outcome: { handle: `term_${args[3]}` } })
    if (args[0] === 'terminal' && args[1] === 'show') { const handle = args[args.indexOf('--terminal') + 1]; return ok({ terminal: { handle, incarnationId: 'i', worktreeId: 'wt_1', worktreePath: stepPath, agentIdentity: handle.replace('term_', ''), connected: true, writable: true } }) }
    if (args[0] === 'orchestration' && args[1] === 'task-list') return ok({ tasks: [{ id: 'task_1', spec: `see .agent-pipeline/artifacts/run_1/build.checkpoint.json` }] })
    if (args[0] === 'orchestration' && args[1] === 'worker-start') return ok({ dispatch: { id: `d_${calls.length}` } })
    return ok({})
  }
  const client = new OrcaClient(runner, 'orca', undefined, { claudeIdentity: () => ({ mode: 'off' }) })
  const step = parseScenario(yaml.replace('    acceptance: [test]', '    acceptance: [test]\n    placement: { host: local, worktree: new-child }')).steps[0]
  const run = { runId: 'run_1', coordinatorHandle: 'coord', workspacePath: '/work', workspaceSelector: 'id:repo::/work', visibleWorkers: true }
  await client.startWorker(run, step, 'task_1', 'codex')
  await client.prepareCheckpoint({ ...run, id: 'p', workspaceId: 'w', scenario: parseScenario(yaml), status: 'running', tasks: {}, createdAt: '', updatedAt: '' } as never, step, 'task_1', 'handoff body')
  await client.startWorker(run, step, 'task_1', 'claude', 'd_prev')
  assert.equal(calls.filter(call => call[0] === 'worktree' && call[1] === 'create').length, 1)
  const launches = calls.filter(call => call[0] === 'agent' && call[1] === 'launch').map(call => call[call.indexOf('--worktree') + 1])
  assert.deepEqual(launches, ['id:wt_1', 'id:wt_1'])
  assert.match(readFileSync(join(stepPath, '.agent-pipeline/artifacts/run_1/build.checkpoint.json'), 'utf8'), /handoff body/)
})
