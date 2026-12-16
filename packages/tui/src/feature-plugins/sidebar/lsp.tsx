import type { LSPStatus } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import { createMemo, For, Show } from "solid-js"

const isRunning = (item: LSPStatus) =>
  Number(item.running) > 0 || (item.roots?.some((root) => root.state === "connected") ?? false)
const hasError = (item: LSPStatus) => item.roots?.some((root) => root.state === "error") ?? false
const isLive = (item: LSPStatus) => isRunning(item) || hasError(item)

export function SidebarLsp(props: { context: Plugin.Context; sessionID: string }) {
  const [view, updateView] = props.context.storage.store("view", { initial: { open: true } })
  const theme = props.context.theme
  const session = createMemo(() => props.context.data.session.get(props.sessionID))
  const list = createMemo(() =>
    (props.context.data.location.lsp.status.list(session()?.location) ?? []).filter(isLive),
  )
  const running = createMemo(() => list().filter((item) => isRunning(item) && !hasError(item)).length)
  const failed = createMemo(() => list().filter(hasError).length)

  const dot = (item: LSPStatus) => {
    if (hasError(item)) return theme.text.feedback.error.base
    return theme.text.feedback.success.base
  }

  const status = (item: LSPStatus) => {
    if (hasError(item)) return { label: "Error", color: theme.text.feedback.error.base }
    return { label: "Running", color: theme.text.muted }
  }

  return (
    <Show when={list().length > 0}>
      <box>
        <box
          flexDirection="row"
          gap={1}
          onMouseDown={() => {
            if (list().length <= 2) return
            void updateView((draft) => {
              draft.open = !draft.open
            }).catch((error) => console.error("Failed to persist LSP sidebar state", error))
          }}
        >
          <Show when={list().length > 2}>
            <text fg={theme.text.base}>{view.open ? "▼" : "▶"}</text>
          </Show>
          <text fg={theme.text.base}>
            <b>LSP</b>
            <Show when={list().length > 2 && !view.open}>
              <span style={{ fg: theme.text.muted }}>
                {" "}
                ({running()} running{failed() > 0 ? `, ${failed()} error${failed() > 1 ? "s" : ""}` : ""})
              </span>
            </Show>
          </text>
        </box>
        <Show when={list().length <= 2 || view.open}>
          <For each={list()}>
            {(item) => {
              const value = () => status(item)
              return (
                <box flexDirection="row" gap={1} minWidth={0}>
                  <text
                    flexShrink={0}
                    style={{
                      fg: dot(item),
                    }}
                  >
                    •
                  </text>
                  <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
                    <b>{item.name}</b>
                  </text>
                  <text fg={value().color} wrapMode="none" flexShrink={0}>
                    {value().label}
                  </text>
                </box>
              )
            }}
          </For>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode.sidebar.lsp",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarLsp context={context} sessionID={props.sessionID} />,
    })
  },
})
