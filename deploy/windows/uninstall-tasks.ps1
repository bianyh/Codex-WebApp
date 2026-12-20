[CmdletBinding()]
param(
  [switch]$KeepRunning,
  [string]$EnvironmentFile = (Join-Path $HOME ".config\codex-console\environment")
)

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "load-environment.ps1")
$cfg = Import-CodexConsoleEnvironment -EnvironmentFile $EnvironmentFile
foreach ($name in @("CodexConsoleWeb-$($cfg.Instance)", "CodexConsoleRuntime-$($cfg.Instance)")) {
  $task = Get-ScheduledTask -TaskName $name -TaskPath "\" -ErrorAction SilentlyContinue
  if ($task) {
    if (-not $KeepRunning) {
      Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue
    }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false
    Write-Output "Removed Scheduled Task: $name"
  } else {
    Write-Output "Scheduled Task not found: $name"
  }
}

if (-not $KeepRunning) {
  & (Join-Path $PSScriptRoot "stop-codex-console.ps1") -IncludeRuntime -EnvironmentFile $EnvironmentFile
}
