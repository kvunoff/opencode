export * as ConfigLspPlugin from "./lsp.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import { Effect } from "effect"
import { Config } from "../../config.js"
import type { Lsp as Schema } from "@opencode/schema/lsp"
import { Lsp } from "../../lsp.js"
import { inheritRuntime } from "../../lsp/runtime-server.js"
import { ConfigEntryObserver } from "./entry-observer.js"

export const Plugin = define({
  id: "opencode.config.lsp",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const lsp = yield* Lsp.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, lsp.reload())

    yield* lsp.transform((editor) => {
      const configured = resolveLspConfig(loaded.entries)
      // LSP is disabled by default; leave plugin-registered servers alone when unset.
      if (configured === undefined || configured === true) return
      if (configured === false) {
        for (const server of [...editor.list()]) editor.remove(server.name)
        return
      }

      for (const [name, entry] of Object.entries(configured)) {
        if (!entry.command || entry.disabled) {
          editor.remove(name)
          continue
        }
        const existing = editor.get(name)
        // Servers without extensions would match every file, so custom or inactive built-ins must declare them.
        const extensions = entry.extensions ?? existing?.extensions
        if (!extensions || extensions.length === 0) {
          editor.remove(name)
          continue
        }
        const server: Schema.Server = inheritRuntime(
          {
            name,
            command: [...entry.command],
            extensions: [...extensions],
            ...(existing?.markers ? { markers: existing.markers } : {}),
            ...(existing?.excludeMarkers ? { excludeMarkers: existing.excludeMarkers } : {}),
            ...(existing?.strict ? { strict: existing.strict } : {}),
            ...(existing?.languageIds ? { languageIds: existing.languageIds } : {}),
            ...(existing?.refresh ? { refresh: existing.refresh } : {}),
            ...(existing?.timeoutMs !== undefined ? { timeoutMs: existing.timeoutMs } : {}),
            ...(existing?.env || entry.env ? { env: { ...existing?.env, ...entry.env } } : {}),
            ...(entry.initialization ?? existing?.initialization
              ? { initialization: entry.initialization ?? existing?.initialization }
              : {}),
          },
          existing ?? { name, command: [] },
          {
            // An explicit configured command replaces built-in binary discovery and installation.
            prepare: existing !== undefined && JSON.stringify(entry.command) === JSON.stringify(existing.command),
          },
        )
        editor.set(server)
      }
    })
  }),
})

type EntryValue = {
  command?: readonly string[]
  extensions?: readonly string[]
  disabled?: boolean
  env?: Record<string, string>
  initialization?: Record<string, unknown>
}

/** Resolve LSP config across documents: later documents win, a boolean resets, objects merge by server name. */
export function resolveLspConfig(entries: readonly Entry[]) {
  return entries.reduce<boolean | Record<string, EntryValue> | undefined>((result, entry) => {
    if (entry.type !== "document" || entry.info.lsp === undefined) return result
    if (typeof entry.info.lsp === "boolean") return entry.info.lsp
    return Object.entries(entry.info.lsp).reduce<Record<string, EntryValue>>(
      (merged, [name, raw]) => {
        const item = raw as EntryValue
        const previous = merged[name]
        const next: EntryValue = { ...previous, ...item }
        const env =
          previous?.env !== undefined || item.env !== undefined ? { ...previous?.env, ...item.env } : undefined
        const initialization =
          previous?.initialization !== undefined || item.initialization !== undefined
            ? { ...previous?.initialization, ...item.initialization }
            : undefined
        if (env === undefined) delete next.env
        else next.env = env
        if (initialization === undefined) delete next.initialization
        else next.initialization = initialization
        merged[name] = next
        return merged
      },
      typeof result === "object" ? { ...result } : {},
    )
  }, undefined)
}
