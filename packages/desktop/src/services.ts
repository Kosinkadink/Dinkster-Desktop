export type DesktopServices = 'production' | 'qa'

export function parseDesktopServices(argv: readonly string[]): DesktopServices {
  let selected: DesktopServices = 'production'
  let found = false
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument !== '--services' && !argument.startsWith('--services=')) continue
    const value = argument === '--services' ? argv[++index] : argument.slice('--services='.length)
    if (found || (value !== 'production' && value !== 'qa')) {
      throw new Error('Dinkster --services accepts production or qa, once per launch.')
    }
    selected = value
    found = true
  }
  return selected
}

export function desktopTitle(services: DesktopServices, development = false): string {
  if (services === 'qa') return 'Dinkster [QA]'
  return development ? 'Dinkster - Development - unpublished sources' : 'Dinkster'
}

export function machineStartUrl(url: unknown): string | undefined {
  if (typeof url !== 'string') return
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/start\?token=[\w-]{43}$/.exec(url)
  if (match && Number(match[1]) >= 1024 && Number(match[1]) <= 65535) return url
}

export function pendingSignInUrl(services: DesktopServices, payload: unknown): string | undefined {
  const reply = payload as { signedIn?: unknown; signIn?: { state?: unknown; machineSignIn?: unknown }; authorizationUrl?: unknown } | null
  if (reply?.signedIn !== false || reply.signIn?.state !== 'pending') return
  const url = reply.authorizationUrl
  if (typeof url !== 'string' || url.length > 8192) return
  if (reply.signIn.machineSignIn === true) return machineStartUrl(url)
  const issuer = services === 'qa' ? 'https://qa-id.dinkster.org' : 'https://id.dinkster.org'
  if (reply.signIn.machineSignIn !== undefined || !url.startsWith(`${issuer}/authorize?`)) return
  const parsed = new URL(url)
  if (parsed.href === url && !parsed.hash && parsed.searchParams.get('resource') === issuer
    && parsed.searchParams.get('response_type') === 'code' && parsed.searchParams.get('code_challenge_method') === 'S256'
    && /^http:\/\/127\.0\.0\.1:\d{4,5}\/callback$/.test(parsed.searchParams.get('redirect_uri') ?? '')) return url
}
