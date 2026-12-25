import { randomUUID } from 'node:crypto'
import type { DesktopUpdateRestartReply, DesktopUpdateRestartRequest } from './types.js'

export interface UpdateWindowParticipant {
  readonly id: string
  readonly document: object
  readonly href: string
  current(): boolean
  send(request: DesktopUpdateRestartRequest): void
}

/** Every real document, including hidden and detached windows, must agree. */
export class UpdateRestartBarrier {
  readonly attempt = randomUUID()
  private invalid: string | undefined
  private readonly revisions = new Map<string, string>()
  private waiting: {
    phase: DesktopUpdateRestartReply['phase']
    remaining: Set<string>
    replies: Map<string, DesktopUpdateRestartReply>
    resolve(value: Map<string, DesktopUpdateRestartReply>): void
    reject(error: Error): void
  } | undefined

  constructor(private readonly participants: readonly UpdateWindowParticipant[], private readonly initiator: string,
    private readonly offer: { readonly digest: string; readonly version: string }) {
    if (!participants.length || !participants.some((window) => window.id === initiator)
      || new Set(participants.map((window) => window.id)).size !== participants.length) throw new Error('Desktop restart requires every registered window')
  }

  invalidate(reason: string): void {
    this.invalid ??= reason
    this.waiting?.reject(new Error(this.invalid))
  }

  assertCurrent(): void {
    if (this.invalid || this.participants.some((window) => !window.current())) {
      this.invalidate(this.invalid ?? 'A Desktop document changed during restart')
      throw new Error(this.invalid)
    }
  }

  reply(id: string, document: object | undefined, href: string, value: unknown): void {
    this.assertCurrent()
    const window = this.participants.find((candidate) => candidate.id === id)
    const reply = value as Partial<DesktopUpdateRestartReply> | null
    const waiting = this.waiting
    if (!window || window.document !== document || window.href !== href || !reply || !waiting
      || reply.protocol !== 1 || reply.attempt !== this.attempt || reply.phase !== waiting.phase
      || !waiting.remaining.has(id) || typeof reply.documentRevision !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(reply.documentRevision)
      || (waiting.phase !== 'prepare' && this.revisions.get(id) !== reply.documentRevision)
      || (reply.reason !== undefined && (typeof reply.reason !== 'string' || reply.reason.length > 1024))) {
      this.invalidate('A Desktop restart reply was missing, stale or for a different document')
      throw new Error(this.invalid)
    }
    const allowed = { prepare: ['ready', 'dirty', 'blocked'], confirm: ['save-all', 'later'], save: ['saved', 'blocked'], commit: ['ready', 'blocked'] }
    if (!allowed[waiting.phase].includes(String(reply.result))) {
      this.invalidate('A Desktop window returned an invalid restart result')
      throw new Error(this.invalid)
    }
    if (waiting.phase === 'prepare') this.revisions.set(id, reply.documentRevision)
    waiting.replies.set(id, reply as DesktopUpdateRestartReply)
    waiting.remaining.delete(id)
    if (!waiting.remaining.size) waiting.resolve(waiting.replies)
  }

  private async phase(phase: DesktopUpdateRestartReply['phase'], participants = this.participants): Promise<Map<string, DesktopUpdateRestartReply>> {
    this.assertCurrent()
    if (this.waiting) throw new Error('A Desktop restart phase is already pending')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise((resolve, reject) => {
        this.waiting = { phase, remaining: new Set(participants.map((window) => window.id)), replies: new Map(), resolve, reject }
        const deadline = new Date(Date.now() + 60_000).toISOString()
        timer = setTimeout(() => { this.invalidate('A Desktop window did not answer the restart request') }, 60_000)
        for (const window of participants) window.send({ protocol: 1, attempt: this.attempt, phase,
          offerSha256: this.offer.digest, version: this.offer.version, deadline })
      })
    } finally {
      if (timer) clearTimeout(timer)
      this.waiting = undefined
    }
  }

  async prepare(): Promise<void> {
    const prepared = await this.phase('prepare')
    if ([...prepared.values()].some((reply) => reply.result === 'blocked')) throw new Error('A Desktop window cannot safely restart')
    const dirty = this.participants.filter((window) => prepared.get(window.id)?.result === 'dirty')
    if (dirty.length) {
      const confirmed = await this.phase('confirm', this.participants.filter((window) => window.id === this.initiator))
      if (confirmed.get(this.initiator)?.result !== 'save-all') throw new Error('Desktop restart was postponed')
      const saved = await this.phase('save', dirty)
      if ([...saved.values()].some((reply) => reply.result !== 'saved')) throw new Error('A Desktop document could not be saved')
    }
    const committed = await this.phase('commit')
    if ([...committed.values()].some((reply) => reply.result !== 'ready')) throw new Error('A Desktop window could not commit its saved state')
    this.assertCurrent()
  }

  abort(): void {
    this.invalidate('Desktop restart was aborted')
    for (const window of this.participants) {
      if (window.current()) {
        try { window.send({ protocol: 1, attempt: this.attempt, phase: 'abort',
          offerSha256: this.offer.digest, version: this.offer.version, deadline: new Date().toISOString() }) }
        catch { /* Other live windows must still receive their abort. */ }
      }
    }
  }
}
