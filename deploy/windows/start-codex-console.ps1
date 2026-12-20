[CmdletBinding()]
param(
  [switch]$RuntimeOnly,
  [switch]$WebOnly,
  [switch]$Foreground,
  [string]$EnvironmentFile = (Join-Path $HOME ".config\codex-console\environment")
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "load-environment.ps1")

if ($Foreground -and -not ($WebOnly -or $RuntimeOnly)) {
  throw "Foreground mode requires -WebOnly or -RuntimeOnly."
}
if ($RuntimeOnly -and $WebOnly) {
  throw "Cannot combine -RuntimeOnly and -WebOnly."
}

$cfg = Import-CodexConsoleEnvironment -EnvironmentFile $EnvironmentFile
New-Item -ItemType Directory -Force -Path $cfg.LogDir | Out-Null
New-Item -ItemType Directory -Force -Path $cfg.RuntimeDir | Out-Null

$runtimeEntry = Join-Path $cfg.RepoRoot "apps\daemon\dist\runtime.js"
$webEntry = Join-Path $cfg.RepoRoot "apps\daemon\dist\index.js"

if (-not $WebOnly -and -not (Test-Path -LiteralPath $runtimeEntry)) {
  throw "Missing built runtime artifact: $runtimeEntry. Run 'npm run build' first."
}
if (-not $RuntimeOnly -and -not (Test-Path -LiteralPath $webEntry)) {
  throw "Missing built web daemon artifact: $webEntry. Run 'npm run build' first."
}

function Start-RoleProcess {
  param(
    [Parameter(Mandatory)][ValidateSet("runtime", "web")][string]$Role,
    [Parameter(Mandatory)][string]$EntryPath
  )

  $marker = "--codex-console-instance=$($cfg.Instance)-$Role"
  $existing = Get-CodexConsoleProcess -Config $cfg -Role $Role
  if ($existing) {
    Write-Output "codex-console $Role is already running (PID: $($existing.Id))."
    return
  }

  $outLog = Join-Path $cfg.LogDir "$Role.out.log"
  $errLog = Join-Path $cfg.LogDir "$Role.err.log"
  $proc = Start-Process `
    -FilePath $cfg.NodeExe `
    -ArgumentList @(('"{0}"' -f $EntryPath), $marker) `
    -WorkingDirectory $cfg.RepoRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog `
    -PassThru

  $record = Join-Path $cfg.LogDir "$Role.process.json"
  $metadata = @{
    ProcessId = $proc.Id
    StartTime = $proc.StartTime.ToFileTimeUtc().ToString()
    Instance  = $cfg.Instance
    Role      = $Role
  }
  $metadata | ConvertTo-Json -Compress | Set-Content -LiteralPath $record -Encoding ASCII
  Write-Output "Started codex-console $Role (PID: $($proc.Id)). Logs: $outLog"
  if ($Foreground) {
    $proc.WaitForExit()
    exit $proc.ExitCode
  }
}

if (-not $WebOnly) {
  Start-RoleProcess -Role "runtime" -EntryPath $runtimeEntry
  if (-not $RuntimeOnly) {
    Start-Sleep -Milliseconds 600
  }
}

if (-not $RuntimeOnly) {
  Start-RoleProcess -Role "web" -EntryPath $webEntry
  Write-Output "Health endpoint: http://127.0.0.1:$($cfg.Port)/api/healthz"
}
