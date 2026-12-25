import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UpdateRestartBarrier, type UpdateWindowParticipant } from '../src/update-restart.js'
import type { DesktopUpdateRestartReply, DesktopUpdateRestartRequest } from '../src/types.js'

afterEach(() => vi.useRealTimers())

function fixture(respond: (id: string, request: DesktopUpdateRestartRequest) => Partial<DesktopUpdateRestartReply> | undefined) {
  const messages: { id: string; phase: string }[] = []
  let current = true
  let barrier: UpdateRestartBarrier
  const revisions = { primary: randomUUID(), detached: randomUUID() }
  const participants: UpdateWindowParticipant[] = Object.entries(revisions).map(([id, revision]) => {
    const document = {}
    const href = `http://127.0.0.1:3638/?window=${id}`
    return { id, document, href, current: () => current, send: (request) => {
      messages.push({ id, phase: request.phase })
      const result = respond(id, request)
      if (request.phase === 'abort' || !result) return
      try { barrier.reply(id, document, href, { protocol: 1, attempt: request.attempt,
        phase: request.phase, documentRevision: revision, ...result }) } catch { /* The pending barrier reports refusal. */ }
    } }
  })
  barrier = new UpdateRestartBarrier(participants, 'primary', { digest: 'a'.repeat(64), version: '2.0.0' })
  return { barrier, messages, replaceDocument: () => { current = false } }
}

describe('all-window Desktop restart', () => {
  it('confirms only in the initiating window, saves only dirty documents and commits every matching revision', async () => {
    const { barrier, messages } = fixture((id, request) => ({ result:
      request.phase === 'prepare' ? (id === 'detached' ? 'dirty' : 'ready')
        : request.phase === 'confirm' ? 'save-all' : request.phase === 'save' ? (id === 'detached' ? 'saved' : 'blocked') : 'ready' }))
    await barrier.prepare()
    expect(messages).toEqual([
      { id: 'primary', phase: 'prepare' }, { id: 'detached', phase: 'prepare' },
      { id: 'primary', phase: 'confirm' },
      { id: 'detached', phase: 'save' },
      { id: 'primary', phase: 'commit' }, { id: 'detached', phase: 'commit' },
    ])
    barrier.assertCurrent()
  })

  it.each(['blocked', 'later', 'save-failed', 'revision-changed'])('never commits unsafe document state: %s', async (failure) => {
    const { barrier, messages } = fixture((_id, request) => {
      if (request.phase === 'prepare') return { result: failure === 'blocked' ? 'blocked' : 'dirty' }
      if (request.phase === 'confirm') return { result: failure === 'later' ? 'later' : 'save-all' }
      if (request.phase === 'save') return { result: failure === 'save-failed' ? 'blocked' : 'saved',
        ...(failure === 'revision-changed' ? { documentRevision: randomUUID() } : {}) }
      return { result: 'ready' }
    })
    await expect(barrier.prepare()).rejects.toThrow()
    expect(messages.some((message) => message.phase === 'commit')).toBe(false)
    barrier.abort()
    expect(messages.slice(-2)).toEqual([{ id: 'primary', phase: 'abort' }, { id: 'detached', phase: 'abort' }])
  })

  it('commits clean windows without prompting or saving and rejects later lifecycle changes', async () => {
    const { barrier, messages, replaceDocument } = fixture(() => ({ result: 'ready' }))
    await barrier.prepare()
    expect(messages.map((message) => message.phase)).toEqual(['prepare', 'prepare', 'commit', 'commit'])
    replaceDocument()
    expect(() => barrier.assertCurrent()).toThrow('document changed')
  })

  it('requires every window before the deadline and rejects stale attempt replies', async () => {
    vi.useFakeTimers()
    const { barrier } = fixture((id) => id === 'primary' ? { result: 'ready' } : undefined)
    const pending = expect(barrier.prepare()).rejects.toThrow('did not answer')
    await vi.advanceTimersByTimeAsync(60_000)
    await pending
    const stale = fixture(() => ({ result: 'ready', attempt: randomUUID() }))
    await expect(stale.barrier.prepare()).rejects.toThrow('stale')
  })
})
