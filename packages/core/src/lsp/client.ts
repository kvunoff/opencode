import type { PlatformPath } from "node:path"
import { encodeFilePath } from "@opencode/util/path"
import { fileUriPath } from "./uri.js"

export interface Session {
  readonly write: (data: string) => void
  readonly kill: () => void
}

export interface SpawnInput {
  readonly command: readonly string[]
  readonly root: string
  readonly env: Record<string, string>
  readonly onStdout: (chunk: Uint8Array) => void
  readonly onStderr: (chunk: Uint8Array) => void
  readonly onExit: () => void
}

export interface Options {
  readonly command: readonly string[]
  readonly root: string
  readonly env?: Record<string, string>
  readonly initialization?: Record<string, unknown>
  readonly refresh?: "reopen" | "change"
  readonly timeoutMs?: number
  readonly initializationTimeoutMs?: number
  readonly path: PlatformPath
  readonly language: (file: string) => string
  readonly readFile: (file: string) => Promise<string>
  readonly spawn: (input: SpawnInput) => Promise<Session>
  readonly onStateChange?: () => void
  readonly onInitializeError?: () => void
  readonly onDispose?: () => void
}

export interface CheckOptions {
  readonly text?: string
  readonly timeoutMs?: number
  readonly mode?: "document" | "full"
}

export interface SyncResult {
  readonly uri: string
  readonly version: number
  readonly changed: boolean
}

type Pending = {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type Waiter = {
  readonly resolve: (value: unknown[]) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly expectedVersion?: number
  debounceTimer?: ReturnType<typeof setTimeout>
}

type Message = Record<string, unknown>

type ServerCapabilities = {
  readonly textDocumentSync?: number | { readonly openClose?: boolean; readonly change?: number }
  readonly diagnosticProvider?: unknown
  readonly [key: string]: unknown
}

type Registration = {
  readonly id: string
  readonly method: string
  readonly registerOptions?: { readonly identifier?: string; readonly workspaceDiagnostics?: boolean }
}

type PullEntry = {
  readonly seq: number
  readonly diagnostics: unknown[]
}

type PullScope =
  | {
      readonly kind: "workspace"
      readonly channel: string
      readonly generation: number
      readonly diagnostics: Map<string, PullEntry>
    }
  | {
      readonly kind: "document"
      readonly channel: string
      readonly uri: string
      readonly generation: number
      readonly diagnostics: Map<string, PullEntry>
    }

const DIAGNOSTICS_DEBOUNCE_MS = 150
const DIAGNOSTICS_DOCUMENT_WAIT_TIMEOUT_MS = 5_000
const DIAGNOSTICS_FULL_WAIT_TIMEOUT_MS = 10_000
const DIAGNOSTICS_REQUEST_TIMEOUT_MS = 3_000
const DIAGNOSTICS_SECONDARY_GRACE_MS = 100
const INITIALIZE_TIMEOUT_MS = 45_000
const SHUTDOWN_GRACE_MS = 300
const RETRY_DELAY_MS = 100

const FILE_CHANGE_CREATED = 1
const FILE_CHANGE_CHANGED = 2
const TEXT_DOCUMENT_SYNC_INCREMENTAL = 2
const TEXT_DOCUMENT_SYNC_NONE = 0

function record(value: unknown): Message | undefined {
  if (typeof value !== "object" || value === null) return undefined
  return value as Message
}

function frame(message: unknown) {
  const body = JSON.stringify(message)
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

function readFrames(state: { buffer: Buffer }, chunk: Buffer) {
  state.buffer = Buffer.concat([state.buffer, chunk])
  const messages: unknown[] = []
  for (;;) {
    const headerEnd = state.buffer.indexOf("\r\n\r\n")
    if (headerEnd < 0) return messages
    const header = state.buffer.subarray(0, headerEnd).toString()
    const match = /content-length:\s*(\d+)/i.exec(header)
    if (!match) {
      state.buffer = state.buffer.subarray(headerEnd + 4)
      continue
    }
    const length = Number(match[1])
    const bodyStart = headerEnd + 4
    if (state.buffer.length < bodyStart + length) return messages
    const body = state.buffer.subarray(bodyStart, bodyStart + length).toString()
    state.buffer = state.buffer.subarray(bodyStart + length)
    try {
      messages.push(JSON.parse(body))
    } catch {
      // Ignore a malformed frame; the pending request will time out with a useful error.
    }
  }
}

function isTransient(error: unknown) {
  if (!(error instanceof Error)) return false
  if ("code" in error && (error.code === -32801 || error.code === -32802)) return true
  return /content modified|server cancelled/i.test(error.message)
}

function endPosition(text: string) {
  const lines = text.split(/\r\n|\r|\n/)
  return { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 }
}

function configurationValue(settings: unknown, section?: string) {
  if (!settings) return null
  if (!section) return settings
  const result = section.split(".").reduce<unknown>((current, key) => {
    if (!current || typeof current !== "object" || !(key in current)) return undefined
    return (current as Record<string, unknown>)[key]
  }, settings)
  return result ?? null
}

function normalizeDiagnostic(raw: unknown) {
  const item = record(raw)
  if (!item) return undefined
  const range = record(item.range)
  const start = record(range?.start)
  const end = record(range?.end)
  if (
    !range ||
    !start ||
    !end ||
    typeof start.line !== "number" ||
    typeof start.character !== "number" ||
    typeof end.line !== "number" ||
    typeof end.character !== "number" ||
    typeof item.message !== "string"
  )
    return undefined
  const code =
    typeof item.code === "string" || typeof item.code === "number"
      ? item.code
      : item.code && typeof item.code === "object" && typeof (item.code as Record<string, unknown>).value === "number"
        ? ((item.code as Record<string, unknown>).value as number)
        : undefined
  return {
    range: {
      start: { line: start.line, character: start.character },
      end: { line: end.line, character: end.character },
    },
    // LSP defaults an omitted severity to Error (1).
    severity: typeof item.severity === "number" ? item.severity : 1,
    ...(code !== undefined ? { code } : {}),
    ...(typeof item.source === "string" ? { source: item.source } : {}),
    message: item.message,
  }
}

function normalizeDiagnostics(items: unknown) {
  if (!Array.isArray(items)) return []
  return items.flatMap((item) => {
    const normalized = normalizeDiagnostic(item)
    return normalized ? [normalized] : []
  })
}

function dedupeDiagnostics(items: unknown[]) {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = JSON.stringify(item)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * One language-server process for a root and server definition. The client owns the stdio JSON-RPC connection,
 * document synchronization, push and pull diagnostics, and request/response lifecycles.
 */
export class Client {
  readonly command: readonly string[]
  readonly root: string
  private readonly path: PlatformPath
  private readonly language: (file: string) => string
  private readonly env: Record<string, string>
  private readonly initializationOptions?: Record<string, unknown>
  private readonly refresh: "reopen" | "change"
  private readonly timeoutMs: number
  private readonly initializationTimeoutMs: number
  private readonly readFile: (file: string) => Promise<string>
  private readonly spawn: (input: SpawnInput) => Promise<Session>
  private readonly onStateChange?: () => void
  private readonly onInitializeError?: () => void
  private readonly onDispose?: () => void
  private session: Session | null = null
  private readonly state = { buffer: Buffer.alloc(0) }
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly pushDiagnostics = new Map<string, unknown[]>()
  private readonly pullDiagnostics = new Map<string, unknown[]>()
  private readonly pullScopes = new Map<string, PullScope>()
  private readonly pullCleared = new Map<string, number>()
  private pullClearedAll = 0
  private pullGeneration = 0
  private readonly published = new Map<string, { at: number; version?: number }>()
  private readonly waiters = new Map<string, Set<Waiter>>()
  private readonly opened = new Map<string, { version: number; text: string }>()
  private readonly registrations = new Map<string, Registration>()
  private readonly registrationListeners = new Set<() => void>()
  private readonly diagnosticListeners = new Set<(input: { path: string }) => void>()
  private stderr = ""
  private initializing: Promise<void> | undefined
  private initialized = false
  private staticPull = false
  private workspacePull = false
  private staticIdentifier: string | undefined
  private syncKind: number | undefined
  private dead = false
  private disposed = false
  private retired = false
  private active = 0

  constructor(options: Options) {
    this.command = options.command
    this.root = options.root
    this.path = options.path
    this.env = options.env ?? {}
    this.initializationOptions =
      options.initialization && Object.keys(options.initialization).length > 0 ? options.initialization : undefined
    this.refresh = options.refresh ?? "change"
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.initializationTimeoutMs = options.initializationTimeoutMs ?? INITIALIZE_TIMEOUT_MS
    this.language = options.language
    this.readFile = options.readFile
    this.spawn = options.spawn
    this.onStateChange = options.onStateChange
    this.onInitializeError = options.onInitializeError
    this.onDispose = options.onDispose
  }

  private notifyState() {
    try {
      this.onStateChange?.()
    } catch {
      // Status listeners must never interfere with the language server lifecycle.
    }
  }

  get running() {
    return this.session !== null && this.usable
  }

  get usable() {
    return !this.dead && !this.retired
  }

  private uri(file: string) {
    return `file://${encodeFilePath(file)}`
  }

  private async start() {
    if (this.session) return this.session
    this.stderr = ""
    let handle: Session | undefined
    let exited = false
    const session = await this.spawn({
      command: this.command,
      root: this.root,
      env: this.env,
      onStdout: (chunk) => {
        for (const message of readFrames(this.state, Buffer.from(chunk))) this.handle(message)
      },
      onStderr: (chunk) => {
        this.stderr = (this.stderr + Buffer.from(chunk).toString()).slice(-2000)
      },
      onExit: () => {
        exited = true
        if (!handle || this.session !== handle) return
        this.session = null
        this.fail(new Error(`language server exited. ${this.stderrTail()}`))
        this.notifyState()
      },
    })
    if (this.dead || this.retired) {
      session.kill()
      throw new Error("language server is no longer available")
    }
    if (exited) {
      session.kill()
      throw new Error(`language server exited. ${this.stderrTail()}`)
    }
    handle = session
    this.session = session
    this.notifyState()
    return session
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.dead = true
    const session = this.session
    if (session) {
      try {
        this.write({ jsonrpc: "2.0", id: this.nextId++, method: "shutdown", params: null })
        this.write({ jsonrpc: "2.0", method: "exit", params: null })
      } catch {
        // The server may already be gone; killing below covers it.
      }
    }
    this.session = null
    this.pushDiagnostics.clear()
    this.clearPullDiagnostics()
    this.published.clear()
    this.opened.clear()
    this.registrations.clear()
    this.registrationListeners.clear()
    this.diagnosticListeners.clear()
    this.state.buffer = Buffer.alloc(0)
    this.fail(new Error("language server disposed"), { keepDead: true })
    if (session) {
      this.notifyState()
      const timer = setTimeout(() => session.kill(), SHUTDOWN_GRACE_MS)
      ;(timer as { unref?: () => void }).unref?.()
    }
    try {
      this.onDispose?.()
    } catch {
      // Disposal observers must not break cleanup.
    }
  }

  retire() {
    if (this.retired) return
    this.retired = true
    if (this.active === 0 || this.dead) this.dispose()
  }

  private async use<T>(operation: () => Promise<T>) {
    if (this.dead || this.retired) throw new Error("language server is no longer available")
    this.active++
    try {
      return await operation()
    } finally {
      this.active--
      if (this.retired && this.active === 0) this.dispose()
    }
  }

  initialize() {
    return this.use(() => this.initializeSession())
  }

  private initializeSession() {
    if (this.initialized) return Promise.resolve()
    if (this.initializing) return this.initializing
    this.initializing = (async () => {
      try {
        await this.start()
        const rootUri = this.uri(this.root)
        const result = await this.send(
          "initialize",
          {
            processId: typeof process === "undefined" ? 0 : process.pid,
            rootUri,
            ...(this.initializationOptions ? { initializationOptions: this.initializationOptions } : {}),
            workspaceFolders: [{ uri: rootUri, name: this.path.basename(this.root) }],
            capabilities: {
              window: { workDoneProgress: true },
              workspace: {
                configuration: true,
                workspaceFolders: true,
                didChangeWatchedFiles: { dynamicRegistration: true },
                diagnostics: { refreshSupport: false },
              },
              textDocument: {
                synchronization: { didOpen: true, didChange: true, didClose: true },
                publishDiagnostics: { versionSupport: true },
                diagnostic: { dynamicRegistration: true, relatedDocumentSupport: true },
                definition: {},
                references: {},
                hover: {},
                documentSymbol: {},
                implementation: {},
                callHierarchy: {},
              },
            },
          },
          this.initializationTimeoutMs,
        )
        const capabilities = record(record(result)?.capabilities) as ServerCapabilities | undefined
        const provider = record(capabilities?.diagnosticProvider)
        this.staticPull = Boolean(capabilities?.diagnosticProvider)
        this.workspacePull = provider?.workspaceDiagnostics === true
        this.staticIdentifier =
          typeof provider?.identifier === "string" && provider.identifier.length > 0 ? provider.identifier : undefined
        this.syncKind = getSyncKind(capabilities)
        this.initialized = true
        this.notify({ jsonrpc: "2.0", method: "initialized", params: {} })
        if (this.initializationOptions) {
          this.notify({
            jsonrpc: "2.0",
            method: "workspace/didChangeConfiguration",
            params: { settings: this.initializationOptions },
          })
        }
      } catch (error) {
        try {
          this.onInitializeError?.()
        } catch {
          // Failure observers must not replace the initialization error.
        }
        this.dispose()
        throw error
      }
    })()
    return this.initializing
  }

  check(file: string, options?: CheckOptions) {
    return this.use(() => this.checkFile(file, options))
  }

  private async checkFile(file: string, options?: CheckOptions) {
    await this.initializeSession()
    const uri = this.uri(file)
    const mode = options?.mode ?? "document"
    const timeoutMs =
      options?.timeoutMs ??
      (this.staticPull || mode === "full"
        ? DIAGNOSTICS_FULL_WAIT_TIMEOUT_MS
        : DIAGNOSTICS_DOCUMENT_WAIT_TIMEOUT_MS)
    const text = options?.text ?? (await this.readFile(file))
    const open = this.opened.get(uri)
    const changed = !open || open.text !== text

    if (this.pullAvailable(mode)) {
      await this.syncDocument(file, text)
      return this.pull(uri, timeoutMs, mode)
    }

    if (!changed && this.pushDiagnostics.has(uri)) {
      return dedupeDiagnostics(this.pushDiagnostics.get(uri) ?? [])
    }

    const startedAt = Date.now()
    const expectedVersion = this.expectedVersion(uri, changed)
    const wait = this.waitForDiagnostics(uri, timeoutMs, expectedVersion)
    const registration = this.waitForRegistration(timeoutMs, () => this.pullAvailable(mode))
    try {
      const synced = await this.syncDocument(file, text)
      if (!synced.changed && this.pushDiagnostics.has(uri)) {
        registration.cancel()
        this.cancelWaiter(uri, wait.waiter)
        return dedupeDiagnostics(this.pushDiagnostics.get(uri) ?? [])
      }
      const winner = await Promise.race([
        wait.promise.then((diagnostics) => ({ type: "push" as const, diagnostics })),
        registration.promise.then((changed) => ({ type: "registration" as const, changed })),
      ])
      if (winner.type === "push") {
        registration.cancel()
        return dedupeDiagnostics(winner.diagnostics)
      }
      if (!winner.changed) {
        const diagnostics = await wait.promise
        return dedupeDiagnostics(diagnostics)
      }
      // The server registered diagnostics after the first check began; query pull now.
      this.cancelWaiter(uri, wait.waiter)
      const remaining = Math.max(1, timeoutMs - Math.max(0, Date.now() - startedAt))
      return this.pull(uri, remaining, mode)
    } catch (error) {
      registration.cancel()
      this.cancelWaiter(uri, wait.waiter)
      throw error
    }
  }

  private expectedVersion(uri: string, changed: boolean) {
    const open = this.opened.get(uri)
    if (!open) return 1
    if (!changed) return open.version
    return open.version + 1
  }

  private documentPullSupported() {
    for (const registration of this.registrations.values()) {
      if (registration.method === "textDocument/diagnostic") return true
    }
    return false
  }

  private workspacePullSupported() {
    if (this.workspacePull) return true
    for (const registration of this.registrations.values()) {
      if (
        registration.method === "textDocument/diagnostic" &&
        registration.registerOptions?.workspaceDiagnostics === true
      )
        return true
    }
    return false
  }

  private pullAvailable(mode: "document" | "full") {
    return this.staticPull || this.documentPullSupported() || (mode === "full" && this.workspacePullSupported())
  }

  position(file: string, line: number, character: number, text?: string) {
    return this.use(() => this.positionFile(file, line, character, text))
  }

  sync(file: string, text?: string) {
    return this.use(async () => {
      await this.initializeSession()
      return this.syncDocument(file, text)
    })
  }

  documentUri(file: string) {
    return this.uri(file)
  }

  cachedDiagnostics() {
    const files = new Map<string, unknown[]>()
    const uris = new Set([...this.pushDiagnostics.keys(), ...this.pullDiagnostics.keys()])
    for (const uri of uris) {
      const file = this.fileFromUri(uri)
      if (!file) continue
      const diagnostics = dedupeDiagnostics([
        ...(this.pushDiagnostics.get(uri) ?? []),
        ...(this.pullDiagnostics.get(uri) ?? []),
      ])
      if (diagnostics.length > 0) files.set(file, diagnostics)
    }
    return files
  }

  private fileFromUri(uri: string) {
    return fileUriPath(uri, this.path)
  }

  private async positionFile(file: string, line: number, character: number, text?: string) {
    if (!Number.isInteger(line) || !Number.isInteger(character)) {
      throw new Error(`Position line and character must be integers for ${file}`)
    }
    await this.initializeSession()
    await this.syncDocument(file, text)
    const open = this.opened.get(this.uri(file))
    if (open) {
      const lines = open.text.split(/\r\n|\r|\n/)
      if (line < 1 || line > lines.length) {
        throw new Error(`Line ${line} is out of range for ${file} (1-${lines.length})`)
      }
      const length = lines[line - 1]?.length ?? 0
      if (character < 1 || character > length + 1) {
        throw new Error(`Character ${character} is out of range for ${file} line ${line} (1-${length + 1})`)
      }
    }
    return {
      textDocument: { uri: this.uri(file) },
      position: { line: line - 1, character: character - 1 },
    }
  }

  request(method: string, params: unknown, timeoutMs = this.timeoutMs) {
    return this.use(() => this.requestMethod(method, params, timeoutMs))
  }

  private async requestMethod(method: string, params: unknown, timeoutMs: number) {
    await this.initializeSession()
    return this.send(method, params, timeoutMs)
  }

  private async send(method: string, params: unknown, timeoutMs = this.timeoutMs) {
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.write({ jsonrpc: "2.0", id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private write(message: unknown) {
    if (!this.session) throw new Error("language server is not running")
    this.session.write(frame(message))
  }

  private notify(message: unknown) {
    this.write(message)
  }

  private fail(error: Error, options?: { keepDead?: boolean }) {
    if (!options?.keepDead) this.dead = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const [uri, set] of this.waiters) {
      for (const waiter of set) {
        clearTimeout(waiter.timer)
        if (waiter.debounceTimer) clearTimeout(waiter.debounceTimer)
        waiter.reject(error)
      }
      this.waiters.delete(uri)
    }
  }

  private stderrTail() {
    return this.stderr
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-3)
      .join(" | ")
  }

  private addWaiter(uri: string, waiter: Waiter) {
    const set = this.waiters.get(uri)
    if (set) {
      set.add(waiter)
      return
    }
    this.waiters.set(uri, new Set([waiter]))
  }

  private removeWaiter(uri: string, waiter: Waiter) {
    const set = this.waiters.get(uri)
    if (!set) return
    set.delete(waiter)
    if (set.size === 0) this.waiters.delete(uri)
  }

  private cancelWaiter(uri: string, waiter: Waiter) {
    clearTimeout(waiter.timer)
    if (waiter.debounceTimer) clearTimeout(waiter.debounceTimer)
    this.removeWaiter(uri, waiter)
  }

  private handle(value: unknown) {
    const message = record(value)
    if (!message) return
    if (typeof message.method === "string") {
      if (message.method === "textDocument/publishDiagnostics") {
        this.handlePublishDiagnostics(message.params)
        return
      }
      if (message.id !== undefined) {
        this.handleServerRequest(message)
        return
      }
      return
    }
    if (typeof message.id !== "number") return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error) {
      const error = record(message.error)
      const failure = new Error(typeof error?.message === "string" ? error.message : "language server request failed")
      if (typeof error?.code === "number") Object.assign(failure, { code: error.code })
      pending.reject(failure)
      return
    }
    pending.resolve(message.result)
  }

  private handlePublishDiagnostics(raw: unknown) {
    const params = record(raw)
    const uri = params?.uri
    if (typeof uri !== "string") return
    const version = typeof params?.version === "number" ? params.version : undefined
    const open = this.opened.get(uri)
    if (version !== undefined && version !== open?.version) return
    const diagnostics = normalizeDiagnostics(Array.isArray(params?.diagnostics) ? params.diagnostics : [])
    this.pushDiagnostics.set(uri, diagnostics)
    this.published.set(uri, { at: Date.now(), ...(version !== undefined ? { version } : {}) })
    const waiters = this.waiters.get(uri)
    if (waiters) {
      for (const waiter of [...waiters]) {
        const matchesVersion =
          version === undefined || waiter.expectedVersion === undefined || version === waiter.expectedVersion
        if (!matchesVersion) continue
        // Wait for a short quiet period so rapid follow-up pushes (for example TypeScript's first open)
        // settle on the newest diagnostics instead of resolving with the first partial list.
        if (waiter.debounceTimer) clearTimeout(waiter.debounceTimer)
        const settle = setTimeout(() => {
          this.removeWaiter(uri, waiter)
          clearTimeout(waiter.timer)
          waiter.resolve(this.pushDiagnostics.get(uri) ?? diagnostics)
        }, DIAGNOSTICS_DEBOUNCE_MS)
        ;(settle as { unref?: () => void }).unref?.()
        waiter.debounceTimer = settle
      }
    }
    for (const listener of this.diagnosticListeners) listener({ path: uri })
  }

  private handleServerRequest(message: Message) {
    const method = String(message.method)
    const params = record(message.params)
    let result: unknown = null
    if (method === "workspace/configuration") {
      const items = Array.isArray(params?.items) ? params.items : []
      result = items.map((item) => configurationValue(this.initializationOptions, record(item)?.section as string | undefined))
    } else if (method === "workspace/workspaceFolders") {
      const rootUri = this.uri(this.root)
      result = [{ uri: rootUri, name: this.path.basename(this.root) }]
    } else if (method === "window/workDoneProgress/create") {
      result = null
    } else if (method === "client/registerCapability") {
      const registrations = Array.isArray(params?.registrations) ? params.registrations : []
      for (const raw of registrations) {
        const registration = record(raw)
        if (!registration || typeof registration.id !== "string" || typeof registration.method !== "string") continue
        const registerOptions = record(registration.registerOptions)
        this.registrations.set(registration.id, {
          id: registration.id,
          method: registration.method,
          ...(registerOptions
            ? {
                registerOptions: {
                  ...(typeof registerOptions.identifier === "string"
                    ? { identifier: registerOptions.identifier }
                    : {}),
                  ...(typeof registerOptions.workspaceDiagnostics === "boolean"
                    ? { workspaceDiagnostics: registerOptions.workspaceDiagnostics }
                    : {}),
                },
              }
            : {}),
        })
      }
      for (const listener of this.registrationListeners) listener()
      result = null
    } else if (method === "client/unregisterCapability") {
      const unregistrations = Array.isArray(params?.unregisterations)
        ? params.unregisterations
        : Array.isArray(params?.unregistrations)
          ? params.unregistrations
          : []
      for (const raw of unregistrations) {
        const item = record(raw)
        if (item && typeof item.id === "string") this.registrations.delete(item.id)
      }
      for (const listener of this.registrationListeners) listener()
      result = null
    } else if (method === "workspace/diagnostic/refresh") {
      result = null
    } else if (method === "workspace/applyEdit") {
      result = { applied: false, failureReason: "OpenCode does not apply server workspace edits" }
    }
    try {
      this.notify({ jsonrpc: "2.0", id: message.id, result })
    } catch {
      // The server may have exited while handling its request.
    }
  }

  private async syncDocument(file: string, text?: string): Promise<SyncResult> {
    const uri = this.uri(file)
    const desired = text ?? (await this.readFile(file))
    const open = this.opened.get(uri)

    if (!open) {
      this.pushDiagnostics.delete(uri)
      this.clearPullDiagnostics(uri)
      this.opened.set(uri, { version: 1, text: desired })
      this.sendWatchedFile(uri, FILE_CHANGE_CREATED)
      this.notify({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: {
          textDocument: { uri, languageId: this.language(file), version: 1, text: desired },
        },
      })
      return { uri, version: 1, changed: true }
    }

    if (open.text === desired) return { uri, version: open.version, changed: false }

    // Reopen cycles keep the version increasing, so a late publish from before didClose cannot match the new open.
    const version = open.version + 1
    this.rejectSupersededWaiters(uri, version)
    const reopen = this.refresh === "reopen" || this.syncKind === TEXT_DOCUMENT_SYNC_NONE
    if (reopen) {
      this.opened.set(uri, { version, text: desired })
      this.pushDiagnostics.delete(uri)
      this.clearPullDiagnostics(uri)
      this.sendWatchedFile(uri, FILE_CHANGE_CHANGED)
      this.notify({ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri } } })
      this.pushDiagnostics.delete(uri)
      this.notify({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: {
          textDocument: { uri, languageId: this.language(file), version, text: desired },
        },
      })
      return { uri, version, changed: true }
    }

    this.pushDiagnostics.delete(uri)
    this.clearPullDiagnostics(uri)
    this.sendWatchedFile(uri, FILE_CHANGE_CHANGED)
    this.opened.set(uri, { version, text: desired })
    this.notify({
      jsonrpc: "2.0",
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version },
        contentChanges:
          this.syncKind === TEXT_DOCUMENT_SYNC_INCREMENTAL
            ? [{ range: { start: { line: 0, character: 0 }, end: endPosition(open.text) }, text: desired }]
            : [{ text: desired }],
      },
    })
    return { uri, version, changed: true }
  }

  private rejectSupersededWaiters(uri: string, version: number) {
    const waiters = this.waiters.get(uri)
    if (!waiters) return
    for (const waiter of [...waiters]) {
      if (waiter.expectedVersion === undefined || waiter.expectedVersion >= version) continue
      this.cancelWaiter(uri, waiter)
      waiter.reject(new Error("Document changed while waiting for diagnostics"))
    }
  }

  private sendWatchedFile(uri: string, type: number) {
    try {
      this.notify({
        jsonrpc: "2.0",
        method: "workspace/didChangeWatchedFiles",
        params: { changes: [{ uri, type }] },
      })
    } catch {
      // A server that does not watch files ignores this notification.
    }
  }

  private waitForDiagnostics(uri: string, timeoutMs: number, expectedVersion?: number) {
    const waiter: Waiter = {
      resolve: () => {},
      reject: () => {},
      expectedVersion,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    }
    const promise = new Promise<unknown[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cancelWaiter(uri, waiter)
        reject(new Error(`No diagnostics from language server within ${timeoutMs}ms`))
      }, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      Object.assign(waiter, { resolve, reject, timer })
      this.addWaiter(uri, waiter)
    })
    return { promise, waiter, timer: waiter.timer }
  }

  private waitForRegistration(timeoutMs: number, ready: () => boolean) {
    let finished = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let finish: (value: boolean) => void = () => {}
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      this.registrationListeners.delete(listener)
    }
    const listener = () => {
      if (ready()) finish(true)
    }
    const promise = new Promise<boolean>((resolve) => {
      const finishValue = (value: boolean) => {
        if (finished) return
        finished = true
        cleanup()
        resolve(value)
      }
      finish = finishValue
      this.registrationListeners.add(listener)
      timer = setTimeout(() => finishValue(false), timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
    })
    const cancel = () => {
      if (finished) return
      finished = true
      cleanup()
    }
    return { promise, cancel }
  }

  private pullScopeKey(scope: Pick<PullScope, "kind" | "channel">, uri?: string) {
    return JSON.stringify([scope.kind, scope.channel, uri ?? ""])
  }

  private pullClearedAt(uri: string) {
    return Math.max(this.pullClearedAll, this.pullCleared.get(uri) ?? 0)
  }

  private clearPullDiagnostics(uri?: string) {
    if (uri === undefined) {
      this.pullGeneration++
      this.pullClearedAll = this.pullGeneration
      this.pullCleared.clear()
      this.pullScopes.clear()
      this.pullDiagnostics.clear()
      return
    }
    this.pullGeneration++
    this.pullCleared.set(uri, Math.max(this.pullCleared.get(uri) ?? 0, this.pullGeneration))
    for (const [key, scope] of this.pullScopes) {
      if (scope.kind === "document" && scope.uri === uri) {
        this.pullScopes.delete(key)
        continue
      }
      scope.diagnostics.delete(uri)
    }
    this.rebuildPullDiagnostics()
  }

  private rebuildPullDiagnostics() {
    const channels = new Map<string, Map<string, { seq: number; diagnostics: unknown[] }>>()
    for (const scope of this.pullScopes.values()) {
      let entries = channels.get(scope.channel)
      if (!entries) {
        entries = new Map()
        channels.set(scope.channel, entries)
      }
      for (const [uri, entry] of scope.diagnostics) {
        if (entry.seq <= this.pullClearedAt(uri)) continue
        const current = entries.get(uri)
        if (!current || entry.seq > current.seq) {
          entries.set(uri, { seq: entry.seq, diagnostics: entry.diagnostics.slice() })
        } else if (entry.seq === current.seq && entry.diagnostics.length > 0) {
          current.diagnostics.push(...entry.diagnostics)
        }
      }
    }
    const merged = new Map<string, unknown[]>()
    for (const entries of channels.values()) {
      for (const [uri, entry] of entries) {
        if (entry.diagnostics.length === 0) continue
        const existing = merged.get(uri) ?? []
        existing.push(...entry.diagnostics)
        merged.set(uri, existing)
      }
    }
    this.pullDiagnostics.clear()
    for (const [uri, diagnostics] of merged) {
      const unique = dedupeDiagnostics(diagnostics)
      if (unique.length > 0) this.pullDiagnostics.set(uri, unique)
    }
  }

  private async pull(uri: string, timeoutMs: number, mode: "document" | "full") {
    const deadline = Date.now() + timeoutMs
    const generation = ++this.pullGeneration
    let handled = false
    let failure: unknown
    const documentSupported = this.staticPull || this.documentPullSupported()
    const workspaceSupported = mode === "full" && this.workspacePullSupported()
    if (workspaceSupported) {
      try {
        await this.pullWorkspaceDiagnostics(deadline, generation)
        handled = true
      } catch (error) {
        failure = failure ?? error
      }
    }
    if (documentSupported) {
      try {
        await this.pullDocumentDiagnostics(uri, Math.max(1, deadline - Date.now()), generation)
        handled = true
      } catch (error) {
        failure = failure ?? error
      }
    }
    if (!handled) throw failure ?? new Error("Language server did not return diagnostics")
    return dedupeDiagnostics(this.pullDiagnostics.get(uri) ?? [])
  }

  private async collectPullRequests(
    requests: ReadonlyArray<{ readonly key: string; readonly request: Promise<unknown>; readonly primary?: boolean }>,
  ) {
    return new Promise<{
      successes: Array<{ readonly key: string; readonly value: unknown }>
      failures: unknown[]
    }>((resolve) => {
      const successes: Array<{ readonly key: string; readonly value: unknown }> = []
      const failures: unknown[] = []
      let remaining = requests.length
      let primaryPending = requests.filter((request) => request.primary).length
      let fullSuccess = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        resolve({ successes, failures })
      }
      const maybeFinish = () => {
        if (remaining === 0) return finish()
        if (finished || primaryPending > 0 || !fullSuccess || successes.length === 0 || timer) return
        timer = setTimeout(finish, DIAGNOSTICS_SECONDARY_GRACE_MS)
        ;(timer as { unref?: () => void }).unref?.()
      }
      for (const request of requests) {
        request.request.then(
          (value) => {
            remaining--
            if (request.primary) primaryPending--
            if (finished) return
            successes.push({ key: request.key, value })
            const report = record(value)
            if (report && report.kind !== "unchanged") fullSuccess = true
            maybeFinish()
          },
          (error) => {
            remaining--
            if (request.primary) primaryPending--
            if (finished) return
            failures.push(error)
            maybeFinish()
          },
        )
      }
      if (remaining === 0) finish()
    })
  }

  private updateDocumentPullScope(channel: string, uri: string, report: Record<string, unknown>, generation: number) {
    if (generation <= this.pullClearedAll || generation <= (this.pullCleared.get(uri) ?? 0)) return
    const workspace = this.pullScopes.get(this.pullScopeKey({ kind: "workspace", channel }))
    if (workspace && workspace.generation > generation) return
    const key = this.pullScopeKey({ kind: "document", channel }, uri)
    const previous = this.pullScopes.get(key)
    if (previous && previous.generation > generation) return
    const previousDiagnostics = previous?.kind === "document" ? previous.diagnostics : undefined
    const next = new Map<string, PullEntry>()
    if (Array.isArray(report.items)) {
      next.set(uri, { seq: generation, diagnostics: normalizeDiagnostics(report.items) })
    }
    const documents = record(report.relatedDocuments)
    if (documents) {
      for (const [target, raw] of Object.entries(documents)) {
        if (generation <= this.pullClearedAt(target)) continue
        const relatedReport = record(raw)
        if (!relatedReport) continue
        if (relatedReport.kind === "unchanged") {
          const previousEntry = previousDiagnostics?.get(target)
          if (previousEntry) {
            next.set(target, { seq: generation, diagnostics: previousEntry.diagnostics })
          }
          continue
        }
        if (Array.isArray(relatedReport.items)) {
          next.set(target, { seq: generation, diagnostics: normalizeDiagnostics(relatedReport.items) })
        }
      }
    }
    // Reinsert so this source is the most recent one when related documents overlap.
    this.pullScopes.delete(key)
    this.pullScopes.set(key, { kind: "document", channel, uri, generation, diagnostics: next })
  }

  private updateWorkspacePullScope(channel: string, report: Record<string, unknown>, generation: number) {
    if (generation <= this.pullClearedAll) return
    const key = this.pullScopeKey({ kind: "workspace", channel })
    const previous = this.pullScopes.get(key)
    if (previous && previous.generation > generation) return
    const previousDiagnostics = previous?.kind === "workspace" ? previous.diagnostics : undefined
    const next = new Map<string, PullEntry>()
    if (Array.isArray(report.items)) {
      for (const raw of report.items) {
        const item = record(raw)
        const target = item?.uri
        if (typeof target !== "string") continue
        if (generation <= this.pullClearedAt(target)) continue
        if (item?.kind === "unchanged") {
          const previousEntry = previousDiagnostics?.get(target)
          if (previousEntry) {
            next.set(target, { seq: generation, diagnostics: previousEntry.diagnostics })
          }
          continue
        }
        if (Array.isArray(item?.items)) {
          next.set(target, { seq: generation, diagnostics: normalizeDiagnostics(item.items) })
        }
      }
    }
    this.pullScopes.set(key, { kind: "workspace", channel, generation, diagnostics: next })
    // A full workspace report covers every document for this provider, so older document reports
    // from the same provider are stale. A document pull in this same call adds back its own report.
    for (const [otherKey, scope] of this.pullScopes) {
      if (
        otherKey !== key &&
        scope.kind === "document" &&
        scope.channel === channel &&
        scope.generation <= generation
      ) {
        this.pullScopes.delete(otherKey)
      }
    }
  }

  private async pullDocumentDiagnostics(uri: string, timeoutMs: number, generation: number) {
    const deadline = Date.now() + timeoutMs
    const identifiers = new Set<string>()
    if (this.staticPull && this.staticIdentifier) identifiers.add(this.staticIdentifier)
    for (const registration of this.registrations.values()) {
      if (registration.method !== "textDocument/diagnostic") continue
      if (registration.registerOptions?.identifier) identifiers.add(registration.registerOptions.identifier)
    }
    const requests = [
      { key: "", primary: true, request: this.requestPullDocument(uri, deadline) },
      ...[...identifiers].map((identifier) => ({
        key: identifier,
        request: this.requestPullDocument(uri, deadline, identifier),
      })),
    ]
    const settled = await this.collectPullRequests(requests)
    if (settled.successes.length > 0) {
      for (const success of settled.successes) {
        const report = record(success.value)
        if (!report) continue
        if (report.kind === "unchanged") continue
        this.updateDocumentPullScope(success.key, uri, report, generation)
      }
      this.rebuildPullDiagnostics()
      return
    }
    const failure = settled.failures[0]
    throw failure ?? new Error("Language server did not return diagnostics")
  }

  private async pullWorkspaceDiagnostics(deadline: number, generation: number) {
    const identifiers = new Set<string>()
    if (this.workspacePull && this.staticIdentifier) identifiers.add(this.staticIdentifier)
    for (const registration of this.registrations.values()) {
      if (
        registration.method === "textDocument/diagnostic" &&
        registration.registerOptions?.workspaceDiagnostics === true &&
        registration.registerOptions.identifier
      ) {
        identifiers.add(registration.registerOptions.identifier)
      }
    }
    const requests = [
      { key: "", primary: true, request: this.requestWorkspaceDiagnostic(deadline) },
      ...[...identifiers].map((identifier) => ({
        key: identifier,
        request: this.requestWorkspaceDiagnostic(deadline, identifier),
      })),
    ]
    const settled = await this.collectPullRequests(requests)
    if (settled.successes.length === 0) {
      const failure = settled.failures[0]
      throw failure ?? new Error("Language server did not return workspace diagnostics")
    }
    for (const success of settled.successes) {
      const report = record(success.value)
      if (!report) continue
      this.updateWorkspacePullScope(success.key, report, generation)
    }
    this.rebuildPullDiagnostics()
  }

  private async requestPullDocument(uri: string, deadline: number, identifier?: string) {
    return this.requestReport(
      "textDocument/diagnostic",
      {
        ...(identifier ? { identifier } : {}),
        textDocument: { uri },
      },
      deadline,
      true,
    )
  }

  private async requestWorkspaceDiagnostic(deadline: number, identifier?: string) {
    return this.requestReport(
      "workspace/diagnostic",
      {
        ...(identifier ? { identifier } : {}),
        previousResultIds: [],
      },
      deadline,
    )
  }

  private async requestReport(method: string, params: unknown, deadline: number, allowUnchanged = false) {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`No diagnostics from language server within timeout`)
      const requestTimeout = Math.min(DIAGNOSTICS_REQUEST_TIMEOUT_MS, remaining)
      try {
        const result = await this.send(method, params, requestTimeout)
        const report = record(result)
        if (!report) throw new Error("Language server returned an invalid diagnostic report")
        if (allowUnchanged && report.kind === "unchanged") return result
        if (!Array.isArray(report.items)) {
          throw new Error("Language server returned an invalid diagnostic report")
        }
        return result
      } catch (error) {
        if (!isTransient(error)) throw error
        const wait = Math.min(RETRY_DELAY_MS, Math.max(0, deadline - Date.now()))
        if (wait <= 0) throw error
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
  }

  async shutdown() {
    this.dispose()
  }
}

function getSyncKind(capabilities?: ServerCapabilities) {
  if (!capabilities) return undefined
  const sync = capabilities.textDocumentSync
  if (typeof sync === "number") return sync
  if (sync && typeof sync === "object") return sync.change ?? 1
  return undefined
}

export { normalizeDiagnostic, normalizeDiagnostics, dedupeDiagnostics }
