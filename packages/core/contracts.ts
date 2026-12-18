import type { PipelineRun, PipelineTask, Scenario, ScenarioStep, UserMessage, MessageReceipt, WorkerQuestion, FailureInfo, Project } from './types'

export interface ProjectResolver {
  list(): Promise<Project[]>
  resolve(selector: string): Promise<Project>
}

// Structural ports: core never imports an Orca host API or agent SDK.
export interface ExecutionBackend {
  reconcile?(run: PipelineRun): Promise<void>
  preflightScenario?(scenario: Scenario): Promise<void>
  canStart?(run: PipelineRun, step: ScenarioStep, agent: string): boolean
  createRun(objective: string, owner: string): Promise<string>
  bindRun(runId: string, owner: string): Promise<void>
  /** False only when the host confirms that the coordinator terminal is gone; undefined when unknown. */
  coordinatorAlive?(owner: string): Promise<boolean | undefined>
  createTask(runId: string, owner: string, step: ScenarioStep, spec: string, dependencies: string[]): Promise<string>
  reviseTask?(run: PipelineRun, step: ScenarioStep, revision: number, spec: string, dependencies: string[]): Promise<string>
  prepareRetry?(run: PipelineRun, step: ScenarioStep, task: PipelineTask): Promise<string | undefined>
  listTasks(runId: string): Promise<Record<string, unknown>[]>
  skipTask?(runId: string, owner: string, taskId: string, reason: string): Promise<void>
  createGate(runId: string, owner: string, taskId: string, question: string): Promise<string>
  listGates(runId: string, taskId: string): Promise<Record<string, unknown>[]>
  resolveGate(id: string, owner: string, resolution: 'approve' | 'reject'): Promise<void>
  startWorker(run: PipelineRun, step: ScenarioStep, taskId: string, agent: string, retryOf?: string, reuseTerminal?: string): Promise<string>
  prepareCheckpoint?(run: PipelineRun, step: ScenarioStep, taskId: string, body: string): Promise<void>
  workerOutput(id: string): Promise<string>
  /**
   * The agent's own last message, never prompts or tool output. Undefined when the
   * host has no exact transcript. A host that implements this settles a Task before
   * the agent finishes writing, so a missing verdict is awaited for a short time.
   */
  workerFinalMessage?(id: string): Promise<string | undefined>
  /** The terminal as shown now, for notices that never reach the transcript. */
  workerScreen?(id: string): Promise<string>
  workerActivityDone(id: string): Promise<boolean>
  workerFailure?(id: string): Promise<{ settled: boolean; failure?: FailureInfo } | undefined>
  settledResult?(id: string): Promise<Record<string, unknown> | undefined>
  observationIntervalMs?(id: string): number
  workerObservation?(id: string): Promise<{ activity: string; waitReason?: string; workerState?: string; questions?: WorkerQuestion[]; messages?: MessageReceipt[]; interaction?: 'pi' | 'native' | 'none' }>
  sendUserMessage?(id: string, message: UserMessage): Promise<MessageReceipt>
  sendWorker(id: string, subject: string, body: string, owner: string): Promise<void>
  stopWorker(id: string): Promise<void>
  abandonWorker?(id: string): Promise<void>
  releaseWorker(id: string): Promise<void>
  failedStartup?(runId: string, taskId: string): Promise<{ dispatchId: string; terminalHandle?: string; stage?: string } | undefined>
  /** Marks a Task done without a worker, for a person's review verdict. */
  completeTask?(runId: string, owner: string, taskId: string, result: string): Promise<void>
  /** True when this agent starts only through an identity-checked launcher. */
  guardsAgent?(agent: string): boolean
  /** Re-proves a running guarded worker; any failure stops it. */
  verifyGuardedAttempt?(runId: string, taskId: string): Promise<{ ok: boolean; reason?: string }>
  /**
   * Forgets a refused guarded launch so a person's explicit retry can launch again
   * under a full re-verification. A refused launch sends no task input and starts
   * nothing, but its request id is derived from the step, so without this the
   * refusal would answer every later retry of the same attempt.
   */
  clearRefusedLaunch?(runId: string, taskId: string, retryOf: string | undefined, agent: string): Promise<void>
}

export interface BeadsPort {
  create(runId: string, step: ScenarioStep, dependencies: string[]): Promise<string>
  sync(run: PipelineRun, task: PipelineTask): Promise<void>
}

type PrStatus = { url: string; headRefOid: string; checks: { name: string; state: string }[] }
export interface PrPort {
  create(path: string, base: string): Promise<PrStatus>
  checks(url: string): Promise<PrStatus>
  merge(url: string, head: string): Promise<void>
}

export function workspaceSelector(workspace: { id: string; kind: 'worktree' | 'folder' }): string {
  if (workspace.id.startsWith('identity:') || workspace.id.startsWith('folder:')) return workspace.id
  return `id:${workspace.id}`
}
