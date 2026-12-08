# Real Cloudflare SFU trial (phase 1)

Phase 1 puts Cloudflare Realtime SFU behind the same transport contract as mesh
(`public/transporte-cloudflare.js`), with gateway `worker/src/sfu.js`. SFU starts
only in `SFU_SALAS` rooms with `SFU_APP_ID` and `SFU_APP_SECRET` secrets. The
README explains how to create the app and list. Everything else remains mesh,
with up to four people.

## Automated

`node --test tests/*.test.js`:

- `tests/sfu-gateway.test.js`: authorization on every operation (connection
  key, `sub`, expired invitation, deadline, departed person, another person's
  id); foreign sessions and mids rejected without an API call; subscriptions
  only from the catalog; catalog and sessions after object recreation
  (hibernation); cleanup on exit and new call; API failure without secrets in
  logs; and the Worker's `/sfu` route.
- `tests/transporte-cloudflare.test.js`: adapter against the real gateway and a
  simulated SFU API. Covers 2–4 clients with one publication per source, 20
  publish/replace/stop cycles, simultaneous camera and screen without concurrent
  mutation, late entry, subscription retry, API failure, forced relay and bytes
  per source.
- `tests/reconexao.test.js`: welcome selects transport and the client sends `cap=sfu1`.

None of these exercise the real SFU, real SDP or media.

## Local trial with the real app (`tests/e2e/sfu.mjs`)

Run the procedure in headless Chromium with fake media against real Sala and
Orcamento in local `wrangler dev` (`tests/e2e/sfu/`) and the real SFU app. The
fake screen is an animated canvas; system audio is 440 Hz on the left only and
660 Hz on the right only. The receiver measures each channel's spectrum. Budget
receives a zero snapshot because local analytics is unavailable.

```sh
umask 077
{ grep -E '^SFU_APP_(ID|SECRET)=' ~/.config/disgalm/sfu.env; echo SFU_SALAS=ensaio-sfu-local; } \
  > tests/e2e/sfu/.dev.vars          # ignored by Git; remove afterward
node worker/node_modules/wrangler/bin/wrangler.js dev -c tests/e2e/sfu/wrangler.toml \
  --ip 127.0.0.1 --port 8788 --persist-to /tmp/disgalm-sfu-persist &
SFU_ENV=~/.config/disgalm/sfu.env PLAYWRIGHT_CORE=/path/to/node_modules \
  node tests/e2e/sfu.mjs ensaio-sfu-local
rm tests/e2e/sfu/.dev.vars; rm -rf /tmp/disgalm-sfu-persist
```

Run on 02/10/2026 between 18:44 and 19:10 Brasília time on Mac (headless
Chromium 1243), over 11 rounds. The first three found defects fixed in `84ec53d`.
Final-round results:

| Procedure item | Result |
|---|---|
| 1–2. 2 → 4 clients, one connection each, one publication per source | passed: A publishes mic, screen (video and audio) and camera once with four in the room |
| 3. camera and screen simultaneously | passed, without concurrent session mutation |
| 4. publish, stop and replace camera 20 times | passed: 20 of 20 cycles seen remotely, active transceivers = published + subscribed. An `inactive` transceiver without media sometimes remains (section repeated by SFU in its offer), but does not grow with cycles |
| 5. recapture screen 20 times | passed: screen remains live, no new publication |
| 6. late entry | passed: both later joiners receive screen, camera, voice and audio |
| 7. stereo with L/R tones | passed: 51–86 dB separation in both channels, as in mesh. Before `84ec53d` it arrived mono in mesh and SFU |
| 8–9. Windows and Linux with system audio | cannot test headless |
| 10. forced relay | not tested: local trial has no TURN credential |
| 11. UDP blocked | cannot test headless |
| 12–13. departure and new call | passed: no session retained an active track in the SFU API |
| 14. room outside list | passed: mesh without SFU |
| 15–16. old client | not run in e2e (covered by `tests/sfu-gateway.test.js`) |
| O4 (local). budget above 90% | passed: trial room opens in mesh and both joiners see the warning |

Intermittent: in 4 of 11 rounds, a client's first SFU connection stayed in
`connecting`. Since `84ec53d` the client rebuilds the session after 10 s and
the round receives everything, but logs `sfu_erro` with `sem_conexao`. The
cause was not found; inspect in a real-network trial.

## Before the trial

- Create the app, store both secrets and add a trial-only room to `SFU_SALAS`
  (example: `ensaio-sfu`), with the Worker deployed.
- Open Better Stack on the Disgalm source, filtering `sala:ensaio-sfu`.
- Open `chrome://webrtc-internals` (or Firefox `about:webrtc`) on at least one client.
- On each client, check the page log for `transporte: sfu`.

## Procedure

| # | Step | Expected |
|---|---|---|
| 1 | A joins the trial room, then B | welcome with `modo: 'sfu'`; one SFU `RTCPeerConnection` per client; `sfu_sessao_criada` for each; A and B hear each other |
| 2 | C and D join | one connection each; A still publishes once per source (no repeated `sfu_publicou`); A's webrtc-internals upload does not grow with C and D |
| 3 | A shares screen with audio and enables camera simultaneously | B, C and D see screen and camera thumbnail, hear screen audio separately from voice; A's screen volume in B changes only screen audio; no `sfu_erro` status 409 |
| 4 | A publishes, stops and replaces (recaptures) camera 20 times | no frozen frames in B, C or D at the end; active transceivers return to the initial count in webrtc-internals; `sfu_publicou` and `sfu_sessao_fechada`/closures match cycles; no `sfu_api_erro` |
| 5 | A recaptures screen 20 times | screen remains visible to others without renegotiation (`replaceTrack`); no new SFU publication |
| 6 | E joins late (after D leaves, within the limit of four) | E receives screen, camera, voice and audio already live |
| 7 | Stereo: A plays left-only 440 Hz and right-only 660 Hz in system audio with mic on | record B's screen `<audio>` and verify separated channels (440 Hz only L, 660 Hz only R, as in `desktop/teste/analisar.py`); voice arrives in another element; screen and audio stay synchronized without perceptible drift |
| 8 | Windows desktop app: share screen with system audio (WASAPI, without Discord) | others hear system audio without Discord or Disgalm echo |
| 9 | Linux desktop app: system audio via PipeWire | same |
| 10 | One client with "Forçar conexão via relay" | SFU path is relay in webrtc-internals; bidirectional media; `sfu_conexao` `connected` |
| 11 | One client with UDP blocked (firewall) | connects via TURN/TCP or TLS; record time to media |
| 12 | A closes the tab | `sfu_sessao_fechada` with reason `saiu`; A's sources disappear for others without frozen frames; no A `<audio>` remains |
| 13 | Everyone leaves; someone rejoins | new call, empty catalog; leftovers force-closed (`motivo: chamada_nova`) |
| 14 | Room outside list (e.g. `galm`) with the same new client | welcome with `modo: 'mesh'`, no `transporte` log, normal mesh (see `tests/transporte.md`) |
| 15 | Old desktop app (without `cap=sfu1`) joins a trial room already using SFU | receives `cheia` and shows "Sala cheia"; no reconnect loop; `sfu_recusado` with `op: 'entrar'` |
| 16 | Old desktop app opens an empty trial room, then a new client joins | both use mesh |

After the trial, check Better Stack:

- `sfu_bytes` per source (publisher send, subscriber receive), to estimate trial usage;
- no event contains name, email, token, key or IP;
- every `sfu_api_erro` and `sfu_recusado` is explained.

Phase 1 acceptance: one publication per source without multiplying by person,
screen audio separate from voice and in stereo, and correct reconciliation after
stop, replacement and exit. If stereo or compatibility fails, compare the same
procedure with LiveKit before continuing (plan section 6).

## What this phase does not do

- Adaptive routing, simulcast and per-subscription diagnostics (phases 2 and 4).
  Per-participant video stats remain empty in SFU: there is no per-person
  connection and no peer-to-peer `telemetria` channel.
- Long reconnection (phase 3). If the SFU connection fails, the client opens a
  new session and republishes and resubscribes. A disconnected person expected
  to return retains catalog sources until return, ghost removal or call end.
- `substituir` replaces the track without notifying the catalog: its `geracao`
  remains that of the publication.

## Budget

Automated (`tests/orcamento.test.js`, plus budget cases in
`tests/sfu-gateway.test.js`, `tests/transporte*.test.js` and
`tests/reconexao.test.js`): 90% and 98% thresholds with margin; growing and
closed reservations; TURN reservation pruned when measured; missing, incomplete
or expired snapshots; on-demand collection with 5 min wait; month rollover;
SFU estimate without the dataset; separation of TURN labeled `disgalm-sfu`;
cron storing the snapshot; `/ice` denial reason in a header; `/sfu` denying
publish and subscribe without calling the API; credential renewal (mesh restarts
ICE only on relay; SFU rebuilds the session); and one warning per room.

In a real environment with real quota:

| # | Step | Expected |
|---|---|---|
| O1 | First hour after deployment | hourly `orcamento_snapshot`, `completo: true`; `sfu_fonte: 'graphql'` if the SFU dataset responds, otherwise `sfu_uso_falhou` and `estimativa` |
| O2 | Call with "Forçar conexão via relay" for 15 min | `ice_renovado` roughly every 4 min with `reiniciados: 1`; media stays up through renewal; no `turn_cloudflare_falhou` |
| O3 | Same call without forced relay | `ice_renovado` with `reiniciados: 0` |
| O4 | Temporarily remove `CF_ANALYTICS_TOKEN` in a test environment | `/ice` with `x-disgalm-relay: negado;snapshot_*`, one relay warning, `rota_cota_bloqueio` with snapshot `motivo`; trial room opens in mesh with SFU warning |
| O5 | Compare Cloudflare dashboard (Realtime → usage) against `orcamento_snapshot` | TURN + SFU matches the dashboard, excluding TURN labeled `disgalm-sfu` |

### Unmeasured mode

Without `CF_ACCOUNT_ID`/`CF_ANALYTICS_TOKEN`, TURN is not blocked and SFU stops
at 90% of its own subscription total, reset
at UTC month start. Tests are in `tests/orcamento.test.js` (TURN allowed without
snapshot, SFU stopping at 90%, object recreation, month rollover, daily event
and return to measured mode when secrets appear) and `tests/sfu-gateway.test.js`.
In practice our system places no ceiling on Cloudflare TURN; only SFU usage
authorized by the gateway counts toward this total.

## What remains before enabling outside the trial list

Already available: account budget, reservations, 90%/98% blocking, and 5 min
TURN credentials with renewal. Before any room outside `SFU_SALAS` uses SFU:

1. Confirm SFU measurement against the dashboard (O5). `callsUsageAdaptiveGroups`
   is undocumented; until then SFU uses subscription ceilings when greater.
2. Actively close subscriptions near the limit. Today above 90% the gateway only
   denies new ones; existing ones continue until closed or someone leaves. The
   90%–98% margin covers this for four people, but not more.
3. Calibrate `TAXA_TURN` (50 Mbps per credential) and type ceilings with
   `relay_bytes` and `sfu_bytes` from real calls.
4. Trial month rollover (21:00 Brasília on the last day) with real quota.
