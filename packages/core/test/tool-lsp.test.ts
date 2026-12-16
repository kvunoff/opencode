import fs from "fs/promises"
import path from "path"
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
              expect(fixture.assertions).toMatchObject([{ action: "lsp", resources: ["*"], save: ["*"] }])
            }),
          ),
        ),
      )
    }),
  )
})

describe("LSP diagnostics in mutation tools", () => {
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
          expect(settled.metadata?.diagnostics).toMatchObject([{ message: "broken code", severity: 1 }])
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
          const patch = ["*** Begin Patch", "*** Add File: added.fake", "+bad", "*** End Patch"].join("\n")
          const settled = yield* executeTool(registry, call("patch", { patchText: patch }, "call-patch"))
          expect(settled.status).toBe("completed")
          if (settled.status !== "completed") return
          const content = settled.content?.map((item) => (item.type === "text" ? item.text : "")).join("") ?? ""
          expect(content).toContain("A added.fake")
          expect(content).toContain("ERROR [1:1] patch problem")
        }),
      )
    }),
  )
})

