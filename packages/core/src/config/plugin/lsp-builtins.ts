export * as ConfigLspBuiltinsPlugin from "./lsp-builtins.js"

import { define } from "@opencode/plugin/effect/plugin"
import { LspEvent } from "@opencode/schema/lsp-event"
import { AppProcess } from "@opencode/util/process"
import { Bus } from "../../bus.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Effect } from "effect"
import { Config } from "../../config.js"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { disableDownload, experimentalTy, make } from "../../lsp/builtins.js"
import { Lsp } from "../../lsp.js"
import { ConfigEntryObserver } from "./entry-observer.js"
import { resolveLspConfig } from "./lsp.js"

export const Plugin = define({
  id: "opencode.config.lsp.builtins",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const lsp = yield* Lsp.Service
    const fs = yield* FSUtil.Service
    const processes = yield* AppProcess.Service
    const npm = yield* Npm.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, lsp.reload())
    const bus = yield* Effect.serviceOption(Bus.Service)
    if (bus._tag === "Some") {
      const context = yield* Effect.context()
      const runFork = Effect.runForkWith(context)
      const unsubscribe = yield* lsp.onChange(() => {
        runFork(bus.value.publish(LspEvent.Updated, {}).pipe(Effect.ignore))
      })
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))
    }

    // Built-in servers are local-host integrations; workspace environments may still add custom servers.
    const servers = environment.local
      ? make({
          fs,
          processes,
          npm,
          global,
          location,
          download: !disableDownload(),
          experimentalTy: experimentalTy(),
        })
      : []

    yield* lsp.transform((editor) => {
      if (!resolveLspConfig(loaded.entries)) return
      for (const server of servers) editor.set(server)
    })
  }),
})
