import { atom, Button, Callout, Card, Checkbox, Collapsible, read, Row, Select, Stack, Text, Textarea, update } from 'orca'
import { adjustmentBase, isActive, isolated, MAX_POINTS, sameWorkspace, type AdjustmentRequest } from './adjustments'
import type { Message } from './i18n'
import type { PipelineRun } from './types'

type Labels = (key: Message, ...values: unknown[]) => string
type Form = Partial<{ points: string; agent: string; reviewAgent: string; acceptance: string; commit: boolean }>
// Kept per run: a closed panel or a failed start never loses what the person wrote.
const forms = atom<Record<string, Form>>('pipeline.adjustments.v1', {}, { persist: 'plugin' })
export const forgetAdjustments = (id: string) => update(forms, ({ [id]: _sent, ...rest }) => rest)

export function AdjustmentForm({ run, runs, agents, busy, send, t }: {
  run: PipelineRun; runs: PipelineRun[]; agents: (current: string[]) => { value: string; label: string; disabled?: boolean }[]
  busy: boolean; send: (request: AdjustmentRequest) => unknown; t: Labels
}) {
  if (run.status !== 'done' || run.controller) return null
  const base = adjustmentBase(run), form = read(forms)[run.id] ?? {}
  const change = (next: Form) => update(forms, all => ({ ...all, [run.id]: { ...all[run.id], ...next } }))
  const points = form.points ?? '', agent = form.agent ?? base.agent
  const reviewAgent = form.reviewAgent === agent ? '' : form.reviewAgent ?? ''
  const acceptance = form.acceptance ?? base.acceptance.join('\n'), commit = form.commit ?? isolated(run)
  const checks = acceptance.split('\n').map(line => line.trim()).filter(Boolean)
  const active = runs.find(item => item.id !== run.id && sameWorkspace(item, { id: run.workspaceId, path: run.workspacePath }) && isActive(item))
  return <Card title={t('Request adjustments')}><Stack gap="sm">
    <Text muted size="sm">{t('Review the result and write what must change. The agent works in the same workspace and does not repeat the finished steps.')}</Text>
    <Textarea label={t('What must change')} rows={5} maxLength={MAX_POINTS} value={points}
      placeholder={t('1. Screen or file: what happens today and what you expect')} onChange={value => change({ points: value })} />
    <Row gap="sm" align="end" wrap>
      <Select label={t('Agent for the adjustments')} value={agent} options={agents([agent])} onChange={value => change({ agent: value })} />
      <Select label={t('Review of the adjustments')} value={reviewAgent || 'none'} onChange={value => change({ reviewAgent: value === 'none' ? '' : value })}
        options={[{ value: 'none', label: t('No review · uses fewer tokens') }, ...agents(reviewAgent ? [reviewAgent] : []).filter(option => option.value !== agent)]} />
    </Row>
    <Checkbox label={t('Commit in this workspace when the checks pass')} checked={commit} onChange={value => change({ commit: value })} />
    <Collapsible title={t('Checks to run: {0}', checks.length)}>
      <Textarea label={t('Acceptance checks · one command per line')} rows={3} value={acceptance} onChange={value => change({ acceptance: value })} />
    </Collapsible>
    {active ? <Callout tone="warning" title={t('This workspace is in use')}><Text size="sm">{t('Wait for {0} to finish or stop it before requesting adjustments.', active.scenario.name)}</Text></Callout> : null}
    <Row><Button icon="play" disabled={busy || !points.trim() || !checks.length || !!active}
      onPress={() => send({ points, agent, ...(reviewAgent ? { reviewAgent } : {}), acceptance: checks, commit })}>{t('Start adjustments')}</Button></Row>
  </Stack></Card>
}
