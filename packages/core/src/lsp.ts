export * as Lsp from "./lsp.js"

import { Lsp as Schema } from "@opencode/schema/lsp"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { existsSync } from "node:fs"
import { containsDirectory } from "@opencode/util/path"
import { Cause, Context, Deferred, Duration, Effect, Exit, Layer, Queue, Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Environment } from "./environment/index.js"
import { Location } from "./location.js"
import { Client, type Session, type SpawnInput } from "./lsp/client.js"
import { LANGUAGE_EXTENSIONS } from "./lsp/language.js"
import { prepareOf, rootOf } from "./lsp/runtime-server.js"
import { fileUriPath } from "./lsp/uri.js"
import { State } from "./state.js"

type Data = {
  servers: Schema.Server[]
}

export type Editor = {
  list: () => readonly Schema.Server[]
  get: (name: string) => Schema.Server | undefined
  set: (server: Schema.Server) => void
  remove: (name: string) => void
}

export interface DocumentSymbolInput {
  readonly file: string
}

export interface WorkspaceSymbolInput {
  readonly query: string
  readonly file?: string
}

export interface Interface extends State.Transformable<Editor> {
  /** Subscribe to client lifecycle changes for status consumers. */
  readonly onChange: (listener: () => void) => Effect.Effect<() => void>
  readonly status: () => readonly Schema.Status[]
  readonly diagnostics: (input: Schema.DiagnosticsInput) => Effect.Effect<readonly Schema.Diagnostic[], Schema.Error>
  /** Cached diagnostics across live language servers, keyed by absolute file path. */
  readonly diagnosticsAll: () => Readonly<Record<string, readonly Schema.Diagnostic[]>>
  /** Clears cached diagnostics for a file; `close: false` keeps an open document in sync. */
  readonly invalidate: (
    file: string,
    options?: { readonly deleted?: boolean; readonly close?: boolean },
  ) => Effect.Effect<void>
  readonly definition: (input: Schema.PositionInput) => Effect.Effect<readonly Schema.Location[], Schema.Error>
  readonly references: (input: Schema.ReferencesInput) => Effect.Effect<readonly Schema.Location[], Schema.Error>
  readonly hover: (input: Schema.PositionInput) => Effect.Effect<Schema.Hover | null, Schema.Error>
  /** Raw request sent to the first matching language server. */
  readonly request: (input: Schema.RequestInput) => Effect.Effect<unknown, Schema.Error>
  /** Starts the matching servers and opens the document without waiting for diagnostics. */
  readonly touch: (file: string) => Effect.Effect<void, Schema.Error>
  readonly implementation: (input: Schema.PositionInput) => Effect.Effect<readonly Schema.Location[], Schema.Error>
  readonly documentSymbol: (input: DocumentSymbolInput) => Effect.Effect<readonly unknown[], Schema.Error>
  readonly workspaceSymbol: (input: WorkspaceSymbolInput) => Effect.Effect<readonly unknown[], Schema.Error>
  readonly prepareCallHierarchy: (input: Schema.PositionInput) => Effect.Effect<readonly unknown[], Schema.Error>
  readonly incomingCalls: (input: Schema.PositionInput) => Effect.Effect<readonly unknown[], Schema.Error>
  readonly outgoingCalls: (input: Schema.PositionInput) => Effect.Effect<readonly unknown[], Schema.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/LSP") {}

function fail(cause: unknown, server?: string, file?: string) {
  if (cause instanceof Schema.Error) return cause
  return new Schema.Error({
    message: cause instanceof Error ? cause.message : String(cause),
    ...(server ? { server } : {}),
    ...(file ? { file } : {}),
  })
}

type Target = {
  readonly client: Client
  readonly server: Schema.Server
  readonly root: string
  readonly file: string
}

type Match = {
  readonly server: Schema.Server
  readonly root: string
  readonly file: string
}

type ClientEntry = {
  readonly client: Client
  readonly server: Schema.Server
}

type ClientResult =
  | { readonly ok: true; readonly target: Target }
  | { readonly ok: false; readonly error: Schema.Error }
  | undefined

const clientKey = (server: Schema.Server, root: string) => `${server.name}\0${root}\0${JSON.stringify(server)}`

const MAX_WORKSPACE_SYMBOLS = 100
const MAX_IMPLEMENTATION_LOCATIONS = 100
const MAX_CLIENTS = 64

function isPosition(value: unknown): value is Schema.Position {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const position = value as Record<string, unknown>
  return (
    typeof position.line === "number" &&
    Number.isFinite(position.line) &&
    typeof position.character === "number" &&
    Number.isFinite(position.character)
  )
}

function isRange(value: unknown): value is Schema.Range {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const range = value as Record<string, unknown>
  return isPosition(range.start) && isPosition(range.end)
}

function isLocation(value: unknown): value is Schema.Location {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const location = value as Record<string, unknown>
  return typeof location.uri === "string" && isRange(location.range)
}

function normalizeLocation(value: unknown): Schema.Location | undefined {
  if (isLocation(value)) return { uri: value.uri, range: value.range }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const link = value as Record<string, unknown>
  if (typeof link.targetUri !== "string") return undefined
  const range = isRange(link.targetSelectionRange)
    ? link.targetSelectionRange
    : isRange(link.targetRange)
      ? link.targetRange
      : undefined
  if (!range) return undefined
  return { uri: link.targetUri, range }
}

function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "undefined"
}

function workspaceSymbols(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return []
    const item = entry as Record<string, unknown>
    if (typeof item.name !== "string" || typeof item.kind !== "number" || !Number.isFinite(item.kind)) return []
    const location = item.location
    if (!location || typeof location !== "object" || Array.isArray(location)) return []
    const record = location as Record<string, unknown>
    if (typeof record.uri !== "string") return []
    if (record.range !== undefined && !isRange(record.range)) return []
    return [{ item, name: item.name }]
  })
}

function workspaceSymbolKey(item: Record<string, unknown>) {
  const location = item.location as Record<string, unknown>
  return stableKey([
    item.name,
    item.kind,
    location.uri,
    location.range ?? null,
    item.containerName ?? null,
  ])
}

function workspaceSymbolRank(name: string, query: string) {
  if (!query) return 0
  const value = name.toLowerCase()
  const needle = query.toLowerCase()
  if (value === needle) return 0
  if (value.startsWith(needle)) return 1
  if (value.includes(needle)) return 2
  return 3
}

function uniqueValues<T>(items: readonly T[]): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = stableKey(item)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const BROKEN_COOLDOWN_MS = 60_000

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    const scope = yield* Effect.scope
    const runPromise = Effect.runPromiseWith(yield* Effect.context())
    const paths = environment.path
    const clients = new Map<string, ClientEntry>()
    const retired = new Set<Client>()
    const broken = new Map<
      string,
      {
        readonly until: number
        readonly error: Schema.Error
        readonly name: string
        readonly root: string
        readonly definition: string
      }
    >()
    const spawning = new Map<string, Deferred.Deferred<ClientResult>>()
    const brokenTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const listeners = new Set<() => void>()
    let lastServers = ""
    const changed = () => {
      for (const listener of listeners) {
        try {
          listener()
        } catch {
          // A status consumer must never break LSP lifecycle.
        }
      }
    }
    const clearBrokenTimer = (key: string) => {
      const timer = brokenTimers.get(key)
      if (!timer) return
      clearTimeout(timer)
      brokenTimers.delete(key)
    }
    const deleteBroken = (key: string) => {
      clearBrokenTimer(key)
      return broken.delete(key)
    }
    const touchClient = (key: string, entry: ClientEntry) => {
      clients.delete(key)
      clients.set(key, entry)
    }
    const retireClient = (key: string, entry: ClientEntry) => {
      clients.delete(key)
      if (entry.client.usable) retired.add(entry.client)
      entry.client.retire()
    }
    const trimClients = (keep: string) => {
      while (clients.size > MAX_CLIENTS) {
        let victim: [string, ClientEntry] | undefined
        for (const candidate of clients) {
          if (candidate[0] === keep) continue
          victim = candidate
          break
        }
        if (!victim) break
        retireClient(victim[0], victim[1])
      }
    }
    const reconcile = (servers: readonly Schema.Server[]) => {
      const current = new Map(servers.map((server) => [server.name, JSON.stringify(server)]))
      for (const [key, entry] of clients) {
        if (current.get(entry.server.name) === JSON.stringify(entry.server)) continue
        retireClient(key, entry)
      }
      for (const [key, entry] of broken) {
        if (current.get(entry.name) === entry.definition) continue
        deleteBroken(key)
      }
      const next = servers.map((server) => `${server.name}\0${JSON.stringify(server)}`).join("\n")
      if (next === lastServers) return
      lastServers = next
      changed()
    }
    const state = State.create<Data, Editor>({
      name: "lsp",
      initial: () => ({ servers: [] }),
      editor: (editor) => ({
        list: () => editor.servers,
        get: (name) => editor.servers.find((server) => server.name === name),
        set: (server) => {
          const index = editor.servers.findIndex((item) => item.name === server.name)
          if (index === -1) editor.servers.push(server)
          else editor.servers[index] = server
        },
        remove: (name) => {
          editor.servers = editor.servers.filter((server) => server.name !== name)
        },
      }),
      notify: (value) => Effect.sync(() => reconcile(value.servers)),
    })
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const entry of clients.values()) entry.client.dispose()
        clients.clear()
        spawning.clear()
        for (const client of [...retired]) client.dispose()
        retired.clear()
        for (const timer of brokenTimers.values()) clearTimeout(timer)
        brokenTimers.clear()
        broken.clear()
      }),
    )

    const readFile = (file: string) =>
      runPromise(
        environment.files.read(file).pipe(
          Effect.map((result) => new TextDecoder().decode(result.bytes)),
          Effect.mapError((error) => new Error(error.message)),
        ),
      )

    const spawn = (input: SpawnInput) =>
      runPromise(
        Effect.gen(function* () {
          const outgoing = yield* Queue.unbounded<string, Cause.Done>()
          const handle = yield* environment.spawner.spawn(
            ChildProcess.make(input.command[0], input.command.slice(1), {
              cwd: input.root,
              env: input.env,
              extendEnv: true,
              stdin: { stream: Stream.encodeText(Stream.fromQueue(outgoing)), endOnDone: true },
              stdout: "pipe",
              stderr: "pipe",
              forceKillAfter: Duration.seconds(2),
            }),
          )
          yield* Effect.forkScoped(
            Stream.runForEach(handle.stdout, (chunk) => Effect.sync(() => input.onStdout(chunk))).pipe(Effect.ignore),
          )
          yield* Effect.forkScoped(
            Stream.runForEach(handle.stderr, (chunk) => Effect.sync(() => input.onStderr(chunk))).pipe(Effect.ignore),
          )
          yield* Effect.forkScoped(
            handle.exitCode.pipe(
              Effect.ignore,
              Effect.tap(() => Effect.sync(() => input.onExit())),
            ),
          )
          return {
            write: (data: string) => {
              if (!Queue.offerUnsafe(outgoing, data)) throw new Error("language server is not running")
            },
            kill: () => {
              Queue.endUnsafe(outgoing)
              Effect.runFork(
                handle.kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(2) }).pipe(Effect.ignore),
              )
            },
          } satisfies Session
        }).pipe(Scope.provide(scope)),
      )

    const exists = (file: string) =>
      Environment.exists(environment.files, file).pipe(Effect.mapError((error) => fail(error, undefined, file)))

    const markerMatcher = (marker: string) => {
      if (!marker.includes("*")) return undefined
      const pattern = marker
        .split("*")
        .map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"))
        .join(".*")
      return new RegExp(`^${pattern}$`)
    }

    const matchesMarker = (directory: string, marker: string) =>
      Effect.gen(function* () {
        const matcher = markerMatcher(marker)
        if (!matcher) return yield* exists(paths.join(directory, marker))
        const entries = yield* environment.files.list(directory).pipe(
          Effect.catch(() => Effect.succeed([] as readonly { readonly name: string }[])),
        )
        return entries.some((entry) => matcher.test(entry.name))
      })

    const findUp = (start: string, boundary: string, markers: readonly string[]) =>
      Effect.gen(function* () {
        let current = start
        while (true) {
          for (const marker of markers) {
            if (yield* matchesMarker(current, marker)) return current
          }
          if (current === boundary) return undefined
          const parent = paths.dirname(current)
          if (parent === current) return undefined
          if (!containsDirectory(boundary, parent)) return undefined
          current = parent
        }
      })

    const resolveRoot = (file: string, server: Schema.Server) =>
      Effect.gen(function* () {
        const boundary = location.project.directory
        if (!containsDirectory(boundary, file)) return undefined
        const directory = paths.dirname(file)
        const custom = rootOf(server)
        if (custom) {
          const root = yield* custom({
            file,
            boundary,
            directory,
            path: paths,
            exists: (path) => exists(path).pipe(Effect.catch(() => Effect.succeed(false))),
          })
          if (root) return root
        }
        if (server.excludeMarkers?.length) {
          const excluded = yield* findUp(directory, boundary, server.excludeMarkers)
          if (excluded) return undefined
        }
        if (!server.markers?.length) return server.strict ? undefined : boundary
        const matched = yield* findUp(directory, boundary, server.markers)
        if (matched) return matched
        return server.strict ? undefined : boundary
      })

    const matches = (server: Schema.Server, file: string) => {
      const candidates = [paths.extname(file).toLowerCase(), paths.basename(file).toLowerCase()]
      const matches = (items: readonly string[]) =>
        items.some((item) => candidates.includes(item.toLowerCase()))
      const extensions = server.extensions
      if (!extensions || extensions.length === 0) return true
      if (matches(extensions)) return true
      return matches(Object.keys(server.languageIds ?? {}))
    }

    const languageId = (server: Schema.Server, file: string) => {
      const ext = paths.extname(file).toLowerCase()
      const candidates = [ext, paths.basename(file).toLowerCase()].filter(Boolean)
      for (const candidate of candidates) {
        for (const [key, value] of Object.entries(server.languageIds ?? {})) {
          if (key.toLowerCase() === candidate) return value
        }
      }
      for (const candidate of candidates) {
        const language = LANGUAGE_EXTENSIONS[candidate]
        if (language) return language
      }
      return ext.slice(1) || "plaintext"
    }

    const resolve = (file: string, options?: { readonly text?: string }) =>
      Effect.gen(function* () {
        const resolved = paths.resolve(location.directory, file)
        const boundary = location.project.directory
        if (!containsDirectory(boundary, resolved)) {
          return yield* Effect.fail(
            new Schema.Error({ message: `File is outside the workspace: ${file}`, file: resolved }),
          )
        }
        if (options?.text === undefined) {
          if (!(yield* exists(resolved))) {
            return yield* Effect.fail(new Schema.Error({ message: `File not found: ${file}`, file: resolved }))
          }
        }
        const found = state.get().servers.filter((server) => matches(server, resolved))
        if (found.length === 0) {
          const extension = paths.extname(resolved).toLowerCase()
          return yield* Effect.fail(
            new Schema.Error({
              message: `No language server handles ${extension || file}. Add one to lsp in the config or from a plugin.`,
              file: resolved,
            }),
          )
        }
        const matchesList: Match[] = []
        for (const server of found) {
          const root = yield* resolveRoot(resolved, server)
          if (!root) continue
          matchesList.push({ server, root, file: resolved })
        }
        if (matchesList.length === 0) {
          return yield* Effect.fail(
            new Schema.Error({
              message: `No language server handles ${file}. Add one to lsp in the config or from a plugin.`,
              file: resolved,
            }),
          )
        }
        return matchesList
      })

    const markBroken = (target: Match, message: string) => {
      const definition = JSON.stringify(target.server)
      const key = clientKey(target.server, target.root)
      const previous = broken.get(key)
      const already = previous?.definition === definition && previous.root === target.root
      const error = new Schema.Error({
        message,
        server: target.server.name,
        file: target.file,
      })
      clearBrokenTimer(key)
      broken.set(key, {
        until: Date.now() + BROKEN_COOLDOWN_MS,
        error,
        name: target.server.name,
        root: target.root,
        definition,
      })
      const timer = setTimeout(() => {
        brokenTimers.delete(key)
        const current = broken.get(key)
        if (!current || current.definition !== definition) return
        broken.delete(key)
        changed()
      }, BROKEN_COOLDOWN_MS)
      ;(timer as { unref?: () => void }).unref?.()
      brokenTimers.set(key, timer)
      if (!already) changed()
      return error
    }

    const createClient = (target: Match) =>
      Effect.gen(function* () {
        const key = clientKey(target.server, target.root)
        const existing = clients.get(key)
        if (existing?.client.usable) {
          touchClient(key, existing)
          return { ok: true as const, target: { ...existing, file: target.file, root: target.root } }
        }
        if (existing) {
          clients.delete(key)
          existing.client.dispose()
        }
        const prepare = prepareOf(target.server)
        let command = target.server.command
        let env = target.server.env
        let initialization = target.server.initialization
        if (prepare) {
          const prepared = yield* prepare(target.root).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
              return Effect.succeed(undefined)
            }),
          )
          if (!prepared) {
            return {
              ok: false as const,
              error: markBroken(target, `Language server ${target.server.name} is not available`),
            }
          }
          command = prepared.command
          env = { ...target.server.env, ...prepared.env }
          const merged = { ...target.server.initialization, ...prepared.initialization }
          initialization = Object.keys(merged).length > 0 ? merged : undefined
        }
        if (command.length === 0) {
          return {
            ok: false as const,
            error: markBroken(target, `Language server ${target.server.name} is not available`),
          }
        }
        const definition = JSON.stringify(target.server)
        if (
          !state
            .get()
            .servers.some((server) => server.name === target.server.name && JSON.stringify(server) === definition)
        ) {
          return {
            ok: false as const,
            error: new Schema.Error({
              message: `Language server ${target.server.name} is not available`,
              server: target.server.name,
              file: target.file,
            }),
          }
        }
        const holder: { client?: Client } = {}
        const client = new Client({
          command,
          root: target.root,
          env,
          initialization,
          refresh: target.server.refresh,
          timeoutMs: target.server.timeoutMs,
          workspace: location.project.directory,
          path: paths,
          language: (input) => languageId(target.server, input),
          readFile,
          spawn,
          onStateChange: changed,
          onDispose: () => {
            if (holder.client) retired.delete(holder.client)
          },
          onInitializeError: () => {
            markBroken(target, `Language server ${target.server.name} failed to initialize`)
          },
        })
        holder.client = client
        clients.set(key, { client, server: target.server })
        trimClients(key)
        return { ok: true as const, target: { client, server: target.server, root: target.root, file: target.file } }
      }).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
          return Effect.succeed({
            ok: false as const,
            error: fail(Cause.squash(cause), target.server.name, target.file),
          })
        }),
      )

    const clientFor = (target: Match) =>
      Effect.gen(function* () {
        while (true) {
          const key = clientKey(target.server, target.root)
          const recent = broken.get(key)
          if (recent) {
            if (recent.until > Date.now()) return { ok: false as const, error: recent.error }
            deleteBroken(key)
          }
          const existing = clients.get(key)
          if (existing?.client.usable) {
            touchClient(key, existing)
            return { ok: true as const, target: { ...existing, file: target.file, root: target.root } }
          }
          if (existing) {
            clients.delete(key)
            existing.client.dispose()
          }
          const pending = spawning.get(key)
          if (pending) {
            const result = yield* Deferred.await(pending)
            // An interrupted creator lets peers retry instead of inheriting its cancellation.
            if (result === undefined) continue
            if (!result.ok) return result
            return { ok: true as const, target: { ...result.target, file: target.file, root: target.root } }
          }
          const deferred = Deferred.makeUnsafe<ClientResult>()
          spawning.set(key, deferred)
          return yield* createClient(target).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (spawning.get(key) === deferred) spawning.delete(key)
                if (Exit.isSuccess(exit)) {
                  Deferred.doneUnsafe(deferred, exit)
                  return
                }
                if (Cause.hasInterruptsOnly(exit.cause)) {
                  // A cancelled caller must not cancel peers sharing the same cold start.
                  Deferred.doneUnsafe(deferred, Exit.succeed(undefined))
                  return
                }
                Deferred.doneUnsafe(deferred, exit)
              }),
            ),
          )
        }
      })

    const targets = (file: string, options?: { readonly text?: string }) =>
      Effect.gen(function* () {
        const list = yield* resolve(file, options)
        const built = yield* Effect.forEach(list, clientFor)
        const ready: Target[] = []
        let failure: Schema.Error | undefined
        for (const entry of built) {
          if (entry === undefined) continue
          if (entry.ok) ready.push(entry.target)
          else failure = failure ?? entry.error
        }
        if (ready.length === 0) {
          return yield* Effect.fail(
            failure ??
              new Schema.Error({
                message: `No language server is available for ${file}`,
                file,
              }),
          )
        }
        return ready
      })

    const attempt = <A>(target: Target, operation: (client: Client) => Promise<A>) =>
      Effect.tryPromise({
        try: () => operation(target.client),
        catch: (cause) => fail(cause, target.server.name, target.file),
      })

    const runAll = <A>(
      list: readonly Target[],
      operation: (client: Client, target: Target) => Promise<A>,
    ) =>
      Effect.gen(function* () {
        const results = yield* Effect.forEach(
          list,
          (target) =>
            attempt(target, (client) => operation(client, target)).pipe(
              Effect.map((value) => ({ ok: true as const, value })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            ),
          { concurrency: "unbounded" },
        )
        const successes = results.flatMap((result) => (result.ok ? [result.value] : []))
        const failures = results.flatMap((result) => (result.ok ? [] : [result.error]))
        return { successes, failures }
      })

    const clearCache = (
      file: string,
      options?: { readonly deleted?: boolean; readonly close?: boolean },
    ) => {
      const resolved = paths.resolve(location.directory, file)
      if (!containsDirectory(location.project.directory, resolved)) return
      for (const entry of clients.values()) {
        if (!entry.client.usable || !entry.client.knows(resolved)) continue
        if (options?.close === false) {
          entry.client.clearFile(resolved)
          continue
        }
        entry.client.forget(resolved, options?.deleted === true)
      }
    }

    const diagnostics = Effect.fn("LSP.diagnostics")(function* (input: Schema.DiagnosticsInput) {
      const list = yield* targets(input.file, { text: input.text }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => clearCache(input.file, { close: false })).pipe(Effect.andThen(Effect.fail(error))),
        ),
      )
      const results = yield* runAll(list, (client, target) =>
        client.check(target.file, { text: input.text, timeoutMs: input.timeoutMs, mode: input.mode }),
      )
      if (results.successes.length === 0) {
        const failure = results.failures[0]
        return yield* Effect.fail(failure ?? new Schema.Error({ message: "No language server available" }))
      }
      const items = results.successes.flat()
      const seen = new Set<string>()
      const merged = items.filter((item) => {
        const key = JSON.stringify(item)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      }) as readonly Schema.Diagnostic[]
      if (merged.length === 0 && results.failures.length > 0) return yield* Effect.fail(results.failures[0]!)
      return merged
    })

    const reference = (input: Schema.PositionInput, method: string, makeParams: (position: unknown) => unknown) =>
      Effect.gen(function* () {
        const list = yield* targets(input.file)
        const results = yield* runAll(list, async (client, target) => {
          const position = await client.position(target.file, input.line, input.character)
          return client.request(method, makeParams(position))
        })
        if (results.successes.length === 0) {
          const failure = results.failures[0]
          return yield* Effect.fail(failure ?? new Schema.Error({ message: "No language server available" }))
        }
        return results.successes.flatMap((value) => {
          const items = Array.isArray(value) ? value : value ? [value] : []
          return items.flatMap((item) => {
            const location = normalizeLocation(item)
            return location ? [location] : []
          })
        })
      })

    const touch = Effect.fn("LSP.touch")(function* (file: string) {
      const list = yield* targets(file)
      const results = yield* runAll(list, (client, target) => client.sync(target.file))
      if (results.successes.length === 0 && results.failures.length > 0) {
        return yield* Effect.fail(results.failures[0]!)
      }
    })

    const definition = Effect.fn("LSP.definition")(function* (input: Schema.PositionInput) {
      return (yield* reference(input, "textDocument/definition", (value) => value)) as readonly Schema.Location[]
    })

    const references = Effect.fn("LSP.references")(function* (input: Schema.ReferencesInput) {
      return (yield* reference(input, "textDocument/references", (value) => ({
        ...(value as Record<string, unknown>),
        context: { includeDeclaration: input.includeDeclaration ?? true },
      }))) as readonly Schema.Location[]
    })

    const implementation = Effect.fn("LSP.implementation")(function* (input: Schema.PositionInput) {
      const results = yield* reference(input, "textDocument/implementation", (value) => value)
      return uniqueValues(results).slice(0, MAX_IMPLEMENTATION_LOCATIONS)
    })

    const hover = Effect.fn("LSP.hover")(function* (input: Schema.PositionInput) {
      const list = yield* targets(input.file)
      const results = yield* runAll(list, async (client, target) => {
        const position = await client.position(target.file, input.line, input.character)
        return client.request("textDocument/hover", position)
      })
      if (results.successes.length === 0) {
        const failure = results.failures[0]
        return yield* Effect.fail(failure ?? new Schema.Error({ message: "No language server available" }))
      }
      return (results.successes.find((value) => value !== null && value !== undefined) ?? null) as Schema.Hover | null
    })

    const request = Effect.fn("LSP.request")(function* (input: Schema.RequestInput) {
      if ((input.line === undefined) !== (input.character === undefined)) {
        return yield* Effect.fail(
          new Schema.Error({
            message: "line and character must be provided together",
            file: input.file,
          }),
        )
      }
      const list = yield* targets(input.file)
      const target = list[0]!
      if (input.line !== undefined && input.character !== undefined) {
        const located = yield* attempt(target, (client) => client.position(target.file, input.line!, input.character!))
        const params = input.params ?? located
        const result = yield* attempt(target, (client) => client.request(input.method, params, input.timeoutMs))
        return result
      }
      yield* attempt(target, (client) => client.sync(target.file))
      const result = yield* attempt(target, (client) =>
        client.request(input.method, input.params ?? null, input.timeoutMs),
      )
      return result
    })

    const documentSymbol = Effect.fn("LSP.documentSymbol")(function* (input: DocumentSymbolInput) {
      const list = yield* targets(input.file)
      const results = yield* runAll(list, async (client, target) => {
        await client.sync(target.file)
        return client.request("textDocument/documentSymbol", { textDocument: { uri: client.documentUri(target.file) } })
      })
      if (results.successes.length === 0) {
        const failure = results.failures[0]
        return yield* Effect.fail(failure ?? new Schema.Error({ message: "No language server available" }))
      }
      return results.successes.flatMap((value) => (Array.isArray(value) ? value : value ? [value] : []))
    })

    const workspacePath = (file: string) => {
      const resolved = paths.resolve(location.directory, file)
      return containsDirectory(location.project.directory, resolved) ? resolved : undefined
    }

    const workspaceFile = (uri: string) => {
      const file = fileUriPath(uri, paths)
      return file ? workspacePath(file) : undefined
    }

    const workspaceSymbol = Effect.fn("LSP.workspaceSymbol")(function* (input: WorkspaceSymbolInput) {
      const list = input.file
        ? yield* targets(input.file)
        : [...clients.values()]
            .filter((entry) => entry.client.usable)
            .map((entry) => ({
              client: entry.client,
              server: entry.server,
              root: entry.client.root,
              file: paths.join(location.directory, "workspace-symbol"),
            }))
      if (list.length === 0) {
        return yield* Effect.fail(new Schema.Error({ message: "No language server available" }))
      }
      const results = yield* runAll(list, (client) => client.request("workspace/symbol", { query: input.query }))
      if (results.successes.length === 0) {
        const failure = results.failures[0]
        return yield* Effect.fail(failure ?? new Schema.Error({ message: "No language server available" }))
      }
      const seen = new Set<string>()
      const symbols: { readonly item: Record<string, unknown>; readonly order: number; readonly rank: number }[] = []
      for (const value of results.successes) {
        for (const { item, name } of workspaceSymbols(value)) {
          const uri = (item.location as Record<string, unknown>).uri as string
          if (!workspaceFile(uri)) continue
          const key = workspaceSymbolKey(item)
          if (seen.has(key)) continue
          seen.add(key)
          symbols.push({ item, order: symbols.length, rank: workspaceSymbolRank(name, input.query) })
        }
      }
      return symbols
        .toSorted((a, b) => a.rank - b.rank || a.order - b.order)
        .slice(0, MAX_WORKSPACE_SYMBOLS)
        .map((entry) => entry.item)
    })

    const emptyCallHierarchy = (error: unknown) => {
      if (!(error instanceof Error)) return false
      const message = error.message.trim()
      return (
        /^(?:no symbol here|identifier not found|no identifier found|no enclosing syntax)$/i.test(message) ||
        /^no object found\b/i.test(message) ||
        / is not a function$/i.test(message)
      )
    }

    const callHierarchy = (
      input: Schema.PositionInput,
      operation: "prepare" | "incoming" | "outgoing",
    ) =>
      Effect.gen(function* () {
        const list = yield* targets(input.file)
        const results = yield* runAll(list, async (client, target) => {
          const position = await client.position(target.file, input.line, input.character)
          const request = async (method: string, params: unknown) => {
            try {
              return await client.request(method, params)
            } catch (error) {
              if (emptyCallHierarchy(error)) return []
              throw error
            }
          }
          const items = await request("textDocument/prepareCallHierarchy", position)
          if (operation === "prepare") return items
          if (!Array.isArray(items) || items.length === 0) return []
          const method = operation === "incoming" ? "callHierarchy/incomingCalls" : "callHierarchy/outgoingCalls"
          return request(method, { item: items[0] })
        })
        if (results.successes.length === 0) {
          const failure = results.failures[0]
          return yield* Effect.fail(failure ?? new Schema.Error({ message: "No language server available" }))
        }
        return results.successes.flatMap((value) => (Array.isArray(value) ? value : value ? [value] : []))
      })

    const prepareCallHierarchy = Effect.fn("LSP.prepareCallHierarchy")(function* (input: Schema.PositionInput) {
      return yield* callHierarchy(input, "prepare")
    })
    const incomingCalls = Effect.fn("LSP.incomingCalls")(function* (input: Schema.PositionInput) {
      return yield* callHierarchy(input, "incoming")
    })
    const outgoingCalls = Effect.fn("LSP.outgoingCalls")(function* (input: Schema.PositionInput) {
      return yield* callHierarchy(input, "outgoing")
    })

    const diagnosticsAll = () => {
      const merged = new Map<string, Schema.Diagnostic[]>()
      for (const entry of clients.values()) {
        if (!entry.client.usable) continue
        for (const [file, diagnostics] of entry.client.cachedDiagnostics()) {
          const scoped = workspacePath(file)
          if (!scoped) continue
          if (environment.local && !existsSync(scoped)) continue
          const existing = merged.get(scoped) ?? []
          existing.push(...(diagnostics as Schema.Diagnostic[]))
          merged.set(scoped, existing)
        }
      }
      const result: Record<string, readonly Schema.Diagnostic[]> = {}
      for (const [file, diagnostics] of merged) {
        const seen = new Set<string>()
        const unique = diagnostics.filter((item) => {
          const key = JSON.stringify(item)
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        if (unique.length > 0) result[file] = unique
      }
      return result
    }

    const invalidate = Effect.fn("LSP.invalidate")(function* (
      file: string,
      options?: { readonly deleted?: boolean; readonly close?: boolean },
    ) {
      clearCache(file, options)
    })

    const status = () => {
      const now = Date.now()
      const relative = (root: string) => paths.relative(location.directory, root) || "."
      return state.get().servers.map((server) => {
        const definition = JSON.stringify(server)
        const entries = [...clients.values()].filter(
          (entry) =>
            entry.server.name === server.name &&
            entry.server.command.join("\0") === server.command.join("\0") &&
            entry.client.usable,
        )
        const running = entries.filter((entry) => entry.client.running)
        const roots = new Map<string, { readonly root: string; readonly state: "connected" | "error" }>()
        for (const entry of running) {
          const root = relative(entry.client.root)
          roots.set(root, { root, state: "connected" })
        }
        for (const entry of broken.values()) {
          if (entry.until <= now || entry.name !== server.name || entry.definition !== definition) continue
          const root = relative(entry.root)
          roots.set(root, { root, state: "error" })
        }
        return {
          name: server.name,
          running: running.length,
          ...(roots.size > 0 ? { roots: [...roots.values()] } : {}),
        }
      })
    }

    return Service.of({
      transform: (callback) => state.transform((editor) => callback(editor)),
      reload: () => state.reload(),
      onChange: (listener) =>
        Effect.sync(() => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        }),
      status,
      diagnostics,
      diagnosticsAll,
      invalidate,
      definition,
      references,
      hover,
      request,
      touch,
      implementation,
      documentSymbol,
      workspaceSymbol,
      prepareCallHierarchy,
      incomingCalls,
      outgoingCalls,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Location.node, Environment.node],
})
