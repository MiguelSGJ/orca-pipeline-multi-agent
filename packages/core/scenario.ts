import { stepForAgent } from './agent-preferences'
import { parse, stringify } from '../../vendor/yaml/index.js'
import { validateAcceptance } from './commands'
import type { AgentPolicy, Scenario, ScenarioStep } from './types'
import { parseCondition, parseOutputSchema, resultInstructions, validateConditionReferences } from './results'
import { reviewInstructions } from './review'
import { RETURN_POLICIES, type ReturnPolicy } from './agent-priority'

const ID = /^[a-z][a-z0-9-]*$/
const WORKSPACES = new Set(['current', 'new-child', 'new-top-level'])

function agentPreferences(value: unknown): ScenarioStep['agentPreferences'] {
  if (value === undefined) return undefined
  const entries = object(value, 'agentPreferences')
  return Object.fromEntries(Object.entries(entries).map(([agent, value]) => {
    const fields = object(value, `agentPreferences.${agent}`)
    const model = fields.model === undefined ? undefined : text(fields.model, `agentPreferences.${agent}.model`)
    const effort = fields.effort === undefined ? undefined : text(fields.effort, `agentPreferences.${agent}.effort`)
    if (effort && !model) throw new Error(`agentPreferences.${agent}: escolha um modelo antes de definir o esforço`)
    return [agent, { model, effort }]
  }))
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path}: era esperado um objeto`)
  return value as Record<string, unknown>
}

function text(value: unknown, path: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) throw new Error(`${path}: preencha com um texto não vazio`)
  return value.trim()
}

function strings(value: unknown, path: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${path}: era esperada uma lista de textos`)
  return value.map((item, index) => text(item, `${path}[${index}]`))
}

function positiveInteger(value: unknown, path: string): number {
  const result = Number(value)
  if (!Number.isInteger(result) || result < 1 || result > 16) throw new Error(`${path}: use um valor de 1 a 16`)
  return result
}

function limits(value: unknown, path: string): Record<string, number> | undefined {
  if (value === undefined) return undefined
  const raw = object(value, path)
  return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, positiveInteger(item, `${path}.${key}`)]))
}

function parseRoles(value: unknown): Record<string, AgentPolicy> | undefined {
  if (value === undefined) return undefined
  const raw = object(value, 'roles')
  return Object.fromEntries(Object.entries(raw).map(([role, value]) => {
    const policy = object(value, `roles.${role}`)
    return [role, {
      agent: text(policy.agent, `roles.${role}.agent`),
      fallback: strings(policy.fallback, `roles.${role}.fallback`),
      model: policy.model === undefined ? undefined : text(policy.model, `roles.${role}.model`),
      effort: policy.effort === undefined ? undefined : text(policy.effort, `roles.${role}.effort`)
    }]
  }))
}

function stepFrom(value: unknown, index: number, roles?: Record<string, AgentPolicy>, version = 1): ScenarioStep {
  const raw = object(value, `steps[${index}]`)
  for (const field of ['if', 'condition', ...(version === 1 ? ['when', 'join', 'outputSchema'] : [])]) {
    if (field in raw) throw new Error(`steps[${index}].${field}: use version: 2 e uma condição when; a aprovação continua sendo uma decisão manual`)
  }
  if (raw.join !== undefined && !['all_success', 'all_settled'].includes(String(raw.join))) throw new Error('join: expected all_success or all_settled')
  const id = text(raw.id, `steps[${index}].id`)
  if (!ID.test(id)) throw new Error(`steps[${index}].id: use letras minúsculas, números e hífen`)
  const placementRaw = raw.placement === undefined ? {} : object(raw.placement, `steps[${index}].placement`)
  const host = placementRaw.host === undefined ? 'local' : text(placementRaw.host, `steps[${index}].placement.host`)
  const worktree = placementRaw.worktree === undefined
    ? 'current'
    : text(placementRaw.worktree, `steps[${index}].placement.worktree`)
  if (host !== 'local' && worktree === 'current') {
    throw new Error(`steps[${index}]: a execução remota exige um seletor exato de workspace ou new-top-level`)
  }
  if (host !== 'local' && WORKSPACES.has(worktree) && worktree !== 'current' && placementRaw.repo === undefined) {
    throw new Error(`steps[${index}]: uma nova worktree remota exige placement.repo`)
  }
  const attempts = raw.maxAttempts === undefined ? 3 : Number(raw.maxAttempts)
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3) {
    throw new Error(`steps[${index}].maxAttempts: use um valor de 1 a 3`)
  }
  const repairs = raw.maxRepairs === undefined ? 2 : Number(raw.maxRepairs)
  if (!Number.isInteger(repairs) || repairs < 0 || repairs > 2) {
    throw new Error(`steps[${index}].maxRepairs: use um valor de 0 a 2`)
  }
  const acceptance = strings(raw.acceptance, `steps[${index}].acceptance`)
  if (acceptance.length === 0) throw new Error(`steps[${index}].acceptance: adicione pelo menos uma verificação`)
  const setup = placementRaw.setup === undefined ? undefined : text(placementRaw.setup, `steps[${index}].placement.setup`)
  if (setup && !['run', 'skip', 'inherit'].includes(setup)) throw new Error(`steps[${index}].placement.setup: use run, skip ou inherit`)
  const routingRole = raw.role === undefined ? undefined : text(raw.role, `steps[${index}].role`)
  const policy = routingRole ? roles?.[routingRole] : undefined
  if (routingRole && !policy) throw new Error(`steps[${index}]: papel desconhecido ${routingRole}`)
  const agent = raw.agent ?? policy?.agent
  return {
    id,
    title: text(raw.title, `steps[${index}].title`),
    spec: text(raw.spec, `steps[${index}].spec`),
    needs: strings(raw.needs, `steps[${index}].needs`),
    agent: text(agent, `steps[${index}].agent`),
    fallback: raw.fallback === undefined ? policy?.fallback.filter((candidate) => candidate !== agent) ?? [] : strings(raw.fallback, `steps[${index}].fallback`),
    model: raw.model === undefined ? policy?.model : text(raw.model, `steps[${index}].model`),
    effort: raw.effort === undefined ? policy?.effort : text(raw.effort, `steps[${index}].effort`),
    agentPreferences: agentPreferences(raw.agentPreferences),
    placement: {
      host,
      worktree,
      repo: placementRaw.repo === undefined ? undefined : text(placementRaw.repo, `steps[${index}].placement.repo`),
      name: placementRaw.name === undefined ? undefined : text(placementRaw.name, `steps[${index}].placement.name`),
      setup: setup as ScenarioStep['placement']['setup']
    },
    acceptance,
    maxAttempts: attempts,
    maxRepairs: repairs,
    reviewAgent: raw.reviewAgent === undefined ? undefined : text(raw.reviewAgent, `steps[${index}].reviewAgent`),
    routingRole,
    routingReason: policy ? `role ${routingRole} → ${agent}` : undefined,
    approval: raw.approval === undefined ? undefined : text(raw.approval, `steps[${index}].approval`),
    ...(raw.independentOf !== undefined ? { independentOf: strings(raw.independentOf, `steps[${index}].independentOf`) } : {}),
    ...(raw.outputSchema !== undefined ? { outputSchema: parseOutputSchema(raw.outputSchema) } : {}),
    ...(raw.when !== undefined ? { when: parseCondition(raw.when) } : {}),
    ...(raw.join !== undefined ? { join: raw.join as ScenarioStep['join'] } : {})
  }
}

function expandEvidenceGates(steps: ScenarioStep[]): ScenarioStep[] {
  const evidenceIds = new Map<string, string>()
  for (const step of steps) {
    if (!step.reviewAgent) continue
    if (step.reviewAgent === step.agent) throw new Error(`steps.${step.id}: escolha um agente revisor diferente do executor`)
    const id = `${step.id}-evidence`
    if (steps.some((candidate) => candidate.id === id)) throw new Error(`steps.${step.id}: ${id} já existe`)
    evidenceIds.set(step.id, id)
  }
  const expanded: ScenarioStep[] = []
  for (const step of steps) {
    expanded.push({ ...step, needs: step.needs.map((id) => evidenceIds.get(id) ?? id) })
    if (!step.reviewAgent) continue
    expanded.push({
      ...stepForAgent(step, step.reviewAgent),
      id: `${step.id}-evidence`,
      title: `Evidence Gate: ${step.title}`,
      spec: `Revise de forma independente o passo “${step.title}”: examine as mudanças disponíveis e o resultado real. Tarefa original do autor:\n${step.spec}\n\nNão corrija o código você mesmo. Execute você mesmo cada comando de aceite e informe o código de saída real: ${JSON.stringify(step.acceptance)}. Se não conseguir executar algum comando, diga qual e por quê; nunca afirme que executou um comando sem ter a saída dele. Devolva o veredito SHIP, FIX-FIRST ou BLOCKED com evidências concretas.`,
      needs: [step.id],
      agent: step.reviewAgent,
      fallback: step.fallback.filter((agent) => agent !== step.reviewAgent && agent !== step.agent),
      reviewAgent: undefined,
      approval: undefined, // The start approval was already given for the author's step.
      role: 'evidence',
      gateFor: step.id,
      repairRound: 0,
      when: undefined, join: undefined, outputSchema: undefined
    })
  }
  if (expanded.length > 100) throw new Error('steps: no máximo 100 passos, contando as revisões')
  return expanded
}

export function parseScenario(source: string, options: { expandEvidence?: boolean } = {}): Scenario {
  let parsed: unknown
  try {
    parsed = parse(source)
  } catch (error) {
    throw new Error(`YAML: ${error instanceof Error ? error.message : String(error)}`)
  }
  const raw = object(parsed, 'scenario')
  if (raw.version !== undefined && raw.version !== 1 && raw.version !== 2) throw new Error('scenario.version: as versões aceitas são 1 e 2')
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) throw new Error('steps: adicione pelo menos um passo')
  if (raw.steps.length > 50) throw new Error('steps: no máximo 50 passos')
  const roles = parseRoles(raw.roles)
  const steps = options.expandEvidence === false
    ? raw.steps.map((step, index) => stepFrom(step, index, roles, raw.version === 2 ? 2 : 1))
    : expandEvidenceGates(raw.steps.map((step, index) => stepFrom(step, index, roles, raw.version === 2 ? 2 : 1)))
  const byId = new Map<string, ScenarioStep>()
  for (const step of steps) {
    if (byId.has(step.id)) throw new Error(`steps: id repetido ${step.id}`)
    byId.set(step.id, step)
  }
  for (const step of steps) {
    if (new Set([step.agent, ...step.fallback]).size !== step.fallback.length + 1) {
      throw new Error(`steps.${step.id}: o agente não pode se repetir no fallback`)
    }
    for (const dependency of step.needs) {
      if (!byId.has(dependency)) throw new Error(`steps.${step.id}: dependência desconhecida ${dependency}`)
      if (dependency === step.id) throw new Error(`steps.${step.id}: um passo não pode depender dele mesmo`)
    }
    for (const reviewed of step.independentOf ?? []) {
      if (!byId.has(reviewed) || reviewed === step.id) throw new Error(`steps.${step.id}: independentOf aponta para um passo desconhecido ${reviewed}`)
    }
    if (step.effort && !step.model) throw new Error(`steps.${step.id}: escolha um modelo antes de definir o esforço`)
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error(`steps: ciclo de dependências passando por ${id}`)
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of byId.get(id)!.needs) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  for (const step of steps) visit(step.id)
  for (const step of steps) validateConditionReferences(step, byId)
  const policyRaw = raw.commandPolicy === undefined ? undefined : object(raw.commandPolicy, 'commandPolicy')
  const commandPolicy = policyRaw ? {
    allowedCommands: policyRaw.allowedCommands === undefined ? undefined : strings(policyRaw.allowedCommands, 'commandPolicy.allowedCommands'),
    readOnly: policyRaw.readOnly === true
  } : undefined
  for (const step of steps) validateAcceptance(step.acceptance, commandPolicy)
  const quotaThreshold = raw.quotaThreshold === undefined ? 95 : Number(raw.quotaThreshold)
  if (!Number.isFinite(quotaThreshold) || quotaThreshold < 1 || quotaThreshold > 100) throw new Error('quotaThreshold: use um valor de 1 a 100')
  const waitRaw = raw.quotaWait === undefined ? undefined : object(raw.quotaWait, 'quotaWait')
  const minutes = (value: unknown, fallback: number, max: number, path: string) => {
    const result = value === undefined ? fallback : Number(value)
    if (!Number.isInteger(result) || result < 1 || result > max) throw new Error(`${path}: use um valor de 1 a ${max}`)
    return result
  }
  const quotaWait = waitRaw ? {
    maxWaitMinutes: minutes(waitRaw.maxWaitMinutes, 720, 10080, 'quotaWait.maxWaitMinutes'),
    recheckMinutes: minutes(waitRaw.recheckMinutes, 5, 120, 'quotaWait.recheckMinutes')
  } : undefined
  const agentPriority = raw.agentPriority === undefined ? undefined : strings(raw.agentPriority, 'agentPriority')
  if (agentPriority && new Set(agentPriority).size !== agentPriority.length) throw new Error('agentPriority: os agentes não podem se repetir')
  if (raw.returnPolicy !== undefined && !RETURN_POLICIES.includes(raw.returnPolicy as ReturnPolicy)) throw new Error(`returnPolicy: era esperado ${RETURN_POLICIES.join(', ')}`)
  const returnPolicy = raw.returnPolicy as ReturnPolicy | undefined
  const prRaw = raw.pullRequest === undefined ? undefined : object(raw.pullRequest, 'pullRequest')
  if (prRaw?.merge && !prRaw.mergeApproval) throw new Error('pullRequest.mergeApproval é obrigatório para fazer merge')
  const pullRequest = prRaw ? {
    base: text(prRaw.base, 'pullRequest.base'),
    merge: prRaw.merge === true,
    mergeApproval: prRaw.mergeApproval === undefined ? undefined : text(prRaw.mergeApproval, 'pullRequest.mergeApproval')
  } : undefined
  let layout: Scenario['layout']
  if (raw.layout !== undefined) {
    const coordinates = object(raw.layout, 'layout')
    layout = Object.fromEntries(Object.entries(coordinates).map(([id, value]) => {
      const point = object(value, `layout.${id}`)
      if (![point.x, point.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 20000)) throw new Error(`layout.${id}: as coordenadas devem ficar entre 0 e 20000`)
      return [id, { x: point.x as number, y: point.y as number }]
    }))
  }
  return {
    ...(raw.version !== undefined ? { version: raw.version as 1 | 2 } : {}),
    name: text(raw.name, 'name'),
    objective: text(raw.objective, 'objective'),
    steps,
    ...(layout ? { layout } : {}),
    maxConcurrent: raw.maxConcurrent === undefined ? 3 : positiveInteger(raw.maxConcurrent, 'maxConcurrent'),
    providerLimits: limits(raw.providerLimits, 'providerLimits'),
    hostLimits: limits(raw.hostLimits, 'hostLimits'),
    commandPolicy,
    quotaThreshold,
    ...(quotaWait ? { quotaWait } : {}),
    ...(agentPriority ? { agentPriority } : {}),
    ...(returnPolicy ? { returnPolicy } : {}),
    roles,
    pullRequest
  }
}

export function serializeScenario(scenario: Scenario): string {
  return stringify(scenario)
}

export function checkpointFile(runId: string, stepId: string): string {
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || 'unknown'
  return `.agent-pipeline/artifacts/${safe(runId)}/${safe(stepId)}.checkpoint.json`
}

export function taskSpec(step: ScenarioStep, handoff?: string, pipelineRunId?: string, stateFiles = true, workspacePath?: string): string {
  const artifactRoot = workspacePath ? `${workspacePath.replace(/[\\/]+$/, '')}/.agent-pipeline/artifacts/${pipelineRunId ?? ''}` : '.agent-pipeline/artifacts/' + pipelineRunId
  const checkpoint = pipelineRunId && workspacePath ? `${workspacePath.replace(/[\\/]+$/, '')}/${checkpointFile(pipelineRunId, step.id)}` : pipelineRunId ? checkpointFile(pipelineRunId, step.id) : ''
  const acceptance = step.acceptance.map((command, index) => `${index + 1}. ${command}`).join('\n')
  const evidence = step.role === 'evidence'
    ? 'Você é o revisor independente, não o autor da mudança.'
    : ''
  return [
    `Passo: ${step.title}`,
    `Tarefa: ${step.spec}`,
    evidence,
    step.role === 'evidence' ? reviewInstructions : '',
    pipelineRunId ? `Antes de qualquer trabalho, leia o checkpoint de continuação ${JSON.stringify(checkpoint)}, se o arquivo existir. Ele traz o contexto conferido das tentativas anteriores. Na primeira tentativa é normal o arquivo não existir. Siga o checkpoint antes de repetir qualquer trabalho.` : '',
    workspacePath ? `Pasta de contexto do pipeline: ${JSON.stringify(artifactRoot)}. Esses arquivos são do pipeline e ficam separados do código da tarefa; leia-os exatamente nesses caminhos, mesmo que você rode verificações em outra pasta. Não os procure dentro do código-fonte.` : '',
    pipelineRunId && stateFiles && step.needs.length ? `Entradas do pipeline: ${step.needs.join(', ')}. O pipeline já conferiu que essas dependências terminaram. Antes de começar, leia os artefatos JSON delas em ${JSON.stringify(artifactRoot)}: <stepId>.state.json traz o status real, os dados validados, o motivo de erro ou de ter sido pulado e os caminhos dos relatórios. Os artefatos de tentativa trazem as verificações e o relatório completo. Um passo pulado tem arquivo de estado, mas não tem relatório. Não conclua que houve sucesso quando o relatório não existir.` : '',
    step.outputSchema ? resultInstructions(step.outputSchema) : '',
    'Limites: trabalhe somente nesta tarefa; não altere passos já concluídos e não faça commit nem push sem uma instrução explícita.',
    'Escopo: o workspace atual e os arquivos necessários para este passo.',
    `Verificações de aceite: execute cada uma e inclua o resultado real no relatório:\n${acceptance}`,
    handoff ? `Checkpoint de continuação:\n${handoff}` : '',
    'No começo e antes do worker_done, confira se há mensagens não lidas do coordenador. No worker_done informe o resultado real, um relatório curto, os arquivos alterados e o resultado das verificações; não declare sucesso se alguma verificação falhou. Escreva em português do Brasil os relatórios, as perguntas e as mensagens, a menos que a tarefa peça outro idioma.'
  ].filter(Boolean).join('\n\n')
}

// Detect an explicit task boundary; ordinary source references are not restrictions.
export function workspaceRestrictionConflicts(scenario: Scenario, sourcePath: string): ScenarioStep[] {
  const normalized = sourcePath.replace(/[\\/]+$/, '')
  if (!normalized) return []
  return scenario.steps.filter(step => step.spec.split(/\r?\n/).some(line => {
    const index = line.indexOf(normalized)
    if (index < 0) return false
    const prefix = line.slice(Math.max(0, index - 100), index)
    return /(?:только|only|somente|apenas|só)\s+(?:(?:в|in|inside|under|within|em|na|no|dentro\s+de)\s+)?(?:(?:a\s+)?pasta\s+)?[`"']?$/i.test(prefix)
  }))
}
