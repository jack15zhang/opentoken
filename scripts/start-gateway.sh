#!/usr/bin/env bash
# Start the OpenToken gateway.
#
# The gateway needs an OpenRouter key. When OPENROUTER_API_KEY is not already
# set, the key is read from an OpenClaw agent auth store so the service can be
# started by systemd without exporting secrets into the unit file.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT_DB="${OPEN_TOKEN_AUTH_DB:-$HOME/.openclaw/agents/coordinator/agent/openclaw-agent.sqlite}"
PROFILE="${OPEN_TOKEN_AUTH_PROFILE:-openrouter:manual}"

if [ -n "${OPENROUTER_API_KEY:-}" ]; then
  KEY="$OPENROUTER_API_KEY"
else
  if [ ! -f "$AGENT_DB" ]; then
    echo "start-gateway: auth store not found at $AGENT_DB; set OPENROUTER_API_KEY or OPEN_TOKEN_AUTH_DB" >&2
    exit 1
  fi
  WORK="$(mktemp -d)"
  chmod 700 "$WORK"
  cleanup() {
    for f in "$WORK"/*; do [ -f "$f" ] && { shred -u "$f" 2>/dev/null || rm -f "$f"; }; done
    rmdir "$WORK" 2>/dev/null || true
  }
  trap cleanup EXIT
  cp "$AGENT_DB" "$WORK/auth.sqlite"
  [ -f "$AGENT_DB-wal" ] && cp "$AGENT_DB-wal" "$WORK/auth.sqlite-wal" || true
  KEY="$(node --input-type=module - "$WORK/auth.sqlite" "$PROFILE" <<'JS'
import { DatabaseSync } from 'node:sqlite'

const [file, profile] = process.argv.slice(2)
const db = new DatabaseSync(file)
const row = db.prepare("select store_json from auth_profile_store where store_key='primary'").get()
const key = row ? JSON.parse(row.store_json)?.profiles?.[profile]?.key : null
db.close()
if (typeof key !== 'string' || key.length < 20) {
  console.error(`start-gateway: profile ${profile} has no usable key`)
  process.exit(1)
}
console.log(key)
JS
)"
fi

export OPENROUTER_API_KEY="$KEY"
export PORT="${PORT:-8799}"
export HOST="${HOST:-127.0.0.1}"
exec node "$ROOT/src/gateway.js"
