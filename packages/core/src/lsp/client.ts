import type { PlatformPath } from "node:path"
import { encodeFilePath } from "@opencode/util/path"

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
}

export interface CheckOptions {
  readonly text?: string
  readonly timeoutMs?: number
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

const DIAGNOSTICS_DOCUMENT_WAIT_TIMEOUT_MS = 5_000
const DIAGNOSTICS_FULL_WAIT_TIMEOUT_MS = 10_000
const DIAGNOSTICS_REQUEST_TIMEOUT_MS = 3_000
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
    ...(typeof item.severity === "number" ? { severity: item.severity } : {}),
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
  private session: Session | null = null
  private readonly state = { buffer: Buffer.alloc(0) }
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly pushDiagnostics = new Map<string, unknown[]>()
  private readonly pullDiagnostics = new Map<string, unknown[]>()
  private readonly published = new Map<string, { at: number; version?: number }>()
  private readonly waiters = new Map<string, Set<Waiter>>()
  private readonly opened = new Map<string, { version: number; text: string }>()
  private readonly registrations = new Map<string, Registration>()
  private readonly registrationListeners = new Set<() => void>()
  private readonly diagnosticListeners = new Set<(input: { path: string }) => void>()
  private stderr = ""
  private initializing: Promise<void> | undefined
  private initialized = false
  private pull = false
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
    this.initializationOptions = options.initialization
    this.refresh = options.refresh ?? "change"
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.initializationTimeoutMs = options.initializationTimeoutMs ?? INITIALIZE_TIMEOUT_MS
    this.language = options.language
    this.readFile = options.readFile
    this.spawn = options.spawn
    this.onStateChange = options.onStateChange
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
    this.fail(new Error("language server disposed"), { keepDead: true })
    if (session) {
      this.notifyState()
      const timer = setTimeout(() => session.kill(), SHUTDOWN_GRACE_MS)
      ;(timer as { unref?: () => void }).unref?.()
    }
  }

  retire() {
    if (this.retired || this.dead) return
    this.retired = true
    if (this.active === 0) this.dispose()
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
        this.pull = Boolean(capabilities?.diagnosticProvider)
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
    const timeoutMs =
      options?.timeoutMs ??
      (this.pull ? DIAGNOSTICS_FULL_WAIT_TIMEOUT_MS : DIAGNOSTICS_DOCUMENT_WAIT_TIMEOUT_MS)
    const text = options?.text ?? (await this.readFile(file))
    const open = this.opened.get(uri)
    const changed = !open || open.text !== text

    if (this.pull || this.documentPullSupported()) {
      await this.syncDocument(file, text)
      const pull = await this.pullDocumentDiagnostics(uri, timeoutMs)
      this.pullDiagnostics.set(uri, pull)
      return dedupeDiagnostics(pull)
    }

    if (!changed && this.pushDiagnostics.has(uri)) {
      return dedupeDiagnostics(this.pushDiagnostics.get(uri) ?? [])
    }

    const expectedVersion = this.expectedVersion(uri, changed)
    const wait = this.waitForDiagnostics(uri, timeoutMs, expectedVersion)
    try {
      const synced = await this.syncDocument(file, text)
      if (!synced.changed && this.pushDiagnostics.has(uri)) {
        this.removeWatcher(uri, wait.waiter)
        wait.waiter.timer && clearTimeout(wait.waiter.timer)
        return dedupeDiagnostics(this.pushDiagnostics.get(uri) ?? [])
      }
      const diagnostics = await wait.promise
      return dedupeDiagnostics(diagnostics)
    } catch (error) {
      clearTimeout(wait.waiter.timer)
      this.removeWaiter(uri, wait.waiter)
      throw error
    }
  }

  private expectedVersion(uri: string, changed: boolean) {
    const open = this.opened.get(uri)
    if (!open) return 1
    if (!changed) return open.version
    if (this.refresh === "reopen" || this.syncKind === TEXT_DOCUMENT_SYNC_NONE) return 1
    return open.version + 1
  }

  private documentPullSupported() {
    for (const registration of this.registrations.values()) {
      if (
        registration.method === "textDocument/diagnostic" &&
        registration.registerOptions?.workspaceDiagnostics !== true
      )
        return true
    }
    return false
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

  private async positionFile(file: string, line: number, character: number, text?: string) {
    await this.initializeSession()
    await this.syncDocument(file, text)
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

  private removeWatcher(uri: string, waiter: Waiter) {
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
    const diagnostics = normalizeDiagnostics(Array.isArray(params?.diagnostics) ? params.diagnostics : [])
    const version = typeof params?.version === "number" ? params.version : undefined
    this.pushDiagnostics.set(uri, diagnostics)
    this.published.set(uri, { at: Date.now(), ...(version !== undefined ? { version } : {}) })
    const waiters = this.waiters.get(uri)
    if (waiters) {
      for (const waiter of [...waiters]) {
        if (
          version !== undefined &&
          waiter.expectedVersion !== undefined &&
          version === waiter.expectedVersion
        ) {
          this.removeWaiter(uri, waiter)
          clearTimeout(waiter.timer)
          waiter.resolve(diagnostics)
          continue
        }
        if (version === undefined || waiter.expectedVersion === undefined) {
          this.removeWaiter(uri, waiter)
          clearTimeout(waiter.timer)
          waiter.resolve(diagnostics)
        }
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
      this.pullDiagnostics.delete(uri)
      this.sendWatchedFile(uri, FILE_CHANGE_CREATED)
      this.notify({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: {
          textDocument: { uri, languageId: this.language(file), version: 1, text: desired },
        },
      })
      this.opened.set(uri, { version: 1, text: desired })
      return { uri, version: 1, changed: true }
    }

    if (open.text === desired) return { uri, version: open.version, changed: false }

    const reopen = this.refresh === "reopen" || this.syncKind === TEXT_DOCUMENT_SYNC_NONE
    if (reopen) {
      this.notify({ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri } } })
      this.opened.delete(uri)
      this.pushDiagnostics.delete(uri)
      this.pullDiagnostics.delete(uri)
      return this.syncDocument(file, desired)
    }

    const version = open.version + 1
    this.sendWatchedFile(uri, FILE_CHANGE_CHANGED)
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
    this.opened.set(uri, { version, text: desired })
    return { uri, version, changed: true }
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
        this.removeWaiter(uri, waiter)
        reject(new Error(`No diagnostics from language server within ${timeoutMs}ms`))
      }, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      Object.assign(waiter, { resolve, reject, timer })
      this.addWaiter(uri, waiter)
    })
    return { promise, waiter, timer: waiter.timer }
  }

  private async pullDocumentDiagnostics(uri: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs
    const identifiers = [
      ...new Set(
        [...this.registrations.values()]
          .filter(
            (registration) =>
              registration.method === "textDocument/diagnostic" &&
              registration.registerOptions?.workspaceDiagnostics !== true,
          )
          .flatMap((registration) => (registration.registerOptions?.identifier ? [registration.registerOptions.identifier] : [])),
      ),
    ]
    const requests: Promise<unknown>[] = [this.requestPullDocument(uri, deadline)]
    for (const identifier of identifiers) requests.push(this.requestPullDocument(uri, deadline, identifier))
    const settled = await Promise.allSettled(requests)
    const successes = settled.filter((item): item is PromiseFulfilledResult<unknown> => item.status === "fulfilled")
    if (successes.length > 0) {
      return dedupeDiagnostics(successes.flatMap((item) => normalizeDiagnostics(record(item.value)?.items)))
    }
    const failure = settled.find((item): item is PromiseRejectedResult => item.status === "rejected")
    throw failure?.reason ?? new Error("Language server did not return diagnostics")
  }

  private async requestPullDocument(uri: string, deadline: number, identifier?: string) {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`No diagnostics from language server within timeout`)
      const requestTimeout = Math.min(DIAGNOSTICS_REQUEST_TIMEOUT_MS, remaining)
      try {
        const result = await this.send(
          "textDocument/diagnostic",
          {
            ...(identifier ? { identifier } : {}),
            textDocument: { uri },
          },
          requestTimeout,
        )
        const report = record(result)
        if (!report || !Array.isArray(report.items)) {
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
