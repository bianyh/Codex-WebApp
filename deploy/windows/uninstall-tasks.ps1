[CmdletBinding()]
param(
  [switch]$KeepRunning
)

$ErrorActionPreference = "Stop"

foreach ($name in @("CodexConsoleWeb", "CodexConsoleRuntime")) {
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($task) {
    if (-not $KeepRunning) {
      Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    }
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    Write-Output "Removed Scheduled Task: $name"
  } else {
    Write-Output "Scheduled Task not found: $name"
  }
}

if (-not $KeepRunning) {
  & (Join-Path $PSScriptRoot "stop-codex-console.ps1") -IncludeRuntime
}
