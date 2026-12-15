import { assert, test } from 'orca/testing'
import { coordinatorFixture, fixtureWorkspace } from './coordinatorFixture'
import { parseScenario } from './scenario'
import type { Availability } from '../packages/core/quota-wait'
import type { AgentOverride } from '../packages/core/agent-priority'

const scenario = (policy: string) => parseScenario(`name: p
objective: p
agentPriority: [codex, claude]
returnPolicy: ${policy}
quotaWait: { maxWaitMinutes: 60, recheckMinutes: 1 }
steps:
  - {id: one, title: One, spec: A, agent: claude, fallback: [codex], acceptance: [t]}
  - {id: two, title: Two, spec: B, agent: claude, fallback: [codex], needs: [one], acceptance: [t]}
  - {id: three, title: Three, spec: C, agent: claude, fallback: [codex], needs: [two], acceptance: [t]}
`)

function setup(policy: string, saved?: AgentOverride) {
  const readings: Record<string, Availability> = {}
  let stored = saved
  const h = coordinatorFixture({
    usage: { read: async () => [], availability: async (agent: string) => readings[agent] ?? { state: 'unknown' } },
    preferences: { loadOverride: async () => stored, saveOverride: async (value?: AgentOverride) => { stored = value } }
  })
  return { h, readings, stored: () => stored }
}

async function finish(h: ReturnType<typeof coordinatorFixture>, runId: string, taskId: string) {
  h.statuses.set(taskId, 'completed')
  await h.coordinator.tick(runId)
}

async function limitFirstStep(h: ReturnType<typeof coordinatorFixture>, runId: string) {
  h.state.output = "Error: You've hit your usage limit."
  h.state.activityDone = true
  await h.coordinator.tick(runId)
  h.state.activityDone = false
}

test('codex is the primary by priority even when a step lists claude first', async () => {
  const { h } = setup('next-step')
  await h.coordinator.start(fixtureWorkspace, 'term', scenario('next-step'))
  assert.deepEqual(h.starts.map(start => start.agent), ['codex'])
})

test('next-step: claude covers the limit, codex takes the next step once available', async () => {
  const { h, readings } = setup('next-step')
  const run = await h.coordinator.start(fixtureWorkspace, 'term', scenario('next-step'))
  await limitFirstStep(h, run.id)
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude'])
  readings.codex = { state: 'available', observedAt: Date.now() + 1000 }
  await finish(h, run.id, 'task_one')
  assert.equal(h.coordinator.get(run.id).agentOverride, undefined)
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude', 'codex'])
})

test('after-workflow: the substitute keeps every remaining step of this run', async () => {
  const { h, readings } = setup('after-workflow')
  const run = await h.coordinator.start(fixtureWorkspace, 'term', scenario('after-workflow'))
  await limitFirstStep(h, run.id)
  readings.codex = { state: 'available', observedAt: Date.now() + 1000 }
  await finish(h, run.id, 'task_one')
  await finish(h, run.id, 'task_two')
  assert.deepEqual(h.starts.map(start => start.agent), ['codex', 'claude', 'claude', 'claude'])
  assert.equal(h.coordinator.get(run.id).agentOverride?.to, 'claude')
  const next = await h.coordinator.start(fixtureWorkspace, 'term', scenario('after-workflow'))
  assert.equal(next.agentOverride, undefined, 'a new run starts with the primary')
  assert.equal(h.starts.at(-1)!.agent, 'codex')
})

test('manual: the substitute stays until the user returns to the primary', async () => {
  const { h, readings } = setup('manual')
  const run = await h.coordinator.start(fixtureWorkspace, 'term', scenario('manual'))
  await limitFirstStep(h, run.id)
  readings.codex = { state: 'available', observedAt: Date.now() + 1000 }
  await finish(h, run.id, 'task_one')
  assert.equal(h.starts.at(-1)!.agent, 'claude')
  await h.coordinator.returnToPrimary(run.id)
  await finish(h, run.id, 'task_two')
  assert.equal(h.starts.at(-1)!.agent, 'codex')
  await assert.rejects(h.coordinator.returnToPrimary(run.id), /already on its primary/)
})

test('stay: the substitute is remembered for later runs until released', async () => {
  const { h, stored } = setup('stay')
  const run = await h.coordinator.start(fixtureWorkspace, 'term', scenario('stay'))
  await limitFirstStep(h, run.id)
  assert.equal(stored()?.to, 'claude')
  const second = await h.coordinator.start(fixtureWorkspace, 'term', scenario('stay'))
  assert.equal(h.starts.at(-1)!.agent, 'claude', 'a new run starts on the remembered substitute')
  await h.coordinator.returnToPrimary(second.id)
  assert.equal(stored(), undefined)
  await h.coordinator.start(fixtureWorkspace, 'term', scenario('stay'))
  assert.equal(h.starts.at(-1)!.agent, 'codex')
})
