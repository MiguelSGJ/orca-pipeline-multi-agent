import { parseScenario, serializeScenario } from './scenario'
import type { PipelineRun, Scenario, ScenarioStep } from './types'

export type AdjustmentRequest = { points: string; agent: string; reviewAgent?: string; acceptance: string[]; commit: boolean }
export const MAX_POINTS = 8_000

/** The last step that changed the project: its agent, model and checks are the defaults. */
export function adjustmentBase(run: PipelineRun): ScenarioStep {
  return run.scenario.steps.filter(step => !step.role).at(-1) ?? run.scenario.steps.at(-1)!
}

/** An isolated workspace belongs to the pipeline, so a commit there never touches the user's branch. */
export const isolated = (run: PipelineRun): boolean => !!run.sourceWorkspaceId && run.sourceWorkspaceId !== run.workspaceId

export const isActive = (run: PipelineRun): boolean => run.status === 'running' || run.status === 'paused'

/** Orca names one folder by two ids (the CLI's and the host's), so the path decides. */
export const sameWorkspace = (run: PipelineRun, workspace: { id: string; path: string }): boolean =>
  run.workspaceId === workspace.id || run.workspacePath === workspace.path

export function adjustmentOrigin(run: PipelineRun, runs: PipelineRun[]): { of: string; name: string; round: number } {
  const of = run.followUp?.of ?? run.id
  const rounds = runs.filter(item => item.followUp?.of === of).map(item => item.followUp!.round)
  return { of, name: run.followUp?.name ?? run.scenario.name, round: Math.max(0, ...rounds) + 1 }
}

/** One step in the same workspace: the finished steps are context, never work to repeat. */
export function adjustmentScenario(run: PipelineRun, request: AdjustmentRequest, origin: { name: string; round: number }): Scenario {
  const points = request.points.trim()
  const acceptance = request.acceptance.map(command => command.trim()).filter(Boolean)
  if (!points) throw new Error('Descreva o que precisa mudar')
  if (points.length > MAX_POINTS) throw new Error(`Descreva os ajustes em até ${MAX_POINTS} caracteres`)
  if (!acceptance.length) throw new Error('Informe pelo menos uma verificação para os ajustes')
  const base = adjustmentBase(run), { agent, reviewAgent } = request
  // A preference named for the step's own agent wins, as in stepForAgent.
  const preferences = { ...(base.model ? { [base.agent]: { model: base.model, ...(base.effort ? { effort: base.effort } : {}) } } : {}), ...base.agentPreferences }
  const own = preferences[agent]
  const others = Object.fromEntries(Object.entries(preferences).filter(([name]) => name !== agent))
  const reports = run.scenario.steps.flatMap(step => {
    const path = run.tasks[step.id]?.attempts.at(-1)?.artifactPath
    return path ? [`- ${step.title}: ${path}`] : []
  })
  const spec = [
    `O trabalho "${origin.name}" já terminou neste workspace. A pessoa responsável conferiu o resultado e pediu estes ajustes:`,
    points,
    'Faça somente o que foi pedido acima, sobre o que já existe. Não refaça os passos concluídos e não mude o que não foi citado. Se algum ponto estiver ambíguo, pergunte antes de mudar.',
    `Objetivo do trabalho original: ${run.scenario.objective}`,
    reports.length ? `Relatórios dos passos concluídos. Abra um deles só se precisar do contexto:\n${reports.join('\n')}` : '',
    'Se o projeto tem uma forma própria de registrar pedidos de ajuste e evidências, siga essa regra. Nunca registre aprovação humana em nome da pessoa.',
    request.commit ? 'Depois que as verificações passarem, faça o commit dos ajustes neste workspace, no padrão do repositório. Não faça push nem merge.' : 'Não faça commit: deixe as mudanças no workspace para a pessoa conferir.',
    'No relatório, responda ponto por ponto o que mudou e diga como conferir cada um.'
  ].filter(Boolean).join('\n\n')
  const { agentPriority, returnPolicy, quotaWait, quotaThreshold, commandPolicy, providerLimits, hostLimits } = run.scenario
  // Written as a person would and parsed like any YAML, so the same rules and defaults apply.
  const source = {
    name: `${origin.name}-ajustes-${origin.round}`,
    objective: `Ajustes da rodada ${origin.round} em ${origin.name}`,
    agentPriority, returnPolicy, quotaWait, quotaThreshold, commandPolicy, providerLimits, hostLimits,
    maxConcurrent: 1,
    steps: [{
      id: `ajustes-${origin.round}`, title: `Ajustes · rodada ${origin.round}`, spec, agent,
      ...(own?.model ? { model: own.model, ...(own.effort ? { effort: own.effort } : {}) } : {}),
      fallback: [...new Set([base.agent, ...base.fallback])].filter(name => name !== agent),
      ...(Object.keys(others).length ? { agentPreferences: others } : {}),
      ...(reviewAgent ? { reviewAgent, maxRepairs: 1 } : {}),
      acceptance
    }]
  }
  return parseScenario(serializeScenario(source as unknown as Scenario))
}
