import { assert, test } from 'orca/testing'
import { coordinatorFixture, fixtureWorkspace } from './coordinatorFixture'
import { parseScenario } from './scenario'
import type { Availability } from '../packages/core/quota-wait'

const LIMIT = "Error: You've hit your usage limit."

function harness(readings: Record<string, Availability> = {}) {
  const h = coordinatorFixture({ usage: { read: async () => [], availability: async (agent: string) => readings[agent] ?? { state: 'unknown' } } })
  const completed: { taskId: string; result: string }[] = []
  Object.assign(h.client, { completeTask: async (_run: string, _owner: string, taskId: string, result: string) => { completed.push({ taskId, result }); h.statuses.set(taskId, 'completed') } })
  return { h, completed }
}

const yaml = (fallback: string, extra = '') => parseScenario(`name: r
objective: r
quotaWait: { maxWaitMinutes: 60, recheckMinutes: 1 }
steps:
  - id: build
    title: Build
    spec: Work
    agent: codex
    fallback: ${fallback}
    reviewAgent: claude
    acceptance: [test]
${extra}`)

async function failoverThenFinish(h: ReturnType<typeof coordinatorFixture>, runId: string) {
  h.state.output = LIMIT; h.state.activityDone = true
  await h.coordinator.tick(runId)
  h.state.activityDone = false
  h.statuses.set('task_build', 'completed')
  await h.coordinator.tick(runId)
}

test('without failover the configured reviewer reviews', async () => {
  const { h } = harness()
  const run = await h.coordinator.start(fixtureWorkspace, 'term', yaml('[claude]'))
  h.statuses.set('task_build', 'completed')
  await h.coordinator.tick(run.id)
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude'])
})

test('claude finishing codex work cannot approve it: a person is asked instead', async () => {
  const { h, completed } = harness()
  const run = await h.coordinator.start(fixtureWorkspace, 'term', yaml('[claude]'))
  await failoverThenFinish(h, run.id)
  const evidence = h.coordinator.get(run.id).tasks['build-evidence']
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude'], 'claude never starts as its own reviewer')
  assert.equal(evidence.status, 'blocked')
  assert.deepEqual(evidence.humanReview?.contributors.sort(), ['claude', 'codex'])
  assert.equal(evidence.gateId, evidence.humanReview?.gateId, 'the existing decision UI resolves it')
  assert.match(String([...h.gates.values()][0]?.id), /gate_task_build-evidence/)
  await h.coordinator.resolveGate(run.id, 'build-evidence', 'approve')
  assert.equal(h.coordinator.get(run.id).tasks['build-evidence'].status, 'done')
  assert.equal(completed.length, 1)
  assert.match(completed[0].result, /"provenance":"human_review"/)
  assert.equal(h.coordinator.get(run.id).status, 'done')
})

test('a rejected human review blocks the change', async () => {
  const { h } = harness()
  const run = await h.coordinator.start(fixtureWorkspace, 'term', yaml('[claude]'))
  await failoverThenFinish(h, run.id)
  await h.coordinator.resolveGate(run.id, 'build-evidence', 'reject')
  assert.equal(h.coordinator.get(run.id).tasks['build-evidence'].status, 'failed')
  assert.match(h.coordinator.get(run.id).tasks['build-evidence'].error ?? '', /Human review rejected/)
})

test('an eligible reviewer that did not contribute takes over the review', async () => {
  const { h } = harness()
  const run = await h.coordinator.start(fixtureWorkspace, 'term', yaml('[claude, kimi]'))
  await failoverThenFinish(h, run.id)
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude', 'kimi'])
  assert.equal(h.coordinator.get(run.id).tasks['build-evidence'].humanReview, undefined)
})

test('the eligible reviewer at its limit makes the review wait, not weaken', async () => {
  const { h } = harness({ kimi: { state: 'exhausted', detail: 'session 100%' } })
  const run = await h.coordinator.start(fixtureWorkspace, 'term', yaml('[claude, kimi]'))
  await failoverThenFinish(h, run.id)
  const evidence = h.coordinator.get(run.id).tasks['build-evidence']
  assert.equal(evidence.activity, 'waiting-quota')
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude'])
})

test('independentOf applies the same rule to validation and consensus steps', async () => {
  const { h } = harness()
  const run = await h.coordinator.start(fixtureWorkspace, 'term', parseScenario(`name: v
objective: v
steps:
  - {id: impl, title: Impl, spec: A, agent: claude, acceptance: [t]}
  - {id: validate, title: Validate, spec: B, agent: claude, fallback: [codex], needs: [impl], independentOf: [impl], acceptance: [t]}
`))
  h.statuses.set('task_impl', 'completed')
  await h.coordinator.tick(run.id)
  assert.deepEqual(h.starts.map(start => start.agent), ['claude', 'codex'])
  assert.throws(() => parseScenario(`name: x\nobjective: x\nsteps:\n  - {id: a, title: A, spec: A, agent: codex, independentOf: [nope], acceptance: [t]}\n`), /independentOf/)
})
