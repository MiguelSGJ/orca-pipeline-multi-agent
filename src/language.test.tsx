import { runPickerQuery } from './history-fixture'
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { demoDashboard, demoRun } from './testData'
import { defaultScenario, scenarioTemplate, SCENARIO_TEMPLATES } from './templates'
import { diagnosticText } from './diagnostics'
import { parseScenario, taskSpec } from './scenario'
import { translate } from './i18n'

test('a new installation starts in Portuguese and opens a usable Portuguese graph', async () => {
  const host = mockHost({ requests: { 'dashboard.get': () => ({ ...demoDashboard, runs: [], beads: [] }) } })
  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Idioma / Language' }), 'pt')
  await view.press({ text: 'Próximo: passos e agentes' })
  assert.equal(view.valueOf({ label: 'Título do passo' }), 'Implementação')
  await view.press({ text: 'Adicionar passo paralelo' })
  assert.equal(view.valueOf({ label: 'Título do passo' }), 'Passo 3')
  assert.deepEqual(JSON.stringify(view.tree()).match(/[\u0400-\u04ff]+/g), ['Русский']) // Only the language name itself.
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the language switch persists and preserves the run and its original output', async () => {
  const run = structuredClone(demoRun)
  run.tasks.build.attempts[0].output = 'Уникальный ответ $& {0}'
  const host = mockHost({ settings: { interfaceLanguage: 'en' }, requests: { 'dashboard.get': () => ({ ...demoDashboard, runs: [run] }) } })
  let view = await mount(panel, { host, persisted: { plugin: { 'pipeline.tab': 'result', 'pipeline.run': run.id } } })
  assert.ok(view.find({ text: 'All step results' }))
  await view.select({ label: 'Idioma / Language' }, 'ru')
  assert.ok(view.find({ text: 'Результаты всех шагов' }))
  assert.ok(String(view.find(runPickerQuery)?.props.title).endsWith(run.id.slice(-6)))
  assert.equal(host.data().settings.interfaceLanguage, 'ru')
  const saved = view.persisted.plugin
  await view.unmount()
  view = await mount(panel, { host, persisted: { plugin: saved } })
  assert.equal(view.valueOf({ label: 'Idioma / Language' }), 'ru')
  await view.select({ label: 'Idioma / Language' }, 'en')
  assert.ok(String(view.find(runPickerQuery)?.props.title).endsWith(run.id.slice(-6)))
  assert.ok(JSON.stringify(view.tree()).includes(run.tasks.build.attempts[0].output))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('switching language never rewrites invalid or in-progress YAML', async () => {
  const view = await mount(panel, { host: mockHost({ settings: { interfaceLanguage: 'en' }, requests: { 'dashboard.get': () => ({ ...demoDashboard, runs: [] }) } }),
    persisted: { plugin: { 'pipeline.stage': 'steps', 'pipeline.editor-view': 'split' } } })
  await view.type({ label: 'Scenario YAML' }, 'name: Черновик\nsteps: [', { replace: true })
  await view.select({ label: 'Idioma / Language' }, 'ru')
  assert.equal(view.valueOf({ label: 'YAML-сценарий' }), 'name: Черновик\nsteps: [')
  assert.ok(view.find({ text: /последний валидный DAG/ }))
  await view.unmount()
})

test('localized templates have equivalent dependency graphs and acceptance commands', () => {
  for (const id of ['default', ...Object.keys(SCENARIO_TEMPLATES)]) {
    const plans = (['en', 'ru', 'pt'] as const).map(lang => parseScenario(id === 'default' ? defaultScenario(lang) : scenarioTemplate(id, lang)))
    assert.equal(new Set(plans.map(plan => plan.objective)).size, 3)
    const edges = (plan: typeof plans[number]) => plan.steps.map(step => [step.id, step.needs, step.agent, step.acceptance])
    assert.deepEqual(edges(plans[0]), edges(plans[1]))
    assert.deepEqual(edges(plans[0]), edges(plans[2]))
  }
  assert.equal(translate('en', 'After: {0}', 'Шаг $& {1}'), 'After: Шаг $& {1}')
  assert.equal(diagnosticText('en', 'steps: цикл зависимостей через a'), 'steps: dependency cycle through a')
  assert.equal(diagnosticText('en', 'Проверяю журнал запуска и фактических исполнителей.'), 'Checking the launch journal against active agent sessions.')
  assert.equal(diagnosticText('en', 'native error: Ошибка'), 'native error: Ошибка')
})

test('errors saved in Russian or English are shown in the panel language', () => {
  assert.equal(diagnosticText('pt', 'Reviewer did not return a versioned verdict'), 'O revisor não devolveu um veredito no formato versionado')
  assert.equal(diagnosticText('pt', 'Evidence Gate: лимит исправлений исчерпан'), 'Revisão independente: limite de correções atingido')
  assert.equal(diagnosticText('pt', 'Error: Запуск abc не найден'), 'Error: Execução abc não encontrada')
  assert.equal(diagnosticText('en', 'steps: ciclo de dependências passando por a'), 'steps: dependency cycle through a')
  assert.equal(diagnosticText('ru', 'steps: ciclo de dependências passando por a'), 'steps: цикл зависимостей через a')
  assert.equal(diagnosticText('pt', 'texto que o painel não conhece'), 'texto que o painel não conhece')
})

test('agents receive their instructions in Portuguese', () => {
  for (const id of ['default', ...Object.keys(SCENARIO_TEMPLATES)]) {
    const plan = parseScenario(id === 'default' ? defaultScenario('pt') : scenarioTemplate(id, 'pt'))
    for (const step of plan.steps) {
      const prompt = taskSpec(step, undefined, 'run', true, '/work')
      assert.equal(/[\u0400-\u04ff]/.test(prompt), false)
      assert.match(prompt, /Escreva em português do Brasil/)
      if (step.role === 'evidence') assert.equal(/Runtime|worker_done failed/.test(prompt), false)
    }
  }
})
