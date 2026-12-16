import { Lsp } from "@opencode/core/lsp"
import { Lsp as LspSchema } from "@opencode/schema/lsp"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect, Option, Schema } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

const unavailable = (error: LspSchema.Error) =>
  new ServiceUnavailableError({ message: error.message, service: "lsp" })

const normalizeSymbols = (items: readonly unknown[]) =>
  items.flatMap((item) => {
    const decoded = Schema.decodeUnknownOption(LspSchema.Symbol)(item)
    return Option.isSome(decoded) ? [decoded.value] : []
  })

export const LspHandler = HttpApiBuilder.group(Api, "server.lsp", (handlers) =>
  handlers
    .handle("experimental.lsp.status", () =>
      Lsp.Service.use((lsp) => response(Effect.sync(() => lsp.status()))),
    )
    .handle("experimental.lsp.diagnostics", (ctx) =>
      Lsp.Service.use((lsp) =>
        response(lsp.diagnostics({ file: ctx.query.file }).pipe(Effect.mapError(unavailable))),
      ),
    )
    .handle("experimental.lsp.workspaceSymbol", (ctx) =>
      Lsp.Service.use((lsp) =>
        response(
          lsp
            .workspaceSymbol({
              query: ctx.query.query,
              ...(ctx.query.file === undefined ? {} : { file: ctx.query.file }),
            })
            .pipe(
              Effect.map(normalizeSymbols),
              Effect.mapError(unavailable),
            ),
        ),
      ),
    ),
)
