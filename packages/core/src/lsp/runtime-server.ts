import type { Lsp } from "@opencode/schema/lsp"
import type { PlatformPath } from "node:path"
import type { Effect } from "effect"

export interface Prepared {
  readonly command: string[]
  readonly env?: Record<string, string>
  readonly initialization?: Record<string, unknown>
}

export type Prepare = (root: string) => Effect.Effect<Prepared | undefined>

export interface RootInput {
  readonly file: string
  readonly boundary: string
  readonly directory: string
  readonly path: PlatformPath
  readonly exists: (path: string) => Effect.Effect<boolean>
}

export type RootResolver = (input: RootInput) => Effect.Effect<string | undefined>

const prepares = new WeakMap<object, Prepare>()
const roots = new WeakMap<object, RootResolver>()

/** Attach lazy binary resolution/installation to a built-in server definition. */
export function attach<T extends Lsp.Server>(server: T, prepare: Prepare): T {
  prepares.set(server, prepare)
  return server
}

export function prepareOf(server: Lsp.Server): Prepare | undefined {
  return prepares.get(server)
}

/** Attach a built-in root resolver that needs more than nearest markers (for example Maven module chains). */
export function attachRoot<T extends Lsp.Server>(server: T, root: RootResolver): T {
  roots.set(server, root)
  return server
}

export function rootOf(server: Lsp.Server): RootResolver | undefined {
  return roots.get(server)
}

/** Preserve built-in resolvers when configuration creates a replacement server definition. */
export function inheritRuntime<T extends Lsp.Server>(
  target: T,
  source: Lsp.Server,
  options: { readonly prepare?: boolean } = {},
): T {
  const root = roots.get(source)
  if (root) roots.set(target, root)
  if (options.prepare === false) return target
  const prepare = prepares.get(source)
  if (prepare) prepares.set(target, prepare)
  return target
}
