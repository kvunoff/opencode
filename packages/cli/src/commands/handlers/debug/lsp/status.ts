import { EOL } from "node:os"
import { Effect } from "effect"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { ServerConnection } from "../../../../services/server-connection"
import { waitForPlugins } from "../../../../services/plugin-startup"

export default Runtime.handler(
  Commands.commands.debug.commands.lsp.commands.status,
  Effect.fn("cli.debug.lsp.status")(function* () {
    const { endpoint } = yield* ServerConnection.resolve()
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    yield* waitForPlugins(client, process.cwd())
    const result = yield* Effect.promise(() =>
      client.experimental.lsp.status({ location: { directory: process.cwd() } }),
    )
    process.stdout.write(JSON.stringify(result.data, null, 2) + EOL)
  }),
)
