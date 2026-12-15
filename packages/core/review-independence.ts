import type { PipelineRun, ScenarioStep } from './types'

// Review independence across failovers.
//
// A reviewer must not have worked on what it reviews. Failover can make the
// configured reviewer an author (codex starts, hits its limit, claude finishes,
// claude is the reviewAgent), so contributors are taken from what actually ran:
// every attempt of the reviewed step, of its repair rounds and of earlier input
// revisions. An agent that started an attempt counts, even if it stopped early.

/** Steps whose authors this step must not share: an evidence gate's step, or those named in independentOf. */
export function reviewedSteps(step: Pick<ScenarioStep, 'role' | 'gateFor' | 'independentOf'>): string[] {
  const ids = [...(step.role === 'evidence' && step.gateFor ? [step.gateFor] : []), ...(step.independentOf ?? [])]
  return ids.filter((id, index) => ids.indexOf(id) === index)
}

/** Agents that contributed to the given steps, including their repairs and earlier revisions. */
export function contributorsOf(run: Pick<PipelineRun, 'scenario' | 'tasks'>, stepIds: string[]): Set<string> {
  const lineage = new Set(stepIds)
  for (const step of run.scenario.steps) if (step.role === 'repair' && step.gateFor && lineage.has(step.gateFor)) lineage.add(step.id)
  const agents = new Set<string>()
  for (const id of lineage) {
    const task = run.tasks[id]
    if (!task) continue
    for (const attempt of [...(task.history ?? []).flatMap(revision => revision.attempts), ...task.attempts]) agents.add(attempt.agent)
  }
  return agents
}

export function humanReviewQuestion(title: string, contributors: Set<string>, candidates: string[]): string {
  return `No independent agent can review "${title}": ${[...contributors].join(', ') || 'unknown agents'} worked on it and ${candidates.join(', ')} ${candidates.length === 1 ? 'is' : 'are'} the only configured reviewer${candidates.length === 1 ? '' : 's'}. Review the change yourself. Approve to accept it as reviewed by a person, reject to block it.`
}
