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
  $taskName = "CodexConsole$Role-$($cfg.Instance)"
  $task = Get-ScheduledTask -TaskName $taskName -TaskPath "\" -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq "Running") { Stop-ScheduledTask -InputObject $task }
  $proc = Get-CodexConsoleProcess -Config $cfg -Role $Role
  if ($proc -and -not $proc.HasExited) {
    Write-Output "Stopping codex-console $Role (PID: $($proc.Id))..."
    & "$env:SystemRoot\System32\taskkill.exe" /PID $proc.Id /T /F | Out-Null
    if (-not $proc.WaitForExit(5000)) { throw "Failed to stop codex-console $Role" }
  } else {
    Write-Output "codex-console $Role is not running."
  }
  Remove-Item -LiteralPath (Join-Path $cfg.LogDir "$Role.process.json") -Force -ErrorAction SilentlyContinue
}

Stop-RoleProcesses -Role "web"
if ($IncludeRuntime) {
  Stop-RoleProcesses -Role "runtime"
} else {
  Write-Output "Runtime left running so active Codex turns are not interrupted. Pass -IncludeRuntime to stop it too."
}
