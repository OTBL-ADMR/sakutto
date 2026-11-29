#!/usr/bin/env bash
# Starts the Sakutto text-removal helper (Linux/macOS counterpart of start_inpaint_server.bat).
#   ./start_inpaint_server.sh                  # LaMa
#   ./start_inpaint_server.sh --model migan    # MI-GAN instead
#   ./start_inpaint_server.sh --install-service  # run at login as a systemd user service (Linux)
set -euo pipefail
cd "$(dirname "$0")"
here=$(pwd)
if [ ! -x .venv/bin/python ]; then
  echo "Run setup_inpaint_server.sh first." >&2
  exit 1
fi
if [ "${1:-}" = "--install-service" ]; then
  shift
  unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$unit_dir"
  cat > "$unit_dir/sakutto-inpaint.service" <<UNIT
[Unit]
Description=Sakutto text-removal helper (loopback only)

[Service]
WorkingDirectory=$here
ExecStart=$here/.venv/bin/python $here/server.py --model lama $*
Restart=on-failure

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now sakutto-inpaint
  echo "Installed and started. Logs: journalctl --user -u sakutto-inpaint -f"
  echo "Remove with: systemctl --user disable --now sakutto-inpaint"
  exit 0
fi
# --model may be given again; the last one wins.
exec .venv/bin/python server.py --model lama "$@"
