import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { ServerConnection } from "../../../../services/server-connection"
import { waitForPlugins } from "../../../../services/plugin-startup"

export default Runtime.handler(
  Commands.commands.debug.commands.lsp.commands.symbols,
  Effect.fn("cli.debug.lsp.symbols")(function* (input) {
    const { endpoint } = yield* ServerConnection.resolve()
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    yield* waitForPlugins(client, process.cwd())
    const file = Option.getOrUndefined(input.file)
    const result = yield* Effect.promise(() =>
      client.experimental.lsp.workspaceSymbol({
        location: { directory: process.cwd() },
        query: input.query,
        ...(file === undefined ? {} : { file }),
      }),
    )
    process.stdout.write(JSON.stringify(result.data, null, 2) + EOL)
  }),
)
