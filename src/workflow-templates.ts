// Multi-agent templates for Codex and Claude. Plain .pipeline.yaml text: every
// property is one the scenario parser accepts. Acceptance commands are
// placeholders (npm test); replace them with the project's own checks.

export const MULTI_AGENT_TEMPLATE_LABELS: Record<string, string> = {
  'sequential-failover': 'Sequential failover (Codex → Claude)',
  'cross-review': 'Cross review (Codex builds, Claude reviews)',
  'reverse-review': 'Reverse review (Claude builds, Codex reviews)',
  'architect-builder': 'Architect → builder',
  'parallel-development': 'Parallel development (worktrees)',
  'bugfix-validation': 'Bug fix → independent validation',
  'consensus': 'Consensus (independent proposals)',
  'custom-workflow': 'Custom workflow (documented)'
}

export const MULTI_AGENT_TEMPLATES: Record<string, string> = {
  'sequential-failover': `name: sequential-failover
objective: Codex does the work; Claude continues it when Codex reaches a usage limit
# Codex first. On a confirmed usage limit the coordinator stops Codex, writes a
# continuation checkpoint and Claude continues in the same checkout. If both
# are limited, the step waits for confirmed availability instead of failing.
agentPriority: [codex, claude]
returnPolicy: next-step
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implement
    spec: Implement the requested change. Before starting, read the continuation checkpoint if it exists and continue from the current git diff instead of starting over.
    agent: codex
    fallback: [claude]
    acceptance: [npm test]
  - id: verify
    title: Verify the result
    needs: [implement]
    spec: Run the checks, inspect the final diff and report anything incomplete.
    agent: codex
    fallback: [claude]
    acceptance: [npm test]
`,

  'cross-review': `name: cross-review
objective: Codex implements, Claude reviews independently, Codex fixes the findings
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implement
    spec: Implement the change and run the checks.
    agent: codex
    # reviewAgent adds an evidence gate. FIX-FIRST creates a repair round for
    # Codex (up to maxRepairs), then Claude reviews again. If a usage limit made
    # Claude finish the implementation, Claude is no longer an independent
    # reviewer: the review waits for one or asks you through a decision gate.
    reviewAgent: claude
    maxRepairs: 2
    acceptance: [npm test]
`,

  'reverse-review': `name: reverse-review
objective: Claude implements, Codex reviews independently, Claude fixes the findings
agentPriority: [claude, codex]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implement
    spec: Implement the change and run the checks.
    agent: claude
    reviewAgent: codex
    maxRepairs: 2
    acceptance: [npm test]
`,

  'architect-builder': `name: architect-builder
objective: Claude designs, Codex builds, Claude checks the build against the design
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
roles:
  architect: { agent: claude }
  builder: { agent: codex, fallback: [claude] }
steps:
  - id: design
    title: Architecture, contracts and plan
    role: architect
    spec: Analyse the requirements and write docs/design.md with the architecture, public contracts (types, APIs, data formats), the implementation plan and the test plan. Do not change source code.
    acceptance: [test -f docs/design.md]
  - id: build
    title: Build to the design
    role: builder
    needs: [design]
    spec: Implement docs/design.md. Do not change the contracts; if one is wrong, stop and report why.
    # Independent code review by an agent that did not write the code.
    reviewAgent: claude
    acceptance: [npm test]
  - id: conformance
    title: Architecture conformance (not an independent review)
    role: architect
    needs: [build]
    # The architect checks its own design was followed. This is design
    # validation, not an independent code review: that is the build evidence gate.
    spec: Compare the implementation with docs/design.md. List every deviation from the contracts and the plan, with file and line. Do not change code.
    acceptance: [git status --short]
`,

  'parallel-development': `name: parallel-development
objective: Codex and Claude build independent parts in separate worktrees, then integrate
# Start this run with "separate Git workspace" on: integration happens in that
# workspace's branch, never in the main branch. There is no pullRequest.merge.
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
maxConcurrent: 2
steps:
  - id: contract
    title: Shared contract
    spec: Write docs/contract.md with the interface both parts share (endpoints, payloads, types) and commit it.
    agent: claude
    fallback: [codex]
    acceptance: [test -f docs/contract.md]
  - id: backend
    title: Backend (rename freely)
    needs: [contract]
    spec: Implement the backend side of docs/contract.md. Commit on this worktree's branch and report the branch name.
    agent: codex
    fallback: [claude]
    placement: { host: local, worktree: new-child, name: backend }
    acceptance: [npm test]
  - id: frontend
    title: Frontend (rename freely)
    needs: [contract]
    spec: Implement the frontend side of docs/contract.md. Commit on this worktree's branch and report the branch name.
    agent: claude
    fallback: [codex]
    placement: { host: local, worktree: new-child, name: frontend }
    acceptance: [npm test]
  - id: integrate
    title: Integrate and test
    needs: [backend, frontend]
    spec: Merge the backend and frontend branches reported by the previous steps into the current pipeline branch. Resolve conflicts by keeping docs/contract.md as the source of truth and report each conflict you resolved. Run the full test suite. Never merge into or push the main branch.
    agent: codex
    fallback: [claude]
    reviewAgent: claude
    acceptance: [npm test]
`,

  'bugfix-validation': `name: bugfix-validation
objective: Codex reproduces and fixes the bug; Claude validates the fix independently
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: reproduce
    title: Reproduce the bug
    spec: Add a minimal failing regression test and explain the root cause you suspect.
    agent: codex
    fallback: [claude]
    acceptance: [git status --short]
  - id: fix
    title: Fix
    needs: [reproduce]
    spec: Fix the root cause, keep the regression test. The reviewer must confirm the root cause (not only the symptom), that the regression test fails without the fix and passes with it, and must look for side effects in callers of the changed code.
    agent: codex
    fallback: [claude]
    reviewAgent: claude
    maxRepairs: 2
    acceptance: [npm test]
`,

  'consensus': `version: 2
name: consensus
objective: Codex and Claude analyse a technical problem independently, then the options are compared on objective criteria
# Version 2 runs every step in the current workspace.
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: proposal-codex
    title: Codex proposal
    spec: Write docs/decision/codex.md with your recommended option, alternatives, risks and the evidence for each claim. Do not read docs/decision/claude.md.
    agent: codex
    outputSchema:
      option: { type: string }
    acceptance: [test -f docs/decision/codex.md]
  - id: proposal-claude
    title: Claude proposal
    spec: Write docs/decision/claude.md with your recommended option, alternatives, risks and the evidence for each claim. Do not read docs/decision/codex.md.
    agent: claude
    outputSchema:
      option: { type: string }
    acceptance: [test -f docs/decision/claude.md]
  - id: compare
    title: Compare on objective criteria
    needs: [proposal-codex, proposal-claude]
    spec: Score both proposals on correctness evidence, risk, cost to implement, reversibility and test coverage. Agreement between the two agents is not evidence that an option is correct; name what would prove it. Write docs/decision/comparison.md.
    agent: codex
    fallback: [claude]
    outputSchema:
      decision: { type: string, enum: [adopt, investigate, reject] }
    acceptance: [test -f docs/decision/comparison.md]
  - id: confirm
    title: Your decision
    needs: [compare]
    when: { step: compare, field: decision, op: eq, value: adopt }
    # The proposers' votes are analyses, not reviews: a person confirms.
    approval: Adopt the option recommended in docs/decision/comparison.md?
    spec: Record the confirmed decision in docs/decision/README.md.
    agent: codex
    fallback: [claude]
    acceptance: [test -f docs/decision/README.md]
`,

  'custom-workflow': `# A documented starting point. Every property below is part of the
# .pipeline.yaml schema; delete what you do not need.
name: custom-workflow
objective: Describe the goal and how it is accepted
# Preferred order for each step's own agents, and when work returns to the
# first one after a usage limit: next-step | after-workflow | stay | manual.
agentPriority: [codex, claude]
returnPolicy: next-step
# Wait for quota instead of failing when every allowed agent is limited.
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
# Parallelism caps for the whole run and per agent.
maxConcurrent: 3
providerLimits: { claude: 1 }
# Named roles a step can reference instead of agent/fallback.
roles:
  planner: { agent: claude, fallback: [codex] }
  builder: { agent: codex, fallback: [claude] }
steps:
  - id: plan
    title: Plan
    role: planner
    spec: Write the plan to docs/plan.md.
    acceptance: [test -f docs/plan.md]
  - id: part-a
    title: Part A
    role: builder
    needs: [plan]
    spec: Implement part A of docs/plan.md.
    # Its own worktree; retries and fallbacks continue in it.
    placement: { host: local, worktree: new-child, name: part-a }
    # Independent review; failover never lets an author review its own work.
    reviewAgent: claude
    maxAttempts: 3
    maxRepairs: 2
    acceptance: [npm test]
  - id: part-b
    title: Part B
    role: builder
    needs: [plan]
    spec: Implement part B of docs/plan.md.
    placement: { host: local, worktree: new-child, name: part-b }
    acceptance: [npm test]
  - id: validate
    title: Validate the whole change
    needs: [part-a, part-b]
    spec: Check both parts against docs/plan.md and run the full suite.
    agent: claude
    fallback: [codex]
    # An agent that built part A or B cannot validate it.
    independentOf: [part-a, part-b]
    # A person confirms before this step starts.
    approval: Start the final validation?
    acceptance: [npm test]
`
}

export const PORTUGUESE_MULTI_AGENT_TEMPLATE_LABELS: Record<string, string> = {
  'sequential-failover': 'Troca automática no limite (Codex → Claude)',
  'cross-review': 'Revisão cruzada (Codex constrói, Claude revisa)',
  'reverse-review': 'Revisão inversa (Claude constrói, Codex revisa)',
  'architect-builder': 'Arquiteto → construtor',
  'parallel-development': 'Desenvolvimento paralelo (worktrees)',
  'bugfix-validation': 'Correção de erro → validação independente',
  'consensus': 'Consenso (propostas independentes)',
  'custom-workflow': 'Fluxo personalizado (comentado)'
}

export const PORTUGUESE_MULTI_AGENT_TEMPLATES: Record<string, string> = {
  'sequential-failover': `name: sequential-failover
objective: O Codex faz o trabalho; o Claude continua quando o Codex atinge o limite de uso
# Primeiro o Codex. Com um limite de uso confirmado, o coordenador para o Codex,
# grava um checkpoint e o Claude continua na mesma pasta. Se os dois estiverem no
# limite, o passo espera a cota voltar em vez de falhar.
agentPriority: [codex, claude]
returnPolicy: next-step
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implementar
    spec: Implemente a mudança pedida. Antes de começar, leia o checkpoint de continuação, se existir, e continue a partir do git diff atual em vez de recomeçar.
    agent: codex
    fallback: [claude]
    acceptance: [npm test]
  - id: verify
    title: Conferir o resultado
    needs: [implement]
    spec: Rode as verificações, examine o diff final e relate o que estiver incompleto.
    agent: codex
    fallback: [claude]
    acceptance: [npm test]
`,

  'cross-review': `name: cross-review
objective: O Codex implementa, o Claude revisa de forma independente e o Codex corrige os problemas
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implementar
    spec: Implemente a mudança e rode as verificações.
    agent: codex
    # reviewAgent acrescenta uma revisão independente. FIX-FIRST cria uma rodada de
    # correção para o Codex (até maxRepairs) e o Claude revisa de novo. Se o Claude
    # terminou a implementação por causa de um limite de uso, ele deixa de ser um
    # revisor independente: a revisão espera outro agente ou pede a sua decisão.
    reviewAgent: claude
    maxRepairs: 2
    acceptance: [npm test]
`,

  'reverse-review': `name: reverse-review
objective: O Claude implementa, o Codex revisa de forma independente e o Claude corrige os problemas
agentPriority: [claude, codex]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implementar
    spec: Implemente a mudança e rode as verificações.
    agent: claude
    reviewAgent: codex
    maxRepairs: 2
    acceptance: [npm test]
`,

  'architect-builder': `name: architect-builder
objective: O Claude projeta, o Codex constrói e o Claude confere se o resultado segue o projeto
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
roles:
  architect: { agent: claude }
  builder: { agent: codex, fallback: [claude] }
steps:
  - id: design
    title: Arquitetura, contratos e plano
    role: architect
    spec: Analise os requisitos e escreva docs/design.md com a arquitetura, os contratos públicos (tipos, APIs, formatos de dados), o plano de implementação e o plano de testes. Não altere o código-fonte.
    acceptance: [test -f docs/design.md]
  - id: build
    title: Construir conforme o projeto
    role: builder
    needs: [design]
    spec: Implemente docs/design.md. Não altere os contratos; se algum estiver errado, pare e explique o motivo.
    # Revisão independente por um agente que não escreveu o código.
    reviewAgent: claude
    acceptance: [npm test]
  - id: conformance
    title: Conformidade com a arquitetura (não é revisão independente)
    role: architect
    needs: [build]
    # O arquiteto confere se o próprio projeto foi seguido. Isso valida o projeto;
    # a revisão independente do código é a que vem depois do passo build.
    spec: Compare a implementação com docs/design.md. Liste cada desvio dos contratos e do plano, com arquivo e linha. Não altere código.
    acceptance: [git status --short]
`,

  'parallel-development': `name: parallel-development
objective: O Codex e o Claude constroem partes independentes em worktrees separadas e depois integram
# Inicie esta execução com o workspace separado ligado: a integração acontece na
# branch desse workspace, nunca na branch principal. Não há pullRequest.merge.
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
maxConcurrent: 2
steps:
  - id: contract
    title: Contrato compartilhado
    spec: Escreva docs/contract.md com a interface que as duas partes compartilham (endpoints, payloads, tipos) e faça o commit.
    agent: claude
    fallback: [codex]
    acceptance: [test -f docs/contract.md]
  - id: backend
    title: Backend (mude o nome se quiser)
    needs: [contract]
    spec: Implemente o lado do backend de docs/contract.md. Faça o commit na branch desta worktree e informe o nome da branch.
    agent: codex
    fallback: [claude]
    placement: { host: local, worktree: new-child, name: backend }
    acceptance: [npm test]
  - id: frontend
    title: Frontend (mude o nome se quiser)
    needs: [contract]
    spec: Implemente o lado do frontend de docs/contract.md. Faça o commit na branch desta worktree e informe o nome da branch.
    agent: claude
    fallback: [codex]
    placement: { host: local, worktree: new-child, name: frontend }
    acceptance: [npm test]
  - id: integrate
    title: Integrar e testar
    needs: [backend, frontend]
    spec: Faça o merge das branches de backend e frontend informadas pelos passos anteriores na branch atual do pipeline. Resolva os conflitos usando docs/contract.md como referência e relate cada conflito resolvido. Rode a suíte de testes completa. Nunca faça merge nem push na branch principal.
    agent: codex
    fallback: [claude]
    reviewAgent: claude
    acceptance: [npm test]
`,

  'bugfix-validation': `name: bugfix-validation
objective: O Codex reproduz e corrige o erro; o Claude valida a correção de forma independente
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: reproduce
    title: Reproduzir o erro
    spec: Adicione um teste de regressão mínimo que falhe por causa do erro e explique a causa raiz que você suspeita.
    agent: codex
    fallback: [claude]
    acceptance: [git status --short]
  - id: fix
    title: Corrigir
    needs: [reproduce]
    spec: Corrija a causa raiz e mantenha o teste de regressão. A revisão precisa confirmar a causa raiz (e não só o sintoma), que o teste de regressão falha sem a correção e passa com ela, e procurar efeitos colaterais em quem chama o código alterado.
    agent: codex
    fallback: [claude]
    reviewAgent: claude
    maxRepairs: 2
    acceptance: [npm test]
`,

  'consensus': `version: 2
name: consensus
objective: O Codex e o Claude analisam um problema técnico de forma independente e as opções são comparadas por critérios objetivos
# A versão 2 roda todos os passos no workspace atual.
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: proposal-codex
    title: Proposta do Codex
    spec: Escreva docs/decision/codex.md com a opção que você recomenda, as alternativas, os riscos e a evidência de cada afirmação. Não leia docs/decision/claude.md.
    agent: codex
    outputSchema:
      option: { type: string }
    acceptance: [test -f docs/decision/codex.md]
  - id: proposal-claude
    title: Proposta do Claude
    spec: Escreva docs/decision/claude.md com a opção que você recomenda, as alternativas, os riscos e a evidência de cada afirmação. Não leia docs/decision/codex.md.
    agent: claude
    outputSchema:
      option: { type: string }
    acceptance: [test -f docs/decision/claude.md]
  - id: compare
    title: Comparar por critérios objetivos
    needs: [proposal-codex, proposal-claude]
    spec: Avalie as duas propostas por evidência de correção, risco, custo de implementação, reversibilidade e cobertura de testes. Os dois agentes concordarem não prova que uma opção está certa; diga o que provaria. Escreva docs/decision/comparison.md.
    agent: codex
    fallback: [claude]
    outputSchema:
      decision: { type: string, enum: [adopt, investigate, reject] }
    acceptance: [test -f docs/decision/comparison.md]
  - id: confirm
    title: Sua decisão
    needs: [compare]
    when: { step: compare, field: decision, op: eq, value: adopt }
    # Os votos de quem propôs são análises, não revisões: uma pessoa confirma.
    approval: Adotar a opção recomendada em docs/decision/comparison.md?
    spec: Registre a decisão confirmada em docs/decision/README.md.
    agent: codex
    fallback: [claude]
    acceptance: [test -f docs/decision/README.md]
`,

  'custom-workflow': `# Um ponto de partida comentado. Todas as propriedades abaixo fazem parte do
# esquema do .pipeline.yaml; apague o que não precisar.
name: custom-workflow
objective: Descreva o objetivo e como ele é aceito
# Ordem de preferência dos agentes de cada passo e quando o trabalho volta ao
# primeiro depois de um limite de uso: next-step | after-workflow | stay | manual.
agentPriority: [codex, claude]
returnPolicy: next-step
# Espera a cota em vez de falhar quando todos os agentes estão no limite.
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
# Limites de paralelismo da execução inteira e por agente.
maxConcurrent: 3
providerLimits: { claude: 1 }
# Papéis com nome que um passo pode usar no lugar de agent/fallback.
roles:
  planner: { agent: claude, fallback: [codex] }
  builder: { agent: codex, fallback: [claude] }
steps:
  - id: plan
    title: Planejar
    role: planner
    spec: Escreva o plano em docs/plan.md.
    acceptance: [test -f docs/plan.md]
  - id: part-a
    title: Parte A
    role: builder
    needs: [plan]
    spec: Implemente a parte A de docs/plan.md.
    # Worktree própria; novas tentativas e agentes reserva continuam nela.
    placement: { host: local, worktree: new-child, name: part-a }
    # Revisão independente; a troca de agente nunca deixa o autor revisar o próprio trabalho.
    reviewAgent: claude
    maxAttempts: 3
    maxRepairs: 2
    acceptance: [npm test]
  - id: part-b
    title: Parte B
    role: builder
    needs: [plan]
    spec: Implemente a parte B de docs/plan.md.
    placement: { host: local, worktree: new-child, name: part-b }
    acceptance: [npm test]
  - id: validate
    title: Validar a mudança inteira
    needs: [part-a, part-b]
    spec: Confira as duas partes com docs/plan.md e rode a suíte completa.
    agent: claude
    fallback: [codex]
    # Um agente que construiu a parte A ou B não pode validar.
    independentOf: [part-a, part-b]
    # Uma pessoa confirma antes de este passo iniciar.
    approval: Iniciar a validação final?
    acceptance: [npm test]
`
}
