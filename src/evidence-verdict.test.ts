import { assert, test } from 'orca/testing'
import { coordinatorFixture, fixtureWorkspace } from './coordinatorFixture'
import { OrcaClient, type CommandResult } from './cli'
import { findReview, reviewFromText } from '../packages/core/review'
import { resultFromText } from '../packages/core/results'
import { parseScenario, taskSpec } from './scenario'
import type { PipelineTask } from './types'

const source = (extra = '') => parseScenario(`name: s03
objective: s03
maxConcurrent: 1
steps:
  - id: contrato
    title: Contrato
    spec: Faça o contrato
    agent: codex
    fallback: [claude]
    reviewAgent: claude
${extra}    acceptance: ["python3 check.py"]
  - id: backend
    title: Backend
    needs: [contrato]
    spec: Backend
    agent: codex
    acceptance: [test]
`)
const PROSE = 'Revisei de forma independente o resultado do autor. A verificação passou com exit 0. Nada está blocked.'
const review = (verdict: string, findings = 'exit 0') => JSON.stringify({ pipelineReview: { version: 1, verdict, findings }, report: 'ok' })
const FINAL = `Verdict: **SHIP**.\n\n\`\`\`json\n${review('SHIP')}\n\`\`\`\n\n**Resumo**\n- ok`
const report = (subject: string, body: string, outcome = 'succeeded') => ({ provenance: 'worker_report', outcome, subject, body })

/** Adds what real Orca returns: the Task text and the worker report. */
function orcaLike(scenario = source(), options: Parameters<typeof coordinatorFixture>[0] = {}) {
  const h = coordinatorFixture(options)
  const results = new Map<string, unknown>(), specs = new Map<string, string>(), dependencies = new Map<string, string[]>()
  const client = h.client as unknown as Record<string, (...args: never[]) => Promise<unknown>>
  const list = h.client.listTasks.bind(h.client), create = h.client.createTask.bind(h.client)
  let final: string | undefined
  h.client.createTask = async (run, handle, step, spec, deps) => {
    const id = await create(run, handle, step, spec, deps)
    specs.set(id, spec); dependencies.set(id, deps)
    return id
  }
  h.client.listTasks = async run => (await list(run)).map(task => ({ ...task, spec: specs.get(String(task.id)), deps: JSON.stringify(dependencies.get(String(task.id)) ?? []), result: results.has(String(task.id)) ? JSON.stringify(results.get(String(task.id))) : undefined }))
  h.client.workerFinalMessage = async () => final
  h.client.prepareRetry = async (_run, step, task) => {
    const previous = task.attempts.at(-1)
    if (!previous || !['review', 'acceptance', 'validation'].includes(previous.failure?.phase ?? '') || (previous.taskId ?? task.taskId) !== task.taskId) return undefined
    const id = `task_${step.id}@${task.attempts.length + 1}`
    h.statuses.set(id, 'ready'); specs.set(id, taskSpec(step))
    return id
  }
  const settle = (taskId: string, value: unknown, status = 'completed') => { results.set(taskId, value); h.statuses.set(taskId, status) }
  return { ...h, client, dependencies, settle, say: (text?: string) => { final = text }, start: () => h.coordinator.start(fixtureWorkspace, 'term_1', scenario) }
}
const graceOver = (task: PipelineTask) => { task.verdictPendingSince = new Date(Date.now() - 600_000).toISOString() }
const started = (h: ReturnType<typeof orcaLike>, prefix: string) => h.starts.filter(start => start.taskId.startsWith(prefix))

async function reviewing(scenario = source()) {
  const h = orcaLike(scenario), run = await h.start()
  h.settle('task_contrato', report('ok', 'feito'))
  await h.coordinator.tick(run.id); await h.coordinator.tick(run.id)
  assert.equal(started(h, 'task_contrato-evidence').length, 1)
  return { h, run, gate: run.tasks['contrato-evidence'] }
}

test('finds the explicit verdict inside a report, never in prose', () => {
  assert.equal(findReview(FINAL)?.verdict, 'SHIP')
  assert.equal(findReview(`{ solto\n${review('BLOCKED')}`)?.verdict, 'BLOCKED')
  assert.equal(findReview('SHIP: contrato verificado'), undefined)
  assert.throws(() => reviewFromText(PROSE), /sem devolver o veredito/)
  assert.throws(() => findReview(review('SHIP') + '\n' + review('FIX-FIRST')), /vereditos diferentes/)
  assert.deepEqual(resultFromText({ decision: { type: 'string' } }, 'Pronto.\n```json\n{"pipelineResult":{"version":1,"data":{"decision":"pass"}}}\n```\nFim.'), { decision: 'pass' })
})

test('a verdict that only misses its last brace is read; a truncated one is not', () => {
  // Real answers: the report went inside pipelineReview and one brace was left out.
  const slip = (verdict: string) => `{"pipelineReview":{"version":1,"verdict":"${verdict}","findings":"exit 0, {\\"errors\\":0}","report":"Veredito: ${verdict}."}`
  for (const verdict of ['SHIP', 'FIX-FIRST', 'BLOCKED']) {
    assert.equal(findReview(slip(verdict) + '\n')?.verdict, verdict)
    assert.equal(findReview('Segue:\n```json\n' + slip(verdict) + '\n```\n')?.verdict, verdict)
  }
  assert.equal(findReview('{"pipelineReview":{"version":1,"verdict":"SHIP","findings":"exit 0'), undefined)
  assert.equal(findReview('{"pipelineReview":{"version":1,"verdict":"SHIP","findings":"exit {0}'), undefined)
  assert.equal(findReview('{"pipelineReview":{"version":1,"verdict":"SHIP","findings":"exit 0"'), undefined)
  assert.throws(() => findReview(review('SHIP') + '\n' + slip('BLOCKED')), /vereditos diferentes/)
})

test('quoting the review instructions can never approve a step', () => {
  assert.throws(() => findReview(taskSpec(source().steps[1])), /veredito/)
})

test('the verdict in the body releases the next step', async () => {
  const { h, run } = await reviewing()
  h.settle('task_contrato-evidence', report('ok', 'Revisão concluída.\n' + review('SHIP')))
  await h.coordinator.tick(run.id); await h.coordinator.tick(run.id)
  assert.equal(run.tasks['contrato-evidence'].status, 'done')
  assert.equal(started(h, 'task_backend').length, 1)
})

test('waits for the last chat message before judging a report without JSON', async () => {
  const { h, run, gate } = await reviewing()
  h.settle('task_contrato-evidence', report('SHIP: contrato verificado', PROSE))
  await h.coordinator.tick(run.id); await h.coordinator.tick(run.id)
  assert.equal(gate.activity, 'waiting-report')
  assert.equal(run.status, 'running')
  assert.equal(started(h, 'task_backend').length, 0)
  h.say(FINAL)
  await h.coordinator.tick(run.id); await h.coordinator.tick(run.id)
  assert.equal(gate.status, 'done')
  assert.equal(gate.attempts.at(-1)?.review?.verdict, 'SHIP')
  assert.equal(started(h, 'task_backend').length, 1)
})

test('asks the same reviewer once more and never approves from prose', async () => {
  const { h, run, gate } = await reviewing()
  h.settle('task_contrato-evidence', report('SHIP: contrato verificado', PROSE))
  await h.coordinator.tick(run.id); graceOver(gate)
  await h.coordinator.tick(run.id); await h.coordinator.tick(run.id)
  assert.equal(gate.attempts[0].reason, 'missing-verdict')
  assert.deepEqual(h.starts.at(-1), { taskId: 'task_contrato-evidence@2', agent: 'claude', retryOf: undefined })
  // The same reviewer only delivers the verdict of the review it already did.
  assert.match(h.handoffs.at(-1) ?? '', /Não refaça a revisão/)
  assert.ok(h.handoffs.at(-1)?.includes(PROSE))
  assert.equal(run.status, 'running')
  h.settle('task_contrato-evidence@2', report('SHIP', PROSE))
  await h.coordinator.tick(run.id); graceOver(gate)
  await h.coordinator.tick(run.id)
  assert.equal(gate.status, 'failed')
  assert.equal(run.status, 'failed')
  assert.match(gate.error ?? '', /duas vezes/)
  assert.equal(started(h, 'task_backend').length, 0)
  // A person may ask again without naming a fallback agent.
  await h.coordinator.retry(run.id)
  assert.equal(h.starts.at(-1)?.taskId, 'task_contrato-evidence@3')
  assert.equal(h.starts.at(-1)?.agent, 'claude')
  assert.match(h.handoffs.at(-1) ?? '', /Confirme as evidências acima nos arquivos reais/)
})

test('a failed report that mentions BLOCKED in prose is not a BLOCKED verdict', async () => {
  const { h, run, gate } = await reviewing()
  h.settle('task_contrato-evidence', report('sem acesso', PROSE, 'failed'), 'failed')
  await h.coordinator.tick(run.id); graceOver(gate)
  await h.coordinator.tick(run.id)
  assert.equal(gate.attempts[0].reason, 'missing-verdict')
  assert.equal(gate.attempts[0].review, undefined)
})

test('FIX-FIRST from a finished review holds the next step until the repair is approved', async () => {
  const { h, run, gate } = await reviewing()
  h.settle('task_contrato-evidence', report('pronto', review('FIX-FIRST', 'falta o erro 409')))
  for (let i = 0; i < 3; i++) await h.coordinator.tick(run.id)
  assert.equal(started(h, 'task_contrato-repair-1').length, 1)
  assert.equal(started(h, 'task_backend').length, 0)
  h.settle('task_contrato-repair-1', report('ok', 'corrigido'))
  for (let i = 0; i < 2; i++) await h.coordinator.tick(run.id)
  assert.equal(gate.taskId, 'task_contrato-evidence@2')
  assert.equal(started(h, 'task_backend').length, 0)
  h.settle('task_contrato-evidence@2', report('ok', review('SHIP')))
  for (let i = 0; i < 2; i++) await h.coordinator.tick(run.id)
  assert.equal(started(h, 'task_backend').length, 1)
  h.settle('task_backend', report('ok', 'feito'))
  await h.coordinator.tick(run.id)
  assert.equal(run.status, 'done')
})

test('a run saved with native dependencies is released after its review Task was replaced', async () => {
  const { h, run } = await reviewing()
  h.dependencies.set('task_backend', ['task_contrato-evidence'])
  const list = h.client.listTasks as (id: string) => Promise<Record<string, unknown>[]>
  h.client.listTasks = (async (id: string) => (await list(id)).map(task => task.id === 'task_backend' ? { ...task, status: 'pending' } : task)) as never
  h.client.reviseTask = (async () => { h.statuses.set('task_backend@r1', 'ready'); return 'task_backend@r1' }) as never
  h.settle('task_contrato-evidence', report('x', review('FIX-FIRST'), 'failed'), 'failed')
  for (let i = 0; i < 2; i++) await h.coordinator.tick(run.id)
  h.settle('task_contrato-repair-1', report('ok', 'corrigido'))
  for (let i = 0; i < 2; i++) await h.coordinator.tick(run.id)
  h.settle('task_contrato-evidence@2', report('ok', review('SHIP')))
  for (let i = 0; i < 3; i++) await h.coordinator.tick(run.id)
  assert.equal(run.tasks.backend.taskId, 'task_backend@r1')
  assert.equal(started(h, 'task_backend@r1').length, 1)
})

test('a start approval belongs to the author step only', () => {
  const steps = source('    approval: Iniciar a S03?\n').steps
  assert.equal(steps[0].approval, 'Iniciar a S03?')
  assert.equal(steps[1].role, 'evidence')
  assert.equal(steps[1].approval, undefined)
})

test('a failed run still settles the workers that were running', async () => {
  const h = orcaLike(parseScenario(`name: p
objective: p
steps:
  - {id: a, title: A, spec: A, agent: codex, acceptance: [pwd]}
  - {id: b, title: B, spec: B, agent: claude, acceptance: [pwd]}`)), run = await h.start()
  h.settle('task_a', report('falhou', 'erro'), 'failed')
  await h.coordinator.tick(run.id)
  assert.equal(run.status, 'failed')
  assert.equal(run.tasks.b.status, 'running')
  const error = run.tasks.a.error
  h.settle('task_b', report('ok', 'feito'))
  await h.coordinator.tick(run.id)
  assert.equal(run.tasks.b.status, 'done')
  assert.equal(run.tasks.b.attempts[0].status, 'done')
  assert.equal(run.status, 'failed')
  assert.equal(run.tasks.a.error, error)
})

test('choosing an agent for a review that finished starts a new Task, not a retry of the finished one', async () => {
  const { h, run, gate } = await reviewing()
  h.settle('task_contrato-evidence', report('x', review('BLOCKED', 'sem acesso ao contrato')))
  await h.coordinator.tick(run.id)
  assert.equal(gate.status, 'failed')
  h.client.failedStartup = (async () => ({ dispatchId: gate.attempts[0].dispatchId })) as never
  await h.coordinator.assignAgent(run.id, 'contrato-evidence', 'claude')
  assert.equal(gate.startup, undefined)
  await h.coordinator.retry(run.id)
  assert.equal(h.starts.at(-1)?.taskId, 'task_contrato-evidence@2')
  assert.equal(h.starts.at(-1)?.retryOf, undefined)
})

test('a closed coordinator terminal is replaced and the refused start is sent again', async () => {
  const h = coordinatorFixture()
  const binds: string[] = [], opened: string[] = []
  const start = h.client.startWorker.bind(h.client)
  let alive = true
  h.client.coordinatorAlive = async handle => handle === 'term_new' || alive
  h.client.bindRun = async (_run, handle) => { binds.push(handle) }
  h.client.startWorker = async (run, ...rest) => {
    if (run.coordinatorHandle !== 'term_new') { alive = false; throw Object.assign(new Error('worker-start needs the coordinator bound to the Run'), { startOutcome: 'rejected', coordinatorUnbound: true }) }
    return start(run, ...rest)
  }
  ;(h.coordinator as unknown as { deps: { coordinatorTerminal: unknown } }).deps.coordinatorTerminal = async () => { opened.push('term_new'); return 'term_new' }
  const run = await h.coordinator.start(fixtureWorkspace, 'term_1', source())
  assert.equal(run.status, 'running')
  assert.equal(run.coordinatorHandle, 'term_new')
  assert.deepEqual(opened, ['term_new'])
  assert.deepEqual(binds, ['term_new'])
  assert.equal(h.starts.length, 1)
})

const json = (value: unknown, code = 0): CommandResult => ({ code, stdout: JSON.stringify(value), stderr: '' })
const refusal = (code: string, message: string) => json({ ok: false, error: { code, message } }, 1)

test('an Orca refusal before any effect is a rejected start, not an unknown one', async () => {
  const step = source().steps[2], target = { runId: 'r', coordinatorHandle: 't', workspacePath: '/w' }
  const outcome = async (reply: CommandResult | Error) => {
    const client = new OrcaClient(async (_file, args) => { if (args[1] !== 'worker-start') return args[1] === 'request-show' ? refusal('not_found', 'x') : json({ ok: true, result: {} }); if (reply instanceof Error) throw reply; return reply }, 'orca')
    try { await client.startWorker(target, step, 'task_x', 'codex') } catch (error) { return error as { startOutcome?: string; coordinatorUnbound?: boolean } }
    throw new Error('expected a refusal')
  }
  const fenced = await outcome(refusal('consumer_fenced', 'worker-start needs the coordinator bound to the Run'))
  assert.equal(fenced.startOutcome, 'rejected')
  assert.equal(fenced.coordinatorUnbound, true)
  assert.equal((await outcome(refusal('task_not_startable', 'Task task_x cannot retry from Dispatch ctx.'))).startOutcome, 'rejected')
  assert.equal((await outcome(refusal('worker_unreachable', 'lost'))).startOutcome, 'unknown')
  assert.equal((await outcome(new Error('timeout'))).startOutcome, 'unknown')
})

test('an unknown start is settled when Orca shows that nothing was started', async () => {
  const h = coordinatorFixture(), run = await h.coordinator.start(fixtureWorkspace, 'term_1', source())
  const task = run.tasks.contrato
  task.attempts = []; task.status = 'blocked'; task.unconfirmedStart = true; run.status = 'paused'
  h.statuses.set('task_contrato', 'ready')
  let workers: unknown[] = [{ taskId: 'task_contrato', dispatchId: 'ctx_1' }, { taskId: 'task_contrato', dispatchId: 'ctx_2' }]
  const orca = new OrcaClient(async (_file, args) => json({ ok: true, result: args[1] === 'worker-list' ? { workers } : { tasks: [{ id: 'task_contrato', status: 'ready' }] } }), 'orca')
  h.client.reconcile = orca.reconcile.bind(orca)
  await assert.rejects(() => h.coordinator.resume(run.id), /unknown/)
  assert.equal(task.unconfirmedStart, true)
  workers = []
  await h.coordinator.resume(run.id)
  await h.coordinator.tick(run.id)
  assert.equal(task.unconfirmedStart, undefined)
  assert.equal(task.status, 'running')
  assert.equal(h.starts.length, 2)
})

test('reads only the last message of the agent from an exact transcript', async () => {
  const text = (role: string, value: string) => ({ role, blocks: [{ type: 'text', text: value }] })
  const stale = { role: 'tool', blocks: [{ type: 'tool-result', output: review('FIX-FIRST') }] }
  const read = (reply: unknown) => new OrcaClient(async () => json({ ok: true, result: reply }), 'orca').workerFinalMessage('ctx')
  assert.equal(await read({ source: 'transcript', transcript: { messages: [text('user', review('SHIP')), text('assistant', 'oi'), stale, text('assistant', FINAL), { role: 'assistant', blocks: [{ type: 'tool-call' }] }] } }), FINAL)
  assert.equal(await read({ source: 'terminal', terminal: { tail: [review('SHIP')] } }), undefined)
})

test('a finished worker is not a failed startup, and its review continues in a new Task', async () => {
  const calls: string[][] = []
  const client = new OrcaClient(async (_file, args) => {
    calls.push(args)
    if (args[1] === 'worker-list') return json({ ok: true, result: { workers: [{ taskId: 't1', dispatchId: 'ctx', state: 'succeeded' }] } })
    if (args[1] === 'task-list') return json({ ok: true, result: { tasks: [{ id: 't1', status: 'completed' }] } })
    return json({ ok: true, result: { task: { id: 't2' } } })
  }, 'orca')
  assert.equal(await client.failedStartup('run', 't1'), undefined)
  const scenario = source(), step = scenario.steps[1]
  const task = { stepId: step.id, taskId: 't1', status: 'failed', agent: 'claude', attempts: [{ dispatchId: 'ctx', taskId: 't1', agent: 'claude', status: 'failed', startedAt: '' }] } as PipelineTask
  const run = { runId: 'run', coordinatorHandle: 'term', workspacePath: '/w', scenario, tasks: {} } as never
  assert.equal(await client.prepareRetry(run, step, task), 't2')
  const created = calls.find(args => args[1] === 'task-create')!
  assert.equal(created[created.indexOf('--deps') + 1], '[]')
})

test('replaying a mutation after the coordinator moved returns the same receipt', async () => {
  let creates = 0
  const client = new OrcaClient(async () => { creates++; return json({ ok: true, result: { task: { id: 't' } } }) }, 'orca')
  const step = source().steps[0]
  assert.equal(await client.createTask('run', 'term_1', step, 'antes', [], 'same'), 't')
  assert.equal(await client.createTask('run', 'term_2', step, 'depois', [], 'same'), 't')
  assert.equal(creates, 1)
  await assert.rejects(() => client.createTask('outro', 'term_2', step, 'depois', [], 'same'), /different arguments/)
})
