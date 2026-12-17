import type { Attempt, ScenarioStep } from './types'
import type { Availability } from './quota-wait'

export type UsageWindow = {
  id: string
  usedPercent: number
  resetsAt?: number
  observedAt: number
}

export type UsageReader = {
  read(agent: string): Promise<UsageWindow[]>
  /** Optional richer reading; unknown whenever the source has no reliable data. */
  availability?(agent: string, threshold?: number): Promise<Availability>
}

export function usageIsExhausted(windows: UsageWindow[], now: number, threshold: number, staleAfterMs = 300_000): boolean {
  return windows.some((window) => {
    if (window.resetsAt !== undefined && window.resetsAt <= now) return false
    if (window.usedPercent < threshold) return false
    return now - window.observedAt <= staleAfterMs || window.usedPercent >= 100
  })
}

export function chooseAvailableAgent(
  step: ScenarioStep,
  attempts: Attempt[],
  usage: Record<string, UsageWindow[]>,
  now: number,
  threshold = 95
): { agent?: string; reason?: string } {
  const used = new Set(attempts.map((attempt) => attempt.agent))
  const candidates = [step.agent, ...step.fallback].filter((agent) => !used.has(agent))
  const available = candidates.filter((agent) => !usageIsExhausted(usage[agent] ?? [], now, threshold))
  const agent = available[0]
  return {
    agent,
    reason: agent ? `${agent}: escolhido pela cota atual (limite ${threshold}%)` : 'Nenhum agente tem cota disponível confirmada'
  }
}

/** No windows means no reliable data: unknown, never "available". */
export function availabilityFromWindows(windows: UsageWindow[], now: number, threshold: number): Availability {
  if (!windows.length) return { state: 'unknown' }
  const observedAt = Math.min(...windows.map(window => window.observedAt))
  const spent = windows.filter(window => usageIsExhausted([window], now, threshold))
  if (spent.length) {
    const resets = spent.map(window => window.resetsAt).filter((value): value is number => value !== undefined)
    return { state: 'exhausted', observedAt, ...(resets.length === spent.length ? { resetsAt: Math.max(...resets) } : {}), detail: spent.map(window => `${window.id} ${Math.round(window.usedPercent)}%`).join(', ') }
  }
  return { state: 'available', observedAt }
}
