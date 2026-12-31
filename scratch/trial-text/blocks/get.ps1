& {
  $ErrorActionPreference = 'Stop'
  $f = 'kaoiro-trial.tar.gz'
  $u = 'https://github.com/sakuraiyuta/kaoiro/releases/download/' +
    'trial-v2026.12.30.2/' + $f
  mkdir ~\kaoiro-trial -Force > $null
  cd ~\kaoiro-trial
  $f, "$f.sha256" | ? { Test-Path $_ } | del
  curl.exe -sS --fail-early -fL -O $u -O "$u.sha256"
  if ($LASTEXITCODE) { throw 'NG' }
  if ((Get-FileHash $f).Hash -ne (-split (gc "$f.sha256"))[0]) { throw 'NG' }
  tar.exe -xzf $f
  if ($LASTEXITCODE) { throw 'NG' }
  'OK'
}
