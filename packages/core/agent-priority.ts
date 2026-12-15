import type { ScenarioStep } from './types'

// Agent priority and the return to the primary agent after a usage-limit
// failover. This only orders a step's own candidates ([agent, ...fallback]);
// the existing selection, quota and fallback logic then runs unchanged.
// A running attempt is never interrupted: order applies to the next start.

export type ReturnPolicy = 'next-step' | 'after-workflow' | 'stay' | 'manual'
export const RETURN_POLICIES: readonly ReturnPolicy[] = ['next-step', 'after-workflow', 'stay', 'manual']

/** Run-scoped record that a limit moved work from the primary to another agent. */
export type AgentOverride = {
  from: string
  to: string
  since: string
  policy: ReturnPolicy
  /** Set by "Return to primary": the override no longer applies. */
  released?: boolean
}

/** The step's candidates sorted by the scenario's agentPriority; unlisted agents keep their order after listed ones. */
export function priorityOrder(step: Pick<ScenarioStep, 'agent' | 'fallback'>, priority?: readonly string[]): string[] {
  const own = [step.agent, ...step.fallback].filter((agent, index, all) => all.indexOf(agent) === index)
  if (!priority?.length) return own
  const rank = (agent: string) => { const index = priority.indexOf(agent); return index < 0 ? priority.length : index }
  return own.map((agent, index) => ({ agent, index })).sort((a, b) => rank(a.agent) - rank(b.agent) || a.index - b.index).map(item => item.agent)
}

export function overrideActive(override: AgentOverride | undefined): override is AgentOverride {
  return !!override && !override.released && override.policy !== 'next-step'
}

/** Candidates in the order the next start should try them. */
export function effectiveOrder(step: Pick<ScenarioStep, 'agent' | 'fallback'>, priority?: readonly string[], override?: AgentOverride): string[] {
  const order = priorityOrder(step, priority)
  if (!overrideActive(override) || !order.includes(override.to) || !order.includes(override.from)) return order
  return [override.to, ...order.filter(agent => agent !== override.to)]
}

/** A copy of the step whose agent and fallback follow the given order. */
export function stepInOrder<T extends Pick<ScenarioStep, 'agent' | 'fallback'>>(step: T, order: string[]): T {
  return order.length ? { ...step, agent: order[0], fallback: order.slice(1) } : step
}

/** Records the first failover of a run; later ones keep the original primary. */
export function recordFailover(current: AgentOverride | undefined, policy: ReturnPolicy, primary: string, chosen: string, now: string): AgentOverride | undefined {
  if (policy === 'next-step' || chosen === primary) return current
  if (overrideActive(current)) return current
  return { from: primary, to: chosen, since: now, policy }
}
