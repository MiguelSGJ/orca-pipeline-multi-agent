import { MULTI_AGENT_TEMPLATES, PORTUGUESE_MULTI_AGENT_TEMPLATES } from './workflow-templates'
import { DEFAULT_SCENARIO } from './types'
import type { Language } from './i18n'

export const SCENARIO_TEMPLATES: Record<string, string> = {
  'implement-review': `name: implement-review
objective: Implementar a mudança e revisar o resultado de forma independente
steps:
  - id: implement
    title: Implementação
    spec: Fazer a mudança pedida e rodar as verificações
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`,
  'bugfix-regression': `name: bugfix-regression
objective: Corrigir um erro e cobrir com um teste de regressão
steps:
  - id: reproduce
    title: Reproduzir o erro
    spec: Adicionar um teste de regressão mínimo que falhe por causa do erro
    agent: codex
    acceptance: [pnpm test]
  - id: fix
    title: Correção
    needs: [reproduce]
    spec: Corrigir a causa do erro sem enfraquecer o teste
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`,
  'research-design': `name: research-design
objective: Pesquisar o problema, combinar um desenho e implementar
steps:
  - id: research
    title: Pesquisa
    spec: Examinar o código e comparar as alternativas e seus custos
    agent: kimi
    acceptance: [git status]
  - id: implement
    title: Implementar o desenho
    needs: [research]
    spec: Implementar a alternativa escolhida e conferir o resultado
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`
}

const russianTemplates: Record<string, string> = {
  'implement-review': `name: implement-review
objective: Реализовать изменение и независимо проверить результат
steps:
  - id: implement
    title: Реализация
    spec: Внести требуемое изменение и выполнить проверки
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`,
  'bugfix-regression': `name: bugfix-regression
objective: Исправить ошибку и закрепить её регрессионным тестом
steps:
  - id: reproduce
    title: Воспроизведение
    spec: Добавить минимальный failing regression test
    agent: codex
    acceptance: [pnpm test]
  - id: fix
    title: Исправление
    needs: [reproduce]
    spec: Исправить причину ошибки, не меняя тест на более слабый
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`,
  'research-design': `name: research-design
objective: Исследовать задачу, согласовать дизайн и реализовать его
steps:
  - id: research
    title: Исследование
    spec: Изучить код и сформулировать варианты решения с trade-offs
    agent: kimi
    acceptance: [git status]
  - id: implement
    title: Реализация по дизайну
    needs: [research]
    spec: Реализовать выбранный вариант и проверить результат
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`
}

const englishTemplates: Record<string, string> = {
  'implement-review': `name: implement-review
objective: Implement the change and independently review the result
steps:
  - id: implement
    title: Implementation
    spec: Implement the requested change and run the checks
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`,
  'bugfix-regression': `name: bugfix-regression
objective: Fix a bug and cover it with a regression test
steps:
  - id: reproduce
    title: Reproduce the bug
    spec: Add a minimal failing regression test
    agent: codex
    acceptance: [pnpm test]
  - id: fix
    title: Fix
    needs: [reproduce]
    spec: Fix the underlying issue and retain the regression test
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`,
  'research-design': `name: research-design
objective: Research the problem, agree on a design and implement it
steps:
  - id: research
    title: Research
    spec: Inspect the code and compare alternatives and trade-offs
    agent: kimi
    acceptance: [git status]
  - id: implement
    title: Implement the design
    needs: [research]
    spec: Implement the selected design and verify the result
    agent: codex
    fallback: [opencode, kimi]
    reviewAgent: claude
    acceptance: [pnpm test]
`
}

const englishDefault = `name: demo-pipeline
objective: Make a small change and independently verify the result
steps:
  - id: implement
    title: Implementation
    spec: |
      Describe the task, its scope and the expected result.
    agent: codex
    fallback: [claude, kimi]
    placement:
      host: local
      worktree: current
    acceptance:
      - "pnpm test"
  - id: review
    title: Independent review
    needs: [implement]
    spec: |
      Review the preceding result, run the checks and report any issues.
    agent: claude
    placement:
      host: local
      worktree: current
    acceptance:
      - "pnpm test"
`

const russianDefault = `name: demo-pipeline
objective: Проверить небольшое изменение и независимо оценить результат
steps:
  - id: implement
    title: Реализация
    spec: |
      Опиши точную задачу исполнителя, границы изменений и ожидаемый результат.
    agent: codex
    fallback: [claude, kimi]
    placement:
      host: local
      worktree: current
    acceptance:
      - "pnpm test"
  - id: review
    title: Независимая проверка
    needs: [implement]
    spec: |
      Проверь результат предыдущего шага, запусти проверки и доложи найденные проблемы.
    agent: claude
    placement:
      host: local
      worktree: current
    acceptance:
      - "pnpm test"
`

export const defaultScenario = (language: Language) => ({ pt: DEFAULT_SCENARIO, en: englishDefault, ru: russianDefault })[language]
// The Russian picker falls back to the English multi-agent templates.
export const scenarioTemplate = (id: string, language: Language) => ({ pt: { ...SCENARIO_TEMPLATES, ...PORTUGUESE_MULTI_AGENT_TEMPLATES }, en: englishTemplates, ru: russianTemplates })[language][id] ?? MULTI_AGENT_TEMPLATES[id]
