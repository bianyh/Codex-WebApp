[CmdletBinding()]
param(
  [switch]$IncludeRuntime,
  [string]$EnvironmentFile = (Join-Path $HOME ".config\codex-console\environment")
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "load-environment.ps1")

$cfg = Import-CodexConsoleEnvironment -EnvironmentFile $EnvironmentFile

function Stop-RoleProcesses {
  param(
    [Parameter(Mandatory)][ValidateSet("runtime", "web")][string]$Role
  )
  $procs = Get-CodexConsoleProcesses -Role $Role
  if ($procs.Count -eq 0) {
    Write-Output "codex-console $Role is not running."
  } else {
    foreach ($p in $procs) {
      Write-Output "Stopping codex-console $Role (PID: $($p.ProcessId))..."
      & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null
    }
  }
  $pidFile = Join-Path $cfg.LogDir "$Role.pid"
  if (Test-Path -LiteralPath $pidFile) {
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  }
}

Stop-RoleProcesses -Role "web"
if ($IncludeRuntime) {
  Stop-RoleProcesses -Role "runtime"
} else {
  Write-Output "Runtime left running so active Codex turns are not interrupted. Pass -IncludeRuntime to stop it too."
}
