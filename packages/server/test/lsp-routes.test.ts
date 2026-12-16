import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect } from "bun:test"
import { Effect, Schedule } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

const fakeLsp = path.resolve(import.meta.dir, "../../core/test/fixture/fake-lsp.mjs")

it.live(
  "serves LSP status, diagnostics, and workspace symbol routes",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const project = path.join(tmp.path, "project")
      const global = path.join(tmp.path, "config")
      const fakeSymbols = [
        {
          name: "fakeWorkspaceSymbol:Search",
          kind: 12,
          location: {
            uri: pathToFileURL(path.join(project, "sample.fake")).href,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          },
        },
        {
          name: "uriOnlySymbol",
          kind: 12,
          location: { uri: pathToFileURL(path.join(project, "sample.fake")).href },
        },
      ]
      yield* Effect.promise(async () => {
        await fs.mkdir(project, { recursive: true })
        await fs.mkdir(global, { recursive: true })
        await fs.writeFile(path.join(project, "sample.fake"), "x")
        await fs.writeFile(path.join(project, "missing.unknown"), "x")
        await fs.writeFile(
          path.join(project, "opencode.json"),
          JSON.stringify({
            lsp: {
              fake: {
                command: [
                  process.execPath,
                  fakeLsp,
                  "--severity=1",
                  "--message=route diagnostic",
                  "--workspace-symbols=" + Buffer.from(JSON.stringify(fakeSymbols)).toString("base64"),
                ],
                extensions: [".fake"],
              },
            },
          }),
        )
      })
      const server = yield* startServer(global)
      const request = (pathname: string, query: Record<string, string> = {}) =>
        Effect.promise(async () => {
          const url = new URL(pathname, server.base)
          url.searchParams.set("location[directory]", project)
          for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
          const response = await fetch(url, { headers: server.headers })
          return { status: response.status, body: await response.json() }
        })

      const findBy = (body: { readonly data?: unknown }, name: string) => {
        const entries = (body.data ?? []) as Array<{ readonly name: string }>
        return entries.find((item) => item.name === name)
      }
      const status = yield* request("/api/experimental/lsp/status").pipe(
        Effect.repeat({
          while: ({ status, body }) => status !== 200 || findBy(body, "fake") === undefined,
          schedule: Schedule.spaced("25 millis"),
        }),
        Effect.timeout("5 seconds"),
      )
      expect(status.status).toBe(200)
      expect(findBy(status.body, "fake")).toMatchObject({ name: "fake", running: 0 })

      const diagnostics = yield* request("/api/experimental/lsp/diagnostics", { file: "sample.fake" })
      expect(diagnostics.status).toBe(200)
      expect((diagnostics.body as { data: unknown }).data).toMatchObject([
        { message: "route diagnostic", severity: 1 },
      ])

      const running = yield* request("/api/experimental/lsp/status")
      expect(findBy(running.body, "fake")).toMatchObject({
        name: "fake",
        running: 1,
        roots: [{ root: ".", state: "connected" }],
      })

      const symbols = yield* request("/api/experimental/lsp/workspace-symbol", {
        query: "Search",
        file: "sample.fake",
      })
      expect(symbols.status).toBe(200)
      const symbolData = (symbols.body as { data: Array<{ location: { range?: unknown } }> }).data
      expect(symbolData).toMatchObject([
        { name: "fakeWorkspaceSymbol:Search", kind: 12, location: { range: { start: { line: 0 } } } },
        { name: "uriOnlySymbol", kind: 12, location: { uri: expect.any(String) } },
      ])
      expect(symbolData[1]?.location.range).toBeUndefined()

      const missing = yield* request("/api/experimental/lsp/diagnostics", { file: "missing.unknown" })
      expect(missing.status).toBe(503)
      expect((missing.body as { message: string }).message).toContain("No language server handles")
    }),
  15_000,
)
