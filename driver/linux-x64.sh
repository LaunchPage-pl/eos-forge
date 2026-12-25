#!/bin/sh
# eos-forge guest filesystem driver installer
# Run this inside the guest (BusyBox Linux) to install the guest FS agent.
# The agent exposes a request-response filesystem bridge over ttyS0.
#
# Usage (inside the guest):
#   wget http://<host>/driver/linux-x64.sh -O /tmp/linux-x64.sh
#   sh /tmp/linux-x64.sh
#
# After installation, the host can call vm.fs.readdir() and vm.fs.getFile()
# through the serial bridge once the PING handshake succeeds.

set -eu

AGENT_TARGET="/usr/sbin/eos-fs-agent"   # installed into rootfs by fetch-qemu-assets.sh Dockerfile
AGENT_SOURCE="/scripts/guest-fs-agent.sh" # staged into rootfs image at build time (fallback)
AGENT_SYSTEMD="/etc/init.d/eos-fs-agent"

echo "[eos-fs-driver] installing guest filesystem agent ..."

# The agent script is installed into the rootfs by scripts/fetch-qemu-assets.sh
# (GUEST_REVISION bump triggers a rebuild) at /usr/sbin/eos-fs-agent. If it is
# already present, use it. Otherwise fall back to the staged copy.
if [ -x "$AGENT_TARGET" ]; then
    echo "[eos-fs-driver] agent already present at $AGENT_TARGET"
elif [ -r "$AGENT_SOURCE" ]; then
    mkdir -p "$(dirname "$AGENT_TARGET")"
    cp "$AGENT_SOURCE" "$AGENT_TARGET"
    chmod +x "$AGENT_TARGET"
    echo "[eos-fs-driver] agent installed to $AGENT_TARGET"
else
    echo "[eos-fs-driver] warning: agent not found at $AGENT_TARGET or $AGENT_SOURCE; create it manually"
fi

# Start the agent attached to ttyS0 (serial console). It reads frames from stdin
# and writes responses to stdout. No auto-typing: it only responds to requests.
if [ -x "$AGENT_TARGET" ]; then
    nohup sh "$AGENT_TARGET" < /dev/ttyS0 > /dev/ttyS0 2>&1 &
    echo "$!" > /var/run/eos-fs-agent.pid 2>/dev/null || true
    echo "[eos-fs-driver] agent started on ttyS0 (pid $(cat /var/run/eos-fs-agent.pid 2>/dev/null || echo unknown))"
fi

echo "[eos-fs-driver] done. Host API: vm.fs.readdir(path) / vm.fs.getFile(path)"
echo "[eos-fs-driver] Capability is gated behind a PING handshake over ttyS0."
