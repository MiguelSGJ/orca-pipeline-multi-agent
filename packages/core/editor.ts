import { parseScenario, serializeScenario } from './scenario'
import type { Scenario, ScenarioStep } from './types'
import { filterCondition, predecessorFields } from './results'

export function waves(steps: ScenarioStep[]): ScenarioStep[][] {
  const remaining = [...steps]
  const done = new Set<string>()
  const result: ScenarioStep[][] = []
  while (remaining.length) {
    const wave = remaining.filter(step => step.needs.every(id => done.has(id)))
    if (!wave.length) throw new Error('Ciclo ou dependência desconhecida')
    result.push(wave)
    for (const step of wave) {
      done.add(step.id)
      remaining.splice(remaining.indexOf(step), 1)
    }
  }
  return result
}

export function validateGraph(scenario: Scenario): Scenario {
  const source = serializeScenario(scenario)
  parseScenario(source) // Also validate generated Evidence Gates.
  return parseScenario(source, { expandEvidence: false })
}

export function patchStep(scenario: Scenario, id: string, patch: Partial<ScenarioStep>): Scenario {
  if (!scenario.steps.some(step => step.id === id)) throw new Error('Passo desconhecido: ' + id)
  return validateGraph({ ...scenario, ...(patch.when || patch.outputSchema || patch.join ? { version: 2 as const } : {}), steps: scenario.steps.map(step => step.id === id ? { ...step, ...patch, id } : step) })
}

export function insertStep(scenario: Scenario, parent?: string, duplicate?: string, language: 'en' | 'ru' | 'pt' = 'pt'): Scenario {
  let index = scenario.steps.length + 1
  const reserved = new Set(scenario.steps.flatMap(step => [step.id, `${step.id}-evidence`]))
  while (reserved.has(`step-${index}`)) index++
  const source = scenario.steps.find(step => step.id === duplicate)
  const step: ScenarioStep = source ? { ...source, id: `step-${index}`, title: `${source.title} (${{ en: 'copy', ru: 'копия', pt: 'cópia' }[language]})` } : {
    id: `step-${index}`, title: `${{ en: 'Step', ru: 'Шаг', pt: 'Passo' }[language]} ${index}`,
    spec: { en: 'Describe the result and scope of the change', ru: 'Опиши результат и границы изменений', pt: 'Descreva o resultado e os limites da mudança' }[language],
    needs: parent ? [parent] : [], agent: 'codex', fallback: ['claude'],
    placement: { host: 'local', worktree: 'current' }, acceptance: ['npm test'], maxAttempts: 3, maxRepairs: 2
  }
  return validateGraph({ ...scenario, steps: [...scenario.steps, step] })
}

export function deleteStep(scenario: Scenario, id: string): Scenario {
  return pruneConnections({ ...scenario, steps: scenario.steps.filter(step => step.id !== id)
    .map(step => ({ ...step, needs: step.needs.filter(need => need !== id) })) })
}

function pruneConnections(scenario: Scenario): Scenario {
  return validateGraph({ ...scenario, steps: scenario.steps.map(step => {
    if (!step.when) return step
    const fields = predecessorFields(step, scenario.steps)
    return { ...step, when: filterCondition(step.when, condition => fields.some(field => field.step === condition.step && field.field === condition.field)) }
  }) })
}

export function connectSteps(scenario: Scenario, from: string, to: string): Scenario {
  const target = scenario.steps.find(step => step.id === to)
  if (!target || !scenario.steps.some(step => step.id === from)) throw new Error('Passo desconhecido nesta conexão')
  return patchStep(scenario, to, { needs: [...new Set([...target.needs, from])] })
}
export function disconnectSteps(scenario: Scenario, from: string, to: string): Scenario {
  const target = scenario.steps.find(step => step.id === to)
  if (!target) throw new Error('Passo desconhecido nesta conexão')
  return pruneConnections({ ...scenario, steps: scenario.steps.map(step => step.id === to ? { ...step, needs: step.needs.filter(id => id !== from) } : step) })
}
