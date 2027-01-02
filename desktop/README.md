# Disgalm desktop

Disgalm's Electron shell. It shares the screen with system audio **without
Discord**, so viewers do not hear their own voices back. A browser cannot do
this: `getDisplayMedia` captures the entire system.

- The UI is the same as the web. The window opens `https://disgalm.galm.ai`
  with production login, `/ice` and `/ws`. Installed builds use the published
  UI; in development (`npm start`), static files come from this checkout's
  `../public` to test branch UI without publishing. `DISGALM_UI_LOCAL=1` or `=0`
  forces either choice.
- `native/loopback.cpp` is an N-API module capturing via **WASAPI process
  loopback** (`ActivateAudioInterfaceAsync` with
  `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`), delivering stereo
  float32 at 48 kHz in ~10 ms packets.
- On Mac, `native/loopback_mac.mm` does the same using a **Core Audio process
  tap** (global `CATapDescription` excluding processes, macOS 14.2+). The
  exclusion list (Disgalm and Discord trees, `objetosParaExcluir` in `alvo.js`)
  is rebuilt every second. `reamostrar.js` resamples PCM to 48 kHz when system
  output runs at another rate.
- On Linux, `pipewire.js` creates a null sink and connects every output except
  Disgalm and Discord.
- Capture runs in a dedicated utility process (`captura.js`), with the WASAPI
  thread in MMCSS "Pro Audio". PCM travels directly by `MessagePort` to an
  AudioWorklet (`renderer/pcm-worklet.js`). A `MediaStreamAudioDestinationNode`
  converts it into the `MediaStreamTrack` used for sharing instead of
  `getDisplayMedia` audio.
- The worklet queue starts at 80 ms. Reading adjusts its step by up to ±0.3%
  (linear interpolation) to compensate for WASAPI and AudioContext clock drift.
  If it still runs dry, the target rises 20 ms at a time, up to 160.
- In **Ajustes**, **"Compartilhar áudio do sistema (sem o Discord)"** appears
  only in the app and defaults on. If native capture fails, the app falls back
  to full system audio and logs why. The web is unchanged.

## Build and run (Windows 11)

Prerequisites: Node 22+, Python 3 and Visual Studio 2022 Build Tools with
"Desenvolvimento para desktop com C++".

```powershell
cd desktop
npm install
node node_modules\electron\install.js   # if npm skipped the Electron download
npm run build:native
npm start                                # or: npx electron . "<link de convite>"
```

The first time, Windows Firewall prompts about Electron. Allowing it enables
incoming WebRTC connections; otherwise outgoing connections and TURN still work.

## Tray

Closing the window does not exit the app: it stays in the room with a tray icon
(menu bar on Mac). A red dot indicates an open microphone and a green badge a
shared screen. The menu offers "Compartilhar a última…", "Parar de compartilhar",
"Silenciar/Ativar microfone", "Abrir Disgalm" and "Sair". The last source
chosen in the picker is stored in `ultima-tela.json` in app data. Screens are
found by id, windows by title; if the source is gone, the picker opens. On Linux
Wayland the KDE portal chooses, so the menu opens its picker.

## Releases and automatic updates

CI (`.github/workflows/desktop-release.yml`) packages with electron-builder
(`electron-builder.config.cjs`) and publishes releases at
[galm-dev/disgalm.galm.ai](https://github.com/galm-dev/disgalm.galm.ai/releases).
It follows the t3code model (`docs/estudo-t3code-distribuicao.md`).

| Channel | When released | Version | Feed |
|---|---|---|---|
| Nightly | Scheduled hourly, only with a new `master` commit and 6 h since the last release. Also available by manual dispatch. | `0.5.0-nightly.AAAAMMDD.N` (prerelease) | `nightly*.yml` |
| Stable | Manual dispatch with `canal=stable`, rebuilding the last nightly commit, or a pushed `v<version>` tag | `0.5.0` | `latest*.yml` |

- **Release a stable:** bump `version` in `desktop/package.json`, wait for a
  nightly with that code and run the workflow with `canal=stable`.
- **Packages:** Mac DMG and ZIP, Apple Silicon only (ZIP is used for updates),
  Windows NSIS x64 and Linux AppImage x64, plus `SHA256SUMS`.
- **Signing:** required on Mac (secrets `CSC_LINK`, the base64 `.p12`, and
  `CSC_KEY_PASSWORD`). Without it the job fails: Screen Recording permission and
  Squirrel.Mac updates depend on the same signature across versions. Windows is
  still unsigned and SmartScreen warns.
- **Updates** (`atualizacao.js`, electron-updater): check 15 s after opening and
  every 30 min, download in the background and install on exit or immediately
  via "Reiniciar e atualizar" in the tray. Never restart automatically during a
  call. The tray selects Stable or Nightly, defaulting from the installed version.
  On channel change only the first check may downgrade. On Linux only AppImage updates.
- **Crash-loop rollback** (`saude.js`): a version is healthy after 60 s with the
  window loaded and no renderer crash. A new version opened more than three times
  without becoming healthy triggers download and installation of the last healthy
  release and is blocked from updating again. Exiting via menu before 60 s is not
  a failure. Electron crashes before `main.js` runs are not covered.
- **Interface:** installed builds load the published UI at disgalm.galm.ai;
  only development uses `../public`. `DISGALM_UI_LOCAL=1` or `0` forces either.

## Test package (Windows, Mac, Linux)

Without a distribution tool, `node empacotar.mjs` run on each system after
`npm install` copies Electron, places the app in `resources/app` and UI in
`resources/public`. Output is `dist/Disgalm-<sistema>-<arch>` (directory and
`.zip`/`.tar.gz`). There is no installer or distribution signature; the Mac
bundle is re-signed ad hoc.

- **Windows:** first run `npm run build:native`. Open `Disgalm.exe`. System audio
  excludes Discord (WASAPI process loopback).
- **Mac:** to use on the same Mac, run `./instalar-mac.sh`. It packages, signs
  with a stable identity (Keychain "Apple Development" or a local certificate
  created on first use), installs to `~/Applications/Disgalm.app` and opens it.
  Screen Recording permission is tied to the signature: with `empacotar.mjs`'s
  ad hoc signature, each new package leaves the enabled permission attached to
  an app that no longer exists. The script resets permission (`tccutil reset`)
  only when the signature changes. Screen audio comes from a Core Audio tap
  (macOS 14.2+) capturing system audio except Discord and Disgalm itself. macOS
  requests System Audio permission on first capture. Launching from another app's
  terminal (e.g. T3 Code) makes macOS request permission in that app's name; the
  script uses `open`.
- **Linux:** `./disgalm`. System audio comes from the PipeWire monitor, as on
  the web (`loopback.sh` and selection in Ajustes).
- To open an invitation or room, pass the link as an argument:
  `Disgalm.exe "<link>"`, `open -a Disgalm.app --args "<link>"` or
  `./disgalm "<link>"`.
- The UI is frozen in the package (the branch UI at packaging time).

## Proof

`teste\cenario.ps1` plays two tones simultaneously: 440 Hz in a **child** of a
stand-in `Discord.exe` (copy of `powershell.exe`) and 1000 Hz in an ordinary
process. It then opens the app in test mode, sends screen and native audio
through a local `RTCPeerConnection` pair, and records the track before
(`local.wav`) and after WebRTC (`recebida.wav`). Run it in a desktop session.

```powershell
.\teste\cenario.ps1 -Nome exclui                      # exclude the stand-in
.\teste\cenario.ps1 -Nome controle -Excluir nada.exe  # exclude nothing
.\teste\cenario.ps1 -Nome depois -Depois              # stand-in starts midway
python teste\analisar.py teste\saida\exclui\recebida.wav
```

### End to end in a room

`teste\e2e\rodar.mjs` starts a local room with `wrangler dev`. Signaling is
production `Sala` (`worker/src`) and the UI is `public/`; only GALM login is
replaced by a fixed member (`teste/e2e/sala.js`, which must never be published).
The Electron app joins and shares its screen. Edge joins as a second member via
CDP and records received screen audio, first without Discord, then full system
audio (as on the web). `--soak=N` keeps native sharing active for N minutes and
counts underruns and CPU.

```powershell
cd ..\worker; npm install; cd ..\desktop
node teste\e2e\rodar.mjs --soak=10
python teste\analisar.py teste\saida\e2e\nativo.wav teste\saida\e2e\controle.wav
```

With `DISGALM_TESTE_INCLUIR=1`, the test also records `incluido.wav`, containing
only the excluded tree. This proves real Discord was playing when its audio is
not a tone.

Result on a Windows 11 26200 VM, track after WebRTC, residual level excluding
the tones:

| Scenario | 440 Hz | 1000 Hz | Residual |
|---|---|---|---|
| Stand-in excluded | −89 to −104 dBFS | −12.3 | ~−45 (Opus noise) |
| Control, no exclusion | −12.2 | −12.2 | — |
| Real Discord playing video, excluded | — | −12.3 | −54 |
| Real Discord playing video, not excluded | — | −12.4 | −19 |

Discord alone, recorded separately (`incluido.wav`), was at −17.8 dBFS.

In the local room (`rodar.mjs`), with real Discord playing video, Edge received:

| Sharer's mode | 1000 Hz | Residual (Discord) |
|---|---|---|
| Without Discord (native) | −12.3 dBFS | −45 (Opus noise) |
| Entire system (`getDisplayMedia`, as on the web) | −31 | −21 |

Chromium's full-system path delivered the tone 18 dB lower than native. The
reason was not investigated.

In a 10 min soak without Discord: no lost packets. The worklet queue ran dry
twice in the first 90 s and settled at 120 ms; it did not run dry again in
8.5 min. Electron's main process used 6.8% CPU in the VM.

## How Discord is found

Exclusion applies to **one** PID tree. Discord runs several processes: main,
GPU, renderer, network, crashpad and `AudioService`, all children of the main
`Discord.exe`. Its parent is `Update.exe`, which has already exited. The target
is therefore the **root** `Discord.exe` whose parent is not `Discord.exe`. If
the parent PID was reused by a process newer than the child, it does not count
as parent. With multiple roots, select the one with most descendants (`alvo.js`,
tested in `tests/desktop-alvo.test.js`). The app checks every 2 s and reopens
capture when the root changes (Discord opened, closed or restarted to update).
Without Discord open, it excludes Disgalm itself so audio played by the app does
not echo back to viewers.

## Known limitations

- **Windows 10 build 20348+** (effectively Windows 11), tested on 26200. On
  earlier builds activation fails and the app uses full system audio.
- WASAPI excludes only **one** tree per capture. Excluding Discord alone sent
  audio played by Disgalm (viewers' voices) back into the share. Capture is
  inverted: one INCLUDE per program with an audio session on the default output,
  except Disgalm and Discord (`planejarInclusoes` in `alvo.js`), mixed in
  `captura.js`. The list refreshes every second: a newly playing program may
  lose up to ~1 s. System sounds (the session without PID) are excluded. With
  the app playing 700 Hz through speakers, capture measured −85 dBFS at 700 Hz
  versus −12.3 at 1000 Hz.
- A program that launched Discord or Disgalm (a browser opening an invite, for
  example) contains them in its tree, so its own audio session is not captured:
  losing that sound is preferred over leaking Discord or echoing Disgalm. Its
  other child processes are captured separately. Covered by unit tests only, not
  measured on real Windows.
- Discord, PTB and Canary (`Discord.exe`, `DiscordPTB.exe`, `DiscordCanary.exe`)
  are searched together, but if open simultaneously only the largest tree is
  excluded (`DISGALM_EXCLUIR` changes the list).
- Changing target causes a short interruption of tens of milliseconds while
  capture reopens. Disabling output (`Disable-PnpDevice` on the endpoint) for
  3 s during capture caused no interruption in the VM, so the error and 1 s
  reopen path was never exercised for real.
- Native path latency: 20 ms WASAPI buffer, ~10 ms packets and 80–160 ms worklet
  queue. The measured WebRTC jitter buffer was ~31 ms. In the VM the queue still
  runs dry two or three times in the first minutes (~10 ms cuts) until the target
  settles. Packets up to 64 ms late were measured with capture in either main or
  utility process, suggesting VM virtual audio. Real hardware was not measured.
- If the capture process crashes, the track goes silent and the page logs the
  error. It does not resume that track automatically; share again.
- The test `RTCPeerConnection` pair uses default Opus (mono). The real room
  forces stereo at 128 kbps (`opusEstereo` in `public/transporte-mesh.js`), and
  the native track is stereo.
- Local UI depends on intercepting `https://disgalm.galm.ai` in Electron. Since
  the handler receives requests without `Origin`, the app restores it on POSTs
  to its own origin. When the UI is published, `DISGALM_UI_LOCAL=0` avoids this.

## Out of scope (notes)

- **Linux:** PipeWire can create a capture sink connected only to output nodes
  outside Discord (filter by `application.process.binary`). In practice this is
  a per-app version of `loopback.sh`.
- Installer, signing, auto-update, native GALM login and noise suppression were
  not touched.
