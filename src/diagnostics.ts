import { translate, type Language } from './i18n'

// [Russian, English, Portuguese]. The coordinator stores its messages in Portuguese. Saved
// runs and older hosts can still hold the Russian or English text, so each form is matched
// at the display boundary. Unknown errors and technical details keep their original text.
const formats: [string, string, string][] = [
  ["agentPreferences.{0}: effort требует model", "agentPreferences.{0}: select a model before setting effort", "agentPreferences.{0}: escolha um modelo antes de definir o esforço"],
  ["{0}: ожидается объект", "{0}: expected an object", "{0}: era esperado um objeto"],
  ["{0}: нужна непустая строка", "{0}: enter a non-empty string", "{0}: preencha com um texto não vazio"],
  ["{0}: ожидается список строк", "{0}: expected a list of strings", "{0}: era esperada uma lista de textos"],
  ["{0}: допустимо от 1 до 16", "{0}: use a value from 1 to 16", "{0}: use um valor de 1 a 16"],
  ["steps[{0}].{1}: используйте version: 2 и декларативное when; approval остаётся ручным подтверждением", "steps[{0}].{1}: use version 2 and a when condition. Approval is a manual decision.", "steps[{0}].{1}: use version: 2 e uma condição when; a aprovação continua sendo uma decisão manual"],
  ["steps[{0}].id: используйте строчные буквы, цифры и дефис", "steps[{0}].id: use lowercase letters, digits and hyphens", "steps[{0}].id: use letras minúsculas, números e hífen"],
  ["steps[{0}]: для remote нужен exact workspace selector или new-top-level", "steps[{0}]: remote execution requires an exact workspace selector or new-top-level", "steps[{0}]: a execução remota exige um seletor exato de workspace ou new-top-level"],
  ["steps[{0}]: для нового remote worktree нужен placement.repo", "steps[{0}]: a new remote worktree requires placement.repo", "steps[{0}]: uma nova worktree remota exige placement.repo"],
  ["steps[{0}].maxAttempts: допустимо от 1 до 3", "steps[{0}].maxAttempts: use a value from 1 to 3", "steps[{0}].maxAttempts: use um valor de 1 a 3"],
  ["steps[{0}].maxRepairs: допустимо от 0 до 2", "steps[{0}].maxRepairs: use a value from 0 to 2", "steps[{0}].maxRepairs: use um valor de 0 a 2"],
  ["steps[{0}].acceptance: нужна хотя бы одна проверка", "steps[{0}].acceptance: add at least one check", "steps[{0}].acceptance: adicione pelo menos uma verificação"],
  ["steps[{0}].placement.setup: run, skip или inherit", "steps[{0}].placement.setup: use run, skip or inherit", "steps[{0}].placement.setup: use run, skip ou inherit"],
  ["steps[{0}]: неизвестная роль {1}", "steps[{0}]: unknown role {1}", "steps[{0}]: papel desconhecido {1}"],
  ["steps.{0}: reviewAgent должен отличаться от исполнителя", "steps.{0}: select a different agent for review", "steps.{0}: escolha um agente revisor diferente do executor"],
  ["steps.{0}: {1} уже существует", "steps.{0}: {1} already exists", "steps.{0}: {1} já existe"],
  ["steps: максимум 100 шагов с Evidence Gates", "steps: up to 100 steps including evidence gates", "steps: no máximo 100 passos, contando as revisões"],
  ["scenario.version: поддерживаются версии 1 и 2", "scenario.version: supported versions are 1 and 2", "scenario.version: as versões aceitas são 1 e 2"],
  ["steps: нужен хотя бы один шаг", "steps: add at least one step", "steps: adicione pelo menos um passo"],
  ["steps: максимум 50 шагов", "steps: up to 50 steps allowed", "steps: no máximo 50 passos"],
  ["steps: повторяющийся id {0}", "steps: duplicate ID {0}", "steps: id repetido {0}"],
  ["steps.{0}: агент не должен повторяться в fallback", "steps.{0}: remove the duplicate fallback agent", "steps.{0}: o agente não pode se repetir no fallback"],
  ["steps.{0}: неизвестная зависимость {1}", "steps.{0}: unknown dependency {1}", "steps.{0}: dependência desconhecida {1}"],
  ["steps.{0}: шаг зависит от себя", "steps.{0}: a step cannot depend on itself", "steps.{0}: um passo não pode depender dele mesmo"],
  ["steps.{0}: effort требует model", "steps.{0}: select a model before setting effort", "steps.{0}: escolha um modelo antes de definir o esforço"],
  ["steps: цикл зависимостей через {0}", "steps: dependency cycle through {0}", "steps: ciclo de dependências passando por {0}"],
  ["quotaThreshold: допустимо от 1 до 100", "quotaThreshold: use a value from 1 to 100", "quotaThreshold: use um valor de 1 a 100"],
  ["pullRequest.mergeApproval обязателен при merge", "pullRequest.mergeApproval is required to merge", "pullRequest.mergeApproval é obrigatório para fazer merge"],
  ["layout.{0}: координаты от 0 до 20000", "layout.{0}: coordinates must be between 0 and 20000", "layout.{0}: as coordenadas devem ficar entre 0 e 20000"],
  ["Укажите true или false", "Enter true or false", "Informe true ou false"],
  ["Укажите конечное число", "Enter a finite number", "Informe um número finito"],
  ["Цикл или неизвестная зависимость", "Cycle or unknown dependency", "Ciclo ou dependência desconhecida"],
  ["Неизвестный шаг: {0}", "Unknown step: {0}", "Passo desconhecido: {0}"],
  ["Неизвестный шаг связи", "Unknown step in this connection", "Passo desconhecido nesta conexão"],
  ["Интеграция Beads выключена. Задачи pipeline доступны без неё.", "Beads is disabled. Built-in pipeline tasks are available.", "O Beads está desligado. As tarefas do pipeline funcionam sem ele."],
  ["Workspace не найден", "Workspace not found", "Workspace não encontrado"],
  ["Редактор планов пока открывает локальные проекты", "The plan editor currently opens local projects", "Por enquanto o editor de planos só abre projetos locais"],
  ["Выберите проект", "Choose a project", "Escolha um projeto"],
  ["Откройте редактор из проекта в Agent Pipeline", "Open the editor from a project in Agent Pipeline", "Abra o editor a partir de um projeto no Agent Pipeline"],
  ["Опишите задачу для planner", "Describe the task for the planner", "Descreva a tarefa para o planejador"],
  ["У этого старого плана нет отдельного документа. Откройте текущий сценарий кнопкой редактора.", "This older plan has no separate document. Use Open editor in a tab to open the current scenario.", "Este plano antigo não tem documento próprio. Use o botão de abrir o editor em uma aba para ver o cenário atual."],
  ["Выберите доступный workspace", "Choose an available workspace", "Escolha um workspace disponível"],
  ["В заданиях разрешена работа только в {0}. Выберите «Работать в указанной папке» или измените ограничения перед созданием отдельного workspace.", "The instructions restrict work to {0}. Choose Use the required folder or edit the instructions before creating a separate workspace.", "As instruções só permitem trabalhar em {0}. Escolha “Usar a pasta exigida” ou edite as restrições antes de criar um workspace separado."],
  ["Запуск {0} не найден", "Run {0} not found", "Execução {0} não encontrada"],
  ["Попытка не принадлежит этому запуску", "This attempt belongs to a different run", "Esta tentativa pertence a outra execução"],
  ["Восстановление Pi-контекста доступно для консольных запусков", "Pi context recovery is available for terminal runs", "A recuperação do contexto do Pi só existe para execuções no terminal"],
  ["Сейчас восстанавливается другой прогон. Дождитесь результата.", "Another run is being recovered. Wait for it to finish.", "Outra execução está sendo recuperada. Aguarde o resultado."],
  ["Проверяю журнал запуска и фактических исполнителей.", "Checking the launch journal against active agent sessions.", "Comparando o registro de início com as sessões ativas dos agentes."],
  ["Консольный прогон: {0}.", "Terminal run: {0}.", "Execução no terminal: {0}."],
  ["Прогон уже завершён.", "This run has already finished.", "Esta execução já terminou."],
  ["Прогон отменён. Для нового выполнения создайте новый прогон.", "This run was cancelled. Select New run to start again.", "Esta execução foi cancelada. Crie uma nova execução para começar de novo."],
  ["{0}: {1} выключен; использую резервного {2}.", "{0}: {1} is disabled. Switching to fallback agent {2}.", "{0}: {1} está desativado; usando o agente reserva {2}."],
  ["Прогон продолжен с сохранёнными результатами завершённых шагов.", "Run resumed. Completed step results are saved.", "Execução retomada. Os resultados dos passos concluídos estão salvos."],
  ["Прогон завершён.", "Run completed.", "Execução concluída."],
  ["Опишите, что нужно изменить", "Describe what must change", "Descreva o que precisa mudar"],
  ["Опишите правки не длиннее {0} символов", "Describe the adjustments in up to {0} characters", "Descreva os ajustes em até {0} caracteres"],
  ["Укажите хотя бы одну проверку для правок", "Enter at least one check for the adjustments", "Informe pelo menos uma verificação para os ajustes"],
  ["Правки можно запросить только для прогона, завершённого в этой панели", "Adjustments need a run that finished in this panel", "Só é possível pedir ajustes em uma execução concluída neste painel"],
  ["Workspace этого прогона больше недоступен в Orca", "This run's workspace is no longer available in Orca", "O workspace desta execução não está mais disponível no Orca"],
  ["Правки для этого workspace уже запускаются", "Adjustments for this workspace are already starting", "Os ajustes deste workspace já estão sendo iniciados"],
  ["Этот workspace занят прогоном {0}. Дождитесь завершения или остановите его", "This workspace is in use by {0}. Wait for it to finish or stop it", "Este workspace está em uso pela execução {0}. Espere terminar ou pare essa execução"],
  ["Нужно ваше решение по подтверждению шага.", "This step needs your approval.", "Este passo precisa da sua aprovação."],
  ["Агенту нужен ответ: {0}", "Agent needs a reply: {0}", "O agente precisa de uma resposta: {0}"],
  ["Продолжение требует дополнительных данных. Откройте проблемный шаг.", "Open the affected step to see what is needed to continue.", "Faltam dados para continuar. Abra o passo com problema."],
  ["Переключите активного исполнителя из консоли после подтверждённой остановки", "Switch the active agent from the terminal after its stop is confirmed", "Troque o agente ativo pelo terminal depois que a parada dele for confirmada"],
  ["Дождитесь завершения диагностики прогона.", "Wait for the run diagnosis to finish.", "Aguarde o fim do diagnóstico da execução."],
  ["Команда вернула не JSON: {0}", "Command returned invalid JSON: {0}", "O comando não devolveu um JSON válido: {0}"],
  ["Orca завершила команду с кодом {0}: {1}", "Orca command exited with code {0}: {1}", "O comando do Orca terminou com código {0}: {1}"],
  ["Не удалось восстановить mutation {0}", "Could not recover operation {0}", "Não foi possível recuperar a operação {0}"],
  ["Orca не подтвердила mutation {0}: {1}", "Orca could not confirm operation {0}: {1}", "O Orca não confirmou a operação {0}: {1}"],
  ["Не удалось автоматически сверить операцию {0}: требуется подтверждение её результата.", "Could not reconcile operation {0} automatically. Its outcome needs confirmation.", "Não foi possível conferir a operação {0} automaticamente. O resultado dela precisa ser confirmado."],
  ["Операция {0} не сопоставлена единственной сохранённой задаче.", "Operation {0} could not be matched to one saved task.", "A operação {0} não corresponde a uma única tarefa salva."],
  ["Сохранённая операция не соответствует агенту и рабочей папке шага.", "The saved operation does not match the step’s agent and working folder.", "A operação salva não corresponde ao agente e à pasta de trabalho do passo."],
  ["Orca не вернула полный список исполнителей; восстановление остановлено.", "Orca returned an incomplete agent list. Recovery stopped.", "O Orca devolveu uma lista incompleta de agentes. A recuperação parou."],
  ["Для задачи обнаружены несколько неизвестных исполнителей. Повторный запуск не выполнялся.", "Several unknown workers match this task. Recovery left the task paused.", "Há vários agentes desconhecidos para esta tarefa. Nada foi iniciado de novo."],
  ["Агент найденного исполнителя не соответствует настроенной цепочке шага.", "The worker’s agent does not match the configured agent chain.", "O agente encontrado não faz parte da cadeia configurada no passo."],
  ["Агент найденного исполнителя не соответствует сохранённой операции.", "The worker’s agent does not match the saved launch.", "O agente encontrado não corresponde à operação salva."],
  ["У найденного исполнителя нет подтверждённого Dispatch ID.", "The existing worker has no confirmed dispatch ID.", "O agente encontrado não tem um Dispatch ID confirmado."],
  ["Найденный исполнитель ещё не подтвердил приём задания.", "The existing worker has not confirmed receipt of the task.", "O agente encontrado ainda não confirmou que recebeu a tarefa."],
  ["{0}: найден уже запущенный исполнитель; повтор не создавался.", "{0}: adopted the existing agent session.", "{0}: a sessão de agente que já estava aberta foi reaproveitada."],
  ["{0}: не подтверждено, что задача свободна для запуска.", "{0}: the task has not been confirmed available for launch.", "{0}: não há confirmação de que a tarefa esteja livre para iniciar."],
  ["Исходное окно изменилось или ожидает действия пользователя. Новое окно не создавалось.", "The original session changed or is waiting for user input. Check the existing session.", "A sessão original mudou ou está esperando uma ação sua. Nenhuma sessão nova foi criada."],
  ["{0}: восстановлено исходное окно агента.", "{0}: restored the original agent session.", "{0}: a sessão original do agente foi recuperada."],
  ["{0}: подтверждено, что задание не было запущено.", "{0}: confirmed the task had not started.", "{0}: confirmado que a tarefa não chegou a iniciar."],
  ["Отдельный Pipeline workspace пока доступен для локального Git-проекта. Выберите локальный проект или отключите отдельный workspace.", "A separate Pipeline workspace requires a local Git project. Select a local project or turn off the separate workspace.", "Um workspace separado do Pipeline exige um projeto Git local. Escolha um projeto local ou desligue o workspace separado."],
  ["Нужен Git workspace для создания Pipeline. Для обычной папки отключите отдельный workspace.", "Creating a Pipeline workspace requires Git. For a plain folder, turn off the separate workspace.", "Criar um workspace do Pipeline exige Git. Para uma pasta comum, desligue o workspace separado."],
  ["Orca не вернула созданный workspace; проверьте левое меню перед повторным запуском.", "Orca did not return the created workspace. Check the sidebar before retrying.", "O Orca não devolveu o workspace criado. Confira o menu lateral antes de tentar de novo."],
  ["У шага уже есть незавершённый или непроверенный запуск. Откройте его окно перед повтором.", "This step already has an unfinished or unconfirmed launch. Check its session before retrying.", "Este passo já tem um início não concluído ou não confirmado. Confira a sessão dele antes de tentar de novo."],
  ["Этот запуск создан фоновым агентом Orca. Его вывод доступен в истории попыток; новые локальные запуски открывают видимые окна.", "This run used an Orca background agent. Its output is in the attempt history. New local runs open visible sessions.", "Esta execução usou um agente do Orca em segundo plano. A saída está no histórico de tentativas; novas execuções locais abrem sessões visíveis."],
  ["Orca не вернула Run ID", "Orca did not return a run ID", "O Orca não devolveu o ID da execução"],
  ["Orca не вернула Task ID для {0}", "Orca did not return a task ID for {0}", "O Orca não devolveu o ID da tarefa de {0}"],
  ["Orca не вернула Gate ID для {0}", "Orca did not return a gate ID for {0}", "O Orca não devolveu o ID da aprovação de {0}"],
  ["Remote {0} не готов: {1}", "Remote {0} is unavailable: {1}", "O host remoto {0} não está pronto: {1}"],
  ["Remote {0} не поддерживает model/effort для orchestration", "Remote {0} does not support model or effort selection for orchestration", "O host remoto {0} não aceita escolher modelo ou esforço na orquestração"],
  ["Исходное окно агента изменилось или недоступно. Повторный запуск не отправлен.", "The original agent session changed or is unavailable. Check before retrying.", "A sessão original do agente mudou ou não está disponível. Nada foi enviado de novo."],
  ["Сначала закройте меню в окне агента: {0}", "Close the menu in the agent session first: {0}", "Feche primeiro o menu na sessão do agente: {0}"],
  ["Orca не вернула handle видимого агента; проверьте workspace перед повторной попыткой.", "Orca did not return a visible agent session handle. Check the workspace before retrying.", "O Orca não devolveu a sessão visível do agente. Confira o workspace antes de tentar de novo."],
  ["Orca не вернула Dispatch ID для {0}: {1}", "Orca did not return a dispatch ID for {0}: {1}", "O Orca não devolveu o Dispatch ID de {0}: {1}"],
  ["Выберите открытый вопрос активного агента и введите ответ", "Select a waiting agent question and enter a reply", "Escolha uma pergunta aberta do agente ativo e escreva a resposta"],
  ["Вопрос не принадлежит текущей попытке этого шага", "This question belongs to another attempt", "Esta pergunta não pertence à tentativa atual deste passo"],
  ["Для изменённого ответа нужен новый message ID", "A changed reply needs a new message ID", "Uma resposta alterada precisa de um novo ID de mensagem"],
  ["На этот вопрос уже ответили; новый ответ не отправлен", "This question has already been answered", "Esta pergunta já foi respondida; a nova resposta não foi enviada"],
  ["Запуск консоли не найден в выбранном проекте", "Terminal run not found in the selected project", "A execução do terminal não foi encontrada no projeto selecionado"],
  ["Откройте консоль pipeline в этом проекте для управления запуском. Работа не перезапускалась.", "Open the pipeline terminal in this project to control the existing run.", "Abra o terminal do pipeline neste projeto para controlar a execução. Nada foi reiniciado."],
  ["Ответ консоли не соответствует запуску", "The terminal response belongs to another run", "A resposta do terminal é de outra execução"],
  ["Ответ консоли не соответствует сообщению", "The terminal response belongs to another message", "A resposta do terminal é de outra mensagem"],
  ["Planner не вернул fenced YAML-блок", "The planner returned no fenced YAML block", "O planejador não devolveu um bloco YAML"],
  ["Planner {0} не найден", "Planner {0} not found", "Planejador {0} não encontrado"],
  ["Опишите цель для planner", "Enter a planner objective", "Descreva o objetivo para o planejador"],
  ["acceptance: пустая команда", "acceptance: empty command", "acceptance: comando vazio"],
  ["acceptance: destructive команда запрещена: {0}", "acceptance: destructive command rejected: {0}", "acceptance: comando destrutivo recusado: {0}"],
  ["acceptance: сетевая команда требует отдельного разрешения: {0}", "acceptance: network command requires permission: {0}", "acceptance: comando de rede precisa de permissão: {0}"],
  ["acceptance: команда не разрешена в read-only режиме: {0}", "acceptance: command unavailable in read-only mode: {0}", "acceptance: comando não permitido no modo somente leitura: {0}"],
  ["acceptance: команда отсутствует в allowlist: {0}", "acceptance: command missing from the allowlist: {0}", "acceptance: comando fora da lista permitida: {0}"],
  ["Завершённый или отменённый запуск нельзя продолжить; создайте новый запуск", "A finished or cancelled run cannot be resumed. Start a new run.", "Uma execução concluída ou cancelada não pode ser retomada; crie uma nova execução"],
  ["Дождитесь завершения текущей операции pipeline", "Wait for the current pipeline operation to finish", "Aguarde o fim da operação atual do pipeline"],
  ["Исполнитель завершился: unknown", "The agent stopped for an unknown reason", "O agente terminou por um motivo desconhecido"],
  ["Не удалось упорядочить шаги сценария", "Could not order the scenario steps", "Não foi possível ordenar os passos do cenário"],
  ["Назначение завершено без результата; выберите исполнителя для повтора.", "The assignment ended without a result. Choose an agent to retry.", "O agente terminou sem resultado; escolha um agente para tentar de novo."],
  ["PR client недоступен", "Pull request client is unavailable", "O cliente de pull request não está disponível"],
  ["PR head изменился; merge остановлен", "The PR head changed; merge stopped", "O commit do PR mudou; o merge foi interrompido"],
  ["Пользователь отклонил запуск шага", "The user rejected this step", "O início do passo foi rejeitado por você"],
  ["Для шага {0} нет approval gate", "Step {0} has no approval gate", "O passo {0} não tem aprovação pendente"],
  ["Запасные агенты исчерпаны", "No fallback agents left", "Não há mais agentes reserva"],
  ["Лимит исчерпан, подходящих запасных агентов нет · {0}", "Usage limit reached and no suitable fallback agent is left · {0}", "Limite de uso atingido e nenhum agente reserva disponível · {0}"],
  ["Лимит исчерпан, подходящих запасных агентов нет", "Usage limit reached and no suitable fallback agent is left", "Limite de uso atingido e nenhum agente reserva disponível"],
  ["Orca Task завершилась с ошибкой до запуска worker", "The Orca task failed before the agent started", "A tarefa do Orca falhou antes de o agente iniciar"],
  ["FIX-FIRST: исправление ожидает продолжения планирования", "FIX-FIRST: the repair waits until scheduling resumes", "FIX-FIRST: a correção espera a execução ser retomada"],
  ["FIX-FIRST: создано исправление", "FIX-FIRST: a repair step was created", "FIX-FIRST: um passo de correção foi criado"],
  ["Evidence Gate: лимит исправлений исчерпан", "Evidence Gate: repair limit reached", "Revisão independente: limite de correções atingido"],
  ["Обновление контекста доступно только ещё не запускавшемуся шагу", "Only a step that has not started can refresh its context", "Só um passo que ainda não iniciou pode atualizar o contexto"],
  ["Этот backend не поддерживает обновление локального контекста", "This backend cannot refresh local context", "Este modo de execução não atualiza o contexto local"],
  ["Укажите шаги и причину исключения", "Enter the steps and the reason for excluding them", "Informe os passos e o motivo da exclusão"],
  ["Сначала остановите планирование pipeline", "Stop pipeline scheduling first", "Pare primeiro a execução do pipeline"],
  ["Шаг {0} завершён успешно или имеет незавершённое исполнение; исключение запрещено", "Step {0} succeeded or is still running and cannot be excluded", "O passo {0} já teve sucesso ou ainda está rodando e não pode ser excluído"],
  ["Оставшийся шаг зависит от исключаемого; сначала исправьте состав исключения", "A remaining step depends on an excluded one. Fix the selection first.", "Um passo restante depende de um excluído; corrija a seleção primeiro"],
  ["Повторять можно только failed pipeline", "Only a failed pipeline can be retried", "Só é possível repetir um pipeline que falhou"],
  ["Для шага {0} не осталось fallback-агентов", "Step {0} has no fallback agents left", "O passo {0} não tem mais agentes reserva"],
  ["Резервный агент не разрешён или предыдущий исполнитель не сверён.", "The fallback agent is not allowed or the previous worker was not reconciled.", "O agente reserva não é permitido ou o agente anterior ainda não foi conferido."],
  ["Некорректный агент", "Invalid agent", "Agente inválido"],
  ["Сменить исполнителя можно у failed шага остановленного pipeline", "Only a failed step of a stopped pipeline can change agents", "Só um passo com falha, em um pipeline parado, pode trocar de agente"],
  ["Сначала остановите работающего исполнителя", "Stop the running agent first", "Pare primeiro o agente em execução"],
  ["Шаг {0} не найден для артефакта", "Step {0} not found for the artifact", "Passo {0} não encontrado para o artefato"],
  ["Шаг {0} не найден", "Step {0} not found", "Passo {0} não encontrado"],
  ["Переключать можно только активный Dispatch", "Only an active dispatch can be switched", "Só é possível trocar o agente de uma tarefa ativa"],
  ["Лимит попыток исчерпан", "Attempt limit reached", "Limite de tentativas atingido"],
  ["Нет агента с подтверждённой доступной квотой", "No agent has confirmed available quota", "Nenhum agente tem cota disponível confirmada"],
  ["{0}: выбран по актуальной квоте (порог {1}%)", "{0}: selected by current quota (threshold {1}%)", "{0}: escolhido pela cota atual (limite {1}%)"],
  ["bd вернул не JSON: {0}", "bd returned invalid JSON: {0}", "O bd não devolveu um JSON válido: {0}"],
  ["bd не вернул ID для {0}", "bd did not return an ID for {0}", "O bd não devolveu o ID de {0}"],
  ["Planner завершился с ошибкой", "The planner failed", "O planejador terminou com erro"],
  ["Проверено: запуск окна не передал задание; Task свободен, неизвестных Dispatch нет.", "Verified: the session never received the task, which is free to start.", "Conferido: a sessão não recebeu a tarefa, que está livre para iniciar."],
  ["steps.{0}: independentOf ссылается на неизвестный шаг {1}", "steps.{0}: independentOf refers to an unknown step {1}", "steps.{0}: independentOf aponta para um passo desconhecido {1}"],
  ["agentPriority: агенты не должны повторяться", "agentPriority: remove duplicate agents", "agentPriority: os agentes não podem se repetir"],
  ["returnPolicy: ожидается {0}", "returnPolicy: expected {0}", "returnPolicy: era esperado {0}"],
  ["{0}: допустимо от 1 до {1}", "{0}: use a value from 1 to {1}", "{0}: use um valor de 1 a {1}"],
  ["Ревьюер завершил работу без версионированного вердикта", "Reviewer did not return a versioned verdict", "O revisor não devolveu um veredito no formato versionado"],
  ["Ревьюер завершил работу без JSON-вердикта (pipelineReview версии 1). Запрашиваю проверку повторно у того же агента", "The reviewer finished without the JSON verdict (pipelineReview version 1). Asking the same agent for the review again", "O revisor terminou sem devolver o veredito em JSON (pipelineReview versão 1). Pedindo a revisão de novo ao mesmo agente"],
  ["Ревьюер дважды завершил работу без JSON-вердикта (pipelineReview версии 1). Прочитайте отчёт попытки и нажмите «Повторить», чтобы запросить новую проверку", "The reviewer finished twice without the JSON verdict (pipelineReview version 1). Read the attempt report and use Retry to ask for another review", "O revisor terminou sem devolver o veredito em JSON (pipelineReview versão 1), duas vezes seguidas. Leia o relatório da tentativa e use Repetir para pedir outra revisão"],
  ["Ревьюер завершил работу без JSON-вердикта (pipelineReview версии 1)", "The reviewer finished without the JSON verdict (pipelineReview version 1)", "O revisor terminou sem devolver o veredito em JSON (pipelineReview versão 1)"],
  ["Агент завершил работу без запрошенного JSON; ожидаю его последнее сообщение", "The agent finished without the requested JSON; waiting for its last message", "O agente terminou sem o JSON pedido no relatório; aguardando a mensagem final dele"],
  ["Вердикт ревьюера: {0}", "Evidence verdict: {0}", "Veredito da revisão: {0}"],
  ["Структурированный результат: {0}", "Structured result: {0}", "Resultado estruturado: {0}"],
  ["Проверки PR не прошли", "PR checks failed", "As verificações do PR falharam"],
  ["Исход запуска неизвестен. Сверьте существующего исполнителя перед продолжением, повтором или отменой.", "Start outcome is unknown. Reconcile the existing worker before resume, retry or cancellation.", "Não dá para saber se o agente iniciou. Confira a sessão existente antes de retomar, repetir ou cancelar."],
  ["Исход запуска или проверки по-прежнему неизвестен; замена не запускалась", "Start or acceptance outcome remains unknown; no replacement was started", "Ainda não dá para saber se o agente ou a verificação iniciou; nada foi iniciado no lugar"],
  ["Сверьте неподтверждённый запуск или проверку перед повтором", "Reconcile the unconfirmed start/acceptance before retrying", "Confira o início ou a verificação não confirmada antes de repetir"],
  ["Сверьте неподтверждённый запуск перед отменой; завершение исполнителя не предполагалось", "Reconcile the unconfirmed start before cancellation; no worker exit was assumed", "Confira o início não confirmado antes de cancelar; não dá para supor que o agente parou"],
  ["Вход {0} ещё не завершён; исполнитель не запускался", "Pipeline input {0} is not settled; no worker was started", "O passo anterior {0} ainda não terminou; nenhum agente foi iniciado"],
  ["Ожидаю подтверждения запуска исполнителя", "Waiting for executor startup receipt", "Aguardando a confirmação de que o agente iniciou"],
  ["Остановлено для защиты аккаунта: {0}", "Stopped for account safety: {0}", "Parado para proteger a conta: {0}"],
  ["Переключение по квоте начнётся после продолжения планирования", "Quota fallback is queued until scheduling resumes", "A troca por limite de cota espera a execução ser retomada"],
  ["Восстановление квоты начнётся после продолжения планирования", "Quota recovery is queued until scheduling resumes", "A volta da cota espera a execução ser retomada"],
  ["Независимого ревьюера нет: над шагом работали {0}. Нужна проверка человеком.", "No independent reviewer: {0} worked on it. A person must review.", "Não há revisor independente: {0} trabalharam neste passo. Uma pessoa precisa revisar."],
  ["Человек отклонил изменение", "Human review rejected the change", "A revisão humana rejeitou a mudança"],
  ["Прогон уже использует основной порядок агентов", "This run is already on its primary agent order", "Esta execução já usa a ordem principal de agentes"],
  ["Этот шаг не ждёт квоту", "This step is not waiting for quota", "Este passo não está esperando cota"],
  ["Дождитесь завершения активных исполнителей или остановите их перед повтором", "Observe or stop the active workers before retrying", "Aguarde ou pare os agentes ativos antes de repetir"],
  ["Настройки агентов можно применить только к остановленному с ошибкой прогону с завершёнными попытками.", "Agent settings can only be applied to a failed run with settled attempts.", "As configurações de agentes só podem ser aplicadas a uma execução com falha e sem tentativas em aberto."],
  ["Черновик может отличаться от прогона только настройками агентов.", "The draft must match the saved run apart from agent settings.", "O rascunho só pode diferir da execução salva nas configurações de agentes."],
  ["Прогон отменён; результаты завершённых исполнителей сохранены", "Run cancelled; completed worker evidence retained", "Execução cancelada; os resultados dos agentes concluídos foram mantidos"],
  ["Использованы все рабочие попытки шага: {0}", "All {0} work attempts of this step were used", "As {0} tentativas deste passo foram usadas"],
  ["Остановлено после {0} попыток, большинство — на лимитах", "Stopped after {0} attempts, most of them at usage limits", "Parado depois de {0} tentativas, a maioria no limite de uso"],
  ["Ожидание {0} минут; разрешённый агент не появился", "Waited {0} minutes; no authorised agent became available", "Espera de {0} minutos; nenhum agente autorizado ficou disponível"],
  ["Для шага не осталось разрешённых агентов", "No authorised agent is left for this step", "Não há mais agente autorizado para este passo"],
  ["Ожидание квоты · {0}", "Waiting for quota · {0}", "Aguardando cota · {0}"],
  ["{0}: продолжено пользователем", "{0}: resumed by the user", "{0}: retomado por você"],
  ["{0}: пауза после временного лимита закончилась", "{0}: temporary rate limit backoff elapsed", "{0}: a pausa do limite temporário terminou"],
  ["{0}: после лимита снова есть квота", "{0}: a usage reading after the limit shows room", "{0}: a leitura de uso mostra cota disponível de novo"],
  ["{0}: наступило объявленное время сброса", "{0}: published reset time passed", "{0}: o horário de renovação da cota já passou"],
  ["Предшественник завершился с ошибкой или пропущен; all_success требует успеха всех", "A predecessor failed or was skipped; all_success requires every predecessor to succeed", "Um passo anterior falhou ou foi pulado; all_success exige sucesso de todos"],
  ["Условие не выполнено: {0}", "Condition evaluated to false: {0}", "A condição não foi atendida: {0}"],
  ["Аккаунт Claude не подтверждён ({0}): {1} Исполнитель не запускался.", "Claude identity not verified ({0}): {1} No worker was started.", "A conta do Claude não foi confirmada ({0}): {1} Nenhum agente foi iniciado."],
  ["Аккаунт Claude больше не подтверждён ({0}): {1}", "Claude identity no longer verified ({0}): {1}", "A conta do Claude deixou de ser confirmada ({0}): {1}"],
  ["Запуск видимого агента не подтверждён; проверьте существующее окно. Второй агент не запускался.", "Visible agent launch receipt is unconfirmed; inspect the existing window. No second agent was launched.", "O início do agente não foi confirmado; confira a janela existente. Nenhum segundo agente foi iniciado."],
  ["Claude не запустился под подтверждённым аккаунтом; терминал оставлен открытым, задание не отправлялось.", "Claude did not start under the verified identity; the guarded terminal was left open for inspection and no task input was sent.", "O Claude não iniciou com a conta confirmada; o terminal ficou aberto para você conferir e a tarefa não foi enviada."],
  ["{0} открыл меню и ждёт вашего ответа ({1}). Ответьте в его окне и нажмите «Разберись и продолжи». Задание ещё не отправлено.", "{0} opened with a menu and is waiting for your reply ({1}). Answer it in the agent session, then use Diagnose and continue. The task has not been sent yet.", "O {0} abriu com um menu na tela e espera a sua resposta ({1}). Responda na sessão dele e depois use Diagnosticar e continuar. A tarefa ainda não foi enviada."],
  ["Подтверждение запуска неизвестно; замена не запускалась", "Native startup receipt remains unknown; no replacement was started", "O início continua sem confirmação; nada foi iniciado no lugar"],
  ["Окно агента закрылось до получения задания", "Native startup failed before task input was accepted", "O agente falhou ao iniciar, antes de receber a tarefa"],
  ["Исполнитель не подтвердил получение задания; запуск не подтверждён", "Native worker has not confirmed task input; startup remains unresolved", "O agente não confirmou que recebeu a tarefa; o início continua sem confirmação"],
  ["Результат ревью должен быть объектом с version 1", "The review verdict must be an object with version 1", "O veredito da revisão precisa ser um objeto com version 1"],
  ["Ревью требует version 1, вердикт SHIP/FIX-FIRST/BLOCKED и от 1 до 12000 символов доказательств", "A review needs version 1, a SHIP/FIX-FIRST/BLOCKED verdict and 1 to 12000 characters of evidence", "A revisão exige version 1, veredito SHIP/FIX-FIRST/BLOCKED e de 1 a 12000 caracteres de evidência"],
  ["Ревьюер вернул разные вердикты в одном ответе; ни один не принят", "The reviewer returned different verdicts in one reply; none was accepted", "O revisor devolveu vereditos diferentes na mesma resposta; nenhum foi aceito"],
  ["Агент вернул разные структурированные результаты в одном ответе; ни один не принят", "The agent returned different structured results in one reply; none was accepted", "O agente devolveu resultados estruturados diferentes na mesma resposta; nenhum foi aceito"],
  ["Структурированный результат должен быть в конверте pipelineResult версии 1", "The structured result must use the pipelineResult version 1 envelope", "O resultado estruturado precisa do envelope pipelineResult versão 1"],
]
const COLUMN: Record<Language, number> = { ru: 0, en: 1, pt: 2 }
const messages = formats.flatMap(row => row.map(original => ({ parts: original.split(/\{\d+\}/), row })))

function fields(input: string, parts: string[]): string[] | undefined {
  if (parts.length === 1) return input === parts[0] ? [] : undefined
  if (!input.startsWith(parts[0]) || !input.endsWith(parts[parts.length - 1])) return undefined
  let offset = parts[0].length
  const values: string[] = []
  for (let index = 1; index < parts.length; index++) {
    const delimiter = parts[index]
    const end = index === parts.length - 1 ? input.length - delimiter.length : input.indexOf(delimiter, offset)
    if (end < offset) return undefined
    values.push(input.slice(offset, end))
    offset = end + delimiter.length
  }
  return values
}

export function diagnosticText(language: Language, raw?: string | null): string {
  if (!raw) return ''
  const prefix = raw.startsWith('Error: ') ? 'Error: ' : ''
  const input = raw.slice(prefix.length)
  for (const { parts, row } of messages) {
    const values = fields(input, parts)
    if (values) return prefix + row[COLUMN[language]].replace(/\{(\d+)\}/g, (_, index) => values[Number(index)])
  }
  return raw
}

// New diagnostics carry an ID and typed data. Legacy journal strings go through diagnosticText.
export type PanelDiagnostic =
  | { id: 'catalog.unsupported'; agent: string }
  | { id: 'attempt.checkFailed'; command: string; exitCode: number | null }

export function renderDiagnostic(language: Language, diagnostic: PanelDiagnostic): string {
  switch (diagnostic.id) {
    case 'catalog.unsupported':
      return translate(language, 'This Orca build cannot supply model choices for {0}. Use the agent default or update Orca.', diagnostic.agent)
    case 'attempt.checkFailed':
      return diagnostic.exitCode === null
        ? translate(language, 'Check did not report an exit code: {0}', diagnostic.command)
        : translate(language, 'Check failed (exit {0}): {1}', diagnostic.exitCode, diagnostic.command)
  }
}
