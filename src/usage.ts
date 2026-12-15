import { spawn } from 'node:child_process'
import { availabilityFromWindows, type UsageReader, type UsageWindow } from './quota'
import type { Availability } from '../packages/core/quota-wait'
import { availabilityFromReading, claudeUsageRefreshAllowed, readingForAccount, windowsFromReading } from '../packages/core/provider-usage'
import { claudeAccountsFromList, type ClaudeIdentityPolicy } from '../packages/core/account-policy'

export function mapCodexRateLimits(value: unknown, observedAt = Date.now()): UsageWindow[] {
  const root = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const result = root.result && typeof root.result === 'object' ? root.result as Record<string, unknown> : root
  const rateLimits = result.rateLimits && typeof result.rateLimits === 'object'
    ? result.rateLimits as Record<string, unknown>
    : result
  return ['primary', 'secondary'].flatMap((id) => {
    const window = rateLimits[id]
    if (!window || typeof window !== 'object') return []
    const raw = window as Record<string, unknown>
    if (typeof raw.usedPercent !== 'number') return []
    return [{
      id,
      usedPercent: raw.usedPercent,
      resetsAt: typeof raw.resetsAt === 'number' ? raw.resetsAt * 1000 : undefined,
      observedAt
    }]
  })
}

export class CodexUsageReader implements UsageReader {
  async read(agent: string): Promise<UsageWindow[]> {
    if (agent !== 'codex') return []
    return this.readCodex()
  }

  private readCodex(): Promise<UsageWindow[]> {
    return new Promise((resolve) => {
      const child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        resolve([])
      }, 3_000)
      const finish = (windows: UsageWindow[]) => {
        clearTimeout(timer)
        child.kill('SIGTERM')
        resolve(windows)
      }
      child.on('error', () => finish([]))
      child.stdin.on('error', () => finish([]))
      let buffer = ''
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const message = JSON.parse(line) as Record<string, unknown>
            if (message.id === 1) {
              child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`)
              child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })}\n`)
            } else if (message.id === 2) {
              finish(mapCodexRateLimits(message))
            }
          } catch {
            continue
          }
        }
      })
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'agent-pipeline', version: '0.2.1' } }
      })}\n`)
    })
  }
}

type OrcaCall = (args: string[], timeoutMs?: number) => Promise<Record<string, unknown>>

/**
 * Claude and Codex availability from Orca's own usage readings. One cached
 * snapshot serves both agents; failures back off and read as unknown.
 */
export class OrcaUsageReader implements UsageReader {
  private snapshot?: { value: Record<string, unknown>; at: number }
  private failures = 0
  private retryAt = 0
  private claudeGate?: { ok: boolean; reason?: string; at: number }

  constructor(
    private readonly call: OrcaCall,
    private readonly identity: () => ClaudeIdentityPolicy,
    private readonly codexFallback: UsageReader = new CodexUsageReader(),
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 60_000
  ) {}

  private async fullSnapshot(): Promise<Record<string, unknown> | undefined> {
    const time = this.now()
    if (this.snapshot && time - this.snapshot.at < this.ttlMs) return this.snapshot.value
    if (time < this.retryAt) return undefined
    try {
      const value = await this.call(['account', 'list'], 20_000)
      this.snapshot = { value, at: time }
      this.failures = 0
      return value
    } catch {
      this.failures++
      this.retryAt = time + Math.min(15, 2 ** (this.failures - 1)) * 60_000
      return undefined
    }
  }

  /** Decides from the non-refreshing account list whether a usage refresh may touch Claude at all. */
  private async claudeAllowed(): Promise<{ ok: boolean; reason?: string }> {
    const time = this.now()
    if (this.claudeGate && time - this.claudeGate.at < this.ttlMs) return this.claudeGate
    const policy = this.identity()
    let gate: { ok: boolean; reason?: string }
    try { gate = claudeUsageRefreshAllowed(claudeAccountsFromList(await this.call(['account', 'list', '--agent', 'claude'], 15_000)), policy.mode === 'enforce' ? policy : undefined) }
    catch (error) { gate = { ok: false, reason: `Orca account list failed: ${error instanceof Error ? error.message : String(error)}` } }
    this.claudeGate = { ...gate, at: time }
    return gate
  }

  async availability(agent: string, threshold = 95): Promise<Availability> {
    if (agent === 'claude') {
      const gate = await this.claudeAllowed()
      if (!gate.ok) return { state: 'unknown', detail: `Claude usage not read: ${gate.reason}` }
      const snapshot = await this.fullSnapshot()
      if (!snapshot) return { state: 'unknown', detail: 'Orca usage snapshot unavailable' }
      return availabilityFromReading(readingForAccount(snapshot, 'claude', this.identity().accountId ?? null), this.now(), threshold)
    }
    if (agent === 'codex') {
      const snapshot = await this.fullSnapshot()
      const codex = snapshot ? record(record(snapshot).codex) : {}
      const active = typeof codex.activeAccountId === 'string' ? codex.activeAccountId : null
      const reading = snapshot ? availabilityFromReading(readingForAccount(snapshot, 'codex', active), this.now(), threshold) : undefined
      if (reading && reading.state !== 'unknown') return reading
      // `codex app-server` reads ~/.codex, which is the login Orca uses only when no saved Codex account is selected.
      if (snapshot && active !== null) return reading ?? { state: 'unknown' }
      return availabilityFromWindows(await this.codexFallback.read('codex').catch(() => []), this.now(), threshold)
    }
    return { state: 'unknown', detail: `No usage source for ${agent}` }
  }

  async read(agent: string): Promise<UsageWindow[]> {
    if (agent !== 'claude' && agent !== 'codex') return []
    if (agent === 'claude' && !(await this.claudeAllowed()).ok) return []
    const snapshot = await this.fullSnapshot()
    if (!snapshot) return agent === 'codex' ? this.codexFallback.read('codex') : []
    const accountId = agent === 'claude' ? this.identity().accountId ?? null : (typeof record(record(snapshot).codex).activeAccountId === 'string' ? record(record(snapshot).codex).activeAccountId as string : null)
    const reading = readingForAccount(snapshot, agent, accountId)
    return reading?.status === 'ok' ? windowsFromReading(reading) : []
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
