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
  $procs = @(Get-CodexConsoleProcesses -Config $cfg -Role $Role)
  if ($procs.Count -eq 0) {
    Write-Output "codex-console $Role is not running."
  } else {
    foreach ($p in $procs) {
      Write-Output "Stopping codex-console $Role (PID: $($p.ProcessId))..."
      & "$env:SystemRoot\System32\taskkill.exe" /PID $p.ProcessId /T /F | Out-Null
      if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue)) {
        throw "Failed to stop codex-console $Role"
      }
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
