import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  claudeAccountsFromList, evaluateClaudeIdentity, guardedClaudeCommand, parseClaudeIdentityPolicy,
  sameVerifiedIdentity, GUARD_REFUSAL_LINE, type ClaudeIdentityPolicy
} from './account-policy'

const PERSONAL = { id: 'acct_personal', email: 'me@example.com', organizationUuid: '11111111-1111-1111-1111-111111111111', home: '/Users/me/Library/Application Support/orca/claude/acct_personal', authMethod: 'subscription-oauth', managedAuthRuntime: 'host', lastAuthenticatedAt: 10 }
const CORPORATE = { id: 'acct_work', email: 'me@corp.example', organizationUuid: '22222222-2222-2222-2222-222222222222', home: '/Users/me/Library/Application Support/orca/claude/acct_work', authMethod: 'subscription-oauth', managedAuthRuntime: 'host', lastAuthenticatedAt: 10 }
const listing = (accounts: object[], extra: object = {}) => ({ ok: true, result: { claude: { accounts, activeAccountId: 'acct_work', systemDefaultHome: '/Users/me/.claude', ...extra } } })
const policy: ClaudeIdentityPolicy = { mode: 'enforce', accountId: PERSONAL.id, email: PERSONAL.email, organizationUuid: PERSONAL.organizationUuid }

test('identity policy defaults to enforce and needs id, email and organization', () => {
  assert.equal(parseClaudeIdentityPolicy({}).mode, 'enforce')
  assert.equal(parseClaudeIdentityPolicy({ claudeIdentityPolicy: 'off' }).mode, 'off')
  const partial = evaluateClaudeIdentity(parseClaudeIdentityPolicy({ claudeAccountId: 'acct_personal' }), claudeAccountsFromList(listing([PERSONAL])))
  assert.deepEqual(partial.ok ? undefined : partial.code, 'policy-incomplete')
})

test('the authorised personal account is accepted whichever account Orca has selected', () => {
  const verdict = evaluateClaudeIdentity(policy, claudeAccountsFromList(listing([CORPORATE, PERSONAL])))
  assert.equal(verdict.ok, true)
  assert.equal(verdict.ok && verdict.home, PERSONAL.home)
})

test('corporate, unknown and unusable identities are refused', () => {
  const code = (accounts: object[], extra?: object, p = policy) => { const v = evaluateClaudeIdentity(p, claudeAccountsFromList(listing(accounts, extra))); return v.ok ? 'ok' : v.code }
  assert.equal(code([CORPORATE]), 'account-missing')
  assert.equal(code([{ ...PERSONAL, email: CORPORATE.email }]), 'email-mismatch')
  assert.equal(code([{ ...PERSONAL, organizationUuid: CORPORATE.organizationUuid }]), 'organization-mismatch')
  assert.equal(code([{ ...PERSONAL, organizationUuid: null }]), 'organization-unknown')
  assert.equal(code([{ ...PERSONAL, runsOnSystemDefault: true }]), 'runs-on-system-default')
  assert.equal(code([{ ...PERSONAL, needsSignIn: true }]), 'needs-sign-in')
  assert.equal(code([{ ...PERSONAL, signedOutAt: 20 }]), 'signed-out')
  assert.equal(code([{ ...PERSONAL, authMethod: 'unknown' }]), 'not-subscription')
  assert.equal(code([{ ...PERSONAL, managedAuthRuntime: 'wsl' }]), 'other-runtime')
  assert.equal(code([{ ...PERSONAL, home: undefined }]), 'home-unknown')
  assert.equal(code([{ ...PERSONAL, home: '/Users/me/.claude/' }]), 'home-is-system-default')
  assert.equal(code([PERSONAL], undefined, { ...policy, email: 'ME@EXAMPLE.COM'.toLowerCase() }), 'ok')
  const unknown = evaluateClaudeIdentity(policy, claudeAccountsFromList({ ok: true, result: { claude: 'garbled' } }))
  assert.equal(unknown.ok ? 'ok' : unknown.code, 'identity-unknown')
})

test('an unexpected change of the saved account is detected', () => {
  const before = evaluateClaudeIdentity(policy, claudeAccountsFromList(listing([PERSONAL])))
  const relogged = evaluateClaudeIdentity(policy, claudeAccountsFromList(listing([{ ...PERSONAL, organizationUuid: CORPORATE.organizationUuid }])))
  const moved = evaluateClaudeIdentity(policy, claudeAccountsFromList(listing([{ ...PERSONAL, home: PERSONAL.home + '-2' }])))
  assert.equal(sameVerifiedIdentity(before, before), true)
  assert.equal(sameVerifiedIdentity(before, relogged), false)
  assert.equal(sameVerifiedIdentity(before, moved), false)
})

// Runs the generated text in a real POSIX shell against a fake `claude`.
function runGuard(home: string, status: string, statusExit = 0, shell = 'bash'): string {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'))
  const fake = join(dir, 'claude')
  writeFileSync(fake, `#!/bin/sh
if [ "$1" = auth ] && [ "$2" = status ]; then printf '%s\\n' '${status.replace(/'/g, `'\\''`)}'; exit ${statusExit}; fi
echo "LAUNCHED dir=$CLAUDE_CONFIG_DIR args=$* key=\${ANTHROPIC_API_KEY:-none} token=\${CLAUDE_CODE_OAUTH_TOKEN:-none} pointer=\${ORCA_CLAUDE_PROFILE_POINTER:-none} bedrock=\${CLAUDE_CODE_USE_BEDROCK:-none}"
`)
  chmodSync(fake, 0o755)
  const command = guardedClaudeCommand(home, { model: 'claude-sonnet-4-5', effort: 'high' })
  return execFileSync(shell, ['-c', command], {
    env: { PATH: `${dir}:/usr/bin:/bin`, ANTHROPIC_API_KEY: 'corp-key', CLAUDE_CODE_OAUTH_TOKEN: 'corp-token', ORCA_CLAUDE_PROFILE_POINTER: '/tmp/pointer', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' },
    encoding: 'utf8'
  })
}

const status = (fields: object) => JSON.stringify({ loggedIn: true, ...fields }, null, 2)

test('the guarded command launches only after Claude confirms the authorised folder', () => {
  for (const shell of ['bash', 'sh']) {
    const launched = runGuard(PERSONAL.home, status({ authMethod: 'claude.ai', configDirectory: PERSONAL.home }), 0, shell)
    assert.match(launched, /^LAUNCHED /m)
    assert.ok(launched.includes(`dir=${PERSONAL.home} args=--model claude-sonnet-4-5 --effort high`))
    assert.ok(launched.includes('key=none token=none pointer=none bedrock=none'), 'overriding credentials are removed')
  }
  const compact = runGuard(PERSONAL.home, JSON.stringify({ authMethod: 'claude.ai', configDirectory: PERSONAL.home + '/' }))
  assert.match(compact, /^LAUNCHED /m)
})

test('the guarded command refuses other credentials, folders and old Claude versions', () => {
  const refusals = [
    status({ authMethod: 'api_key', configDirectory: PERSONAL.home }),
    status({ authMethod: 'oauth_token', configDirectory: PERSONAL.home }),
    status({ authMethod: 'api_key_helper', configDirectory: PERSONAL.home }),
    status({ authMethod: 'third_party', configDirectory: PERSONAL.home }),
    status({ authMethod: 'claude.ai', configDirectory: CORPORATE.home }),
    status({ authMethod: 'claude.ai', configDirectory: PERSONAL.home + '-other' }),
    status({ authMethod: 'claude.ai' }),
    'not json at all'
  ]
  for (const output of refusals) {
    const text = runGuard(PERSONAL.home, output)
    assert.doesNotMatch(text, /LAUNCHED/, output)
    assert.ok(text.includes(GUARD_REFUSAL_LINE))
  }
  assert.doesNotMatch(runGuard(PERSONAL.home, status({ authMethod: 'claude.ai', configDirectory: PERSONAL.home }), 1), /LAUNCHED/)
})

test('guarded command quoting survives quotes and regex characters in the folder', () => {
  const odd = "/Users/o'neil/a (b)+[c].d"
  const text = runGuard(odd, status({ authMethod: 'claude.ai', configDirectory: odd }))
  assert.ok(text.includes(`LAUNCHED dir=${odd} `))
  assert.doesNotMatch(runGuard(odd, status({ authMethod: 'claude.ai', configDirectory: "/Users/o'neil/a xbx+[c]xd" })), /LAUNCHED/)
  assert.throws(() => guardedClaudeCommand('relative/path'))
  assert.throws(() => guardedClaudeCommand('/ok', { model: 'm; rm -rf ~' }))
  assert.throws(() => guardedClaudeCommand('/ok', { effort: 'high' }))
})
