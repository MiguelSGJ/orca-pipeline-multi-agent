import type { QuotaWaitState } from './quota-wait'
import type { AgentOverride, ReturnPolicy } from './agent-priority'
export type Placement = {
  host: string
  worktree: string
  repo?: string
  name?: string
  setup?: 'run' | 'skip' | 'inherit'
}

export type ScenarioStep = {
  id: string
  title: string
  spec: string
  needs: string[]
  agent: string
  fallback: string[]
  model?: string
  effort?: string
  agentPreferences?: Record<string, { model?: string; effort?: string }>
  placement: Placement
  acceptance: string[]
  maxAttempts: number
  maxRepairs: number
  reviewAgent?: string
  role?: 'work' | 'evidence' | 'repair'
  gateFor?: string
  repairRound?: number
  routingRole?: string
  routingReason?: string
  approval?: string
  outputSchema?: OutputSchema
  /** This step's agent must not have worked on any of these steps (independent validation, consensus votes). */
  independentOf?: string[]
  when?: Condition
  join?: 'all_success' | 'all_settled'
}

export type ResultValue = string | number | boolean
export type StructuredData = Record<string, ResultValue>
export type ReviewResult = { version: 1; verdict: 'SHIP' | 'FIX-FIRST' | 'BLOCKED'; findings: string }
export type FailureInfo = { version: 1; phase: 'executor' | 'validation' | 'acceptance' | 'review' | 'cancellation'; kind: 'quota' | 'rate-limit' | 'context' | 'auth' | 'network' | 'unknown'; message: string }
export type OutputSchema = Record<string, { type: 'string' | 'number' | 'boolean'; required?: boolean; enum?: ResultValue[] }>
export type Predicate = { step: string; field: string; op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists'; value: ResultValue }
export type Condition = Predicate | { all: Condition[] } | { any: Condition[] }

export type CommandPolicy = {
  allowedCommands?: string[]
  readOnly?: boolean
}

export type AgentPolicy = {
  agent: string
  fallback: string[]
  model?: string
  effort?: string
}

export type Scenario = {
  version?: 1 | 2
  name: string
  objective: string
  layout?: Record<string, { x: number; y: number }>
  steps: ScenarioStep[]
  maxConcurrent?: number
  providerLimits?: Record<string, number>
  hostLimits?: Record<string, number>
  commandPolicy?: CommandPolicy
  quotaThreshold?: number
  /** Present: a step whose agents are all at usage limits waits instead of failing. */
  quotaWait?: { maxWaitMinutes: number; recheckMinutes: number }
  /** Preferred agent order for every step's own candidates. */
  agentPriority?: string[]
  /** When work goes back to the primary agent after a limit failover. Default next-step. */
  returnPolicy?: ReturnPolicy
  roles?: Record<string, AgentPolicy>
  pullRequest?: {
    base: string
    merge?: boolean
    mergeApproval?: string
  }
}

export type StepStatus = 'pending' | 'ready' | 'running' | 'retrying' | 'done' | 'failed' | 'blocked' | 'superseded' | 'skipped'
export type RunStatus = 'running' | 'paused' | 'done' | 'failed' | 'cancelled'

export type Attempt = {
  dispatchId: string
  taskId?: string
  outputPath?: string
  visibleWorkers?: boolean
  agent: string
  status: 'running' | 'done' | 'failed'
  startedAt: string
  finishedAt?: string
  reason?: string
  output?: string
  filesModified?: string[]
  checks?: { command: string; exitCode: number | null }[]
  checkpointPreview?: string
  selectionReason?: string
  artifactPath?: string
  reportPath?: string
  data?: StructuredData
  review?: ReviewResult
  failure?: FailureInfo
  uncertainFiles?: string[]
}

export type PipelineTask = {
  stepId: string
  taskId: string
  beadId?: string
  status: StepStatus
  agent: string
  attempts: Attempt[]
  error?: string
  gateId?: string
  activity?: string
  activityObservedAt?: string
  waitReason?: string
  startup?: { dispatchId: string; terminalHandle?: string; stage?: string }
  questions?: WorkerQuestion[]
  messages?: MessageReceipt[]
  interaction?: 'pi' | 'native' | 'none'
  data?: StructuredData
  skipReason?: string
  unconfirmedStart?: boolean
  unconfirmedChecks?: boolean
  retryRequested?: boolean
  /** First time the settled review was seen without a verdict; the agent may still be writing it. */
  verdictPendingSince?: string
  pendingTerminalHandle?: string
  retrySameAgent?: boolean
  recoveryAgent?: string
  revision?: number
  revisionPending?: boolean
  history?: TaskRevision[]
  repairPending?: boolean
  /** A person reviews because every configured reviewer contributed to the work. */
  humanReview?: { gateId: string; contributors: string[]; requestedAt: string; verdict?: 'approve' | 'reject' }
  /** Persisted wait for quota; the step keeps its worktree, checkpoints and attempts. */
  quotaWait?: QuotaWaitState
  /** Last time a running guarded worker's identity was re-proven. */
  identityCheckedAt?: string
}

export type TaskRevision = { revision: number; taskId: string; status: StepStatus; agent: string; attempts: Attempt[]; data?: StructuredData; error?: string; skipReason?: string; gateId?: string }

export type UserMessage = { id: string; text: string; questionId?: string }
export type MessageReceipt = { id: string; state: 'queued' | 'delivered' | 'rejected' | 'unknown'; at: string; error?: string; questionId?: string }
export type WorkerQuestion = { id: string; question: string; state: 'waiting' | 'answered' | 'cancelled'; askedAt: string; answeredAt?: string; answerMessageId?: string; toolCallId?: string }

export type PipelineRun = {
  stateVersion?: number
  controller?: 'terminal'
  backend?: 'local' | 'orca'
  id: string
  runId: string
  coordinatorHandle: string
  workspaceId: string
  workspacePath: string
  workspaceSelector?: string
  scenario: Scenario
  visibleWorkers?: boolean
  /** Set when a usage limit moved work off the primary agent and the return policy keeps it there. */
  agentOverride?: AgentOverride
  reviewBase?: string
  sourceWorkspaceId?: string
  /** Adjustments a person asked for after another run finished, in the same workspace. */
  followUp?: { of: string; name: string; round: number }
  status: RunStatus
  tasks: Record<string, PipelineTask>
  excludedSteps?: { step: ScenarioStep; task: PipelineTask; reason: string; excludedAt: string }[]
  createdAt: string
  updatedAt: string
  error?: string
  pr?: {
    url: string
    headRefOid: string
    status: 'pending' | 'approved' | 'merged' | 'failed'
    /** The merge question's own gate; an earlier approval of the last step never counts as it. */
    mergeGateId?: string
  }
}

export type Bead = {
  id: string
  title: string
  status: string
  priority?: number
  issueType?: string
  labels?: string[]
  parentId?: string
}

export type Workspace = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  path: string
  branch: string | null
  hostId: string | null
}

export type Metrics = {
  durationMs: number
  attempts: number
  failovers: number
  completedSteps: number
  skippedSteps?: number
  totalSteps: number
  successRate: number
  byAgent: { agent: string; attempts: number; succeeded: number; failed: number }[]
}

export type AgentModelCatalog = { observedAt: number; models: { id: string; label: string; efforts: { value: string; label: string }[] }[] }

export type AgentOption = { id: string; label: string; status?: string; source?: string }

export type Project = { id: string; name: string; path: string; workspaceId: string; kind: Workspace['kind'] }

export type RecoveryReport = { runId: string; status: 'checking' | 'continued' | 'blocked' | 'complete'; messages: string[]; updatedAt: string }

export type HistoryCursor = { createdAt: string; id: string }
export type RunProgress = { passed: number; total: number; awaitingApproval: boolean }
export type RunSummary = HistoryCursor & { updatedAt?: string; progress?: RunProgress; name: string; status: PipelineRun['status']; workspaceId: string; controller: 'plugin' | 'terminal' }
export function summarizeRun(run: PipelineRun): RunSummary {
  const steps = run.scenario.steps
  return {
    id: run.id, name: run.scenario.name, createdAt: run.createdAt, updatedAt: run.updatedAt,
    status: run.status, workspaceId: run.sourceWorkspaceId ?? run.workspaceId, controller: run.controller ?? 'plugin',
    progress: {
      total: steps.length, passed: steps.filter(step => run.tasks[step.id]?.status === 'done').length,
      awaitingApproval: steps.some(step => run.tasks[step.id]?.status === 'blocked' && !!run.tasks[step.id].gateId)
    }
  }
}
export type HistoryQuery = { host?: string; projectId?: string; workspaceId?: string; status?: string; search?: string; before?: HistoryCursor }
export type Dashboard = {
  hosts?: {id:string; name:string}[]
  projects?: Project[]
  agents?: AgentOption[]
  modelCatalogState?: 'undiscovered' | 'ready' | 'unsupported'
  unsupportedModelAgents?: string[]
  modelCatalogs?: Record<string, AgentModelCatalog>
  plans?: PlannerRun[]
  runs: PipelineRun[]
  runHistory?: PipelineRun[]
  beads: Bead[]
  beadsError?: string
  beadsEnabled?: boolean
  recoveryRunIds?: string[]
  recoveryWarning?: string
  workspaces: Workspace[]
  metrics: Metrics
}

export type PlannerRun = {
  model?: string
  effort?: string
  workspaceId?: string
  objective?: string
  createdAt?: string
  id: string
  runId: string
  dispatchId: string
  outputPath?: string
  visibleWorkers?: boolean
  agent: string
  status: 'running' | 'done' | 'failed'
  source?: string
  error?: string
}

export const DEFAULT_SCENARIO = `name: demo-pipeline
objective: Fazer uma mudança pequena e avaliar o resultado de forma independente
steps:
  - id: implement
    title: Implementação
    spec: |
      Descreva a tarefa exata, os limites da mudança e o resultado esperado.
    agent: codex
    fallback: [claude, kimi]
    placement:
      host: local
      worktree: current
    acceptance:
      - "pnpm test"
  - id: review
    title: Revisão independente
    needs: [implement]
    spec: |
      Revise o resultado do passo anterior, rode as verificações e relate os problemas encontrados.
    agent: claude
    placement:
      host: local
      worktree: current
    acceptance:
      - "pnpm test"
`
