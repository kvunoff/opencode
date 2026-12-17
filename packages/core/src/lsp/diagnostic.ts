export * as Diagnostic from "./diagnostic.js"

import type { Lsp } from "@opencode/schema/lsp"
import { Cause, Effect } from "effect"

export interface DiagnosticsService {
  readonly diagnostics: (input: {
    readonly file: string
    readonly text?: string
    readonly timeoutMs?: number
  }) => Effect.Effect<readonly Lsp.Diagnostic[], unknown>
}

export interface AllDiagnosticsService extends DiagnosticsService {
  readonly diagnosticsAll: () => Readonly<Record<string, readonly Lsp.Diagnostic[]>>
}

export interface TouchService extends DiagnosticsService {
  readonly touch: (file: string) => Effect.Effect<void, unknown>
}

export const MAX_PER_FILE = 20
export const MAX_PROJECT_DIAGNOSTICS_FILES = 3

/** Diagnostics for a mutation tool result: unavailable servers and timeouts never fail the mutation. */
export const collect = (
  service: DiagnosticsService | undefined,
  input: { readonly file: string; readonly text?: string },
  timeoutMs?: number,
) => {
  if (!service) return Effect.succeed([] as readonly Lsp.Diagnostic[])
  return service.diagnostics({ ...input, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.succeed([] as readonly Lsp.Diagnostic[]),
    ),
  )
}

/** Cached diagnostics across every live server, keyed by absolute file path. */
export const collectAll = (service: AllDiagnosticsService | undefined) => {
  if (!service) return Effect.succeed({} as Readonly<Record<string, readonly Lsp.Diagnostic[]>>)
  return Effect.sync(() => {
    try {
      return service.diagnosticsAll()
    } catch {
      return {}
    }
  })
}

/** Starts the server matching a read file without waiting for diagnostics. */
export const touch = (service: TouchService | undefined, file: string) => {
  if (!service) return Effect.void
  return service.touch(file).pipe(
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)),
  )
}

export function severityLabel(severity?: number) {
  switch (severity ?? 1) {
    case 1:
      return "ERROR"
    case 2:
      return "WARN"
    case 3:
      return "INFO"
    case 4:
      return "HINT"
    default:
      return "ERROR"
  }
}

export function pretty(diagnostic: Lsp.Diagnostic) {
  const line = diagnostic.range.start.line + 1
  const character = diagnostic.range.start.character + 1
  return `${severityLabel(diagnostic.severity)} [${line}:${character}] ${diagnostic.message}`
}

export function errors(issues: readonly Lsp.Diagnostic[]) {
  return issues.filter((item) => (item.severity ?? 1) === 1)
}

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
}

function escapeXml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ENTITIES[character] ?? character)
}

export function report(file: string, issues: readonly Lsp.Diagnostic[]) {
  const fatal = errors(issues)
  if (fatal.length === 0) return ""
  const limited = fatal.slice(0, MAX_PER_FILE)
  const more = fatal.length - MAX_PER_FILE
  const suffix = more > 0 ? `\n... and ${more} more` : ""
  return `<diagnostics file="${escapeXml(file)}">\n${limited.map((item) => escapeXml(pretty(item))).join("\n")}${suffix}\n</diagnostics>`
}
