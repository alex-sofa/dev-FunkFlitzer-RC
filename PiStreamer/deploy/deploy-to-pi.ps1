# Copies PiStreamer to the Raspberry Pi and sets it up there.   powershell -File deploy\deploy-to-pi.ps1 [-NoSetup] [-Dir pistreamer]
# Settings come from PiStreamer\.env (PI_HOST, PI_USER, PI_SSH_KEY). The login is by SSH KEY only: this script never reads or uses PI_PASSWORD.
# It needs no sudo: the code goes to ~/pistreamer, the virtual environment is created there (deploy/setup-user.sh). The systemd service (deploy/install.sh,
# /opt/pistreamer) needs sudo and is run by hand on the Pi.   config.toml on the Pi is never overwritten.
param([switch]$NoSetup, [string]$Dir = 'pistreamer')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$cfg = @{}
Get-Content "$root\.env" | Where-Object { $_ -match '^\s*[A-Z_]+=' } | ForEach-Object { $k, $v = $_ -split '=', 2; $cfg[$k.Trim()] = $v.Trim() }
$key = $cfg['PI_SSH_KEY'] -replace '^~', $HOME
if (-not $key -or -not (Test-Path $key)) { throw "PI_SSH_KEY in .env must point to a private key file (see .env.example)" }
$target = "$($cfg['PI_USER'])@$($cfg['PI_HOST'])"
$opt = @('-i', $key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8')
$tar = Join-Path $env:TEMP 'pistreamer.tar'
tar --exclude=__pycache__ --exclude=.env --exclude=config.toml --exclude=venv -cf $tar -C $root .
scp @opt $tar "${target}:/tmp/pistreamer.tar"
ssh @opt $target "mkdir -p ~/$Dir && tar -xf /tmp/pistreamer.tar -C ~/$Dir && echo copied to ~/$Dir"
if (-not $NoSetup) { ssh @opt $target "cd ~/$Dir && bash deploy/setup-user.sh" }