# Agent Pipeline · Codex + Claude

**Português** · [Русский](README.ru.md) · [README original (English)](docs/upstream-README.md)

Plugin do [Orca](https://github.com/stablyai/orca) que coordena **Codex** e **Claude Code** num mesmo fluxo de trabalho. Ele é baseado no [Agent Pipeline 0.5.0](https://github.com/Alexander-64/orca-pipeline), de Alexander-64. Tudo roda dentro do Orca: o painel Agent Pipeline, as configurações do plugin e a orquestração nativa (worktrees, terminais, tarefas e decision gates). Nenhum agente coordena a execução, então nenhuma franquia é gasta com coordenação.

> **Situação:** o código foi validado com a suíte de testes do projeto, mas ainda não foi testado com Orca, Codex e Claude reais. Veja [O que foi e o que não foi testado](#o-que-foi-e-o-que-não-foi-testado) antes de usar em trabalho importante.

## O que este plugin acrescenta ao Agent Pipeline

| Recurso | O que faz |
| --- | --- |
| Conta Claude exclusiva | Workers Claude só iniciam com a conta pessoal autorizada, confirmada pelo Orca e pelo próprio Claude Code. Na dúvida, o lançamento é bloqueado; nada é redirecionado. |
| Failover Codex ↔ Claude | Quando um agente atinge o limite de uso, o outro continua na mesma worktree, a partir de um checkpoint. |
| Espera pela quota | Se todos os agentes estão no limite, a etapa espera em vez de falhar e retoma quando há disponibilidade confirmada. |
| Leitura proativa de quota | Usa as leituras de uso que o próprio Orca já faz, com horário de renovação quando o provedor o publica. |
| Retorno ao agente principal | O Codex é o principal por padrão. Quatro políticas definem quando o trabalho volta para ele. |
| Revisão independente | Quem trabalhou num artefato nunca o revisa, mesmo depois de um failover. Sem revisor independente, o Orca pede revisão humana. |
| 8 templates | Failover sequencial, revisão cruzada, revisão inversa, arquiteto → construtor, desenvolvimento paralelo, correção de bug com validação, consenso e workflow personalizado. |

## Requisitos

- Orca **1.4.248** ou mais novo; testado contra o código-fonte da versão 1.4.310.
- Claude Code **2.1.268** ou mais novo. A verificação de identidade usa o campo `configDirectory` do `claude auth status`.
- Codex CLI instalado e logado.
- Shell do terminal do Orca compatível com POSIX: zsh, bash ou sh. Em outros shells, o lançamento do Claude falha fechado.
- Node.js 22.19 ou mais novo, só para desenvolver e rodar os testes.

## Instalação

```sh
orca plugin install MiguelSGJ/orca-pipeline-multi-agent --json
```

O Orca mostra o editor, a versão e os acessos pedidos. Leia a lista e só então aprove com o comando `--approve <fingerprint>` que o Orca imprimir. Se você já usa o Agent Pipeline original, desative-o antes para não ter dois painéis iguais.

Para instalar a partir de uma cópia local:

```sh
git clone https://github.com/MiguelSGJ/orca-pipeline-multi-agent
cd orca-pipeline-multi-agent
npm ci
orca plugin dev load .
```

## Configuração (faça antes do primeiro uso)

### 1. Identifique sua conta pessoal do Claude no Orca

```sh
orca account list --agent claude --json
```

Anote o `id`, o `email` e o `organizationUuid` da sua conta **pessoal**. Se ela ainda não estiver no Orca, adicione com `orca account add --agent claude`.

### 2. Configure o plugin

Abra **Orca → Settings → Plugins → Agent Pipeline** e preencha:

| Configuração | Valor |
| --- | --- |
| Claude identity policy | `Enforce` (padrão; mantenha) |
| Authorised Claude account id | o `id` da conta pessoal |
| Authorised Claude account email | o `email` dela |
| Authorised Claude organization UUID | o `organizationUuid` dela |

Enquanto algum campo estiver vazio, toda etapa com Claude é recusada.

### 3. Recomendações para o Orca

- **Desligue a troca automática de contas do Claude** e deixe a conta pessoal selecionada.
- Se possível, **não mantenha outras contas Claude salvas no Orca**, como uma conta corporativa. Com outra conta visível, o plugin não lê a quota do Claude, para nunca provocar leituras dessa outra conta, e o Claude passa a ser tratado como "quota desconhecida".
- **Remova do perfil do shell** variáveis como `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` e `CLAUDE_CODE_OAUTH_TOKEN`. O plugin já as remove nos terminais que ele cria, mas suas outras sessões ainda as herdam.

## Como usar

1. Abra o painel **Agent Pipeline** no Orca e escolha **Nova execução**.
2. Em **Modelo**, escolha um dos modelos multiagente ou escreva o seu `.pipeline.yaml`.
3. Troque os comandos de aceitação (`npm test`) pelos testes do seu projeto.
4. Em **Iniciar**, revise o plano e clique em **Iniciar execução**.

Durante a execução, o painel mostra:

- **Aguardando cota**, quando uma etapa espera por quota. O botão **Retomar agora** força a retomada com o primeiro agente que não esteja comprovadamente sem quota.
- **Trabalhando com o agente substituto**, quando o agente substituto está no lugar do principal. O botão **Voltar ao principal** devolve as próximas etapas ao principal.
- **É preciso decidir**, quando nenhum agente pode revisar de forma independente e você precisa decidir.

O painel abre em português. Para trocar, use o seletor **Idioma / Language** no topo. As instruções enviadas aos agentes são sempre em português; os textos que você escreve no YAML não são traduzidos.

### Como um passo é revisado

1. O agente autor termina e o passo é marcado como concluído.
2. O revisor recebe a tarefa e precisa devolver um JSON com `SHIP`, `FIX-FIRST` ou `BLOCKED`. O plugin procura esse JSON no relatório final e, se não achar, espera até 90 segundos pela última mensagem do revisor. Um JSON em que só faltou a última chave também é lido.
3. Com `SHIP`, o próximo passo é liberado. Com `FIX-FIRST`, o plugin cria um passo de correção e pede uma nova revisão; o próximo passo só começa depois da aprovação. Com `BLOCKED`, a execução para.
4. Se o JSON não vier, o plugin pede uma vez ao mesmo revisor que entregue só o veredito, sem refazer a revisão. Se faltar de novo, a execução para e você pode clicar em **Repetir execução**. Uma aprovação escrita em texto comum nunca vale como veredito.

### Pedir ajustes depois de conferir

Quando uma execução termina, o painel mostra **Pedir ajustes** em **3. Iniciar**. Na aba **Resultados** há um botão que leva até lá:

1. Escreva o que precisa mudar. O texto fica salvo até os ajustes iniciarem.
2. Escolha o agente e, se quiser, um revisor. Sem revisão gasta menos tokens.
3. Confira os comandos em **Verificações a rodar**. O padrão são os do último passo que alterou o projeto.
4. Clique em **Iniciar ajustes**. O plugin cria uma execução curta, `<nome>-ajustes-1`, no mesmo workspace, sem refazer os passos concluídos.

Você pode pedir quantas rodadas quiser. O plugin recusa o pedido se outra execução estiver usando o mesmo workspace. Com **Fazer commit neste workspace** ligado, o agente faz o commit, mas nunca o push nem o merge. Se a execução trabalhou direto na pasta do projeto, essa opção começa desligada.

### Levar o resultado para a main

Cada execução nova cria o workspace a partir da branch do checkout principal (normalmente `main`). Por isso, o resultado aprovado de uma execução precisa chegar lá antes da próxima começar. Em uma execução concluída em workspace separado, o painel mostra **Levar para main** em **3. Iniciar**:

1. Clique em **Conferir o que vai para main**. O painel lista os commits novos da branch do workspace e as alterações ainda sem commit.
2. Se houver alterações sem commit (por exemplo, a aprovação registrada no `ESTADO.json`), confira a mensagem sugerida para o commit.
3. Clique em **Levar para main**. O plugin faz o commit pendente no workspace e o merge da branch na `main`, sem push e sem rebase. As pastas `.agent-pipeline` e `.orca` nunca entram no commit.

O plugin recusa se a `main` tiver alterações sem commit, se não houver nada novo ou se outra execução estiver usando o workspace. Em caso de conflito, o merge é desfeito e nada muda.

Em projetos da skill planejamento-de-sistemas (`ESTADO.json` e `docs/especificacao/plano.json`), cenários chamados `sNN-sprint` seguem duas regras a mais: só vão para a `main` com a sprint aprovada no `ESTADO.json`, e só iniciam com a sprint anterior do plano já aprovada na `main`.

No painel, quem roda os comandos de `acceptance` é o próprio agente, que informa o código de saída. O plugin não executa esses comandos por conta própria; no modo terminal, sim.

Quem libera cada passo é o plugin, e não o Orca: as tarefas são criadas no Orca sem dependências entre si.

### Modelos

| Modelo | Estratégia |
| --- | --- |
| Troca automática no limite | Codex trabalha; o Claude assume no limite; espera pela quota; volta ao Codex na próxima etapa. |
| Revisão cruzada | Codex implementa, Claude revisa e o Codex corrige (até 2 rodadas). |
| Revisão inversa | Claude implementa, Codex revisa e o Claude corrige. |
| Arquiteto → construtor | Claude projeta (arquitetura, contratos e plano), Codex implementa, revisão independente do código e checagem de aderência ao projeto. |
| Desenvolvimento paralelo | Contrato compartilhado, depois backend (Codex) e frontend (Claude) em worktrees separadas, e por fim integração com testes. Nunca faz merge na branch principal. |
| Correção de erro → validação | Codex reproduz e corrige; o Claude valida a causa raiz, o teste de regressão e os efeitos colaterais. |
| Consenso | Codex e Claude escrevem propostas independentes, que são comparadas por critérios objetivos; você confirma a decisão. |
| Fluxo personalizado | Modelo comentado com todas as opções combinadas. |

### Opções novas do `.pipeline.yaml`

```yaml
agentPriority: [codex, claude]   # ordem de preferência dos agentes de cada etapa
returnPolicy: next-step          # next-step | after-workflow | stay | manual
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }   # esperar em vez de falhar
steps:
  - id: validar
    independentOf: [implementar] # o agente não pode ter trabalhado nessas etapas
```

| `returnPolicy` | Comportamento |
| --- | --- |
| `next-step` | Volta ao principal na próxima etapa ou tentativa, assim que ele estiver disponível (padrão). |
| `after-workflow` | O substituto fica até o fim desta execução. |
| `stay` | O substituto continua nas execuções seguintes até você clicar em **Voltar ao principal**. |
| `manual` | O substituto fica nesta execução até você clicar em **Voltar ao principal**. |

Nenhum agente é interrompido no meio de uma alteração: a ordem vale só para o próximo início.

O guia completo, com a classificação de limites e o comportamento com o Orca fechado, está em [docs/multi-agent-workflows.md](docs/multi-agent-workflows.md).

## Segurança da conta Claude

- O plugin nunca lê arquivos de credenciais nem o Keychain. Ele usa o registro de contas do Orca e o `claude auth status`.
- Sessões do Claude que você abre manualmente no Orca não são afetadas nem redirecionadas.
- Etapas Claude em hosts remotos ou pareados são recusadas.
- Se o registro da conta mudar, ou se o terminal do worker for reiniciado, o worker é parado e a etapa falha. Nunca há troca automática para outra conta.
- **Risco residual:** se o login pessoal expirar no meio de uma sessão longa, o Claude Code pode passar a usar outra credencial salva na máquina, como um perfil `ant auth login` ativo. Não mantenha perfis de outra organização na máquina.

## O que foi e o que não foi testado

| Testado (simulação) | Ainda não testado com o Orca e os agentes reais |
| --- | --- |
| Suíte do plugin com o runner do `orca plugin test`: 336 testes passando | Se o Orca reconhece o terminal protegido como agente Claude |
| `test:terminal`: 145 testes. Com a máquina ocupada, alguns estouram o prazo; rode em série com `node --import tsx --test --test-concurrency=1 packages/**/*.spec.ts` | `orca terminal create --command` executado no shell de login com a função `claude` do Orca |
| Verificação de identidade executada em `bash` e `sh` reais, com um `claude` simulado | Registro de revisão humana via `task-update --status completed` |
| Templates com o parser real, o ensaio de ramos e o seletor do painel | Mensagens de limite exatas das versões atuais do Codex e do Claude |

Antes de usar, rode na sua máquina:

```sh
npm ci
orca plugin types . --json
npx tsc -p .
orca plugin test . --json
npm run test:terminal
orca plugin validate . --json
orca plugin check . --json
```

## Desenvolvimento

O código segue a arquitetura do projeto original: o motor fica em `packages/core` e o plugin em `src`. Os módulos novos são:

| Módulo | Função |
| --- | --- |
| `packages/core/account-policy.ts` | Identidade do Claude e o comando protegido de lançamento |
| `packages/core/quota-wait.ts` | Espera pela quota e orçamento de tentativas |
| `packages/core/provider-usage.ts` | Leituras de uso do Orca |
| `packages/core/agent-priority.ts` | Prioridade e políticas de retorno |
| `packages/core/review-independence.ts` | Contribuidores e revisão independente |
| `src/workflow-templates.ts` | Os 8 templates |

O registro técnico (decisões, resultados e pendências) está em [docs/multi-agent-implementation-log.md](docs/multi-agent-implementation-log.md).

## Créditos e licença

Baseado no [Agent Pipeline](https://github.com/Alexander-64/orca-pipeline), © 2026 Alexander-64, sob licença MIT. Este projeto mantém a mesma [licença MIT](LICENSE). Não é afiliado a Anthropic, OpenAI nem Stably (Orca).
