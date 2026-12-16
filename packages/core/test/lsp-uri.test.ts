import path from "node:path"
import { describe, expect, test } from "bun:test"
import { fileUriPath } from "@opencode/core/lsp/uri"

describe("LSP file URI decoding", () => {
  test("accepts absolute local file URIs", () => {
    expect(fileUriPath("file:///project/a.rs", path.posix)).toBe("/project/a.rs")
    expect(fileUriPath("file://localhost/project/a%20b.rs", path.posix)).toBe("/project/a b.rs")
    expect(fileUriPath("FILE:///project/a.rs", path.posix)).toBe("/project/a.rs")
    expect(fileUriPath("file:///project/%2e%2e/out.rs", path.posix)).toBe("/out.rs")
  })

  test("rejects authorities, relative paths, network paths, and non-file schemes", () => {
    for (const uri of [
      "file://server/share/a.rs",
      "file:////server/share/a.rs",
      "file:relative.rs",
      "file://",
      "file:///",
      "https://example.com/a.rs",
      "file:///project/a.rs?query=1",
      "file:///project/a.rs#fragment",
      "file:///project/%ZZ.rs",
    ]) {
      expect(fileUriPath(uri, path.posix)).toBeUndefined()
    }
  })

  test("normalizes Windows drive paths including encoded separators", () => {
    expect(fileUriPath("file:///C:%5Crepo%5Ca.rs", path.win32)).toBe("C:\\repo\\a.rs")
    expect(fileUriPath("file:///C:/repo/a.rs", path.win32)).toBe("C:\\repo\\a.rs")
    expect(fileUriPath("file://localhost/C:/repo/a.rs", path.win32)).toBe("C:\\repo\\a.rs")
    expect(fileUriPath("file:///C:%5Crepo%5C..%5Cout.rs", path.win32)).toBe("C:\\out.rs")
    expect(fileUriPath("file://server/share/a.rs", path.win32)).toBeUndefined()
    expect(fileUriPath("file:////server/share/a.rs", path.win32)).toBeUndefined()
  })
})
