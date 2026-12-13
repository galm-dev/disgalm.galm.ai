# Per-recipient quality diagnostics

## Reported case

On 07/09/2026, Marcus reported a three-person call. A shared 1080p at 120 fps
while gaming. B received it well; C received around 320p. Retransmitting A's
screen through B resolved it in that call. Different PCs, including Marcus's,
can occupy A's role.

The cause remains unknown. Statistics from that call are unavailable to
distinguish encoder limits, sender upload, and the path to each recipient.

## Reproduced defect and change

`acompanharVideo` returned before reading outbound statistics when there was no
incoming video. It also selected the last video report, which could be the camera.

The diagnostics now select the screen track, measure sending and receiving
separately, and show the limitation reported by the browser. Bandwidth estimate
and direct/relay path belong to the selected transport. The footer identifies
the configured limit as a ceiling, not measured upload.

No preset, bitrate ceiling or adaptation parameter was changed.

## Verification

```sh
node --test tests/video-stats.test.js
git diff --check
```

Eight tests cover sending without receiving, screen alongside camera, receiving
without sending, camera without screen, track replacement, selected transport,
missing fields/reset counters, and a delayed result after a participant leaves.

An experiment also used real WebRTC connections in a local browser with canvas
as the source. No microphone, desktop or game was captured.

Before the change, three connections transmitted video and all three send
indicators remained empty. All reached 1920×1080 after initial adaptation.

To challenge track selection, the experiment used two recipients, a 1920×1080
screen and a 320×180 camera. Only in the experiment, `scaleResolutionDownBy = 3`
was applied to the screen sent to the second peer.

| Recipient | Send indicator | Screen measured at receiver | Camera measured at receiver |
|---|---|---|---|
| B | 1920×1080 | 1920×1080 | 320×180 |
| C | 640×360 | 640×360 | 320×180 |

The difference was induced to verify the diagnostics. It does not reproduce
the reported degradation's cause. The synthetic source and background browser
do not validate gaming performance at 120 fps or the path between machines.

## Next measurement

At the next occurrence, record both send lines at the sender in the same window,
with the configured preset and ceiling. Also check the resolution received by B
and C. `limitado: CPU` and `limitado: banda` are browser classifications;
bandwidth alone does not distinguish shared upload from a poor path to one
recipient. An absent field does not prove there is no limitation.

Reference fields: [WebRTC statistics](https://www.w3.org/TR/webrtc-stats/).
