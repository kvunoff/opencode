import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Config } from "@opencode/core/config"
import { ConfigLspBuiltinsPlugin } from "@opencode/core/config/plugin/lsp-builtins"
import { ConfigLspPlugin } from "@opencode/core/config/plugin/lsp"
import { Environment } from "@opencode/core/environment/index"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { Lsp } from "@opencode/core/lsp"
import { Npm } from "@opencode/util/npm"
import { AbsolutePath } from "@opencode/core/schema"
import { Document, Info } from "@opencode/schema/config"
import { location } from "./fixture/location"
import { withEnv } from "./fixture/env"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { host } from "./plugin/host"
import { transformEnvironmentFiles } from "./fixture/environment"

const decode = Schema.decodeUnknownSync(Info)
const fakeLsp = path.resolve(import.meta.dir, "fixture/fake-lsp.mjs")

function makeLayer(directory: string, entries: Document[]) {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return AppNodeBuilder.build(
    LayerNode.group([
      Location.node,
      Environment.node,
      FSUtil.node,
      Global.node,
      AppProcess.node,
      Npm.node,
      Config.node,
      Lsp.node,
    ]),
    [
      Location.node.replace(activeLocation),
      Environment.node.replace(transformEnvironmentFiles()),
      Config.node.replace(Config.testLayer(entries)),
    ],
  )
}

const doc = (value: unknown) => new Document({ type: "document", info: decode(value) })

const it = testEffect(Layer.empty)

describe("built-in LSP servers", () => {
  it.live("lsp true installs the built-in catalog and lsp false clears everything", () =>
    withTempDir((tmp) => {
      return Effect.gen(function* () {
        const service = yield* Lsp.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        const names = service.status().map((server) => server.name)
        expect(names).toContain("typescript")
        expect(names).toContain("gopls")
        expect(names).toContain("rust")
        expect(names).toContain("jdtls")
        expect(names).toContain("deno")
        expect(names).toHaveLength(37)
        expect(names).not.toContain("ty")
      }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })])))
    }),
  )

  it.live("config object overrides a built-in and keeps its matching metadata", () =>
    withTempDir((tmp) => {
      return Effect.gen(function* () {
        const service = yield* Lsp.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        let typescript = undefined as
          | { command: readonly string[]; extensions?: readonly string[]; markers?: readonly string[]; env?: Record<string, string> }
          | undefined
        yield* service.transform((editor) => {
          const server = editor.get("typescript")
          if (server)
            typescript = {
              command: server.command,
              ...(server.extensions ? { extensions: server.extensions } : {}),
              ...(server.markers ? { markers: server.markers } : {}),
              ...(server.env ? { env: server.env } : {}),
            }
        })
        expect(typescript?.command).toEqual(["custom-ts", "--stdio"])
        expect(typescript?.extensions).toContain(".ts")
        expect(typescript?.markers).toContain("package-lock.json")
        expect(typescript?.env).toEqual({ FOO: "1" })
        expect(service.status().map((server) => server.name)).toContain("gopls")
      }).pipe(
        Effect.provide(
          makeLayer(tmp.path, [
            doc({ lsp: { typescript: { command: ["custom-ts", "--stdio"], env: { FOO: "1" } } } }),
          ]),
        ),
      )
    }),
  )

  it.live("a built-in server resolved from PATH runs diagnostics", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const file = path.join(tmp.path, "main.go")
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.writeFile(file, "package main\n")
        await fs.writeFile(path.join(tmp.path, "go.mod"), "module example.com/test\n")
        await fs.writeFile(
          path.join(bin, "gopls"),
          `#!/bin/sh\nexec "${process.execPath}" "${fakeLsp}" "$@"\n`,
        )
        await fs.chmod(path.join(bin, "gopls"), 0o755)
      }).pipe(
        Effect.andThen(
          withEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }, () =>
            Effect.gen(function* () {
              const service = yield* Lsp.Service
              yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
              yield* ConfigLspPlugin.Plugin.effect(host())
              const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
              expect(diagnostics).toMatchObject([{ message: "fake diagnostic" }])
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )
  it.live("gopls prefers the nearest go.work root over a nested go.mod", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const marker = path.join(tmp.path, "gopls-cwd.log")
      const sub = path.join(tmp.path, "service")
      const file = path.join(sub, "main.go")
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.mkdir(sub)
        await fs.writeFile(path.join(tmp.path, "go.work"), "go 1.24\nuse ./service\n")
        await fs.writeFile(path.join(sub, "go.mod"), "module example.com/service\n")
        await fs.writeFile(file, "package main\n")
        await fs.writeFile(
          path.join(bin, "gopls"),
          `#!/bin/sh\necho "$PWD" >> "${marker}"\nexec "${process.execPath}" "${fakeLsp}" "$@"\n`,
        )
        await fs.chmod(path.join(bin, "gopls"), 0o755)
      }).pipe(
        Effect.andThen(
          withEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }, () =>
            Effect.gen(function* () {
              const service = yield* Lsp.Service
              yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
              yield* ConfigLspPlugin.Plugin.effect(host())
              yield* service.diagnostics({ file, timeoutMs: 1000 })
              const cwd = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim()
              expect(yield* Effect.promise(() => fs.realpath(cwd))).toBe(yield* Effect.promise(() => fs.realpath(tmp.path)))
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )

  it.live("kotlin-ls prefers a parent settings.gradle over a nested build.gradle", () =>
    withTempDir((tmp) => {
      const marker = path.join(tmp.path, "kotlin-cwd.log")
      const sub = path.join(tmp.path, "module")
      const file = path.join(sub, "main.kt")
      return Effect.gen(function* () {
        const global = yield* Global.Service
        const distPath = path.join(global.bin, "kotlin-ls")
        const launcher = path.join(distPath, path.sep === "\\" ? "kotlin-lsp.cmd" : "kotlin-lsp.sh")
        yield* Effect.promise(async () => {
          await fs.mkdir(sub)
          await fs.mkdir(distPath, { recursive: true })
          await fs.writeFile(path.join(tmp.path, "settings.gradle"), "rootProject.name = 'app'\n")
          await fs.writeFile(path.join(sub, "build.gradle"), "plugins {}\n")
          await fs.writeFile(file, "fun main() {}\n")
          await fs.writeFile(
            launcher,
            `#!/bin/sh\necho "$PWD" >> "${marker}"\nexec "${process.execPath}" "${fakeLsp}" "$@"\n`,
          )
          await fs.chmod(launcher, 0o755)
        })
        const service = yield* Lsp.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        yield* service.diagnostics({ file, timeoutMs: 1000 })
        const cwd = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim()
        expect(yield* Effect.promise(() => fs.realpath(cwd))).toBe(yield* Effect.promise(() => fs.realpath(tmp.path)))
      }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })])))
    }),
  )

})
