import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { demoDashboard } from './testData'
import { MULTI_AGENT_TEMPLATES, MULTI_AGENT_TEMPLATE_LABELS, PORTUGUESE_MULTI_AGENT_TEMPLATES, PORTUGUESE_MULTI_AGENT_TEMPLATE_LABELS } from './workflow-templates'
import { scenarioTemplate } from './templates'
import { parseScenario, serializeScenario } from './scenario'
import { rehearsal } from '../packages/core/workflow-tools'
import { waves } from '../packages/core/editor'

const ids = ['sequential-failover', 'cross-review', 'reverse-review', 'architect-builder', 'parallel-development', 'bugfix-validation', 'consensus', 'custom-workflow']

test('all eight templates exist, parse with the real schema and survive a YAML roundtrip', () => {
  assert.deepEqual(Object.keys(MULTI_AGENT_TEMPLATES), ids)
  assert.deepEqual(Object.keys(MULTI_AGENT_TEMPLATE_LABELS), ids)
  for (const id of ids) {
    const scenario = parseScenario(MULTI_AGENT_TEMPLATES[id])
    assert.equal(scenario.name, id)
    assert.ok(scenario.quotaWait, `${id} waits for quota`)
    assert.ok(scenario.steps.every(step => [step.agent, ...step.fallback].every(agent => agent === 'codex' || agent === 'claude')), `${id} uses only Codex and Claude`)
    const draft = parseScenario(MULTI_AGENT_TEMPLATES[id], { expandEvidence: false })
    assert.deepEqual(parseScenario(serializeScenario(draft)).steps.map(step => step.id), scenario.steps.map(step => step.id), 'the editor roundtrip keeps every step')
    assert.equal(scenario.pullRequest?.merge ?? false, false, `${id} never merges automatically`)
    assert.ok(scenarioTemplate(id, 'ru'), 'the Russian picker falls back to the English template')
  }
})

test('the Portuguese templates differ from the English ones only in text', () => {
  assert.deepEqual(Object.keys(PORTUGUESE_MULTI_AGENT_TEMPLATE_LABELS), ids)
  const shape = (source: string) => {
    const scenario = parseScenario(source, { expandEvidence: false })
    return { ...scenario, objective: '', steps: scenario.steps.map(step => ({ ...step, title: '', spec: '', approval: step.approval ? 'sim' : undefined })) }
  }
  for (const id of ids) {
    assert.deepEqual(shape(PORTUGUESE_MULTI_AGENT_TEMPLATES[id]), shape(MULTI_AGENT_TEMPLATES[id]))
    assert.equal(scenarioTemplate(id, 'pt'), PORTUGUESE_MULTI_AGENT_TEMPLATES[id])
  }
})

test('each template encodes its strategy', () => {
  const t = (id: string) => parseScenario(MULTI_AGENT_TEMPLATES[id])
  const failover = t('sequential-failover')
  assert.deepEqual([failover.agentPriority, failover.returnPolicy, failover.steps[0].fallback], [['codex', 'claude'], 'next-step', ['claude']])
  const cross = t('cross-review').steps
  assert.deepEqual(cross.map(step => [step.id, step.agent, step.role ?? 'work']), [['implement', 'codex', 'work'], ['implement-evidence', 'claude', 'evidence']])
  assert.equal(cross[0].maxRepairs, 2)
  const reverse = t('reverse-review').steps
  assert.deepEqual(reverse.map(step => step.agent), ['claude', 'codex'])
  const architect = t('architect-builder').steps
  assert.deepEqual(architect.map(step => [step.id, step.agent]), [['design', 'claude'], ['build', 'codex'], ['build-evidence', 'claude'], ['conformance', 'claude']])
  const parallel = t('parallel-development')
  const [, backend, frontend] = parallel.steps
  assert.deepEqual([backend.placement.worktree, frontend.placement.worktree, backend.placement.name, frontend.placement.name], ['new-child', 'new-child', 'backend', 'frontend'])
  assert.deepEqual(waves(parallel.steps).map(wave => wave.map(step => step.id)), [['contract'], ['backend', 'frontend'], ['integrate'], ['integrate-evidence']])
  assert.match(parallel.steps.find(step => step.id === 'integrate')!.spec, /Never merge into or push the main branch/)
  const bugfix = t('bugfix-validation').steps
  assert.deepEqual(bugfix.map(step => [step.id, step.agent]), [['reproduce', 'codex'], ['fix', 'codex'], ['fix-evidence', 'claude']])
  const custom = t('custom-workflow').steps
  assert.deepEqual(custom.find(step => step.id === 'validate')!.independentOf, ['part-a', 'part-b'])
})

test('the consensus template branches on the comparison and asks a person', () => {
  const consensus = parseScenario(MULTI_AGENT_TEMPLATES.consensus)
  assert.equal(consensus.version, 2)
  assert.deepEqual(waves(consensus.steps)[0].map(step => step.id).sort(), ['proposal-claude', 'proposal-codex'], 'proposals are written independently, in parallel')
  assert.equal(consensus.steps.find(step => step.id === 'confirm')!.approval?.startsWith('Adopt'), true)
  const samples = { 'proposal-codex': { option: 'A' }, 'proposal-claude': { option: 'B' } }
  assert.equal(rehearsal(consensus, { ...samples, compare: { decision: 'adopt' } }).confirm.status, 'done')
  assert.equal(rehearsal(consensus, { ...samples, compare: { decision: 'investigate' } }).confirm.status, 'skipped')
  assert.throws(() => rehearsal(consensus, { ...samples, compare: { decision: 'maybe' } }), /compare/)
})

test('the existing template picker offers and loads the new templates', async () => {
  for (const id of ids) {
    const host = mockHost({ settings: { interfaceLanguage: 'ru' }, requests: { 'dashboard.get': () => demoDashboard, 'scenario.validate': ({ source }: { source: string }) => ({ scenario: parseScenario(source) }) } })
    const view = await mount(panel, { host })
    await view.select({ label: 'Шаблон' }, id)
    await view.press({ text: 'Далее: шаги и агенты' })
    const loaded = parseScenario(String(view.valueOf({ label: 'YAML-сценарий' })), { expandEvidence: false })
    assert.equal(loaded.name, id)
    assert.deepEqual(view.errors, [])
    await view.unmount()
  }
})
