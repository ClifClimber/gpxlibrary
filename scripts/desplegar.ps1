<#
.SYNOPSIS
  Despliega esta copia de trabajo en Docker Desktop sin perder datos.
.DESCRIPTION
  1. Arranca Docker Desktop si está cerrado y revisa .env.
  2. Copia la base de datos en data\backups\deploy (pg_dump; se conservan las 5 últimas).
  3. Construye la imagen; la que estaba en uso queda como gpxlibrary-app:previa.
  4. Arranca y comprueba la web, el worker y que no falte ninguna ruta.
  5. Si algo falla, vuelve a la imagen anterior. La base de datos no se restaura nunca sola.
  Nunca borra volúmenes. Funciona en Windows PowerShell 5.1 y en PowerShell 7.
.PARAMETER Actualizar
  Trae antes lo último de origin/main (solo avance rápido).
.PARAMETER Comprobar
  Solo muestra qué hay en marcha y qué se desplegaría.
.PARAMETER Volver
  Vuelve a la imagen anterior.
.PARAMETER Primera
  Primera instalación, sin datos: configura también el almacén de GPX (necesita Node).
.PARAMETER Forzar
  Despliega aunque haya trabajos en marcha.
.EXAMPLE
  .\scripts\desplegar.ps1 -Actualizar
#>
[CmdletBinding()]
param([switch]$Actualizar, [switch]$Comprobar, [switch]$Volver, [switch]$Primera, [switch]$Forzar)

# Compatibility with Windows PowerShell 5.1: this file is UTF-8 with BOM, native arguments never contain
# double quotes (5.1 drops them) and binary output never goes through a pipe (5.1 re-encodes it).
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }

$Root = Split-Path -Parent $PSScriptRoot
$Backups = Join-Path (Join-Path (Join-Path $Root 'data') 'backups') 'deploy'
$KeepBackups = 5
$Image = 'gpxlibrary-app:local'; $Previous = 'gpxlibrary-app:previa'; $InUse = 'gpxlibrary-app:en-uso'
$App = 'gpxlibrary-app'; $Db = 'gpxlibrary-db'

function Write-Step([string]$Text) { Write-Host "`n-- $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "OK  $Text" -ForegroundColor Green }
function Write-Notice([string]$Text) { Write-Host "AVISO  $Text" -ForegroundColor Yellow }

# Runs a program and returns its output as text. -Try: $null instead of an error. -Show: output goes to the console.
function Invoke-Native([string]$File, [string[]]$Arguments, [switch]$Try, [switch]$Show) {
  $ErrorActionPreference = 'Continue'   # in 5.1 anything on stderr would stop the script otherwise
  $name = "$([IO.Path]::GetFileNameWithoutExtension($File)) $(($Arguments | Select-Object -First 3) -join ' ')"
  if ($Show) {
    & $File @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0 -and -not $Try) { throw "$name ha fallado (código $LASTEXITCODE)" }
    return
  }
  $out = & $File @Arguments 2>&1
  $code = $LASTEXITCODE
  $text = (@($out | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] }) -join "`n").Trim()
  if ($code -eq 0) { return $text }
  if ($Try) { return $null }
  throw "${name}: $((@($out | ForEach-Object { "$_" }) -join "`n").Trim())"
}
function Invoke-Docker([string[]]$Arguments, [switch]$Try, [switch]$Show) { Invoke-Native $script:Docker $Arguments -Try:$Try -Show:$Show }

function Find-Docker {
  if ($env:DOCKER_BIN -and (Test-Path $env:DOCKER_BIN)) { return $env:DOCKER_BIN }
  foreach ($base in @($env:ProgramFiles, $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs' }))) {
    if (-not $base) { continue }
    foreach ($dir in 'Docker\Docker', 'DockerDesktop') {
      $exe = Join-Path $base "$dir\resources\bin\docker.exe"
      if (Test-Path $exe) { return $exe }
    }
  }
  $cmd = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  throw 'No encuentro Docker. Instala Docker Desktop.'
}

function Start-Docker {
  # `docker info` can exit 0 with the engine stopped; `version` for the server cannot
  $probe = @('version', '--format', '{{.Server.Version}}')
  if (Invoke-Docker $probe -Try) { return }
  $exe = Join-Path (Split-Path (Split-Path (Split-Path $script:Docker))) 'Docker Desktop.exe'
  if (-not (Test-Path $exe)) { throw 'Docker no responde. Arranca Docker Desktop y vuelve a intentarlo.' }
  Write-Host 'Arrancando Docker Desktop...'
  Start-Process $exe
  foreach ($i in 1..60) {
    Start-Sleep -Seconds 3
    if (Invoke-Docker $probe -Try) { return }
  }
  throw 'Docker Desktop no ha respondido en 3 minutos.'
}

function Test-EnvFile {
  $file = Join-Path $Root '.env'
  if (-not (Test-Path $file)) { throw 'Falta .env. Copia .env.example a .env y ajusta PG_PASSWORD y DATABASE_URL.' }
  $lines = Get-Content $file -Encoding UTF8
  $keys = @('PG_PASSWORD', 'DATABASE_URL')
  # On a first installation storage-setup.js writes the store keys
  if (-not $Primera) { $keys += 'GARAGE_RPC_SECRET', 'GARAGE_ADMIN_TOKEN', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY' }
  $missing = @($keys | Where-Object { $k = $_; -not ($lines | Where-Object { $_ -match "^\s*$k\s*=\s*\S" }) })
  if ($missing.Count) { throw "Faltan valores en .env: $($missing -join ', ')" }
}

function Get-LocalVersion { (Get-Content (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version }
function Get-AppVersion { Invoke-Docker @('exec', $App, 'node', '-p', "require('./package.json').version") -Try }
function Get-ImageId([string]$Ref) { Invoke-Docker @('image', 'inspect', '-f', '{{.Id}}', $Ref) -Try }
function Get-AppImage { Invoke-Docker @('inspect', '-f', '{{.Image}}', $App) -Try }

function Show-Git {
  if (-not (Get-Command git -ErrorAction SilentlyContinue) -or -not (Invoke-Native git @('rev-parse', '--git-dir') -Try)) {
    if ($Actualizar) { throw 'Para -Actualizar hace falta git.' }
    return
  }
  if ($null -eq (Invoke-Native git @('fetch', '-q', 'origin', 'main') -Try)) {
    if ($Actualizar) { throw 'No se ha podido consultar GitHub.' }
    Write-Notice 'No se ha podido consultar GitHub'
  }
  if ($Actualizar -and -not $Comprobar) { Invoke-Native git @('merge', '--ff-only', 'origin/main') -Show }
  $branch = Invoke-Native git @('branch', '--show-current') -Try
  if (-not $branch) { $branch = 'sin rama' }
  Write-Host "Código: v$(Get-LocalVersion), $(Invoke-Native git @('log', '-1', '--format=%h %s')) ($branch)"
  if (Invoke-Native git @('status', '--porcelain')) { Write-Notice 'Hay cambios sin commit: también se despliegan' }
  $behind = [int](Invoke-Native git @('rev-list', '--count', 'HEAD..origin/main') -Try)
  if ($behind) { Write-Notice "Faltan $behind commits de origin/main (-Actualizar los trae)" }
}

# The container knows its own user and database, so nothing depends on how .env is quoted
function Initialize-Db {
  $script:PgUser = Invoke-Docker @('exec', $Db, 'printenv', 'POSTGRES_USER')
  $script:PgDb = Invoke-Docker @('exec', $Db, 'printenv', 'POSTGRES_DB')
}
function Invoke-Sql([string]$Sql) { Invoke-Docker @('exec', $Db, 'psql', '-U', $script:PgUser, '-d', $script:PgDb, '-Atc', $Sql) }
function Test-Table([string]$Name) { (Invoke-Sql "SELECT to_regclass('public.$Name') IS NOT NULL") -eq 't' }
# -1: the database has no tables yet
function Get-RouteCount { if (Test-Table 'tracks') { [int](Invoke-Sql 'SELECT count(*) FROM tracks') } else { -1 } }

function New-Backup {
  New-Item -ItemType Directory -Force $Backups | Out-Null
  $file = Join-Path $Backups "antes-de-desplegar-$(Get-Date -Format 'yyyy-MM-dd-HH-mm-ss').dump"
  $inside = '/tmp/gpxlibrary-deploy.dump'
  try {
    Invoke-Docker @('exec', $Db, 'pg_dump', '-U', $script:PgUser, '-d', $script:PgDb, '-Fc', '-f', $inside) | Out-Null
    Invoke-Docker @('exec', $Db, 'pg_restore', '--list', $inside) | Out-Null   # readable from start to end of its index
    Invoke-Docker @('cp', "${Db}:$inside", "$file.partial") | Out-Null
    $size = [long](Invoke-Docker @('exec', $Db, 'stat', '-c', '%s', $inside))
    if ((Get-Item "$file.partial").Length -ne $size) { throw 'La copia de la base de datos ha quedado incompleta.' }
    Move-Item "$file.partial" $file
  } finally {
    Invoke-Docker @('exec', $Db, 'rm', '-f', $inside) -Try | Out-Null
    if (Test-Path "$file.partial") { Remove-Item "$file.partial" }
  }
  Write-Ok ('{0} ({1:N1} MB)' -f $file, ($size / 1MB))
  # Only the dumps this script makes are pruned
  Get-ChildItem $Backups -Filter 'antes-de-desplegar-*.dump' | Sort-Object Name -Descending |
    Select-Object -Skip $KeepBackups | Remove-Item
  return $file
}

function Test-Health([string]$Url) {
  try {
    $req = [Net.WebRequest]::Create("$Url/api/health")
    $req.Proxy = $null; $req.Timeout = 4000
    $res = $req.GetResponse(); $code = [int]$res.StatusCode; $res.Close()
    return $code -eq 200
  } catch { return $false }
}
function Get-ContainerState([string]$Id) { (Invoke-Docker @('inspect', '-f', '{{.State.Status}} {{.RestartCount}}', $Id)) -split ' ' }

function Start-Containers { Invoke-Docker @('compose', 'up', '-d', '--no-build') -Show }

# Healthy over HTTP, worker running and no routes lost
function Test-Deployment([int]$Routes) {
  $workers = @((Invoke-Docker @('compose', 'ps', '-aq', 'worker')) -split '\s+' | Where-Object { $_ })
  if (-not $workers.Count) { throw 'El worker no está en marcha' }
  # Restarts are compared with this first reading: a container that was not recreated may carry old ones
  $before = @{}
  foreach ($id in @($App) + $workers) { $before[$id] = [int](Get-ContainerState $id)[1] }
  $ok = $false; $url = $null
  foreach ($i in 1..60) {
    $port = Invoke-Docker @('compose', 'port', 'app', '8080') -Try
    if ($port) { $url = "http://$port"; $ok = Test-Health $url }
    if ($ok) { break }
    Start-Sleep -Seconds 2
  }
  if (-not $ok) { throw 'La aplicación no responde en /api/health' }
  Start-Sleep -Seconds 8   # a worker that crashes at startup keeps restarting meanwhile
  foreach ($id in $before.Keys) {
    $status, $restarts = Get-ContainerState $id
    if ($status -ne 'running' -or [int]$restarts -gt $before[$id]) {
      $who = if ($id -eq $App) { 'La aplicación' } else { 'El worker' }
      throw "$who se reinicia o está parado ($status)"
    }
  }
  $now = Get-RouteCount
  if ($now -lt $Routes) { throw "Había $Routes rutas y ahora hay $now" }
  Write-Ok "v$(Get-AppVersion) en $($url -replace '127\.0\.0\.1', 'localhost') con $now rutas"
}

function Restore-Image([string]$Id, [int]$Routes) {
  Invoke-Docker @('tag', $Id, $Image) | Out-Null
  Start-Containers
  Test-Deployment $Routes
}

function Start-Db {
  Invoke-Docker @('compose', 'up', '-d', '--no-recreate', '--wait', 'db') | Out-Null
  Initialize-Db
}

function Show-Status {
  Show-Git
  $version = Get-AppVersion
  Write-Host "En marcha: $(if ($version) { "v$version" } else { 'la aplicación no está arrancada' })"
  if ((Invoke-Docker @('inspect', '-f', '{{.State.Status}}', $Db) -Try) -eq 'running') {
    Initialize-Db
    $n = Get-RouteCount
    Write-Host "Rutas en la base de datos: $(if ($n -ge 0) { $n } else { 'ninguna (base vacía)' })"
  }
  Write-Host "Imagen anterior para volver atrás: $(if (Get-ImageId $Previous) { 'sí' } else { 'no' })"
  Invoke-Docker @('compose', 'ps', '-a') -Show
}

function Undo-Deployment {
  $prev = Get-ImageId $Previous
  if (-not $prev) { throw "No hay imagen anterior ($Previous)" }
  if ((Get-AppImage) -eq $prev) { Write-Host 'La imagen anterior ya es la que está en marcha.'; return }
  Write-Step 'Volviendo a la imagen anterior'
  Start-Db
  Restore-Image $prev (Get-RouteCount)
}

function Start-Deployment {
  Show-Git
  Start-Db
  $routes = Get-RouteCount
  if ($routes -lt 0 -and -not $Primera) {
    throw 'La base de datos está vacía. Si es la primera instalación, usa -Primera; si no, revisa los volúmenes de Docker antes de seguir.'
  }
  if ($routes -ge 0 -and -not $Forzar -and (Test-Table 'jobs')) {
    $n = [int](Invoke-Sql "SELECT count(*) FROM jobs WHERE status IN ('running','cancelling')")
    if ($n) { throw "Trabajos en marcha: $n. Espera a que acaben (Admin > Trabajos) o usa -Forzar." }
  }

  $dump = $null
  if ($routes -ge 0) {
    Write-Step "Copia de la base de datos ($routes rutas)"
    $dump = New-Backup
  } else {
    Write-Step 'Almacén de GPX'
    Invoke-Native node @((Join-Path $PSScriptRoot 'storage-setup.js')) -Show
  }

  Write-Step 'Construyendo la imagen'
  # The image in use gets a tag before the build takes over `local`
  $old = Get-AppImage
  if ($old) { Invoke-Docker @('tag', $old, $InUse) | Out-Null }
  # Without attestations the same code gives the same image id, so `previa` is only replaced by a real change
  $attest = $env:BUILDX_NO_DEFAULT_ATTESTATIONS
  try {
    $env:BUILDX_NO_DEFAULT_ATTESTATIONS = '1'
    Invoke-Docker @('compose', 'build', 'app') -Show
  } finally { $env:BUILDX_NO_DEFAULT_ATTESTATIONS = $attest }
  $new = Get-ImageId $Image

  Write-Step 'Arrancando'
  try {
    Start-Containers
    Test-Deployment $routes
  } catch {
    Write-Host "ERROR  $($_.Exception.Message)" -ForegroundColor Red
    Invoke-Docker @('compose', 'logs', '--tail', '40', 'app', 'worker') -Show -Try
    if (-not $old -or $old -eq $new) { throw 'El despliegue ha fallado y no hay otra imagen a la que volver.' }
    Write-Step 'Volviendo a la versión que había'
    Restore-Image $old $routes
    throw "El despliegue ha fallado; sigue en marcha la versión que había.$(if ($dump) { " Copia previa: $dump" })"
  }
  if ($old -and $old -ne $new) { Invoke-Docker @('tag', $old, $Previous) | Out-Null }
  if ($old) { Invoke-Docker @('rmi', $InUse) -Try | Out-Null }
  Write-Host ''
  Write-Ok 'Despliegue terminado'
}

$exit = 0
$path = $env:PATH
Push-Location $Root
try {
  Write-Step 'Comprobaciones'
  $script:Docker = Find-Docker
  # The credential helpers live next to docker.exe
  $env:PATH = (Split-Path $script:Docker) + [IO.Path]::PathSeparator + $env:PATH
  Start-Docker
  Test-EnvFile
  if ($Comprobar) { Show-Status } elseif ($Volver) { Undo-Deployment } else { Start-Deployment }
} catch {
  Write-Host "`nERROR  $($_.Exception.Message)" -ForegroundColor Red
  $exit = 1
} finally {
  Pop-Location
  $env:PATH = $path
}
exit $exit
