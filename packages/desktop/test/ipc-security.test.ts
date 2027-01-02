import { describe, expect, it } from 'vitest'
import { isCurrentAccountOrigin, isTrustedDesktopIpc } from '../src/ipc-security.js'

describe('desktop IPC sender binding', () => {
  it('allows account access from Home and only the currently selected installation editor', () => {
    const home = 'http://127.0.0.1:3638'
    const editor = 'http://127.0.0.1:3637'
    expect(isCurrentAccountOrigin(home, home)).toBe(true)
    expect(isCurrentAccountOrigin(editor, home, `${editor}/`)).toBe(true)
    expect(isCurrentAccountOrigin(editor, home)).toBe(false)
    expect(isCurrentAccountOrigin(editor, home, 'http://127.0.0.1:4000')).toBe(false)
    expect(isCurrentAccountOrigin('https://example.invalid', home, 'https://example.invalid/')).toBe(false)
  })

  it('accepts only the expected top frame at the loopback app origin', () => {
    const sender = {}
    const frame = { url: 'http://127.0.0.1:5000/settings' }
    expect(isTrustedDesktopIpc(sender, frame, 'http://127.0.0.1:5000', sender, frame)).toBe(true)
    expect(isTrustedDesktopIpc(sender, frame, 'http://127.0.0.1:5000', {}, frame)).toBe(false)
    expect(isTrustedDesktopIpc(sender, frame, 'http://127.0.0.1:5000', sender, { url: frame.url })).toBe(false)
    expect(isTrustedDesktopIpc(sender, frame, 'http://127.0.0.1:5000', sender, { url: 'https://attacker.invalid' })).toBe(false)
  })
})
