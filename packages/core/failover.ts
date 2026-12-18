import type { Attempt, ScenarioStep } from './types'

export type FailureKind = 'quota' | 'rate-limit' | 'context' | 'auth' | 'network' | 'unknown'

// Subscription or plan exhaustion: the agent cannot work until its window resets.
const QUOTA = [
  /usage\s+limit/i,
  /quota\s+(?:exhausted|exceeded)/i,
  /insufficient[_\s-]?quota/i,
  /resource[_\s-]?exhausted/i,
  /(?:weekly|monthly|daily|5-hour|session)\s+(?:usage\s+)?limit/i,
  /you(?:['’]ve| have) (?:reached|hit|exceeded) your limit\b/i,
  /исчерпан\s+лимит/i,
  /limite\s+(?:de\s+(?:uso|cota)\s+)?(?:atingido|esgotado|excedido)/i,
  /cota\s+(?:esgotada|excedida|atingida)/i
]
// A temporary throttle: a bare 429 or "rate limit" is not proof the plan is spent.
const RATE_LIMIT = [/\b429\b/, /rate[_\s-]?limit(?:ed)?/i, /too\s+many\s+requests/i]
// The conversation outgrew the model: switching agents or waiting does not help.
const CONTEXT = [/context[_\s-]?length[_\s-]?exceeded/i, /prompt\s+is\s+too\s+long/i, /maximum\s+context\s+length/i, /context\s+window\s+(?:is\s+)?(?:full|exceeded)/i]
const AUTH = [/unauthorized/i, /authentication\s+(?:failed|error)/i, /invalid\s+api\s+key/i, /\b401\b/, /\b403\b/]
// Provider or connection trouble.
const NETWORK = [/network\s+error/i, /connection\s+(?:lost|refused|reset)/i, /host_unavailable/i, /timed?\s*out/i, /\boverloaded\b/i, /service\s+unavailable/i, /\b(?:502|503|504|529)\b/]

export function classifyFailure(output: string): FailureKind {
  if (QUOTA.some((pattern) => pattern.test(output))) return 'quota'
  if (CONTEXT.some((pattern) => pattern.test(output))) return 'context'
  if (AUTH.some((pattern) => pattern.test(output))) return 'auth'
  if (RATE_LIMIT.some((pattern) => pattern.test(output))) return 'rate-limit'
  if (NETWORK.some((pattern) => pattern.test(output))) return 'network'
  return 'unknown'
}

/** Kinds that mean the agent had no capacity, not that the work failed. */
export function isLimitKind(kind: string | undefined): kind is 'quota' | 'rate-limit' {
  return kind === 'quota' || kind === 'rate-limit'
}

// Live terminal output also contains prompts, test output and old messages.
// Codex writes "You’ve" with a curly apostrophe, so both forms count.
// Look for a recent provider diagnostic, never for a bare status code in that text.
export function liveQuotaMessage(output: string): string | undefined {
  return output.split('\n').slice(-24).map(line => line.trim()).reverse().find(line =>
    (/^Error:\s*\[provider\.api_error\]/i.test(line) && isLimitKind(classifyFailure(line))) ||
    /^(?:(?:[■✕❌]|Error:)\s*)?(?:you(?:['’]ve| have) (?:reached|hit|exceeded) your (?:(?:weekly|monthly|daily) )?(?:usage |rate )?limit\b|usage limit reached\b)/i.test(line))
}

/** A limit shown on the agent's screen, unless the agent has spoken again since. */
export function screenQuotaMessage(screen: string): string | undefined {
  const message = liveQuotaMessage(screen)
  if (!message) return undefined
  const lines = screen.split('\n').map(line => line.trim())
  return lines.slice(lines.lastIndexOf(message) + 1).some(line => /^[•⏺●]\s/.test(line)) ? undefined : message
}

export function nextAgent(step: ScenarioStep, attempts: Attempt[]): string | undefined {
  const used = new Set(attempts.map((attempt) => attempt.agent))
  return [step.agent, ...step.fallback].find((agent) => !used.has(agent))
}

export function redactSecrets(input: string): string {
  return input
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat|xoxb)[_-][A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi, (_match, prefix: string, value: string) => prefix + (value.startsWith('"') ? '"[REDACTED]"' : value.startsWith("'") ? "'[REDACTED]'" : '[REDACTED]'))
}

export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (/^\s*[\[{]/.test(value)) {
      try { return JSON.stringify(redactValue(JSON.parse(value))) } catch { /* Ordinary report text. */ }
    }
    return redactSecrets(value)
  }
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /^(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|authorization)$/i.test(key) ? '[REDACTED]' : redactValue(item)]))
  return value
}

export function handoffFor(step: ScenarioStep, attempts: Attempt[]): string {
  const history = attempts.map((attempt, index) => {
    const lines = [
      `Tentativa ${index + 1}: ${attempt.agent} — ${attempt.status}${attempt.reason ? ` (${attempt.reason})` : ''}`,
      `Horário: ${attempt.startedAt}${attempt.finishedAt ? ` → ${attempt.finishedAt}` : ''}`
    ]
    if (attempt.filesModified?.length) lines.push(`Arquivos: ${attempt.filesModified.join(', ')}`)
    if (attempt.checks?.length) {
      lines.push('Verificações:', ...attempt.checks.map((check) => `- ${check.command} → ${check.exitCode ?? 'unknown'}`))
    }
    if (attempt.output) lines.push(`Saída (sem segredos, reduzida):\n${redactSecrets(attempt.output.slice(-4_000))}`)
    return lines.join('\n')
  }).join('\n\n')
  return [
    'Continuation checkpoint v1',
    `Passo: ${step.id} — ${step.title}`,
    'Continue no mesmo workspace, a partir do estado atual. Não recomece a tarefa nem repita trabalho já confirmado. Primeiro confira o git status/diff e os artefatos existentes.',
    `Verificações que ainda precisam ser confirmadas:\n${step.acceptance.map((command) => `- ${command}`).join('\n')}`,
    `Tentativas:\n${history || 'A saída anterior não está disponível.'}`,
    'Ao terminar, inclua no worker_done a lista de arquivos alterados e o resultado real de cada verificação.'
  ].join('\n\n').slice(0, 12_000)
}
