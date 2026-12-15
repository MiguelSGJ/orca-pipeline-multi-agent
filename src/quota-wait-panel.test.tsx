import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { demoDashboard, demoRun } from './testData'
import type { PipelineRun } from './types'

test('a step waiting for quota explains the wait and offers an explicit resume', async () => {
  const waiting: PipelineRun = structuredClone(demoRun)
  const task = waiting.tasks.build
  task.status = 'pending'
  task.attempts = task.attempts.map(attempt => ({ ...attempt, status: 'failed', reason: 'quota' }))
  task.quotaWait = { since: '2026-12-15T12:00:00.000Z', reason: 'Waiting for quota · codex: limit reached; reset time not published', nextCheckAt: Date.now() + 60_000, checks: 1 }
  task.waitReason = task.quotaWait.reason
  const resumed: { id: string; stepId: string }[] = []
  const host = mockHost({ settings: { interfaceLanguage: 'ru' },
    requests: {
      'dashboard.get': () => demoDashboard,
      'run.start': () => ({ run: waiting }),
      'run.quota-resume': (input: { id: string; stepId: string }) => { resumed.push(input); return { run: { ...waiting, tasks: { build: { ...task, quotaWait: undefined, status: 'running' } } } } }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Далее: шаги и агенты' })
  await view.press({ text: 'Далее: запуск' })
  await view.press({ text: 'Запустить' })
  assert.ok(view.find({ text: 'Ожидание квоты' }))
  assert.ok(view.find({ text: /reset time not published/ }))
  await view.press({ text: 'Продолжить сейчас' })
  assert.deepEqual(resumed, [{ id: waiting.id, stepId: 'build' }])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
