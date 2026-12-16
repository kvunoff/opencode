import type { PlatformPath } from "node:path"

/** Decode an absolute local file URI with an empty or localhost authority and no query or fragment. */
export function fileUriPath(uri: string, paths: PlatformPath): string | undefined {
  if (!/^file:\/\//i.test(uri)) return undefined
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return undefined
  }
  if (url.protocol !== "file:" || url.hostname !== "" || url.username || url.password || url.port) return undefined
  if (url.search || url.hash || url.pathname === "/" || url.pathname === "") return undefined
  let file: string
  try {
    file = decodeURIComponent(url.pathname)
  } catch {
    return undefined
  }
  if (!file || file.includes("\0") || /^[\\/]{2}/.test(file)) return undefined
  if (paths.sep === "\\") {
    file = file.replaceAll("/", "\\")
    file = file.replace(/^\\(?=[A-Za-z]:\\)/, "")
  }
  if (!paths.isAbsolute(file)) return undefined
  return paths.normalize(file)
}
