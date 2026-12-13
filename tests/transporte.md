# Regression: separation of capture, person and transport

Phase 0 of the SFU migration moved mesh from `index.html` to
`public/transporte-mesh.js` behind the `public/transporte.js` contract and gave
sources their own registry (`public/fontes.js`). Mesh behavior should remain
the same. Changes visible to room participants:

- The state announcement carries `fontes`: `[{ id, tipo, geracao, stream, tela? }]`.
  The old fields (`idsTelas`, `streamId`, `idTela2`, `idCam`) remain, and
  receivers still classify by them. Older clients ignore `fontes`.
- State announcements no longer carry `de` (connection id). Only descriptions
  and candidates use it; receivers handle state before checking `de`.
- The diagnostic report records `qualidade` as `{ captura, envio }`.

The Worker protocol did not change.

## Automated

`node --test tests/*.test.js` covers the contract (`tests/transporte.test.js`),
the source registry and capture → registry → transport → announcement flow
(`tests/fontes.test.js`), plus reconnection, telemetry and statistics tests,
which now load scripts in page order (`tests/cliente.js`).

`tests/e2e/malha.mjs` runs the procedure below in 3 to 4 headless Chromium
contexts, with Chromium's fake camera and microphone, a fake screen (canvas),
and fake stereo sound (440 Hz left and 660 Hz right). It uses production Sala
in `desktop/teste/e2e`'s `wrangler dev` and a fixed member login. Instructions
are in the file header, so it is excluded from `node --test`. Noise filtering is
set to `navegador` because without a gesture the AudioWorklet does not start in
headless mode; capture is not under test.

## Procedure

| # | Step | Expected |
|---|---|---|
| 1 | A, B and C join | all peers `connected`; `telemetria` channel open; one polite and one impolite per pair |
| 2 | A shares screen with sound, enables camera and speaks | B and C see the screen and camera thumbnail and hear voice and sound; A's `fontes` contains `tela-video` and `tela-audio` with the same `tela` |
| 3 | B lowers A's screen volume | only the screen `<audio>` changes; voice stays at 1 |
| 4 | A adds another screen | B has two screens to choose from on the stage |
| 5 | A recaptures | same transceiver count and remote SDP at B; frames continue; `geracao` 2 for the first screen's sources, same ids |
| 6 | A stops the first screen, then the camera | B has one screen and no camera; sources disappear from the announcement |
| 7 | D joins late | D receives A's screen and voice |
| 8 | B and C enable cameras simultaneously | both cameras arrive on both sides; the impolite side may log `oferta_ignorada` |
| 9 | C loses WebSocket | C returns with the same id; A's media continues without recreating the peer |
| 10 | B refreshes | B returns with a new id and others recreate the peer; B receives A's screen |
| 11 | D closes the tab | disappears for the others |
| 12 | telemetry | `par_criado`, `ice`, `conexao`, `track`, `video_classificado`, `video`, `caminho` arrive at `/telemetria` |

## Run on 02/10/2026 (Mac, headless Chromium 1243, `wrangler dev`)

The procedure ran on the new mesh and, for comparison, on a `git archive` of
base `c8aed08` served by the same harness.

- New mesh: 6 rounds, no page errors. Steps 1–6, 8, 9, 11 and 12 passed in
  all rounds. In the first round steps 5 and 12 failed due to the procedure
  itself: it counted statistics immediately after the second screen and read
  the telemetry queue after sending had emptied it. The procedure was fixed.
  Step 7 or 10 failed in 2 rounds.
- Base `c8aed08`: 3 rounds. Step 7 or 10 failed in 2 rounds with the same signature.

The step 7 and 10 failure predates this change. The sharing side is polite and
remains in `have-local-offer`, with no `mid` on its video transceiver. The
other side processes the answer to the first offer and renegotiation at the
same time: `receberSinal` is asynchronous and has no queue. Renegotiation
arrives while `setRemoteDescription(answer)` is pending; the impolite side
sees a collision and discards it. Neither side offers again. A likely fix is
`isSettingRemoteAnswerPending` from perfect negotiation, or a per-peer queue,
but it changes behavior and was outside this phase. Fixed on 04/10/2026 (below).

Also pre-existing: after stopping the screen carrying sound, its `<audio>`
remains at the receiver, muted and classified as `voz` (step 6).

Fixed later: sender `removeTrack` only mutes audio at the receiver, without
`ended`, as with video. Each person retains, per connection, streams previously
announced as screen; `classificar()` turns off audio from such a stream removed
from the announcement, even when the track arrives after its removal. If it is
announced again, it becomes valid again. Anything never announced as screen
remains voice, so an old client or one without an announcement keeps its mic.
Received `<audio>` elements never enter the DOM and `remove()` alone does not
turn them off: disposal always uses `pause()`, `srcObject = null` and `remove()`
on classification, replacement of a track in the same stream, `ended`, and
departure. The speaking ring has one meter per person bound to voice input: it
switches to voice when screen arrived first; departure closes the `AudioContext`
and cancels the frame. The old meter stops by person identity, not just id.
Covered by `tests/audio-tela.test.js` (11 cases with observable `paused`,
`srcObject`, contexts and frames; 10 fail with the previous `index.html`) and
two steps in `tests/e2e/malha.mjs`: stopping screen with sound leaves only
`voz`, and 3 start/stop cycles do not accumulate audio. Without the fix, each
cycle leaves another `voz` (`voz,voz,voz` → `voz,voz,voz,voz,voz`).

Per-person volumes: the voice and screen volumes chosen for a person, including
0 to mute them, live in `volumesOf` outside that person's media. The key is the
tab hash sent by the server with the id in `welcome`, `peer-join` and
`peer-back` (`abaHash`), or the id if no hash is available. Refresh changes
the id but retains the tab, so a recreated person (their refresh or an offer
from a new instance) reuses the object; leaving the room forgets all volumes.
The raw tab never leaves the server: another client could use it to replace the
person's connection. Previously volumes returned to 1 on each recreation.
`tests/audio-tela.test.js` covers tile sliders through the DOM, volume 0,
recreation while deafened, deafen without a mic track, redelivery of a screen
track while deafened, a track without a stream, the removed track's meter
returning as voice, and `ended` on a track redelivered after recreation (audio
and video).

Readmitting the same stream: removed screen audio (or audio arriving already
removed) stays in the person's removed map without `<audio>` or `stop()`, and
leaves on `ended` or recreation. If the stream is announced again, the same
track plays as screen in either track/announcement order. This does not happen
in the current sender: each `adicionarTela` calls `getDisplayMedia` for a new
stream, `recapturar` replaces the track without removing the stream from the
announcement, and `pararTela` removes the screen and stops its tracks. The
policy covers another client version or signaling race, and video follows it too.

Retention: each track has at most one current association, including playing
and removed tracks. The same track delivered with another stream (another screen
or voice) loses its old association before the new one, so readmitting the old
stream does not play it twice, and a hundred streams with the same track leave
one entry. There is one `ended` listener per track. Distinct removed tracks
remain until `ended` or person recreation: in mesh, remote `removeTrack` does
not always fire `ended`, so a hundred removed screens with distinct tracks
leave a hundred entries. There is currently no global ceiling or expiration; a
timeout could discard a screen that will be readmitted. No path calls `stop()`
on a received track.

## Renegotiation during an answer, 04/10/2026

`receberSinal` has no queue: an offer arriving while
`setRemoteDescription(answer)` is pending no longer counts as a collision.
This is perfect negotiation's `readyForOffer`: `p.respostaPendente` is set
only while applying the answer (`finally`), and the browser queues the offer
behind it. A real crossed offer behaves as before: impolite ignores it, polite
rolls back and answers. A connection recreated while waiting also no longer
signals its continuation, which would send the old description with the new id.

`tests/transporte.test.js` covers the race using a stub that queues descriptions
and holds the answer, in both roles, plus real collision and recreation midway.
Without the fix, the impolite case fails (only `answer` applied, logs
`oferta_ignorada`) as does recreation (extra signal). The polite case already
passed and protects existing behavior.

Steps 7 and 10 of `tests/e2e/malha.mjs` now require a `stable` connection on
the sharing side, video with `mid`, and increasing receiver frames. Run on Mac
with load 34–58 (headless Chromium 1243, `wrangler dev`):

- Entire procedure once: step 7 passed. Step 10 failed because it read too
  early: the screen was live and frames increasing (0 → 28), but Ana was still
  in `have-local-offer`. The procedure now waits for negotiation.
- Late entry and refresh only, 3 rounds with wait: 6 of 6 in both roles, all
  `stable`, with `mid` and increasing frames (4 to 9 s to stabilize).
- Step 3 (Ana's camera at B and C) failed in 2 of 3 rounds with the fix and
  passed the only base `ed1a0ea` round. Ana's negotiation was `stable`, with
  `mid` on both video tracks and no `oferta_ignorada`. The likely cause is in
  the room, not transport. `alternarCam` publishes the camera and announces
  `idCam` only after `await listCams()`. If the track arrives first,
  `classificarVideo` treats it as an unannounced source and deletes it. It does
  not return when the announcement arrives. In the passing round the track
  arrived after the announcement (`eCam: true`). The audio thread saw the same
  failure in a worktree without this fix: the race predates it and the base
  passed by timing luck.

## Camera arriving before announcement, 04/10/2026

Across rounds, step 3 failed in 6 of 7 with the fix above and passed 3 of 3 on
the base. An unannounced track is no longer deleted: `classificarVideo` leaves
it hidden in `p.videos`, and the later announcement promotes it to camera or
screen. Only video previously announced and removed from the announcement is
removed (`p.videosAnunciados`), preserving cleanup of stopped cameras and
screens. The audio path did not change.

`tests/fontes.test.js` constructs the receiver and delivers the camera track
before the `idCam` announcement. Without the fix the camera never appears.

Focused E2E, once (load 21–36): step 3 plus 5 camera off/on cycles, 12 of 12
at Bia and Caio. Late entry and refresh, 2 rounds, 4 of 4 `stable`, with `mid`
and increasing frames. In step 3 the camera arrived after the announcement
(`eCam: true`): this round does not prove the race occurred in the browser.
The test proves the fix.

After review (`investigacoes/disgalm-revisao-p2.md`, M1), the history retains
every id ever in an announcement, `idCam` and screens, even without a track,
and does not forget removed ids. Previously a track arriving after removal, or
a second delayed track for the same stream, remained pending forever. A
discarded track leaves `p.videos` without `stop()`: the browser can reuse the
transceiver and deliver the same `receiver.track` if the stream returns. The
current announcement is checked before history, so the stream can return.
History belongs to the person; a new connection creates a new person.

The second review (D1) found a regression: on the same connection, announcing
S, receiving it, removing it, receiving its readmission track, and only then
announcing S again left zero videos. The track was deleted and the announcement
had nothing to promote. Removal now stores one track per stream in
`p.videosRetirados`, outside `p.videos`, without a tile or `stop()`. An
announcement readmitting the stream promotes it without another track event.
It leaves on `ended`, when the same track arrives with another stream, or when
the person is recreated.

No current sender path removes and reannounces the same stream:

- Screen: each new one calls `getDisplayMedia`; `pararTela` stops tracks.
  `recapturar` retains the stream and the screen stays in the announcement.
- Camera: enabling and switching (`pararCam` + `alternarCam`) call
  `getUserMedia` again, always with a new id.
- Mesh: a reused transceiver can deliver the same `receiver.track` with another
  source's stream; this is the “arrives with another stream” case.
- SFU: the catalog closes the subscription with `ended` and reopens it with
  another track while the announcement remains.

Readmission of the same id covers other client versions and a browser
redelivering a track, not a current sender path.

Tests in `tests/fontes.test.js` cover both orders, track → announcement and
announcement → track, for screen and camera, with the same redelivered track
and counted `stop()`, without return. Adding `t.stop()` to disposal makes all
four fail. Cleanup on `ended` and on another stream each has its own test that
fails without it.

Third review (R2): if the same track arrived with a new stream before the
announcement removed the old one, it remained in both. The old one moved to
removed tracks, and readmitting it displayed the same track on two screens.
On arrival, `forgetVideo` now removes the track from any other stream in both
`p.videos` and `p.videosRetirados` before associating the new one. Another
track in another stream remains. The `ended` listener is registered once per
track (`p.videosOuvidos`, `WeakSet`) and cleans up by identity. Previously a
late `ended` for A deleted B if B already occupied the same stream, because
removal was by stream; this predates these changes.

Received video retention policy, per person:

- Each track has at most one current association across `p.videos` and
  `p.videosRetirados`. The same track delivered a hundred times with a hundred
  streams leaves one association and listener.
- Distinct tracks remain until `ended` or person recreation (new connection).
  In mesh, remote `removeTrack` generally only mutes the track without `ended`,
  so a hundred distinct removed streams leave a hundred entries.
- No global ceiling or timeout yet: a timeout could erase a legitimate
  readmission. No received track gets `stop()`. Measured retention covers
  JavaScript references; decoder, network and native memory were not measured.

Open: video never announced remains in `p.videos` until `ended` or departure.
Without a defined expiration or limit there is no disposal; a timeout could
erase a legitimate late promotion.

Also from review (M2), negotiation tests gained three cases, each defeated by
its corresponding mutation: a rejected answer followed by an offer in
`have-local-offer` (without `finally`, impolite accepts the offer), and a
connection recreated with `setLocalDescription` held on its own offer or
answer (without each guard, the old description goes out with the new id).

Deferred (M3): the stub `PC` changes state without validating transitions,
does not roll back, and does not queue `createOffer`, `createAnswer` or
`addIceCandidate`. Thus answer → offer → answer “works” in the stub and answers
an offer with another offer. Validating transitions and modeling the whole queue
with rejection would prove rollback and glare during offer creation. Real SDP
and mobile devices still depend on a trial.

## Remaining manual checks

- Real network with TURN: `relay_bytes` only appears with a local relay
  candidate, and the harness returns empty `/ice`. After a call with “Forçar
  conexão via relay”, check Better Stack for the event on leaving the room and
  closing the tab.
- Two mobile phones (the glare case fixed in 92dcc05), Safari and Firefox.
- Real stereo sound: distinct L/R system-audio tones arriving separately (the
  harness generates them but does not record or compare channels).
- Packaged desktop app: `desktop/empacotar.mjs` copies all of `public/`, so the
  three new scripts are included unchanged. Check screen audio without Discord
  and the tray (share last screen and stop) on Windows with
  `desktop/teste/e2e/rodar.mjs`, which now reads `pessoas` to record sound.
- Old desktop package with new client and vice versa: the announcement only
  gained one field.
