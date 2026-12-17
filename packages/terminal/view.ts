import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { stripVTControlCharacters } from 'node:util'
import type { PipelineRun, Scenario, Project } from '../core/types'
import { waves, connectSteps, disconnectSteps, deleteStep, patchStep, validateGraph } from '../core/editor'
import { commandArgs } from '../runtime/acceptance'
import { appendCondition, conditionValue, parseCondition, parseOutputSchema, conditionLabel } from '../core/results'
import type { Predicate } from '../core/types'

export type ViewModel = {
  project: string; stage: 1 | 2 | 3; goal: string; scenario?: Scenario; source?: string; file?: string
  selected?: string; run?: PipelineRun; busy?: string; message?: string; full?: boolean; yaml?: boolean; offset: number; follow: boolean
  activity: Record<string, string>
  help?: boolean; backend?: 'local' | 'orca'
  assistantReply?: string
  projects?: Project[]
}

export function setStage(model: ViewModel, stage: 1 | 2 | 3): void {
  if (stage > 1 && !model.scenario) throw new Error('Monte ou abra um cenário primeiro')
  model.stage = stage; model.offset = 0
  model.help = false
}

// Chat is free text, not a shell command: preserve quotes, $, semicolons and line breaks.
export function interactionCommand(line: string, questionId?: string): { text: string; questionId?: string } | undefined {
  const match = /^:(send|answer)\s+([\s\S]+)$/.exec(line)
  if (!match) return undefined
  if (!match[2].trim()) throw new Error('Escreva a mensagem depois do comando')
  if (match[1] === 'answer' && !questionId) throw new Error('O agente selecionado não tem pergunta aberta')
  return { text: match[2], ...(match[1] === 'answer' ? { questionId } : {}) }
}

export function editScenario(scenario: Scenario, command: string, executors: string[]): Scenario {
  const jsonCommand = /^(when|schema)\s+(\S+)\s+([\s\S]+)$/.exec(command)
  if (jsonCommand) {
    const [, verb, id, input] = jsonCommand
    const value = input === 'off' ? undefined : JSON.parse(input)
    return patchStep(scenario, id, verb === 'when' ? { when: value === undefined ? undefined : parseCondition(value) } : { outputSchema: value === undefined ? undefined : parseOutputSchema(value) })
  }
  const [verb, a, b, ...rest] = commandArgs(command)
  switch (verb) {
    case 'link': if (!a || !b) throw new Error('link passo-origem passo-dependente'); return connectSteps(scenario, a, b)
    case 'unlink': if (!a || !b) throw new Error('unlink passo-origem passo-dependente'); return disconnectSteps(scenario, a, b)
    case 'delete': return deleteStep(scenario, a)
    case 'agent':
      if (!executors.includes(b)) throw new Error('Agente desconhecido: ' + b)
      return patchStep(scenario, a, { agent: b, fallback: scenario.steps.find(step => step.id === a)!.fallback.filter(item => item !== b) })
    case 'title': return patchStep(scenario, a, { title: [b, ...rest].join(' ') })
    case 'spec': return patchStep(scenario, a, { spec: [b, ...rest].join(' ') })
    case 'approval': return patchStep(scenario, a, { approval: [b, ...rest].join(' ') || undefined })
    case 'join':
      if (!['all_success', 'all_settled'].includes(b)) throw new Error('join ID all_success ou all_settled')
      return patchStep(scenario, a, { join: b as 'all_success' | 'all_settled' })
    case 'condition': {
      const [field, op, ...value] = rest
      const schema = scenario.steps.find(step => step.id === b)?.outputSchema?.[field]
      const target = scenario.steps.find(step => step.id === a)
      if (!target || !schema) throw new Error('condition STEP SOURCE FIELD OP VALUE; SOURCE precisa declarar o campo do resultado')
      const clause = parseCondition({ step: b, field, op, value: conditionValue(schema.type, op as Predicate['op'], value.join(' ')) })
      return patchStep(scenario, a, { when: appendCondition(target.when, clause) })
    }
    case 'add': {
      if (!a || scenario.steps.some(step => step.id === a)) throw new Error('add exige um id novo e único')
      const template = scenario.steps[0]
      return validateGraph({ ...scenario, steps: [...scenario.steps, { ...template, id: a, title: a, spec: 'Descreva o resultado e os limites do trabalho', needs: b ? [b] : [], fallback: [], approval: undefined, reviewAgent: undefined, role: undefined, gateFor: undefined, when: undefined, join: undefined, outputSchema: undefined, maxAttempts: 1, maxRepairs: 0 }] })
    }
    default: throw new Error('Comandos do editor: link, unlink, agent, title, spec, approval, add, delete')
  }
}

const clean = (text: string) => stripVTControlCharacters(stripTerminalSequences(text)).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
const fit = (text: string, width: number) => clean(truncateToWidth(clean(text), Math.max(1, width)))

export function renderView(model: ViewModel, width: number, height: number): string[] {
  width = Math.max(12, width); height = Math.max(8, height)
  const scenario = model.stage === 3 && model.run ? model.run.scenario : model.scenario
  const heading = ['1. Projeto e tarefa', '2. Passos e agentes', '3. Início e acompanhamento'].map((text, index) => index + 1 === model.stage ? '[' + text + ']' : text).join('  →  ')
  const header = [fit('Agent Pipeline · ' + model.project, width), fit(heading, width), fit(model.busy ? '◌ ' + model.busy : model.message ?? 'F1/F2/F3 — etapas · :help — comandos · :detach — sair', width), '─'.repeat(width)]
  let left: string[] = [], right: string[] = []
  if (model.help) {
    right = [
      'Comandos do Agent Pipeline', '', 'F1 / F2 / F3 — ir para a etapa; mudar de etapa não inicia nada.',
      'Na etapa 1, escreva a tarefa e pressione Enter — o planejador monta o YAML.',
      'Nas etapas 2 e 3, texto comum vai para o assistente: mudar o plano, ver o status, iniciar ou pausar.', '',
      ':project /caminho — escolher projeto', ':open /caminho/plano.pipeline.yaml — abrir YAML',
      ':backend local — processos próprios', ':backend orca — agentes visíveis do Orca (o aplicativo precisa estar aberto)',
      ':link A B — B espera o sucesso de A', ':unlink A B — remover dependência',
      ':agent ID agente — definir o agente', ':title ID texto — mudar o título', ':spec ID texto — mudar as instruções',
      ':approval ID texto — aprovação manual antes do passo', ':add ID [depois-de-ID] — adicionar passo', ':delete ID — excluir passo',
      ':schema ID {"decision":{"type":"string"}} — campos do resultado', ':condition STEP SOURCE FIELD eq VALUE — adicionar condição E',
      ':when ID JSON / :when ID off — definir all/any ou remover condições', ':join ID all_settled — esperar todas as ramificações, incluindo as puladas',
      ':edit — abrir o $EDITOR', ':yaml — mostrar o YAML', ':full — expandir os detalhes',
      ':run — iniciar uma nova execução com o plano conferido', ':attach [run-id] — conectar a uma execução existente',
      ':pause — não iniciar novos passos', ':resume — continuar', ':stop — parar e esperar a confirmação',
      ':retry — repetir o passo com falha na cadeia permitida', ':approve ID / :reject ID — sua decisão',
      ':recover [ID] — continuar o contexto do Pi depois que o fim do processo for confirmado',
      ':send texto — mensagem ao agente Pi selecionado', ':answer texto — resposta à primeira pergunta aberta do agente selecionado',
      ':window [ID] — abrir a janela do Orca', ':follow — acompanhar o passo ativo',
      ':detach / Ctrl+D — sair; o trabalho continua', 'Ctrl+C — cancelar o planejador ou limpar o texto',
      'Setas — escolher passo; PgUp/PgDn — rolar; Esc — fechar a ajuda.'
    ]
  } else if (model.stage === 1) {
    right = ['Projeto: ' + model.project, '', 'Tarefa: ' + (model.goal || 'Escreva a tarefa abaixo e pressione Enter.'), '', 'O planejador examina o projeto e monta o YAML.', 'Você pode conferir e mudar o plano antes de iniciar.', '', ':projects — lista de projetos · :project número/nome/caminho', ...(model.projects?.flatMap((project, index) => [`${index + 1}. ${project.name}`, `   ${project.path}`]) ?? []), ':open /caminho/cenario.pipeline.yaml — abrir cenário']
  } else if (scenario) {
    left = waves(scenario.steps).flatMap((wave, index) => [
      `Onda ${index + 1}${wave.length > 1 ? ' · em paralelo' : ''}`,
      ...wave.flatMap(step => {
        const task = model.stage === 3 ? model.run?.tasks[step.id] : undefined
        return [`${step.id === model.selected ? '›' : ' '} ${step.title}`, `  ${step.id} · ${task?.agent ?? step.agent}`, `  ${task?.status ?? (step.needs.length ? 'depois de ' + step.needs.join(', ') : 'início independente')}`]
      })
    ])
    const step = scenario.steps.find(step => step.id === model.selected) ?? scenario.steps[0]
    const task = model.run?.tasks[step.id]
    if (model.yaml) right = (model.source ?? '').split('\n')
    else if (model.stage === 2) right = [step.title, 'ID: ' + step.id, 'Agente: ' + step.agent + (step.model ? ' / ' + step.model : ''), 'Depois de: ' + (step.needs.join(', ') || 'início independente'), 'Join: ' + (step.join ?? 'all_success'), ...(step.when ? ['Se: ' + conditionLabel(step.when)] : []), ...(step.outputSchema ? ['Campos do resultado: ' + JSON.stringify(step.outputSchema)] : []), 'Reserva: ' + (step.fallback.join(' → ') || 'não definido'), 'Aprovação: ' + (step.approval || 'não exigida'), '', 'Instruções:', step.spec, '', 'Verificações:', ...step.acceptance, '', 'Arquivo: ' + model.file, '', ':link A B · :unlink A B · :agent ID agente', ':approval ID texto · :add ID [depois-de-ID] · :delete ID', ':edit — editor · :yaml — YAML · :run — iniciar']
    else right = [
      (model.run ? `${model.run.status} · concluídos ${Object.values(model.run.tasks).filter(task => ['done', 'failed', 'skipped', 'superseded'].includes(task.status)).length}/${scenario.steps.length} · pulados ${Object.values(model.run.tasks).filter(task => task.status === 'skipped').length}` : 'Pronto para iniciar'),
      'Modo: ' + ((model.run?.backend ?? model.backend) === 'orca' ? 'janelas do Orca' : 'processos próprios'),
      ...(model.run ? ['Run: ' + model.run.id] : []), '', step.title,
      'Status: ' + (task?.status ?? 'não iniciado'),
      'Atividade: ' + (model.activity[step.id] ?? task?.activity ?? 'nenhum evento confirmado'),
      ...(task?.waitReason ? ['Aguardando: ' + task.waitReason] : []),
      ...(task?.questions?.filter(question => question.state === 'waiting').flatMap(question => ['Pergunta ' + question.id + ': ' + question.question, ':answer texto — responder']) ?? []),
      ...(task?.messages?.length ? ['Mensagens:', ...task.messages.slice(-8).map(message => `${message.id}: ${message.state}${message.error ? ' · ' + message.error : ''}`)] : []),
      ...(task?.error ? ['Erro: ' + task.error] : []),
      ...(task?.skipReason ? ['Pulado: ' + task.skipReason] : []),
      ...(task?.data ? ['Dados validados: ' + JSON.stringify(task.data)] : []),
      ...(task?.gateId && task.status === 'blocked' ? ['Precisa da sua decisão: :approve ' + step.id + ' ou :reject ' + step.id] : []),
      '', 'Tentativas:', ...(task?.attempts.map((attempt, i) => `${i + 1}. ${attempt.agent} · ${attempt.status}${attempt.reason ? ' · ' + attempt.reason : ''}`) ?? []),
      ...(task?.history?.flatMap(revision => [`Histórico de entradas ${revision.revision}: ${revision.status}`, ...revision.attempts.flatMap(attempt => [`${attempt.agent} · ${attempt.status} · ${attempt.artifactPath ?? attempt.dispatchId}`, attempt.output ?? ''])]) ?? []),
      '', 'Resultado:', task?.attempts.at(-1)?.output ?? 'O relatório aparece quando o agente terminar.',
      '', ':pause · :resume · :stop · :retry · :follow', ':full — expandir · PgUp/PgDn — rolar'
    ]
  }
  if (model.assistantReply && !model.help) right = ['Resposta do assistente:', model.assistantReply, '', ...right]
  const available = Math.max(1, height - header.length)
  const wide = !model.help && !model.full && model.stage !== 1 && width >= 90
  const leftWidth = wide ? Math.min(38, Math.floor(width * .36)) : 0
  const rightWidth = wide ? width - leftWidth - 3 : width
  const content = right.flatMap(line => wrapTextWithAnsi(clean(line), rightWidth))
  if (!model.help && !wide && !model.full && model.stage > 1 && scenario) content.unshift(...waves(scenario.steps).flat().map(step => fit(`${step.id === model.selected ? '›' : ' '} ${step.title} · ${model.stage === 3 ? model.run?.tasks[step.id]?.status ?? 'pending' : step.agent}`, width)), '─'.repeat(width))
  const scroll = Math.min(model.offset, Math.max(0, content.length - available))
  const rendered = content.slice(scroll, scroll + available)
  const result = [...header]
  for (let i = 0; i < available; i++) {
    const a = fit(left[i] ?? '', Math.max(1, leftWidth))
    result.push(wide ? a + ' '.repeat(Math.max(0, leftWidth - visibleWidth(a))) + ' │ ' + fit(rendered[i] ?? '', rightWidth) : fit(rendered[i] ?? '', width))
  }
  return result
}
