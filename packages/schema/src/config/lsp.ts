export * as ConfigLSP from "./lsp.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export const Disabled = Schema.Struct({
  disabled: Schema.Literal(true),
})

export class Server extends Schema.Class<Server>("Config.LSP.Server")({
  command: Schema.String.pipe(Schema.Array),
  extensions: Schema.String.pipe(Schema.Array, optional),
  disabled: Schema.Boolean.pipe(optional),
  env: Schema.Record(Schema.String, Schema.String).pipe(optional),
  initialization: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
}) {}

export const Entry = Schema.Union([Disabled, Server])

// Keep this list aligned with the builtin servers in Core's LSP runtime.
// Custom servers must declare extensions because the runtime cannot infer them.
export const builtinServerIds = [
  "deno",
  "typescript",
  "vue",
  "eslint",
  "oxlint",
  "biome",
  "gopls",
  "ruby-lsp",
  "ty",
  "pyright",
  "elixir-ls",
  "zls",
  "csharp",
  "razor",
  "fsharp",
  "sourcekit-lsp",
  "rust",
  "clangd",
  "svelte",
  "astro",
  "jdtls",
  "kotlin-ls",
  "yaml-ls",
  "lua-ls",
  "php intelephense",
  "prisma",
  "dart",
  "ocaml-lsp",
  "bash",
  "terraform",
  "texlab",
  "dockerfile",
  "gleam",
  "clojure-lsp",
  "nixd",
  "tinymist",
  "haskell-language-server",
  "julials",
] as const

const builtinSet: ReadonlySet<string> = new Set(builtinServerIds)

/** Custom servers must declare extensions; built-in ids may rely on their bundled definitions. */
export const requiresExtensionsForCustomServers = Schema.makeFilter<
  boolean | Record<string, Schema.Schema.Type<typeof Entry>>
>((data) => {
  if (typeof data === "boolean") return undefined
  const ok = Object.entries(data).every(([id, config]) => {
    if ("disabled" in config && config.disabled) return true
    if (builtinSet.has(id)) return true
    return "extensions" in config && Boolean(config.extensions)
  })
  return ok ? undefined : "For custom LSP servers, 'extensions' array is required."
})

export const Info = Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Entry)]).check(
  requiresExtensionsForCustomServers,
)
export type Info = Schema.Schema.Type<typeof Info>
