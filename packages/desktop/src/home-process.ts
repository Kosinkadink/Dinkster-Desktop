import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { open, mkdir } from 'node:fs/promises'
import { Agent, request } from 'node:http'
import { Socket } from 'node:net'
import { delimiter, dirname, isAbsolute, join, toNamespacedPath } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { acquireEnvironmentTools, type EnvironmentToolsInput } from './environment-tools.js'
import { LifecycleQueue } from './lifecycle-queue.js'

function requireOwnedConnection(child: ChildProcess, socket: Socket): void {
  const alive = (): boolean => !!child.pid && child.exitCode === null && child.signalCode === null && !child.killed && !socket.destroyed
  if (!alive() || socket.localAddress !== '127.0.0.1' || socket.remoteAddress !== '127.0.0.1'
    || !socket.localPort || !socket.remotePort) throw new Error('The owned Dinkster connection is no longer live')
  process.kill(child.pid!, 0)
}

export interface HomeStatus {
  readonly protocol: 1
  readonly role: 'home'
  readonly supervisor: { readonly pid: number }
  readonly instance?: string
  readonly frontend?: string
  readonly frontendKind?: string
  readonly installationFrontend?: string
  readonly state: string
  readonly open?: { readonly root: string; readonly engine: string }
  readonly homeId?: string
  readonly selectionEpoch?: number | null
  readonly execution?: {
    readonly project: { readonly id: string; readonly revision: number } | null
    readonly host: { readonly kind: string; readonly distribution: string | null }
    readonly installation: { readonly id: string; readonly root: string } | null
    readonly engine: { readonly name: string; readonly generation: number; readonly instance: string; readonly url: string } | null
    readonly filesystem: { readonly binding: string } | null
  } | null
}

export class HomeProcess {
  readonly url: string
  private started: { child: ChildProcess; pid: number; instance: string; updateOwner: string; tools: EnvironmentToolsInput | undefined } | undefined
  private readonly queue = new LifecycleQueue()

  constructor(private readonly options: {
    readonly port?: number
    readonly frontend: string
    readonly dataDirectory: string
    readonly tools: EnvironmentToolsInput
    readonly desktopVersion: string
    readonly python?: string
    readonly selectLauncher?: () => Promise<{ tools: EnvironmentToolsInput; python: string } | undefined>
  }) {
    const port = options.port ?? 3638
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Dinkster process port')
    this.url = `http://127.0.0.1:${port}`
  }

  private json(path: string, method: 'GET' | 'POST', agent?: Agent, body?: unknown, updateOwner?: string): Promise<{ ok: boolean; value: unknown; socket: Socket }> {
    return new Promise((resolve, reject) => {
      const pending = request(new URL(path, this.url), {
        method, agent: agent ?? false, headers: {
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(updateOwner === undefined ? {} : { 'X-Dinkster-Desktop-Owner': updateOwner }),
        },
        signal: AbortSignal.timeout(method === 'GET' ? 2000 : 300_000),
      }, (response) => {
        const socket = response.socket
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('error', reject)
        response.on('end', () => {
          try { resolve({ ok: response.statusCode === 200, value: JSON.parse(Buffer.concat(chunks).toString()), socket }) }
          catch (error) { reject(error) }
        })
      })
      pending.on('error', reject)
      pending.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }

  status(): Promise<HomeStatus | undefined> {
    return this.readStatus()
  }

  get owned(): boolean { return this.started !== undefined }
  get launcherTools(): EnvironmentToolsInput | undefined { return this.started?.tools }

  async ownedStatus(project?: string): Promise<HomeStatus> {
    const owner = this.started
    if (!owner) throw new Error('Native file access requires a Dinkster process started by this app')
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    try {
      const status = await this.readStatus(agent, project, owner)
      if (!status) throw new Error('The owned Dinkster process is no longer available')
      return status
    } finally { agent.destroy() }
  }

  private async ownedRequest(path: string, method: 'GET' | 'POST', open?: { root: string; engine: 'main' }) {
    const owner = this.started
    if (!owner) throw new Error('This request requires an owned Home')
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    try {
      const status = await this.readStatus(agent, undefined, owner)
      if (!status?.homeId || !['ready', 'stopped'].includes(status.state)) throw new Error('Home is not available')
      agent.createConnection = (_options, callback) => {
        callback?.(new Error('The owned Home connection closed'), new Socket())
        return undefined
      }
      if (open) {
        if (status.state !== 'stopped' || status.open || status.selectionEpoch !== null) {
          throw new Error('Dedicated Home must start without another installation open')
        }
        // An empty Home can still adopt an engine started outside this Desktop.
        const facts = await this.json(`/supervisor/installations/facts?root=${encodeURIComponent(open.root)}`, 'GET', agent)
        requireOwnedConnection(owner.child, facts.socket)
        const installation = facts.value as { root?: unknown; engines?: unknown } | null
        if (this.started !== owner || !facts.ok || installation?.root !== open.root || !Array.isArray(installation.engines)
          || installation.engines.some(engine => engine?.state !== 'stopped')) {
          throw new Error('Home setup requires all engines in this installation to be stopped. Quit the running engines and try again.')
        }
      }
      const response = await this.json(path, method, agent, open, method === 'POST' && !open ? owner.updateOwner : undefined)
      requireOwnedConnection(owner.child, response.socket)
      if (this.started !== owner) throw new Error('The owned Home process changed')
      return { status, ok: response.ok, value: response.value }
    } finally { agent.destroy() }
  }

  async openHomeSetup(root: string): Promise<void> {
    if (!isAbsolute(root) || root !== process.env['DINKSTER_HOME_RUN_ROOT']) throw new Error('Invalid dedicated Home installation')
    const { ok } = await this.ownedRequest('/supervisor/engine', 'POST', { root, engine: 'main' })
    if (!ok) throw new Error('Cannot open the dedicated Home installation')
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      const status = await this.ownedStatus()
      if (status.open?.root !== root || status.open.engine !== 'main' || status.state === 'failed') break
      if (status.state === 'ready') return
      await setTimeout(250)
    }
    throw new Error('Dedicated Home did not become ready')
  }

  /** A project can be opened while execution and native file authority are absent. */
  async ownedProjectHealth(project: string): Promise<HomeStatus> {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(project)) throw new Error('Invalid owned Home project')
    const { status, ok, value } = await this.ownedRequest(`/api/projects/${project}`, 'GET')
    const record = (value as { project?: { id?: unknown; revision?: unknown; deleted?: unknown } } | null)?.project
    if (!ok || record?.id !== project || record.deleted !== false
      || !Number.isSafeInteger(record.revision) || Number(record.revision) < 1) throw new Error('Home could not confirm the opened project')
    return status
  }

  async stableTools(): Promise<string | null> {
    const { ok, value } = await this.ownedRequest('/supervisor/desktop-update/tools', 'POST')
    const envelope = (value as { envelope?: unknown } | null)?.envelope
    if (!ok || (envelope !== null && typeof envelope !== 'string')) throw new Error('Home could not verify Stable tools')
    return envelope
  }

  private async statusResponse(agent?: Agent, project?: string) {
    let response: { ok: boolean; value: unknown; socket: Socket }
    try {
      response = await this.json(`/supervisor/status${project === undefined ? '' : `?${new URLSearchParams({ project })}`}`, 'GET', agent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return undefined
      throw error
    }
    const value = response.value as Partial<HomeStatus> | null
    if (!response.ok || !value || value.protocol !== 1 || value.role !== 'home'
      || !Number.isSafeInteger(value.supervisor?.pid) || value.supervisor!.pid <= 0) {
      throw new Error('The selected port does not answer as the Dinkster process')
    }
    return { status: value as HomeStatus, socket: response.socket }
  }

  private async readStatus(agent?: Agent, project?: string, owner?: NonNullable<HomeProcess['started']>): Promise<HomeStatus | undefined> {
    const response = await this.statusResponse(agent, project)
    if (!response) return undefined
    if (owner) {
      requireOwnedConnection(owner.child, response.socket)
      if (this.started !== owner || response.status.supervisor.pid !== owner.pid || response.status.instance !== owner.instance) {
        throw new Error('The owned Dinkster process identity changed')
      }
    }
    return response.status
  }

  start(): Promise<HomeStatus> {
    return this.queue.run(() => this.startProcess())
  }

  private async startProcess(): Promise<HomeStatus> {
    const running = await this.status()
    if (running) return running
    const launcher = await this.options.selectLauncher?.()
    const python = launcher?.python ?? this.options.python ?? (await acquireEnvironmentTools({ ...this.options.tools,
      cacheRoot: this.options.tools.cacheRoot ?? join(this.options.dataDirectory, 'home-tools'),
    })).python
    if (!isAbsolute(python)) throw new Error('The Dinkster tools interpreter must be absolute')
    // Tools acquisition can take long enough for the command-line launcher to win.
    const raced = await this.status()
    if (raced) return raced
    await mkdir(this.options.dataDirectory, { recursive: true })
    const log = await open(join(this.options.dataDirectory, 'home.log'), 'a')
    const instance = randomUUID()
    const updateOwner = randomUUID()
    let failure: Error | undefined
    let child: ChildProcess | undefined
    try {
      const environment = { ...process.env }
      environment['DINKSTER_DESKTOP_UPDATE_OWNER'] = updateOwner
      environment['DINKSTER_DESKTOP_VERSION'] = this.options.desktopVersion
      if (process.platform === 'win32') environment['DINKSTER_DESKTOP_WSL_CONTEXT'] = join(this.options.dataDirectory, 'wsl-context.json')
      const hostPath = Object.entries(environment).find(([name]) => name.toLowerCase() === 'path')?.[1]
      for (const name of Object.keys(environment)) if (name.toLowerCase() === 'path' || /^PYTHON/i.test(name)) delete environment[name]
      const toolsPath = [dirname(python), ...(process.platform === 'win32' ? [join(dirname(python), 'Scripts')] : [])].join(delimiter)
      environment['PATH'] = hostPath ? `${toolsPath}${delimiter}${hostPath}` : toolsPath
      child = spawn(toNamespacedPath(python), ['-I', '-B', '-m', 'dinkster_supervisor.home',
        ...(environment['DINKSTER_HOME_RUN_ROOT'] ? ['--host', '127.0.0.1', '--installation-frontend-port', '0'] : []),
        '--port', new URL(this.url).port, '--frontend-root', this.options.frontend, '--instance', instance], {
        env: environment, cwd: dirname(python), detached: true, windowsHide: true,
        stdio: ['ignore', log.fd, log.fd],
      })
      child.on('error', (error) => { failure = error })
      child.unref()
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const status = await this.status()
        if (status) {
          if (status.instance === instance && status.supervisor.pid === child.pid) {
            this.started = { child, pid: status.supervisor.pid, instance, updateOwner, tools: launcher?.tools }
          } else child.kill()
          return status
        }
        if (failure) throw failure
        if (child.exitCode !== null) throw new Error('Dinkster did not start; inspect home.log')
        await setTimeout(50)
      }
      throw new Error('Dinkster did not become ready; inspect home.log')
    } catch (error) {
      // No page has loaded yet, so this child has not been asked to open an engine.
      child?.kill()
      throw error
    } finally {
      await log.close()
    }
  }

  stop(): Promise<void> {
    return this.queue.run(() => this.stopProcess())
  }

  /** Retain the verified owned connection throughout prepare, commit and exit. */
  update(attempt: string, offerSha256: string, action: (commitAndStop: () => Promise<void>) => Promise<void>): Promise<void> {
    return this.queue.run(async () => {
      const owner = this.started
      if (!owner) throw new Error('An adopted Home cannot participate in Desktop restart')
      const agent = new Agent({ keepAlive: true, maxSockets: 1 })
      let authority: { protocol: 1; attempt: string; token: string; epoch: number } | undefined
      let committed = false
      let heartbeat: ReturnType<typeof globalThis.setInterval> | undefined
      let heartbeatPending: Promise<void> | undefined
      let heartbeatFailure: unknown
      let connectionLost = false
      const stopHeartbeat = async (): Promise<void> => {
        if (heartbeat) clearInterval(heartbeat)
        heartbeat = undefined
        await heartbeatPending
      }
      const check = (response: { ok: boolean; value: unknown; socket: Socket }, preparing = false): Record<string, unknown> => {
        requireOwnedConnection(owner.child, response.socket)
        const row = response.value as Record<string, unknown> | null
        if (!response.ok || this.started !== owner || !row || row['protocol'] !== 1 || row['attempt'] !== attempt
          || row['homeInstance'] !== owner.instance || row['supervisorPid'] !== owner.pid
          || !Number.isSafeInteger(row['epoch']) || !Array.isArray(row['blockers'])
          || row['blockers'].some((value) => typeof value !== 'string')) throw new Error('Home update identity or protocol differs')
        if (!preparing && (row['token'] !== undefined
          || !['prepared', 'committing', 'stopped', 'aborted', 'failed'].includes(String(row['state']))
          || !Array.isArray(row['stopped']) || row['stopped'].some((value: unknown) => {
            const engine = value as Record<string, unknown> | null
            return !engine || ['root', 'engine', 'instance'].some((key) => typeof engine[key] !== 'string' || !engine[key])
              || !Number.isSafeInteger(engine['pid']) || Number(engine['pid']) <= 0
          }))) throw new Error('Home did not prove a valid update stop result')
        return row
      }
      const readUpdateStatus = async (): Promise<Record<string, unknown>> => {
        if (!connectionLost) {
          try { return check(await this.json(`/supervisor/desktop-update/status?${new URLSearchParams({ attempt })}`, 'GET', agent, undefined, owner.updateOwner)) }
          catch { connectionLost = true }
        }
        // A replacement connection can resolve the stop outcome, never carry
        // commit, abort or shutdown. Verify the tracked child before sending
        // the private owner header, and forbid reconnecting during the lookup.
        const recovery = new Agent({ keepAlive: true, maxSockets: 1 })
        try {
          if (!await this.readStatus(recovery, undefined, owner)) throw new Error('The owned Home is unavailable for update recovery')
          recovery.createConnection = (_options, callback) => {
            callback?.(new Error('The Home recovery connection closed'), new Socket())
            return undefined
          }
          return check(await this.json(`/supervisor/desktop-update/status?${new URLSearchParams({ attempt })}`, 'GET', recovery, undefined, owner.updateOwner))
        } finally { recovery.destroy() }
      }
      try {
        await this.readStatus(agent, undefined, owner)
        agent.createConnection = (_options, callback) => {
          callback?.(new Error('The owned Home update connection closed'), new Socket())
          return undefined
        }
        const prepared = check(await this.json('/supervisor/desktop-update/prepare', 'POST', agent,
          { protocol: 1, attempt, offerSha256, desktopPid: process.pid, homeInstance: owner.instance }, owner.updateOwner), true)
        if (prepared['state'] !== 'prepared' || typeof prepared['token'] !== 'string' || !prepared['token']
          || prepared['blockers'] instanceof Array && prepared['blockers'].length
          || typeof prepared['expiresAt'] !== 'string' || Date.parse(prepared['expiresAt']) <= Date.now()
          || !Number.isFinite(Date.parse(String(prepared['expiresAt'])))) throw new Error('Home is busy or cannot freeze all update writers')
        authority = { protocol: 1, attempt, token: prepared['token'], epoch: Number(prepared['epoch']) }
        // Keep the owned socket alive while the user decides or saves. Never
        // reconnect to a port whose original owner may have disappeared.
        heartbeat = globalThis.setInterval(() => {
          if (heartbeatPending) return
          heartbeatPending = this.json(`/supervisor/desktop-update/status?${new URLSearchParams({ attempt })}`, 'GET', agent, undefined, owner.updateOwner)
            .then((response) => {
              const row = check(response)
              if (row['epoch'] !== authority!.epoch || row['state'] !== 'prepared' || (row['blockers'] as unknown[]).length) throw new Error('Home update preparation changed while documents were saving')
            }).catch((error: unknown) => { heartbeatFailure = error }).finally(() => { heartbeatPending = undefined })
        }, 1000)
        await action(async () => {
          await stopHeartbeat()
          if (heartbeatFailure) throw new Error('The owned Home update session was lost before commit')
          if (committed || Date.parse(String(prepared['expiresAt'])) <= Date.now()) throw new Error('Home update preparation expired or was consumed')
          committed = true
          let result: Record<string, unknown>
          try { result = check(await this.json('/supervisor/desktop-update/commit', 'POST', agent, authority, owner.updateOwner)) }
          catch { result = await readUpdateStatus() }
          const stopDeadline = Date.now() + 300_000
          while (result['epoch'] === authority!.epoch && result['state'] === 'committing' && Date.now() < stopDeadline) {
            await setTimeout(250)
            result = await readUpdateStatus()
          }
          if (result['epoch'] !== authority!.epoch || result['state'] !== 'stopped'
            || !Array.isArray(result['stopped']) || (result['blockers'] as unknown[]).length) throw new Error('Home did not prove every owned engine stopped; inspect recovery before retrying')
          if (connectionLost) throw new Error('Home stopped its engines but its update connection was lost. No installer started. Try restarting the update again.')
          const response = await this.json('/supervisor/shutdown', 'POST', agent, undefined, owner.updateOwner)
          if (!response.ok || (response.value as { status?: string } | null)?.status !== 'stopped') throw new Error('Home refused its final owned shutdown')
          const deadline = Date.now() + 15_000
          while (owner.child.exitCode === null && owner.child.signalCode === null && Date.now() < deadline) await setTimeout(25)
          if (owner.child.exitCode === null && owner.child.signalCode === null) throw new Error('The owned Home child did not exit')
          this.started = undefined
        })
      } finally {
        try {
          await stopHeartbeat()
          if (authority && !committed) {
            const response = await this.json('/supervisor/desktop-update/abort', 'POST', agent, authority, owner.updateOwner)
            const value = check(response)
            if (value['state'] !== 'aborted' || value['epoch'] !== authority.epoch
              || (value['blockers'] as unknown[]).length) throw new Error('Home update abort could not be confirmed')
          }
        } finally { agent.destroy() }
      }
    })
  }

  private async stopProcess(): Promise<void> {
    if (!this.started) return
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    try {
      // Status can start WSL installation discovery. Use the first answer rather
      // than forcing another scan. Only retry an expired read, never the POST.
      const probe = await this.statusResponse(agent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ABORT_ERR') throw error
        return this.statusResponse(agent)
      })
      if (!probe || probe.status.instance !== this.started.instance || probe.status.supervisor.pid !== this.started.pid) {
        this.started = undefined
        return
      }
      requireOwnedConnection(this.started.child, probe.socket)
      // Shutdown must use the connection that answered status. A new connection
      // could reach an unrelated process that replaced it on the same port.
      agent.createConnection = (_options, callback) => {
        callback?.(new Error('The owned Dinkster process connection closed before shutdown'), new Socket())
        return undefined
      }
      const response = await this.json('/supervisor/shutdown', 'POST', agent)
      const result = response.value as { status?: string } | null
      if (!response.ok || result?.status !== 'stopped') throw new Error('Dinkster did not stop every engine it started')
      this.started = undefined
    } finally {
      agent.destroy()
    }
  }
}
