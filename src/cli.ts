import { execFile } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import type { ScenarioStep, Workspace, PipelineRun, PipelineTask, WorkerQuestion, UserMessage, MessageReceipt } from './types'
import { MemoryMutationJournal, type MutationJournal, type MutationRecord } from './mutations'
import { ArtifactStore } from './artifacts'
import { checkpointFile, taskSpec } from './scenario'
import { claudeAccountsFromList, evaluateClaudeIdentity, guardedClaudeCommand, type ClaudeIdentityPolicy, type ClaudeIdentityVerdict } from '../packages/core/account-policy'

export type OrcaClientOptions = {
  /** Read on every launch so a settings change applies to the next worker. */
  claudeIdentity?: () => ClaudeIdentityPolicy
}

type VerifiedClaude = Extract<ClaudeIdentityVerdict, { ok: true }>

export type CommandResult = { code: number; stdout: string; stderr: string }
export type CommandRunner = (file: string, args: string[], cwd?: string, timeoutMs?: number) => Promise<CommandResult>
type OwnedTerminal = { handle: string; incarnationId: string; worktreeId: string; worktreePath: string; runId: string; taskId: string; agent: string }
function operationUuid(key: string): string {
  const hash = createHash('sha256').update(key).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

export const defaultRunner: CommandRunner = (file, args, cwd, timeoutMs = 120_000) => new Promise((resolve, reject) => {
  execFile(file, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  }, (error, stdout, stderr) => {
    if (error && typeof error.code === 'number') {
      resolve({ code: error.code, stdout, stderr })
      return
    }
    if (error) {
      reject(new Error(`${file}: ${error.message}`))
      return
    }
    resolve({ code: 0, stdout, stderr })
  })
})

function payload(output: string): unknown {
  try {
    return JSON.parse(output)
  } catch {
    throw new Error(`O comando não devolveu um JSON válido: ${output.slice(0, 300)}`)
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function errorMessage(value: unknown, fallback: string): string {
  const root = record(value)
  const error = record(root.error)
  const cause = record(error.data).cause
  if (typeof cause === 'string') return `${typeof error.message === 'string' ? error.message : fallback} ${cause}`
  return typeof error.message === 'string' ? error.message : typeof record(root.result).lastError === 'string' ? record(root.result).lastError as string : fallback
}

export function resolveOrcaExecutable(platform = process.platform, environment = process.env): string {
  if (environment.ORCA_CLI_COMMAND) return environment.ORCA_CLI_COMMAND
  if (environment.ORCA_DEV_REPO_ROOT) return 'orca-dev'
  return platform === 'linux' ? 'orca-ide' : 'orca'
}

export function workspaceSelector(workspace: { id: string; kind: 'worktree' | 'folder' }): string {
  if (workspace.id.startsWith('identity:') || workspace.id.startsWith('folder:')) return workspace.id
  return `id:${workspace.id}`
}

/** Orca answered with an error that it documents as decided before any effect. */
const REFUSED_BEFORE_START = new Set(['consumer_fenced', 'run_required', 'run_not_found', 'stable_pane_required', 'task_not_found', 'task_not_startable'])
const COORDINATOR_UNBOUND = new Set(['consumer_fenced', 'run_required', 'stable_pane_required'])

function orcaError(error: unknown): { code?: string; refused: boolean } {
  const details = record(record(error).details), reply = record(details.error)
  const code = typeof reply.code === 'string' ? reply.code : undefined
  // A receipt means that something was created; only its own state can settle it.
  const receipt = Object.keys(record(details.result)).length > 0
  return { code, refused: !receipt && details.ok === false && (record(reply.data).effectsApplied === false || (code !== undefined && REFUSED_BEFORE_START.has(code))) }
}

/**
 * Arguments that identify a mutation. A run may move to a new coordinator terminal,
 * and a Task keeps its identity when an update rewords its generated instructions.
 */
function mutationIdentity(args: string[]): string {
  const ignored = args[1] === 'task-create' ? ['--from', '--spec', '--deps'] : ['--from']
  return JSON.stringify(args.filter((arg, index) => !ignored.includes(arg) && !ignored.includes(args[index - 1] ?? '')))
}

function argument(args: string[], key: string): string | undefined {
  const index = args.indexOf(key)
  return index < 0 ? undefined : args[index + 1]
}

function visibleLaunchId(runId: string, taskId: string, retryOf: string | undefined, agent: string | undefined): string {
  return 'pipeline-launch-' + createHash('sha256').update(JSON.stringify([runId, taskId, retryOf ?? null, agent])).digest('hex').slice(0, 32)
}

function isGuardedLaunch(entry: MutationRecord): boolean {
  return entry.args[0] === 'terminal' && entry.args[1] === 'create' && entry.launch?.agent === 'claude' && typeof entry.launch.guardedHome === 'string'
}

function isVisibleLaunch(entry: MutationRecord): boolean {
  return /^pipeline-launch-[0-9a-f]{32}$/.test(entry.requestId) && (entry.args[0] === 'agent' && entry.args[1] === 'launch' && !entry.args.includes('--prompt') || isGuardedLaunch(entry))
}

function launchMatches(entry: MutationRecord, runs: PipelineRun[]) {
  const agent = argument(entry.args, '--agent') ?? entry.launch?.agent
  return runs.flatMap(run => Object.values(run.tasks).flatMap(task => {
    const owner = entry.launch
    if (owner && (owner.runId !== run.runId || owner.taskId !== task.taskId)) return []
    const retries = owner ? [owner.retryOf] : [undefined, ...task.attempts.map(attempt => attempt.dispatchId), task.startup?.dispatchId]
    const matches = (retry: string | undefined) => visibleLaunchId(run.runId, task.taskId, retry, agent) === entry.requestId
    return retries.some(matches) ? [{ run, task, retryOf: retries.find(matches) }] : []
  }))
}

function receiptOwners(entry: MutationRecord, runs: PipelineRun[]): PipelineRun[] {
  if (isVisibleLaunch(entry)) return launchMatches(entry, runs).map(match => match.run)
  if (entry.args[0] !== 'orchestration') return []
  const native = argument(entry.args, '--run') ?? (entry.args[1] === 'run-use' ? argument(entry.args, '--id') : undefined)
  const dispatch = argument(entry.args, '--dispatch')
  if (native) return runs.filter(run => run.runId === native)
  if (dispatch) return runs.filter(run => Object.values(run.tasks).some(task => task.startup?.dispatchId === dispatch || task.attempts.some(attempt => attempt.dispatchId === dispatch)))
  const owner = argument(entry.args, '--from')
  return runs.filter(run => !!owner && run.coordinatorHandle === owner && entry.args[1] !== 'run-create')
}

function hasSavedLaunchOwner(entry: MutationRecord, runs: PipelineRun[]): boolean {
  const owner = entry.launch
  return owner !== undefined && runs.some(run => run.runId === owner.runId && Object.values(run.tasks).some(task => task.taskId === owner.taskId))
}

export class OrcaClient {
  constructor(
    private readonly runner: CommandRunner = defaultRunner,
    private readonly executable = resolveOrcaExecutable(),
    private readonly journal: MutationJournal = new MemoryMutationJournal(),
    private readonly options: OrcaClientOptions = {}
  ) {}

  /** True when this agent may start only through the identity-checked launcher. */
  guardsAgent(agent: string): boolean {
    return agent === 'claude' && this.options.claudeIdentity?.().mode === 'enforce'
  }

  /** Orca's saved-account record, evaluated against the authorised identity. Never reads credentials. */
  async verifyClaudeIdentity(): Promise<ClaudeIdentityVerdict> {
    const policy = this.options.claudeIdentity?.()
    if (!policy || policy.mode !== 'enforce') return { ok: false, code: 'policy-incomplete', reason: 'Claude identity policy is not enforced.' }
    let listed: Record<string, unknown>
    try { listed = await this.call(['account', 'list', '--agent', 'claude'], 15_000) }
    catch (error) { return { ok: false, code: 'identity-unknown', reason: `Orca account list failed: ${error instanceof Error ? error.message : String(error)}` } }
    return evaluateClaudeIdentity(policy, claudeAccountsFromList(listed))
  }

  private async requireClaudeIdentity(): Promise<VerifiedClaude> {
    const verdict = await this.verifyClaudeIdentity()
    if (!verdict.ok) throw Object.assign(new Error(`Claude identity not verified (${verdict.code}): ${verdict.reason} No worker was started.`), { startOutcome: 'rejected', identityRefusal: verdict.code })
    return verdict
  }

  async call(args: string[], timeoutMs?: number): Promise<Record<string, unknown>> {
    const result = await this.runner(this.executable, [...args, '--json', ...(args[0] === 'orchestration' ? ['--full'] : [])], undefined, timeoutMs)
    const parsed = payload(result.stdout || result.stderr)
    const root = record(parsed)
    if (result.code !== 0 || root.ok === false) {
      const error = new Error(errorMessage(parsed, `O comando do Orca terminou com código ${result.code}: ${result.stderr || result.stdout}`)) as Error & { details?: unknown }
      error.details = parsed
      throw error
    }
    return record(root.result)
  }

  /** Waits for the agent's prompt. A menu on its screen needs a person, so say where to answer it. */
  private async waitForAgent(handle: string, agent: string, timeoutMs: number): Promise<void> {
    try { await this.call(['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', String(timeoutMs)], timeoutMs + 5_000) }
    catch (error) {
      const reason = record(record(record(record(error).details).result).wait).blockedReason
      if (typeof reason !== 'string') throw error
      throw Object.assign(new Error(`O ${agent} abriu com um menu na tela e espera a sua resposta (${reason}). Responda na sessão dele e depois use Diagnosticar e continuar. A tarefa ainda não foi enviada.`), { details: record(error).details })
    }
  }

  private async executeMutation(record: MutationRecord, timeoutMs?: number): Promise<Record<string, unknown>> {
    await this.journal.put(record)
    try {
      const result = await this.call([...record.args, '--retry-request', record.requestId], timeoutMs)
      await this.journal.put({ ...record, status: 'completed', result })
      return result
    } catch (error) {
      if (error instanceof Error && 'details' in error) {
        const result = recordResult(error)
        await this.journal.put({ ...record, status: 'failed', error: error.message, ...(Object.keys(result).length ? { result } : {}) })
      }
      throw error
    }
  }

  private async recoverMutation(record: MutationRecord, original?: unknown): Promise<Record<string, unknown>> {
    let shown: Record<string, unknown>
    try {
      shown = await this.call(['orchestration', 'request-show', '--request', record.requestId])
    } catch {
      throw original instanceof Error ? original : new Error(`Não foi possível recuperar a operação ${record.requestId}`)
    }
    const requestData = recordRequest(shown)
    const status = shown.state ?? shown.status ?? requestData.state ?? requestData.status
    if (status === 'completed') {
      const receipt = recordReceipt(shown, requestData)
      await this.journal.put({ ...record, status: 'completed', result: receipt })
      return receipt
    }
    if (status === 'pending') return this.executeMutation(record)
    const error = new Error(`O Orca não confirmou a operação ${record.requestId}: ${String(status ?? 'absent')}${original instanceof Error ? `; ${original.message}` : ''}`)
    await this.journal.put({ ...record, status: 'failed', error: error.message })
    throw error
  }

  async mutationReceipt(requestId: string): Promise<MutationRecord | undefined> {
    return (await this.journal.list()).find(record => record.requestId === requestId)
  }

  private async mutate(args: string[], timeoutMs?: number, requestId: string = randomUUID()): Promise<Record<string, unknown>> {
    const previous = await this.mutationReceipt(requestId)
    if (previous) {
      if (mutationIdentity(previous.args) !== mutationIdentity(args)) throw new Error('Mutation identity reused with different arguments')
      if (previous.status === 'completed') return previous.result ?? {}
      if (previous.status === 'failed') throw new Error(previous.error ?? 'Native mutation previously failed')
      return this.recoverMutation(previous)
    }
    const mutation: MutationRecord = { requestId, args, status: 'pending' }
    try {
      return await this.executeMutation(mutation, timeoutMs)
    } catch (error) {
      if (error instanceof Error && 'details' in error) throw error
      return this.recoverMutation(mutation, error)
    }
  }

  async recoverPending(belongs: (entry: MutationRecord) => boolean = () => true): Promise<void> {
    const pending = (await this.journal.list()).filter(record => record.status === 'pending' && belongs(record))
    for (const record of pending) {
      if (record.args[0] !== 'orchestration') throw new Error(`Resource operation ${record.requestId} has an unconfirmed receipt; inspect the existing terminal before retrying. No new resource was created.`)
      await this.recoverMutation(record)
    }
  }

  // Explicit user-triggered repair. A launch-only receipt never contains task input;
  // retirement is allowed only after the native Task and Dispatch ledger agree.
  async pendingScope(runs: PipelineRun[]) {
    const pending = (await this.journal.list()).filter(entry => entry.status === 'pending')
    const affected = new Set<string>()
    const orphanedLaunches = new Set<string>()
    let ambiguous: string | undefined
    for (const entry of pending) {
      const owners = receiptOwners(entry, runs)
      if (!owners.length && isVisibleLaunch(entry) && !hasSavedLaunchOwner(entry, runs)) {
        // No current task has this launch identity. Keep the receipt for inspection,
        // but it cannot be replayed or block scheduling of other tasks.
        orphanedLaunches.add(entry.requestId)
        continue
      }
      if (owners.length !== 1) ambiguous ??= entry.requestId
      for (const owner of owners) affected.add(owner.id)
    }
    return { ambiguous, affected, orphanedLaunches }
  }

  async repairPendingLaunches(runs: PipelineRun[], selectedId?: string): Promise<string[]> {
    const notes: string[] = []
    const journal = await this.journal.list()
    const { orphanedLaunches } = await this.pendingScope(runs)
    const belongs = (entry: MutationRecord) => !orphanedLaunches.has(entry.requestId) && (!selectedId || receiptOwners(entry, runs).some(run => run.id === selectedId))
    for (const entry of journal.filter(entry => belongs(entry) && entry.status === 'pending' && entry.args[0] === 'orchestration')) await this.recoverMutation(entry)
    for (const entry of (await this.journal.list()).filter(entry => belongs(entry) && entry.args[0] !== 'orchestration' && (entry.status === 'pending' || record(entry.result?.pipelineRecovery).kind))) {
      const flag = (name: string) => { const index = entry.args.indexOf(name); return index < 0 ? undefined : entry.args[index + 1] }
      const guardedEntry = isGuardedLaunch(entry)
      if (!guardedEntry && (entry.args[0] !== 'agent' || entry.args[1] !== 'launch' || entry.args.includes('--prompt'))) throw new Error(`Não foi possível conferir a operação ${entry.requestId} automaticamente. O resultado dela precisa ser confirmado.`)
      const agent = flag('--agent') ?? entry.launch?.agent
      const matches = launchMatches(entry, runs)
      if (matches.length !== 1) throw new Error(`A operação ${entry.requestId} não corresponde a uma única tarefa salva.`)
      const { run, task, retryOf } = matches[0]
      if (entry.status !== 'pending' && !task.unconfirmedStart) continue
      const step = run.scenario.steps.find(step => step.id === task.stepId)
      const worktree = step?.placement.worktree === 'current' ? run.workspaceSelector ?? `path:${run.workspacePath}` : step?.placement.worktree
      if (!step || (!guardedEntry && flag('--worktree') !== worktree) || ![step.agent, ...step.fallback].includes(agent ?? '') || step.placement.host !== 'local') throw new Error('A operação salva não corresponde ao agente e à pasta de trabalho do passo.')
      const listed = await this.call(['orchestration', 'worker-list', '--run', run.runId])
      if (!Array.isArray(listed.workers)) throw new Error('O Orca devolveu uma lista incompleta de agentes. A recuperação parou.')
      const known = new Set(task.attempts.map(attempt => attempt.dispatchId))
      if (task.startup) known.add(task.startup.dispatchId)
      const workers = listed.workers.map(record).filter(worker => worker.taskId === task.taskId && !known.has(String(worker.dispatchId)))
      if (workers.length > 1) throw new Error('Há vários agentes desconhecidos para esta tarefa. Nada foi iniciado de novo.')
      if (workers.length === 1) {
        const id = workers[0].dispatchId
        const provider = record(record(workers[0].projection).provider).id ?? workers[0].agent
        const observedAgent = typeof provider === 'string' ? provider.split('/')[0] : undefined
        if (!observedAgent || observedAgent !== agent) throw new Error('O agente encontrado não corresponde à operação salva.')
        if (typeof id !== 'string') throw new Error('O agente encontrado não tem um Dispatch ID confirmado.')
        const shown = await this.call(['orchestration', 'worker-show', '--dispatch', id])
        const dispatch = record(shown.dispatch), worker = record(shown.worker)
        const accepted = Array.isArray(worker.effects) && worker.effects.some(effect => record(effect).kind === 'dispatch_input' && record(effect).state === 'accepted')
        if (dispatch.id !== id || dispatch.runId !== run.runId || (dispatch.taskId ?? dispatch.task_id) !== task.taskId || (dispatch.retryOfDispatchId ?? undefined) !== retryOf || !accepted) throw new Error('O agente encontrado ainda não confirmou que recebeu a tarefa.')
        await this.journal.put({ ...entry, status: 'completed', result: { recoveredDispatchId: id, pipelineRecovery: { kind: 'adopted', runId: run.runId, taskId: task.taskId } } })
        task.attempts.push({ dispatchId: id, agent: observedAgent, status: 'running', startedAt: typeof dispatch.dispatchedAt === 'string' ? dispatch.dispatchedAt : new Date().toISOString() })
        task.status = 'running'; task.agent = observedAgent; task.recoveryAgent = undefined; task.unconfirmedStart = undefined; task.error = undefined; task.startup = undefined
        notes.push(`${step.title}: a sessão de agente que já estava aberta foi reaproveitada.`)
      } else {
        const native = (await this.listTasks(run.runId)).find(item => item.id === task.taskId)
        if (!native || !['ready', 'pending'].includes(String(native.status)) || task.attempts.at(-1)?.status === 'running') throw new Error(`${step.title}: não há confirmação de que a tarefa esteja livre para iniciar.`)
        const identity = record(entry.result?.pipelineLaunchTerminal)
        // A guarded Claude terminal is never adopted after a crash: its identity
        // check cannot be replayed, so a fresh guarded launch is required.
        if (!guardedEntry && typeof identity.handle === 'string' && typeof identity.incarnationId === 'string') {
          const shown = record((await this.call(['terminal', 'show', '--terminal', identity.handle])).terminal)
          if (shown.handle !== identity.handle || shown.incarnationId !== identity.incarnationId || shown.worktreeId !== identity.worktreeId || shown.worktreePath !== identity.worktreePath || shown.agentIdentity !== agent || shown.connected !== true || shown.writable !== true || record(shown.agentWait).reason) throw new Error('A sessão original mudou ou está esperando uma ação sua. Nenhuma sessão nova foi criada.')
          await this.waitForAgent(identity.handle, agent ?? 'agente', 15_000)
          const owned = { ...identity, runId: run.runId, taskId: task.taskId, agent }
          await this.journal.put({ ...entry, status: 'completed', result: { ...entry.result, pipelineOwnedTerminal: owned, pipelineRecovery: { kind: 'ready-terminal', runId: run.runId, taskId: task.taskId } } })
          notes.push(`${step.title}: a sessão original do agente foi recuperada.`)
        } else {
        await this.journal.put({ ...entry, status: 'failed', error: 'Conferido: a sessão não recebeu a tarefa, que está livre para iniciar.', result: { pipelineRecovery: { kind: 'not-dispatched', runId: run.runId, taskId: task.taskId } } })
        }

        task.status = 'failed'; task.unconfirmedStart = undefined; task.pendingTerminalHandle = undefined
        run.status = 'failed'
        notes.push(`${step.title}: confirmado que a tarefa não chegou a iniciar.`)
      }
      run.updatedAt = new Date().toISOString()
    }
    await this.recoverPending(belongs)
    return notes
  }

  async reconcile(run: PipelineRun): Promise<void> {
    await this.recoverPending(entry => receiptOwners(entry, [run]).length === 1)
    const journal = await this.journal.list()
    for (const task of Object.values(run.tasks).filter(task => task.unconfirmedStart)) {
      const known = new Set(task.attempts.map(attempt => attempt.dispatchId))
      const previous = task.attempts.at(-1)
      const expectedRetry = task.startup?.dispatchId ?? (previous?.taskId && previous.taskId !== task.taskId ? undefined : previous?.dispatchId)
      const flag = (args: string[], name: string) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1] }
      const operations = journal.filter(entry => entry.args[0] === 'orchestration' && entry.args[1] === 'worker-start' && flag(entry.args, '--run') === run.runId && flag(entry.args, '--task') === task.taskId && flag(entry.args, '--retry-of') === expectedRetry)
      const completed = operations.filter(entry => (entry.status === 'completed' || entry.status === 'failed') && entry.result).at(-1)?.result
      let id = completed ? record(completed.dispatch).id ?? completed.dispatchId ?? completed.dispatch_id ?? record(completed.worker).id ?? record(completed.launch).dispatchId : undefined
      if (typeof id !== 'string') {
        const listed = await this.call(['orchestration', 'worker-list', '--run', run.runId])
        const candidates = Array.isArray(listed.workers) ? listed.workers.map(record).filter(worker => worker.taskId === task.taskId && typeof worker.dispatchId === 'string' && !known.has(worker.dispatchId)) : undefined
        if (candidates?.length === 1) id = candidates[0].dispatchId
        // Orca answered the start with an error, or it was never sent, and its ledger
        // shows no worker that this pipeline does not know: nothing is running.
        else if (candidates?.length === 0 && operations.every(entry => entry.status === 'failed')) {
          const native = (await this.listTasks(run.runId)).find(item => item.id === task.taskId)
          if (native && !['dispatched', 'running'].includes(String(native.status))) {
            task.unconfirmedStart = undefined; task.retryRequested = undefined; task.waitReason = undefined
            task.status = 'failed'; task.activity = 'startup-failed'
            task.error = operations.at(-1)?.error ?? task.error ?? 'O Orca confirmou que o agente não foi iniciado'
            continue
          }
        }
      }
      if (typeof id !== 'string') throw new Error('Native startup receipt remains unknown; no replacement was started')
      const shown = await this.call(['orchestration', 'worker-show', '--dispatch', id, '--full'])
      const dispatch = record(shown.dispatch), worker = record(shown.worker)
      if (dispatch.id !== id || (dispatch.taskId ?? dispatch.task_id) !== task.taskId || dispatch.runId !== run.runId || (dispatch.retryOfDispatchId ?? undefined) !== expectedRetry) throw new Error('Native startup receipt identity mismatch')
      const accepted = Array.isArray(worker.effects) && worker.effects.some(effect => record(effect).kind === 'dispatch_input' && record(effect).state === 'accepted')
      if (accepted) {
        if (!known.has(id)) task.attempts.push({ dispatchId: id, agent: task.agent, status: 'running', startedAt: typeof dispatch.dispatchedAt === 'string' ? dispatch.dispatchedAt : new Date().toISOString() })
        task.startup = undefined; task.status = 'running'; task.unconfirmedStart = undefined; task.retryRequested = undefined; task.error = undefined; task.waitReason = undefined; task.activityObservedAt = undefined
      } else if (['failed', 'abandoned', 'stopped'].includes(String(worker.state))) {
        task.startup = { dispatchId: id, ...(typeof worker.agentTerminalHandle === 'string' ? { terminalHandle: worker.agentTerminalHandle } : {}), stage: typeof worker.stage === 'string' ? worker.stage : undefined }
        task.status = 'failed'; task.unconfirmedStart = undefined; task.error = 'Native startup failed before task input was accepted'
      } else throw new Error('Native worker has not confirmed task input; startup remains unresolved')
    }
  }

  async createPipelineWorkspace(source: Workspace, name: string): Promise<Workspace> {
    if (source.hostId && source.hostId !== 'local') throw new Error('Um workspace separado do Pipeline exige um projeto Git local. Escolha um projeto local ou desligue o workspace separado.')
    const shown = await this.call(['worktree', 'show', '--worktree', workspaceSelector(source)])
    const parent = record(shown.worktree)
    const repoId = parent.repoId
    const head = parent.head ?? record(parent.git).head
    if (typeof repoId !== 'string' || typeof head !== 'string') throw new Error('Criar um workspace do Pipeline exige Git. Para uma pasta comum, desligue o workspace separado.')
    const result = await this.call([
      'worktree', 'create', '--repo', `id:${repoId}`, '--name', `pipeline-${name}-${randomUUID().slice(0, 8)}`,
      '--parent-worktree', workspaceSelector(source), '--base-branch', head, '--setup', 'skip'
    ], 180_000)
    const workspace = record(result.worktree)
    if (typeof workspace.id !== 'string' || typeof workspace.path !== 'string') throw new Error('O Orca não devolveu o workspace criado. Confira o menu lateral antes de tentar de novo.')
    return { id: workspace.id, kind: 'worktree', path: workspace.path, name: typeof workspace.displayName === 'string' ? workspace.displayName : `Pipeline: ${name}`, branch: typeof workspace.branch === 'string' ? workspace.branch : null, hostId: null }
  }

  async failedStartup(runId: string, taskId: string): Promise<{ dispatchId: string; terminalHandle?: string; stage?: string } | undefined> {
    const result = await this.call(['orchestration', 'worker-list', '--run', runId])
    const workers = Array.isArray(result.workers) ? result.workers.map(record).filter(worker => worker.taskId === taskId) : []
    const worker = workers[0]
    if (!worker) return undefined
    // worker-list reports the settled state as `state`; `workerState` stays supported for older Orca builds.
    const workerState = String(worker.workerState ?? worker.state)
    // A worker that finished its turn is not a failed startup: Orca refuses to retry from it.
    if (workerState === 'succeeded') return undefined
    if (!['failed', 'abandoned', 'stopped'].includes(workerState) || typeof worker.dispatchId !== 'string') throw new Error('Este passo já tem um início não concluído ou não confirmado. Confira a sessão dele antes de tentar de novo.')
    const terminalHandle = worker.agentTerminalHandle ?? worker.terminal
    return { dispatchId: worker.dispatchId, ...(typeof terminalHandle === 'string' ? { terminalHandle } : {}) }
  }

  async clearRefusedLaunch(runId: string, taskId: string, retryOf: string | undefined, agent: string): Promise<void> {
    const launchId = visibleLaunchId(runId, taskId, retryOf, agent)
    const receipt = await this.mutationReceipt(launchId)
    if (receipt?.status === 'failed') await this.journal.drop(launchId)
  }

  async openWorker(dispatchId: string, environment = 'local'): Promise<void> {
    const result = await this.call(['orchestration', 'worker-show', '--dispatch', dispatchId, '--full'])
    const handle = record(result.worker).agentTerminalHandle ?? record(result.dispatch).assigneeHandle
    if (typeof handle !== 'string' || handle.startsWith('structworker_')) throw new Error('Esta execução usou um agente do Orca em segundo plano. A saída está no histórico de tentativas; novas execuções locais abrem sessões visíveis.')
    await this.call(['terminal', 'switch', '--terminal', handle, ...(environment !== 'local' ? ['--environment', environment] : [])])
  }

  async createRun(objective: string, coordinatorHandle: string): Promise<string> {
    const result = await this.mutate(['orchestration', 'run-create', '--objective', objective, '--from', coordinatorHandle])
    const id = record(result.run).id
    if (typeof id !== 'string') throw new Error('O Orca não devolveu o ID da execução')
    return id
  }

  async bindRun(runId: string, coordinatorHandle: string): Promise<void> {
    await this.mutate(['orchestration', 'run-use', '--id', runId, '--from', coordinatorHandle])
  }

  async coordinatorAlive(coordinatorHandle: string): Promise<boolean | undefined> {
    try {
      const shown = record((await this.call(['terminal', 'show', '--terminal', coordinatorHandle], 15_000)).terminal)
      return typeof shown.connected === 'boolean' ? shown.connected : undefined
    } catch (error) {
      return ['terminal_handle_stale', 'terminal_not_found'].includes(orcaError(error).code ?? '') ? false : undefined
    }
  }

  reviseTask(run: PipelineRun, step: ScenarioStep, revision: number, spec: string, dependencies: string[]): Promise<string> {
    const requestId = operationUuid(`revision:${run.runId}:${step.id}:${revision}`)
    return this.createTask(run.runId, run.coordinatorHandle, step, spec, dependencies, requestId)
  }

  /**
   * Orca retries only a failed or blocked Task, and gives up on one after three
   * failures. A review whose worker finished, or such a Task, continues in a new one.
   */
  async prepareRetry(run: PipelineRun, step: ScenarioStep, task: PipelineTask): Promise<string | undefined> {
    const previous = task.attempts.at(-1)
    if (!previous || (previous.taskId ?? task.taskId) !== task.taskId) return undefined
    const failures = task.attempts.filter(attempt => (attempt.taskId ?? task.taskId) === task.taskId).length
    if (!['review', 'acceptance', 'validation'].includes(previous.failure?.phase ?? '') && failures < 3) {
      const native = (await this.listTasks(run.runId)).find(item => item.id === task.taskId)
      if (native?.status !== 'completed') return undefined
    }
    const local = step.placement.host === 'local' && step.placement.worktree === 'current'
    return this.createTask(run.runId, run.coordinatorHandle, step, taskSpec(step, undefined, run.runId, run.scenario.version === 2 || local, local ? run.workspacePath : undefined), [], operationUuid('after:' + previous.dispatchId))
  }

  async createTask(runId: string, coordinatorHandle: string, step: ScenarioStep, spec: string, dependencies: string[], requestId?: string): Promise<string> {
    requestId ??= operationUuid('task:' + runId + ':' + step.id)
    const result = await this.mutate([
      'orchestration', 'task-create', '--run', runId, '--from', coordinatorHandle,
      '--task-title', step.title, '--display-name', step.title,
      '--spec', spec, '--deps', JSON.stringify(dependencies)
    ], undefined, requestId)
    const id = record(result.task).id
    if (typeof id !== 'string') throw new Error(`O Orca não devolveu o ID da tarefa de ${step.id}`)
    return id
  }

  async createGate(runId: string, coordinatorHandle: string, taskId: string, question: string, requestId?: string): Promise<string> {
    const result = await this.mutate([
      'orchestration', 'gate-create', '--task', taskId, '--question', question,
      '--options', JSON.stringify(['approve', 'reject']), '--from', coordinatorHandle
    ], undefined, requestId)
    const id = record(result.gate).id ?? result.id
    if (typeof id !== 'string') throw new Error(`O Orca não devolveu o ID da aprovação de ${taskId}`)
    return id
  }

  async listGates(runId: string, taskId: string): Promise<Record<string, unknown>[]> {
    const result = await this.call(['orchestration', 'gate-list', '--run', runId, '--task', taskId])
    return Array.isArray(result.gates) ? result.gates.map(record) : []
  }

  async resolveGate(gateId: string, coordinatorHandle: string, resolution: 'approve' | 'reject'): Promise<void> {
    await this.mutate(['orchestration', 'gate-resolve', '--id', gateId, '--resolution', resolution, '--from', coordinatorHandle])
  }

  async completeTask(runId: string, owner: string, taskId: string, result: string): Promise<void> {
    await this.mutate(['orchestration', 'task-update', '--run', runId, '--from', owner, '--id', taskId, '--status', 'completed', '--result', result], undefined, operationUuid(`human-review:${runId}:${taskId}`))
  }

  async listTasks(runId: string): Promise<Record<string, unknown>[]> {
    const result = await this.call(['orchestration', 'task-list', '--run', runId, '--full'])
    return Array.isArray(result.tasks) ? result.tasks.map(record) : []
  }

  async skipTask(runId: string, owner: string, taskId: string, reason: string, requestId?: string): Promise<void> {
    await this.mutate(['orchestration', 'task-update', '--run', runId, '--from', owner, '--id', taskId, '--status', 'blocked',
      '--result', JSON.stringify({ provenance: 'pipeline_condition', outcome: 'skipped', reason })], undefined, requestId)
  }

  async prepareCheckpoint(run: PipelineRun, step: ScenarioStep, taskId: string, body: string): Promise<void> {
    if (step.placement.host !== 'local') throw new Error('Durable checkpoint transfer currently requires a local placement; no replacement was started')
    // The checkpoint goes into the checkout the next attempt works in.
    const root = step.placement.worktree === 'current' ? run.workspacePath : (await this.stepWorktree(run, step)).path
    const native = (await this.listTasks(run.runId)).find(task => task.id === taskId)
    const path = checkpointFile(run.runId, step.id)
    if (typeof native?.spec !== 'string' || !native.spec.includes(path)) throw new Error('Native Task predates durable file checkpoints. Start a new run from the same YAML; no replacement was started.')
    await new ArtifactStore(root).saveCheckpoint(run, step.id, body)
  }

  async preflight(step: ScenarioStep): Promise<void> {
    if (step.placement.host === 'local') return
    const environment = step.placement.host
    const status = await this.call(['status', '--environment', environment])
    const runtime = record(status.runtime)
    if (runtime.state !== 'ready') throw new Error(`O host remoto ${environment} não está pronto: ${String(runtime.state ?? 'unknown')}`)
    const capabilities = Array.isArray(runtime.capabilities) ? runtime.capabilities : []
    if ((step.model || step.effort) && !capabilities.includes('orchestration.worker-launch-preferences.v1')) {
      throw new Error(`O host remoto ${environment} não aceita escolher modelo ou esforço na orquestração`)
    }
    if (step.placement.worktree === 'new-child' || step.placement.worktree === 'new-top-level') {
      await this.call(['repo', 'show', '--repo', step.placement.repo!, '--environment', environment])
    } else {
      await this.call(['worktree', 'show', '--worktree', step.placement.worktree, '--environment', environment])
    }
  }

  async startWorker(
    run: { runId: string; coordinatorHandle: string; workspacePath: string; workspaceSelector?: string; visibleWorkers?: boolean; focusWorker?: boolean; tasks?: PipelineRun['tasks'] },
    step: ScenarioStep, taskId: string, agent: string, retryOf?: string, reuseTerminal?: string, requestId?: string
  ): Promise<string> {
    try { return await this.startWorkerImpl(run, step, taskId, agent, retryOf, reuseTerminal, requestId) }
    catch (error) {
      const receipt = record(record(record(error).details).result)
      if (error instanceof Error && record(error).startOutcome !== 'rejected' && receipt.state !== 'failed') Object.assign(error, { startOutcome: 'unknown' })
      throw error
    }
  }

  /** Sends worker-start and marks the refusals that Orca decides before starting anything. */
  private async sendStart(args: string[], requestId: string | undefined, terminal: string | undefined): Promise<Record<string, unknown>> {
    try { return await this.mutate(args, 180_000, requestId) }
    catch (error) {
      if (error instanceof Error) {
        const { code, refused: refusedByCode } = orcaError(error)
        // Older Orca builds send the precondition only as text.
        const refused = refusedByCode || 'details' in error && /^Task \S+ is blocked; only a ready Task can start\./.test(error.message)
        Object.assign(error, { launchedTerminal: terminal })
        if (refused) Object.assign(error, { startOutcome: 'rejected', ...(COORDINATOR_UNBOUND.has(code ?? '') ? { coordinatorUnbound: true } : {}) })
      }
      throw error
    }
  }

  private async startWorkerImpl(
    run: { runId: string; coordinatorHandle: string; workspacePath: string; workspaceSelector?: string; visibleWorkers?: boolean; focusWorker?: boolean; tasks?: PipelineRun['tasks'] },
    step: ScenarioStep,
    taskId: string,
    agent: string,
    retryOf?: string,
    reuseTerminal?: string,
    requestId?: string
  ): Promise<string> {
    const guarded = this.guardsAgent(agent)
    if (guarded && step.placement.host !== 'local') throw Object.assign(new Error('Claude identity can be verified only for local workers. Run this step on this machine; no worker was started.'), { startOutcome: 'rejected' })
    await this.preflight(step)
    if (Object.values(run.tasks ?? {}).some(task => task.taskId === taskId && task.retryRequested)) {
      const task = (await this.listTasks(run.runId)).find(task => task.id === taskId)
      let result = record(task?.result)
      if (typeof task?.result === 'string') { try { result = record(JSON.parse(task.result)) } catch {} }
      if (task?.status === 'blocked' && result.provenance === 'pipeline_condition' && result.outcome === 'skipped') {
        await this.mutate(['orchestration', 'task-update', '--run', run.runId, '--from', run.coordinatorHandle, '--id', taskId, '--status', 'ready', '--result', JSON.stringify({ provenance: 'pipeline_condition', outcome: 'reopened', reason: 'Explicit retry re-evaluated the predecessor results' })])
      }
    }
    if (guarded) return this.startGuardedClaude(run, step, taskId, retryOf, reuseTerminal, requestId)
    // A local step in a new worktree keeps one checkout across retries and agent fallbacks.
    const pinned = step.placement.host === 'local' && (step.placement.worktree === 'new-child' || step.placement.worktree === 'new-top-level') ? await this.stepWorktree(run, step) : undefined
    const worktree = pinned?.selector ?? (step.placement.worktree === 'current' ? run.workspaceSelector ?? `path:${run.workspacePath}` : step.placement.worktree)
    let terminal: string | undefined = reuseTerminal
    const visible = run.visibleWorkers && step.placement.host === 'local' && !['new-child', 'new-top-level'].includes(worktree)
    if (reuseTerminal) {
      const shown = record((await this.call(['terminal', 'show', '--terminal', reuseTerminal])).terminal)
      if (shown.agentIdentity !== agent || shown.connected !== true || shown.writable !== true) throw Object.assign(new Error('A sessão original do agente mudou ou não está disponível. Nada foi enviado de novo.'), { startOutcome: 'rejected' })
      if (record(shown.agentWait).reason) throw Object.assign(new Error(`Feche primeiro o menu na sessão do agente: ${String(record(shown.agentWait).reason)}`), { startOutcome: 'rejected' })
    }
    if (visible && !terminal) {
      const targetPath = pinned?.path ?? (step.placement.worktree === 'current' ? run.workspacePath : record((await this.call(['worktree', 'show', '--worktree', worktree])).worktree).path)
      if (typeof targetPath !== 'string') throw new Error('Target worktree path is unconfirmed; no visible agent was launched')
      const launchArgs = ['agent', 'launch', '--agent', agent, '--worktree', worktree, '--surface', 'terminal']
      if (run.focusWorker) launchArgs.push('--focus')
      if (step.model) launchArgs.push('--model', step.model)
      if (step.effort) launchArgs.push('--effort', step.effort)
      const launchId = visibleLaunchId(run.runId, taskId, retryOf, agent)
      const entry: MutationRecord = { requestId: launchId, args: launchArgs, status: 'pending', launch: { runId: run.runId, taskId, retryOf } }
      const prior = await this.mutationReceipt(launchId)
      if (prior && JSON.stringify(prior.args) !== JSON.stringify(launchArgs)) throw new Error('Visible agent launch identity was reused with different arguments')
      if (prior?.status === 'pending') throw new Error('Visible agent launch receipt is unconfirmed; inspect the existing window. No second agent was launched.')
      let owned = record(prior?.result?.pipelineOwnedTerminal) as Partial<OwnedTerminal>
      if (!prior) {
        await this.journal.put(entry)
        let launched: Record<string, unknown>
        try { launched = await this.call(launchArgs, 180_000) }
        catch (error) {
          await this.journal.put({ ...entry, error: error instanceof Error ? error.message : String(error) })
          throw error
        }
        await this.journal.put({ ...entry, result: launched })
        const outcome = record(launched.outcome ?? record(launched.launch).outcome)
        const handle = outcome.handle ?? launched.agentTerminalHandle ?? launched.terminalHandle
        if (typeof handle !== 'string') throw new Error('O Orca não devolveu a sessão visível do agente. Confira o workspace antes de tentar de novo.')
        let shown = record((await this.call(['terminal', 'show', '--terminal', handle])).terminal)
        if (shown.handle === handle && typeof shown.incarnationId === 'string') await this.journal.put({ ...entry, result: { ...launched, pipelineLaunchTerminal: { handle, incarnationId: shown.incarnationId, worktreeId: shown.worktreeId, worktreePath: shown.worktreePath } } })
        for (let attempt = 0; shown.agentIdentity !== agent && attempt < 300; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100))
          shown = record((await this.call(['terminal', 'show', '--terminal', handle])).terminal)
        }
        if (shown.handle !== handle || typeof shown.incarnationId !== 'string' || typeof shown.worktreeId !== 'string' || shown.worktreePath !== targetPath || shown.agentIdentity !== agent || shown.connected !== true || shown.writable !== true) throw new Error('Visible terminal ownership and agent readiness were not confirmed; no task input was sent')
        await this.waitForAgent(handle, agent, 30_000)
        owned = { handle, incarnationId: shown.incarnationId, worktreeId: shown.worktreeId, worktreePath: shown.worktreePath, runId: run.runId, taskId, agent }
        await this.journal.put({ ...entry, status: 'completed', result: { ...launched, pipelineOwnedTerminal: owned } })
      }
      if (typeof owned.handle !== 'string' || typeof owned.incarnationId !== 'string') throw new Error('Visible terminal receipt is incomplete; no task input was sent')
      terminal = owned.handle
      await this.call(['terminal', 'rename', '--terminal', terminal, '--title', `${step.title} · ${agent}`]).catch(() => undefined)
    }
    const args = [
      'orchestration', 'worker-start', '--run', run.runId, '--from', run.coordinatorHandle,
      '--task', taskId, ...(terminal ? ['--terminal', terminal] : ['--agent', agent]), '--worktree', worktree
    ]
    if (step.placement.host !== 'local') args.push('--on', step.placement.host)
    if (step.placement.repo) args.push('--repo', step.placement.repo)
    if (step.placement.name) args.push('--name', step.placement.name)
    if (step.placement.setup) args.push('--setup', step.placement.setup)
    if (run.visibleWorkers) args.push('--keep-open')
    if (!terminal && step.model) args.push('--model', step.model)
    if (!terminal && step.effort) args.push('--effort', step.effort)
    if (retryOf) args.push('--retry-of', retryOf)
    const result = await this.sendStart(args, requestId, terminal)
    const dispatch = record(result.dispatch)
    const launch = record(result.launch)
    const id = dispatch.id ?? result.dispatchId ?? result.dispatch_id ?? record(result.worker).id ?? launch.dispatchId
    if (typeof id !== 'string') throw new Error(`O Orca não devolveu o Dispatch ID de ${step.id}: ${JSON.stringify(result).slice(0, 500)}`)
    return id
  }

  /**
   * A running guarded Claude worker stays trusted only while Orca's account
   * record is unchanged and its terminal is the same PTY generation the guard
   * started. A restart (for example after an account switch) is a new identity.
   */
  async verifyGuardedAttempt(runId: string, taskId: string): Promise<{ ok: boolean; reason?: string }> {
    const identity = await this.verifyClaudeIdentity()
    if (!identity.ok) return { ok: false, reason: `Claude identity no longer verified (${identity.code}): ${identity.reason}` }
    const owner = (await this.journal.list()).filter(entry => isGuardedLaunch(entry) && entry.status === 'completed' && record(entry.result?.pipelineOwnedTerminal).runId === runId && record(entry.result?.pipelineOwnedTerminal).taskId === taskId).at(-1)
    const owned = record(owner?.result?.pipelineOwnedTerminal)
    if (!owner || typeof owned.handle !== 'string') return { ok: false, reason: 'The running Claude worker has no guarded launch receipt' }
    if (owner.launch?.guardedHome !== identity.home) return { ok: false, reason: 'The authorised Claude folder changed after this worker started' }
    let shown: Record<string, unknown>
    try { shown = record((await this.call(['terminal', 'show', '--terminal', owned.handle])).terminal) }
    catch (error) { return { ok: false, reason: `Guarded terminal could not be inspected: ${error instanceof Error ? error.message : String(error)}` } }
    if (shown.incarnationId !== owned.incarnationId) return { ok: false, reason: 'The guarded Claude terminal was restarted; its new session was not verified' }
    if (shown.agentIdentity !== undefined && shown.agentIdentity !== 'claude') return { ok: false, reason: 'The guarded terminal no longer runs Claude' }
    return { ok: true }
  }

  /**
   * One Orca worktree per step lineage. Retries, agent fallbacks, repairs and
   * evidence reviews of a step continue in the checkout its first attempt used.
   */
  async stepWorktree(run: { runId: string; workspacePath: string; workspaceSelector?: string }, step: ScenarioStep): Promise<{ selector: string; path: string }> {
    const placement = step.placement.worktree
    if (placement === 'current') return { selector: run.workspaceSelector ?? `path:${run.workspacePath}`, path: run.workspacePath }
    if (placement !== 'new-child' && placement !== 'new-top-level') {
      const path = record((await this.call(['worktree', 'show', '--worktree', placement])).worktree).path
      if (typeof path !== 'string') throw new Error(`Worktree ${placement} has no confirmed path; no worker was started`)
      return { selector: placement, path }
    }
    if (step.placement.host !== 'local') throw new Error('A pipeline-owned worktree is created only on this machine')
    const lineage = step.gateFor ?? step.id
    const digest = createHash('sha256').update(`${run.runId}:${lineage}`).digest('hex')
    const requestId = `pipeline-worktree-${digest.slice(0, 32)}`
    const prior = await this.mutationReceipt(requestId)
    if (prior?.status === 'pending') throw new Error(`Worktree creation for ${lineage} is unconfirmed; inspect Orca's workspaces before retrying. Nothing new was created.`)
    if (prior?.status === 'completed') {
      const saved = record(prior.result?.worktree)
      if (typeof saved.id !== 'string') throw new Error('Saved step worktree receipt is incomplete')
      const shown = record((await this.call(['worktree', 'show', '--worktree', `id:${saved.id}`])).worktree)
      if (typeof shown.path !== 'string' || (typeof saved.path === 'string' && shown.path !== saved.path)) throw new Error(`The worktree of step ${lineage} moved or disappeared; no worker was started`)
      return { selector: `id:${saved.id}`, path: shown.path }
    }
    const name = (step.placement.name ?? `pipeline-${lineage}-${digest.slice(0, 6)}`).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60)
    let args: string[]
    if (placement === 'new-child') {
      const parentSelector = run.workspaceSelector ?? `path:${run.workspacePath}`
      const parent = record((await this.call(['worktree', 'show', '--worktree', parentSelector])).worktree)
      const repo = step.placement.repo ?? (typeof parent.repoId === 'string' ? `id:${parent.repoId}` : undefined)
      const head = parent.head ?? record(parent.git).head
      if (!repo || typeof head !== 'string') throw new Error('A new child worktree needs a Git workspace; no worker was started')
      args = ['worktree', 'create', '--repo', repo, '--name', name, '--parent-worktree', parentSelector, '--base-branch', head, '--setup', step.placement.setup ?? 'inherit']
    } else {
      if (!step.placement.repo) throw new Error('new-top-level needs placement.repo')
      args = ['worktree', 'create', '--repo', step.placement.repo, '--name', name, '--no-parent', '--setup', step.placement.setup ?? 'inherit']
    }
    const entry: MutationRecord = { requestId, args, status: 'pending' }
    await this.journal.put(entry)
    let result: Record<string, unknown>
    try { result = await this.call(args, 180_000) }
    catch (error) {
      if (error instanceof Error && 'details' in error) await this.journal.put({ ...entry, status: 'failed', error: error.message })
      throw error
    }
    const created = record(result.worktree)
    if (typeof created.id !== 'string' || typeof created.path !== 'string') throw new Error('Orca did not return the step worktree; inspect the workspace list before retrying')
    await this.journal.put({ ...entry, status: 'completed', result: { worktree: { id: created.id, path: created.path } } })
    return { selector: `id:${created.id}`, path: created.path }
  }

  private async startGuardedClaude(
    run: { runId: string; coordinatorHandle: string; workspacePath: string; workspaceSelector?: string; visibleWorkers?: boolean; focusWorker?: boolean },
    step: ScenarioStep, taskId: string, retryOf?: string, reuseTerminal?: string, requestId?: string
  ): Promise<string> {
    const identity = await this.requireClaudeIdentity()
    const target = await this.stepWorktree(run, step)
    const rejected = (text: string) => Object.assign(new Error(text), { startOutcome: 'rejected' })
    let terminal: string
    if (reuseTerminal) {
      const owner = (await this.journal.list()).find(entry => entry.launch?.guardedHome === identity.home && record(entry.result?.pipelineOwnedTerminal).handle === reuseTerminal)
      const owned = record(owner?.result?.pipelineOwnedTerminal)
      if (!owner || owned.runId !== run.runId || owned.taskId !== taskId) throw rejected('Only a terminal this pipeline started for the verified Claude account can be reused; no task input was sent.')
      const shown = record((await this.call(['terminal', 'show', '--terminal', reuseTerminal])).terminal)
      if (shown.incarnationId !== owned.incarnationId || shown.worktreePath !== target.path || shown.agentIdentity !== 'claude' || shown.connected !== true || shown.writable !== true || record(shown.agentWait).reason) throw rejected('The guarded Claude terminal changed or is waiting for the user; no task input was sent.')
      terminal = reuseTerminal
    } else {
      const launchArgs = ['terminal', 'create', '--worktree', target.selector, '--title', `${step.title} · claude`, '--command', guardedClaudeCommand(identity.home, { model: step.model, effort: step.effort })]
      if (run.focusWorker) launchArgs.push('--focus')
      const launchId = visibleLaunchId(run.runId, taskId, retryOf, 'claude')
      const entry: MutationRecord = { requestId: launchId, args: launchArgs, status: 'pending', launch: { runId: run.runId, taskId, retryOf, agent: 'claude', guardedHome: identity.home } }
      const prior = await this.mutationReceipt(launchId)
      if (prior && JSON.stringify(prior.args) !== JSON.stringify(launchArgs)) throw new Error('Visible agent launch identity was reused with different arguments')
      if (prior?.status === 'pending') throw new Error('Visible agent launch receipt is unconfirmed; inspect the existing window. No second agent was launched.')
      if (prior?.status === 'failed') throw rejected(prior.error ?? 'The guarded Claude launch for this attempt was refused')
      let owned = record(prior?.result?.pipelineOwnedTerminal) as Partial<OwnedTerminal>
      if (!prior) {
        await this.journal.put(entry)
        let launched: Record<string, unknown>
        try { launched = await this.call(launchArgs, 60_000) }
        catch (error) {
          await this.journal.put({ ...entry, error: error instanceof Error ? error.message : String(error) })
          throw error
        }
        await this.journal.put({ ...entry, result: launched })
        const handle = record(launched.terminal).handle
        if (typeof handle !== 'string') throw new Error('Orca did not return the guarded Claude terminal; inspect the workspace before retrying.')
        let shown = record((await this.call(['terminal', 'show', '--terminal', handle])).terminal)
        for (let attempt = 0; shown.agentIdentity !== 'claude' && attempt < 300; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100))
          shown = record((await this.call(['terminal', 'show', '--terminal', handle])).terminal)
        }
        if (shown.handle !== handle || typeof shown.incarnationId !== 'string' || typeof shown.worktreeId !== 'string' || shown.worktreePath !== target.path || shown.agentIdentity !== 'claude' || shown.connected !== true || shown.writable !== true) {
          // No worker-start was sent: the terminal shows why Claude did not start.
          await this.journal.put({ ...entry, status: 'failed', error: 'Claude did not start under the verified identity; the guarded terminal was left open for inspection and no task input was sent.' })
          throw rejected('Claude did not start under the verified identity; the guarded terminal was left open for inspection and no task input was sent.')
        }
        await this.waitForAgent(handle, 'claude', 30_000)
        const after = await this.verifyClaudeIdentity()
        if (!after.ok || after.accountId !== identity.accountId || after.email !== identity.email || after.organizationUuid !== identity.organizationUuid || after.home !== identity.home) {
          await this.call(['terminal', 'close', '--terminal', handle]).catch(() => undefined)
          await this.journal.put({ ...entry, status: 'failed', error: 'The saved Claude account changed while the guarded terminal started' })
          throw rejected('The saved Claude account changed while the guarded terminal started; it was closed and no task input was sent.')
        }
        owned = { handle, incarnationId: shown.incarnationId, worktreeId: shown.worktreeId, worktreePath: shown.worktreePath, runId: run.runId, taskId, agent: 'claude' }
        await this.journal.put({ ...entry, status: 'completed', result: { ...launched, pipelineOwnedTerminal: owned } })
      }
      if (typeof owned.handle !== 'string') throw new Error('Guarded terminal receipt is incomplete; no task input was sent')
      terminal = owned.handle
    }
    const args = ['orchestration', 'worker-start', '--run', run.runId, '--from', run.coordinatorHandle, '--task', taskId, '--terminal', terminal, '--worktree', target.selector]
    if (run.visibleWorkers) args.push('--keep-open')
    if (retryOf) args.push('--retry-of', retryOf)
    const result = await this.sendStart(args, requestId, undefined)
    const id = record(result.dispatch).id ?? result.dispatchId ?? result.dispatch_id ?? record(result.worker).id ?? record(result.launch).dispatchId
    if (typeof id !== 'string') throw new Error(`Orca did not return a Dispatch ID for ${step.id}`)
    return id
  }

  async workerOutput(dispatchId: string): Promise<string> {
    const result = await this.call(['orchestration', 'worker-read', '--dispatch', dispatchId, '--source', 'auto', '--limit', '120'])
    return extractText(result).slice(-24_000)
  }

  /** What the agent's terminal shows now. A provider notice may never reach the transcript. */
  async workerScreen(dispatchId: string): Promise<string> {
    return extractText(await this.call(['orchestration', 'worker-read', '--dispatch', dispatchId, '--source', 'terminal', '--limit', '60'])).slice(-12_000)
  }

  async workerFinalMessage(dispatchId: string): Promise<string | undefined> {
    const result = await this.call(['orchestration', 'worker-read', '--dispatch', dispatchId, '--source', 'auto', '--limit', '120'])
    // Terminal rows mix prompts, tool output and wrapped lines, so only an exact transcript counts.
    const messages = record(result.transcript).messages
    if (result.source !== 'transcript' || !Array.isArray(messages)) return undefined
    for (const message of messages.map(record).reverse()) {
      if (message.role !== 'assistant' || !Array.isArray(message.blocks)) continue
      const text = message.blocks.map(record).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
      if (text.trim()) return text
    }
    return undefined
  }

  async workerQuestions(dispatchId: string, runId: string): Promise<WorkerQuestion[]> {
    // Read-only history: never consume the coordinator's mailbox.
    const [inbox, workerInbox] = await Promise.all([
      this.call(['orchestration', 'inbox', '--terminal', `run:${runId}`, '--limit', '500', '--full']),
      this.call(['orchestration', 'inbox', '--terminal', `dispatch:${dispatchId}`, '--limit', '500', '--full'])
    ])
    const answers = Array.isArray(workerInbox.messages) ? workerInbox.messages.map(record) : []
    const messages = Array.isArray(inbox.messages) ? inbox.messages.map(record) : []
    return messages.filter(message => {
      const detail = typeof message.payload === 'string' ? (() => { try { return record(JSON.parse(message.payload)) } catch { return {} } })() : record(message.payload)
      return message.type === 'question' && message.run_id === runId && detail.dispatchId === dispatchId
    }).flatMap(message => {
      if (typeof message.id !== 'string' || typeof message.body !== 'string') return []
      const answered = answers.some(reply => ['reply', 'status'].includes(String(reply.type)) && reply.thread_id === message.id && reply.from_handle === `run:${runId}` && reply.to_handle === `dispatch:${dispatchId}`)
      return [{ id: message.id, question: message.body, state: answered ? 'answered' as const : 'waiting' as const, askedAt: String(message.created_at ?? '') }]
    })
  }

  async answerQuestion(run: PipelineRun, stepId: string, message: UserMessage): Promise<MessageReceipt> {
    const attempt = run.tasks[stepId]?.attempts.at(-1)
    if (!attempt || attempt.status !== 'running' || !message.questionId || !message.text.trim()) throw new Error('Escolha uma pergunta aberta do agente ativo e escreva a resposta')
    const questions = await this.workerQuestions(attempt.dispatchId, run.runId)
    const question = questions.find(question => question.id === message.questionId)
    if (!question) throw new Error('Esta pergunta não pertence à tentativa atual deste passo')
    const requestId = operationUuid(`answer:${run.runId}:${attempt.dispatchId}:${message.id}`)
    const prior = await this.mutationReceipt(requestId)
    if (prior && prior.args[prior.args.indexOf('--body') + 1] !== message.text) throw new Error('Uma resposta alterada precisa de um novo ID de mensagem')
    if (question.state !== 'waiting' && !prior) throw new Error('Esta pergunta já foi respondida; a nova resposta não foi enviada')
    await this.mutate(['orchestration', 'reply', '--id', question.id, '--run', run.runId, '--from', run.coordinatorHandle, '--body', message.text], undefined, requestId)
    return { id: message.id, questionId: question.id, state: 'delivered', at: new Date().toISOString() }
  }

  async workerObservation(dispatchId: string): Promise<{ activity: string; waitReason?: string; workerState?: string; questions?: WorkerQuestion[]; interaction?: 'native' }> {
    const result = await this.call(['orchestration', 'worker-show', '--dispatch', dispatchId, '--full'])
    const activity = record(record(result.projection).stage).activity
    const waitReason = record(record(result.observation).agentWait).reason
    const runId = record(result.dispatch).runId
    const questions = typeof runId === 'string' ? await this.workerQuestions(dispatchId, runId) : undefined
    return { workerState: typeof record(result.worker).state === 'string' ? record(result.worker).state as string : undefined, activity: questions?.some(question => question.state === 'waiting') ? 'waiting-user' : typeof activity === 'string' ? activity : 'unknown', ...(typeof waitReason === 'string' ? { waitReason } : {}), ...(questions ? { questions, interaction: 'native' as const } : {}) }
  }

  async workerActivityDone(dispatchId: string): Promise<boolean> {
    const result = await this.call(['orchestration', 'worker-show', '--dispatch', dispatchId, '--full'])
    const projection = record(result.projection)
    const stage = record(projection.stage)
    const observation = record(result.observation)
    const status = record(result.dispatch).status ?? stage.dispatch
    if (typeof status === 'string' && !['dispatched', 'running'].includes(status)) return false
    return stage.activity === 'done' || observation.status === 'exited'
  }

  async sendWorker(dispatchId: string, subject: string, body: string, coordinatorHandle: string): Promise<void> {
    await this.mutate([
      'orchestration', 'send', '--from', coordinatorHandle, '--to', `dispatch:${dispatchId}`,
      '--subject', subject, '--body', body
    ])
  }

  async stopWorker(dispatchId: string): Promise<void> {
    try { await this.mutate(['orchestration', 'worker-stop', '--dispatch', dispatchId]); return }
    catch (error) {
      const shown = await this.call(['orchestration', 'worker-show', '--dispatch', dispatchId, '--full'])
      const worker = record(shown.worker), dispatch = record(shown.dispatch)
      const handle = worker.agentTerminalHandle ?? dispatch.assigneeHandle
      const owner = (await this.journal.list()).map(entry => record(entry.result?.pipelineOwnedTerminal)).find(owner => owner.handle === handle && owner.runId === dispatch.runId && owner.taskId === (dispatch.taskId ?? dispatch.task_id)) as OwnedTerminal | undefined
      // Native --terminal treats a pre-launched CLI as external. Only its creator
      // may close it, and only the exact persisted PTY generation, never by title.
      if (!owner || worker.state !== 'stop_unknown') throw error
      const closeId = 'pipeline-close-' + createHash('sha256').update(owner.handle + ':' + owner.incarnationId).digest('hex').slice(0, 32)
      const prior = await this.mutationReceipt(closeId)
      if (prior?.status === 'pending') throw new Error('Terminal close outcome is unconfirmed; no process exit was claimed')
      if (!prior) {
        const terminal = record((await this.call(['terminal', 'show', '--terminal', owner.handle])).terminal)
        if (terminal.incarnationId !== owner.incarnationId || terminal.worktreeId !== owner.worktreeId || terminal.worktreePath !== owner.worktreePath || (terminal.agentIdentity && terminal.agentIdentity !== owner.agent)) throw new Error('Owned terminal identity changed; cancellation remains unconfirmed')
        const args = ['terminal', 'close', '--terminal', owner.handle]
        await this.journal.put({ requestId: closeId, args, status: 'pending' })
        const closed = await this.call(args)
        const close = record(closed.close)
        if (close.handle !== owner.handle || close.ptyKilled !== true) throw new Error('Terminal close did not confirm PTY termination; cancellation remains unconfirmed')
        await this.journal.put({ requestId: closeId, args, status: 'completed', result: { ...closed, pipelineOwnedTerminal: owner, processStopped: true } })
      } else if (prior.result?.processStopped !== true) throw new Error('Terminal stop receipt is incomplete')
      await this.abandonWorker(dispatchId)
    }
  }

  async abandonWorker(dispatchId: string): Promise<void> {
    await this.mutate(['orchestration', 'worker-abandon', '--dispatch', dispatchId], undefined, operationUuid('abandon:' + dispatchId))
  }

  async releaseWorker(dispatchId: string): Promise<void> {
    await this.mutate(['orchestration', 'worker-release', '--dispatch', dispatchId])
  }
}

function recordResult(error: unknown): Record<string, unknown> {
  return record(record(record(error).details).result)
}

function recordRequest(value: Record<string, unknown>): Record<string, unknown> {
  return record(value.request)
}

function recordReceipt(value: Record<string, unknown>, request: Record<string, unknown>): Record<string, unknown> {
  return record(value.receipt ?? value.result ?? request.receipt ?? value)
}

export function extractText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join('\n')
  const root = record(value)
  for (const key of ['content', 'text', 'output', 'message', 'summary', 'result', 'transcript', 'messages', 'blocks', 'terminal', 'tail']) {
    if (root[key] !== undefined) {
      const text = extractText(root[key])
      if (text) return text
    }
  }
  const rows = root.rows ?? root.entries ?? root.records ?? root.lines
  return rows === undefined ? '' : extractText(rows)
}
