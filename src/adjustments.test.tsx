import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adjustmentOrigin, adjustmentScenario } from './adjustments'
import { parseScenario } from './scenario'
import { demoDashboard, demoRun } from './testData'
import type { PipelineRun } from './types'
import * as panel from './panel'
import * as main from './worker'

const scenario = parseScenario(`name: s03-sprint
objective: Planejar atividades
agentPriority: [codex, claude]
returnPolicy: next-step
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: contrato
    title: Contrato
    spec: Contrato
    agent: codex
    reviewAgent: claude
    fallback: [claude]
    approval: Iniciar?
    acceptance: [python3 check.py]
  - id: integracao
    title: Integração
    needs: [contrato]
    spec: Integrar
    agent: codex
    model: gpt-x
    effort: medium
    fallback: [claude]
    agentPreferences: { claude: { model: claude-x, effort: high } }
    acceptance: [./scripts/regression.sh S03]
`)
function finished(): PipelineRun {
  const tasks = Object.fromEntries(scenario.steps.map(step => [step.id, { stepId: step.id, taskId: 'task_' + step.id, status: 'done' as const, agent: step.agent,
    attempts: [{ dispatchId: 'ctx_' + step.id, agent: step.agent, status: 'done' as const, startedAt: demoRun.createdAt, artifactPath: `/copy/.agent-pipeline/${step.id}.json` }] }]))
  // Saved runs are plain JSON, without the undefined fields of a parsed scenario.
  return JSON.parse(JSON.stringify({ ...demoRun, id: 'sprint', scenario, tasks, status: 'done', workspaceId: 'copy', workspacePath: '/copy', sourceWorkspaceId: 'workspace-1', reviewBase: 'abc' }))
}
const request = { points: '1. Responsável antes do prazo', agent: 'codex', acceptance: ['npm test'], commit: true }

test('adjustments become one step with the request, the same agent settings and no repeated work', () => {
  const run = finished(), origin = adjustmentOrigin(run, [run])
  assert.deepEqual(origin, { of: 'sprint', name: 's03-sprint', round: 1 })
  const plan = adjustmentScenario(run, request, origin)
  assert.equal(plan.name, 's03-sprint-ajustes-1')
  assert.deepEqual(plan.steps.map(step => step.id), ['ajustes-1'])
  const [step] = plan.steps
  assert.equal(step.model, 'gpt-x'); assert.equal(step.effort, 'medium')
  assert.deepEqual(step.fallback, ['claude'])
  assert.equal(step.agentPreferences?.claude.model, 'claude-x')
  assert.equal(step.approval, undefined)
  assert.deepEqual(step.acceptance, ['npm test'])
  assert.match(step.spec, /Responsável antes do prazo/); assert.match(step.spec, /Não refaça os passos concluídos/)
  assert.match(step.spec, /\/copy\/\.agent-pipeline\/integracao\.json/); assert.match(step.spec, /Nunca registre aprovação humana/)
  assert.match(step.spec, /faça o commit/)
  assert.deepEqual(plan.agentPriority, ['codex', 'claude']); assert.equal(plan.quotaWait?.maxWaitMinutes, 720)
  assert.match(adjustmentScenario(run, { ...request, commit: false }, origin).steps[0].spec, /Não faça commit/)
})

test('adjustments may switch the agent, add an independent review and continue in rounds', () => {
  const run = finished()
  const plan = adjustmentScenario(run, { ...request, agent: 'claude', reviewAgent: 'codex' }, { name: 's03-sprint', round: 2 })
  assert.deepEqual(plan.steps.map(step => [step.id, step.agent, step.model]), [['ajustes-2', 'claude', 'claude-x'], ['ajustes-2-evidence', 'codex', 'gpt-x']])
  const first = { ...finished(), id: 'a1', scenario: plan, followUp: { of: 'sprint', name: 's03-sprint', round: 1 } }
  // A round requested from an adjustment still belongs to the original run.
  assert.deepEqual(adjustmentOrigin(first, [run, first]), { of: 'sprint', name: 's03-sprint', round: 2 })
  assert.throws(() => adjustmentScenario(run, { ...request, points: '  ' }, { name: 'x', round: 1 }), /Descreva o que precisa mudar/)
  assert.throws(() => adjustmentScenario(run, { ...request, acceptance: [' '] }, { name: 'x', round: 1 }), /pelo menos uma verificação/)
})

test('the panel sends the request from a finished run and keeps the text when it fails', async () => {
  const run = finished(), sent: unknown[] = []
  let fail = true
  const next: PipelineRun = { ...structuredClone(demoRun), id: 'adjust-1', workspaceId: 'copy', sourceWorkspaceId: 'workspace-1' }
  const host = mockHost({ requests: {
    'dashboard.get': () => ({ ...demoDashboard, runs: [run], runHistory: [run] }),
    'run.adjust': args => { sent.push(args); if (fail) throw new Error('Orca indisponível'); return { run: next } }
  } })
  const view = await mount(panel, { host, persisted: { plugin: { 'pipeline.run': 'sprint', 'pipeline.run-mode': 'existing', 'pipeline.tab': 'result' } } })
  await view.press({ text: 'Pedir ajustes' })
  assert.equal(view.persisted.plugin['pipeline.stage'], 'monitor')
  await view.type({ label: 'O que precisa mudar' }, 'Trocar a ordem')
  await view.select({ label: 'Revisão dos ajustes' }, 'claude')
  await view.press({ text: 'Iniciar ajustes' })
  assert.equal(view.valueOf({ label: 'O que precisa mudar' }), 'Trocar a ordem')
  fail = false
  await view.press({ text: 'Iniciar ajustes' })
  assert.deepEqual(sent.at(-1), { id: 'sprint', points: 'Trocar a ordem', agent: 'codex', reviewAgent: 'claude', acceptance: ['./scripts/regression.sh S03'], commit: true })
  assert.equal(view.persisted.plugin['pipeline.run'], 'adjust-1')
  assert.deepEqual(view.persisted.plugin['pipeline.adjustments.v1'], {})
  assert.equal(view.findAll({ label: 'O que precisa mudar' }).length, 0)
  await view.unmount()
})

test('the worker starts the adjustments in the same workspace and refuses a second start', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pipeline-adjust-'))
  const log = join(directory, 'calls.log'), cli = join(directory, 'orca'), previous = process.env.ORCA_CLI_COMMAND
  await writeFile(cli, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs'), args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
const name = args.slice(0, 2).join(' ')
const result = name === 'orchestration run-create' ? { run: { id: 'run_adjust' } } : name === 'orchestration task-create' ? { task: { id: 'task_adjust' } } : name === 'orchestration task-list' ? { tasks: [] } : {}
console.log(JSON.stringify({ ok: true, result }))
`)
  await chmod(cli, 0o755); process.env.ORCA_CLI_COMMAND = cli
  const run = { ...finished(), workspacePath: directory }
  const host = mockHost({ storage: { 'pipeline.runs.v1': [run, { ...run, id: 'stopped', status: 'failed' }] }, results: {
    'workspace.list': { workspaces: [{ id: 'identity:wt2:local:copy', kind: 'worktree', name: 'Copy', path: directory, branch: 'copy', hostId: null }], truncated: false },
    'terminal.create': { terminalId: 'term_new' }, 'workspace.open': { opened: true }, 'agents.list': { agents: [] }
  } })
  const worker = await mountWorker(main, { host })
  try {
    await assert.rejects(() => worker.request('run.adjust', { id: 'stopped', ...request }), /execução concluída/)
    const { run: started } = await worker.request('run.adjust', { id: 'sprint', ...request })
    assert.equal(started.workspaceId, 'copy'); assert.equal(started.sourceWorkspaceId, 'workspace-1'); assert.equal(started.reviewBase, 'abc')
    assert.deepEqual(started.followUp, { of: 'sprint', name: 's03-sprint', round: 1 })
    assert.deepEqual(host.callsOf('terminal.create'), [{ workspaceId: 'copy', title: 'Pipeline: s03-sprint-ajustes-1' }])
    await assert.rejects(() => worker.request('run.adjust', { id: 'sprint', ...request }), /em uso pela execução s03-sprint-ajustes-1/)
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[])
    assert.equal(calls.filter(args => args[1] === 'run-create').length, 1)
    assert.ok(!calls.some(args => args[0] === 'worktree'))
  } finally {
    await worker.deactivate()
    if (previous === undefined) delete process.env.ORCA_CLI_COMMAND; else process.env.ORCA_CLI_COMMAND = previous
    await rm(directory, { recursive: true, force: true })
  }
})
