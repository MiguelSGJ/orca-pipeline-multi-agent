import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

/** What "bring to main" would do for a finished isolated run, and what stops it. */
export type IntegrationPreview = {
  target: { path: string; branch: string }
  branch: string
  ahead: number
  commits: string[]
  pending: string[]
  targetDirty: string[]
  sprint?: { id: string; approved: boolean }
  suggestedMessage: string
  blockers: string[]
}
export type IntegrationResult = { merged: true; head: string; fastForward: boolean; committed?: string }

// Runtime folders of the pipeline never go into the project history.
const RUNTIME = ['.agent-pipeline', '.orca']
const SPEC = 'docs/especificacao'

function git(cwd: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
}

const runtime = (path: string) => RUNTIME.some(folder => path === folder || path.startsWith(folder + '/'))

/** Paths from `git status -z`, without the pipeline's own folders. */
function changed(cwd: string, untracked: boolean): string[] {
  const out = git(cwd, ['status', '--porcelain=v1', '-z', '--no-renames', `--untracked-files=${untracked ? 'all' : 'no'}`])
  return out.split('\0').filter(Boolean).map(entry => entry.slice(3)).filter(path => !runtime(path))
}

function branchOf(cwd: string): string {
  return git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
}

/** Sprint scenarios of the planning skill are named like `s03.1-sprint`. */
export function sprintOf(name: string): string | undefined {
  const match = /^s(\d{2}(?:\.\d+)?)-sprint\b/i.exec(name)
  return match ? 'S' + match[1] : undefined
}

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

/** Approval as recorded by the planning skill in ESTADO.json; undefined when the project does not use it. */
export function sprintApproval(project: string, id: string): boolean | undefined {
  const state = readJson(join(project, 'ESTADO.json'))
  const sprints = state?.sprints as Record<string, { human_approved?: unknown }> | undefined
  if (!sprints || typeof sprints !== 'object' || !sprints[id]) return undefined
  return sprints[id].human_approved === true
}

/**
 * A sprint starts only after the previous one was approved in the checkout the new workspace comes from.
 * Returns the reason to refuse, or undefined when the project does not follow the planning convention.
 */
export function previousSprintBlocker(project: string, scenarioName: string): string | undefined {
  const id = sprintOf(scenarioName)
  const plan = readJson(join(project, SPEC, 'plano.json'))
  const sprints = Array.isArray(plan?.sprints) ? (plan!.sprints as { id?: unknown }[]).map(item => item?.id).filter((item): item is string => typeof item === 'string') : []
  const index = id ? sprints.indexOf(id) : -1
  if (index <= 0) return undefined
  const previous = sprints[index - 1]
  if (sprintApproval(project, previous) !== false) return undefined
  let branch = 'branch principal'
  try { branch = branchOf(project) } catch { /* not Git: keep the generic name */ }
  return `A ${previous} ainda não está aprovada em ${branch}. Abra a execução da ${previous} e use “Levar para ${branch}” antes de iniciar a ${id}.`
}

export function integrationPreview(workspace: string, target: string, scenarioName: string): IntegrationPreview {
  const common = (cwd: string) => realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim())
  if (realpathSync(workspace) === realpathSync(target)) throw new Error('Esta execução trabalhou direto no checkout principal; não há o que levar')
  if (common(workspace) !== common(target)) throw new Error('O workspace e o checkout principal são de repositórios diferentes')
  const branch = branchOf(workspace), targetBranch = branchOf(target)
  const blockers: string[] = []
  if (branch === 'HEAD') blockers.push('O workspace da execução não está em uma branch')
  if (targetBranch === 'HEAD') blockers.push('O checkout principal não está em uma branch')
  const range = `${targetBranch}..${branch}`
  const valid = branch !== 'HEAD' && targetBranch !== 'HEAD'
  const ahead = valid ? Number(git(target, ['rev-list', '--count', range]).trim()) : 0
  const commits = valid && ahead ? git(target, ['log', '--format=%h %s', '-n', '30', range]).split('\n').filter(Boolean) : []
  const pending = changed(workspace, true)
  const targetDirty = changed(target, false)
  if (targetDirty.length) blockers.push(`${targetBranch} tem alterações não commitadas: ${targetDirty.slice(0, 5).join(', ')}${targetDirty.length > 5 ? '…' : ''}`)
  if (!ahead && !pending.length) blockers.push(`Não há nada novo para levar a ${targetBranch}`)
  const id = sprintOf(scenarioName)
  const approved = id ? sprintApproval(workspace, id) : undefined
  const sprint = id && approved !== undefined ? { id, approved } : undefined
  if (sprint && !sprint.approved) blockers.push(`A ${sprint.id} ainda não foi aprovada no ESTADO.json deste workspace`)
  const suggestedMessage = sprint?.approved && pending.includes('ESTADO.json') ? `chore(plan): registra a aprovação humana da ${sprint.id}` : `chore: registra alterações pendentes de ${scenarioName}`
  return { target: { path: realpathSync(target), branch: targetBranch }, branch, ahead, commits, pending, targetDirty, sprint, suggestedMessage, blockers }
}

/** Commits what was left in the workspace (only with a message from the person) and merges into the target. Never pushes or rebases. */
export function integrate(workspace: string, target: string, scenarioName: string, commitMessage?: string): IntegrationResult {
  const preview = integrationPreview(workspace, target, scenarioName)
  if (preview.blockers.length) throw new Error(preview.blockers[0])
  let committed: string | undefined
  if (preview.pending.length) {
    const message = commitMessage?.trim()
    if (!message) throw new Error(`Há alterações sem commit no workspace: ${preview.pending.slice(0, 5).join(', ')}. Informe a mensagem do commit`)
    git(workspace, ['add', '-A', '--', '.', ...RUNTIME.map(folder => `:(exclude)${folder}`)])
    git(workspace, ['commit', '-q', '-m', message])
    committed = git(workspace, ['rev-parse', '--short', 'HEAD']).trim()
  }
  const before = git(target, ['rev-parse', 'HEAD']).trim()
  try {
    git(target, ['merge', '--no-edit', preview.branch])
  } catch (error) {
    try { git(target, ['merge', '--abort']) } catch { /* nothing to abort */ }
    const detail = error instanceof Error && 'stdout' in error ? String((error as { stdout?: unknown }).stdout ?? '').trim().split('\n').slice(-3).join(' ') : ''
    throw new Error(`O merge em ${preview.target.branch} teve conflito e foi desfeito; nada mudou. ${detail}`.trim())
  }
  const head = git(target, ['rev-parse', 'HEAD']).trim()
  const parents = git(target, ['rev-list', '--parents', '-n', '1', head]).trim().split(' ').length - 1
  return { merged: true, head: head.slice(0, 7), fastForward: parents < 2 && head !== before, ...(committed ? { committed } : {}) }
}
