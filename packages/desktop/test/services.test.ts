import { expect, it, vi } from 'vitest'
import { desktopTitle, parseDesktopServices, pendingSignInUrl } from '../src/services.js'

it('opens only the pending machine start or the selected issuer authorization', () => {
  const start = `http://127.0.0.1:48211/start?token=${'A'.repeat(43)}`
  const pending = { signedIn: false, signIn: { state: 'pending', machineSignIn: true }, authorizationUrl: start }
  expect(pendingSignInUrl('qa', pending)).toBe(start)
  expect(pendingSignInUrl('qa', { ...pending, signedIn: true })).toBeUndefined()
  expect(pendingSignInUrl('qa', { ...pending, signIn: { state: 'idle', machineSignIn: true } })).toBeUndefined()
  for (const url of [start + '&other=1', start + '#', start.slice(0, -1), start.replace('48211', '65536'),
    start.replace('127.0.0.1', '127.0.0.1@example.org'), start.replace('/start', '/callback'), 'file:///tmp/test']) {
    expect(pendingSignInUrl('qa', { ...pending, authorizationUrl: url })).toBeUndefined()
  }
  const url = 'https://qa-id.dinkster.org/authorize?resource=https%3A%2F%2Fqa-id.dinkster.org&response_type=code&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A48211%2Fcallback'
  const browser = { signedIn: false, signIn: { state: 'pending' }, authorizationUrl: url }
  expect(pendingSignInUrl('qa', browser)).toBe(url)
  expect(pendingSignInUrl('production', browser)).toBeUndefined()
  expect(pendingSignInUrl('qa', { ...pending, authorizationUrl: url })).toBeUndefined()
})

it('selects services only from startup arguments and preserves production defaults', () => {
  vi.stubEnv('DINKSTER_SERVICES', 'qa')
  try {
    expect(parseDesktopServices(['desktop'])).toBe('production')
    expect(parseDesktopServices(['desktop', '--services=qa'])).toBe('qa')
    expect(parseDesktopServices(['desktop', '--services', 'production'])).toBe('production')
    for (const argv of [['--services=custom'], ['--services'], ['--services=qa', '--services=production']]) {
      expect(() => parseDesktopServices(argv)).toThrow('production or qa')
    }
    expect(desktopTitle('qa', true)).toBe('Dinkster [QA]')
    expect(desktopTitle('production')).toBe('Dinkster')
    expect(desktopTitle('production', true)).toBe('Dinkster - Development - unpublished sources')
  } finally { vi.unstubAllEnvs() }
})
