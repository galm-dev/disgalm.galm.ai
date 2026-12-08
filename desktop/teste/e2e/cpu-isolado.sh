#!/usr/bin/env bash
# Run cpu.mjs with its own audio: PipeWire, WirePlumber and pipewire-pulse in
# this XDG_RUNTIME_DIR, without ALSA, Bluetooth or camera, and a null output sink.
# Intended for a test compositor providing its own D-Bus, HOME and XDG_RUNTIME_DIR:
#
#   fleet kwin-teste --tempo 1800 -- bash desktop/teste/e2e/cpu-isolado.sh [cpu.mjs args]
#
# Refuse to run in the session's XDG_RUNTIME_DIR: this PipeWire would replace
# the machine user's audio.
set -euo pipefail
cd "$(dirname "$0")"

case "${XDG_RUNTIME_DIR:-}" in
  /run/user/*/*) ;;
  *) echo "cpu-isolado: XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-empty} appears to be the session directory; run inside the test compositor" >&2; exit 3 ;;
esac

# The inherited environment may point at session Pulse; use only this directory's.
export PULSE_SERVER="unix:$XDG_RUNTIME_DIR/pulse/native"
export XDG_CONFIG_HOME="$HOME/.config"
mkdir -p "$XDG_CONFIG_HOME/wireplumber/wireplumber.conf.d"
cat > "$XDG_CONFIG_HOME/wireplumber/wireplumber.conf.d/90-sem-dispositivos.conf" <<'EOF'
wireplumber.profiles = {
  main = {
    monitor.alsa = disabled
    monitor.alsa-midi = disabled
    monitor.bluez = disabled
    monitor.bluez-midi = disabled
    monitor.v4l2 = disabled
    monitor.libcamera = disabled
  }
}
EOF

pipewire & sleep 1
wireplumber & pipewire-pulse &
for _ in $(seq 20); do pactl info >/dev/null 2>&1 && break; sleep 0.5; done
pactl info | grep -q "$XDG_RUNTIME_DIR" || { echo "cpu-isolado: Pulse is not from this directory" >&2; exit 4; }
# Pulse responds to info before accepting modules, and the created sink takes
# time to appear for set-default-sink.
for _ in $(seq 40); do
  pactl list short sinks 2>/dev/null | grep -q nulo ||
    pactl load-module module-null-sink sink_name=nulo >/dev/null 2>&1 || true
  pactl set-default-sink nulo >/dev/null 2>&1 && break
  sleep 0.5
done
[ "$(pactl get-default-sink)" = nulo ] || { echo "cpu-isolado: null sink did not become default" >&2; exit 5; }

node cpu.mjs "$@"
