import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { integrate, integrationPreview, previousSprintBlocker, sprintOf } from './integration'
import { parseScenario } from './scenario'
import { demoDashboard, demoRun } from './testData'
import type { PipelineRun } from './types'
import * as panel from './panel'
import * as main from './worker'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const state = (approved: Record<string, boolean>) => JSON.stringify({ schema_version: '2.0', tasks: {}, sprints: Object.fromEntries(Object.entries(approved).map(([id, ok]) => [id, { status: ok ? 'aprovada' : 'pendente', human_approved: ok }])) }, null, 2) + '\n'

/** A project of the planning skill with a sprint workspace cut from main, like Orca creates it. */
function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pipeline-integration-')))
  const repo = join(root, 'repo'), copy = join(root, 'copy')
  mkdirSync(join(repo, 'docs/especificacao'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Teste'); git(repo, 'config', 'user.email', 'teste@example.com')
  writeFileSync(join(repo, 'docs/especificacao/plano.json'), JSON.stringify({ sprints: [{ id: 'S03' }, { id: 'S03.1' }, { id: 'S04' }] }))
  writeFileSync(join(repo, 'ESTADO.json'), state({ S03: true, 'S03.1': false, S04: false }))
  writeFileSync(join(repo, 'app.txt'), 'antes\n')
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'base')
  git(repo, 'worktree', 'add', '-q', '-b', 'pipeline-s03.1', copy)
  writeFileSync(join(copy, 'app.txt'), 'kit v0.3\n')
  git(copy, 'commit', '-q', '-am', 'style: aplica o kit')
  // The approval is written by the person at the end and often stays uncommitted.
  writeFileSync(join(copy, 'ESTADO.json'), state({ S03: true, 'S03.1': true, S04: false }))
  mkdirSync(join(copy, '.agent-pipeline'), { recursive: true }); writeFileSync(join(copy, '.agent-pipeline/report.json'), '{}')
  return { root, repo, copy, done: () => rmSync(root, { recursive: true, force: true }) }
}

test('sprint ids come from the scenario name of the planning skill', () => {
  assert.equal(sprintOf('s03.1-sprint'), 'S03.1'); assert.equal(sprintOf('S04-sprint'), 'S04'); assert.equal(sprintOf('cross-review'), undefined)
})

test('an approved sprint goes to main with its pending approval committed, without the runtime folder', () => {
  const { repo, copy, done } = project()
  try {
    const preview = integrationPreview(copy, repo, 's03.1-sprint')
    assert.deepEqual(preview.blockers, [])
    assert.equal(preview.target.branch, 'main'); assert.equal(preview.branch, 'pipeline-s03.1'); assert.equal(preview.ahead, 1)
    assert.deepEqual(preview.pending, ['ESTADO.json'])
    assert.deepEqual(preview.sprint, { id: 'S03.1', approved: true })
    assert.equal(preview.suggestedMessage, 'chore(plan): registra a aprovação humana da S03.1')
    assert.throws(() => integrate(copy, repo, 's03.1-sprint'), /Informe a mensagem do commit/)
    const result = integrate(copy, repo, 's03.1-sprint', preview.suggestedMessage)
    assert.equal(result.fastForward, true); assert.ok(result.committed)
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'kit v0.3\n')
    assert.match(readFileSync(join(repo, 'ESTADO.json'), 'utf8'), /"human_approved": true/)
    assert.equal(git(repo, 'log', '-1', '--format=%s'), 'chore(plan): registra a aprovação humana da S03.1')
    assert.equal(git(repo, 'ls-files', '.agent-pipeline'), '')
    assert.match(integrationPreview(copy, repo, 's03.1-sprint').blockers.join(), /Não há nada novo/)
    // The next sprint can start only now.
    assert.equal(previousSprintBlocker(repo, 's04-sprint'), undefined)
  } finally { done() }
})

test('a sprint without approval, a dirty main or a conflict never changes main', () => {
  const { repo, copy, done } = project()
  try {
    assert.match(previousSprintBlocker(repo, 's04-sprint') ?? '', /A S03\.1 ainda não está aprovada em main.*Levar para main.*S04/)
    assert.equal(previousSprintBlocker(repo, 's03.1-sprint'), undefined)
    git(copy, 'checkout', '-q', '--', 'ESTADO.json')
    assert.match(integrationPreview(copy, repo, 's03.1-sprint').blockers.join(), /S03\.1 ainda não foi aprovada/)
    writeFileSync(join(copy, 'ESTADO.json'), state({ S03: true, 'S03.1': true, S04: false }))
    writeFileSync(join(repo, 'app.txt'), 'mexido\n')
    assert.match(integrationPreview(copy, repo, 's03.1-sprint').blockers.join(), /main tem alterações não commitadas: app\.txt/)
    git(repo, 'commit', '-q', '-am', 'mudança paralela')
    const before = git(repo, 'rev-parse', 'HEAD')
    assert.throws(() => integrate(copy, repo, 's03.1-sprint', 'chore(plan): aprova'), /conflito e foi desfeito/)
    assert.equal(git(repo, 'rev-parse', 'HEAD'), before)
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '')
  } finally { done() }
})

const scenario = parseScenario(`name: s03.1-sprint
objective: Aplicar o kit
agentPriority: [codex, claude]
steps:
  - id: web
    title: Web
    spec: Web
    agent: codex
    acceptance: [npm test]
`)
const finished = (path: string): PipelineRun => JSON.parse(JSON.stringify({ ...demoRun, id: 'sprint', scenario, status: 'done', workspaceId: 'copy', workspacePath: path, sourceWorkspaceId: 'workspace-1', reviewBase: 'abc',
  tasks: { web: { stepId: 'web', taskId: 'task_web', status: 'done', agent: 'codex', attempts: [] } } }))

test('the worker brings a finished sprint to the checkout it came from', async () => {
  const { repo, copy, done } = project()
  const run = finished(copy)
  const idle = mockHost({ storage: { 'pipeline.runs.v1': [run, { ...run, id: 'stopped', status: 'failed' }] }, results: {
    'workspace.list': { workspaces: [
      { id: 'identity:wt2:local:copy', kind: 'worktree', name: 'Copy', path: copy, branch: 'pipeline-s03.1', hostId: null },
      { id: 'workspace-1', kind: 'worktree', name: 'Repo', path: repo, branch: 'main', hostId: null }
    ], truncated: false }, 'agents.list': { agents: [] }
  } })
  const second = await mountWorker(main, { host: idle })
  try {
    await assert.rejects(() => second.request('run.integration-preview', { id: 'stopped' }), /execução concluída/)
    const preview = await second.request('run.integration-preview', { id: 'sprint' })
    assert.equal(preview.target.path, repo); assert.deepEqual(preview.pending, ['ESTADO.json'])
    const result = await second.request('run.integrate', { id: 'sprint', commitMessage: preview.suggestedMessage })
    assert.equal(result.merged, true)
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'kit v0.3\n')
  } finally { await second.deactivate(); done() }
})

test('the panel checks first and brings the run with the suggested commit message', async () => {
  const run = finished('/copy'), sent: unknown[] = []
  const preview = { target: { path: '/repo', branch: 'main' }, branch: 'pipeline-s03.1', ahead: 6, commits: ['abc1234 style: aplica o kit'], pending: ['ESTADO.json'], targetDirty: [],
    sprint: { id: 'S03.1', approved: true }, suggestedMessage: 'chore(plan): registra a aprovação humana da S03.1', blockers: [] }
  const host = mockHost({ requests: {
    'dashboard.get': () => ({ ...demoDashboard, runs: [run], runHistory: [run] }),
    'run.integration-preview': () => preview,
    'run.integrate': args => { sent.push(args); return { merged: true, head: 'def5678', fastForward: true, committed: '1112223' } }
  } })
  const view = await mount(panel, { host, persisted: { plugin: { 'pipeline.run': 'sprint', 'pipeline.run-mode': 'existing', 'pipeline.tab': 'result' } } })
  await view.press({ text: 'Pedir ajustes' })
  await view.press({ text: 'Conferir o que vai para main' })
  assert.ok(view.findAll({ text: /S03\.1 aprovada no ESTADO\.json/ }).length)
  assert.equal(view.valueOf({ label: 'Mensagem do commit dessas alterações' }), 'chore(plan): registra a aprovação humana da S03.1')
  await view.press({ text: 'Levar para main' })
  assert.deepEqual(sent, [{ id: 'sprint', commitMessage: 'chore(plan): registra a aprovação humana da S03.1' }])
  assert.ok(view.findAll({ text: /main agora aponta para def5678/ }).length)
  await view.unmount()
})
