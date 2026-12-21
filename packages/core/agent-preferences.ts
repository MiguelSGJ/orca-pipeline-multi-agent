import type { ScenarioStep } from './types'

export function stepForAgent(step: ScenarioStep, agent: string): ScenarioStep {
  // A preference named for the agent wins: after a manual switch, step.model may still be the previous agent's.
  const preferences = step.agentPreferences?.[agent] ?? (agent === step.agent ? { model: step.model, effort: step.effort } : undefined)
  return { ...step, model: preferences?.model, effort: preferences?.effort }
}

/** Makes `agent` the step's own agent, keeping each agent's model and effort with it. */
export function assignStepAgent(step: ScenarioStep, agent: string): void {
  if (agent === step.agent) return
  const preferences = { ...step.agentPreferences }
  if (step.model) preferences[step.agent] = { model: step.model, ...(step.effort ? { effort: step.effort } : {}) }
  const own = preferences[agent]
  delete preferences[agent]
  step.agent = agent
  step.model = own?.model
  step.effort = own?.effort
  step.agentPreferences = Object.keys(preferences).length ? preferences : undefined
}
