// Packaging and update feeds (electron-builder + electron-updater), following
// t3code (desktop/docs/estudo-t3code-distribuicao.md). CI
// (.github/workflows/desktop-release.yml) runs `npm run dist` on each OS and
// publishes the release; builder never publishes by itself (--publish never).
//
// Channels: DISGALM_CANAL=nightly produces nightly*.yml (prerelease, version
// 0.5.0-nightly.20261002.42); otherwise stable with latest*.yml. The channel
// also enters the embedded app-update.yml as the installed app's default.
const nightly = process.env.DISGALM_CANAL === 'nightly'

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'ai.galm.disgalm',
  productName: 'Disgalm',
  artifactName: 'Disgalm-${version}-${os}-${arch}.${ext}',
  // build/icon.png (npm run icone) becomes .icns, .ico and AppImage icon.
  directories: { output: 'dist', buildResources: 'build' },
  // App only. UI comes from https://disgalm.galm.ai (main.js): omit public/.
  files: [
    'main.js', 'preload.js', 'captura.js', 'alvo.js', 'login.js', 'pipewire.js', 'bandeja.js',
    'atualizacao.js', 'saude.js', 'prioridade.js', 'reamostrar.js', 'marca.js', 'renderer/**', 'package.json', 'build/icon.png',
    { from: 'native/build/Release', to: 'native/build/Release', filter: ['loopback.node'] },
    'linux.js',
  ],
  // The .node cannot load from inside asar.
  asarUnpack: ['native/**/*.node'],
  // Build the N-API module first (npm run build:native on Windows and Mac).
  npmRebuild: false,
  publish: [{
    provider: 'github', owner: 'galm-dev', repo: 'disgalm.galm.ai',
    channel: nightly ? 'nightly' : 'latest',
    releaseType: nightly ? 'prerelease' : 'release',
  }],

  mac: {
    // Apple Silicon only: the group has no Intel Mac users; each extra
    // architecture costs about 2 min in CI.
    target: [{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }],
    category: 'public.app-category.social-networking',
    // Stable signing identity (CSC_LINK): Screen Recording permission and
    // Squirrel.Mac depend on the same designated requirement across versions.
    // CSC_NAME selects the identity (in CI, "Disgalm Release (GALM)").
    identity: process.env.CSC_NAME || undefined,
    hardenedRuntime: true,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    notarize: false,
    extendInfo: {
      NSMicrophoneUsageDescription: 'O Disgalm usa o microfone na chamada.',
      NSCameraUsageDescription: 'O Disgalm usa a câmera quando você liga o vídeo.',
      // Core Audio tap (native/loopback_mac.mm): screen audio without Discord.
      NSAudioCaptureUsageDescription: 'O Disgalm envia o áudio do sistema junto com a tela, sem o Discord.',
    },
  },
  dmg: { artifactName: 'Disgalm-${version}-mac-${arch}.${ext}' },

  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    artifactName: 'Disgalm-${version}-windows-${arch}-setup.${ext}',
  },

  linux: {
    target: [{ target: 'AppImage', arch: ['x64'] }],
    category: 'Network',
    synopsis: 'Compartilhamento de tela com áudio do sistema sem o Discord',
  },
}
