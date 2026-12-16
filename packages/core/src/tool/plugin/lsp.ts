export * as LspTool from "./lsp.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { containsDirectory } from "@opencode/util/path"
import { isRecord } from "@opencode/util/record"
import { Effect, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Location } from "../../location.js"
import { Lsp } from "../../lsp.js"
import { Permission } from "../../permission.js"
import DESCRIPTION from "../lsp.txt"

const failureMessage = (error: unknown) =>
  error instanceof Error
    ? error.message
    : isRecord(error) && typeof error.message === "string"
      ? error.message
      : String(error)

const toolFailure = (error: unknown) =>
  error instanceof ToolFailure
    ? error
    : new ToolFailure({
        message: failureMessage(error),
        ...(error instanceof Permission.BlockedError ||
        error instanceof Permission.CorrectedError ||
        error instanceof Environment.Failed
          ? { error }
          : {}),
      })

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
  line: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "The line number (1-based, as shown in editors). Required for position operations.",
  }),
  character: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "The character offset (1-based, as shown in editors). Required for position operations.",
  }),
  query: Schema.optional(Schema.NullOr(Schema.String)).annotate({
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
    const location = yield* Location.Service
    const environment = yield* Environment.Service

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
              const positional =
                input.operation !== "documentSymbol" && input.operation !== "workspaceSymbol"
              if (positional && (input.line === undefined || input.character === undefined)) {
                return yield* new ToolFailure({
                  message: `${input.operation} requires line and character (1-based).`,
                })
              }
              const line = input.line ?? 1
              const character = input.character ?? 1
              const target = yield* access.resolve({ path: input.filePath, kind: "file" })
              const file = target.absolute
              if (target.environment.id !== environment.id) {
                return yield* new ToolFailure({
                  message: `LSP is only available for files in the current environment: ${input.filePath}`,
                })
              }
              if (!containsDirectory(location.project.directory, file)) {
                return yield* new ToolFailure({
                  message: `File is outside the workspace: ${file}`,
                })
              }
              const metadata =
                input.operation === "workspaceSymbol"
                  ? { operation: input.operation, filePath: file }
                  : input.operation === "documentSymbol"
                    ? { operation: input.operation, filePath: file }
                    : {
                        operation: input.operation,
                        filePath: file,
                        line,
                        character,
                      }
              yield* permission.assert({
                action: "lsp",
                resources: ["*"],
                save: ["*"],
                metadata,
                ...Permission.invocation(context),
              })
              const result = yield* (() => {
                const position = { file, line, character }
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
                    return Effect.andThen(lsp.touch(file), lsp.workspaceSymbol({ query: input.query ?? "" }))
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
            }).pipe(Effect.mapError(toolFailure)),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
