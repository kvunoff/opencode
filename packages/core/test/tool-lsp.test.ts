import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "node:url"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { Lsp } from "@opencode/core/lsp"
import { attach } from "@opencode/core/lsp/runtime-server"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { LspTool } from "@opencode/core/tool/plugin/lsp"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin } from "./lib/tool"

const toolDeps = [
  Tool.node,
  FileAccess.node,
  FileMutation.node,
  FileWrite.node,
  Environment.node,
  Formatter.node,
  Location.node,
  Lsp.node,
  Permission.node,
  Config.node,
  Flag.node,
] as const

const writeToolNode = makeLocationNode({
  name: "test/lsp-write-tool",
  layer: Layer.effectDiscard(registerToolPlugin(WriteTool.Plugin)),
  deps: toolDeps,
})
const editToolNode = makeLocationNode({
  name: "test/lsp-edit-tool",
  layer: Layer.effectDiscard(registerToolPlugin(EditTool.Plugin)),
  deps: toolDeps,
})
const patchToolNode = makeLocationNode({
  name: "test/lsp-patch-tool",
  layer: Layer.effectDiscard(registerToolPlugin(PatchTool.Plugin)),
  deps: toolDeps,
})
const lspToolNode = makeLocationNode({
  name: "test/lsp-lsp-tool",
  layer: Layer.effectDiscard(registerToolPlugin(LspTool.Plugin)),
  deps: toolDeps,
})

const sessionID = Session.ID.make("ses_lsp_tool_test")
const fakeLsp = path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")
const fakeCommand = (...args: string[]) => [process.execPath, fakeLsp, ...args]

const call = (name: string, input: unknown, id = "call-lsp") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name, input },
})

const jsonFlag = (name: string, value: unknown) =>
  `--${name}=${Buffer.from(JSON.stringify(value)).toString("base64")}`

const rawToolFailure = (registry: Tool.Interface, input: Parameters<Tool.Snapshot["execute"]>[0]) =>
  registry.snapshot().pipe(
    Effect.flatMap((tools) => tools.execute(input)),
    Effect.match({
      onFailure: (error) => error.message,
      onSuccess: () => undefined,
    }),
  )

const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

function makeFixture(options: { readonly denyLsp?: boolean } = {}) {
  const assertions: Permission.AssertInput[] = []
  const permission = permissionLayer({
    assert: (input) =>
      Effect.sync(() => {
        assertions.push(input)
      }).pipe(
        Effect.andThen(
          options.denyLsp && input.action === "lsp"
            ? Effect.fail(
                new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                }),
              )
            : Effect.void,
        ),
      ),
  })
  const formatter = Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })
  return { assertions, permission, formatter }
}

const withTool = <A, E, R>(
  directory: string,
  fixture: ReturnType<typeof makeFixture>,
  body: (ctx: { readonly registry: Tool.Interface; readonly lsp: Lsp.Interface }) => Effect.Effect<A, E, R>,
) => {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.gen(function* () {
    const registry = yield* Tool.Service
    const lsp = yield* Lsp.Service
    return yield* body({ registry, lsp })
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([
          Tool.node,
          FileAccess.node,
          FileMutation.node,
          FileWrite.node,
          Environment.node,
          Formatter.node,
          Location.node,
          Lsp.node,
          Permission.node,
          Config.node,
          Flag.node,
          writeToolNode,
          editToolNode,
          patchToolNode,
          lspToolNode,
        ]),
        [
          Environment.node.replace(transformEnvironmentFiles()),
          Location.node.replace(activeLocation),
          Formatter.node.replace(fixture.formatter),
          Permission.node.replace(fixture.permission),
          Config.node.replace(Config.testLayer()),
        ],
      ),
    ),
  )
}

const registerFake = (lsp: Lsp.Interface, command: string[], extensions = [".fake"]) =>
  lsp.transform((editor) => {
    editor.set({ name: "fake", command, extensions })
  })

describe("LspTool", () => {
  it.live("runs every supported operation through the tool", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const file = path.join(tmp.path, "sample.fake")
      return Effect.promise(() => fs.writeFile(file, "x")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand())
              const operations = [
                "goToDefinition",
                "findReferences",
                "hover",
                "documentSymbol",
                "workspaceSymbol",
                "goToImplementation",
                "prepareCallHierarchy",
                "incomingCalls",
                "outgoingCalls",
              ] as const
              for (const operation of operations) {
                const input = {
                  operation,
                  filePath: "sample.fake",
                  line: 1,
                  character: 1,
                  ...(operation === "workspaceSymbol" ? { query: "sym" } : {}),
                }
                const settled = yield* executeTool(registry, call("lsp", input, `call-${operation}`))
                expect(settled.status).toBe("completed")
                if (settled.status !== "completed") continue
                expect(settled.output).not.toContain("No results found")
                expect(settled.metadata?.result).toBeDefined()
              }
              expect(fixture.assertions.filter((item) => item.action === "lsp")).toHaveLength(operations.length)
            }),
          ),
        ),
      )
    }),
  )

  it.live("allows symbol operations without positions and rejects missing positions for positioned operations", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const file = path.join(tmp.path, "sample.fake")
      return Effect.promise(() => fs.writeFile(file, "x")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand())
              const document = yield* executeTool(
                registry,
                call("lsp", { operation: "documentSymbol", filePath: "sample.fake" }, "call-document-symbol"),
              )
              expect(document.status).toBe("completed")
              const workspace = yield* executeTool(
                registry,
                call(
                  "lsp",
                  { operation: "workspaceSymbol", filePath: "sample.fake", query: null },
                  "call-workspace-symbol",
                ),
              )
              expect(workspace.status).toBe("completed")
              if (workspace.status === "completed") expect(workspace.output).not.toContain("No results found")
              expect(
                yield* rawToolFailure(
                  registry,
                  call("lsp", { operation: "hover", filePath: "sample.fake" }, "call-missing-position"),
                ),
              ).toBe("hover requires line and character (1-based).")
            }),
          ),
        ),
      )
    }),
  )

  it.live("preserves concrete LSP failure messages", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      return Effect.promise(async () => {
        await fs.writeFile(path.join(tmp.path, "sample.fake"), "x")
        await fs.writeFile(path.join(tmp.path, "sample.md"), "x")
      }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--error=textDocument/hover"))
              expect(
                yield* rawToolFailure(
                  registry,
                  call("lsp", { operation: "hover", filePath: "missing.fake", line: 1, character: 1 }, "call-missing"),
                ),
              ).toContain("File not found:")
              expect(
                yield* executeTool(
                  registry,
                  call("lsp", { operation: "hover", filePath: "missing.fake", line: 1, character: 1 }, "call-missing-type"),
                ),
              ).toMatchObject({ status: "error", error: { type: "tool.execution" } })
              expect(
                yield* rawToolFailure(
                  registry,
                  call("lsp", { operation: "hover", filePath: "sample.md", line: 1, character: 1 }, "call-extension"),
                ),
              ).toContain("No language server handles .md")
              expect(
                yield* rawToolFailure(
                  registry,
                  call("lsp", { operation: "hover", filePath: "sample.fake", line: 1, character: 1 }, "call-lsp-error"),
                ),
              ).toBe("fake textDocument/hover error")
            }),
          ),
        ),
      )
    }),
  )

  it.live("reports external files as outside the workspace without requesting external permission", () =>
    withTempDir((project) =>
      withTempDir((outside) => {
        const fixture = makeFixture()
        return Effect.promise(() => fs.writeFile(path.join(outside.path, "standalone.fake"), "x")).pipe(
          Effect.andThen(
            withTool(project.path, fixture, ({ registry, lsp }) =>
              Effect.gen(function* () {
                yield* registerFake(lsp, fakeCommand())
                const failure = yield* rawToolFailure(
                  registry,
                  call(
                    "lsp",
                    {
                      operation: "hover",
                      filePath: path.join(outside.path, "standalone.fake"),
                      line: 1,
                      character: 1,
                    },
                    "call-external",
                  ),
                )
                expect(failure).toContain("File is outside the workspace:")
                expect(fixture.assertions.filter((item) => item.action === "external_directory")).toEqual([])
                expect(fixture.assertions.filter((item) => item.action === "lsp")).toEqual([])
              }),
            ),
          ),
        )
      }),
    ),
  )

  it.live("workspaceSymbol gathers results from every active language server", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      return Effect.promise(async () => {
        await fs.writeFile(path.join(tmp.path, "first.fake"), "x")
        await fs.writeFile(path.join(tmp.path, "second.fake2"), "x")
      }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* lsp.transform((editor) => {
                editor.set({
                  name: "fake-one",
                  command: fakeCommand(),
                  extensions: [".fake"],
                })
                editor.set({
                  name: "fake-two",
                  command: [
                    process.execPath,
                    fakeLsp,
                    jsonFlag("workspace-symbols", [
                      {
                        name: "secondWorkspaceSymbol",
                        kind: 10,
                        location: {
                          uri: pathToFileURL(path.join(tmp.path, "second.fake")).href,
                          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                        },
                      },
                    ]),
                  ],
                  extensions: [".fake2"],
                })
              })
              const started = yield* executeTool(
                registry,
                call("lsp", { operation: "hover", filePath: "second.fake2", line: 1, character: 1 }, "call-second"),
              )
              expect(started.status).toBe("completed")
              const settled = yield* executeTool(
                registry,
                call(
                  "lsp",
                  { operation: "workspaceSymbol", filePath: "first.fake", line: 1, character: 1, query: "sym" },
                  "call-workspace-symbol",
                ),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toContain("fakeWorkspaceSymbol:sym")
              expect(settled.output).toContain("secondWorkspaceSymbol")
              expect(fixture.assertions.at(-1)?.metadata).toMatchObject({
                operation: "workspaceSymbol",
                filePath: path.join(tmp.path, "first.fake"),
              })
            }),
          ),
        ),
      )
    }),
  )

  it.live("registers tool permission and rejects a denied lsp action", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture({ denyLsp: true })
      const file = path.join(tmp.path, "sample.fake")
      return Effect.promise(() => fs.writeFile(file, "x")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand())
              const registered = yield* registry.list()
              expect(registered.find((tool) => tool.name === "lsp")?.options?.permission).toBe("lsp")
              const settled = yield* executeTool(
                registry,
                call("lsp", { operation: "hover", filePath: "sample.fake", line: 1, character: 1 }, "call-denied"),
              )
              expect(settled.status).toBe("error")
              expect(settled.error?.message).toContain("Permission denied: lsp")
              expect(fixture.assertions).toMatchObject([{ action: "lsp", resources: ["*"], save: ["*"] }])
            }),
          ),
        ),
      )
    }),
  )
})

describe("LSP diagnostics in mutation tools", () => {
  it.live("write still completes when language server preparation fails", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      return withTool(tmp.path, fixture, ({ registry, lsp }) =>
        Effect.gen(function* () {
          const server = attach(
            { name: "fake-prepare-defect", command: ["fake-prepare-defect"], extensions: [".fake"] },
            () => Effect.die(new Error("prepare exploded")),
          )
          yield* lsp.transform((editor) => editor.set(server))
          const settled = yield* executeTool(
            registry,
            call("write", { path: "safe.fake", content: "still written" }, "call-write-defect"),
          )
          expect(settled.status).toBe("completed")
        }),
      )
    }),
  )

  it.live("write returns an error diagnostic block and metadata", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      return withTool(tmp.path, fixture, ({ registry, lsp }) =>
        Effect.gen(function* () {
          yield* registerFake(lsp, fakeCommand("--severity=1", "--message=broken code"))
          const settled = yield* executeTool(
            registry,
            call("write", { path: "broken.fake", content: "bad" }, "call-write"),
          )
          expect(settled.status).toBe("completed")
          if (settled.status !== "completed") return
          expect(settled.output).toContain("LSP errors detected in this file, please fix:")
          expect(settled.output).toContain("ERROR [1:1] broken code")
          expect(settled.metadata?.diagnostics).toMatchObject({
            "broken.fake": [{ message: "broken code", severity: 1 }],
          })
        }),
      )
    }),
  )

  it.live("write reports cached diagnostics from other project files", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const other = path.join(tmp.path, "other.fake")
      return Effect.promise(() => fs.writeFile(other, "x")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--severity=1", "--message=shared problem"))
              const otherFile = yield* Effect.promise(() => fs.realpath(other))
              yield* lsp.diagnostics({ file: otherFile })
              const settled = yield* executeTool(
                registry,
                call("write", { path: "main.fake", content: "bad" }, "call-write-other"),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toContain("LSP errors detected in this file, please fix:")
              expect(settled.output).toContain("LSP errors detected in other files:")
              expect(settled.output).toContain(`<diagnostics file="${otherFile}">`)
            }),
          ),
        ),
      )
    }),
  )

  it.live("patch delete clears cached diagnostics for removed files", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const gone = path.join(tmp.path, "gone-other.fake")
      const main = path.join(tmp.path, "main.fake")
      return Effect.promise(() => Promise.all([fs.writeFile(gone, "bad"), fs.writeFile(main, "ok")])).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--severity=1", "--message=stale file problem"))
              const goneReal = yield* Effect.promise(() => fs.realpath(gone))
              yield* lsp.diagnostics({ file: goneReal, timeoutMs: 1000 })
              expect(lsp.diagnosticsAll()[goneReal]).toBeDefined()
              const patch = ["*** Begin Patch", "*** Delete File: gone-other.fake", "*** End Patch"].join("\n")
              const removed = yield* executeTool(registry, call("patch", { patchText: patch }, "call-delete-diagnostic"))
              expect(removed.status).toBe("completed")
              expect(lsp.diagnosticsAll()[goneReal]).toBeUndefined()
              const written = yield* executeTool(
                registry,
                call("write", { path: "main.fake", content: "still good" }, "call-write-after-delete"),
              )
              expect(written.status).toBe("completed")
              if (written.status !== "completed") return
              expect(written.output).not.toContain("LSP errors detected in other files:")
              expect(written.output).not.toContain("gone-other.fake")
            }),
          ),
        ),
      )
    }),
  )

  it.live("patch delete clears related diagnostics cached by a non-matching server", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const main = path.join(tmp.path, "related-main.fake")
      const related = path.join(tmp.path, "related-cache.go")
      return Effect.promise(() => Promise.all([fs.writeFile(main, "x"), fs.writeFile(related, "y")])).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              const relatedReal = yield* Effect.promise(() => fs.realpath(related))
              yield* registerFake(
                lsp,
                fakeCommand("--pull", `--related-file=${relatedReal}`, "--message=related cache problem"),
              )
              yield* lsp.diagnostics({ file: main, timeoutMs: 1000 })
              expect(lsp.diagnosticsAll()[relatedReal]).toMatchObject([{ message: "related cache problem" }])
              const patch = ["*** Begin Patch", "*** Delete File: related-cache.go", "*** End Patch"].join("\n")
              const removed = yield* executeTool(registry, call("patch", { patchText: patch }, "call-delete-related"))
              expect(removed.status).toBe("completed")
              expect(lsp.diagnosticsAll()[relatedReal]).toBeUndefined()
            }),
          ),
        ),
      )
    }),
  )

  it.live("patch move clears cached diagnostics for the source path", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const old = path.join(tmp.path, "old-move.fake")
      return Effect.promise(() => fs.writeFile(old, "bad\n")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--severity=1", "--message=moved file problem"))
              const oldReal = yield* Effect.promise(() => fs.realpath(old))
              yield* lsp.diagnostics({ file: oldReal, timeoutMs: 1000 })
              expect(lsp.diagnosticsAll()[oldReal]).toBeDefined()
              const patch = [
                "*** Begin Patch",
                "*** Update File: old-move.fake",
                "*** Move to: new-move.fake",
                "@@",
                "-bad",
                "+good",
                "*** End Patch",
              ].join("\n")
              const moved = yield* executeTool(registry, call("patch", { patchText: patch }, "call-move-diagnostic"))
              expect(moved.status).toBe("completed")
              expect(lsp.diagnosticsAll()[oldReal]).toBeUndefined()
            }),
          ),
        ),
      )
    }),
  )

  it.live("write omits cached diagnostics for missing files", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const missing = path.join(tmp.path, "removed-outside-patch.fake")
      return Effect.promise(() => Promise.all([fs.writeFile(missing, "x"), fs.writeFile(path.join(tmp.path, "main.fake"), "y")])).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--severity=1", "--message=removed file problem"))
              const missingReal = yield* Effect.promise(() => fs.realpath(missing))
              yield* lsp.diagnostics({ file: missingReal, timeoutMs: 1000 })
              expect(lsp.diagnosticsAll()[missingReal]).toBeDefined()
              yield* Effect.promise(() => fs.rm(missing, { force: true }))
              expect(lsp.diagnosticsAll()[missingReal]).toBeUndefined()
              const written = yield* executeTool(
                registry,
                call("write", { path: "main.fake", content: "changed" }, "call-write-missing-other"),
              )
              expect(written.status).toBe("completed")
              if (written.status !== "completed") return
              expect(written.output).not.toContain("LSP errors detected in other files:")
              expect(written.output).not.toContain("removed-outside-patch.fake")
            }),
          ),
        ),
      )
    }),
  )

  it.live("write, patch and edit clear related diagnostics cached by non-matching servers", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const main = path.join(tmp.path, "invalidate-main.fake")
      const related = path.join(tmp.path, "invalidate-related.go")
      return Effect.promise(() => Promise.all([fs.writeFile(main, "x"), fs.writeFile(related, "one\n")])).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              const relatedReal = yield* Effect.promise(() => fs.realpath(related))
              yield* registerFake(
                lsp,
                fakeCommand("--pull", `--related-file=${relatedReal}`, "--message=related invalidation problem"),
              )
              const cache = () => lsp.diagnostics({ file: main, timeoutMs: 1000 })
              yield* cache()
              expect(lsp.diagnosticsAll()[relatedReal]).toMatchObject([{ message: "related invalidation problem" }])
              const unresolved = yield* lsp.diagnostics({ file: relatedReal, timeoutMs: 1000 }).pipe(
                Effect.match({
                  onFailure: (error) => error,
                  onSuccess: () => undefined,
                }),
              )
              expect(String(unresolved)).toContain("No language server handles")
              expect(lsp.diagnosticsAll()[relatedReal]).toBeUndefined()
              yield* cache()
              expect(lsp.diagnosticsAll()[relatedReal]).toMatchObject([{ message: "related invalidation problem" }])

              const written = yield* executeTool(
                registry,
                call("write", { path: "invalidate-related.go", content: "one\n" }, "call-invalidate-write"),
              )
              expect(written.status).toBe("completed")
              expect(lsp.diagnosticsAll()[relatedReal]).toBeUndefined()

              yield* cache()
              expect(lsp.diagnosticsAll()[relatedReal]).toMatchObject([{ message: "related invalidation problem" }])
              const patch = [
                "*** Begin Patch",
                "*** Update File: invalidate-related.go",
                "@@",
                "-one",
                "+two",
                "*** End Patch",
              ].join("\n")
              const patched = yield* executeTool(
                registry,
                call("patch", { patchText: patch }, "call-invalidate-patch"),
              )
              expect(patched.status).toBe("completed")
              expect(lsp.diagnosticsAll()[relatedReal]).toBeUndefined()

              yield* cache()
              expect(lsp.diagnosticsAll()[relatedReal]).toMatchObject([{ message: "related invalidation problem" }])
              const edited = yield* executeTool(
                registry,
                call("edit", { path: "invalidate-related.go", oldString: "two", newString: "three" }, "call-invalidate-edit"),
              )
              expect(edited.status).toBe("completed")
              expect(lsp.diagnosticsAll()[relatedReal]).toBeUndefined()
            }),
          ),
        ),
      )
    }),
  )

  it.live("write refreshes push diagnostics for identical contents", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const file = path.join(tmp.path, "same-content.fake")
      return Effect.promise(() => fs.writeFile(file, "same")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--severity=1", "--message=same content problem"))
              for (const id of ["same-content-1", "same-content-2"]) {
                const written = yield* executeTool(
                  registry,
                  call("write", { path: "same-content.fake", content: "same" }, id),
                )
                expect(written.status).toBe("completed")
                if (written.status !== "completed") return
                expect(written.output).toContain("same content problem")
              }
            }),
          ),
        ),
      )
    }),
  )

  it.live("write clears preopen diagnostics before collecting fresh results", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const file = path.join(tmp.path, "preopen-write.fake")
      return Effect.promise(() => fs.writeFile(file, "one")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(
                lsp,
                fakeCommand(
                  `--preopen-file=${file}`,
                  "--preopen-message=stale preopen diagnostic",
                  "--silent-did-open",
                  "--severity=1",
                  "--message=fresh write diagnostic",
                ),
              )
              yield* lsp.touch(file)
              expect(lsp.diagnosticsAll()[file]).toMatchObject([{ message: "stale preopen diagnostic" }])
              const written = yield* executeTool(
                registry,
                call("write", { path: "preopen-write.fake", content: "two" }, "call-write-preopen"),
              )
              expect(written.status).toBe("completed")
              if (written.status !== "completed") return
              expect(written.output).toContain("fresh write diagnostic")
              expect(written.output).not.toContain("stale preopen diagnostic")
              expect(lsp.diagnosticsAll()[file]).toMatchObject([{ message: "fresh write diagnostic" }])
            }),
          ),
        ),
      )
    }),
  )

  it.live("edit returns diagnostics for the committed formatted text", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      fixture.formatter = Layer.mock(Formatter.Service, {
        file: () => Effect.succeed(false),
      })
      const file = path.join(tmp.path, "edit.fake")
      return Effect.promise(() => fs.writeFile(file, "before")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--severity=1", "--message=edit problem"))
              const settled = yield* executeTool(
                registry,
                call("edit", { path: "edit.fake", oldString: "before", newString: "after" }, "call-edit"),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toContain("Edited edit.fake (1 replacement)")
              expect(settled.output).toContain("ERROR [1:1] edit problem")
              expect(settled.metadata?.diagnostics).toMatchObject({
                "edit.fake": [{ message: "edit problem", severity: 1 }],
              })
            }),
          ),
        ),
      )
    }),
  )

  it.live("patch reports empty diagnostics lists for clean files", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const gone = path.join(tmp.path, "gone.fake")
      return Effect.promise(() => fs.writeFile(gone, "bye\n")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, ({ registry, lsp }) =>
            Effect.gen(function* () {
              yield* registerFake(lsp, fakeCommand("--empty"))
              const patch = [
                "*** Begin Patch",
                "*** Add File: clean.fake",
                "+ok",
                "*** Delete File: gone.fake",
                "*** End Patch",
              ].join("\n")
              const settled = yield* executeTool(registry, call("patch", { patchText: patch }, "call-patch-clean"))
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.metadata?.diagnostics).toEqual({ "clean.fake": [], "gone.fake": [] })
            }),
          ),
        ),
      )
    }),
  )

  it.live("patch returns diagnostics for every changed file", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      return withTool(tmp.path, fixture, ({ registry, lsp }) =>
        Effect.gen(function* () {
          yield* registerFake(lsp, fakeCommand("--severity=1", "--message=patch problem"))
          const patch = [
            "*** Begin Patch",
            "*** Add File: added.fake",
            "+bad",
            "*** Add File: nested/second.fake",
            "+bad",
            "*** End Patch",
          ].join("\n")
          const settled = yield* executeTool(registry, call("patch", { patchText: patch }, "call-patch"))
          expect(settled.status).toBe("completed")
          if (settled.status !== "completed") return
          const content = settled.content?.map((item) => (item.type === "text" ? item.text : "")).join("") ?? ""
          expect(content).toContain("A added.fake")
          expect(content).toContain("A nested/second.fake")
          expect(content).toContain("ERROR [1:1] patch problem")
          expect(settled.metadata?.diagnostics).toMatchObject({
            "added.fake": [{ message: "patch problem", severity: 1 }],
            "nested/second.fake": [{ message: "patch problem", severity: 1 }],
          })
        }),
      )
    }),
  )
})
