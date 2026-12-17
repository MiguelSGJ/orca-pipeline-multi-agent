import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { workspaceSelector, type OrcaClient } from './cli'
import { parseScenario } from './scenario'
import type { PlannerRun, ScenarioStep, Workspace } from './types'

type Deps = {
  client: OrcaClient
  notify: (plan: PlannerRun) => void
}

export function extractYaml(output: string): string {
  const blocks = [...output.matchAll(/```(?:yaml|yml)\s*\n([\s\S]*?)```/gi)]
  const source = blocks.at(-1)?.[1]?.trim()
  if (!source) throw new Error('O planejador não devolveu um bloco YAML')
  parseScenario(source)
  return `${source}\n`
}

// Task results survive transcript clipping. Hosts may serialize the result or
// wrap it in another result envelope; only a complete, valid body is usable.
export function extractTaskYaml(result: unknown): string | undefined {
  const seen = new Set<unknown>()
  while (result != null && !seen.has(result)) {
    seen.add(result)
    if (typeof result === 'string') {
      try { result = JSON.parse(result) } catch { return undefined }
      continue
    }
    if (typeof result !== 'object' || Array.isArray(result)) return undefined
    const record = result as Record<string, unknown>
    if (typeof record.body === 'string') {
      try { return extractYaml(record.body) } catch { /* Try a nested result, then transcript. */ }
    }
    result = record.result
  }
  return undefined
}

export class Planner {
  private readonly plans = new Map<string, PlannerRun>()
  private readonly ticking = new Set<string>()

  constructor(private readonly deps: Deps) {}

  get(id: string): PlannerRun {
    const plan = this.plans.get(id)
    if (!plan) throw new Error(`Planejador ${id} não encontrado`)
    return plan
  }

  restore(plans: PlannerRun[]): void {
    for (const plan of plans) this.plans.set(plan.id, plan)
  }

  list(): PlannerRun[] {
    return [...this.plans.values()]
  }

  async start(workspace: Workspace, coordinatorHandle: string, objective: string, agent: string, options: { outputPath?: string; model?: string; effort?: string } = {}): Promise<PlannerRun> {
    if (!objective.trim()) throw new Error('Descreva o objetivo para o planejador')
    const runId = await this.deps.client.createRun(`Montar pipeline: ${objective}`, coordinatorHandle)
    const step: ScenarioStep = {
      id: 'plan',
      title: 'Montar o cenário YAML',
      spec: objective,
      needs: [],
      agent,
      model: options.model, effort: options.effort,
      fallback: [],
      placement: { host: 'local', worktree: 'current' },
      acceptance: ['O YAML passa na validação do esquema'],
      maxAttempts: 1,
      maxRepairs: 0
    }
    const spec = [
      'Você é o planejador de um pipeline de agentes. Examine o README, a estrutura e os comandos disponíveis do projeto. Não altere o código-fonte, não leia segredos nem caixas de entrada pessoais. Não envie mensagens externas.',
      options.outputPath ? `Salve o YAML final e válido no arquivo ${JSON.stringify(options.outputPath)}. Esse é o único arquivo que você pode alterar. Não escreva cercas de markdown no arquivo. Antes do worker_done, confira se o arquivo existe e contém o cenário completo.` : '',
      `Projeto: ${workspace.name}; pasta de trabalho: ${workspace.path}. Todos os passos devem trabalhar nessa pasta.`,
      `Objetivo do usuário: ${objective}`,
      'Monte um DAG de passos pequenos e independentes. Para cada passo, informe um spec autossuficiente, agent, fallback, placement e comandos de aceite objetivos. Escreva title e spec em português do Brasil, a menos que o usuário peça outro idioma. fallback precisa ser uma lista de textos, por exemplo fallback: [claude]. placement precisa ser um objeto com os campos host e worktree, por exemplo placement: {host: local, worktree: current}; o texto local/current não é aceito. Use local/current se o usuário não pediu um host remoto. Adicione uma revisão independente separada para mudanças importantes. Não invente nomes de hosts remotos, modelos nem comandos do projeto.',
      'Na resposta final, devolva exatamente um bloco ```yaml com os campos name, objective e steps. Cada step tem: id, title, spec, agent, fallback, placement, acceptance; e, se precisar, needs, model, effort, maxAttempts. Não escreva nada depois do YAML.',
      'Para ramificações baseadas em dados, use version: 2. O produtor declara outputSchema: {decision: {type: string, enum: [improve, pass]}}; o sucessor usa needs: [producer] e when: {step: producer, field: decision, op: eq, value: improve}. Tipos: string/number/boolean; operações: eq/ne/gt/gte/lt/lte/exists; grupos: all/any. A junção final das alternativas usa join: all_settled. Sem isso, todos os needs precisam ter sucesso. Os campos das condições precisam estar declarados nos predecessores. No spec do produtor, exija o JSON final {pipelineResult: {version: 1, data: {...}}, report: ...}; ramificações puladas não criam agente. Approval é uma decisão separada do usuário.',
      'No body da mensagem worker_done, inclua o bloco YAML COMPLETO, e não só um resumo. Informe o outcome real. O arquivo YAML precisa estar gravado antes do worker_done.'
    ].join('\n\n')
    const taskId = await this.deps.client.createTask(runId, coordinatorHandle, step, spec, [])
    const dispatchId = await this.deps.client.startWorker(
      { runId, coordinatorHandle, workspacePath: workspace.path, workspaceSelector: workspaceSelector(workspace), ...(options.outputPath ? { visibleWorkers: true, focusWorker: true } : {}) },
      step,
      taskId,
      agent
    )
    const plan: PlannerRun = { id: randomUUID(), runId, dispatchId, agent, workspaceId: workspace.id, objective, createdAt: new Date().toISOString(), status: 'running', ...options, ...(options.outputPath ? { visibleWorkers: true } : {}) }
    this.plans.set(plan.id, plan)
    this.deps.notify(plan)
    void this.tick(plan.id)
    return plan
  }

  async tick(id: string): Promise<void> {
    if (this.ticking.has(id)) return
    const plan = this.get(id)
    if (plan.status !== 'running') return
    this.ticking.add(id)
    try {
      const tasks = await this.deps.client.listTasks(plan.runId)
      const status = String(tasks[0]?.status ?? '').toLowerCase()
      if (['completed', 'succeeded', 'success', 'done'].includes(status)) {
        let fileSource: string | undefined
        if (plan.outputPath) {
          try { const source = await readFile(plan.outputPath, 'utf8'); parseScenario(source); fileSource = source } catch { /* Fall back to durable Task result. */ }
        }
        plan.source = fileSource ?? extractTaskYaml(tasks[0]?.result)
          ?? extractYaml(await this.deps.client.workerOutput(plan.dispatchId))
        plan.status = 'done'
        if (!plan.visibleWorkers) await this.deps.client.releaseWorker(plan.dispatchId).catch(() => undefined)
        this.deps.notify(plan)
      } else if (['failed', 'stopped', 'cancelled', 'canceled'].includes(status)) {
        plan.status = 'failed'
        plan.error = await this.deps.client.workerOutput(plan.dispatchId).catch(() => 'O planejador terminou com erro')
        this.deps.notify(plan)
      }
    } catch (error) {
      plan.status = 'failed'
      plan.error = error instanceof Error ? error.message : String(error)
      this.deps.notify(plan)
    } finally {
      this.ticking.delete(id)
    }
  }
}
