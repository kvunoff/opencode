import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer, Schema, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigLspBuiltinsPlugin } from "@opencode/core/config/plugin/lsp-builtins"
import { ConfigLspPlugin } from "@opencode/core/config/plugin/lsp"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { Lsp } from "@opencode/core/lsp"
import { prepareOf } from "@opencode/core/lsp/runtime-server"
import { Npm } from "@opencode/util/npm"
import { AbsolutePath } from "@opencode/core/schema"
import { LspEvent } from "@opencode/schema/lsp-event"
import { Document, Info } from "@opencode/schema/config"
import { location } from "./fixture/location"
import { withEnv } from "./fixture/env"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { TestDatabase } from "./lib/database"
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

function makeBusLayer(directory: string, entries: Document[]) {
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
      Database.node,
      Bus.node,
    ]),
    [
      Location.node.replace(activeLocation),
      Environment.node.replace(transformEnvironmentFiles()),
      Config.node.replace(Config.testLayer(entries)),
      TestDatabase.replacement,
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
        let sourcekit: readonly string[] | undefined
        yield* service.transform((editor) => {
          sourcekit = editor.get("sourcekit-lsp")?.extensions
        })
        expect(sourcekit).toContain(".m")
        expect(sourcekit).toContain(".mm")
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

  it.live("config override keeps the built-in root resolver", () =>
    withTempDir((tmp) => {
      const marker = path.join(tmp.path, "override-cwd.log")
      const sub = path.join(tmp.path, "module")
      const file = path.join(sub, "main.kt")
      return Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.mkdir(sub)
          await fs.writeFile(path.join(tmp.path, "settings.gradle"), "rootProject.name = 'app'\n")
          await fs.writeFile(path.join(sub, "build.gradle"), "plugins {}\n")
          await fs.writeFile(file, "fun main() {}\n")
        })
        const service = yield* Lsp.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        yield* service.diagnostics({ file, timeoutMs: 1000 })
        const cwd = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim()
        expect(yield* Effect.promise(() => fs.realpath(cwd))).toBe(yield* Effect.promise(() => fs.realpath(tmp.path)))
      }).pipe(
        Effect.provide(
          makeLayer(tmp.path, [
            doc({
              lsp: {
                "kotlin-ls": { command: [process.execPath, fakeLsp, `--cwd-file=${marker}`] },
              },
            }),
          ]),
        ),
      )
    }),
  )

  it.live("gopls falls back to the nearest go.mod when no go.work exists", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const marker = path.join(tmp.path, "gopls-fallback-cwd.log")
      const sub = path.join(tmp.path, "service")
      const file = path.join(sub, "main.go")
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.mkdir(sub)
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
              expect(yield* Effect.promise(() => fs.realpath(cwd))).toBe(
                yield* Effect.promise(() => fs.realpath(sub)),
              )
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )

  it.live("kotlin-ls uses build.gradle and pom fallback roots without settings.gradle", () =>
    withTempDir((tmp) => {
      const marker = path.join(tmp.path, "kotlin-fallback-cwd.log")
      const gradle = path.join(tmp.path, "gradle-module")
      const maven = path.join(tmp.path, "maven-module")
      const gradleFile = path.join(gradle, "main.kt")
      const mavenFile = path.join(maven, "main.kt")
      return Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.mkdir(gradle, { recursive: true })
          await fs.mkdir(maven, { recursive: true })
          await fs.writeFile(path.join(gradle, "build.gradle"), "plugins {}\n")
          await fs.writeFile(path.join(maven, "pom.xml"), "<project/>\n")
          await fs.writeFile(gradleFile, "fun main() {}\n")
          await fs.writeFile(mavenFile, "fun main() {}\n")
        })
        const service = yield* Lsp.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        yield* service.diagnostics({ file: gradleFile, timeoutMs: 1000 })
        yield* service.diagnostics({ file: mavenFile, timeoutMs: 1000 })
        const lines = (yield* Effect.promise(() => fs.readFile(marker, "utf8")))
          .trim()
          .split("\n")
          .filter(Boolean)
        const cwds = yield* Effect.promise(() => Promise.all(lines.map((line) => fs.realpath(line))))
        expect(cwds).toEqual(
          yield* Effect.promise(() =>
            Promise.all([fs.realpath(gradle), fs.realpath(maven)]),
          ),
        )
      }).pipe(
        Effect.provide(
          makeLayer(tmp.path, [
            doc({
              lsp: {
                "kotlin-ls": { command: [process.execPath, fakeLsp, `--cwd-file=${marker}`] },
              },
            }),
          ]),
        ),
      )
    }),
  )

  it.live("built-in dockerfile server sends the Dockerfile languageId", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const log = path.join(tmp.path, "docker-language.log")
      const file = path.join(tmp.path, "Dockerfile")
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.writeFile(file, "FROM scratch\n")
        await fs.writeFile(
          path.join(bin, "docker-langserver"),
          `#!/bin/sh\nexec "${process.execPath}" "${fakeLsp}" "--language-log=${log}" "$@"\n`,
        )
        await fs.chmod(path.join(bin, "docker-langserver"), 0o755)
      }).pipe(
        Effect.andThen(
          withEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }, () =>
            Effect.gen(function* () {
              const service = yield* Lsp.Service
              yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
              yield* ConfigLspPlugin.Plugin.effect(host())
              yield* service.diagnostics({ file, timeoutMs: 1000 })
              expect((yield* Effect.promise(() => fs.readFile(log, "utf8"))).trim()).toBe("dockerfile")
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )

  it.live("rust falls back to the project root when no Cargo marker exists", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const marker = path.join(tmp.path, "rust-cwd.log")
      const file = path.join(tmp.path, "standalone.rs")
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.writeFile(file, "fn main() {}\n")
        await fs.writeFile(
          path.join(bin, "rust-analyzer"),
          `#!/bin/sh\necho "$PWD" >> "${marker}"\nexec "${process.execPath}" "${fakeLsp}" "$@"\n`,
        )
        await fs.chmod(path.join(bin, "rust-analyzer"), 0o755)
      }).pipe(
        Effect.andThen(
          withEnv({ PATH: `${bin}:/usr/bin:/bin` }, () =>
            Effect.gen(function* () {
              const service = yield* Lsp.Service
              yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
              yield* ConfigLspPlugin.Plugin.effect(host())
              const diagnostics = yield* service.diagnostics({ file, timeoutMs: 1000 })
              expect(diagnostics).toMatchObject([{ message: "fake diagnostic" }])
              const cwd = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim()
              expect(yield* Effect.promise(() => fs.realpath(cwd))).toBe(
                yield* Effect.promise(() => fs.realpath(tmp.path)),
              )
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )

  it.live("razor selects the newest Roslyn extension by modification time", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const extensions = path.join(tmp.path, "extensions")
      const marker = path.join(tmp.path, "roslyn-args.log")
      const file = path.join(tmp.path, "Component.razor")
      const extension = async (name: string) => {
        const dir = path.join(extensions, name, ".razorExtension")
        await fs.mkdir(path.join(dir, "Targets"), { recursive: true })
        await fs.writeFile(path.join(dir, "Microsoft.CodeAnalysis.Razor.Compiler.dll"), "x")
        await fs.writeFile(path.join(dir, "Targets", "Microsoft.NET.Sdk.Razor.DesignTime.targets"), "x")
        await fs.writeFile(path.join(dir, "Microsoft.VisualStudioCode.RazorExtension.dll"), "x")
        return path.join(extensions, name)
      }
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.writeFile(file, "<div></div>\n")
        const old = await extension("ms-dotnettools.csharp-2.9.0")
        const newer = await extension("ms-dotnettools.csharp-2.10.0")
        await fs.utimes(old, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
        await fs.utimes(newer, new Date(1_800_000_000_000), new Date(1_800_000_000_000))
        await fs.writeFile(
          path.join(bin, "roslyn-language-server"),
          `#!/bin/sh\nprintf '%s\\n' "$@" > "${marker}"\nexec "${process.execPath}" "${fakeLsp}" "$@"\n`,
        )
        await fs.chmod(path.join(bin, "roslyn-language-server"), 0o755)
      }).pipe(
        Effect.andThen(
          withEnv({ PATH: `${bin}:/usr/bin:/bin`, VSCODE_EXTENSIONS: extensions }, () =>
            Effect.gen(function* () {
              const service = yield* Lsp.Service
              yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
              yield* ConfigLspPlugin.Plugin.effect(host())
              yield* service.diagnostics({ file, timeoutMs: 1000 })
              const args = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim()
              expect(args).toContain("ms-dotnettools.csharp-2.10.0")
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )

  it.live("deduplicates concurrent Roslyn tool installs", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const home = path.join(tmp.path, "dotnet-home")
      const marker = path.join(tmp.path, "dotnet-install.log")
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.writeFile(
          path.join(bin, "dotnet"),
          `#!/bin/sh\necho install >> "${marker}"\nsleep 0.15\nmkdir -p "$DOTNET_CLI_HOME/.dotnet/tools"\nprintf '#!/bin/sh\\nexit 0\\n' > "$DOTNET_CLI_HOME/.dotnet/tools/roslyn-language-server"\nchmod 755 "$DOTNET_CLI_HOME/.dotnet/tools/roslyn-language-server"\nexit 0\n`,
        )
        await fs.chmod(path.join(bin, "dotnet"), 0o755)
      }).pipe(
        Effect.andThen(
          withEnv({ PATH: `${bin}:/usr/bin:/bin`, DOTNET_CLI_HOME: home }, () =>
            Effect.gen(function* () {
              const service = yield* Lsp.Service
              yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
              yield* ConfigLspPlugin.Plugin.effect(host())
              let server = undefined as Parameters<typeof prepareOf>[0] | undefined
              yield* service.transform((editor) => {
                server = editor.get("csharp")
              })
              const prepare = server ? prepareOf(server) : undefined
              expect(prepare).toBeDefined()
              if (!prepare) return
              const [first, second] = yield* Effect.all([prepare(tmp.path), prepare(tmp.path)], {
                concurrency: "unbounded",
              })
              expect(first?.command[0]).toContain("roslyn-language-server")
              expect(second).toEqual(first)
              const lines = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
              expect(lines).toHaveLength(1)
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )

  it.live("terraform and julia roots use project markers instead of source globs", () =>
    withTempDir((tmp) => {
      const terraformMarker = path.join(tmp.path, "terraform-cwd.log")
      const juliaMarker = path.join(tmp.path, "julia-cwd.log")
      const terraformFile = path.join(tmp.path, "modules", "vpc", "main.tf")
      const juliaFile = path.join(tmp.path, "src", "Foo.jl")
      return Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(terraformFile), { recursive: true })
          await fs.mkdir(path.dirname(juliaFile), { recursive: true })
          await fs.writeFile(path.join(tmp.path, ".terraform.lock.hcl"), "")
          await fs.writeFile(path.join(tmp.path, "Project.toml"), 'name = "App"\n')
          await fs.writeFile(terraformFile, 'resource "null_resource" "x" {}\n')
          await fs.writeFile(juliaFile, "module Foo end\n")
        })
        const service = yield* Lsp.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        yield* service.diagnostics({ file: terraformFile, timeoutMs: 1000 })
        yield* service.diagnostics({ file: juliaFile, timeoutMs: 1000 })
        const terraformCwd = (yield* Effect.promise(() => fs.readFile(terraformMarker, "utf8"))).trim()
        const juliaCwd = (yield* Effect.promise(() => fs.readFile(juliaMarker, "utf8"))).trim()
        expect(yield* Effect.promise(() => fs.realpath(terraformCwd))).toBe(
          yield* Effect.promise(() => fs.realpath(tmp.path)),
        )
        expect(yield* Effect.promise(() => fs.realpath(juliaCwd))).toBe(
          yield* Effect.promise(() => fs.realpath(tmp.path)),
        )
      }).pipe(
        Effect.provide(
          makeLayer(tmp.path, [
            doc({
              lsp: {
                terraform: { command: [process.execPath, fakeLsp, `--cwd-file=${terraformMarker}`] },
                julials: { command: [process.execPath, fakeLsp, `--cwd-file=${juliaMarker}`] },
              },
            }),
          ]),
        ),
      )
    }),
  )

  it.live("jdtls prefers nested settings over a parent wrapper and skips standalone files", () =>
    withTempDir((tmp) => {
      const marker = path.join(tmp.path, "jdtls-cwd.log")
      const project = path.join(tmp.path, "gradle")
      const appFile = path.join(project, "app", "src", "Main.java")
      const standaloneFile = path.join(tmp.path, "standalone", "Main.java")
      return Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(appFile), { recursive: true })
          await fs.mkdir(path.dirname(standaloneFile), { recursive: true })
          await fs.writeFile(path.join(project, "gradlew"), "#!/bin/sh\n")
          await fs.writeFile(path.join(project, "app", "settings.gradle"), "rootProject.name = 'app'\n")
          await fs.writeFile(appFile, "class Main {}\n")
          await fs.writeFile(standaloneFile, "class Main {}\n")
        })
        const service = yield* Lsp.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        yield* service.diagnostics({ file: appFile, timeoutMs: 1000 })
        const cwd = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim()
        expect(yield* Effect.promise(() => fs.realpath(cwd))).toBe(
          yield* Effect.promise(() => fs.realpath(path.join(project, "app"))),
        )
        const skipped = yield* service.diagnostics({ file: standaloneFile }).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => undefined,
          }),
        )
        expect(String(skipped)).toContain("No language server handles")
      }).pipe(
        Effect.provide(
          makeLayer(tmp.path, [
            doc({
              lsp: {
                jdtls: { command: [process.execPath, fakeLsp, `--cwd-file=${marker}`] },
              },
            }),
          ]),
        ),
      )
    }),
  )

  it.live("retries Roslyn installation after a failed attempt", () =>
    withTempDir((tmp) => {
      const bin = path.join(tmp.path, "bin")
      const home = path.join(tmp.path, "dotnet-home")
      const marker = path.join(tmp.path, "dotnet-install.log")
      const attempted = path.join(tmp.path, "dotnet-attempted")
      return Effect.promise(async () => {
        await fs.mkdir(bin)
        await fs.writeFile(
          path.join(bin, "dotnet"),
          `#!/bin/sh\necho install >> "${marker}"\nif [ ! -f "${attempted}" ]; then\n  touch "${attempted}"\n  exit 1\nfi\nmkdir -p "$DOTNET_CLI_HOME/.dotnet/tools"\nprintf '#!/bin/sh\\nexit 0\\n' > "$DOTNET_CLI_HOME/.dotnet/tools/roslyn-language-server"\nchmod 755 "$DOTNET_CLI_HOME/.dotnet/tools/roslyn-language-server"\nexit 0\n`,
        )
        await fs.chmod(path.join(bin, "dotnet"), 0o755)
      }).pipe(
        Effect.andThen(
          withEnv({ PATH: `${bin}:/usr/bin:/bin`, DOTNET_CLI_HOME: home }, () =>
            Effect.gen(function* () {
              const service = yield* Lsp.Service
              yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
              yield* ConfigLspPlugin.Plugin.effect(host())
              let server = undefined as Parameters<typeof prepareOf>[0] | undefined
              yield* service.transform((editor) => {
                server = editor.get("csharp")
              })
              const prepare = server ? prepareOf(server) : undefined
              expect(prepare).toBeDefined()
              if (!prepare) return
              const first = yield* prepare(tmp.path)
              expect(first).toBeUndefined()
              const second = yield* prepare(tmp.path)
              expect(second?.command[0]).toContain("roslyn-language-server")
              const lines = (yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split("\n")
              expect(lines).toHaveLength(2)
            }).pipe(Effect.provide(makeLayer(tmp.path, [doc({ lsp: true })]))),
          ),
        ),
      )
    }),
  )

  it.live("does not turn an inactive built-in override into a wildcard server", () =>
    withTempDir((tmp) =>
      withEnv({ OPENCODE_EXPERIMENTAL_LSP_TY: "true" }, () =>
        Effect.gen(function* () {
          const service = yield* Lsp.Service
          yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
          yield* ConfigLspPlugin.Plugin.effect(host())
          expect(service.status().map((server) => server.name)).not.toContain("pyright")
          let wildcard: string[] = []
          yield* service.transform((editor) => {
            wildcard = editor
              .list()
              .filter((server) => !server.extensions?.length)
              .map((server) => server.name)
          })
          expect(wildcard).toEqual([])
        }).pipe(
          Effect.provide(
            makeLayer(tmp.path, [
              doc({ lsp: { pyright: { command: [process.execPath, fakeLsp] } } }),
            ]),
          ),
        ),
      ),
    ),
  )

  it.live("publishes lsp.updated with the Location context", () =>
    withTempDir((tmp) => {
      const file = path.join(tmp.path, "event.fake")
      return Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(file, "x"))
        const service = yield* Lsp.Service
        const bus = yield* Bus.Service
        yield* ConfigLspBuiltinsPlugin.Plugin.effect(host())
        yield* ConfigLspPlugin.Plugin.effect(host())
        const received = yield* bus.subscribe(LspEvent.Updated).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        )
        yield* Effect.yieldNow
        yield* service.diagnostics({ file, timeoutMs: 2000 })
        const events = yield* Fiber.join(received).pipe(Effect.timeout("2 seconds"))
        const event = Array.from(events)[0]
        expect(String(event?.location?.directory)).toBe(tmp.path)
      }).pipe(
        Effect.provide(
          makeBusLayer(tmp.path, [
            doc({ lsp: { fake: { command: [process.execPath, fakeLsp], extensions: [".fake"] } } }),
          ]),
        ),
      )
    }),
  )

})
