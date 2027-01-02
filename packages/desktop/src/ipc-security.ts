export function isCurrentAccountOrigin(origin: string, home: string, installationFrontend?: string): boolean {
  if (origin === home) return true
  if (!installationFrontend) return false
  try {
    const selected = new URL(installationFrontend)
    return selected.protocol === 'http:' && selected.hostname === '127.0.0.1' && selected.origin === origin
  } catch { return false }
}

export function isTrustedDesktopIpc(
  expectedSender: object | undefined,
  expectedMainFrame: object | undefined,
  expectedOrigin: string | undefined,
  sender: object,
  frame: { readonly url: string } | null,
): boolean {
  if (!expectedSender || !expectedMainFrame || !expectedOrigin || sender !== expectedSender || frame !== expectedMainFrame) return false
  try { return new URL(frame.url).origin === expectedOrigin } catch { return false }
}
