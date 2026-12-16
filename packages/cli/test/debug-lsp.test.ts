import { describe, expect, test } from "bun:test"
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
})
