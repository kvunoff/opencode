/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { LSPStatus } from "@opencode/client"
import type { Context } from "@opencode/plugin/tui/context"
import { createStore, produce } from "solid-js/store"
import { SidebarLsp } from "../../src/feature-plugins/sidebar/lsp"

function context(list: () => LSPStatus[]) {
  const color = RGBA.fromInts(200, 200, 200)
  const [view, setView] = createStore({ open: true })
  const location = { directory: "/workspace" }
  return {
    theme: {
      text: {
        base: color,
        muted: color,
        feedback: {
          success: { base: color },
          error: { base: color },
        },
      },
    },
    storage: {
      store: () => [
        view,
        (mutation: (draft: { open: boolean }) => void) => {
          setView(produce(mutation))
          return Promise.resolve()
        },
      ],
    },
    data: {
      session: {
        get: () => ({ location }),
      },
      location: {
        lsp: {
          status: {
            list: () => list(),
          },
        },
      },
    },
  } as unknown as Context
}

test("sidebar hides LSP before any server is configured", async () => {
  const app = await testRender(() => (
    <box width={42}>
      <SidebarLsp context={context(() => [])} sessionID="session" />
    </box>
  ))

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("LSP")
  } finally {
    app.renderer.destroy()
  }
})

test("sidebar shows only live running and error LSP statuses", async () => {
  const [list, setList] = createStore<{ items: LSPStatus[] }>({
    items: [
      { name: "typescript", running: 1, roots: [{ root: ".", state: "connected" }] },
      { name: "gopls", running: 0, roots: [{ root: ".", state: "error" }] },
      { name: "rust-analyzer", running: 0 },
    ],
  })
  const app = await testRender(() => (
    <box width={42}>
      <SidebarLsp context={context(() => list.items)} sessionID="session" />
    </box>
  ))

  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("LSP")
    expect(frame).toContain("typescript")
    expect(frame).toContain("Running")
    expect(frame).toContain("gopls")
    expect(frame).toContain("Error")
    expect(frame).not.toContain("rust-analyzer")

    setList("items", [{ name: "typescript", running: 0 }])
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("typescript")
  } finally {
    app.renderer.destroy()
  }
})
