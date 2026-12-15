// Claude identity binding for automated launches.
//
// Orca's own account record (`orca account list --agent claude --json`) names
// each saved login's email, organization and config folder. Claude Code keys its
// stored login, including the macOS Keychain entry, to CLAUDE_CONFIG_DIR. A
// guarded launch therefore pins the authorised folder, removes every credential
// that ranks above a stored login, and lets Claude Code itself confirm the
// credential in use before the interactive agent starts. Anything that cannot be
// proven refuses the launch; nothing is redirected.

export type ClaudeIdentityMode = 'off' | 'enforce'

export type ClaudeIdentityPolicy = {
  mode: ClaudeIdentityMode
  accountId?: string
  email?: string
  organizationUuid?: string
}

export type ClaudeAccountRecord = {
  id: string
  email?: string
  organizationUuid?: string | null
  home?: string
  authMethod?: string
  managedAuthRuntime?: string
  runsOnSystemDefault?: boolean
  needsSignIn?: boolean
  signedOutAt?: number
  lastAuthenticatedAt?: number
}

export type ClaudeAccountsSnapshot = {
  accounts: ClaudeAccountRecord[]
  activeAccountId: string | null
  systemDefaultHome?: string
  systemDefaultEmail?: string
}

export type ClaudeIdentityRefusal =
  | 'policy-incomplete'
  | 'identity-unknown'
  | 'account-missing'
  | 'email-mismatch'
  | 'organization-unknown'
  | 'organization-mismatch'
  | 'not-subscription'
  | 'other-runtime'
  | 'runs-on-system-default'
  | 'needs-sign-in'
  | 'signed-out'
  | 'home-unknown'
  | 'home-is-system-default'

export type ClaudeIdentityVerdict =
  | { ok: true; accountId: string; email: string; organizationUuid: string; home: string }
  | { ok: false; code: ClaudeIdentityRefusal; reason: string }

/** Credentials Claude Code ranks above a stored claude.ai login, plus Orca's own account routing. */
export const CLAUDE_OVERRIDING_ENV = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'ANTHROPIC_BASE_URL',
  'ORCA_CLAUDE_PROFILE_POINTER',
  'ORCA_CLAUDE_INJECTED_CONFIG_DIR',
  'ORCA_CLAUDE_USER_CONFIG_DIR'
] as const

export const GUARD_REFUSAL_LINE = 'Agent Pipeline refused this Claude launch: the authorised personal identity was not confirmed.'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function parseClaudeIdentityPolicy(settings: Record<string, unknown>): ClaudeIdentityPolicy {
  const mode = settings.claudeIdentityPolicy === 'off' ? 'off' : 'enforce'
  return {
    mode,
    accountId: optionalString(settings.claudeAccountId),
    email: optionalString(settings.claudeAccountEmail)?.toLowerCase(),
    organizationUuid: optionalString(settings.claudeOrganizationUuid)?.toLowerCase()
  }
}

/** The console client's equivalent of the plugin settings. */
export function claudeIdentityFromEnvironment(env: Record<string, string | undefined>): ClaudeIdentityPolicy {
  return parseClaudeIdentityPolicy({
    claudeIdentityPolicy: env.AGENT_PIPELINE_CLAUDE_IDENTITY_POLICY,
    claudeAccountId: env.AGENT_PIPELINE_CLAUDE_ACCOUNT_ID,
    claudeAccountEmail: env.AGENT_PIPELINE_CLAUDE_ACCOUNT_EMAIL,
    claudeOrganizationUuid: env.AGENT_PIPELINE_CLAUDE_ORGANIZATION_UUID
  })
}

/** Reads `orca account list [--agent claude] --json`; undefined when the shape is not Orca's. */
export function claudeAccountsFromList(value: unknown): ClaudeAccountsSnapshot | undefined {
  const root = record(value)
  const result = 'result' in root ? record(root.result) : root
  const state = Array.isArray(result.accounts) ? result : record(result.claude)
  if (!Array.isArray(state.accounts)) return undefined
  const accounts: ClaudeAccountRecord[] = []
  for (const item of state.accounts) {
    const raw = record(item)
    const id = optionalString(raw.id)
    if (!id) return undefined
    accounts.push({
      id,
      email: optionalString(raw.email),
      organizationUuid: optionalString(raw.organizationUuid) ?? null,
      home: optionalString(raw.home),
      authMethod: optionalString(raw.authMethod),
      managedAuthRuntime: optionalString(raw.managedAuthRuntime),
      runsOnSystemDefault: raw.runsOnSystemDefault === true,
      needsSignIn: raw.needsSignIn === true,
      signedOutAt: typeof raw.signedOutAt === 'number' ? raw.signedOutAt : undefined,
      lastAuthenticatedAt: typeof raw.lastAuthenticatedAt === 'number' ? raw.lastAuthenticatedAt : undefined
    })
  }
  return {
    accounts,
    activeAccountId: optionalString(state.activeAccountId) ?? null,
    systemDefaultHome: optionalString(state.systemDefaultHome),
    systemDefaultEmail: optionalString(state.systemDefaultEmail)
  }
}

function normalizedPath(path: string): string {
  return path.replace(/\/+$/, '')
}

const refuse = (code: ClaudeIdentityRefusal, reason: string): ClaudeIdentityVerdict => ({ ok: false, code, reason })

/** Proves which saved Orca login an automated launch may use. Every unknown is a refusal. */
export function evaluateClaudeIdentity(policy: ClaudeIdentityPolicy, snapshot: ClaudeAccountsSnapshot | undefined): ClaudeIdentityVerdict {
  if (!policy.accountId || !policy.email || !policy.organizationUuid) {
    return refuse('policy-incomplete', 'Set the authorised Claude account id, email and organization UUID in Agent Pipeline settings.')
  }
  if (!snapshot) return refuse('identity-unknown', 'Orca did not return its Claude account list.')
  const account = snapshot.accounts.find(candidate => candidate.id === policy.accountId)
  if (!account) return refuse('account-missing', `Orca has no saved Claude account ${policy.accountId}.`)
  if (account.email?.toLowerCase() !== policy.email) return refuse('email-mismatch', 'The saved account email differs from the authorised email.')
  if (!account.organizationUuid) return refuse('organization-unknown', 'Orca does not know the organization of the saved account.')
  if (account.organizationUuid.toLowerCase() !== policy.organizationUuid) return refuse('organization-mismatch', 'The saved account belongs to another organization.')
  if (account.authMethod !== 'subscription-oauth') return refuse('not-subscription', 'The saved account is not a subscription login.')
  if (account.managedAuthRuntime && account.managedAuthRuntime !== 'host') return refuse('other-runtime', 'The saved account belongs to another runtime.')
  if (account.runsOnSystemDefault) return refuse('runs-on-system-default', 'The saved account has no login of its own and would use the System default login.')
  if (account.needsSignIn) return refuse('needs-sign-in', 'The saved account needs a sign-in.')
  if (account.signedOutAt !== undefined && (account.lastAuthenticatedAt ?? 0) <= account.signedOutAt) return refuse('signed-out', 'The saved account is signed out.')
  if (!account.home || !account.home.startsWith('/')) return refuse('home-unknown', 'Orca did not name an absolute config folder for the saved account.')
  if (snapshot.systemDefaultHome && normalizedPath(snapshot.systemDefaultHome) === normalizedPath(account.home)) {
    return refuse('home-is-system-default', 'The saved account folder is the System default folder.')
  }
  return { ok: true, accountId: account.id, email: account.email, organizationUuid: account.organizationUuid.toLowerCase(), home: normalizedPath(account.home) }
}

export function sameVerifiedIdentity(a: ClaudeIdentityVerdict, b: ClaudeIdentityVerdict): boolean {
  return a.ok && b.ok && a.accountId === b.accountId && a.email === b.email && a.organizationUuid === b.organizationUuid && a.home === b.home
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function ereEscape(value: string): string {
  return value.replace(/[.[\]()*+?{}|^$\\]/g, '\\$&')
}

const SAFE_ARGUMENT = /^[A-Za-z0-9._:/@+=-]+$/

/**
 * POSIX shell text for `orca terminal create --command`. It runs in the pane's
 * own login shell: unsupported shells fail to parse it and start nothing.
 * The agent starts only if `claude auth status` (Claude Code v2.1.268+) reports
 * a claude.ai login read from exactly the authorised folder.
 */
export function guardedClaudeCommand(home: string, options: { model?: string; effort?: string } = {}): string {
  if (!home.startsWith('/') || /[\0\r\n]/.test(home)) throw new Error('Guarded Claude launch needs an absolute config folder')
  if (options.effort && !options.model) throw new Error('Claude effort requires a model')
  const args: string[] = []
  for (const [flag, value] of [['--model', options.model], ['--effort', options.effort]] as const) {
    if (value === undefined) continue
    if (!SAFE_ARGUMENT.test(value)) throw new Error(`Unsupported characters in Claude ${flag}`)
    args.push(flag, value)
  }
  const folder = normalizedPath(home)
  const method = '"authMethod"[[:space:]]*:[[:space:]]*"claude\\.ai"'
  const directory = `"configDirectory"[[:space:]]*:[[:space:]]*"${ereEscape(JSON.stringify(folder).slice(1, -1))}/?"`
  return [
    `unset ${CLAUDE_OVERRIDING_ENV.join(' ')}`,
    `export CLAUDE_CONFIG_DIR=${shellQuote(folder)}`,
    `if __pipeline_auth="$(claude auth status 2>/dev/null)" && printf '%s\\n' "$__pipeline_auth" | grep -Eq ${shellQuote(method)} && printf '%s\\n' "$__pipeline_auth" | grep -Eq ${shellQuote(directory)}; then unset __pipeline_auth; claude${args.length ? ' ' + args.join(' ') : ''}; else unset __pipeline_auth; printf '%s\\n' ${shellQuote(GUARD_REFUSAL_LINE)}; fi`
  ].join('; ')
}
