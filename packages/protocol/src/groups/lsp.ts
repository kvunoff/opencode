import { Location } from "@opencode/schema/location"
import { Lsp } from "@opencode/schema/lsp"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.lsp.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

const DiagnosticsQuery = Schema.Struct({
  ...LocationQuery.fields,
  file: Schema.String.annotate({
    description: "File path relative to the location directory, or an absolute path inside the location.",
  }),
})

const WorkspaceSymbolQuery = Schema.Struct({
  ...LocationQuery.fields,
  query: Schema.String.annotate({ description: "Workspace symbol query; an empty string requests all symbols." }),
  file: Schema.optional(Schema.String).annotate({
    description: "Optional file used to select and start the matching language server.",
  }),
})

export const LspGroup = HttpApiGroup.make("server.lsp")
  .add(
    HttpApiEndpoint.get("experimental.lsp.status", "/api/experimental/lsp/status", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Lsp.Status)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        annotations(
          "status",
          "Get LSP server status",
          "List configured language servers with running counts and known roots, including roots that failed to initialize.",
        ),
      ),
  )
  .add(
    HttpApiEndpoint.get("experimental.lsp.diagnostics", "/api/experimental/lsp/diagnostics", {
      query: DiagnosticsQuery,
      success: Location.response(Schema.Array(Lsp.Diagnostic)),
      error: [ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        annotations(
          "diagnostics",
          "Get diagnostics for a file",
          "Wait briefly for the matching language server and return the current diagnostics for a file.",
        ),
      ),
  )
  .add(
    HttpApiEndpoint.get("experimental.lsp.workspaceSymbol", "/api/experimental/lsp/workspace-symbol", {
      query: WorkspaceSymbolQuery,
      success: Location.response(Schema.Array(Lsp.Symbol)),
      error: [ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        annotations(
          "workspaceSymbol",
          "Search workspace symbols",
          "Query workspace symbols through the location's language servers.",
        ),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "lsp",
      description: "Experimental language server status, diagnostics, and symbol routes.",
    }),
  )
