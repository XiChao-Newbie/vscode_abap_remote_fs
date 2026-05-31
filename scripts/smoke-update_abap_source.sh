#!/usr/bin/env bash
# Smoke test for update_abap_source MCP tool.
# Usage:
#   bash scripts/smoke-update_abap_source.sh                    # just list tools
#   bash scripts/smoke-update_abap_source.sh "<workspaceUri>"   # full call (writes to SAP!)
#
# Env:
#   ABAPFS_MCP_PORT   default 4847
#   ABAPFS_MCP_KEY    api key, optional (matches abapfs.mcpServer.apiKey)

set -euo pipefail

PORT="${ABAPFS_MCP_PORT:-4847}"
URL="http://127.0.0.1:${PORT}/mcp"
WORKSPACE_URI="${1:-}"

AUTH=()
if [[ -n "${ABAPFS_MCP_KEY:-}" ]]; then
  AUTH=(-H "Authorization: Bearer ${ABAPFS_MCP_KEY}")
fi

curl_mcp() {
  local body="$1"
  curl -sS -X POST "$URL" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    "${AUTH[@]}" \
    -d "$body"
}

echo "=== 1. /health ==="
curl -sS "${URL%/mcp}/health" || echo "(no health response)"
echo

echo
echo "=== 2. tools/list — checking that update_abap_source is exposed ==="
LIST_BODY='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
LIST_RESP="$(curl_mcp "$LIST_BODY")"
echo "$LIST_RESP" | head -c 4000
echo
if echo "$LIST_RESP" | grep -q '"name":"update_abap_source"'; then
  echo
  echo "✅ update_abap_source IS in tools/list"
else
  echo
  echo "❌ update_abap_source NOT found — is the extension running and the MCP server started?"
  exit 1
fi

if [[ -z "$WORKSPACE_URI" ]]; then
  echo
  echo "No workspaceUri argument given — stopping after tools/list."
  echo "To do a real round-trip:"
  echo "  $0 'adt://<conn>/sap/bc/adt/programs/programs/zfoo/source/main'"
  exit 0
fi

echo
echo "=== 3. tools/call update_abap_source on $WORKSPACE_URI ==="
echo "    (This will write to SAP. The transport dialog may pop up in VS Code.)"

# Minimal valid REPORT body. Adjust if your test object isn't a program.
SOURCE='REPORT zsmoke. WRITE: / '\''hello from update_abap_source MCP tool'\''.'

CALL_BODY=$(cat <<JSON
{"jsonrpc":"2.0","id":2,"method":"tools/call",
 "params":{"name":"update_abap_source",
           "arguments":{"workspaceUri":"${WORKSPACE_URI}",
                        "source":"${SOURCE}"}}}
JSON
)

curl_mcp "$CALL_BODY"
echo
