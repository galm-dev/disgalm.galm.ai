# Pixelated screen and diagnostic telemetry

## Reported case

On 25/09/2026, Marcus saw another person's screen arrive at 320x180 at 35 fps,
120 kbps and 20 freezes. The image took time to become clear.

## Reproduced cause

Screen sharing uses `contentHint = 'motion'` in motion presets. Without an
explicit `degradationPreference`, Chrome maintains frames and reduces
resolution when bandwidth is scarce. Motion presets include the default.

Experiment in Chrome 152, with two local `RTCPeerConnection`s and animated
1920x1080 canvas as the source. Bandwidth was limited with `maxBitrate`.

| Preference | Ceiling | Result after 10–12 s |
| --- | --- | --- |
| default (`motion`) | 150 kbps | 320x180 @29 fps, `bandwidth` limit |
| `maintain-resolution` | 150 kbps | 1920x1080 @2 fps, `none` limit |
| default (`motion`) | 1000 kbps | 480x270 @30 fps, no increase in 10 s |
| `maintain-resolution` | 1000 kbps | 1920x1080 @21–30 fps |
| `maintain-resolution` | 500 kbps | 1920x1080 @5–11 fps |
| `balanced` | 150 kbps | 480x270 @0–5 fps |

The first row reproduces the report. The third shows why the image takes time
to stabilize: even with bandwidth, reduced resolution increases slowly.

The low bandwidth in that call still has no known cause. The receiver lacked
sender data to distinguish CPU, upload, relay or loss.

## Change

Screen sharing uses `maintain-resolution`. At 60 fps and above it requests one
temporal layer (`L1T1`); from 30 to below 60 fps it retains `L1T2`. In the
local `canvas60` trial, `balanced` produced queue spikes even without an
additional bandwidth ceiling. One layer preserved 1080p with more frames when
bandwidth was available. At 1 Mbps, preserving 1080p reduced smoothness compared
with allowing a lower resolution. The camera was not changed. If the browser
does not apply the preference, the log records the value read from the sender.

In this trial Chrome reported `none` during bandwidth limitation. In a call,
an FPS drop with `none` shows both measured rates. The capture rate also counts
repeated images.

## Telemetry

- All log lines have a timestamp and stay in a 2000-event buffer.
- Every 2 s, each peer stores a sample, retaining the last 150 (5 min). The
  sample covers sending, receiving, transport and encoder configuration:
  resolution, fps, kbps, target, capture, limitation, codec and encoder/decoder.
  Configuration includes `audio`: the ceiling and `networkPriority` read back
  from each audio sender, which reserves bandwidth from the same estimate.
  It also stores loss, RTT, jitter, buffer, freezes and dropped frames, as well
  as the path and protocol to TURN and the bandwidth estimate.
- Each sample also has `audios`, one entry per audio playing from that peer:
  announced source (`mic-1`, `tela-3/audio`), kbps, loss, jitter, buffer and
  `ocultado`, the share of sound the browser made up to cover missing packets.
  Tracks of one peer share the network path, so the difference between two
  `bufferMs` is the delay heard between them. A difference created earlier, in
  capture, does not appear. `estimatedPlayoutTimestamp` does not serve here:
  Chrome omits it for audio without video in the same stream.
- `audio_tela_repetido` records a second system audio capture discarded because
  another open screen already carried one. `esperaMs` is the time between the
  share request and the picker's answer.
- Each side sends the other its sending summary over the negotiated
  `telemetria` data channel (id 0). The receiver can thus see why the sender
  degraded. The channel is direct between peers, with no Durable Object messages.
- The stage shows the likely cause, which is logged when it changes.
- The log records path and send-limitation changes, plus each peer's
  `connectionState`.
- “Baixar relatório de diagnóstico” in settings generates JSON with events,
  samples, current and departed peers, and local configuration.
- `relay_bytes` measures TURN quota. When a peer uses its own relay allocation,
  the client stores candidate-pair bytes at each sample. It sends the difference
  since the previous send when the peer leaves, when the room is left and when
  the page closes. Relay only on the other side is excluded because its event
  already reports it. The sum of `enviados + recebidos` in Better Stack
  approximates Cloudflare traffic. Headers, ICE checks and up to 2 s after the
  last sample are excluded.

## Verification

```sh
node --test tests/*.test.js
git diff --check
```

`tests/telemetria.test.js` covers a cause reported via TURN/tcp, cause order,
fps without bandwidth in `maintain-resolution`, expired reports, channel
content, logging only transitions, the 150-sample limit, preference applied
only to screen sharing, the report, and local relay-byte differences. The
negotiated channel opened and delivered a message between two real connections
in Chrome 152.

A complete call with real screen capture was not tested.
