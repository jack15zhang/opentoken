#!/usr/bin/env bash
# Install and start the OpenToken gateway as a systemd user service.
#
# Replaces any transient unit with the same name, so the gateway survives
# reboots once `loginctl enable-linger $USER` is set.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/opentoken-gw.service"

chmod 700 "$ROOT/scripts/start-gateway.sh"
mkdir -p "$UNIT_DIR"

if systemctl --user list-unit-files opentoken-gw.service >/dev/null 2>&1; then
  systemctl --user stop opentoken-gw.service 2>/dev/null || true
fi

sed "s|^ExecStart=.*|ExecStart=$ROOT/scripts/start-gateway.sh|" "$ROOT/ops/opentoken-gw.service" > "$UNIT.tmp"
mv "$UNIT.tmp" "$UNIT"
chmod 644 "$UNIT"

systemctl --user daemon-reload
systemctl --user enable --now opentoken-gw.service

for _ in $(seq 1 30); do
  if curl -fsS -m 2 "http://127.0.0.1:${PORT:-8799}/healthz" >/dev/null 2>&1; then
    echo "opentoken-gw is running on 127.0.0.1:${PORT:-8799}"
    systemctl --user --no-pager status opentoken-gw.service | head -5
    exit 0
  fi
  sleep 1
done

echo "opentoken-gw did not become healthy; inspect: journalctl --user -u opentoken-gw -n 50" >&2
exit 1
