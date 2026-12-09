# Proof scenario: two tones playing simultaneously in different processes.
#   440 Hz  — played by a CHILD of a stand-in "Discord.exe" (a powershell.exe
#             copy with that name), to prove exclusion covers the tree rather
#             than only the process found by name.
#   1000 Hz — played by an ordinary powershell.exe.
# Then open the app in test mode, recording the track before and after WebRTC
# in teste\saida\<Nome>. Run in a desktop session (audio required).
#
#   .\teste\cenario.ps1 -Nome exclui          # exclude the stand-in Discord.exe
#   .\teste\cenario.ps1 -Nome controle -Excluir nada.exe   # exclude nothing
#   .\teste\cenario.ps1 -Nome depois -Depois       # stand-in opens while app captures
#   .\teste\cenario.ps1 -Nome real -SemSubstituto  # real Discord open
param(
  [string]$Nome = 'exclui',
  [string]$Excluir = 'Discord.exe',
  [int]$Segundos = 10,
  [switch]$SemSubstituto,
  [switch]$Depois
)
$ErrorActionPreference = 'Stop'
$desktop = Split-Path $PSScriptRoot
$tmp = Join-Path $env:TEMP 'disgalm-teste'
New-Item -ItemType Directory -Force $tmp | Out-Null

function Tom([double]$hz, [string]$arquivo) {
  $taxa = 48000; $n = $taxa * 5
  $fs = [IO.File]::Create($arquivo); $w = New-Object IO.BinaryWriter $fs
  $w.Write([Text.Encoding]::ASCII.GetBytes('RIFF')); $w.Write([int](36 + $n * 2))
  $w.Write([Text.Encoding]::ASCII.GetBytes('WAVEfmt ')); $w.Write([int]16); $w.Write([int16]1); $w.Write([int16]1)
  $w.Write([int]$taxa); $w.Write([int]($taxa * 2)); $w.Write([int16]2); $w.Write([int16]16)
  $w.Write([Text.Encoding]::ASCII.GetBytes('data')); $w.Write([int]($n * 2))
  for ($i = 0; $i -lt $n; $i++) { $w.Write([int16](8000 * [Math]::Sin(2 * [Math]::PI * $hz * $i / $taxa))) }
  $w.Close()
}
$t440 = Join-Path $tmp 'tom440.wav'; $t1000 = Join-Path $tmp 'tom1000.wav'
if (-not (Test-Path $t440)) { Tom 440 $t440 }
if (-not (Test-Path $t1000)) { Tom 1000 $t1000 }

$ps = (Get-Command powershell.exe).Source
$tocar = { param($f) "(New-Object Media.SoundPlayer '$f').PlayLooping(); Start-Sleep 600" }
$procs = @()
function Substituto {
  $falso = Join-Path $tmp 'Discord.exe'
  Copy-Item $ps $falso -Force
  # The stand-in plays nothing; its child does.
  $filho = "& '$ps' -NoProfile -Command `"$(& $tocar $t440)`""
  Start-Process $falso -ArgumentList '-NoProfile', '-Command', $filho -WindowStyle Hidden -PassThru
}
if (-not $SemSubstituto -and -not $Depois) { $procs += Substituto }
$procs += Start-Process $ps -ArgumentList '-NoProfile', '-Command', (& $tocar $t1000) -WindowStyle Hidden -PassThru
Start-Sleep 2

try {
  $saida = Join-Path $desktop "teste\saida\$Nome"
  Remove-Item -Recurse -Force $saida -ErrorAction SilentlyContinue
  $env:DISGALM_EXCLUIR = $Excluir
  $electron = Join-Path $desktop 'node_modules\electron\dist\electron.exe'
  # With -Depois capture starts without the stand-in (excluding the app itself)
  # and must switch target automatically; warmup covers the switch (up to 2 s).
  if ($Depois) { $env:DISGALM_TESTE_QUERY = 'aquecer=12' }
  $app = Start-Process $electron -ArgumentList "`"$desktop`"", "--teste=`"$saida`"" -PassThru
  if ($Depois) { Start-Sleep 8; $procs += Substituto }
  if (-not $app.WaitForExit(($Segundos + 60) * 1000)) { $app.Kill(); throw 'app did not finish' }
  "app exited with $($app.ExitCode); output in $saida"
} finally {
  # Stop player process trees (including the stand-in's child).
  foreach ($p in $procs) { & taskkill /T /F /PID $p.Id 2>&1 | Out-Null }
}
