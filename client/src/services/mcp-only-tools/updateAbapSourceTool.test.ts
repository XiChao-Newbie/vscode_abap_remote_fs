jest.mock(
  "vscode",
  () => ({
    Uri: {
      parse: jest.fn((s: string) => {
        // Minimal stub: accept adt://authority/path[/...] ; reject anything that doesn't
        // look like a URI to mimic vscode.Uri.parse(strict) behavior.
        const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/]*)(\/.*)?$/.exec(s)
        if (!m) {
          throw new Error(`invalid uri: ${s}`)
        }
        const [, scheme, authority, path] = m
        return {
          scheme,
          authority,
          path: path || "",
          toString: () => s
        }
      })
    },
    workspace: {
      fs: {
        writeFile: jest.fn()
      },
      textDocuments: [] as any[]
    }
  }),
  { virtual: true }
)

jest.mock("abapfs", () => ({
  isAbapFile: jest.fn()
}))

jest.mock("../../adt/conections", () => ({
  getOrCreateRoot: jest.fn()
}))

jest.mock("../../adt/operations/AdtObjectActivator", () => ({
  AdtObjectActivator: {
    get: jest.fn()
  }
}))

jest.mock("../telemetry", () => ({ logTelemetry: jest.fn() }))

jest.mock("fs", () => ({ promises: { readFile: jest.fn() } }))

import * as vscode from "vscode"
import { promises as fsp } from "fs"
import { isAbapFile } from "abapfs"
import { getOrCreateRoot } from "../../adt/conections"
import { AdtObjectActivator } from "../../adt/operations/AdtObjectActivator"
import { logTelemetry } from "../telemetry"
import { _internal, registerUpdateAbapSourceTool } from "./updateAbapSourceTool"
import {
  getMcpOnlyTools,
  _resetMcpOnlyRegistryForTests
} from "./mcpOnlyRegistry"

const URI = "adt://dev100/sap/bc/adt/programs/programs/zfoo/source/main"

function makeNode(name = "ZFOO", current = "") {
  return { object: { name }, read: jest.fn().mockResolvedValue(current) }
}

function makeRoot(node: any) {
  return { getNodeAsync: jest.fn().mockResolvedValue(node) }
}

function makeActivator(result: { ok: boolean; summary?: string; details?: string }) {
  return { activate: jest.fn().mockResolvedValue(result) }
}

describe("update_abap_source MCP-only tool", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(vscode.workspace.textDocuments as any) = []
    ;(isAbapFile as unknown as jest.Mock).mockReturnValue(true)
  })

  // ---------------------------------------------------------------------------
  // Validation / error paths
  // ---------------------------------------------------------------------------

  it("throws when workspaceUri is missing", async () => {
    await expect(_internal.invoke({ source: "" } as any)).rejects.toThrow(
      /workspaceUri is required/
    )
  })

  it("throws when scheme is not adt://", async () => {
    await expect(
      _internal.invoke({ workspaceUri: "file:///tmp/foo", source: "" })
    ).rejects.toThrow(/must use the adt:\/\/ scheme/)
  })

  it("throws when the node is not an AbapFile", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode()))
    ;(isAbapFile as unknown as jest.Mock).mockReturnValue(false)

    await expect(_internal.invoke({ workspaceUri: URI, source: "" })).rejects.toThrow(
      /Not a writable ABAP source/
    )
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  it("throws when an editor for the same URI has unsaved changes", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode()))
    ;(vscode.workspace.textDocuments as any) = [
      { uri: { toString: () => URI }, isDirty: true }
    ]

    await expect(_internal.invoke({ workspaceUri: URI, source: "" })).rejects.toThrow(
      /unsaved changes/
    )
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // Exactly-one-input rule (edits / source / sourcePath)
  // ---------------------------------------------------------------------------

  it("throws when no input (edits/source/sourcePath) is given", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode()))
    await expect(_internal.invoke({ workspaceUri: URI })).rejects.toThrow(
      /exactly one of: edits, source, sourcePath \(none given\)/
    )
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  it("throws when more than one input is given", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode()))
    await expect(
      _internal.invoke({ workspaceUri: URI, source: "x", sourcePath: "/tmp/x" })
    ).rejects.toThrow(/exactly one of: edits, source, sourcePath \(more than one given\)/)
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // Full-source path
  // ---------------------------------------------------------------------------

  it("writes through workspace.fs.writeFile and reports success when activate ok (source)", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode("ZFOO")))
    const activator = makeActivator({ ok: true })
    ;(AdtObjectActivator.get as jest.Mock).mockReturnValue(activator)

    const text = await _internal.invoke({ workspaceUri: URI, source: "REPORT zfoo." })

    expect(vscode.workspace.fs.writeFile).toHaveBeenCalledTimes(1)
    const [calledUri, calledBytes] = (vscode.workspace.fs.writeFile as jest.Mock).mock.calls[0]
    expect(calledUri.toString()).toBe(URI)
    expect(Buffer.isBuffer(calledBytes) || calledBytes instanceof Uint8Array).toBe(true)
    expect(calledBytes.toString()).toBe("REPORT zfoo.")
    expect(activator.activate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ZFOO" }),
      expect.objectContaining({ scheme: "adt" }),
      false
    )
    expect(text).toMatch(/Updated and activated/)
    expect(text).toMatch(/full source/)
  })

  // ---------------------------------------------------------------------------
  // Edits path
  // ---------------------------------------------------------------------------

  it("applies edits to the current source and writes the merged result", async () => {
    const node = makeNode("ZFOO", "REPORT zfoo.\nWRITE 'hello'.\n")
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(node))
    ;(AdtObjectActivator.get as jest.Mock).mockReturnValue(makeActivator({ ok: true }))

    const text = await _internal.invoke({
      workspaceUri: URI,
      edits: [{ old_string: "'hello'", new_string: "'world'" }]
    })

    expect(node.read).toHaveBeenCalledTimes(1)
    const [, calledBytes] = (vscode.workspace.fs.writeFile as jest.Mock).mock.calls[0]
    expect(calledBytes.toString()).toBe("REPORT zfoo.\nWRITE 'world'.\n")
    expect(text).toMatch(/Updated and activated/)
    expect(text).toMatch(/1 edit\(s\)/)
  })

  it("throws when an edit old_string is not found (source not written)", async () => {
    const node = makeNode("ZFOO", "REPORT zfoo.\n")
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(node))

    await expect(
      _internal.invoke({
        workspaceUri: URI,
        edits: [{ old_string: "NOPE", new_string: "x" }]
      })
    ).rejects.toThrow(/not found in the current source/)
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  it("throws when an edit old_string matches multiple times without replace_all", async () => {
    const node = makeNode("ZFOO", "WRITE x.\nWRITE x.\n")
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(node))

    await expect(
      _internal.invoke({
        workspaceUri: URI,
        edits: [{ old_string: "WRITE x.", new_string: "WRITE y." }]
      })
    ).rejects.toThrow(/matches 2 times/)
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  it("replaces all occurrences when replace_all is set", async () => {
    const node = makeNode("ZFOO", "WRITE x.\nWRITE x.\n")
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(node))
    ;(AdtObjectActivator.get as jest.Mock).mockReturnValue(makeActivator({ ok: true }))

    await _internal.invoke({
      workspaceUri: URI,
      edits: [{ old_string: "WRITE x.", new_string: "WRITE y.", replace_all: true }]
    })

    const [, calledBytes] = (vscode.workspace.fs.writeFile as jest.Mock).mock.calls[0]
    expect(calledBytes.toString()).toBe("WRITE y.\nWRITE y.\n")
  })

  // ---------------------------------------------------------------------------
  // sourcePath path
  // ---------------------------------------------------------------------------

  it("reads sourcePath from disk and writes its contents", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode("ZFOO")))
    ;(AdtObjectActivator.get as jest.Mock).mockReturnValue(makeActivator({ ok: true }))
    ;(fsp.readFile as jest.Mock).mockResolvedValue("REPORT zfoo_from_file.")

    const text = await _internal.invoke({ workspaceUri: URI, sourcePath: "/tmp/zfoo.abap" })

    expect(fsp.readFile).toHaveBeenCalledWith("/tmp/zfoo.abap", "utf8")
    const [, calledBytes] = (vscode.workspace.fs.writeFile as jest.Mock).mock.calls[0]
    expect(calledBytes.toString()).toBe("REPORT zfoo_from_file.")
    expect(text).toMatch(/local file \/tmp\/zfoo\.abap/)
  })

  it("throws a clear error when sourcePath cannot be read", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode("ZFOO")))
    ;(fsp.readFile as jest.Mock).mockRejectedValue(new Error("ENOENT"))

    await expect(
      _internal.invoke({ workspaceUri: URI, sourcePath: "/tmp/missing.abap" })
    ).rejects.toThrow(/Could not read sourcePath/)
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // Activation failure
  // ---------------------------------------------------------------------------

  it("returns structured failure (with summary/details) when activation fails — source still saved", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode("ZFOO")))
    const activator = makeActivator({
      ok: false,
      summary: "Activation failed: 1 error",
      details: "ZFOO line 3: Expected '.', got 'BAR'"
    })
    ;(AdtObjectActivator.get as jest.Mock).mockReturnValue(activator)

    const text = await _internal.invoke({
      workspaceUri: URI,
      source: "REPORT zfoo BAR"
    })

    expect(vscode.workspace.fs.writeFile).toHaveBeenCalledTimes(1)
    expect(activator.activate).toHaveBeenCalledTimes(1)
    expect(text).toMatch(/Source written but activation failed/)
    expect(text).toMatch(/Activation failed: 1 error/)
    expect(text).toMatch(/Expected '\.', got 'BAR'/)
    expect(text).toMatch(/call `update_abap_source` again/)
  })

  it("logs telemetry with the connectionId taken from the URI authority", async () => {
    ;(getOrCreateRoot as jest.Mock).mockResolvedValue(makeRoot(makeNode()))
    ;(AdtObjectActivator.get as jest.Mock).mockReturnValue(makeActivator({ ok: true }))

    await _internal.invoke({ workspaceUri: URI, source: "" })

    expect(logTelemetry).toHaveBeenCalledWith("tool_update_abap_source_called", {
      connectionId: "dev100"
    })
  })

  // ---------------------------------------------------------------------------
  // applyEdits unit tests (no vscode / SAP involved)
  // ---------------------------------------------------------------------------

  describe("applyEdits", () => {
    it("normalises CRLF so edits copied from LF display still match", () => {
      const current = "LINE1.\r\nLINE2.\r\n"
      const out = _internal.applyEdits(current, [{ old_string: "LINE2.", new_string: "LINE2X." }])
      expect(out).toBe("LINE1.\nLINE2X.\n")
    })

    it("applies edits sequentially", () => {
      const out = _internal.applyEdits("a b c", [
        { old_string: "a", new_string: "1" },
        { old_string: "c", new_string: "3" }
      ])
      expect(out).toBe("1 b 3")
    })

    it("throws on empty edits array", () => {
      expect(() => _internal.applyEdits("x", [])).toThrow(/non-empty array/)
    })

    it("throws when old_string equals new_string", () => {
      expect(() =>
        _internal.applyEdits("x", [{ old_string: "x", new_string: "x" }])
      ).toThrow(/identical/)
    })

    it("throws when old_string is empty", () => {
      expect(() =>
        _internal.applyEdits("x", [{ old_string: "", new_string: "y" }])
      ).toThrow(/non-empty string/)
    })
  })

  // ---------------------------------------------------------------------------
  // Registry wiring
  // ---------------------------------------------------------------------------

  describe("registry wiring", () => {
    beforeEach(() => _resetMcpOnlyRegistryForTests())

    it("registerUpdateAbapSourceTool() adds update_abap_source to the MCP-only registry", () => {
      registerUpdateAbapSourceTool()
      const names = getMcpOnlyTools().map(t => t.name)
      expect(names).toContain("update_abap_source")
    })

    it("registered schema requires only workspaceUri and declares all three inputs", () => {
      registerUpdateAbapSourceTool()
      const tool = getMcpOnlyTools().find(t => t.name === "update_abap_source")!
      const schema = tool.inputSchema as any
      expect(schema.required).toEqual(["workspaceUri"])
      expect(schema.properties.workspaceUri.type).toBe("string")
      expect(schema.properties.edits.type).toBe("array")
      expect(schema.properties.edits.items.properties.old_string.type).toBe("string")
      expect(schema.properties.source.type).toBe("string")
      expect(schema.properties.sourcePath.type).toBe("string")
    })
  })
})
