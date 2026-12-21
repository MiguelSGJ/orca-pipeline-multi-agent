import { summarizeRun } from './types'
import { openRunConsole } from './run-console'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { head, reviewChanges } from '../packages/runtime/worktree-review'
import { createProject, projectCatalog, projectPreview, type ProjectPreview, type CreatedProject, type ProjectCatalog } from '../packages/core/project-creation'
import { isAbsolute, win32 } from 'node:path'
import { projectOptions } from './projects'
import type { OrcaWorkerApi } from 'orca/worker'
import { ArtifactStore } from './artifacts'
import { BeadsClient } from './beads'
import { LatestPerKey } from './run-posts'
import { adjustmentOrigin, adjustmentScenario, isActive, sameWorkspace } from './adjustments'
import { integrate, integrationPreview, previousSprintBlocker } from './integration'
import { OrcaClient } from './cli'
import { parseClaudeIdentityPolicy } from '../packages/core/account-policy'
import type { AgentOverride } from '../packages/core/agent-priority'
import { Coordinator, assertRunVersions } from './coordinator'
import { readModelCatalog } from './model-catalog'
import { discoverAgents } from './agents'
import { Planner } from './planner'
import { metricsForRuns } from './metrics'
import { GhPrClient } from './pr'
import { StorageMutationJournal } from './mutations'
import { listScenarios, openScenario, saveScenario } from './scenarioFiles'
import { parseScenario, workspaceRestrictionConflicts } from './scenario'
import { OrcaUsageReader } from './usage'
import { PairedProjects, paired } from './paired-projects'
import { TerminalRunBridge } from './terminal-bridge'
import { ChunkedJsonStorage } from '../packages/core/chunked-storage'
import type { Bead, Dashboard, PipelineRun, PlannerRun, Scenario, Workspace, RecoveryReport } from './types'

const RUNS_KEY = 'pipeline.runs.v1'
const POST_WINDOW_MS = 250
const AGENT_OVERRIDE_KEY = 'pipeline.agentOverride.v1'
let pollingTimer: ReturnType<typeof setInterval> | undefined
let runPosts: LatestPerKey<PipelineRun> | undefined

async function storedRuns(storage: ChunkedJsonStorage): Promise<PipelineRun[]> {
  const value = await storage.get(RUNS_KEY)
  return Array.isArray(value) ? value as PipelineRun[] : []
}

/** First entry of `git worktree list`: the checkout the other worktrees hang from. */
function primaryWorktree(path: string): string {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: path, encoding: 'utf8', timeout: 30_000 })
  const first = /^worktree (.+)$/m.exec(out)?.[1]
  if (!first) throw new Error('Não encontrei o checkout principal deste repositório')
  return first
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function panelRun(run: PipelineRun, budget = 900_000): PipelineRun {
  if (Buffer.byteLength(JSON.stringify(run)) <= budget) return run
  const view = json(run)
  for (const task of Object.values(view.tasks)) {
    const attempts = [...task.attempts, ...(task.history ?? []).flatMap(revision => revision.attempts)]
    for (const attempt of attempts) {
      for (const key of ['output', 'checkpointPreview'] as const) {
        const value = attempt[key]
        if (value && value.length > 1200) attempt[key] = value.slice(0, 600) + '\n[…]\n' + value.slice(-600)
      }
    }
  }
  return view
}

export default function activate(orca: OrcaWorkerApi): void {
  const storage = new ChunkedJsonStorage(orca.storage)
  let beadsExecutable = 'bd'
  let beadsEnabled = false
  let recoveryWarning: string | undefined
  let affectedRuns: Set<string> | undefined
  const isBlocked = (id?: string) => !!recoveryWarning && (!affectedRuns || !id || affectedRuns.has(id))
  let recovering = true
  // Fail closed until settings are read: an incomplete policy refuses Claude launches.
  let claudeIdentity = parseClaudeIdentityPolicy({})
  const client = new OrcaClient(undefined, undefined, new StorageMutationJournal(orca.storage), { claudeIdentity: () => claudeIdentity })
  const remote = new PairedProjects(client)
  const terminalBridge = new TerminalRunBridge(undefined, undefined, remote)
  const beadsFor = (workspacePath: string) => new BeadsClient(workspacePath, undefined, beadsExecutable)
  const save = async (run: PipelineRun) => {
    const runs = coordinator.list().map((candidate) => candidate.id === run.id ? run : candidate)
    await storage.set(RUNS_KEY, json(runs))
  }
  runPosts?.cancel()
  const posts = new LatestPerKey<PipelineRun>(run => orca.panels.post('run.changed', { run: json(panelRun(run)) }), POST_WINDOW_MS)
  runPosts = posts
  const postRun = (run: PipelineRun) => posts.push(run.id, run)
  const coordinatorDeps: ConstructorParameters<typeof Coordinator>[0] = {
    client,
    // Orca's own usage readings; Codex falls back to `codex app-server` only for the ~/.codex login.
    usage: new OrcaUsageReader((args, timeoutMs) => client.call(args, timeoutMs), () => claudeIdentity),
    artifacts: {
      save: (run, task, attempt) => new ArtifactStore(run.workspacePath).save(run, task, attempt),
      saveState: (run, task) => new ArtifactStore(run.workspacePath).saveState(run, task)
    },
    pr: new GhPrClient(),
    save,
    // Orca refuses workers for a Run whose coordinator terminal was closed.
    coordinatorTerminal: async run => (await orca.host.call('terminal.create', { workspaceId: run.workspaceId, title: `Pipeline: ${run.scenario.name}` })).terminalId,
    // The 'stay' return policy remembers its substitute agent across runs in plugin storage.
    preferences: {
      loadOverride: async () => (await orca.storage.get(AGENT_OVERRIDE_KEY) ?? undefined) as AgentOverride | undefined,
      saveOverride: async value => { if (value) await orca.storage.set(AGENT_OVERRIDE_KEY, json(value)); else await orca.storage.delete(AGENT_OVERRIDE_KEY) }
    },
    notify: (run) => postRun(run),
    log: (text) => orca.log(text)
  }
  const coordinator = new Coordinator(coordinatorDeps)
  let planSave = Promise.resolve()
  const planner = new Planner({ client, notify: (plan) => {
    const snapshot = json(planner.list())
    planSave = planSave.then(() => storage.set('pipeline.plans.v1', snapshot)).catch(error => orca.log(`Plan save: ${message(error)}`))
    if (plan.status === 'done' && plan.outputPath && plan.source) {
      void writeFile(plan.outputPath, `# agent-pipeline-workspace: ${JSON.stringify(plan.workspaceId)}\n${plan.source}`).catch(error => orca.log(`Plan document: ${message(error)}`))
    }
    orca.panels.post('plan.changed', { plan: json(plan) })
  } })

  const startPolling = (intervalMs: number) => {
    if (pollingTimer) clearInterval(pollingTimer)
    pollingTimer = setInterval(() => {
      if (!recovering) for (const run of coordinator.list()) {
        if (isBlocked(run.id)) continue
        if (run.status === 'running' || run.status === 'paused' || run.status === 'failed' && Object.values(run.tasks).some(task => task.attempts.at(-1)?.status === 'running')) void coordinator.tick(run.id).catch(error => orca.log(`Run polling: ${message(error)}`))
      }
      for (const plan of planner.list()) void planner.tick(plan.id)
      void terminalBridge.poll().then(runs => { for (const run of runs) postRun(run) }).catch(error => orca.log(`Terminal pipeline: ${message(error)}`))
    }, Math.max(500, Math.min(60_000, intervalMs)))
    pollingTimer.unref()
  }

  const workspaces = async (workspaceId?: string): Promise<Workspace[]> => {
    await remote.ensureWorkspace(workspaceId)
    const result = await orca.host.call('workspace.list')
    return [...result.workspaces, ...Array.from(remote.projects.values()).flat()].filter((w, i, all) => all.findIndex(other => other.id === w.id) === i)
  }

  // The picker is a preview. Complete history stays in the paged history endpoint.
  // Reserve space for the selected run even if it falls outside the most recent page.
  const dashboard = async (workspaceId?: string, selectedRunId?: string, host?: string): Promise<Dashboard> => {
    const available = await workspaces(workspaceId)
    const selected = available.find((workspace) => workspace.id === workspaceId) ?? available.find(w => host === undefined || (host === 'local' ? !paired(w) : w.hostId === 'runtime:' + host))
    let beads: Bead[] = []
    let beadsError: string | undefined
    if (selected && !paired(selected) && beadsEnabled) {
      try {
        beads = await beadsFor(selected.path).list()
      } catch (error) {
        beadsError = message(error)
      }
    }
    const ownRuns = coordinator.list()
    const discovered = await Promise.allSettled(available.map(workspace => terminalBridge.discover(workspace)))
    const terminalRuns = discovered.flatMap(result => {
      if (result.status === 'fulfilled') return result.value
      orca.log(`Terminal pipeline: ${message(result.reason)}`)
      return []
    })
    if (selectedRunId && ![...ownRuns, ...terminalRuns].some(run => run.id === selectedRunId)) {
      for (const workspace of available.filter(w => !paired(w) || w.id === selected?.id)) {
        const pinned = await terminalBridge.lookup(workspace, selectedRunId)
        if (pinned) { terminalRuns.push(pinned); break }
      }
    }
    const runHistory = [...new Map([...ownRuns, ...terminalRuns].map(run => [run.id, run])).values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const visibleRuns = runHistory.filter(run => !selected || run.workspaceId === selected.id || run.sourceWorkspaceId === selected.id)
    const agents = await discoverAgents(() => orca.host.call('agents.list'), () => client.call(['account', 'list'], 5000))
    const [projects, repos] = await Promise.all([client.call(['project', 'list']).catch(() => ({})), client.call(['repo', 'list']).catch(() => ({}))])
    const hosts = await remote.hosts().catch(() => [])
    const base = { hosts, ...readModelCatalog(), projects: projectOptions(projects, repos, available), agents,
      plans: planner.list().filter(plan => !plan.workspaceId || plan.workspaceId === selected?.id),
      beads, beadsError, beadsEnabled, recoveryWarning: selected && paired(selected) ? undefined : recoveryWarning, recoveryRunIds: affectedRuns ? [...affectedRuns] : undefined,
      workspaces: available, metrics: metricsForRuns(visibleRuns) }
    const visibleIds = new Set(visibleRuns.map(run => run.id))
    const preferred = runHistory.find(run => run.id === selectedRunId) ?? visibleRuns[0]
    const included = new Map<string, PipelineRun>()
    let availableBytes = 950_000 - Buffer.byteLength(JSON.stringify(base))
    for (const run of [...(preferred ? [preferred] : []), ...runHistory]) {
      if (included.has(run.id)) continue
      const copies = visibleIds.has(run.id) ? 2 : 1
      const view = run === preferred ? panelRun(run, Math.floor(availableBytes / copies)) : run
      const size = Buffer.byteLength(JSON.stringify(view)) * copies + 4
      if (size > availableBytes) continue
      included.set(run.id, view)
      availableBytes -= size
    }
    return json({ ...base, runs: visibleRuns.filter(run => included.has(run.id)).map(run => included.get(run.id)!),
      runHistory: runHistory.filter(run => included.has(run.id)).map(run => included.get(run.id)!) })
  }

  async function hostWorkspace(host: string) {
    const rows = await remote.select(host)
    if (!rows.length) throw new Error('Add an existing folder on this host to open its first project terminal.')
    return rows[0]
  }
  async function registerProject(host: string, created: CreatedProject) {
    if (!isAbsolute(created.path) && !win32.isAbsolute(created.path)) throw new Error('Enter an absolute path on the selected host.')
    if (!['git','folder'].includes(created.kind)) throw new Error('Unknown project kind')
    const list = async () => host === 'local'
      ? (await workspaces()).filter(workspace => !workspace.hostId || workspace.hostId === 'local')
      : remote.select(host)
    const existing = (await list()).find(workspace => workspace.path === created.path)
    if (existing) return { workspace: existing }
    const result = await client.call(['repo', 'add', '--environment', host, '--kind', created.kind, '--path', created.path])
    const path = (result.repo as {path?: string} | undefined)?.path ?? created.path
    const workspace = (await list()).find(candidate => candidate.path === path)
    if (!workspace) throw new Error('Project registered. Refresh the project list on this host.')
    return {workspace}
  }
  orca.panels.handle('projects.preview', async ({host,template,choice,sdd}) => host === 'local'
    ? projectPreview(template,choice,undefined,sdd)
    : remote.call<ProjectPreview>(await hostWorkspace(host),{op:'project-preview',template,choice,sdd}))
  orca.panels.handle('sdd.issue', async ({query}) => {
    const text = query.trim()
    let url: URL | undefined
    const match = /^[A-Z][A-Z0-9]+-\d+$/i.test(text) ? text : (() => {
      try { url = new URL(text) } catch { return undefined }
      if (url.protocol !== 'https:' || url.username || url.password) return undefined
      return url.pathname.match(/\/browse\/([A-Z][A-Z0-9]+-\d+)\/?$/i)?.[1]
    })()
    if (!match) throw new Error('Enter a Jira issue key or a link from a connected Jira site.')
    const key = match.toUpperCase()
    const {sites} = await client.call(['jira','connection','--environment','local'],10_000)
    const connections: {id:string; siteUrl:string}[] = Array.isArray(sites) ? sites : []
    const site = url ? connections.find(connection => {
      const base = new URL(connection.siteUrl)
      return url!.origin === base.origin && url!.pathname.startsWith(base.pathname.replace(/\/$/,'') + '/browse/')
    }) : connections.length === 1 ? connections[0] : undefined
    if (!site) throw new Error('Use a full link from a Jira site connected in Orca.')
    const issue = await client.call(['jira','issue',key,'--site',site.id,'--environment','local'],15_000)
    if (issue.key !== key || typeof issue.title !== 'string' || !issue.title.trim()) throw new Error('Jira returned an incomplete issue.')
    const description = typeof issue.description === 'string' ? issue.description : ''
    if (description.length > 12_000) throw new Error('This Jira description is too long. Enter the task and acceptance criteria in the SDD form.')
    return {task:{title:issue.title,description,url:site.siteUrl.replace(/\/$/,'') + '/browse/' + key}}
  })
  orca.panels.handle('projects.catalog', async ({host}) => {
    const catalog = host === 'local' ? await projectCatalog() : await remote.call<ProjectCatalog>(await hostWorkspace(host),{op:'project-catalog'})
    const rows = host === 'local' ? (await workspaces()).filter(w => !paired(w)) : remote.projects.get(host) ?? []
    const ids = new Map(rows.map(w => [w.path,w.id]))
    for (const item of catalog.templates) {
      if (item.profile?.recentRuns) item.profile.recentRuns = item.profile.recentRuns.flatMap(run => {
        const workspaceId = ids.get(run.workspaceId)
        return workspaceId ? [{...run,workspaceId}] : []
      })
    }
    return catalog
  })
  orca.panels.handle('projects.create', async ({host,project}) => {
    const created = host === 'local' ? await createProject(project) : await remote.call<CreatedProject>(await hostWorkspace(host), {op:'create-project', input:project})
    return registerProject(host, created)
  })
  orca.panels.handle('projects.register', async ({host,path,kind}) => {
    if (host !== 'local' && !(await remote.hosts()).some(h => h.id === host)) throw new Error('Choose an available paired host')
    return registerProject(host, {path,kind})
  })
  orca.panels.handle('hosts.projects', async ({ id }) => ({ workspaces: await remote.select(id) }))
  orca.panels.handle('dashboard.get', async ({ workspaceId, selectedRunId, host }) => {
    await initialize(true)
    const target = workspaceId?.match(/^runtime:([^/]+)\//)?.[1] ?? host
    if (target && target !== 'local' && !remote.projects.has(target)) await remote.select(target)
    return dashboard(workspaceId, selectedRunId, target)
  })
  orca.panels.handle('history.list', async query => {
    await initialize(true)
    const limit = 25
    let allowed: Set<string> | undefined
    if (query.projectId) {
      const host = query.host
      if (!host) throw new Error('Choose a project host')
      const catalog = host === 'local' ? await projectCatalog() : await remote.call<ProjectCatalog>(await hostWorkspace(host), {op:'project-catalog'})
      const profile = catalog.templates.find(item => item.id === query.projectId)?.profile
      if (!profile) throw new Error('Unknown SDD project')
      const paths = new Set(profile.historyPaths)
      allowed = new Set((await workspaces()).filter(w => (host === 'local' ? !paired(w) : w.hostId === 'runtime:' + host)
        && paths.has(w.path)).map(w => w.id))
    }
    const own = coordinator.list().map(summarizeRun)
      .filter(run => (!allowed || allowed.has(run.workspaceId)) && (!query.workspaceId || run.workspaceId === query.workspaceId) && (!query.status || run.status === query.status)
        && (!query.search || (run.name + ' ' + run.id).toLowerCase().includes(query.search.toLowerCase()))
        && (!query.before || run.createdAt < query.before.createdAt || run.createdAt === query.before.createdAt && run.id < query.before.id))
    const projects = (await workspaces(query.workspaceId)).filter(workspace => allowed ? allowed.has(workspace.id) : query.workspaceId ? workspace.id === query.workspaceId : !paired(workspace))
    const pages = await Promise.all(projects.map(workspace => terminalBridge.page(workspace, query, limit + 1)))
    const unique = [...new Map([...pages.flat(), ...own].map(row => [row.id, row])).values()]
    unique.sort((a,b) => a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1)
    return { rows: unique.slice(0, limit), more: unique.length > limit }
  })
  async function historyRun(workspaceId: string, id: string) {
    await initialize(true)
    const own = coordinator.list().find(run => run.id === id && (run.sourceWorkspaceId ?? run.workspaceId) === workspaceId)
    const workspace = (await workspaces(workspaceId)).find(item => item.id === workspaceId)
    const run = own ?? (workspace && await terminalBridge.lookup(workspace, id))
    if (!run) throw new Error('Run no longer available in this project')
    return run
  }
  orca.panels.handle('history.open', async ({ workspaceId, id }) => ({ run: json(panelRun(await historyRun(workspaceId, id))) }))
  orca.panels.handle('history.summary', async ({ workspaceId, id }) => summarizeRun(await historyRun(workspaceId, id)))
  async function fileWorkspace(id: string): Promise<Workspace> {
    const workspace = (await workspaces(id)).find(item => item.id === id)
    if (!workspace) throw new Error('Select an available workspace.')
    return workspace
  }

  orca.panels.handle('scenario.files', async ({ workspaceId }) => {
    const workspace = await fileWorkspace(workspaceId)
    return {names: paired(workspace) ? await remote.call<string[]>(workspace,{op:'files'}) : await listScenarios(workspace)}
  })
  orca.panels.handle('scenario.open', async ({ workspaceId, name }) => {
    const workspace = await fileWorkspace(workspaceId)
    return {source: paired(workspace) ? await remote.call<string>(workspace,{op:'open',name}) : await openScenario(workspace,name)}
  })
  orca.panels.handle('scenario.save', async ({ workspaceId, name, source, previous }) => {
    const workspace = await fileWorkspace(workspaceId)
    if (paired(workspace)) await remote.call(workspace,{op:'save',name,source,previous})
    else await saveScenario(workspace,name,source,previous)
    return {saved:true}
  })
  orca.panels.handle('scenario.validate', async ({ source }) => json({ scenario: parseScenario(source) }))
  orca.panels.handle('beads.action', async ({ workspaceId, id, action }) => {
    await initialize()
    if (!beadsEnabled) throw new Error('O Beads está desligado. As tarefas do pipeline funcionam sem ele.')
    const workspace = (await workspaces(workspaceId)).find((candidate) => candidate.id === workspaceId)
    if (!workspace) throw new Error('Workspace não encontrado')
    const beads = beadsFor(workspace.path)
    if (action === 'claim') await beads.claim(id)
    else if (action === 'close') await beads.close(id, 'Fechada pelo Agent Pipeline')
    else await beads.reopen(id)
    return dashboard(workspaceId)
  })

  orca.panels.handle('plan.list', async ({ workspaceId }) => {
    await initialize(true)
    return json({ plans: planner.list().filter(plan => !workspaceId || plan.workspaceId === workspaceId) })
  })
  const openEditor = async (workspace: Workspace, source: string) => {
    if (workspace.hostId && workspace.hostId !== 'local') throw new Error('Por enquanto o editor de planos só abre projetos locais')
    const directory = join(workspace.path, '.agent-pipeline', 'plans')
    await mkdir(directory, { recursive: true })
    const path = join(directory, `${randomUUID()}.pipeline.yaml`)
    await writeFile(path, `# agent-pipeline-workspace: ${JSON.stringify(workspace.id)}\n${source}`, { flag: 'wx' })
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    await orca.host.call('editor.open', { workspaceId: workspace.id, path: relative(workspace.path, path) })
    return path
  }
  orca.panels.handle('editor.open', async ({ workspaceId, source }) => {
    const workspace = (await workspaces(workspaceId)).find(item => item.id === workspaceId)
    if (!workspace) throw new Error('Escolha um projeto')
    parseScenario(source)
    return { path: await openEditor(workspace, source) }
  })
  orca.panels.handle('editor.publish', async ({ source, workspaceId }) => {
    parseScenario(source)
    if (!workspaceId || !(await workspaces(workspaceId)).some(item => item.id === workspaceId)) throw new Error('Abra o editor a partir de um projeto no Agent Pipeline')
    orca.panels.post('scenario.changed', { source, workspaceId })
    return { ok: true as const }
  })
  orca.panels.handle('plan.start', async ({ workspaceId, objective, agent, model, effort }) => {
    await initialize()
    if (!objective.trim()) throw new Error('Descreva a tarefa para o planejador')
    const workspace = (await workspaces(workspaceId)).find((candidate) => candidate.id === workspaceId)
    if (!workspace) throw new Error('Escolha um projeto')
    const outputPath = await openEditor(workspace, '# O planejador está montando o cenário. O YAML aparece aqui quando ele terminar.\n')
    const { terminalId } = await orca.host.call('terminal.create', { workspaceId, title: 'Pipeline planner' })
    const plan = await planner.start(workspace, terminalId, objective, agent, { outputPath, model, effort })
    await orca.host.call('workspace.open', { workspaceId }).catch(error => orca.log(`Open planner workspace: ${message(error)}`))
    await client.openWorker(plan.dispatchId).catch(error => orca.log(`Focus planner: ${message(error)}`))
    return json({ plan })
  })
  orca.panels.handle('plan.open', async ({ id }) => {
    await initialize(true)
    const plan = planner.get(id)
    const workspace = (await workspaces(plan.workspaceId)).find(item => item.id === plan.workspaceId)
    if (!workspace || !plan.outputPath) throw new Error('Este plano antigo não tem documento próprio. Use o botão de abrir o editor em uma aba para ver o cenário atual.')
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    await orca.host.call('editor.open', { workspaceId: workspace.id, path: relative(workspace.path, plan.outputPath) })
    return { opened: true as const }
  })
  orca.panels.handle('plan.get', async ({ id }) => {
    await planner.tick(id)
    return json({ plan: planner.get(id) })
  })

  orca.panels.handle('run.start-local', async ({ workspaceId, source, requestId }) => {
    const workspace = (await workspaces(workspaceId)).find(candidate => candidate.id === workspaceId)
    if (!workspace) throw new Error('Choose an available workspace.')
    parseScenario(source)
    return json({ run: await terminalBridge.start(workspace, source, requestId) })
  })

  async function launch(workspace: Workspace, scenario: Scenario, options: Pick<PipelineRun, 'sourceWorkspaceId' | 'reviewBase' | 'followUp'>): Promise<PipelineRun> {
    const { terminalId } = await orca.host.call('terminal.create', {
      workspaceId: workspace.id,
      title: `Pipeline: ${scenario.name}`
    })
    const run = await coordinator.start(workspace, terminalId, scenario, { visibleWorkers: true, ...options })
    await orca.host.call('workspace.open', { workspaceId: workspace.id }).catch(error => orca.log(`Open workspace: ${message(error)}`))
    return run
  }
  orca.panels.handle('run.start', async ({ workspaceId, source, separateWorkspace }) => {
    await initialize()
    const scenario = parseScenario(source)
    const sourceWorkspace = (await workspaces(workspaceId)).find((candidate) => candidate.id === workspaceId)
    if (!sourceWorkspace) throw new Error('Escolha um workspace disponível')
    if (paired(sourceWorkspace)) throw new Error('Use the project executors on the selected host.')
    // The new workspace is cut from this checkout: the previous sprint must already be approved here.
    const sprintBlocker = previousSprintBlocker(sourceWorkspace.path, scenario.name)
    if (sprintBlocker) throw new Error(sprintBlocker)
    if (separateWorkspace && workspaceRestrictionConflicts(scenario, sourceWorkspace.path).length) throw new Error(`As instruções só permitem trabalhar em ${sourceWorkspace.path}. Escolha “Usar a pasta exigida” ou edite as restrições antes de criar um workspace separado.`)
    const workspace = separateWorkspace ? await client.createPipelineWorkspace(sourceWorkspace, scenario.name) : sourceWorkspace
    const reviewBase = separateWorkspace ? head(workspace.path) : undefined
    return json({ run: await launch(workspace, scenario, { sourceWorkspaceId: sourceWorkspace.id, reviewBase }) })
  })
  const adjusting = new Set<string>()
  orca.panels.handle('run.adjust', async ({ id, ...request }) => {
    await initialize(false, id)
    const run = coordinator.list().find(item => item.id === id)
    if (!run || run.status !== 'done') throw new Error('Só é possível pedir ajustes em uma execução concluída neste painel')
    const found = (await workspaces()).find(item => !paired(item) && sameWorkspace(run, item))
    if (!found) throw new Error('O workspace desta execução não está mais disponível no Orca')
    // The run keeps its own id for the folder, so the history stays grouped.
    const workspace = { ...found, id: run.workspaceId }
    if (adjusting.has(workspace.id)) throw new Error('Os ajustes deste workspace já estão sendo iniciados')
    adjusting.add(workspace.id)
    try {
      const others = await terminalBridge.discover(found).catch(() => [])
      const active = [...coordinator.list(), ...others].find(item => sameWorkspace(item, found) && isActive(item))
      if (active) throw new Error(`Este workspace está em uso pela execução ${active.scenario.name}. Espere terminar ou pare essa execução`)
      const origin = adjustmentOrigin(run, coordinator.list())
      const scenario = adjustmentScenario(run, request, origin)
      // The original base is kept, so the final diff shows the work together with its adjustments.
      return json({ run: await launch(workspace, scenario, { sourceWorkspaceId: run.sourceWorkspaceId, reviewBase: run.reviewBase, followUp: origin }) })
    } finally { adjusting.delete(workspace.id) }
  })
  /** The checkout the isolated workspace was cut from; the primary worktree when Orca no longer lists it. */
  const integrationTarget = async (id: string) => {
    await initialize(false, id)
    const run = coordinator.list().find(item => item.id === id)
    if (!run || run.status !== 'done') throw new Error('Só é possível levar para a branch principal uma execução concluída neste painel')
    if (!run.sourceWorkspaceId || run.sourceWorkspaceId === run.workspaceId) throw new Error('Esta execução trabalhou direto no checkout principal; não há o que levar')
    const available = await workspaces()
    const found = available.find(item => !paired(item) && sameWorkspace(run, item))
    if (!found) throw new Error('O workspace desta execução não está mais disponível no Orca')
    const others = await terminalBridge.discover(found).catch(() => [])
    const active = [...coordinator.list(), ...others].find(item => sameWorkspace(item, found) && isActive(item))
    if (active) throw new Error(`Este workspace está em uso pela execução ${active.scenario.name}. Espere terminar ou pare essa execução`)
    const source = available.find(item => item.id === run.sourceWorkspaceId && !paired(item))
    const target = source?.path ?? primaryWorktree(run.workspacePath)
    return { run, workspace: found.path, target, name: run.followUp?.name ?? run.scenario.name }
  }
  orca.panels.handle('run.integration-preview', async ({ id }) => {
    const { workspace, target, name } = await integrationTarget(id)
    return integrationPreview(workspace, target, name)
  })
  const integrating = new Set<string>()
  orca.panels.handle('run.integrate', async ({ id, commitMessage }) => {
    const { workspace, target, name } = await integrationTarget(id)
    if (integrating.has(target)) throw new Error('Já existe um merge em andamento neste repositório')
    integrating.add(target)
    try { return integrate(workspace, target, name, commitMessage) } finally { integrating.delete(target) }
  })
  const changes = async (id: string, digest?: string) => {
    await initialize()
    const run = coordinator.get(id)
    const source = (await workspaces()).find(item => item.id === run.sourceWorkspaceId)
    if (!source || !run.reviewBase || source.id === run.workspaceId || run.status !== 'done') throw new Error('A completed isolated Git run is required')
    return reviewChanges(source.path, run.workspacePath, run.reviewBase, digest)
  }
  orca.panels.handle('run.diff', ({ id }) => changes(id))
  orca.panels.handle('run.accept', async ({ id, digest }) => { await changes(id, digest); return { accepted: true as const } })
  orca.panels.handle('run.console', async ({ workspaceId, id, dispatchId }) => {
    const workspace = await fileWorkspace(workspaceId)
    const cached = terminalBridge.get(id)
    const run = cached?.workspaceId === workspaceId ? cached : await terminalBridge.lookup(workspace, id)
    if (!run) throw new Error('Run no longer available in this project')
    return openRunConsole(client, workspace, run, dispatchId)
  })
  orca.panels.handle('run.open', async ({ id, dispatchId }) => {
    await initialize(true)
    const run = coordinator.list().find(run => run.id === id) ?? terminalBridge.get(id)
    if (!run) throw new Error(`Execução ${id} não encontrada`)
    if (dispatchId) {
      const task = Object.values(run.tasks).find(task => task.attempts.some(attempt => attempt.dispatchId === dispatchId) || task.history?.some(revision => revision.attempts.some(attempt => attempt.dispatchId === dispatchId)) || task.startup?.dispatchId === dispatchId)
      if (!task) throw new Error('Esta tentativa pertence a outra execução')
      const step = run.scenario.steps.find(step => step.id === task.stepId)
      await client.openWorker(dispatchId, step?.placement.host)
    } else {
      await orca.host.call('workspace.open', { workspaceId: run.workspaceId })
    }
    return { opened: true as const }
  })
  orca.panels.handle('run.assign-agent', async ({ id, stepId, agent }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json({ run: await terminalBridge.control(id, 'assign', { stepId, agent }) })
    await coordinator.assignAgent(id, stepId, agent)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.apply-agents', async ({ id, source }) => {
    await initialize(false, id)
    await coordinator.applyAgentRouting(id, parseScenario(source))
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.message', async ({ id, stepId, messageId, text, questionId }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json(await terminalBridge.message(id, stepId, { id: messageId, text, questionId }))
    const run = coordinator.get(id)
    const receipt = await client.answerQuestion(run, stepId, { id: messageId, text, questionId })
    await coordinator.observeActiveWorkers(id)
    return json({ run: coordinator.get(id), receipt })
  })
  orca.panels.handle('run.recover', async ({ id, stepId }) => {
    await initialize(false, id)
    if (!terminalBridge.get(id)) throw new Error('A recuperação do contexto do Pi só existe para execuções no terminal')
    return json({ run: await terminalBridge.control(id, 'recover', { stepId }) })
  })
  let repairJob: { id: string; promise: Promise<{ dashboard: Dashboard; report: RecoveryReport }> } | undefined
  orca.panels.handle('run.repair', async ({ id }) => {
    await initialize(true)
    if (repairJob) {
      if (repairJob.id !== id) throw new Error('Outra execução está sendo recuperada. Aguarde o resultado.')
      return repairJob.promise
    }
    const operation = async () => {
      const report: RecoveryReport = { runId: id, status: 'checking', messages: ['Comparando o registro de início com as sessões ativas dos agentes.'], updatedAt: new Date().toISOString() }
      const publish = async () => {
        report.updatedAt = new Date().toISOString()
        await storage.set('pipeline.recovery.v1', json(report))
        orca.panels.post('recovery.changed', { report: json(report) })
      }
      await publish()
      recovering = true
      try {
        if (terminalBridge.get(id)) {
          let run = await terminalBridge.control(id, 'status')
          if (run.status === 'paused') run = await terminalBridge.control(id, 'resume')
          else if (run.status === 'failed') run = await terminalBridge.control(id, 'retry')
          report.status = run.status === 'done' ? 'complete' : run.status === 'running' ? 'continued' : 'blocked'
          report.messages.push(`Execução no terminal: ${run.status}.`)
        } else {
          const run = coordinator.get(id)
          if (['done', 'cancelled'].includes(run.status)) {
            report.status = run.status === 'done' ? 'complete' : 'blocked'
            report.messages.push(run.status === 'done' ? 'Esta execução já terminou.' : 'Esta execução foi cancelada. Crie uma nova execução para começar de novo.')
          } else {
            const scope = await client.pendingScope(coordinator.list())
            if (scope.ambiguous) throw new Error(`A operação ${scope.ambiguous} não corresponde a uma única tarefa salva.`)
            if (run.status === 'running') await coordinator.pause(id)
            report.messages.push(...await client.repairPendingLaunches(coordinator.list(), id))
            await storage.set(RUNS_KEY, json(coordinator.list()))
            if (Object.values(run.tasks).some(task => task.unconfirmedStart || task.unconfirmedChecks)) await client.reconcile(run)
            for (const step of run.scenario.steps) {
              const task = run.tasks[step.id]
              if (!task || task.status !== 'failed') continue
              const disabled = /Agent ([\w.-]+) is disabled/i.exec(task.error ?? '')?.[1]
              const replacement = disabled ? step.fallback.find(agent => agent !== disabled) : undefined
              if (replacement) {
                run.status = 'failed'
                await coordinator.queueRecoveryAgent(id, step.id, replacement)
                report.messages.push(`${step.title}: ${disabled} está desativado; usando o agente reserva ${replacement}.`)
              }
            }
            await publish()
            // An existing live worker is observed, never retried alongside a second one.
            if (Object.values(run.tasks).some(task => task.attempts.at(-1)?.status === 'running')) {
              await coordinator.observeActiveWorkers(id)
              if (run.status !== 'paused') { run.status = 'paused'; await save(run) }
              await coordinator.resume(id)
            } else if (Object.values(run.tasks).some(task => task.status === 'failed')) {
              run.status = 'failed'; await save(run)
              await coordinator.retry(id)
            } else await coordinator.resume(id)
            await coordinator.tick(id)
            const waiting = Object.values(run.tasks).find(task => task.unconfirmedStart || task.unconfirmedChecks || task.gateId && task.status === 'blocked' || task.questions?.some(question => question.state === 'waiting'))
            report.status = run.status === 'done' ? 'complete' : run.status === 'running' && !waiting ? 'continued' : 'blocked'
            report.messages.push(report.status === 'continued' ? 'Execução retomada. Os resultados dos passos concluídos estão salvos.' : report.status === 'complete' ? 'Execução concluída.' : waiting?.gateId ? 'Este passo precisa da sua aprovação.' : waiting?.questions?.some(question => question.state === 'waiting') ? `O agente precisa de uma resposta: ${waiting.questions.find(question => question.state === 'waiting')!.question}` : waiting?.error ?? run.error ?? 'Faltam dados para continuar. Abra o passo com problema.')
          }
        }
      } catch (error) {
        report.status = 'blocked'; report.messages.push(message(error))
      } finally {
        try {
          await storage.set(RUNS_KEY, json(coordinator.list()))
          const scope = await client.pendingScope(coordinator.list())
          affectedRuns = scope.ambiguous ? undefined : scope.affected
          if (!scope.ambiguous && !scope.affected.size) recoveryWarning = undefined
        } finally { recovering = false }
        await publish()
      }
      const selected = coordinator.list().find(run => run.id === id) ?? terminalBridge.get(id)
      return json({ dashboard: await dashboard(selected?.sourceWorkspaceId ?? selected?.workspaceId, id), report })
    }
    const promise = operation()
    repairJob = { id, promise }
    try { return await promise } finally { if (repairJob?.promise === promise) repairJob = undefined }
  })
  orca.panels.handle('run.refresh-pending-context', async ({ id, stepId }) => {
    await initialize(false, id)
    await coordinator.refreshPendingContext(id, stepId)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.exclude-invalid-steps', async ({ id, stepIds, reason }) => {
    await initialize(false, id)
    await coordinator.excludeInvalidSteps(id, stepIds, reason)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.pause', async ({ id }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json({ run: await terminalBridge.control(id, 'pause') })
    await coordinator.pause(id)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.resume', async ({ id }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json({ run: await terminalBridge.control(id, 'resume') })
    await coordinator.resume(id)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.retry', async ({ id }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json({ run: await terminalBridge.control(id, 'retry') })
    await coordinator.retry(id)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.cancel', async ({ id }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json({ run: await terminalBridge.control(id, 'stop') })
    await coordinator.cancel(id)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.tick', async ({ id }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json({ run: await terminalBridge.control(id, 'status') })
    await coordinator.tick(id)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.resolve-gate', async ({ id, stepId, resolution }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) return json({ run: await terminalBridge.control(id, 'approve', { stepId, resolution }) })
    await coordinator.resolveGate(id, stepId, resolution)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.return-to-primary', async ({ id }) => {
    await initialize(false, id)
    await coordinator.returnToPrimary(id)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.quota-resume', async ({ id, stepId }) => {
    await initialize(false, id)
    await coordinator.resumeQuotaWait(id, stepId)
    return json({ run: coordinator.get(id) })
  })
  orca.panels.handle('run.switch-agent', async ({ id, stepId }) => {
    await initialize(false, id)
    if (terminalBridge.get(id)) throw new Error('Troque o agente ativo pelo terminal depois que a parada dele for confirmada')
    await coordinator.switchAgent(id, stepId)
    return json({ run: coordinator.get(id) })
  })

  const applySettings = async () => {
    const settings = await orca.settings.get()
    claudeIdentity = parseClaudeIdentityPolicy(settings)
    beadsEnabled = settings.beadsEnabled === true
    coordinatorDeps.beadsFor = beadsEnabled ? beadsFor : undefined
    if (typeof settings.beadsExecutable === 'string' && settings.beadsExecutable.trim()) {
      beadsExecutable = settings.beadsExecutable
    }
    if (typeof settings.pollIntervalMs === 'number') startPolling(settings.pollIntervalMs)
  }
  orca.settings.onDidChange(({ key }) => {
    if (key === 'interfaceLanguage') return
    void applySettings().catch((error) => orca.log(`Settings: ${message(error)}`))
  })

  let initialization: Promise<void> | undefined
  const initialize = (readOnly = false, runId?: string): Promise<void> => {
    if (!initialization) initialization = (async () => {
      const plans = await storage.get('pipeline.plans.v1')
      if (Array.isArray(plans)) planner.restore(plans as PlannerRun[])
      await applySettings()
      const runs = await storedRuns(storage)
      assertRunVersions(runs)
      // Restore saved history before recovery, without binding or starting workers.
      coordinator.restore(runs, { autoResume: false })
      try {
        const { orphanedLaunches } = await client.pendingScope(runs)
        if (orphanedLaunches.size) orca.log(`Unattached launch receipts retained in the journal: ${[...orphanedLaunches].join(', ')}`)
        await client.recoverPending(entry => !orphanedLaunches.has(entry.requestId))
        recoveryWarning = undefined
        coordinator.restore(runs)
      } catch (error) {
        recoveryWarning = message(error)
        const scope = await client.pendingScope(runs)
        if (!scope.ambiguous && scope.affected.size) {
          affectedRuns = scope.affected
          coordinator.restore(runs.filter(run => !scope.affected.has(run.id)))
        }
        orca.log(`History restored; native recovery pending: ${recoveryWarning}`)
      } finally { recovering = false }
    })().catch(error => { initialization = undefined; throw error })
    return initialization.then(() => {
      if (!readOnly && repairJob) throw new Error('Aguarde o fim do diagnóstico da execução.')
      if (!readOnly && isBlocked(runId)) throw new Error(recoveryWarning)
    })
  }
  void initialize(true).catch(error => orca.log(`Worker init: ${message(error)}`))

}

export function deactivate(): void {
  if (pollingTimer) clearInterval(pollingTimer)
  pollingTimer = undefined
  runPosts?.cancel()
  runPosts = undefined
}
