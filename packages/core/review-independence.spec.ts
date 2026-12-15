import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contributorsOf, reviewedSteps } from './review-independence'
import { parseScenario } from './scenario'
import type { PipelineRun } from './types'

test('contributors include failover attempts, repair rounds and earlier revisions', () => {
  const scenario = parseScenario(`name: c\nobjective: c\nsteps:\n  - {id: build, title: B, spec: B, agent: codex, fallback: [claude], reviewAgent: kimi, acceptance: [t]}\n`)
  scenario.steps.push({ ...scenario.steps[0], id: 'build-repair-1', role: 'repair', gateFor: 'build' })
  const attempt = (agent: string) => ({ dispatchId: agent, agent, status: 'done' as const, startedAt: '' })
  const run = { scenario, tasks: {
    build: { stepId: 'build', taskId: 't', status: 'done', agent: 'claude', attempts: [{ ...attempt('codex'), status: 'failed' as const, reason: 'quota' }, attempt('claude')], history: [{ revision: 0, taskId: 't0', status: 'failed', agent: 'pi', attempts: [attempt('pi')] }] },
    'build-repair-1': { stepId: 'build-repair-1', taskId: 'r', status: 'done', agent: 'grok', attempts: [attempt('grok')] }
  } } as unknown as PipelineRun
  assert.deepEqual([...contributorsOf(run, ['build'])].sort(), ['claude', 'codex', 'grok', 'pi'])
  const evidence = scenario.steps.find(step => step.role === 'evidence')!
  assert.deepEqual(reviewedSteps(evidence), ['build'])
  assert.deepEqual(reviewedSteps({ role: 'work', independentOf: ['a', 'a', 'b'] }), ['a', 'b'])
})
