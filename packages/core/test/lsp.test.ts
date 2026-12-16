import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { Lsp } from "@opencode/core/lsp"
import { ConfigLspPlugin } from "@opencode/core/config/plugin/lsp"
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
    const locations = Array.from({ length: 120 }, (_, index) => ({
      uri: `file:///workspace/impl_${index}.fake`,
      range,
    }))
    locations.push(locations[0]!)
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
    const second = yield* service.diagnostics({ file, timeoutMs: 1000 }).pipe(Effect.exit)
    expect(second._tag).toBe("Failure")
    expect(String(second)).toContain("failed to initialize")
    const lines = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
    expect(lines).toHaveLength(1)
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
