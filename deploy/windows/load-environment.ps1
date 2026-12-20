# Shared helper for Windows deployment scripts.
# Loads machine-local KEY=VALUE pairs from ~/.config/codex-console/environment
# without echoing secrets or storing machine paths inside the repository.

function Import-CodexConsoleEnvironment {
  param(
    [string]$EnvironmentFile = (Join-Path $HOME ".config\codex-console\environment")
  )

  if (Test-Path -LiteralPath $EnvironmentFile) {
    foreach ($rawLine in Get-Content -LiteralPath $EnvironmentFile -Encoding UTF8) {
      $line = $rawLine.Trim()
      if (-not $line -or $line.StartsWith("#")) { continue }
      $eq = $line.IndexOf("=")
      if ($eq -lt 1) { continue }
      $key = $line.Substring(0, $eq).Trim()
      if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { continue }
      $val = $line.Substring($eq + 1).Trim()
      if (
        ($val.Length -ge 2 -and $val.StartsWith('"') -and $val.EndsWith('"')) -or
        ($val.Length -ge 2 -and $val.StartsWith("'") -and $val.EndsWith("'"))
      ) {
        $val = $val.Substring(1, $val.Length - 2)
      }
      [System.Environment]::SetEnvironmentVariable($key, $val, "Process")
    }
  }

  $repoRoot = if ($env:CODEX_CONSOLE_RELEASE_DIR) {
    $env:CODEX_CONSOLE_RELEASE_DIR
  } elseif ($env:CODEX_CONSOLE_REPO) {
    $env:CODEX_CONSOLE_REPO
  } else {
    (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
  }

  $dataDir = if ($env:CODEX_CONSOLE_DATA_DIR) {
    $env:CODEX_CONSOLE_DATA_DIR
  } else {
    Join-Path $HOME ".local\state\codex-console"
  }

  $runtimeDir = if ($env:CODEX_CONSOLE_RUNTIME_DIR) {
    $env:CODEX_CONSOLE_RUNTIME_DIR
  } else {
    Join-Path $dataDir "runtime"
  }

  $repoRoot = (Resolve-Path -LiteralPath $repoRoot).ProviderPath
  $dataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dataDir)
  $runtimeDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($runtimeDir)
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $hash = [Security.Cryptography.SHA256]::Create()
  try {
    $identity = ($sid, $repoRoot, $dataDir, $runtimeDir) -join [char]0
    $digest = $hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity.ToLowerInvariant()))
    $instance = [BitConverter]::ToString($digest, 0, 12).Replace("-", "")
  } finally {
    $hash.Dispose()
  }

  [System.Environment]::SetEnvironmentVariable("CODEX_CONSOLE_DATA_DIR", $dataDir, "Process")
  [System.Environment]::SetEnvironmentVariable("CODEX_CONSOLE_RUNTIME_DIR", $runtimeDir, "Process")
  if (-not $env:NODE_ENV) {
    [System.Environment]::SetEnvironmentVariable("NODE_ENV", "production", "Process")
  }
  if (-not $env:CODEX_CWD) {
    [System.Environment]::SetEnvironmentVariable("CODEX_CWD", $repoRoot, "Process")
  }

  $nodeExe = if ($env:CODEX_NODE) { $env:CODEX_NODE } else { "node" }
  $resolvedNode = (Get-Command $nodeExe -ErrorAction Stop).Source

  return [pscustomobject]@{
    Instance   = $instance
    OwnerSid   = $sid
    RepoRoot   = $repoRoot
    DataDir    = $dataDir
    RuntimeDir = $runtimeDir
    LogDir     = Join-Path $dataDir "logs"
    NodeExe    = $resolvedNode
    Host       = if ($env:CODEX_CONSOLE_HOST) { $env:CODEX_CONSOLE_HOST } else { "127.0.0.1" }
    Port       = if ($env:CODEX_CONSOLE_PORT) { $env:CODEX_CONSOLE_PORT } else { "8787" }
  }
}

function Get-CodexConsoleProcess {
  param(
    [Parameter(Mandatory)]$Config,
    [Parameter(Mandatory)][ValidateSet("runtime", "web")][string]$Role
  )
  # Check only the process started by this installation. Windows may reuse
  # a PID after a crash. A live PID alone is never enough to stop a process.
  $record = Join-Path $Config.LogDir "$Role.process.json"
  if (-not (Test-Path -LiteralPath $record)) { return }
  $saved = Get-Content -Raw -LiteralPath $record | ConvertFrom-Json
  $proc = Get-Process -Id ([int]$saved.ProcessId) -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.StartTime.ToFileTimeUtc().ToString() -ne $saved.StartTime) { return }
  if ($saved.Instance -ne $Config.Instance -or $saved.Role -ne $Role) {
    throw "The $Role process belongs to another installation using this data directory."
  }
  $details = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.Id)"
  if (-not $details) { return }
  $owner = Invoke-CimMethod -InputObject $details -MethodName GetOwnerSid
  if ($owner.Sid -ne $Config.OwnerSid) { throw "Unexpected owner for $Role process." }
  $marker = "--codex-console-instance=$($Config.Instance)-$Role"
  if (-not $details.CommandLine.Contains($marker)) { throw "Unexpected command for $Role process." }
  return $proc
}
