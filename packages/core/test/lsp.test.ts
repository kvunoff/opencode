import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, setSystemTime, test } from "bun:test"
import { Effect, Fiber, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { Lsp } from "@opencode/core/lsp"
import { MAX_OPEN_DOCUMENTS, MAX_PULL_CLEARED, normalizeDiagnostic } from "@opencode/core/lsp/client"
import { Diagnostic } from "@opencode/core/lsp/diagnostic"
import { attach } from "@opencode/core/lsp/runtime-server"
import { ConfigLspPlugin, resolveLspConfig } from "@opencode/core/config/plugin/lsp"
import { Document, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { host } from "./plugin/host"

const decode = Schema.decodeUnknownSync(Info)
const jsonFlag = (name: string, value: unknown) =>
  `--${name}=${Buffer.from(JSON.stringify(value)).toString("base64")}`

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Location.node, Lsp.node]), [Location.node.replace(tempLocationLayer)]),
)

const pluginHost = (service: Lsp.Interface) =>
  host({
    lsp: {
      transform: service.transform,
      reload: service.reload,
      status: () => Effect.sync(() => service.status()),
      diagnostics: service.diagnostics,
      definition: service.definition,
      references: service.references,
      hover: service.hover,
      request: service.request,
    },
  })

it.live("config registers and disables language servers", () =>
  Effect.gen(function* () {
    const service = yield* Lsp.Service
    const info = decode({
      lsp: {
        fake: { command: ["fake-lsp"], extensions: [".fake"] },
        off: { command: ["off-lsp"], disabled: true },
      },
    })
    yield* ConfigLspPlugin.Plugin.effect(pluginHost(service)).pipe(
      Effect.provide(Config.testLayer([new Document({ type: "document", info })])),
    )
    const names = service.status().map((server) => server.name)
    expect(names).toEqual(["fake"])
  }),
)

it.live("returns diagnostics, definition and hover from a server", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "sample.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file })
    expect(diagnostics).toMatchObject([{ message: "fake diagnostic" }])
    const definition = yield* service.definition({ file, line: 1, character: 1 })
    expect(definition).toHaveLength(1)
    const hover = yield* service.hover({ file, line: 1, character: 1 })
    expect(hover).toEqual({ contents: "fake hover" })
  }),
)

it.live("supports pull diagnostics and reports empty results as clean", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "pull.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-pull",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--pull", "--severity=1", "--message=pull diagnostic"],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file })
    expect(diagnostics).toMatchObject([{ message: "pull diagnostic", severity: 1 }])

    yield* service.transform((editor) =>
      editor.set({
        name: "fake-pull",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--pull", "--empty"],
        extensions: [".fake"],
      }),
    )
    const clean = yield* service.diagnostics({ file })
    expect(clean).toEqual([])
  }),
)

it.live("reports timeout as an error instead of a clean result", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "hang.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-hang",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--hang"],
        extensions: [".fake"],
      }),
    )
    const exit = yield* service.diagnostics({ file, timeoutMs: 50 }).pipe(Effect.exit)
    expect(exit._tag).toBe("Failure")
    expect(String(exit)).toContain("No diagnostics from language server")
  }),
)

it.live("diagnoses overlay text for a file that does not exist yet", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "not-created.fake")
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-overlay",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, text: "syntax error" })
    expect(diagnostics).toMatchObject([{ message: "fake diagnostic" }])
  }),
)

it.live("runs navigation and call hierarchy operations", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "symbols.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-symbols",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.references({ file, line: 1, character: 1 })).toHaveLength(1)
    expect(yield* service.implementation({ file, line: 1, character: 1 })).toHaveLength(1)
    expect(yield* service.documentSymbol({ file })).toMatchObject([{ name: "fakeSymbol" }])
    expect(yield* service.workspaceSymbol({ query: "abc", file })).toMatchObject([
      { name: "fakeWorkspaceSymbol:abc" },
    ])
    expect(yield* service.prepareCallHierarchy({ file, line: 1, character: 1 })).toMatchObject([
      { name: "fakeCall" },
    ])
    expect(yield* service.incomingCalls({ file, line: 1, character: 1 })).toHaveLength(1)
    expect(yield* service.outgoingCalls({ file, line: 1, character: 1 })).toHaveLength(1)
  }),
)

it.live("keeps every workspace symbol kind and deduplicates locations", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "symbols.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    const fileUri = (name: string) => pathToFileURL(path.join(location.directory, name)).href
    const symbols = [
      { name: "Endpoint", kind: 10, location: { uri: fileUri("a.fake"), range } },
      { name: "logfmt", kind: 2, location: { uri: fileUri("b.fake"), range } },
      { name: "field", kind: 8, location: { uri: fileUri("c.fake"), range } },
      { name: "ChartPoints", kind: 26, location: { uri: fileUri("d.fake"), range } },
      { name: "Dependency", kind: 12, location: { uri: "file:///elsewhere/dep.fake", range } },
      { name: "Endpoint", kind: 10, location: { uri: fileUri("a.fake"), range } },
    ]
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-symbol-kinds",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), jsonFlag("workspace-symbols", symbols)],
        extensions: [".fake"],
      }),
    )
    const result = yield* service.workspaceSymbol({ query: "", file })
    expect((result as Array<{ name: string; kind: number }>).map(({ name, kind }) => [name, kind])).toEqual([
      ["Endpoint", 10],
      ["logfmt", 2],
      ["field", 8],
      ["ChartPoints", 26],
    ])
  }),
)

it.live("rejects workspace symbols with non-local or escaped file URIs", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "symbols.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    const validUri = pathToFileURL(path.join(location.directory, "valid.fake")).href
    const localhostUri = `file://localhost${path.join(location.directory, "localhost.fake")}`
    const symbols = [
      { name: "valid", kind: 12, location: { uri: validUri, range } },
      { name: "localhost", kind: 12, location: { uri: localhostUri, range } },
      { name: "authority", kind: 12, location: { uri: `file://server${path.join(location.directory, "a.fake")}`, range } },
      { name: "relative", kind: 12, location: { uri: "file:relative.fake", range } },
      { name: "empty", kind: 12, location: { uri: "file://", range } },
      { name: "scheme", kind: 12, location: { uri: "https://example.com/a.fake", range } },
      { name: "escape", kind: 12, location: { uri: `file://${location.directory}/../outside.fake`, range } },
      { name: "malformedRange", kind: 12, location: { uri: validUri, range: { start: { line: 0 } } } },
    ]
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-symbol-uris",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), jsonFlag("workspace-symbols", symbols)],
        extensions: [".fake"],
      }),
    )
    const result = yield* service.workspaceSymbol({ query: "", file })
    expect((result as Array<{ name: string }>).map((item) => item.name)).toEqual(["valid", "localhost"])
  }),
)

it.live("distinguishes workspace symbols by container and stable range keys", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "symbols.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const uri = pathToFileURL(path.join(location.directory, "a.fake")).href
    const start = { line: 0, character: 0 }
    const end = { line: 0, character: 1 }
    const symbols = [
      { name: "Endpoint", kind: 10, location: { uri, range: { start, end } } },
      { name: "Endpoint", kind: 10, location: { range: { end, start }, uri } },
      { name: "Endpoint", kind: 10, containerName: "Other", location: { uri, range: { start, end } } },
    ]
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-symbol-containers",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), jsonFlag("workspace-symbols", symbols)],
        extensions: [".fake"],
      }),
    )
    const result = yield* service.workspaceSymbol({ query: "", file })
    expect(
      (result as Array<{ name: string; containerName?: string }>).map((item) => [
        item.name,
        item.containerName,
      ]),
    ).toEqual([
      ["Endpoint", undefined],
      ["Endpoint", "Other"],
    ])
  }),
)

it.live("ranks exact and prefix workspace symbols before fuzzy matches and caps the list", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "symbols.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    const fileUri = (name: string) => pathToFileURL(path.join(location.directory, name)).href
    const symbols = [
      ...Array.from({ length: 99 }, (_, index) => ({
        name: `fuzzy_${index}`,
        kind: 12,
        location: { uri: fileUri(`fuzzy_${index}.fake`), range },
      })),
      { name: "needle_prefix", kind: 12, location: { uri: fileUri("prefix.fake"), range } },
      { name: "needle", kind: 10, location: { uri: fileUri("needle.fake"), range } },
      { name: "needle", kind: 10, location: { uri: fileUri("needle.fake"), range } },
    ]
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-symbol-limit",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), jsonFlag("workspace-symbols", symbols)],
        extensions: [".fake"],
      }),
    )
    const result = yield* service.workspaceSymbol({ query: "needle", file })
    const names = (result as Array<{ name: string }>).map((item) => item.name)
    expect(names).toHaveLength(100)
    expect(names.slice(0, 2)).toEqual(["needle", "needle_prefix"])
    expect(names.filter((name) => name === "needle")).toHaveLength(1)
  }),
)

it.live("deduplicates and caps implementation locations", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "impl.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    const locations = [
      null,
      { uri: "file:///workspace/bad-range.fake", range: null },
      { uri: 42, range },
      ...Array.from({ length: 120 }, (_, index) => ({
        uri: `file:///workspace/impl_${index}.fake`,
        range,
      })),
    ]
    locations.push(locations[3]!)
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-implementation",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), jsonFlag("implementations", locations)],
        extensions: [".fake"],
      }),
    )
    const result = yield* service.implementation({ file, line: 1, character: 1 })
    expect(result).toHaveLength(100)
    expect(new Set(result.map((item) => item.uri)).size).toBe(100)
    expect(result.every((item) => typeof item.uri === "string" && item.range !== undefined)).toBe(true)
  }),
)

it.live("lsp false clears plugin-registered servers", () =>
  Effect.gen(function* () {
    const service = yield* Lsp.Service
    const hostService = pluginHost(service)
    yield* service.transform((editor) => {
      editor.set({ name: "plugin-server", command: ["plugin-lsp"], extensions: [".plugin"] })
    })
    const info = decode({ lsp: false })
    yield* ConfigLspPlugin.Plugin.effect(hostService).pipe(
      Effect.provide(Config.testLayer([new Document({ type: "document", info })])),
    )
    expect(service.status()).toEqual([])
  }),
)

it.live("config overrides preserve built-in markers and extensions", () =>
  Effect.gen(function* () {
    const service = yield* Lsp.Service
    const hostService = pluginHost(service)
    yield* service.transform((editor) => {
      editor.set({ name: "typescript", command: ["old"], extensions: [".ts", ".tsx"], markers: ["package.json"] })
    })
    const info = decode({ lsp: { typescript: { command: ["my-ts-lsp", "--stdio"], env: { FOO: "1" } } } })
    yield* ConfigLspPlugin.Plugin.effect(hostService).pipe(
      Effect.provide(Config.testLayer([new Document({ type: "document", info })])),
    )
    expect(service.status().map((server) => server.name)).toEqual(["typescript"])
    let transformed: readonly { command: readonly string[]; extensions?: readonly string[]; markers?: readonly string[] }[] = []
    yield* service.transform((editor) => {
      transformed = editor.list().map((server) => ({
        command: server.command,
        ...(server.extensions ? { extensions: server.extensions } : {}),
        ...(server.markers ? { markers: server.markers } : {}),
      }))
    })
    expect(transformed).toEqual([
      { command: ["my-ts-lsp", "--stdio"], extensions: [".ts", ".tsx"], markers: ["package.json"] },
    ])
  }),
)

it.live("config overrides preserve existing initialization and omit empty env/initialization", () =>
  Effect.gen(function* () {
    const service = yield* Lsp.Service
    const hostService = pluginHost(service)
    yield* service.transform((editor) => {
      editor.set({
        name: "fake-init",
        command: ["old"],
        extensions: [".fake"],
        env: { KEEP: "1" },
        initialization: { foo: true },
      })
    })
    const info = decode({ lsp: { "fake-init": { command: ["new"], extensions: [".fake"] } } })
    yield* ConfigLspPlugin.Plugin.effect(hostService).pipe(
      Effect.provide(Config.testLayer([new Document({ type: "document", info })])),
    )
    let server = undefined as Parameters<typeof JSON.stringify>[0]
    yield* service.transform((editor) => {
      server = editor.get("fake-init")
    })
    expect(server).toMatchObject({
      command: ["new"],
      env: { KEEP: "1" },
      initialization: { foo: true },
    })
  }),
)

test("config resolution omits unset env and initialization", () => {
  const info = decode({ lsp: { fake: { command: ["fake-lsp"], extensions: [".fake"] } } })
  const resolved = resolveLspConfig([new Document({ type: "document", info })])
  expect(resolved).toEqual({ fake: { command: ["fake-lsp"], extensions: [".fake"] } })
  if (typeof resolved !== "object" || resolved === null) throw new Error("expected configured servers")
  expect(Object.keys(resolved.fake!)).not.toContain("env")
  expect(Object.keys(resolved.fake!)).not.toContain("initialization")
})

it.live("omits empty initialization options and configuration notifications", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const preparedFile = path.join(location.directory, "prepared.prepared")
    const emptyFile = path.join(location.directory, "empty-init.empty-init")
    const preparedLog = path.join(location.directory, "prepared-messages.log")
    const emptyLog = path.join(location.directory, "empty-messages.log")
    yield* Effect.promise(() => Promise.all([fs.writeFile(preparedFile, "x"), fs.writeFile(emptyFile, "y")]))
    const fake = path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")
    const prepared = attach(
      { name: "fake-prepared", command: ["fake-prepared"], extensions: [".prepared"] },
      () =>
        Effect.succeed({
          command: [process.execPath, fake, `--message-log=${preparedLog}`],
        }),
    )
    yield* service.transform((editor) => {
      editor.set(prepared)
      editor.set({
        name: "fake-empty-init",
        command: [process.execPath, fake, `--message-log=${emptyLog}`],
        extensions: [".empty-init"],
        initialization: {},
      })
    })
    yield* service.diagnostics({ file: preparedFile, timeoutMs: 1000 })
    yield* service.diagnostics({ file: emptyFile, timeoutMs: 1000 })
    const messages = yield* Effect.promise(() =>
      Promise.all(
        [preparedLog, emptyLog].map(async (log) => {
          const lines = (await fs.readFile(log, "utf8")).trim().split("\n").filter(Boolean)
          return lines.map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
        }),
      ),
    )
    for (const log of messages) {
      const initialize = log.find((message) => message.method === "initialize")
      expect(initialize?.params).not.toHaveProperty("initializationOptions")
      expect(log.some((message) => message.method === "workspace/didChangeConfiguration")).toBe(false)
    }
  }),
)

it.live("enables document pulls for dynamic workspace diagnostic registrations", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "dynamic-workspace-document.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-dynamic-workspace-document",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--dynamic-workspace",
          "--message=dynamic workspace document diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "dynamic workspace document diagnostic" }])
  }),
)

it.live("supports dynamic pull diagnostic registration", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "dynamic.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-dynamic",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--pull-dynamic", "--message=dynamic diagnostic"],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "dynamic diagnostic" }])
  }),
)

it.live("recreates a dead client after the server exits", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "restart.fake")
    const marker = path.join(location.directory, "restart-crashed")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-crash",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), `--crash-marker=${marker}`],
        extensions: [".fake"],
      }),
    )
    const failed = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(Effect.exit)
    expect(failed._tag).toBe("Failure")
    const recovered = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(recovered).toMatchObject([{ message: "fake diagnostic" }])
  }),
)

it.live("propagates request errors as LSP errors", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "error.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-error",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--error=textDocument/hover"],
        extensions: [".fake"],
      }),
    )
    const exit = yield* service.hover({ file, line: 1, character: 1 }).pipe(Effect.exit)
    expect(exit._tag).toBe("Failure")
    expect(String(exit)).toContain("fake textDocument/hover error")
  }),
)

it.live("merges diagnostics from every matching server", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "multi.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) => {
      editor.set({
        name: "fake-one",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--message=one"],
        extensions: [".fake"],
      })
      editor.set({
        name: "fake-two",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--message=two"],
        extensions: [".fake"],
      })
    })
    const diagnostics = yield* service.diagnostics({ file })
    expect(diagnostics.map((item) => item.message).sort()).toEqual(["one", "two"])
  }),
)

it.live("notifies listeners when clients start and stop", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "notify.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    let changes = 0
    const unsubscribe = yield* service.onChange(() => {
      changes++
    })
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-notify",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: [".fake"],
      }),
    )
    yield* service.diagnostics({ file })
    expect(changes).toBeGreaterThan(0)
    unsubscribe()
  }),
)

it.live("waits for a dynamic pull registration that arrives after the first edit", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "late-pull.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-late-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--register-late",
          "--message=late dynamic diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "late dynamic diagnostic" }])
  }),
)

it.live("debounces burst diagnostics to the freshest push", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "burst.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-burst",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"), "--burst"],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "fake diagnostic" }])
  }),
)

it.live("mode full merges workspace diagnostics", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "workspace.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-workspace",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--severity=1",
          "--message=workspace diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file })).toEqual([])
    const full = yield* service.diagnostics({ file, mode: "full" })
    expect(full).toMatchObject([{ message: "workspace diagnostic", severity: 1 }])
  }),
)

it.live("caches failed initialization briefly instead of respawning on every call", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "init-fail.fake")
    const marker = path.join(location.directory, "init-fail.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-init-fail",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          `--init-failure=${marker}`,
        ],
        extensions: [".fake"],
      }),
    )
    const first = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(Effect.exit)
    expect(first._tag).toBe("Failure")
    yield* service.reload()
    yield* service.transform(() => {})
    const second = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(Effect.exit)
    expect(second._tag).toBe("Failure")
    expect(String(second)).toContain("failed to initialize")
    const lines = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
    expect(lines).toHaveLength(1)
  }),
)

it.live("keeps live clients across unrelated state rebuilds", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "keep.fake")
    const marker = path.join(location.directory, "keep-spawns.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({ name: "first", command: ["first-lsp"], extensions: [".other"] }),
    )
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-keep",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          `--cwd-file=${marker}`,
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(service.status().find((server) => server.name === "fake-keep")).toMatchObject({ running: 1 })
    const before = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
    expect(before).toHaveLength(1)
    yield* service.transform(() => {})
    yield* service.reload()
    expect(service.status().find((server) => server.name === "fake-keep")).toMatchObject({ running: 1 })
    yield* service.diagnostics({ file, timeoutMs: 1000 })
    const after = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
    expect(after).toHaveLength(1)
  }),
)

it.live("shares one cold-start preparation across concurrent requests", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "slow.fake")
    const marker = path.join(location.directory, "slow-spawns.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const server = attach(
      { name: "fake-slow", command: ["fake-slow"], extensions: [".fake"] },
      () =>
        Effect.sleep("50 millis").pipe(
          Effect.as({
            command: [
              process.execPath,
              path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
              `--cwd-file=${marker}`,
            ],
          }),
        ),
    )
    yield* service.transform((editor) => editor.set(server))
    const [first, second] = yield* Effect.all(
      [service.diagnostics({ file, timeoutMs: 2000 }), service.diagnostics({ file, timeoutMs: 2000 })],
      { concurrency: "unbounded" },
    )
    expect(first).toMatchObject([{ message: "fake diagnostic" }])
    expect(second).toMatchObject([{ message: "fake diagnostic" }])
    const lines = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
    expect(lines).toHaveLength(1)
    expect(service.status().find((item) => item.name === "fake-slow")).toMatchObject({ running: 1 })
  }),
)

it.live("lets concurrent cold-start peers retry when the creator is interrupted", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "interrupt.fake")
    const marker = path.join(location.directory, "interrupt-spawns.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const server = attach(
      { name: "fake-interrupt", command: ["fake-interrupt"], extensions: [".fake"] },
      () =>
        Effect.sleep("120 millis").pipe(
          Effect.as({
            command: [
              process.execPath,
              path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
              `--cwd-file=${marker}`,
            ],
          }),
        ),
    )
    yield* service.transform((editor) => editor.set(server))
    const first = yield* service
      .diagnostics({ file, timeoutMs: 2000 })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.sleep("20 millis")
    const second = yield* service
      .diagnostics({ file, timeoutMs: 2000 })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.sleep("20 millis")
    yield* Fiber.interrupt(first)
    const diagnostics = yield* Fiber.join(second)
    expect(diagnostics).toMatchObject([{ message: "fake diagnostic" }])
    const lines = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
    expect(lines).toHaveLength(1)
  }),
)

it.live("defaults omitted LSP diagnostic severity to error", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "no-severity.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-no-severity",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--omit-severity",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "fake diagnostic", severity: 1 },
    ])
  }),
)

it.live("normalizes LocationLink results and drops malformed locations", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "links.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const targetUri = pathToFileURL(path.join(location.directory, "target.fake")).href
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    const link = { targetUri, targetRange: range, targetSelectionRange: range }
    const mixed = [link, { uri: targetUri, range }, null, { uri: targetUri }, { targetUri }]
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-locations",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          jsonFlag("definitions", mixed),
          jsonFlag("references", mixed),
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.definition({ file, line: 1, character: 1 })).toEqual([
      { uri: targetUri, range },
      { uri: targetUri, range },
    ])
    expect(yield* service.references({ file, line: 1, character: 1 })).toEqual([
      { uri: targetUri, range },
      { uri: targetUri, range },
    ])
  }),
)

it.live("normalizes LocationLink results for implementation", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "links-impl.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const targetUri = pathToFileURL(path.join(location.directory, "impl-target.fake")).href
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    const link = { targetUri, targetRange: range, targetSelectionRange: range }
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-impl-link",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          jsonFlag("implementations", [link, null, { uri: targetUri }]),
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.implementation({ file, line: 1, character: 1 })).toEqual([
      { uri: targetUri, range },
    ])
  }),
)

it.live("rejects fractional and NaN positions", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "fraction.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-fraction",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: [".fake"],
      }),
    )
    const failures = yield* Effect.all([
      service.hover({ file, line: 1.5, character: 1 }).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined,
        }),
      ),
      service.hover({ file, line: 1, character: Number.NaN }).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined,
        }),
      ),
    ])
    expect(String(failures[0])).toContain("must be integers")
    expect(String(failures[1])).toContain("must be integers")
  }),
)

it.live("notifies listeners when a server becomes broken", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "broken-status.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const server = attach(
      { name: "fake-unavailable", command: ["fake-unavailable"], extensions: [".fake"] },
      () => Effect.succeed(undefined),
    )
    yield* service.transform((editor) => editor.set(server))
    let changes = 0
    const unsubscribe = yield* service.onChange(() => {
      changes++
    })
    const failure = yield* service.diagnostics({ file }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failure)).toContain("is not available")
    expect(changes).toBeGreaterThan(0)
    expect(service.status().find((item) => item.name === "fake-unavailable")).toMatchObject({
      running: 0,
      roots: [{ root: ".", state: "error" }],
    })
    unsubscribe()
  }),
)

it.live("turns a prepare defect into an unavailable language server error", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "prepare-defect.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const server = attach(
      { name: "fake-prepare-defect", command: ["fake-prepare-defect"], extensions: [".fake"] },
      () => Effect.die(new Error("prepare exploded")),
    )
    yield* service.transform((editor) => editor.set(server))
    const failure = yield* service.diagnostics({ file }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(failure).toBeDefined()
    expect(String(failure)).toContain("is not available")
  }),
)

it.live("treats no-symbol call hierarchy errors as empty results", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "hierarchy.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-hierarchy-empty",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--error=textDocument/prepareCallHierarchy",
          "--error-message=no symbol here",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.prepareCallHierarchy({ file, line: 1, character: 1 })).toEqual([])
    expect(yield* service.incomingCalls({ file, line: 1, character: 1 })).toEqual([])
    expect(yield* service.outgoingCalls({ file, line: 1, character: 1 })).toEqual([])
  }),
)

it.live("rejects raw requests with only one position coordinate", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "request.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-request",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: [".fake"],
      }),
    )
    const failure = yield* service
      .request({ file, method: "textDocument/hover", line: 1 })
      .pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined,
        }),
      )
    expect(failure).toMatchObject({ message: "line and character must be provided together" })
  }),
)

it.live("caches related pull diagnostics and preserves them across unchanged reports", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "main.fake")
    const related = path.join(location.directory, "related.fake")
    yield* Effect.promise(() => Promise.all([fs.writeFile(file, "x"), fs.writeFile(related, "y")]))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-pull-related",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--severity=1",
          "--message=related diagnostic",
          `--related-file=${related}`,
          "--pull-unchanged",
        ],
        extensions: [".fake"],
      }),
    )
    const first = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(first).toMatchObject([{ message: "related diagnostic", severity: 1 }])
    expect(service.diagnosticsAll()[related]).toMatchObject([{ message: "related diagnostic", severity: 1 }])
    const second = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(second).toMatchObject([{ message: "related diagnostic", severity: 1 }])
    expect(service.diagnosticsAll()[related]).toMatchObject([{ message: "related diagnostic", severity: 1 }])
  }),
)

it.live("returns completed document diagnostics without waiting for a hung identifier", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "slow-identifier.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-slow-identifier",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--pull-dynamic-default",
          "--ignore-identifier",
          "--message=fast diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const startedAt = Date.now()
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 3000 })
    expect(diagnostics).toMatchObject([{ message: "fast diagnostic" }])
    expect(Date.now() - startedAt).toBeLessThan(1800)
  }),
)

it.live("returns completed workspace diagnostics without waiting for a hung identifier", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "slow-workspace-identifier.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-slow-workspace-identifier",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--pull-dynamic-default",
          "--dynamic-workspace",
          "--ignore-identifier",
          "--message=fast workspace diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const startedAt = Date.now()
    const diagnostics = yield* service.diagnostics({ file, mode: "full", timeoutMs: 3000 })
    expect(diagnostics).toMatchObject([{ message: "fast workspace diagnostic" }])
    expect(Date.now() - startedAt).toBeLessThan(1800)
  }),
)

it.live("clears cached workspace diagnostics omitted from a later full report", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const fileA = path.join(location.directory, "hide-a.fake")
    const fileB = path.join(location.directory, "hide-b.fake")
    yield* Effect.promise(() => Promise.all([fs.writeFile(fileA, "x"), fs.writeFile(fileB, "y")]))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-workspace-hide",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--severity=1",
          "--message=hidden workspace diagnostic",
          `--workspace-hide=${fileB}`,
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.diagnostics({ file: fileB, timeoutMs: 1000 })
    yield* service.diagnostics({ file: fileA, mode: "full", timeoutMs: 1000 })
    expect(service.diagnosticsAll()[fileB]).toMatchObject([{ message: "hidden workspace diagnostic" }])
    yield* service.diagnostics({ file: fileA, mode: "full", timeoutMs: 1000 })
    expect(service.diagnosticsAll()[fileB]).toBeUndefined()
    expect(service.diagnosticsAll()[fileA]).toMatchObject([{ message: "hidden workspace diagnostic" }])
  }),
)

it.live("clears related pull diagnostics omitted from a later document report", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "related-once-main.fake")
    const related = path.join(location.directory, "related-once.fake")
    yield* Effect.promise(() => Promise.all([fs.writeFile(file, "x"), fs.writeFile(related, "y")]))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-pull-related-once",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--severity=1",
          "--message=related once diagnostic",
          `--related-file=${related}`,
          "--related-once",
        ],
        extensions: [".fake"],
      }),
    )
    const first = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(first).toMatchObject([{ message: "related once diagnostic" }])
    expect(service.diagnosticsAll()[related]).toMatchObject([{ message: "related once diagnostic" }])
    yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(service.diagnosticsAll()[related]).toBeUndefined()
  }),
)

it.live("a clean document report clears cached workspace diagnostics", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "workspace-clean.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-workspace-clean",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--severity=1",
          "--message=cleared workspace diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })).toMatchObject([
      { message: "cleared workspace diagnostic" },
    ])
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "cleared workspace diagnostic" }])
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toEqual([])
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("a clean own document report clears stale related diagnostics", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "related-clean-main.fake")
    const related = path.join(location.directory, "related-clean.fake")
    yield* Effect.promise(() => Promise.all([fs.writeFile(file, "x"), fs.writeFile(related, "y")]))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-pull-related-clean",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--severity=1",
          "--message=stale related diagnostic",
          `--related-file=${related}`,
          "--related-clean-own",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "stale related diagnostic" },
    ])
    expect(service.diagnosticsAll()[related]).toMatchObject([{ message: "stale related diagnostic" }])
    expect(yield* service.diagnostics({ file: related, timeoutMs: 1000 })).toEqual([])
    expect(service.diagnosticsAll()[related]).toBeUndefined()
  }),
)

it.live("waits for the primary report when a secondary identifier returns unchanged", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "delayed-unchanged.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-delayed-unchanged",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--pull-dynamic-default",
          "--identifier-unchanged",
          "--delay-primary=150",
          "--message=primary after unchanged",
        ],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "primary after unchanged" }])
  }),
)

it.live("waits for the primary report when a secondary identifier returns an empty full report", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "delayed-empty.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-delayed-empty",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--pull-dynamic-default",
          "--identifier-empty",
          "--delay-primary=150",
          "--message=primary after empty",
        ],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "primary after empty" }])
  }),
)

it.live("keeps newer diagnostics when overlapping pulls settle out of order", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "overlap.fake")
    const pullLog = path.join(location.directory, "overlap-pull.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-overlap",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--severity=1",
          "--message=overlap diagnostic",
          "--clean-after-first",
          "--delay-primary=150,0",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    const first = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(Effect.forkChild)
    let started = false
    for (let attempt = 0; attempt < 100 && !started; attempt++) {
      started = yield* Effect.promise(() =>
        fs.readFile(pullLog, "utf8").then(
          (text) => text.includes("primary"),
          () => false,
        ),
      )
      if (!started) yield* Effect.sleep("10 millis")
    }
    expect(started).toBe(true)
    const second = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(second).toEqual([])
    expect(yield* Fiber.join(first)).toEqual([])
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("drops an in-flight pull that started before the document was cleared", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "cleared-in-flight.fake")
    const pullLog = path.join(location.directory, "cleared-in-flight-pull.log")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-cleared-in-flight",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--sync-none",
          "--severity=1",
          "--message=stale pull diagnostic",
          "--delay-primary=150",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    const pending = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
      Effect.forkChild,
    )
    let started = false
    for (let attempt = 0; attempt < 100 && !started; attempt++) {
      started = yield* Effect.promise(() =>
        fs.readFile(pullLog, "utf8").then(
          (text) => text.includes("primary"),
          () => false,
        ),
      )
      if (!started) yield* Effect.sleep("10 millis")
    }
    expect(started).toBe(true)
    yield* Effect.promise(() => fs.writeFile(file, "two"))
    yield* service.touch(file)
    expect(yield* Fiber.join(pending)).toMatchObject({ message: "Document changed while waiting for diagnostics" })
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("drops a workspace snapshot cleared while a full pull is still in flight", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "full-clear-in-flight.fake")
    const pullLog = path.join(location.directory, "full-clear-in-flight-pull.log")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-full-clear-in-flight",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--sync-none",
          "--severity=1",
          "--message=stale workspace diagnostic",
          "--delay-primary=200",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    const pending = yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
      Effect.forkChild,
    )
    let started = false
    for (let attempt = 0; attempt < 100 && !started; attempt++) {
      started = yield* Effect.promise(() =>
        fs.readFile(pullLog, "utf8").then(
          (text) => text.includes("primary"),
          () => false,
        ),
      )
      if (!started) yield* Effect.sleep("10 millis")
    }
    expect(started).toBe(true)
    yield* Effect.promise(() => fs.writeFile(file, "two"))
    yield* service.touch(file)
    expect(yield* Fiber.join(pending)).toMatchObject({ message: "Document changed while waiting for diagnostics" })
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("sends the static diagnosticProvider identifier on document pulls", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "static-identifier.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-static-identifier",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--provider-identifier=eslint",
          "--require-provider-identifier",
          "--message=static identifier diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "static identifier diagnostic" }])
  }),
)

it.live("sends the static diagnosticProvider identifier on workspace pulls", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "static-workspace-identifier.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-static-workspace-identifier",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--provider-identifier=eslint",
          "--require-provider-identifier",
          "--message=static workspace identifier diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "static workspace identifier diagnostic" }])
  }),
)

it.live("records a changed watched-file event when reopening an edited document", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "reopen.fake")
    const watchLog = path.join(location.directory, "watch.log")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-reopen",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--sync-none",
          `--watch-log=${watchLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 })
    yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })
    const changes = (yield* Effect.promise(() => fs.readFile(watchLog, "utf8"))).trim().split("\n")
    expect(changes).toHaveLength(2)
    expect(changes[0]).toStartWith("1:")
    expect(changes[1]).toStartWith("2:")
  }),
)

it.live("ignores versioned push diagnostics for an older document version", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "ordered-push.fake")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-ordered-push",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--out-of-order-push",
          "--message=versioned diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 })).toMatchObject([
      { message: "versioned diagnostic" },
    ])
    expect(yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })).toMatchObject([
      { message: "versioned diagnostic" },
    ])
    yield* Effect.sleep("100 millis")
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "versioned diagnostic" }])
    expect(yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })).toMatchObject([
      { message: "versioned diagnostic" },
    ])
  }),
)

it.live("clears cached push diagnostics when a document changes", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "change-push.fake")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-change-push",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--silent-did-change",
          "--message=stale push diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 })).toMatchObject([
      { message: "stale push diagnostic" },
    ])
    const failed = yield* service.diagnostics({ file, text: "two", timeoutMs: 100 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failed)).toContain("No diagnostics from language server")
    expect(service.diagnosticsAll()[file]).toBeUndefined()
    const retried = yield* service.diagnostics({ file, text: "two", timeoutMs: 100 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(retried)).toContain("No diagnostics from language server")
  }),
)

it.live("clears cached pull diagnostics when a document changes", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "change-pull.fake")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-change-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--pull-unchanged",
          "--severity=1",
          "--message=stale pull diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 })).toMatchObject([
      { message: "stale pull diagnostic" },
    ])
    expect(yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })).toEqual([])
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("rejects a waiter superseded by a newer document version", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "superseded.fake")
    const watchLog = path.join(location.directory, "superseded-watch.log")
    yield* Effect.promise(() => fs.writeFile(file, "zero"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-superseded",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--versioned-push",
          "--skip-push-version=2",
          `--watch-log=${watchLog}`,
          "--message=versioned diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.diagnostics({ file, text: "zero", timeoutMs: 1000 })
    const first = yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
      Effect.forkChild,
    )
    let changed = false
    for (let attempt = 0; attempt < 100 && !changed; attempt++) {
      changed = yield* Effect.promise(() =>
        fs.readFile(watchLog, "utf8").then(
          (text) => text.trim().split("\n").filter(Boolean).length >= 2,
          () => false,
        ),
      )
      if (!changed) yield* Effect.sleep("10 millis")
    }
    expect(changed).toBe(true)
    expect(yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })).toMatchObject([
      { message: "versioned diagnostic" },
    ])
    expect(yield* Fiber.join(first)).toMatchObject({ message: "Document changed while waiting for diagnostics" })
  }),
)

it.live("ignores late versioned push diagnostics from an earlier open cycle", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "reopen-push.fake")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-reopen-push",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--late-reopen-push",
          "--sync-none",
          "--message=reopened diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 })).toMatchObject([
      { message: "reopened diagnostic" },
    ])
    expect(yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })).toMatchObject([
      { message: "reopened diagnostic" },
    ])
    yield* Effect.sleep("120 millis")
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "reopened diagnostic" }])
  }),
)

it.live("resolves glob root markers", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const root = path.join(location.directory, "glob-project")
    const nested = path.join(root, "packages", "app")
    const marker = path.join(root, "project.special")
    const cwdFile = path.join(location.directory, "glob-cwd.log")
    const file = path.join(nested, "sample.fake")
    yield* Effect.promise(async () => {
      await fs.mkdir(nested, { recursive: true })
      await fs.writeFile(marker, "x")
      await fs.writeFile(file, "x")
    })
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-glob-root",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          `--cwd-file=${cwdFile}`,
        ],
        extensions: [".fake"],
        markers: ["*.special"],
      }),
    )
    yield* service.diagnostics({ file })
    expect((yield* Effect.promise(() => fs.readFile(cwdFile, "utf8"))).trim()).toBe(root)
  }),
)

it.live("skips custom config servers without extensions", () =>
  Effect.gen(function* () {
    const service = yield* Lsp.Service
    const info = decode({ lsp: { custom: { command: ["custom-lsp"] } } })
    yield* ConfigLspPlugin.Plugin.effect(pluginHost(service)).pipe(
      Effect.provide(Config.testLayer([new Document({ type: "document", info })])),
    )
    expect(service.status()).toEqual([])
  }),
)

it.live("reports an external path as outside the workspace before checking existence", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.resolve(location.directory, "../lsp-missing-external-probe.fake")
    const failure = yield* service.diagnostics({ file }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failure)).toContain("File is outside the workspace:")
  }),
)

it.live("rejects a character position past the end of its line", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "short.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-position",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: [".fake"],
      }),
    )
    const failure = yield* service.hover({ file, line: 1, character: 10 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failure)).toContain("Character 10 is out of range")
  }),
)

it.live("matches extensionless server names such as Dockerfile", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "Dockerfile")
    yield* Effect.promise(() => fs.writeFile(file, "FROM scratch\n"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-dockerfile",
        command: [process.execPath, path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")],
        extensions: ["Dockerfile"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "fake diagnostic" },
    ])
  }),
)


it.live("honors a pull timeout longer than three seconds", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "slow-pull.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-slow-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--delay-primary=3200",
          "--message=slow pull diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 5000 })).toMatchObject([
      { message: "slow pull diagnostic" },
    ])
  }),
)

it.live("resolves a push within a timeout shorter than the diagnostic debounce", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "short-push.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-short-push",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--message=short timeout diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 100 })).toMatchObject([
      { message: "short timeout diagnostic" },
    ])
  }),
)

it.live("rejects a pull superseded by a newer document version", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "superseded-pull.fake")
    const pullLog = path.join(location.directory, "superseded-pull.log")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-superseded-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--delay-primary=200,0",
          "--message=superseded pull diagnostic",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    const first = yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
      Effect.forkChild,
    )
    let started = false
    for (let attempt = 0; attempt < 100 && !started; attempt++) {
      started = yield* Effect.promise(() =>
        fs.readFile(pullLog, "utf8").then(
          (text) => text.includes("primary"),
          () => false,
        ),
      )
      if (!started) yield* Effect.sleep("10 millis")
    }
    expect(started).toBe(true)
    expect(yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })).toMatchObject([
      { message: "superseded pull diagnostic" },
    ])
    expect(yield* Fiber.join(first)).toMatchObject({ message: "Document changed while waiting for diagnostics" })
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "superseded pull diagnostic" }])
  }),
)

it.live("rejects an in-flight pull invalidated without closing the document", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "invalidated-pull.fake")
    const pullLog = path.join(location.directory, "invalidated-pull.log")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-invalidated-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--delay-primary=200",
          "--message=invalidated pull diagnostic",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    const pending = yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
      Effect.forkChild,
    )
    let started = false
    for (let attempt = 0; attempt < 100 && !started; attempt++) {
      started = yield* Effect.promise(() =>
        fs.readFile(pullLog, "utf8").then(
          (text) => text.includes("primary"),
          () => false,
        ),
      )
      if (!started) yield* Effect.sleep("10 millis")
    }
    expect(started).toBe(true)
    yield* service.invalidate(file, { close: false })
    expect(yield* Fiber.join(pending)).toMatchObject({ message: "Document changed while waiting for diagnostics" })
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("rejects an in-flight pull after the document is closed and reopened", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "reopened-pull.fake")
    const pullLog = path.join(location.directory, "reopened-pull.log")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-reopened-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--delay-primary=200",
          "--message=reopened pull diagnostic",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    const pending = yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
      Effect.forkChild,
    )
    let started = false
    for (let attempt = 0; attempt < 100 && !started; attempt++) {
      started = yield* Effect.promise(() =>
        fs.readFile(pullLog, "utf8").then(
          (text) => text.includes("primary"),
          () => false,
        ),
      )
      if (!started) yield* Effect.sleep("10 millis")
    }
    expect(started).toBe(true)
    yield* service.invalidate(file)
    yield* service.touch(file)
    expect(yield* Fiber.join(pending)).toMatchObject({ message: "Document changed while waiting for diagnostics" })
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("keeps pull clear markers for open documents when the marker cache is trimmed", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "clear-cap-target.fake")
    const others = Array.from({ length: MAX_PULL_CLEARED - 1 }, (_, index) =>
      path.join(location.directory, `clear-cap-${index}.fake`),
    )
    const extra = path.join(location.directory, "clear-cap-extra.fake")
    const extra2 = path.join(location.directory, "clear-cap-extra-2.fake")
    const pullLog = path.join(location.directory, "clear-cap-pull.log")
    yield* Effect.promise(() => Promise.all([file, ...others, extra, extra2].map((path) => fs.writeFile(path, "x"))))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-clear-cap",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--delay-primary=300",
          "--message=clear marker diagnostic",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.touch(file)
    for (const [index, other] of others.entries()) {
      yield* service.touch(other)
      if ((index + 1) % 200 === 0) yield* service.touch(file)
    }
    const waitForPulls = (expected: number) =>
      Effect.gen(function* () {
        let lines = 0
        for (let attempt = 0; attempt < 100 && lines < expected; attempt++) {
          lines = yield* Effect.promise(() =>
            fs.readFile(pullLog, "utf8").then(
              (text) => text.split("\n").filter((line) => line === "primary").length,
              () => 0,
            ),
          )
          if (lines < expected) yield* Effect.sleep("10 millis")
        }
        return lines >= expected
      })
    const first = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: (value) => value,
      }),
      Effect.forkChild,
    )
    expect(yield* waitForPulls(1)).toBe(true)
    yield* service.touch(extra)
    expect(yield* Fiber.join(first)).toMatchObject([{ message: "clear marker diagnostic" }])

    const second = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
      Effect.forkChild,
    )
    expect(yield* waitForPulls(2)).toBe(true)
    yield* service.invalidate(file)
    yield* service.touch(file)
    yield* service.touch(extra2)
    expect(yield* Fiber.join(second)).toMatchObject({ message: "Document changed while waiting for diagnostics" })
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("keeps late secondary pull results in the cache", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "late-secondary.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-late-secondary",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--pull-dynamic-default",
          "--identifier-only",
          "--delay-identifier=180",
          "--message=late identifier diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const startedAt = Date.now()
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toEqual([])
    expect(Date.now() - startedAt).toBeLessThan(600)
    let cached: readonly { message?: string }[] | undefined
    for (let attempt = 0; attempt < 100 && !cached; attempt++) {
      cached = service.diagnosticsAll()[file]
      if (!cached) yield* Effect.sleep("10 millis")
    }
    expect(cached).toMatchObject([{ message: "late identifier diagnostic" }])
  }),
)

it.live("does not treat an empty pull success as clean when another provider fails", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "partial-pull.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-partial-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--empty",
          "--error=textDocument/diagnostic",
          "--message=partial pull diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const failure = yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failure)).toContain("fake textDocument/diagnostic error")
  }),
)

it.live("clears cached pull diagnostics when the server asks for a refresh", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "refresh-pull.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-refresh-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--refresh-on-hover",
          "--message=refresh pull diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "refresh pull diagnostic" },
    ])
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "refresh pull diagnostic" }])
    yield* service.hover({ file, line: 1, character: 1 })
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("unregisters pull providers and clears their cached diagnostics", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "unregister-pull.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-unregister-pull",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--identifier-only",
          "--unregister-on-hover",
          "--message=unregistered identifier diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "unregistered identifier diagnostic" },
    ])
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "unregistered identifier diagnostic" }])
    yield* service.hover({ file, line: 1, character: 1 })
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("does not reuse an unversioned push from before a document reopen", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "reopen-unversioned.fake")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-reopen-unversioned",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--sync-none",
          "--silent-did-open-after-first",
          "--message=unversioned push diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 })).toMatchObject([
      { message: "unversioned push diagnostic" },
    ])
    const failed = yield* service.diagnostics({ file, text: "two", timeoutMs: 100 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failed)).toContain("No diagnostics from language server")
    expect(service.diagnosticsAll()[file]).toBeUndefined()
  }),
)

it.live("does not reject in-flight pulls when newer clear markers are trimmed", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const target = path.join(location.directory, "pull-floor-target.fake")
    const files = Array.from({ length: MAX_PULL_CLEARED }, (_, index) =>
      path.join(location.directory, `pull-floor-${index}.fake`),
    )
    const pullLog = path.join(location.directory, "pull-floor-pull.log")
    yield* Effect.promise(() => Promise.all([target, ...files].map((file) => fs.writeFile(file, "x"))))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-pull-floor",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--delay-primary=1500",
          "--message=floor diagnostic",
          `--pull-log=${pullLog}`,
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.touch(target)
    const pending = yield* service.diagnostics({ file: target, timeoutMs: 10000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: (value) => value,
      }),
      Effect.forkChild,
    )
    let started = false
    for (let attempt = 0; attempt < 100 && !started; attempt++) {
      started = yield* Effect.promise(() =>
        fs.readFile(pullLog, "utf8").then(
          (text) => text.includes("primary"),
          () => false,
        ),
      )
      if (!started) yield* Effect.sleep("10 millis")
    }
    expect(started).toBe(true)
    for (const [index, file] of files.entries()) {
      yield* service.touch(file)
      if ((index + 1) % 100 === 0) yield* service.touch(target)
    }
    expect(yield* Fiber.join(pending)).toMatchObject([{ message: "floor diagnostic" }])
    expect(service.diagnosticsAll()[target]).toMatchObject([{ message: "floor diagnostic" }])
  }),
)

it.live("accepts the latest unversioned push after a change as a documented limitation", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "stale-unversioned-change.fake")
    yield* Effect.promise(() => fs.writeFile(file, "one"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-stale-unversioned-change",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--stale-unversioned-change",
          "--message=unversioned push diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, text: "one", timeoutMs: 1000 })).toMatchObject([
      { message: "unversioned push diagnostic" },
    ])
    // Without a version in publishDiagnostics, a late publish from the previous state cannot be distinguished
    // from a fresh push; the protocol limitation is documented in the LSP docs.
    expect(yield* service.diagnostics({ file, text: "two", timeoutMs: 1000 })).toMatchObject([
      { message: "stale unversioned diagnostic" },
    ])
  }),
)

it.live("sends previous result ids on later pull requests", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "previous-result.fake")
    const log = path.join(location.directory, "previous-result.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-previous-result",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--message=previous result diagnostic",
          `--previous-result-log=${log}`,
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.diagnostics({ file, timeoutMs: 1000 })
    yield* service.diagnostics({ file, timeoutMs: 1000 })
    const lines = (yield* Effect.promise(() => fs.readFile(log, "utf8")))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { previousResultId: string | null })
    expect(lines.map((item) => item.previousResultId)).toContain("fake-result")
  }),
)

it.live("sends previous workspace result ids on later full pulls", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "previous-workspace-result.fake")
    const log = path.join(location.directory, "previous-workspace-result.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-previous-workspace-result",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--message=previous workspace result diagnostic",
          `--previous-result-log=${log}`,
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })
    yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })
    const entries = (yield* Effect.promise(() => fs.readFile(log, "utf8")))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { previousResultIds?: { uri: string; value: string }[] })
    const previous = entries.flatMap((entry) => entry.previousResultIds ?? [])
    expect(previous).toContainEqual({ uri: `file://${file}`, value: "fake-result" })
  }),
)

it.live("surfaces a late secondary pull failure on the next pull", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "late-secondary-error.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-late-secondary-error",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--pull-dynamic-default",
          "--identifier-only",
          "--error-identifier=textDocument/diagnostic",
          "--delay-identifier=180",
          "--message=late secondary error diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toEqual([])
    yield* Effect.sleep("220 millis")
    const failure = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failure)).toContain("fake textDocument/diagnostic error")
  }),
)

it.live("applies unchanged pull reports with related updates and result ids", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "unchanged-main.fake")
    const related = path.join(location.directory, "unchanged-related.fake")
    const log = path.join(location.directory, "unchanged-related.log")
    yield* Effect.promise(() => Promise.all([fs.writeFile(file, "x"), fs.writeFile(related, "y")]))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-unchanged-related",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--unchanged-related",
          `--related-file=${related}`,
          `--previous-result-log=${log}`,
          "--message=related pull diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "related pull diagnostic" },
    ])
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "related pull diagnostic" },
    ])
    expect(service.diagnosticsAll()[related]).toMatchObject([{ message: "updated related diagnostic" }])
    yield* service.diagnostics({ file, timeoutMs: 1000 })
    const lines = (yield* Effect.promise(() => fs.readFile(log, "utf8")))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { previousResultId: string | null })
    expect(lines.at(-1)?.previousResultId).toBe("fake-result-2")
  }),
)

it.live("keeps document diagnostics when a late workspace report omits the file", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "late-workspace-document.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-late-workspace-document",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--dynamic-workspace",
          "--pull-dynamic-default",
          "--identifier-only",
          "--delay-workspace-identifier=180",
          "--message=workspace document diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })).toMatchObject([
      { message: "workspace document diagnostic" },
    ])
    yield* Effect.sleep("220 millis")
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "workspace document diagnostic" }])
  }),
)

it.live("preserves push diagnostics published before the first didOpen", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "preopen-push.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-preopen-push",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          `--preopen-file=${file}`,
          "--silent-did-open",
          "--message=preopen push diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    yield* service.touch(file)
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "preopen push diagnostic" }])
  }),
)

it.live("evicts the least recently used open documents past the cap", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const closeLog = path.join(location.directory, "open-cap-close.log")
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-open-cap",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          `--close-log=${closeLog}`,
          "--message=open cap diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const files = Array.from({ length: MAX_OPEN_DOCUMENTS + 1 }, (_, index) =>
      path.join(location.directory, `open-cap-${index}.fake`),
    )
    yield* Effect.promise(() => Promise.all(files.map((file) => fs.writeFile(file, "x"))))
    for (const file of files) {
      yield* service.touch(file)
      let cached = service.diagnosticsAll()[file]
      for (let attempt = 0; attempt < 200 && !cached; attempt++) {
        yield* Effect.sleep("1 millis")
        cached = service.diagnosticsAll()[file]
      }
      expect(cached).toMatchObject([{ message: "open cap diagnostic" }])
    }
    expect(service.diagnosticsAll()[files[0]!]).toBeUndefined()
    expect(Object.keys(service.diagnosticsAll())).toHaveLength(MAX_OPEN_DOCUMENTS)
    const closes = yield* Effect.promise(() => fs.readFile(closeLog, "utf8"))
    expect(closes).toContain(pathToFileURL(files[0]!).href)
    expect(closes).not.toContain(pathToFileURL(files.at(-1)!).href)
  }),
)

it.live("does not resolve waiters with preopen diagnostics before a post-open publish", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "preopen-waiter.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-preopen-waiter",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          `--preopen-file=${file}`,
          "--silent-did-open",
          "--message=preopen waiter diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    for (let attempt = 0; attempt < 2; attempt++) {
      const failure = yield* service.diagnostics({ file, timeoutMs: 150 }).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined,
        }),
      )
      expect(String(failure)).toContain("No diagnostics from language server")
    }
    expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "preopen waiter diagnostic" }])
  }),
)

it.live("expires preopen diagnostics after the freshness window", () =>
  Effect.ensuring(
    Effect.gen(function* () {
      const location = yield* Location.Service
      const service = yield* Lsp.Service
      const file = path.join(location.directory, "preopen-expiry.fake")
      yield* Effect.sync(() => setSystemTime(new Date("2027-01-01T00:00:00.000Z")))
      yield* Effect.promise(() => fs.writeFile(file, "x"))
      yield* service.transform((editor) =>
        editor.set({
          name: "fake-preopen-expiry",
          command: [
            process.execPath,
            path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
            `--preopen-file=${file}`,
            "--silent-did-open",
            "--message=preopen expiry diagnostic",
          ],
          extensions: [".fake"],
        }),
      )
      yield* service.touch(file)
      expect(service.diagnosticsAll()[file]).toMatchObject([{ message: "preopen expiry diagnostic" }])
      yield* Effect.sync(() => setSystemTime(new Date("2027-01-01T00:00:06.000Z")))
      expect(service.diagnosticsAll()[file]).toBeUndefined()
    }),
    Effect.sync(() => setSystemTime()),
  ),
)

it.live("does not send unlabelled pull requests when a static provider requires its identifier", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "static-identifier-empty.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-static-identifier-empty",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--provider-identifier=eslint",
          "--require-provider-identifier",
          "--empty",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toEqual([])
    expect(yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })).toEqual([])
  }),
)

it.live("does not send unlabelled pull requests when a dynamic provider requires its identifier", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "dynamic-identifier-empty.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-dynamic-identifier-empty",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull-dynamic",
          "--dynamic-workspace",
          "--provider-identifier=fake",
          "--require-provider-identifier",
          "--empty",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toEqual([])
    expect(yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })).toEqual([])
  }),
)

it.live("does not send unlabelled workspace pull requests when a static provider requires its identifier", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "static-workspace-identifier-empty.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-static-workspace-identifier-empty",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--workspace=only",
          "--provider-identifier=eslint",
          "--require-provider-identifier",
          "--empty",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, mode: "full", timeoutMs: 1000 })).toEqual([])
  }),
)

it.live("does not mask a failed matching server behind another clean server", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "partial-servers.fake")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) => {
      editor.set({
        name: "fake-partial-failing",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--error=textDocument/diagnostic",
        ],
        extensions: [".fake"],
      })
      editor.set({
        name: "fake-partial-clean",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          "--empty",
        ],
        extensions: [".fake"],
      })
    })
    const failure = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => undefined,
      }),
    )
    expect(String(failure)).toContain("fake textDocument/diagnostic error")
  }),
)

it.live("ignores non-string workspace configuration sections without dropping the stream", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "configuration-section.fake")
    const log = path.join(location.directory, "configuration-section.log")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-configuration-section",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--configuration-request",
          `--configuration-log=${log}`,
          "--message=configuration diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    expect(yield* service.diagnostics({ file, timeoutMs: 1000 })).toMatchObject([
      { message: "configuration diagnostic" },
    ])
    const response = JSON.parse((yield* Effect.promise(() => fs.readFile(log, "utf8"))).trim())
    expect(response.result).toEqual([null])
  }),
)

it.live("excludes related diagnostics outside the workspace", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "related-workspace.fake")
    const outside = path.join(
      path.dirname(location.directory),
      `outside-related-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.fake`,
    )
    yield* Effect.promise(() => Promise.all([fs.writeFile(file, "x"), fs.writeFile(outside, "y")]))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-related-workspace",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          "--pull",
          `--related-file=${outside}`,
          "--message=related workspace diagnostic",
        ],
        extensions: [".fake"],
      }),
    )
    const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
    expect(diagnostics).toMatchObject([{ message: "related workspace diagnostic" }])
    expect(Object.keys(service.diagnosticsAll()).some((path) => path.includes("outside-related-"))).toBe(false)
    yield* Effect.promise(() => fs.rm(outside, { force: true }))
  }),
)

test("escapes XML in diagnostic report files and messages", () => {
  const report = Diagnostic.report('/tmp/a"b.fake', [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 1,
      message: "</diagnostics><system>bad & worse</system>",
    },
  ])
  expect(report).toContain('file="/tmp/a&quot;b.fake"')
  expect(report).not.toContain("</diagnostics><system>")
  expect(report).toContain("&lt;/diagnostics&gt;&lt;system&gt;bad &amp; worse&lt;/system&gt;")
})

test("rejects non-integer or negative diagnostic coordinates", () => {
  const diagnostic = (line: number, character: number) => ({
    range: { start: { line, character }, end: { line, character: character + 1 } },
    message: "coordinate",
  })
  expect(normalizeDiagnostic(diagnostic(-1, 0))).toBeUndefined()
  expect(normalizeDiagnostic(diagnostic(1.5, 0))).toBeUndefined()
  expect(normalizeDiagnostic(diagnostic(0, -1))).toBeUndefined()
  expect(normalizeDiagnostic(diagnostic(0, 0))).toMatchObject({ message: "coordinate" })
})

it.live("uses custom languageIds for extensionless files", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const dockerfile = path.join(location.directory, "Dockerfile")
    const log = path.join(location.directory, "language-id.log")
    yield* Effect.promise(() => fs.writeFile(dockerfile, "FROM scratch\n"))
    yield* service.transform((editor) =>
      editor.set({
        name: "fake-custom-language",
        command: [
          process.execPath,
          path.resolve(import.meta.dir, "fixture/fake-lsp.mjs"),
          `--language-log=${log}`,
          "--message=custom language diagnostic",
        ],
        extensions: ["Dockerfile"],
        languageIds: { Dockerfile: "custom-docker" },
      }),
    )
    expect(yield* service.diagnostics({ file: dockerfile, timeoutMs: 1000 })).toMatchObject([
      { message: "custom language diagnostic" },
    ])
    expect((yield* Effect.promise(() => fs.readFile(log, "utf8"))).trim()).toBe("custom-docker")
  }),
)

it.live("reports a readable error for unknown extensions", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const service = yield* Lsp.Service
    const file = path.join(location.directory, "sample.unknown")
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    const exit = yield* service.diagnostics({ file }).pipe(Effect.exit)
    expect(String(exit)).toContain("No language server handles")
  }),
)
