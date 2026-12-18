// Minimal stdio LSP server for tests. By default it pushes one warning diagnostic on open and answers
// navigation requests from fixed values. Feature flags let tests select pull diagnostics, errors, hangs,
// and custom severities without another fixture.
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const value = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const workspaceMode = value("workspace")
const pullMode = workspaceMode || flag("pull") ? "static" : flag("pull-dynamic") ? "dynamic" : undefined
const dynamicWorkspace = flag("dynamic-workspace")
const dynamicDefault = flag("pull-dynamic-default")
const lateRegistration = flag("register-late")
const burst = flag("burst")
const jsonValue = (name) => {
  const raw = value(name)
  return raw ? JSON.parse(Buffer.from(raw, "base64").toString("utf8")) : undefined
}
const workspaceSymbols = jsonValue("workspace-symbols")
const implementations = jsonValue("implementations")
const definitions = jsonValue("definitions")
const referenceItems = jsonValue("references")
const omitSeverity = flag("omit-severity")
const severity = Number(value("severity") ?? (flag("error-severity") ? 1 : 2))
const message = value("message") ?? "fake diagnostic"
const hang = flag("hang")
const errorMethod = value("error")
const errorMessage = value("error-message")
const empty = flag("empty")
const crashMarker = value("crash-marker")
const initFailure = value("init-failure")
const cwdFile = value("cwd-file")
const watchLog = value("watch-log")
const closeLog = value("close-log")
const relatedFile = value("related-file")
const relatedOnce = flag("related-once")
const relatedCleanOwn = flag("related-clean-own")
const pullUnchanged = flag("pull-unchanged")
const syncNone = flag("sync-none")
const ignoreIdentifier = flag("ignore-identifier")
const identifierUnchanged = flag("identifier-unchanged")
const identifierEmpty = flag("identifier-empty")
const cleanAfterFirst = flag("clean-after-first")
const providerIdentifier = value("provider-identifier")
const requireProviderIdentifier = flag("require-provider-identifier")
const outOfOrderPush = flag("out-of-order-push")
const lateReopenPush = flag("late-reopen-push")
const versionedPush = flag("versioned-push")
const skipPushVersion = value("skip-push-version") ? Number(value("skip-push-version")) : undefined
const silentDidChange = flag("silent-did-change")
const staleUnversionedChange = flag("stale-unversioned-change")
const silentDidOpen = flag("silent-did-open")
const silentDidOpenAfterFirst = flag("silent-did-open-after-first")
const preopenFile = value("preopen-file")
const preopenMessage = value("preopen-message")
const identifierOnly = flag("identifier-only")
const unregisterOnHover = flag("unregister-on-hover")
const delayIdentifier = Number(value("delay-identifier") ?? 0)
const configurationRequest = flag("configuration-request")
const configurationLog = value("configuration-log")
const previousResultLog = value("previous-result-log")
const languageLog = value("language-log")
const refreshOnHover = flag("refresh-on-hover")
const errorIdentifier = value("error-identifier")
const unchangedRelated = flag("unchanged-related")
const delayWorkspaceIdentifier = Number(value("delay-workspace-identifier") ?? 0)
const delayPrimary = (value("delay-primary") ?? "").split(",").filter(Boolean).map(Number)
const pullLog = value("pull-log")
const messageLog = value("message-log")
const workspaceHide = value("workspace-hide")
if (cwdFile) fs.appendFileSync(cwdFile, process.cwd() + "\n")
const docs = new Map()
const reopenPushesScheduled = new Set()
const didOpenCounts = new Map()
let registered = false
let documentPulls = 0
let primaryDocumentPulls = 0
let workspacePulls = 0

const primaryDelay = () => {
  const delay = delayPrimary[Math.min(primaryDocumentPulls, delayPrimary.length - 1)] ?? 0
  primaryDocumentPulls++
  return delay
}

const send = (payload) => {
  const body = Buffer.from(JSON.stringify(payload))
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`)
  process.stdout.write(body)
}

let buffer = Buffer.alloc(0)
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  while (true) {
    const split = buffer.indexOf("\r\n\r\n")
    if (split === -1) return
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, split).toString())?.[1] ?? 0)
    if (buffer.length < split + 4 + length) return
    const payload = JSON.parse(buffer.subarray(split + 4, split + 4 + length).toString())
    buffer = buffer.subarray(split + 4 + length)
    handle(payload)
  }
})

function diagnosticsFor(uri, messageOverride) {
  if (empty) return []
  if (hang) return []
  return [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      ...(omitSeverity ? {} : { severity }),
      message: messageOverride ?? message,
    },
  ]
}

function locationFor(uri) {
  return [
    {
      uri,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    },
  ]
}

function respond(id, result) {
  if (id !== undefined) send({ jsonrpc: "2.0", id, result })
}

function error(id, method) {
  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: errorMessage ?? `fake ${method} error` },
  })
}

function handle(message) {
  if (message.id !== undefined && message.method === undefined) {
    if (configurationLog && message.id === "config-1") {
      fs.appendFileSync(configurationLog, `${JSON.stringify(message)}\n`)
    }
    return
  }
  const method = message.method
  const params = message.params ?? {}
  if (messageLog && (method === "initialize" || method === "workspace/didChangeConfiguration")) {
    fs.appendFileSync(messageLog, `${JSON.stringify({ method, params })}\n`)
  }
  if (method === "initialize") {
    if (initFailure) {
      fs.appendFileSync(initFailure, "spawned\n")
      process.exit(1)
    }
    if (preopenFile) {
      const uri = pathToFileURL(path.resolve(preopenFile)).href
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri, diagnostics: diagnosticsFor(uri, preopenMessage) },
      })
    }
    respond(message.id, {
      capabilities: {
        textDocumentSync: syncNone ? 0 : 1,
        ...(pullMode === "static"
          ? {
              diagnosticProvider: {
                ...(providerIdentifier ? { identifier: providerIdentifier } : {}),
                ...(workspaceMode ? { workspaceDiagnostics: true } : {}),
              },
            }
          : {}),
        definitionProvider: true,
        referencesProvider: true,
        hoverProvider: true,
        documentSymbolProvider: true,
        workspaceSymbolProvider: true,
        implementationProvider: true,
        callHierarchyProvider: true,
      },
    })
    if (pullMode === "dynamic" && !lateRegistration) {
      registered = true
      send({
        jsonrpc: "2.0",
        id: "register-1",
        method: "client/registerCapability",
        params: {
          registrations: [
            {
              id: "pull-1",
              method: "textDocument/diagnostic",
              registerOptions: { identifier: "fake", workspaceDiagnostics: dynamicWorkspace },
            },
            ...(dynamicDefault
              ? [
                  {
                    id: "pull-default",
                    method: "textDocument/diagnostic",
                    registerOptions: { workspaceDiagnostics: dynamicWorkspace },
                  },
                ]
              : []),
          ],
        },
      })
    }
    return
  }
  if (method === "initialized") {
    if (configurationRequest) {
      send({
        jsonrpc: "2.0",
        id: "config-1",
        method: "workspace/configuration",
        params: { items: [{ section: 42 }] },
      })
    }
    return
  }
  if (method === "textDocument/didOpen") {
    if (crashMarker) {
      if (fs.existsSync(crashMarker)) {
        // Continue normally on the replacement process.
      } else {
        fs.writeFileSync(crashMarker, "crashed")
        process.exit(1)
      }
    }
    docs.set(params.textDocument.uri, params.textDocument.text)
    const opens = (didOpenCounts.get(params.textDocument.uri) ?? 0) + 1
    didOpenCounts.set(params.textDocument.uri, opens)
    if (languageLog) fs.appendFileSync(languageLog, `${params.textDocument.languageId}\n`)
    if (silentDidOpen || (silentDidOpenAfterFirst && opens > 1)) return
    if (pullMode === "dynamic" && lateRegistration && !registered) {
      registered = true
      send({
        jsonrpc: "2.0",
        id: "register-1",
        method: "client/registerCapability",
        params: {
          registrations: [
            {
              id: "pull-1",
              method: "textDocument/diagnostic",
              registerOptions: { identifier: "fake", workspaceDiagnostics: dynamicWorkspace },
            },
          ],
        },
      })
      return
    }
    if (pullMode) return
    if (staleUnversionedChange) {
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: params.textDocument.uri, diagnostics: diagnosticsFor(params.textDocument.uri) },
      })
      return
    }
    if (hang) return
    if (lateReopenPush) {
      const uri = params.textDocument.uri
      const version = params.textDocument.version
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri, ...(typeof version === "number" ? { version } : {}), diagnostics: diagnosticsFor(uri) },
      })
      if (!reopenPushesScheduled.has(uri)) {
        reopenPushesScheduled.add(uri)
        setTimeout(() => {
          send({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri, version: 1, diagnostics: diagnosticsFor(uri, "stale reopen diagnostic") },
          })
        }, 250)
      }
      return
    }
    if (burst) {
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: params.textDocument.uri,
          diagnostics: [{ ...diagnosticsFor(params.textDocument.uri)[0], message: "partial diagnostic" }],
        },
      })
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "textDocument/publishDiagnostics",
          params: { uri: params.textDocument.uri, diagnostics: diagnosticsFor(params.textDocument.uri) },
        })
      }, 20)
      return
    }
    const version = params.textDocument?.version
    if (skipPushVersion !== undefined && skipPushVersion === version) return
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri: params.textDocument.uri,
        ...(versionedPush && typeof version === "number" ? { version } : {}),
        diagnostics: diagnosticsFor(params.textDocument.uri),
      },
    })
    return
  }
  if (method === "textDocument/didChange") {
    const uri = params.textDocument.uri
    docs.set(uri, params.contentChanges?.at(-1)?.text ?? docs.get(uri))
    if (pullMode) return
    if (hang) return
    if (staleUnversionedChange) {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "textDocument/publishDiagnostics",
          params: {
            uri,
            diagnostics: diagnosticsFor(uri, "stale unversioned diagnostic"),
          },
        })
      }, 20)
      return
    }
    if (outOfOrderPush) {
      const version = params.textDocument?.version
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri, ...(typeof version === "number" ? { version } : {}), diagnostics: diagnosticsFor(uri) },
      })
      if (typeof version === "number") {
        setTimeout(() => {
          send({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri, version: version - 1, diagnostics: diagnosticsFor(uri, "stale diagnostic") },
          })
        }, 10)
      }
      return
    }
    if (silentDidChange) return
    const version = params.textDocument?.version
    if (skipPushVersion !== undefined && skipPushVersion === version) return
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        ...(versionedPush && typeof version === "number" ? { version } : {}),
        diagnostics: diagnosticsFor(uri),
      },
    })
    return
  }
  if (method === "textDocument/didClose") {
    if (closeLog) fs.appendFileSync(closeLog, `${params.textDocument?.uri}\n`)
    docs.delete(params.textDocument?.uri)
    return
  }
  if (method === "workspace/didChangeWatchedFiles") {
    if (watchLog) {
      for (const change of params.changes ?? []) {
        fs.appendFileSync(watchLog, `${change.type}:${change.uri}\n`)
      }
    }
    return
  }
  if (method === "textDocument/diagnostic") {
    const uri = params.textDocument?.uri
    if (previousResultLog) {
      fs.appendFileSync(
        previousResultLog,
        `${JSON.stringify({ identifier: params.identifier ?? null, previousResultId: params.previousResultId ?? null })}\n`,
      )
    }
    if (hang) return
    const identifier = params.identifier !== undefined
    if (ignoreIdentifier && identifier) return
    if (requireProviderIdentifier && params.identifier !== providerIdentifier) return error(message.id, method)
    if (!identifier && pullLog) fs.appendFileSync(pullLog, "primary\n")
    if (identifier && errorIdentifier === method) {
      const fail = () => error(message.id, method)
      if (delayIdentifier > 0) {
        setTimeout(fail, delayIdentifier)
        return
      }
      return fail()
    }
    if (errorMethod === method) return error(message.id, method)
    if (identifier && identifierUnchanged) {
      return respond(message.id, { kind: "unchanged", resultId: "fake-result" })
    }
    if (identifier && identifierEmpty) return respond(message.id, { kind: "full", items: [] })
    if (relatedCleanOwn && relatedFile && uri === pathToFileURL(path.resolve(relatedFile)).href) {
      return respond(message.id, { kind: "full", items: [] })
    }
    if (workspaceMode === "only") {
      const report = {
        kind: "full",
        resultId: "fake-result",
        items: identifierOnly && identifier ? diagnosticsFor(uri) : [],
      }
      const delay = !identifier && delayPrimary.length > 0 ? primaryDelay() : 0
      if (delay > 0) {
        setTimeout(() => respond(message.id, report), delay)
        return
      }
      return respond(message.id, report)
    }
    documentPulls++
    if (pullUnchanged && documentPulls > 1) {
      return respond(message.id, { kind: "unchanged", resultId: "fake-result" })
    }
    if (unchangedRelated && documentPulls > 1) {
      const relatedUri = relatedFile ? pathToFileURL(path.resolve(relatedFile)).href : undefined
      return respond(message.id, {
        kind: "unchanged",
        resultId: "fake-result-2",
        ...(relatedUri
          ? {
              relatedDocuments: {
                [relatedUri]: {
                  kind: "full",
                  resultId: "related-2",
                  items: diagnosticsFor(relatedUri, "updated related diagnostic"),
                },
              },
            }
          : {}),
      })
    }
    const relatedDocuments = relatedFile && !(relatedOnce && documentPulls > 1)
      ? {
          [pathToFileURL(path.resolve(relatedFile)).href]: {
            kind: "full",
            items: diagnosticsFor(pathToFileURL(path.resolve(relatedFile)).href),
          },
        }
      : undefined
    const report = {
      kind: "full",
      resultId: "fake-result",
      items: identifierOnly
        ? identifier
          ? diagnosticsFor(uri)
          : []
        : cleanAfterFirst && documentPulls > 1
          ? []
          : diagnosticsFor(uri),
      ...(relatedDocuments ? { relatedDocuments } : {}),
    }
    const delay = identifier ? delayIdentifier : !identifier && delayPrimary.length > 0 ? primaryDelay() : 0
    if (delay > 0) {
      setTimeout(() => respond(message.id, report), delay)
      return
    }
    return respond(message.id, report)
  }
  if (method === "workspace/diagnostic") {
    if (previousResultLog) {
      fs.appendFileSync(
        previousResultLog,
        `${JSON.stringify({ identifier: params.identifier ?? null, previousResultIds: params.previousResultIds ?? [] })}\n`,
      )
    }
    if (hang) return
    if (requireProviderIdentifier && params.identifier !== providerIdentifier) return error(message.id, method)
    if (errorMethod === method) return error(message.id, method)
    const identifier = params.identifier !== undefined
    if (identifierOnly) {
      const report = { items: [] }
      const delay = identifier ? delayWorkspaceIdentifier : 0
      if (delay > 0) {
        setTimeout(() => respond(message.id, report), delay)
        return
      }
      return respond(message.id, report)
    }
    workspacePulls++
    const hidden = workspaceHide && workspacePulls > 1 ? pathToFileURL(path.resolve(workspaceHide)).href : undefined
    return respond(message.id, {
      items: [...docs.keys()]
        .filter((uri) => uri !== hidden)
        .map((uri) => ({ uri, resultId: "fake-result", items: diagnosticsFor(uri) })),
    })
  }
  if (errorMethod === method) return error(message.id, method)
  if (method === "textDocument/definition") return respond(message.id, definitions ?? locationFor(params.textDocument.uri))
  if (method === "textDocument/references") return respond(message.id, referenceItems ?? locationFor(params.textDocument.uri))
  if (method === "textDocument/implementation") {
    return respond(message.id, implementations ?? locationFor(params.textDocument.uri))
  }
  if (method === "textDocument/hover") {
    if (refreshOnHover) {
      send({ jsonrpc: "2.0", id: "refresh-1", method: "workspace/diagnostic/refresh" })
    }
    if (unregisterOnHover) {
      send({
        jsonrpc: "2.0",
        id: "unregister-1",
        method: "client/unregisterCapability",
        params: { unregistrations: [{ id: "pull-1", method: "textDocument/diagnostic" }] },
      })
    }
    return respond(message.id, { contents: "fake hover" })
  }
  if (method === "textDocument/documentSymbol") {
    return respond(message.id, [
      {
        name: "fakeSymbol",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    ])
  }
  if (method === "workspace/symbol") {
    if (workspaceSymbols) return respond(message.id, workspaceSymbols)
    return respond(message.id, [
      {
        name: `fakeWorkspaceSymbol:${params.query ?? ""}`,
        kind: 12,
        location: {
          uri: pathToFileURL(path.join(process.cwd(), `${params.query || "symbol"}.fake`)).href,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
      },
    ])
  }
  if (method === "textDocument/prepareCallHierarchy") {
    return respond(message.id, [
      {
        name: "fakeCall",
        kind: 12,
        uri: params.textDocument.uri,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    ])
  }
  if (method === "callHierarchy/incomingCalls" || method === "callHierarchy/outgoingCalls") {
    const item = params.item ?? {
      name: "fakeCall",
      kind: 12,
      uri: "file:///workspace/fake.fake",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    }
    return respond(message.id, [
      {
        from: method === "callHierarchy/incomingCalls" ? item : item,
        fromRanges: [{ start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }],
      },
    ])
  }
  if (method === "shutdown") return respond(message.id, null)
  if (method === "exit") {
    process.exit(0)
    return
  }
  if (message.id !== undefined) respond(message.id, null)
}
