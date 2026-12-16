/**
 * Model-facing file-write leaf. Relative paths resolve within the active
 * Location. Absolute paths inside that Location are accepted, while explicit
 * absolute external paths retain mutation capability through a separate
 * external_directory approval before edit approval.
 */
export * as WriteTool from "./write.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { FileWrite } from "../../file-write.js"
import { Flag } from "../../flag.js"
import { Lsp } from "../../lsp.js"
import { Diagnostic } from "../../lsp/diagnostic.js"

export const name = "write"

// TODO: Revisit whether model-facing mutation schemas should prefer absolute `filePath` naming for trained-in compatibility after evaluating model behavior.
export const Input = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to write to",
  }),
  content: Schema.String.annotate({ description: "Content to write to the file" }),
})

export const Output = Schema.String
export type Output = typeof Output.Type

/** Deferred write UX integrations remain visible at the model-facing seam. */
// TODO: Publish watcher/file-edit events after watcher integration exists.
// TODO: Add snapshots / undo after design exists.

export const Plugin = {
  id: "opencode.tool.write",
  effect: Effect.fn("WriteTool.Plugin")(function* (ctx: Context) {
    const fileWrite = yield* FileWrite.Service
    const flags = yield* Flag.Service
    const lsp = Option.getOrUndefined(yield* Effect.serviceOption(Lsp.Service))

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description:
                    "Create a new file or overwrite an existing file on the local filesystem, creating missing parent directories automatically. Prefer `edit` for partial changes to existing files.",
                },
                permission: "edit",
              }
            : { codemode: false, permission: "edit" },
          description:
            "Writes a file to the local filesystem, overwriting if one exists.\n\nMissing parent directories are created automatically.\n\nUse this tool to create new files or overwrite existing files. For partial changes, use the edit tool instead.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const written = yield* fileWrite.write(input, context)
              let output = `${written.existed ? "Wrote" : "Created"} file successfully: ${written.resource}`
              const issues = yield* Diagnostic.collect(lsp, { file: written.target })
              const block = Diagnostic.report(written.target, issues)
              if (block) output += `\n\nLSP errors detected in this file, please fix:\n${block}`
              const all = yield* Diagnostic.collectAll(lsp)
              let otherCount = 0
              for (const [file, list] of Object.entries(all)) {
                if (file === written.target) continue
                if (otherCount >= Diagnostic.MAX_PROJECT_DIAGNOSTICS_FILES) break
                const other = Diagnostic.report(file, list)
                if (!other) continue
                otherCount++
                output += `\n\nLSP errors detected in other files:\n${other}`
              }
              return {
                output,
                ...(issues.length > 0 ? { metadata: { diagnostics: issues } } : {}),
              }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: `Unable to write ${input.path}`, error }))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
