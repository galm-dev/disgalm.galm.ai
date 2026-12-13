# Disgalm

Voice, video and screen-sharing rooms at https://disgalm.galm.ai. A Cloudflare
Worker serves assets and temporary TURN credentials; a Durable Object handles
WebSocket signaling per room. WebRTC media travels between participants or via TURN.

## Access

The browser uses the public `disgalm` client at https://auth.galm.ai with OAuth
authorization code + PKCE S256. The only registered redirect is
`https://disgalm.galm.ai/auth/callback`. There is no client secret. The access
token stays in tab memory. Code exchange and refresh go through the Worker
(`POST /auth/code`, `/auth/refresh`), which stores the rotating refresh token in
the `__Host-disgalm_refresh` cookie (HttpOnly, Secure, SameSite=Strict, 30 days)
and never exposes it to JavaScript. On reload, the app exchanges the cookie for
a new access token and skips login. Tabs serialize the exchange with Web Locks:
auth revokes the family if a used refresh token returns. "Sair da conta" in the
profile calls `POST /auth/logout`; the Worker revokes the family and clears the
cookie. The auth.galm.ai session itself (7 days) remains, so signing in again may
not prompt for login. Auth grants `disgalm:use` to every registered account,
including new registrations.

After login, the app joins the room in `?sala=`, the last room used in this
browser, or `galm`. Name and photo come from auth's `/userinfo`; without a name,
the part of the email before `@` is used. Clicking the profile at the bottom of
the sidebar changes the displayed name; the nickname is saved in the browser
and sent to other participants in the state announcement. The sidebar lists
rooms used in this browser and creates rooms; switching rooms or clicking
**Sair** does not reload the page or require another login.

Before responding to `/ice` or opening `/ws`, the Worker requires a valid ES256
JWT with auth's `iss`, `aud=disgalm`, `scope=disgalm:use` and an `amr` containing
`passkey`. The browser sends the WebSocket token in `Sec-WebSocket-Protocol`, not
the URL; the origin must also be Disgalm's. The Durable Object closes the socket
when the access token expires. The client renews its in-memory token and resumes
signaling beforehand without interrupting media. Removing the grant or disabling
the auth account stops new issuance; issued tokens last at most 10 minutes.

A GALM account holder already connected to a room can click **Convidar**. The
Worker creates a room-specific link valid for 24 hours and usable by multiple
people. The invitation is in the URL fragment, which the page removes on open.
The guest browser gets an HttpOnly, Secure, SameSite=Lax cookie valid until the
invitation expires. Guests need no login and cannot create invitations or enter
another room. At least one GALM member must be connected for them to join or
reconnect. The room limit remains four people total. Ending an invitation early
still requires removing its record from the room's Durable Object; the interface
has no revocation button.

Static files are public but do not grant room or TURN access without an account
or invitation.

## Microphone

Disgalm remembers microphone mute and deafen in the current browser or desktop
profile across rooms and restarts. With multiple tabs, the last audio change
sets both choices for the next launch. Deafen mutes the microphone and incoming
voices while keeping shared screen audio at its chosen volume. Turning voices
back on restores the previous microphone choice. Opening the microphone while
deafened clears both settings. The camera always starts off.

Under **Ajustes**, microphone noise suppression has four modes: RNNoise (the
default), DeepFilterNet, browser filtering or off. The choice is saved in the
browser and applies immediately, even during a call, because the outgoing track
is replaced without renegotiation. In both neural modes the browser handles only
echo and gain, and voice passes through an AudioWorklet before reaching peers.
RNNoise (`public/rnnoise-worklet.js`) is lightweight and adds 10 ms.
DeepFilterNet3 (`public/deepfilter-worklet.js`) removes much more noise, including
keyboard and clicks, but adds 40 ms and downloads a 12 MB WASM on first use.
Binaries, sources and licenses are in `public/vendor/`. If the chosen filter
fails to load, the call uses the browser filter and records why in diagnostics.

**Testar microfone** records without a time limit and plays only after the person
stops speaking. With a neural filter it records the same segment before and after
filtering. Recordings stay in tab memory and are discarded on the next recording.
Outside a room, the test opens the microphone only while recording.

## Multiple screens

With no screen shared, **Tela** shares directly. Otherwise it shows the count
and opens a menu: **Adicionar tela** opens the picker again, and each screen has
its own **Parar** with its type (monitor, window or tab) for identification. Only
one screen carries system audio; on others it would play twice. Viewers choose
which screen to see on stage per person. All screens go to all peers and share
the screen bitrate ceiling. Recapture replaces only the first. Older clients see
only the first one or two.

## Capture, people and transport

The client still has no bundler: `index.html` loads classic scripts in order.
`public/fontes.js` stores what the tab publishes as logical sources (`mic`,
`camera`, `tela-video`, `tela-audio`) with id, owner and generation. A screen's
video and audio share a screen id; recapture increments generation without
changing the id. `public/transporte.js` describes the transport contract, and
`public/transporte-mesh.js` implements it with one `RTCPeerConnection` per
person: creation, perfect negotiation, stereo Opus, `telemetria` channel and
removal. `index.html` handles capture, signaling, people (the `pessoas` map,
separate from connection map `pares`) and diagnostics. State announcements carry
the source catalog in `fontes`; older clients ignore it. See the regression
guide in `tests/transporte.md`.

## Cloudflare SFU (trial, phase 1)

`public/transporte-cloudflare.js` implements the same contract over
[Cloudflare Realtime SFU](https://developers.cloudflare.com/realtime/sfu/): one
connection per client, each source published once, and single-layer subscriptions
to the room catalog. The browser never calls the SFU API. It requests one of
`sessao`, `publicar`, `assinar`, `renegociar`, `fechar` or `encerrar` from the
Worker (`POST /sfu?sala=…`); `worker/src/sfu.js` calls the API with the App
Secret after checking:

- GALM member by bearer or guest by cookie, as with `/ice`;
- a live room connection with that id and the key sent in its welcome (the
  Durable Object keeps only the hash), with the same `sub` or a still-valid
  invitation, within token and connection expiry;
- session ownership, that mids being closed belong to that session, and that
  the subscription target is in the catalog and published by someone present.

The client neither sends nor receives another person's `sessionId` or `trackName`.
The catalog, sessions and room version live in Durable Object storage and survive
hibernation. The object has no new timer; ping still receives an automatic reply.

The welcome states the mode: `modo: 'sfu'` with `sfu: { chave, versao, fontes }`,
or `modo: 'mesh'`. Whoever opens an empty room chooses the call mode. SFU starts
only if the room is in `SFU_SALAS`, app secrets exist, the client sends
`cap=sfu1` and the budget permits it. Old clients stay in mesh. If a call is
already using SFU, an old client cannot join: it receives a welcome with one
fictional "person" named "Recarregue o Disgalm" and a close reason `substituída`,
which stops retries. A client from before 01/10 without `aba` receives `cheia`.
If an old client opened the room, the entire call stays in mesh. The limit remains 4.

SFU telemetry contains no name, email, token, key or IP: `sfu_sessao_criada`,
`sfu_sessao_fechada`, `sfu_publicou`, `sfu_assinou`, `sfu_api_erro` and
`sfu_recusado` from the Worker; `sfu_conexao`, `sfu_erro` and `sfu_bytes` (bytes
per source, sent and received) from the browser.

### Trial setup

1. In the Cloudflare dashboard, **Realtime → Serverless SFU**
   (<https://dash.cloudflare.com/?to=/:account/realtime/sfu>), create an app
   for Disgalm, for example `disgalm-ensaio`. Keep the **App ID** and **App Secret**.
2. In `worker/`, store both as secrets (the terminal prompts for the value and
   it does not enter shell history):

   ```sh
   npx wrangler secret put SFU_APP_ID
   npx wrangler secret put SFU_APP_SECRET
   ```

   With the value in the vault (see "Secrets" below), use
   `fleet secret publish segredos.json --var SFU_APP_SECRET`.

   They can also go in `local/turn.env` and be published with `./secrets.sh`.
3. Choose a room for the trial, for example `ensaio-sfu`, and put its name in
   `SFU_SALAS` in `worker/wrangler.toml`. Use lowercase, as in the URL, and
   separate multiple rooms with commas: `SFU_SALAS = "ensaio-sfu"`. Deploy the Worker.
4. To turn it off, set `SFU_SALAS = ""` and deploy. All rooms return to mesh
   on the next call. Removing the secrets has the same effect.

See `tests/sfu.md` for the real trial procedure.

## Realtime allowance budget

Cloudflare SFU and TURN share 1,000 GB of monthly egress, and Cloudflare has no
spending cap. Our guard in `worker/src/orcamento.js` uses one account-wide
`Orcamento` Durable Object to store the latest usage snapshot and reservations
for authorized usage not yet reflected in measurements.

- **Protected usage** = measured TURN + TURN reservations since measurement +
  SFU (the greater of measured usage and monthly authorized subscription
  ceilings) + SFU reservations until the next measurement + 10 GB margin.
- **90%**: the gateway denies new SFU publications and subscriptions; a trial
  room opening then uses mesh with the warning "SFU indisponível: limite
  gratuito próximo; compartilhamento continua direto".
- **98%**: `/ice` stops issuing Cloudflare TURN (STUN and home coturn, if any,
  remain), with the warning "Relay indisponível: cota gratuita reservada".
- **No valid measurement** (snapshot missing, incomplete, from another month or
  over 75 min old): deny both. Before denying, the object attempts an on-demand
  collection at most once per 5 min.
- **5 min TURN credential**, with `customIdentifier` `disgalm` or `disgalm-sfu`
  (relay to SFU is not charged again). The client fetches `/ice` one minute
  before expiry, updates connection configuration and restarts ICE for relay
  peers. On expiry Cloudflare stops charging and drops the allocation.

Hourly cron collects GraphQL Analytics measurements: TURN from the documented
`callsTurnUsageAdaptiveGroups` dataset
(<https://developers.cloudflare.com/realtime/turn/analytics/>); SFU from
`callsUsageAdaptiveGroups`, present in the GraphQL schema but undocumented.
SFU usage therefore never falls below the monthly gateway-authorized ceiling;
if the query fails, that ceiling alone applies (`sfu_uso_falhou`).

Events: `orcamento_snapshot`, `orcamento_snapshot_vencido`,
`rota_cota_bloqueio` (consecutive identical denials become one line),
`sfu_uso_falhou`, and browser events `ice_renovado`, `ice_renovacao_falhou`
and `aviso_cota`. None contains names, email, tokens, credentials or IPs.

**Unmeasured mode** (currently in use when `CF_ANALYTICS_TOKEN` is unset).
Without `CF_ACCOUNT_ID` or `CF_ANALYTICS_TOKEN`, cron does nothing and the
budget does not query analytics:

- Cloudflare TURN is not blocked, as before the budget, but still uses and
  renews the 5 min credential;
- SFU counts only monthly gateway authorizations (each subscription's ceiling
  × time open), stored in the object and reset at UTC month rollover. At 90% it
  denies publish and subscribe, as in measured mode. An expired snapshot blocks nothing;
- `orcamento_modo` goes to Better Stack once daily (on the first request) and
  on mode changes, with `sfu_estimado_gb_mes` and `uso_protegido_pct`.

With both secrets stored, the same code returns to measured mode without a
change or migration.

## Diagnostics

Per-participant video statistics (resolution, bitrate, limitation) appear only
with **Ajustes → Mostrar estatísticas de vídeo nos participantes** enabled.

Every browser sends events about its own connections to `POST /telemetria` every
10 s and on exit: ICE servers, candidate types, ICE and connection states,
selected path, candidate pairs on failure, received tracks and classification,
quality transitions, camera and negotiation errors. The Worker requires a GALM
member or room guest and the app's origin. It limits each batch to 100 events and
64 KiB and adds room, role and `sub`. Worker logs (Cloudflare TURN and room
entry/exit) follow the same path. On entry, each existing peer carries
`mesmoIpPublico`: the Durable Object compares salted `CF-Connecting-IP` hashes
and never logs the IP. Events contain no name, email, IP, SDP or credential;
peers appear by connection id.

Everything goes to the Worker's `console.log`. With `BETTERSTACK_TOKEN` and
`BETTERSTACK_HOST` secrets it also goes to Better Stack. The Workers free plan
has no Logpush, so the Worker sends it itself.

To investigate a screen that becomes less smooth over time, filter the room in
the Disgalm source and order by time. `ciclo_tela` marks start, end and recapture.
Each new share gets another `stream`; recapture preserves the stream and
increments `geracao`. These fields connect sender to receivers. The sender's
`idadeMs` counts from the start of that generation.

Every 10 s, `captura_tela` compares consecutive frames from the original track
for 1.5 s at a reduced 96 × 54 resolution. It sends only counts. Divide
`mudancas` by duration in seconds to estimate visible changes per second. Small
details may disappear at reduced resolution. Check `comparacoes` and
`quadrosObservados` before interpreting zero changes. A client without frame
access records `observacao=indisponivel`.

`envio_tela` with the same sender `janela` includes source and encoder counters,
bitrate, limitation and network estimate for each destination. `cargaConcorrente`
sums RTP payload kbps for audio and other videos on the same transport.
`filaEnvioMsPorPacote` is the local mean send delay for screen packets sent in
the window; if none were sent, the mean is absent. Compare these measures with
the encoder target and peer bandwidth estimate. `recepcao_tela` includes decode,
drops, loss, jitter and freezes. The receiver samples on its own clock. Match by
stream, generation and time. RTP totals allow deltas between windows of one SSRC.

Hourly (cron `10 * * * *`), the Worker queries Cloudflare TURN usage and sends
`turn_uso`: `egress_bytes_periodo` and `ingress_bytes_periodo` for the previous
full hour, and `egress_bytes_mes`, `ingress_bytes_mes`, `egress_gb_mes` and
`cota_pct` for the current UTC month. Only egress is billed, and the free 1,000 GB
per month is shared with SFU. Query failures produce `turn_uso_falhou`. Data comes
from the [GraphQL Analytics API](https://developers.cloudflare.com/realtime/turn/analytics/)
dataset `callsTurnUsageAdaptiveGroups` and covers the entire account, not only
Disgalm's TURN key. The billing month may differ from the UTC calendar month.

## Workflow

- **`master` is production.** Develop on a branch (or worktree in `.worktrees/`),
  merge into `master` and deploy from `master`. No other branch publishes.
- `npm test` runs all tests (web, Worker and desktop).
- **A push to `master` deploys.** The CI `deploy` job runs `scripts/deploy.sh`
  after tests: it deploys the Worker and UI and checks production serves the
  commit's `index.html`. It refuses if production serves content outside
  `master` history and skips if another push is ahead. No one deploys from their
  own machine; `npm run deploy` only explains this.
- **Desktop app:** `cd desktop && npm ci && npm start` runs with the local UI in
  `public/`. Releases come from CI (`desktop/README.md`): nightly is automatic
  with a new `master` commit; stable is manual.

## Operation

```sh
npm test
(cd worker && npm run check)   # Wrangler dry run
git push origin master         # CI deploys
```

The Worker uses existing TURN secrets (`CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN`,
with optional coturn). The SFU trial uses `SFU_APP_ID`, `SFU_APP_SECRET` and the
`SFU_SALAS` list in `wrangler.toml`. The `turn_uso` event and measured budget
require two more secrets. Without them the budget uses unmeasured mode (see Budget).

- `CF_ACCOUNT_ID`: the Account ID of the account holding the TURN key (shown on
  the account home page in the Cloudflare dashboard).
- `CF_ANALYTICS_TOKEN`: an account API token (My Profile → API Tokens → Create
  Token → Custom token) with **Account → Account Analytics → Read** permission,
  restricted to that account. `CF_TURN_API_TOKEN` cannot be used: it is the TURN
  key token and only generates credentials.

```sh
cd worker
./wrangler.sh secret put CF_ACCOUNT_ID
./wrangler.sh secret put CF_ANALYTICS_TOKEN
# the next push to master also deploys the cron
```

GALM login adds no secret to Disgalm. Client and grant configuration lives in auth.

## Secrets

`segredos.json` lists this repository's production secrets: each Bitwarden Secrets
Manager reference (project `galm-producao`) and the destination for its value.
The file contains no values. `fleet secret` operates on the operator host, with dependencies
installed in the `publicacao.worker.cwd` checkout:

```sh
fleet secret publish segredos.json --var NOME --dry-run   # show destination; do not read or write the value
fleet secret publish segredos.json --var NOME             # write the secret to Worker `disgalm`
fleet secret materialize segredos.json                    # recreate local copies in ~/.config (mode 600)
```

`publish` to a `worker:` destination immediately creates a new production Worker
version: run it only with publication authorized. Without `--var`, the command
refuses while any variable lacks a reference.

- **Without references**, these enter the vault only on first rotation or capture: `SFU_APP_ID`, `SFU_APP_SECRET`, `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN`, `TURN_USER`, `TURN_PASS`, `BETTERSTACK_TOKEN`.
- **Outside the manifest**: GitHub Actions' `CLOUDFLARE_API_TOKEN`, `CSC_LINK` and `CSC_KEY_PASSWORD` (deploy and desktop signing), and configuration values `TURN_HOST`, `TURN_PORT`, `TURN_REALM` and `BETTERSTACK_HOST`.

No Disgalm secret has a readable copy on the operator host; the `SFU_*` and certificate copies are on the source host. To put a value in the vault without rotating it, declare it without a reference and capture it with `fleet secret wait <arquivo> --var NOME --host <source-host> --bw --vault-only --manifest segredos.json`. Until then, `worker/secrets.sh` and `wrangler secret put` remain available.
