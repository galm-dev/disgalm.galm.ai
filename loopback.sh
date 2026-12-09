#!/usr/bin/env bash
# Expose system audio as a microphone so the browser can capture it.
# On Linux getDisplayMedia does not capture audio, so this is the alternative.
#
# The module is runtime-only and disappears on reboot. Run it again or autostart it.
set -euo pipefail

NOME=webrtc_loopback

if pactl list short sources | grep -q "[[:space:]]$NOME[[:space:]]"; then
  echo "já existe: $NOME"
  exit 0
fi

# The default sink can change (headphones, HDMI, dock), so never hard-code it.
SINK=$(pactl get-default-sink)
[ -n "$SINK" ] || { echo "não achei o sink padrão" >&2; exit 1; }

pactl load-module module-remap-source \
  master="$SINK.monitor" \
  source_name="$NOME" \
  source_properties=device.description=WebRTC_Loopback >/dev/null

echo "criado: $NOME  (monitor de $SINK)"
echo "o nível independe do volume e do mute do sink — o tap é pré-volume."
