export * as LspTool from "./lsp.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { FileAccess } from "../../file-access.js"
import { Lsp } from "../../lsp.js"
import { Permission } from "../../permission.js"
import { toolFailure } from "../runtime.js"
import DESCRIPTION from "../lsp.txt"

export const name = "lsp"

const operations = [
  "goToDefinition",
  "findReferences",
  "hover",
  "documentSymbol",
  "workspaceSymbol",
  "goToImplementation",
  "prepareCallHierarchy",
  "incomingCalls",
  "outgoingCalls",
] as const
export type Operation = (typeof operations)[number]

export const Input = Schema.Struct({
  operation: Schema.Literals(operations).annotate({ description: "The LSP operation to perform" }),
  filePath: Schema.String.annotate({ description: "The absolute or relative path to the file" }),
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description: "The line number (1-based, as shown in editors)",
  }),
  character: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description: "The character offset (1-based, as shown in editors)",
  }),
  query: Schema.optional(Schema.String).annotate({
    description: "Search query for workspaceSymbol. Empty string requests all symbols.",
  }),
})

export const Output = Schema.String
export type Output = typeof Output.Type

export const Plugin = {
  id: "opencode.tool.lsp",
  effect: Effect.fn("LspTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const lsp = yield* Lsp.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false, permission: "lsp" },
          description: DESCRIPTION,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = yield* access.resolve({ path: input.filePath, kind: "file" })
              yield* access.authorizeExternal([target], context)
              const file = target.absolute
              const metadata =
                input.operation === "workspaceSymbol"
                  ? { operation: input.operation }
                  : input.operation === "documentSymbol"
                    ? { operation: input.operation, filePath: file }
                    : {
                        operation: input.operation,
                        filePath: file,
                        line: input.line,
                        character: input.character,
                      }
              yield* permission.assert({
                action: "lsp",
                resources: ["*"],
                save: ["*"],
                metadata,
                ...Permission.invocation(context),
              })
              const result = yield* (() => {
                const position = { file, line: input.line, character: input.character }
                switch (input.operation) {
                  case "goToDefinition":
                    return lsp.definition(position)
                  case "findReferences":
                    return lsp.references(position)
                  case "hover":
                    return lsp.hover(position)
                  case "documentSymbol":
                    return lsp.documentSymbol({ file })
                  case "workspaceSymbol":
                    return lsp.workspaceSymbol({ query: input.query ?? "", file })
                  case "goToImplementation":
                    return lsp.implementation(position)
                  case "prepareCallHierarchy":
                    return lsp.prepareCallHierarchy(position)
                  case "incomingCalls":
                    return lsp.incomingCalls(position)
                  case "outgoingCalls":
                    return lsp.outgoingCalls(position)
                }
              })()
              const empty =
                result === null ||
                result === undefined ||
                (Array.isArray(result) && result.length === 0)
              return {
                output: empty ? `No results found for ${input.operation}` : JSON.stringify(result, null, 2),
                metadata: { result },
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to run LSP ${input.operation}`))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
