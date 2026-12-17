import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { renderHelp } from "./fixture/help"

describe("debug lsp command", () => {
  test("is included in troubleshooting help", async () => {
    const [debug, lsp, diagnostics, symbols] = await Promise.all([
      renderHelp(["debug", "--help"]),
      renderHelp(["debug", "lsp", "--help"]),
      renderHelp(["debug", "lsp", "diagnostics", "--help"]),
      renderHelp(["debug", "lsp", "symbols", "--help"]),
    ])

    expect(debug.exitCode).toBe(0)
    expect(debug.stdout).toContain("lsp")
    expect(lsp.exitCode).toBe(0)
    expect(lsp.stdout).toContain("status")
    expect(lsp.stdout).toContain("diagnostics")
    expect(lsp.stdout).toContain("symbols")
    expect(diagnostics.exitCode).toBe(0)
    expect(diagnostics.stdout).toContain("file")
    expect(symbols.exitCode).toBe(0)
    expect(symbols.stdout).toContain("--file")
  })

  test("waits for plugin activation before querying LSP routes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-debug-lsp-"))
    const project = path.join(import.meta.dir, "..")
    const registration = path.join(root, "state", "opencode", "service-local.json")
    const requests: string[] = []
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        requests.push(url.pathname)
        if (url.pathname === "/api/info") {
          return Response.json({
            version: OPENCODE_VERSION,
            pid: process.pid,
            urls: [],
            paths: { tmp: "/tmp/opencode" },
          })
        }
        if (url.pathname === "/api/plugin") {
          return Response.json({
            location: { directory: project },
            data: [{ id: "test", source: { type: "builtin" }, features: {}, state: { status: "active" } }],
          })
        }
        if (url.pathname === "/api/experimental/lsp/status") {
          return Response.json({
            location: { directory: project },
            data: [{ name: "fake", running: 1 }],
          })
        }
        if (url.pathname === "/api/experimental/lsp/diagnostics") {
          return Response.json({ location: { directory: project }, data: [] })
        }
        return Response.json({ location: { directory: project }, data: [] })
      },
    })

    try {
      await fs.mkdir(path.dirname(registration), { recursive: true })
      await fs.writeFile(
        registration,
        JSON.stringify({
          version: OPENCODE_VERSION,
          url: server.url.toString(),
          pid: process.pid,
          password: "secret",
        }),
      )
      const result = await cli(["debug", "lsp", "status"], project, {
        XDG_STATE_HOME: path.join(root, "state"),
      })
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(JSON.parse(result.stdout)).toEqual([{ name: "fake", running: 1 }])
      expect(requests).toContain("/api/plugin")
      expect(requests.indexOf("/api/plugin")).toBeLessThan(requests.indexOf("/api/experimental/lsp/status"))
    } finally {
      server.stop(true)
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

async function cli(args: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}
