[CmdletBinding()]
param(
  [switch]$StartNow,
  [string]$EnvironmentFile = (Join-Path $HOME ".config\codex-console\environment")
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "load-environment.ps1")

$EnvironmentFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EnvironmentFile)
$cfg = Import-CodexConsoleEnvironment -EnvironmentFile $EnvironmentFile
$startScript = (Resolve-Path (Join-Path $PSScriptRoot "start-codex-console.ps1")).Path
$pwshExe = (Get-Command powershell.exe -ErrorAction Stop).Source

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited

$runtimeArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`" -RuntimeOnly -Foreground -EnvironmentFile `"$EnvironmentFile`""
$webArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`" -WebOnly -Foreground -EnvironmentFile `"$EnvironmentFile`""

Register-ScheduledTask -TaskName "CodexConsoleRuntime-$($cfg.Instance)" `
  -Description "Codex WebApp persistent app-server runtime" `
  -Action (New-ScheduledTaskAction -Execute $pwshExe -Argument $runtimeArgs -WorkingDirectory $cfg.RepoRoot) `
  -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Register-ScheduledTask -TaskName "CodexConsoleWeb-$($cfg.Instance)" `
  -Description "Codex WebApp local mobile control plane" `
  -Action (New-ScheduledTaskAction -Execute $pwshExe -Argument $webArgs -WorkingDirectory $cfg.RepoRoot) `
  -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Write-Output "Registered user-level Scheduled Tasks: CodexConsoleRuntime-$($cfg.Instance), CodexConsoleWeb-$($cfg.Instance)"

if ($StartNow) {
  Start-ScheduledTask -TaskName "CodexConsoleRuntime-$($cfg.Instance)"
  Start-Sleep -Milliseconds 800
  Start-ScheduledTask -TaskName "CodexConsoleWeb-$($cfg.Instance)"
  Write-Output "Started both Scheduled Tasks. Check health at http://127.0.0.1:$($cfg.Port)/api/healthz"
}
