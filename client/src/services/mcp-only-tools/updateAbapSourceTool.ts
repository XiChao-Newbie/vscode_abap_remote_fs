/**
 * MCP-only tool: update_abap_source
 *
 * Writes the source code of an existing ABAP object and automatically activates
 * it. Designed for external AI agents talking to the MCP server — NOT exposed to
 * Copilot (registered in the MCP-only registry, not via vscode.lm.registerTool /
 * package.json contributions).
 *
 * The new source can be supplied in one of THREE mutually-exclusive ways
 * (provide exactly one):
 *
 *   • edits       — a list of { old_string, new_string } replacements applied to
 *                   the CURRENT source. Cheapest in tokens: the agent only emits
 *                   the fragments it changes; the tool reads the current source
 *                   locally (free) and produces the full new source itself.
 *                   PREFERRED for edits to existing code.
 *   • source      — the complete new source text. Use when the agent produces
 *                   brand-new / fully rewritten content directly.
 *   • sourcePath  — an absolute path to a local file (on the machine running this
 *                   VS Code / MCP server) whose contents become the full new
 *                   source. Use to push an existing on-disk file to SAP without
 *                   the agent re-emitting its content (migration / sync).
 *
 * Flow:
 *   1. Validate the adt:// workspace URI and resolve the AbapFile node.
 *   2. Refuse if the user has unsaved edits to the same object in VS Code.
 *   3. Compute the full new source from edits / source / sourcePath.
 *   4. Write through the FileSystemProvider (lock / transport dialog / unlock /
 *      relogin), then activate non-interactively.
 *   5. On activation failure: keep the saved source (object stays inactive) and
 *      return the structured summary/details so the agent can fix and retry.
 */

import * as vscode from "vscode"
import { promises as fsp } from "fs"
import { isAbapFile } from "abapfs"
import { getOrCreateRoot } from "../../adt/conections"
import { AdtObjectActivator } from "../../adt/operations/AdtObjectActivator"
import { logTelemetry } from "../telemetry"
import { registerMcpOnlyTool } from "./mcpOnlyRegistry"

interface ISourceEdit {
  old_string: string
  new_string: string
  replace_all?: boolean
}

interface IUpdateAbapSourceParams {
  workspaceUri: string
  edits?: ISourceEdit[]
  source?: string
  sourcePath?: string
}

const TOOL_NAME = "update_abap_source"

const TOOL_DESCRIPTION =
  "Write the source of an EXISTING ABAP object and automatically activate it. " +
  "Use after get_abap_object_workspace_uri to obtain the adt:// URI. " +
  "Provide EXACTLY ONE of: `edits` (preferred for changing existing code — the agent " +
  "emits only the changed fragments and the tool applies them to the current source, " +
  "saving tokens), `source` (the full new source text, for brand-new or fully rewritten " +
  "content), or `sourcePath` (an absolute local file path whose contents become the full " +
  "new source, for pushing an on-disk file to SAP without re-emitting it). " +
  "The tool writes via the VS Code adt:// FileSystemProvider, which handles lock " +
  "acquisition and transport-request selection (a transport dialog may appear in VS Code). " +
  "If activation fails, the source is still saved and the tool returns structured syntax/check " +
  "errors (with file/line/severity) so the agent can fix it and call this tool again. " +
  "Only updates existing objects — use create_object_programmatically to create new ones."

const INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["workspaceUri"],
  properties: {
    workspaceUri: {
      type: "string",
      description:
        "adt:// workspace URI of the existing ABAP source file " +
        "(e.g. adt://dev100/sap/bc/adt/programs/programs/zfoo/source/main). " +
        "Obtain via get_abap_object_workspace_uri."
    },
    edits: {
      type: "array",
      description:
        "PREFERRED for changing existing code. A list of find/replace edits applied " +
        "to the CURRENT source. Cheapest in tokens — you only send the fragments you " +
        "change. Read the current source first (get_abap_object_lines) so each " +
        "old_string matches exactly. Mutually exclusive with `source` and `sourcePath`.",
      items: {
        type: "object",
        required: ["old_string", "new_string"],
        properties: {
          old_string: {
            type: "string",
            description:
              "Exact text to find in the current source. Must match exactly (including " +
              "indentation and case) and be unique unless replace_all is true."
          },
          new_string: {
            type: "string",
            description: "Replacement text. Must differ from old_string."
          },
          replace_all: {
            type: "boolean",
            description:
              "Replace every occurrence instead of requiring a unique match. Default false."
          }
        }
      }
    },
    source: {
      type: "string",
      description:
        "The complete new source code (replaces the entire object source). Use for " +
        "brand-new or fully rewritten content. Mutually exclusive with `edits` and `sourcePath`."
    },
    sourcePath: {
      type: "string",
      description:
        "Absolute path to a local file on the machine running this VS Code / MCP server. " +
        "Its contents become the full new source. Use to push an existing on-disk file to " +
        "SAP without re-emitting its content. Mutually exclusive with `edits` and `source`."
    }
  }
}

/** Count non-overlapping occurrences of needle in haystack. */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  return haystack.split(needle).length - 1
}

function preview(s: string, max = 80): string {
  const oneLine = s.replace(/\r?\n/g, "\\n")
  return oneLine.length > max ? oneLine.slice(0, max) + "…" : oneLine
}

/**
 * Apply the edits to `current` and return the full new source.
 *
 * Newlines are normalised to LF for both the source and the edit strings before
 * matching, so CRLF/LF differences between what the agent saw and what SAP
 * stores never cause a mysterious "not found". Matching is by exact text — no
 * line numbers — so an edit either lands precisely or fails loudly.
 */
function applyEdits(current: string, edits: ISourceEdit[]): string {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("edits must be a non-empty array")
  }
  let text = current.replace(/\r\n/g, "\n")
  edits.forEach((edit, i) => {
    if (!edit || typeof edit.old_string !== "string" || edit.old_string.length === 0) {
      throw new Error(`edits[${i}].old_string is required and must be a non-empty string`)
    }
    if (typeof edit.new_string !== "string") {
      throw new Error(`edits[${i}].new_string is required and must be a string`)
    }
    const oldStr = edit.old_string.replace(/\r\n/g, "\n")
    const newStr = edit.new_string.replace(/\r\n/g, "\n")
    if (oldStr === newStr) {
      throw new Error(`edits[${i}].old_string and new_string are identical (nothing to change)`)
    }
    const count = countOccurrences(text, oldStr)
    if (count === 0) {
      throw new Error(
        `edits[${i}].old_string not found in the current source: "${preview(oldStr)}". ` +
          `Read the current source (get_abap_object_lines) and copy the exact text.`
      )
    }
    if (count > 1 && !edit.replace_all) {
      throw new Error(
        `edits[${i}].old_string matches ${count} times: "${preview(oldStr)}". ` +
          `Add more surrounding context to make it unique, or set replace_all: true.`
      )
    }
    text = edit.replace_all ? text.split(oldStr).join(newStr) : text.replace(oldStr, newStr)
  })
  return text
}

/**
 * Resolve the full new source from exactly one of edits / source / sourcePath.
 * Reads the current source (free, no lock) only when edits are used.
 */
async function resolveNewSource(
  params: IUpdateAbapSourceParams,
  node: { read: () => Promise<string> }
): Promise<{ source: string; mode: "edits" | "source" | "sourcePath" }> {
  const { edits, source, sourcePath } = params
  const provided = [
    edits !== undefined,
    source !== undefined,
    sourcePath !== undefined
  ].filter(Boolean).length

  if (provided === 0) {
    throw new Error("Provide exactly one of: edits, source, sourcePath (none given)")
  }
  if (provided > 1) {
    throw new Error("Provide exactly one of: edits, source, sourcePath (more than one given)")
  }

  if (edits !== undefined) {
    const current = await node.read()
    return { source: applyEdits(current, edits), mode: "edits" }
  }
  if (source !== undefined) {
    if (typeof source !== "string") throw new Error("source must be a string")
    return { source, mode: "source" }
  }
  // sourcePath
  if (typeof sourcePath !== "string" || !sourcePath) {
    throw new Error("sourcePath must be a non-empty string")
  }
  try {
    const content = await fsp.readFile(sourcePath, "utf8")
    return { source: content, mode: "sourcePath" }
  } catch (e) {
    throw new Error(`Could not read sourcePath "${sourcePath}": ${String(e)}`)
  }
}

async function invoke(args: Record<string, unknown>): Promise<string> {
  const params = args as unknown as IUpdateAbapSourceParams
  const { workspaceUri } = params

  if (typeof workspaceUri !== "string" || !workspaceUri) {
    throw new Error("workspaceUri is required and must be a non-empty string")
  }

  let uri: vscode.Uri
  try {
    uri = vscode.Uri.parse(workspaceUri, true)
  } catch (e) {
    throw new Error(`Invalid workspaceUri: ${String(e)}`)
  }
  if (uri.scheme !== "adt") {
    throw new Error(`workspaceUri must use the adt:// scheme (got "${uri.scheme}://")`)
  }

  // Resolve the node so we can (a) check it's a writable AbapFile, (b) read the
  // current source when applying edits, and (c) hand the AbapObject to the activator.
  const root = await getOrCreateRoot(uri.authority)
  const node = await root.getNodeAsync(uri.path)
  if (!isAbapFile(node)) {
    throw new Error(
      `Not a writable ABAP source: ${workspaceUri}. ` +
        `The URI must point at an editable source file (e.g. .../source/main).`
    )
  }

  // If the user has the same object open with unsaved edits, refuse rather
  // than silently overwrite their changes.
  const dirty = vscode.workspace.textDocuments.find(
    d => d.uri.toString() === uri.toString() && d.isDirty
  )
  if (dirty) {
    throw new Error(
      `Editor for ${workspaceUri} has unsaved changes; save or revert in VS Code before calling update_abap_source.`
    )
  }

  // Compute the full new source (validates the exactly-one-input rule and, for
  // edits, reads the current source and applies the fragments).
  const { source, mode } = await resolveNewSource(params, node)

  logTelemetry("tool_update_abap_source_called", { connectionId: uri.authority })

  // Write through the FileSystemProvider — this triggers lock + transport
  // dialog + write + unlock + relogin, exactly the same path Copilot uses.
  const bytes = Buffer.from(source, "utf8")
  await vscode.workspace.fs.writeFile(uri, bytes)

  // Always activate non-interactively. On failure the source remains saved;
  // we hand the structured error back so the agent can correct and retry.
  const activator = AdtObjectActivator.get(uri.authority)
  const result = await activator.activate(node.object, uri, /* interactive */ false)

  const objectName = node.object.name
  const via =
    mode === "edits"
      ? `${(params.edits as ISourceEdit[]).length} edit(s)`
      : mode === "sourcePath"
        ? `local file ${params.sourcePath}`
        : "full source"

  if (result.ok) {
    return (
      `**✅ Updated and activated** ${objectName}\n` +
      `• Workspace URI: \`${workspaceUri}\`\n` +
      `• Applied via: ${via}\n` +
      `• Source bytes: ${bytes.length}`
    )
  }

  return (
    `**⚠️ Source written but activation failed** for ${objectName} (applied via ${via})\n\n` +
    `**Summary:** ${result.summary ?? "(no summary)"}\n\n` +
    `**Details:**\n\`\`\`\n${result.details ?? "(no details)"}\n\`\`\`\n\n` +
    `**Next step:** fix the syntax/check errors above and call \`${TOOL_NAME}\` again ` +
    `(with corrected \`edits\` or full \`source\`). ` +
    `The object is currently inactive in SAP — repeated calls overwrite the inactive version, no manual cleanup needed.`
  )
}

export function registerUpdateAbapSourceTool(): void {
  registerMcpOnlyTool({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    inputSchema: INPUT_SCHEMA,
    invoke
  })
}

// Exported for tests.
export const _internal = { invoke, applyEdits, TOOL_NAME, TOOL_DESCRIPTION, INPUT_SCHEMA }
