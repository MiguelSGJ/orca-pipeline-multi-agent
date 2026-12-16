import { ChunkedJsonStorage, type JsonStorage } from './chunked-storage'

export type MutationStatus = 'pending' | 'completed' | 'failed'

export type MutationRecord = {
  requestId: string
  args: string[]
  status: MutationStatus
  launch?: { runId: string; taskId: string; retryOf?: string; agent?: string; guardedHome?: string }
  result?: Record<string, unknown>
  error?: string
}

export interface MutationJournal {
  put(record: MutationRecord): Promise<void>
  list(): Promise<MutationRecord[]>
  /** Forgets one receipt, so its deterministic request id can be issued again. */
  drop(requestId: string): Promise<void>
}

export class MemoryMutationJournal implements MutationJournal {
  private readonly records = new Map<string, MutationRecord>()

  async put(record: MutationRecord): Promise<void> {
    this.records.set(record.requestId, structuredClone(record))
  }

  async list(): Promise<MutationRecord[]> {
    return [...this.records.values()].map((record) => structuredClone(record))
  }

  async drop(requestId: string): Promise<void> {
    this.records.delete(requestId)
  }
}

export class StorageMutationJournal implements MutationJournal {
  private writes: Promise<void> = Promise.resolve()
  private readonly storage: ChunkedJsonStorage
  constructor(storage: JsonStorage, private readonly key = 'pipeline.mutations.v1') {
    this.storage = new ChunkedJsonStorage(storage)
  }

  async put(record: MutationRecord): Promise<void> {
    const operation = this.writes.then(async () => {
      const value = await this.storage.get(this.key)
      const records: MutationRecord[] = Array.isArray(value) ? value : []
      const index = records.findIndex((candidate) => candidate.requestId === record.requestId)
      if (index === -1) records.push(record)
      else records[index] = record
      await this.storage.set(this.key, records)
    })
    this.writes = operation.catch(() => {})
    await operation
  }

  async list(): Promise<MutationRecord[]> {
    await this.writes
    const value = await this.storage.get(this.key)
    return Array.isArray(value) ? value as MutationRecord[] : []
  }

  async drop(requestId: string): Promise<void> {
    const operation = this.writes.then(async () => {
      const value = await this.storage.get(this.key)
      const records: MutationRecord[] = Array.isArray(value) ? value : []
      const kept = records.filter((candidate) => candidate.requestId !== requestId)
      if (kept.length !== records.length) await this.storage.set(this.key, kept)
    })
    this.writes = operation.catch(() => {})
    await operation
  }
}
