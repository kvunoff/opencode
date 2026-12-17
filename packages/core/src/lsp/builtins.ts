import { Lsp as Schema } from "@opencode/schema/lsp"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { Duration, Effect, Option } from "effect"
import path from "node:path"
import { which } from "../util/which.js"
import { Location } from "../location.js"
import { attach, attachRoot, type Prepared } from "./runtime-server.js"

export interface Services {
  readonly fs: FSUtil.Interface
  readonly processes: AppProcess.Interface
  readonly npm: Npm.Interface
  readonly global: Global.Interface
  readonly location: Location.Interface
  readonly download: boolean
  readonly experimentalTy: boolean
}

const truthy = (value: string | undefined) => {
  if (!value) return false
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes"
}

export const disableDownload = () => truthy(process.env.OPENCODE_DISABLE_LSP_DOWNLOAD)
export const experimentalTy = () => truthy(process.env.OPENCODE_EXPERIMENTAL_LSP_TY)

const TIMEOUT_SECONDS = 120

type RunOptions = {
  readonly cwd?: string
  readonly env?: Record<string, string | undefined>
  readonly extendEnv?: boolean
  readonly timeout?: number
}

type RunResult = { readonly exitCode: number; readonly stdout: Buffer; readonly stderr: Buffer }

function helpers(input: Services) {
  const fs = input.fs
  const processes = input.processes
  const npm = input.npm
  const global = input.global
  const location = input.location
  const platform = process.platform

  const whichCmd = (cmd: string) => which(cmd, process.env, global.bin) ?? undefined

  const exists = (file: string) => fs.existsSafe(file)

  const readText = (file: string) => fs.readFileStringSafe(file).pipe(Effect.catch(() => Effect.succeed(undefined)))

  const parseJson = <A>(bytes: Uint8Array) =>
    Effect.try({
      try: () => JSON.parse(Buffer.from(bytes).toString()) as A,
      catch: () => new Error("invalid JSON response"),
    }).pipe(Effect.catch(() => Effect.succeed(undefined as A | undefined)))

  const run = (command: readonly string[], options: RunOptions = {}) => {
    if (command.length === 0) return Effect.succeed(undefined as RunResult | undefined)
    return processes
      .run(
        ChildProcess.make(command[0]!, command.slice(1), {
          cwd: options.cwd,
          env: options.env,
          extendEnv: options.extendEnv ?? true,
          stdin: "ignore",
        }),
        { timeout: Duration.seconds(options.timeout ?? TIMEOUT_SECONDS) },
      )
      .pipe(
        Effect.map((result) => ({
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        })),
        Effect.catch(() => Effect.succeed(undefined as RunResult | undefined)),
      )
  }

  const runOk = (command: readonly string[], options?: RunOptions) =>
    run(command, options).pipe(Effect.map((result) => result?.exitCode === 0))

  const runText = (command: readonly string[], options?: RunOptions) =>
    run(command, options).pipe(Effect.map((result) => (result ? result.stdout.toString().trim() : "")))

  const findUp = (target: string, start: string, stop: string = location.project.directory) =>
    fs
      .findUp(target, start, stop)
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))

  const findFirst = (target: string, start: string, stop: string = location.project.directory) =>
    findUp(target, start, stop).pipe(Effect.map((items) => items[0]))

  const modulePath = (specifier: string, directory: string) =>
    Effect.promise(async () => {
      try {
        const { createRequire } = await import("node:module")
        return createRequire(path.join(directory, "package.json")).resolve(specifier)
      } catch {
        return undefined
      }
    })

  const fetchBytes = (url: string) =>
    Effect.tryPromise({
      try: async () => {
        const response = await fetch(url)
        if (!response.ok) return undefined
        return new Uint8Array(await response.arrayBuffer())
      },
      catch: () => new Error("download failed"),
    }).pipe(Effect.catch(() => Effect.succeed(undefined as Uint8Array | undefined)))

  const download = (url: string, destination: string) =>
    Effect.gen(function* () {
      const bytes = yield* fetchBytes(url)
      if (!bytes || bytes.byteLength === 0) return false
      const written = yield* fs
        .writeWithDirs(destination, bytes)
        .pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)))
      return written
    })

  const extractZip = (archive: string, destination: string) =>
    Effect.gen(function* () {
      yield* fs.ensureDir(destination).pipe(Effect.ignore)
      if (platform === "win32") {
        const safeArchive = path.resolve(archive).replaceAll("'", "''")
        const safeDestination = path.resolve(destination).replaceAll("'", "''")
        const command = `$global:ProgressPreference = 'SilentlyContinue'; Expand-Archive -Path '${safeArchive}' -DestinationPath '${safeDestination}' -Force`
        return yield* runOk(["powershell", "-NoProfile", "-NonInteractive", "-Command", command])
      }
      return yield* runOk(["unzip", "-o", "-q", archive, "-d", destination])
    })

  const extractTar = (archive: string, destination: string, flags: string[] = []) =>
    Effect.gen(function* () {
      yield* fs.ensureDir(destination).pipe(Effect.ignore)
      return yield* runOk(["tar", ...flags, "-xf", archive, "-C", destination])
    })

  const chmodExecutable = (file: string) =>
    platform === "win32" ? Effect.void : fs.chmod(file, 0o755).pipe(Effect.ignore)

  const remove = (file: string) => fs.remove(file, { force: true, recursive: true }).pipe(Effect.ignore)

  const ensureDir = (directory: string) => fs.ensureDir(directory).pipe(Effect.ignore)

  const npmWhich = (pkg: string, bin?: string) =>
    input.download ? npm.which(pkg, bin) : Effect.succeed(undefined as string | undefined)

  const serverPath = (root: string, relative: string) => path.join(root, relative)

  const pythonInitialization = (root: string) =>
    Effect.gen(function* () {
      const candidates = [
        process.env.VIRTUAL_ENV,
        path.join(root, ".venv"),
        path.join(root, "venv"),
      ].filter((item): item is string => item !== undefined)
      for (const venv of candidates) {
        const python =
          platform === "win32" ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python")
        if (yield* exists(python)) return { pythonPath: python } as Record<string, string>
      }
      return undefined
    })

  const findProjectBinary = (root: string, relative: string) =>
    Effect.gen(function* () {
      const direct = serverPath(root, relative)
      if (yield* exists(direct)) return direct
      const up = yield* findUp(relative, root, location.project.directory)
      return up[0]
    })

  const typescriptTsdk = (root: string) =>
    Effect.gen(function* () {
      const found = yield* findFirst("node_modules/typescript/lib/tsserver.js", root, location.project.directory)
      if (found) return path.dirname(found)
      const resolved = yield* modulePath("typescript/lib/tsserver.js", root)
      return resolved ? path.dirname(resolved) : undefined
    })

  const make = (
    definition: Omit<Schema.Server, "command"> & { readonly command?: string[] },
    prepare: (root: string) => Effect.Effect<Prepared | undefined>,
  ) =>
    attach(
      Schema.Server.make({
        ...definition,
        command: definition.command ?? [definition.name],
      }),
      prepare,
    )

  return {
    fs,
    processes,
    npm,
    global,
    location,
    platform,
    whichCmd,
    exists,
    readText,
    parseJson,
    run,
    runOk,
    runText,
    findUp,
    findFirst,
    modulePath,
    fetchBytes,
    download,
    extractZip,
    extractTar,
    chmodExecutable,
    remove,
    ensureDir,
    npmWhich,
    pythonInitialization,
    findProjectBinary,
    typescriptTsdk,
    make,
  }
}

export function make(services: Services): Schema.Server[] {
  const h = helpers(services)
  const { fs, run, runOk, exists, readText, parseJson, modulePath, global, platform } = h

  const NearestRoot = (markers: string[], excludeMarkers?: string[]) => ({
    markers,
    ...(excludeMarkers ? { excludeMarkers } : {}),
  })

  // --- Common toolchains ---

  const deno = h.make(
    {
      name: "deno",
      extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs"],
      markers: ["deno.json", "deno.jsonc"],
      strict: true,
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("deno")
        if (!bin) return undefined
        return { command: [bin, "lsp"] }
      }),
  )

  const typescript = h.make(
    {
      name: "typescript",
      extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
      ...NearestRoot(["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"], [
        "deno.json",
        "deno.jsonc",
      ]),
    },
    (root) =>
      Effect.gen(function* () {
        // Like V1, TypeScript requires the project's own typescript dependency so tsserver matches it.
        const tsdk = yield* h.typescriptTsdk(root)
        if (!tsdk) return undefined
        let bin = h.whichCmd("typescript-language-server")
        if (!bin) bin = yield* h.npmWhich("typescript-language-server")
        if (!bin) return undefined
        return {
          command: [bin, "--stdio"],
          initialization: { tsserver: { path: path.join(tsdk, "tsserver.js") } },
        }
      }),
  )

  const vue = h.make(
    {
      name: "vue",
      extensions: [".vue"],
      ...NearestRoot(["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"]),
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("vue-language-server")
        if (!bin) bin = yield* h.npmWhich("@vue/language-server")
        if (!bin) return undefined
        return { command: [bin, "--stdio"] }
      }),
  )

  const eslint = h.make(
    {
      name: "eslint",
      extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue"],
      ...NearestRoot(["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"]),
    },
    (root) =>
      Effect.gen(function* () {
        const eslintModule = yield* modulePath("eslint", root)
        if (!eslintModule) return undefined
        const finalPath = path.join(global.bin, "vscode-eslint")
        const serverPath = path.join(finalPath, "server", "out", "eslintServer.js")
        if (!(yield* exists(serverPath))) {
          if (!services.download) return undefined
          const zipPath = path.join(global.bin, "vscode-eslint.zip")
          if (!(yield* h.download("https://github.com/microsoft/vscode-eslint/archive/refs/heads/main.zip", zipPath)))
            return undefined
          yield* h.ensureDir(global.bin)
          if (!(yield* h.extractZip(zipPath, global.bin))) return undefined
          yield* h.remove(zipPath)
          const extracted = path.join(global.bin, "vscode-eslint-main")
          yield* h.remove(finalPath)
          const moved = yield* fs
            .rename(extracted, finalPath)
            .pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)))
          if (!moved) return undefined
          const npmCmd = platform === "win32" ? "npm.cmd" : "npm"
          const installed = yield* runOk([npmCmd, "install"], { cwd: finalPath })
          if (!installed) return undefined
          const compiled = yield* runOk([npmCmd, "run", "compile"], { cwd: finalPath })
          if (!compiled) return undefined
        }
        if (!(yield* exists(serverPath))) return undefined
        return { command: ["node", serverPath, "--stdio"] }
      }),
  )

  const oxlint = h.make(
    {
      name: "oxlint",
      extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".astro", ".svelte"],
      ...NearestRoot(
        [
          ".oxlintrc.json",
          "package-lock.json",
          "bun.lockb",
          "bun.lock",
          "pnpm-lock.yaml",
          "yarn.lock",
          "package.json",
        ],
        undefined,
      ),
    },
    (root) =>
      Effect.gen(function* () {
        const ext = platform === "win32" ? ".cmd" : ""
        const resolveBin = (target: string) =>
          Effect.gen(function* () {
            const found = yield* h.findFirst(target, root)
            if (found) return found
            return h.whichCmd(path.basename(target)) ?? undefined
          })
        const lintBin = yield* resolveBin(path.join("node_modules", ".bin", "oxlint" + ext))
        if (lintBin) {
          const help = yield* run([lintBin, "--help"])
          if (help && help.stdout.toString().includes("--lsp")) return { command: [lintBin, "--lsp"] }
        }
        const serverBin = yield* resolveBin(path.join("node_modules", ".bin", "oxc_language_server" + ext))
        if (serverBin) return { command: [serverBin] }
        const oxc = h.whichCmd("oxc_language_server")
        if (oxc) return { command: [oxc] }
        return undefined
      }),
  )

  const biome = h.make(
    {
      name: "biome",
      extensions: [
        ".ts",
        ".tsx",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
        ".mts",
        ".cts",
        ".json",
        ".jsonc",
        ".vue",
        ".astro",
        ".svelte",
        ".css",
        ".graphql",
        ".gql",
        ".html",
      ],
      ...NearestRoot([
        "biome.json",
        "biome.jsonc",
        "package-lock.json",
        "bun.lockb",
        "bun.lock",
        "pnpm-lock.yaml",
        "yarn.lock",
      ]),
    },
    (root) =>
      Effect.gen(function* () {
        const local = path.join(root, "node_modules", ".bin", "biome")
        let bin: string | undefined = (yield* exists(local)) ? local : h.whichCmd("biome")
        if (!bin) {
          const module = yield* modulePath("biome", root)
          if (!module) return undefined
          bin = yield* h.npmWhich("biome")
        }
        if (!bin) return undefined
        return { command: [bin, "lsp-proxy", "--stdio"] }
      }),
  )

  const gopls = h.make(
    {
      name: "gopls",
      extensions: [".go"],
      markers: ["go.work", "go.mod", "go.sum"],
    },
    (root) =>
      Effect.gen(function* () {
        let bin = h.whichCmd("gopls")
        if (!bin) {
          if (!h.whichCmd("go") || !services.download) return undefined
          yield* runOk(["go", "install", "golang.org/x/tools/gopls@latest"], {
            env: { ...process.env, GOBIN: global.bin },
          })
          bin = path.join(global.bin, "gopls" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
        }
        return { command: [bin] }
      }),
  )
  attachRoot(gopls, ({ boundary, directory, exists: check, path: paths }) =>
    Effect.gen(function* () {
      // V1 picks the nearest go.work, then falls back to the nearest go.mod/go.sum marker.
      let current = directory
      while (true) {
        if (yield* check(paths.join(current, "go.work"))) return current
        if (current === boundary) return undefined
        const parent = paths.dirname(current)
        if (parent === current || !parent.startsWith(boundary)) return undefined
        current = parent
      }
    }),
  )

  const rubocop = h.make(
    {
      name: "ruby-lsp",
      extensions: [".rb", ".rake", ".gemspec", ".ru"],
      ...NearestRoot(["Gemfile"]),
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("rubocop")
        if (!bin) {
          if (!h.whichCmd("ruby") || !h.whichCmd("gem") || !services.download) return undefined
          const ok = yield* runOk(["gem", "install", "rubocop", "--bindir", global.bin])
          if (!ok) return undefined
          bin = path.join(global.bin, "rubocop" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
        }
        return { command: [bin, "--lsp"] }
      }),
  )

  const ty = h.make(
    {
      name: "ty",
      extensions: [".py", ".pyi"],
      ...NearestRoot([
        "pyproject.toml",
        "ty.toml",
        "setup.py",
        "setup.cfg",
        "requirements.txt",
        "Pipfile",
        "pyrightconfig.json",
      ]),
    },
    (root) =>
      Effect.gen(function* () {
        if (!services.experimentalTy) return undefined
        let binary = h.whichCmd("ty")
        if (!binary) {
          const candidates = [process.env.VIRTUAL_ENV, path.join(root, ".venv"), path.join(root, "venv")].filter(
            (item): item is string => item !== undefined,
          )
          for (const venv of candidates) {
            const candidate =
              platform === "win32" ? path.join(venv, "Scripts", "ty.exe") : path.join(venv, "bin", "ty")
            if (yield* exists(candidate)) {
              binary = candidate
              break
            }
          }
        }
        if (!binary) return undefined
        const initialization = yield* h.pythonInitialization(root)
        return { command: [binary, "server"], ...(initialization ? { initialization } : {}) }
      }),
  )

  const pyright = h.make(
    {
      name: "pyright",
      extensions: [".py", ".pyi"],
      ...NearestRoot(["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile", "pyrightconfig.json"]),
    },
    (root) =>
      Effect.gen(function* () {
        if (services.experimentalTy) return undefined
        let binary = h.whichCmd("pyright-langserver")
        if (!binary) {
          if (!services.download) return undefined
          binary = yield* h.npmWhich("pyright", "pyright-langserver")
        }
        if (!binary) return undefined
        const initialization = yield* h.pythonInitialization(root)
        return { command: [binary, "--stdio"], ...(initialization ? { initialization } : {}) }
      }),
  )

  const elixirLs = h.make(
    {
      name: "elixir-ls",
      extensions: [".ex", ".exs"],
      ...NearestRoot(["mix.exs", "mix.lock"]),
    },
    () =>
      Effect.gen(function* () {
        let binary = h.whichCmd("elixir-ls")
        if (!binary) {
          const installDir = path.join(global.bin, "elixir-ls-master")
          binary = path.join(
            global.bin,
            "elixir-ls-master",
            "release",
            platform === "win32" ? "language_server.bat" : "language_server.sh",
          )
          if (!(yield* exists(binary))) {
            if (!h.whichCmd("elixir") || !services.download) return undefined
            const zipPath = path.join(global.bin, "elixir-ls.zip")
            if (!(yield* h.download("https://github.com/elixir-lsp/elixir-ls/archive/refs/heads/master.zip", zipPath)))
              return undefined
            if (!(yield* h.extractZip(zipPath, global.bin))) return undefined
            yield* h.remove(zipPath)
            const env = { ...process.env, MIX_ENV: "prod" }
            if (!(yield* runOk(["mix", "deps.get"], { cwd: installDir, env }))) return undefined
            if (!(yield* runOk(["mix", "compile"], { cwd: installDir, env }))) return undefined
            if (!(yield* runOk(["mix", "elixir_ls.release2", "-o", "release"], { cwd: installDir, env })))
              return undefined
            if (!(yield* exists(binary))) return undefined
          }
        }
        return { command: [binary] }
      }),
  )

  const zls = h.make(
    {
      name: "zls",
      extensions: [".zig", ".zon"],
      ...NearestRoot(["build.zig"]),
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("zls")
        if (!bin) {
          if (!h.whichCmd("zig") || !services.download) return undefined
          const releaseBytes = yield* h.fetchBytes("https://api.github.com/repos/zigtools/zls/releases/latest")
          if (!releaseBytes) return undefined
          const release = yield* parseJson<{
            assets?: { name?: string; browser_download_url?: string }[]
          }>(releaseBytes)
          if (!release) return undefined
          const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : "x86"
          const osName = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux"
          const ext = platform === "win32" ? "zip" : "tar.xz"
          const assetName = `zls-${arch}-${osName}.${ext}`
          const asset = release.assets?.find((item) => item.name === assetName)
          if (!asset?.browser_download_url) return undefined
          const temp = path.join(global.bin, assetName)
          if (!(yield* h.download(asset.browser_download_url, temp))) return undefined
          const extracted =
            ext === "zip"
              ? yield* h.extractZip(temp, global.bin)
              : yield* h.extractTar(temp, global.bin)
          if (!extracted) return undefined
          yield* h.remove(temp)
          bin = path.join(global.bin, "zls" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
          yield* h.chmodExecutable(bin)
        }
        return { command: [bin] }
      }),
  )

  const roslynPath = () =>
    Effect.gen(function* () {
      const home = process.env.DOTNET_CLI_HOME ?? global.home
      const bin = path.join(
        home,
        ".dotnet",
        "tools",
        "roslyn-language-server" + (platform === "win32" ? ".cmd" : ""),
      )
      return (yield* exists(bin)) ? bin : undefined
    })

  let roslyn: Effect.Effect<string | undefined> | undefined
  const getRoslyn = () =>
    Effect.gen(function* () {
      if (roslyn) return yield* roslyn
      const lookup = Effect.gen(function* () {
        let bin = h.whichCmd("roslyn-language-server")
        if (bin) return bin
        bin = yield* roslynPath()
        if (bin) return bin
        if (!h.whichCmd("dotnet") || !services.download) return undefined
        yield* runOk(["dotnet", "tool", "install", "--global", "roslyn-language-server", "--prerelease"])
        return h.whichCmd("roslyn-language-server") ?? (yield* roslynPath())
      })
      const cached = yield* Effect.cached(lookup)
      const shared = cached.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            roslyn = undefined
          }),
        ),
      )
      roslyn = shared
      return yield* shared
    })

  const csharp = h.make(
    {
      name: "csharp",
      extensions: [".cs", ".csx"],
      ...NearestRoot([".slnx", ".sln", ".csproj", "global.json"]),
    },
    () =>
      Effect.gen(function* () {
        const bin = yield* getRoslyn()
        if (!bin) return undefined
        return { command: [bin, "--stdio", "--autoLoadProjects"] }
      }),
  )

  const findRazor = () =>
    Effect.gen(function* () {
      const roots = [
        process.env.VSCODE_EXTENSIONS,
        path.join(global.home, ".vscode", "extensions"),
        path.join(global.home, ".vscode-insiders", "extensions"),
        path.join(global.home, ".vscode-server", "extensions"),
        path.join(global.home, ".vscode-server-insiders", "extensions"),
      ].filter((item): item is string => item !== undefined)
      for (const root of [...new Set(roots)]) {
        const entries = yield* fs.readDirectory(root).pipe(Effect.catch(() => Effect.succeed([] as string[])))
        const candidates = entries.filter((item) => item.startsWith("ms-dotnettools.csharp-"))
        const ordered = yield* Effect.forEach(candidates, (name) =>
          fs.stat(path.join(root, name)).pipe(
            Effect.map((info) => ({
              name,
              mtime: Option.getOrElse(info.mtime, () => new Date(0)).getTime(),
            })),
            Effect.catch(() => Effect.succeed({ name, mtime: 0 })),
          ),
        )
        ordered.sort((left, right) => right.mtime - left.mtime)
        for (const { name } of ordered) {
          const extensionDir = path.join(root, name, ".razorExtension")
          const result = {
            compiler: path.join(extensionDir, "Microsoft.CodeAnalysis.Razor.Compiler.dll"),
            targets: path.join(extensionDir, "Targets", "Microsoft.NET.Sdk.Razor.DesignTime.targets"),
            extension: path.join(extensionDir, "Microsoft.VisualStudioCode.RazorExtension.dll"),
          }
          if (
            (yield* exists(result.compiler)) &&
            (yield* exists(result.targets)) &&
            (yield* exists(result.extension))
          )
            return result
        }
      }
      return undefined
    })

  const razor = h.make(
    {
      name: "razor",
      extensions: [".razor", ".cshtml"],
      ...NearestRoot([".slnx", ".sln", ".csproj", "global.json"]),
    },
    () =>
      Effect.gen(function* () {
        const bin = yield* getRoslyn()
        if (!bin) return undefined
        const extension = yield* findRazor()
        if (!extension) return undefined
        return {
          command: [
            bin,
            "--stdio",
            "--autoLoadProjects",
            `--razorSourceGenerator=${extension.compiler}`,
            `--razorDesignTimePath=${extension.targets}`,
            "--extension",
            extension.extension,
          ],
        }
      }),
  )

  const fsharp = h.make(
    {
      name: "fsharp",
      extensions: [".fs", ".fsi", ".fsx", ".fsscript"],
      ...NearestRoot([".slnx", ".sln", ".fsproj", "global.json"]),
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("fsautocomplete")
        if (!bin) {
          if (!h.whichCmd("dotnet") || !services.download) return undefined
          const ok = yield* runOk(["dotnet", "tool", "install", "fsautocomplete", "--tool-path", global.bin])
          if (!ok) return undefined
          bin = path.join(global.bin, "fsautocomplete" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
        }
        return { command: [bin] }
      }),
  )

  const sourcekit = h.make(
    {
      name: "sourcekit-lsp",
      extensions: [".swift", ".m", ".mm", ".objc", ".objcpp"],
      ...NearestRoot(["Package.swift", "*.xcodeproj", "*.xcworkspace"]),
    },
    () =>
      Effect.gen(function* () {
        const sourcekit = h.whichCmd("sourcekit-lsp")
        if (sourcekit) return { command: [sourcekit] }
        if (!h.whichCmd("xcrun")) return undefined
        const result = yield* run(["xcrun", "--find", "sourcekit-lsp"])
        if (!result || result.exitCode !== 0) return undefined
        const bin = result.stdout.toString().trim()
        if (!bin) return undefined
        return { command: [bin] }
      }),
  )

  const rust = h.make(
    {
      name: "rust",
      extensions: [".rs"],
      markers: ["Cargo.toml", "Cargo.lock"],
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("rust-analyzer")
        if (!bin) return undefined
        return { command: [bin] }
      }),
  )
  attachRoot(rust, ({ boundary, directory, exists: check, path: paths }) =>
    Effect.gen(function* () {
      // The nearest Cargo root is the crate; a workspace Cargo.toml above it wins when present.
      let crateRoot: string | undefined
      let current = directory
      while (true) {
        if (yield* check(paths.join(current, "Cargo.toml"))) {
          if (!crateRoot) crateRoot = current
          break
        }
        if (yield* check(paths.join(current, "Cargo.lock"))) {
          if (!crateRoot) crateRoot = current
          break
        }
        if (current === boundary) return boundary
        const parent = paths.dirname(current)
        if (parent === current || !parent.startsWith(boundary)) return boundary
        current = parent
      }
      if (!crateRoot) return boundary
      current = crateRoot
      while (true) {
        const cargo = paths.join(current, "Cargo.toml")
        if (yield* check(cargo)) {
          const content = yield* readText(cargo)
          if (content?.includes("[workspace]")) return current
        }
        if (current === boundary) return crateRoot
        const parent = paths.dirname(current)
        if (parent === current || !parent.startsWith(boundary)) return crateRoot
        current = parent
      }
    }),
  )

  const clangd = h.make(
    {
      name: "clangd",
      extensions: [".c", ".cpp", ".cc", ".cxx", ".c++", ".h", ".hpp", ".hh", ".hxx", ".h++"],
      ...NearestRoot(["compile_commands.json", "compile_flags.txt", ".clangd"]),
    },
    () =>
      Effect.gen(function* () {
        const args = ["--background-index", "--clang-tidy"]
        const fromPath = h.whichCmd("clangd")
        if (fromPath) return { command: [fromPath, ...args] }
        const ext = platform === "win32" ? ".exe" : ""
        const direct = path.join(global.bin, "clangd" + ext)
        if (yield* exists(direct)) return { command: [direct, ...args] }
        const entries = yield* fs.readDirectory(global.bin).pipe(Effect.catch(() => Effect.succeed([] as string[])))
        for (const entry of entries) {
          if (!entry.startsWith("clangd_")) continue
          const candidate = path.join(global.bin, entry, "bin", "clangd" + ext)
          if (yield* exists(candidate)) return { command: [candidate, ...args] }
        }
        if (!services.download) return undefined
        const bytes = yield* h.fetchBytes("https://api.github.com/repos/clangd/clangd/releases/latest")
        if (!bytes) return undefined
        const release = yield* parseJson<{
          tag_name?: string
          assets?: { name?: string; browser_download_url?: string }[]
        }>(bytes)
        if (!release) return undefined
        const tag = release.tag_name
        if (!tag) return undefined
        const tokens: Record<string, string> = { darwin: "mac", linux: "linux", win32: "windows" }
        const token = tokens[platform]
        if (!token) return undefined
        const assets = release.assets ?? []
        const valid = (item: { name?: string; browser_download_url?: string }) =>
          Boolean(item.name && item.browser_download_url && item.name.includes(token) && item.name.includes(tag))
        const asset =
          assets.find((item) => valid(item) && item.name?.endsWith(".zip")) ??
          assets.find((item) => valid(item) && item.name?.endsWith(".tar.xz")) ??
          assets.find(valid)
        if (!asset?.name || !asset.browser_download_url) return undefined
        const archive = path.join(global.bin, asset.name)
        if (!(yield* h.download(asset.browser_download_url, archive))) return undefined
        const extracted =
          asset.name.endsWith(".zip")
            ? yield* h.extractZip(archive, global.bin)
            : asset.name.endsWith(".tar.xz")
              ? yield* h.extractTar(archive, global.bin)
              : false
        if (!extracted) return undefined
        yield* h.remove(archive)
        const bin = path.join(global.bin, "clangd_" + tag, "bin", "clangd" + ext)
        if (!(yield* exists(bin))) return undefined
        yield* h.chmodExecutable(bin)
        return { command: [bin, ...args] }
      }),
  )

  const svelte = h.make(
    {
      name: "svelte",
      extensions: [".svelte"],
      ...NearestRoot(["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"]),
    },
    () =>
      Effect.gen(function* () {
        let binary = h.whichCmd("svelteserver")
        if (!binary) binary = yield* h.npmWhich("svelte-language-server")
        if (!binary) return undefined
        return { command: [binary, "--stdio"] }
      }),
  )

  const astro = h.make(
    {
      name: "astro",
      extensions: [".astro"],
      ...NearestRoot(["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"]),
    },
    (root) =>
      Effect.gen(function* () {
        const tsdk = yield* h.typescriptTsdk(root)
        if (!tsdk) return undefined
        let binary = h.whichCmd("astro-ls")
        if (!binary) binary = yield* h.npmWhich("@astrojs/language-server")
        if (!binary) return undefined
        return { command: [binary, "--stdio"], initialization: { typescript: { tsdk } } }
      }),
  )

  // --- JDTLS ---

  const isModuleOf = (pomContent: string, modulePath: string) => {
    const normalized = modulePath.replaceAll("\\", "/").replace(/\/$/, "")
    if (!normalized) return false
    const blocks = pomContent.match(/<modules>([\s\S]*?)<\/modules>/g) ?? []
    for (const block of blocks) {
      const stripped = block.replace(/<!--[\s\S]*?-->/g, "")
      for (const match of stripped.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
        const declared = match[1]!.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "")
        if (declared === normalized) return true
      }
    }
    return false
  }

  const jdtls = h.make(
    {
      name: "jdtls",
      extensions: [".java"],
      strict: true,
    },
    () =>
      Effect.gen(function* () {
        const java = h.whichCmd("java")
        if (!java) return undefined
        const version = yield* run(["java", "-version"])
        if (!version) return undefined
        const match = /"(\d+)\.\d+\.\d+"/.exec(version.stderr.toString())
        if (!match || Number(match[1]) < 21) return undefined
        const distPath = path.join(global.bin, "jdtls")
        const launcherDir = path.join(distPath, "plugins")
        if (!(yield* exists(launcherDir))) {
          if (!services.download) return undefined
          yield* h.ensureDir(distPath)
          const archiveName = "release.tar.gz"
          const archivePath = path.join(distPath, archiveName)
          const url =
            "https://www.eclipse.org/downloads/download.php?file=/jdtls/snapshots/jdt-language-server-latest.tar.gz"
          if (!(yield* h.download(url, archivePath))) return undefined
          if (!(yield* h.extractTar(archivePath, distPath))) return undefined
          yield* h.remove(archivePath)
        }
        const entries = yield* fs.readDirectory(launcherDir).pipe(Effect.catch(() => Effect.succeed([] as string[])))
        const jarName = entries.find((item) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(item))
        if (!jarName) return undefined
        const launcherJar = path.join(launcherDir, jarName)
        if (!(yield* exists(launcherJar))) return undefined
        const configName =
          platform === "darwin" ? "config_mac" : platform === "win32" ? "config_win" : "config_linux"
        const configFile = path.join(distPath, configName)
        const dataDir = path.join(global.tmp, `opencode-jdtls-data-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`)
        yield* h.ensureDir(dataDir)
        return {
          command: [
            java,
            "-jar",
            launcherJar,
            "-configuration",
            configFile,
            "-data",
            dataDir,
            "-Declipse.application=org.eclipse.jdt.ls.core.id1",
            "-Dosgi.bundles.defaultStartLevel=4",
            "-Declipse.product=org.eclipse.jdt.ls.core.product",
            "-Dlog.level=ALL",
            "--add-modules=ALL-SYSTEM",
            "--add-opens",
            "java.base/java.util=ALL-UNNAMED",
            "--add-opens",
            "java.base/java.lang=ALL-UNNAMED",
          ],
        }
      }),
  )
  attachRoot(jdtls, ({ file, boundary, directory, exists: check, path: paths }) =>
    Effect.gen(function* () {
      const strict = (markers: string[], excludeMarkers?: string[]) =>
        Effect.gen(function* () {
          if (excludeMarkers?.length) {
            let current = directory
            while (true) {
              for (const marker of excludeMarkers) if (yield* check(paths.join(current, marker))) return undefined
              if (current === boundary) break
              const parent = paths.dirname(current)
              if (parent === current || !parent.startsWith(boundary)) break
              current = parent
            }
          }
          let current = directory
          while (true) {
            for (const marker of markers) if (yield* check(paths.join(current, marker))) return current
            if (current === boundary) return undefined
            const parent = paths.dirname(current)
            if (parent === current || !parent.startsWith(boundary)) return undefined
            current = parent
          }
        })
      const settingsMarkers = ["settings.gradle", "settings.gradle.kts"]
      const gradleMarkers = ["gradlew", "gradlew.bat"]
      const wrapper = yield* strict(gradleMarkers, settingsMarkers)
      if (wrapper) return wrapper
      const settings = yield* strict(settingsMarkers)
      if (settings) return settings
      const build = yield* strict(["build.gradle", "build.gradle.kts"])
      if (build) return build
      let current = directory
      let pomRoot: string | undefined
      const poms: { dir: string; file: string }[] = []
      while (true) {
        const pom = paths.join(current, "pom.xml")
        if (yield* check(pom)) poms.push({ dir: current, file: pom })
        if (current === boundary) break
        const parent = paths.dirname(current)
        if (parent === current || !parent.startsWith(boundary)) break
        current = parent
      }
      if (poms.length > 0) {
        pomRoot = poms[0]!.dir
        for (let index = 1; index < poms.length; index++) {
          const parentDir = poms[index]!.dir
          const relative = paths.relative(parentDir, pomRoot)
          const content = yield* readText(poms[index]!.file)
          if (content && isModuleOf(content, relative)) pomRoot = parentDir
          else break
        }
        return pomRoot
      }
      return (yield* strict([".project", ".classpath"])) ?? undefined
    }),
  )

  const kotlin = h.make(
    {
      name: "kotlin-ls",
      extensions: [".kt", ".kts"],
      ...NearestRoot(["settings.gradle.kts", "settings.gradle", "gradlew", "gradlew.bat", "build.gradle.kts", "build.gradle", "pom.xml"]),
    },
    (root) =>
      Effect.gen(function* () {
        const distPath = path.join(global.bin, "kotlin-ls")
        const launcher = platform === "win32" ? path.join(distPath, "kotlin-lsp.cmd") : path.join(distPath, "kotlin-lsp.sh")
        if (!(yield* exists(launcher))) {
          if (!services.download) return undefined
          const bytes = yield* h.fetchBytes("https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest")
          if (!bytes) return undefined
          const release = yield* parseJson<{ name?: string }>(bytes)
          if (!release) return undefined
          const version = release.name?.replace(/^v/, "")
          if (!version) return undefined
          const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x64" : process.arch
          const osName = platform === "darwin" ? "mac" : platform === "linux" ? "linux" : "win"
          const supported = ["mac-x64", "mac-aarch64", "linux-x64", "linux-aarch64", "win-x64", "win-aarch64"]
          const combo = `${osName}-${arch}`
          if (!supported.includes(combo)) return undefined
          const assetName = `kotlin-lsp-${version}-${osName}-${arch}.zip`
          const url = `https://download-cdn.jetbrains.com/kotlin-lsp/${version}/${assetName}`
          yield* h.ensureDir(distPath)
          const archivePath = path.join(distPath, "kotlin-ls.zip")
          if (!(yield* h.download(url, archivePath))) return undefined
          if (!(yield* h.extractZip(archivePath, distPath))) return undefined
          yield* h.remove(archivePath)
          yield* h.chmodExecutable(launcher)
        }
        if (!(yield* exists(launcher))) return undefined
        return { command: [launcher, "--stdio"] }
      }),
  )
  attachRoot(kotlin, ({ boundary, directory, exists: check, path: paths }) =>
    Effect.gen(function* () {
      const search = (markers: readonly string[]) =>
        Effect.gen(function* () {
          let current = directory
          while (true) {
            for (const marker of markers) {
              if (yield* check(paths.join(current, marker))) return current
            }
            if (current === boundary) return undefined
            const parent = paths.dirname(current)
            if (parent === current || !parent.startsWith(boundary)) return undefined
            current = parent
          }
        })
      // V1 searches each marker group in priority order across ancestors: settings, wrapper, build, Maven.
      for (const markers of [
        ["settings.gradle.kts", "settings.gradle"],
        ["gradlew", "gradlew.bat"],
        ["build.gradle.kts", "build.gradle"],
        ["pom.xml"],
      ]) {
        const found = yield* search(markers)
        if (found) return found
      }
      return undefined
    }),
  )

  const yaml = h.make(
    {
      name: "yaml-ls",
      extensions: [".yaml", ".yml"],
      ...NearestRoot(["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"]),
    },
    () =>
      Effect.gen(function* () {
        let binary = h.whichCmd("yaml-language-server")
        if (!binary) binary = yield* h.npmWhich("yaml-language-server")
        if (!binary) return undefined
        return { command: [binary, "--stdio"] }
      }),
  )

  const lua = h.make(
    {
      name: "lua-ls",
      extensions: [".lua"],
      ...NearestRoot([
        ".luarc.json",
        ".luarc.jsonc",
        ".luacheckrc",
        ".stylua.toml",
        "stylua.toml",
        "selene.toml",
        "selene.yml",
      ]),
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("lua-language-server")
        if (!bin) {
          if (!services.download) return undefined
          const bytes = yield* h.fetchBytes("https://api.github.com/repos/LuaLS/lua-language-server/releases/latest")
          if (!bytes) return undefined
          const release = yield* parseJson<{
            tag_name?: string
            assets?: { name?: string; browser_download_url?: string }[]
          }>(bytes)
          if (!release?.tag_name) return undefined
          const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : "ia32"
          const osName = platform === "darwin" ? "darwin" : platform === "win32" ? "win32" : "linux"
          const ext = platform === "win32" ? "zip" : "tar.gz"
          const supported = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "win32-ia32"]
          if (!supported.includes(`${osName}-${arch}`)) return undefined
          const assetName = `lua-language-server-${release.tag_name}-${osName}-${arch}.${ext}`
          const asset = release.assets?.find((item) => item.name === assetName)
          if (!asset?.browser_download_url) return undefined
          const temp = path.join(global.bin, assetName)
          if (!(yield* h.download(asset.browser_download_url, temp))) return undefined
          const installDir = path.join(global.bin, `lua-language-server-${arch}-${osName}`)
          yield* h.remove(installDir)
          yield* h.ensureDir(installDir)
          const extracted =
            ext === "zip"
              ? yield* h.extractZip(temp, installDir)
              : yield* h.extractTar(temp, installDir)
          if (!extracted) return undefined
          yield* h.remove(temp)
          bin = path.join(installDir, "bin", "lua-language-server" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
          yield* h.chmodExecutable(bin)
        }
        return { command: [bin] }
      }),
  )

  const php = h.make(
    {
      name: "php intelephense",
      extensions: [".php"],
      ...NearestRoot(["composer.json", "composer.lock", ".php-version"]),
    },
    () =>
      Effect.gen(function* () {
        let binary = h.whichCmd("intelephense")
        if (!binary) binary = yield* h.npmWhich("intelephense")
        if (!binary) return undefined
        return { command: [binary, "--stdio"], initialization: { telemetry: { enabled: false } } }
      }),
  )

  const prisma = h.make(
    {
      name: "prisma",
      extensions: [".prisma"],
      ...NearestRoot(["schema.prisma", "prisma/schema.prisma", "prisma"], ["package.json"]),
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("prisma")
        if (!bin) return undefined
        return { command: [bin, "language-server"] }
      }),
  )

  const dart = h.make(
    {
      name: "dart",
      extensions: [".dart"],
      ...NearestRoot(["pubspec.yaml", "analysis_options.yaml"]),
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("dart")
        if (!bin) return undefined
        return { command: [bin, "language-server", "--lsp"] }
      }),
  )

  const ocaml = h.make(
    {
      name: "ocaml-lsp",
      extensions: [".ml", ".mli"],
      ...NearestRoot(["dune-project", "dune-workspace", ".merlin", "opam"]),
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("ocamllsp")
        if (!bin) return undefined
        return { command: [bin] }
      }),
  )

  const bash = h.make(
    {
      name: "bash",
      extensions: [".sh", ".bash", ".zsh", ".ksh"],
    },
    () =>
      Effect.gen(function* () {
        let binary = h.whichCmd("bash-language-server")
        if (!binary) binary = yield* h.npmWhich("bash-language-server")
        if (!binary) return undefined
        return { command: [binary, "start"] }
      }),
  )

  const terraform = h.make(
    {
      name: "terraform",
      extensions: [".tf", ".tfvars"],
      markers: [".terraform.lock.hcl", "terraform.tfstate"],
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("terraform-ls")
        if (!bin) {
          if (!services.download) return undefined
          const bytes = yield* h.fetchBytes("https://api.releases.hashicorp.com/v1/releases/terraform-ls/latest")
          if (!bytes) return undefined
          const release = yield* parseJson<{
            builds?: { arch?: string; os?: string; url?: string }[]
          }>(bytes)
          if (!release) return undefined
          const arch = process.arch === "arm64" ? "arm64" : "amd64"
          const osName = platform === "win32" ? "windows" : platform
          const build = release.builds?.find((item) => item.arch === arch && item.os === osName)
          if (!build?.url) return undefined
          const temp = path.join(global.bin, "terraform-ls.zip")
          if (!(yield* h.download(build.url, temp))) return undefined
          if (!(yield* h.extractZip(temp, global.bin))) return undefined
          yield* h.remove(temp)
          bin = path.join(global.bin, "terraform-ls" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
          yield* h.chmodExecutable(bin)
        }
        return {
          command: [bin, "serve"],
          initialization: { experimentalFeatures: { prefillRequiredFields: true, validateOnSave: true } },
        }
      }),
  )

  const texlab = h.make(
    {
      name: "texlab",
      extensions: [".tex", ".bib"],
      ...NearestRoot([".latexmkrc", "latexmkrc", ".texlabroot", "texlabroot"]),
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("texlab")
        if (!bin) {
          if (!services.download) return undefined
          const bytes = yield* h.fetchBytes("https://api.github.com/repos/latex-lsp/texlab/releases/latest")
          if (!bytes) return undefined
          const release = yield* parseJson<{
            tag_name?: string
            assets?: { name?: string; browser_download_url?: string }[]
          }>(bytes)
          if (!release?.tag_name) return undefined
          const arch = process.arch === "arm64" ? "aarch64" : "x86_64"
          const osName = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux"
          const ext = platform === "win32" ? "zip" : "tar.gz"
          const assetName = `texlab-${arch}-${osName}.${ext}`
          const asset = release.assets?.find((item) => item.name === assetName)
          if (!asset?.browser_download_url) return undefined
          const temp = path.join(global.bin, assetName)
          if (!(yield* h.download(asset.browser_download_url, temp))) return undefined
          const extracted =
            ext === "zip" ? yield* h.extractZip(temp, global.bin) : yield* h.extractTar(temp, global.bin)
          if (!extracted) return undefined
          yield* h.remove(temp)
          bin = path.join(global.bin, "texlab" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
          yield* h.chmodExecutable(bin)
        }
        return { command: [bin] }
      }),
  )

  const dockerfile = h.make(
    {
      name: "dockerfile",
      extensions: [".dockerfile", "Dockerfile"],
    },
    () =>
      Effect.gen(function* () {
        let binary = h.whichCmd("docker-langserver")
        if (!binary) binary = yield* h.npmWhich("dockerfile-language-server-nodejs")
        if (!binary) return undefined
        return { command: [binary, "--stdio"] }
      }),
  )

  const gleam = h.make(
    {
      name: "gleam",
      extensions: [".gleam"],
      ...NearestRoot(["gleam.toml"]),
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("gleam")
        if (!bin) return undefined
        return { command: [bin, "lsp"] }
      }),
  )

  const clojure = h.make(
    {
      name: "clojure-lsp",
      extensions: [".clj", ".cljs", ".cljc", ".edn"],
      ...NearestRoot(["deps.edn", "project.clj", "shadow-cljs.edn", "bb.edn", "build.boot"]),
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("clojure-lsp") ?? (platform === "win32" ? h.whichCmd("clojure-lsp.exe") : undefined)
        if (!bin) return undefined
        return { command: [bin, "listen"] }
      }),
  )

  const nixd = h.make(
    {
      name: "nixd",
      extensions: [".nix"],
      markers: ["flake.nix"],
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("nixd")
        if (!bin) return undefined
        return { command: [bin] }
      }),
  )

  const tinymist = h.make(
    {
      name: "tinymist",
      extensions: [".typ", ".typc"],
      ...NearestRoot(["typst.toml"]),
    },
    () =>
      Effect.gen(function* () {
        let bin = h.whichCmd("tinymist")
        if (!bin) {
          if (!services.download) return undefined
          const bytes = yield* h.fetchBytes("https://api.github.com/repos/Myriad-Dreamin/tinymist/releases/latest")
          if (!bytes) return undefined
          const release = yield* parseJson<{
            assets?: { name?: string; browser_download_url?: string }[]
          }>(bytes)
          if (!release) return undefined
          const arch = process.arch === "arm64" ? "aarch64" : "x86_64"
          const [osName, ext] =
            platform === "darwin"
              ? ["apple-darwin", "tar.gz"]
              : platform === "win32"
                ? ["pc-windows-msvc", "zip"]
                : ["unknown-linux-gnu", "tar.gz"]
          const assetName = `tinymist-${arch}-${osName}.${ext}`
          const asset = release.assets?.find((item) => item.name === assetName)
          if (!asset?.browser_download_url) return undefined
          const temp = path.join(global.bin, assetName)
          if (!(yield* h.download(asset.browser_download_url, temp))) return undefined
          const extracted =
            ext === "zip"
              ? yield* h.extractZip(temp, global.bin)
              : yield* h.extractTar(temp, global.bin, ["--strip-components=1"])
          if (!extracted) return undefined
          yield* h.remove(temp)
          bin = path.join(global.bin, "tinymist" + (platform === "win32" ? ".exe" : ""))
          if (!(yield* exists(bin))) return undefined
          yield* h.chmodExecutable(bin)
        }
        return { command: [bin] }
      }),
  )

  const hls = h.make(
    {
      name: "haskell-language-server",
      extensions: [".hs", ".lhs"],
      markers: ["stack.yaml", "cabal.project", "hie.yaml", "*.cabal"],
    },
    () =>
      Effect.gen(function* () {
        const bin = h.whichCmd("haskell-language-server-wrapper")
        if (!bin) return undefined
        return { command: [bin, "--lsp"] }
      }),
  )

  const julia = h.make(
    {
      name: "julials",
      extensions: [".jl"],
      ...NearestRoot(["Project.toml", "Manifest.toml"]),
    },
    () =>
      Effect.gen(function* () {
        const julia = h.whichCmd("julia")
        if (!julia) return undefined
        return { command: [julia, "--startup-file=no", "--history-file=no", "-e", "using LanguageServer; runserver()"] }
      }),
  )

  const servers: Schema.Server[] = [
    deno,
    typescript,
    vue,
    eslint,
    oxlint,
    biome,
    gopls,
    rubocop,
    ty,
    pyright,
    elixirLs,
    zls,
    csharp,
    razor,
    fsharp,
    sourcekit,
    rust,
    clangd,
    svelte,
    astro,
    jdtls,
    kotlin,
    yaml,
    lua,
    php,
    prisma,
    dart,
    ocaml,
    bash,
    terraform,
    texlab,
    dockerfile,
    gleam,
    clojure,
    nixd,
    tinymist,
    hls,
    julia,
  ]

  if (services.experimentalTy) return servers.filter((server) => server.name !== "pyright")
  return servers.filter((server) => server.name !== "ty")
}
