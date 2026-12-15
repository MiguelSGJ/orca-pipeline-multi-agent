import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectiveOrder, priorityOrder, recordFailover, stepInOrder } from './agent-priority'
import { parseScenario } from './scenario'

const step = { agent: 'claude', fallback: ['kimi', 'codex'] }

test('priority sorts only the step own candidates', () => {
  assert.deepEqual(priorityOrder(step), ['claude', 'kimi', 'codex'])
  assert.deepEqual(priorityOrder(step, ['codex', 'claude']), ['codex', 'claude', 'kimi'])
  assert.deepEqual(priorityOrder({ agent: 'pi', fallback: [] }, ['codex', 'claude']), ['pi'], 'agents the step does not allow are never added')
  assert.deepEqual(stepInOrder(step, ['codex', 'claude', 'kimi']), { agent: 'codex', fallback: ['claude', 'kimi'] })
})

test('an override puts the substitute first only while its policy keeps it', () => {
  const override = { from: 'codex', to: 'claude', since: 't', policy: 'manual' as const }
  assert.deepEqual(effectiveOrder(step, ['codex', 'claude'], override), ['claude', 'codex', 'kimi'])
  assert.deepEqual(effectiveOrder(step, ['codex', 'claude'], { ...override, released: true }), ['codex', 'claude', 'kimi'])
  assert.deepEqual(effectiveOrder(step, ['codex', 'claude'], { ...override, policy: 'next-step' }), ['codex', 'claude', 'kimi'])
  assert.deepEqual(effectiveOrder({ agent: 'codex', fallback: [] }, ['codex', 'claude'], override), ['codex'], 'a step that does not allow the substitute keeps its own agent')
})

test('failovers are recorded once and never for next-step', () => {
  assert.equal(recordFailover(undefined, 'next-step', 'codex', 'claude', 't'), undefined)
  const first = recordFailover(undefined, 'after-workflow', 'codex', 'claude', 't1')
  assert.deepEqual(first, { from: 'codex', to: 'claude', since: 't1', policy: 'after-workflow' })
  assert.equal(recordFailover(first, 'after-workflow', 'codex', 'kimi', 't2'), first)
  assert.equal(recordFailover(undefined, 'stay', 'codex', 'codex', 't'), undefined)
})

test('agentPriority and returnPolicy parse and validate', () => {
  const base = `name: p\nobjective: p\nsteps:\n  - {id: a, title: A, spec: A, agent: codex, fallback: [claude], acceptance: [t]}\n`
  const parsed = parseScenario(`agentPriority: [codex, claude]\nreturnPolicy: manual\n${base}`)
  assert.deepEqual([parsed.agentPriority, parsed.returnPolicy], [['codex', 'claude'], 'manual'])
  assert.equal(parseScenario(base).returnPolicy, undefined)
  assert.throws(() => parseScenario(`returnPolicy: sometimes\n${base}`), /returnPolicy/)
  assert.throws(() => parseScenario(`agentPriority: [codex, codex]\n${base}`), /agentPriority/)
})
