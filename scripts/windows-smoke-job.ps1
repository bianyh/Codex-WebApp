param([Parameter(Mandatory)][string]$Node, [Parameter(Mandatory)][string]$EntryUrl)
$ErrorActionPreference = "Stop"

# A Job Object retains descendants even when an intermediate CLI launcher exits.
# Never enumerate or stop processes by executable name, path or user.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class SmokeJob {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateJobObject(SafeFileHandle job, uint code);
}
'@

$job = [SmokeJob]::CreateJobObject([IntPtr]::Zero, $null)
if ($job.IsInvalid) { throw "Could not create Windows smoke job" }
$worker = $null
try {
    # Node reads the entry point from stdin only after joining the job. This
    # closes the race between spawning the worker and its first CLI process.
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Node
    $start.Arguments = '--import tsx --input-type=module - --windows-smoke-worker "' + $EntryUrl + '"'
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $worker = [Diagnostics.Process]::Start($start)
    try {
        if (-not [SmokeJob]::AssignProcessToJobObject($job, $worker.Handle)) {
            throw "Could not isolate Windows smoke worker"
        }
        $worker.StandardInput.WriteLine('await import(process.argv[3]);')
    } finally {
        $worker.StandardInput.Close()
    }
    $worker.WaitForExit()
    $code = $worker.ExitCode
} finally {
    $stopped = [SmokeJob]::TerminateJobObject($job, 1)
    if ($worker) { $worker.Dispose() }
    $job.Dispose()
    if (-not $stopped) { throw "Could not stop Windows smoke job" }
}
exit $code
