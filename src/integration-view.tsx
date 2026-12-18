import { atom, Button, Callout, Card, Collapsible, Input, read, Row, Stack, Text, update } from 'orca'
import { isolated } from './adjustments'
import type { IntegrationPreview, IntegrationResult } from './integration'
import type { Message } from './i18n'
import type { PipelineRun } from './types'

type Labels = (key: Message, ...values: unknown[]) => string
type State = { preview?: IntegrationPreview; message?: string; result?: IntegrationResult }
const states = atom<Record<string, State>>('pipeline.integration.v1', {}, { persist: 'plugin' })
const change = (id: string, next: State) => update(states, all => ({ ...all, [id]: { ...all[id], ...next } }))

/** Brings a finished isolated run into the branch the workspace was cut from, so the next run starts from it. */
export function IntegrationCard({ run, busy, act, preview, integrate, t }: {
  run: PipelineRun; busy: boolean; t: Labels
  /** Runs the request with the panel's busy flag and error display. */
  act: (callback: () => Promise<void>) => unknown
  preview: () => Promise<IntegrationPreview>
  integrate: (commitMessage?: string) => Promise<IntegrationResult>
}) {
  if (run.status !== 'done' || run.controller || !isolated(run)) return null
  const state = read(states)[run.id] ?? {}
  const current = state.preview
  const target = current?.target.branch ?? 'main'
  const message = state.message ?? current?.suggestedMessage ?? ''
  const check = async () => change(run.id, { preview: await preview(), result: undefined })
  return <Card title={t('Bring to {0}', target)}><Stack gap="sm">
    <Text muted size="sm">{t('The next run starts from {0}. Bring this result there after approving it: the plugin merges the branch of this workspace, without push or rebase.', target)}</Text>
    {state.result ? <Callout tone="success" title={t('Result is in {0}', target)}>
      <Text size="sm">{state.result.committed ? t('Pending changes committed as {0}. ', state.result.committed) : ''}{t(state.result.fastForward ? '{0} now points to {1} (no merge commit).' : 'Merge commit {1} created in {0}.', target, state.result.head)}</Text>
    </Callout> : null}
    {current ? <Stack gap="xs">
      <Text size="sm">{t('{0} new commits from {1}', current.ahead, current.branch)}</Text>
      {current.commits.length > 0 ? <Collapsible title={t('Commits to bring: {0}', current.commits.length)}><Stack gap="xs">{current.commits.map(line => <Text size="xs">{line}</Text>)}</Stack></Collapsible> : null}
      {current.sprint ? <Text size="sm" tone={current.sprint.approved ? 'success' : 'warning'}>{t(current.sprint.approved ? '{0} approved in ESTADO.json' : '{0} not approved in ESTADO.json', current.sprint.id)}</Text> : null}
      {current.pending.length > 0 && !current.blockers.length ? <Stack gap="xs">
        <Text size="sm" tone="warning">{t('Uncommitted changes in this workspace: {0}', current.pending.join(', '))}</Text>
        <Input label={t('Commit message for these changes')} value={message} onChange={value => change(run.id, { message: value })} />
      </Stack> : null}
      {current.blockers.length > 0 ? <Callout tone="warning" title={t('Cannot bring yet')}><Stack gap="xs">{current.blockers.map(line => <Text size="sm">{line}</Text>)}</Stack></Callout> : null}
    </Stack> : null}
    <Row gap="sm">
      <Button size="sm" variant="outline" icon="refresh" disabled={busy} onPress={() => act(check)}>{t(current ? 'Check again' : 'Check what goes to {0}', target)}</Button>
      {current && !current.blockers.length ? <Button size="sm" icon="next" disabled={busy || (current.pending.length > 0 && !message.trim())}
        onPress={() => act(async () => {
          const result = await integrate(current.pending.length ? message : undefined)
          change(run.id, { result, preview: undefined, message: undefined })
        })}>{t('Bring to {0}', target)}</Button> : null}
    </Row>
  </Stack></Card>
}
