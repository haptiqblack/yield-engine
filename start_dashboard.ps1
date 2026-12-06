$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

$Candidates = @(
    "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe",
    "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
    "C:\Program Files\Python313\python.exe",
    "C:\Program Files\Python312\python.exe"
)

$PyExe = $null
foreach ($c in $Candidates) {
    if (Test-Path $c) {
        $PyExe = $c
        break
    }
}

if (-not $PyExe) {
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -notlike "*WindowsApps*") {
        $PyExe = $cmd.Source
    }
}

if (-not $PyExe) {
    Write-Error "Python 3.12+ not found. Please install Python 3.13 or add it to PATH."
    exit 1
}

$HostBind = if ($env:HOST) { $env:HOST } else { "127.0.0.1" }
$PortBind = if ($env:PORT) { $env:PORT } else { "8420" }
$Url = "http://${HostBind}:${PortBind}"

Write-Host "Starting Yield Engine using $PyExe ..."
Start-Job -ScriptBlock {
    param($u)
    Start-Sleep -Seconds 2
    Start-Process $u
} -ArgumentList $Url | Out-Null

& $PyExe "$ScriptDir\app.py"
