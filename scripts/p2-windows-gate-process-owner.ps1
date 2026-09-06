[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Executable,

  [Parameter(Mandatory = $true)]
  [string]$ArgumentsBase64,

  [Parameter(Mandatory = $true)]
  [string]$WorkingDirectory,

  [Parameter(Mandatory = $true)]
  [int]$DeadlineMilliseconds,

  [Parameter(Mandatory = $true)]
  [int]$CleanupDeadlineMilliseconds,

  [Parameter(Mandatory = $true)]
  [string]$ReceiptPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function WriteExclusiveJson([string]$Path, [object]$Value) {
  $bytes = [Text.UTF8Encoding]::new($false).GetBytes("$($Value | ConvertTo-Json -Compress -Depth 5)`n")
  $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try {
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush($true)
  }
  finally {
    $stream.Dispose()
  }
}

function SignedExitCode([uint32]$Code) {
  return [BitConverter]::ToInt32([BitConverter]::GetBytes($Code), 0)
}

$receiptWritten = $false
try {
  if (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne [Runtime.InteropServices.Architecture]::X64) {
    throw 'requires Windows x64'
  }
  if ($DeadlineMilliseconds -lt 1 -or $CleanupDeadlineMilliseconds -lt 1 -or $CleanupDeadlineMilliseconds -gt 30000) {
    throw 'invalid process or cleanup deadline'
  }
  $exactExecutable = [IO.Path]::GetFullPath($Executable)
  $executableInfo = Get-Item -LiteralPath $exactExecutable -Force
  if ($executableInfo.PSIsContainer -or ($executableInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'executable is not a regular file'
  }
  $exactWorkingDirectory = [IO.Path]::GetFullPath($WorkingDirectory)
  $workingDirectoryInfo = Get-Item -LiteralPath $exactWorkingDirectory -Force
  if (-not $workingDirectoryInfo.PSIsContainer -or ($workingDirectoryInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'working directory is not a regular directory'
  }
  $exactReceiptPath = [IO.Path]::GetFullPath($ReceiptPath)
  $receiptParent = Get-Item -LiteralPath ([IO.Path]::GetDirectoryName($exactReceiptPath)) -Force
  if (-not $receiptParent.PSIsContainer -or ($receiptParent.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'receipt parent is not a regular directory'
  }
  $argumentJson = [Text.UTF8Encoding]::new($false, $true).GetString([Convert]::FromBase64String($ArgumentsBase64))
  $parsedArguments = ConvertFrom-Json -InputObject $argumentJson -NoEnumerate
  $arguments = if ($null -eq $parsedArguments) { @() } else { @($parsedArguments) }
  if ($arguments.Where({ $_ -isnot [string] }).Count -ne 0) { throw 'arguments must be strings' }

  Add-Type -Path (Join-Path $PSScriptRoot 'p2-windows-job-process-owner.cs')
  $result = [Sapilume.P2.WindowsCi.JobProcessOwner]::Run(
    $exactExecutable,
    [string[]]$arguments,
    $exactWorkingDirectory,
    $DeadlineMilliseconds,
    $CleanupDeadlineMilliseconds
  )
  if ($result.ActiveAfterCleanup -ne 0) { throw 'Job Object remained nonempty after cleanup' }
  $workloadStatus = if ($result.TimedOut) { 'TIMED_OUT' } elseif ($result.DirectExitCode -eq 0) { 'PASS' } else { 'FAIL' }
  $receipt = [ordered]@{
    schema = 'P2_GATE_PROCESS_RECEIPT_V1'
    ownerKind = 'WINDOWS_JOB_OBJECT'
    deadlineMilliseconds = $DeadlineMilliseconds
    cleanupDeadlineMilliseconds = $CleanupDeadlineMilliseconds
    directProcessId = [long]$result.DirectProcessId
    directExitCode = [long]$result.DirectExitCode
    timedOut = [bool]$result.TimedOut
    totalOwnedProcessCount = [long]$result.TotalOwnedProcessCount
    activeBeforeCleanup = [long]$result.ActiveBeforeCleanup
    activeAfterCleanup = [long]$result.ActiveAfterCleanup
    workloadStatus = $workloadStatus
    cleanupStatus = 'PASS'
  }
  WriteExclusiveJson $exactReceiptPath $receipt
  $receiptWritten = $true
  if ($result.TimedOut) {
    [Console]::Error.WriteLine('P2_GATE_COMMAND_TIMED_OUT_AFTER_JOB_CLEANUP')
    exit 124
  }
  exit (SignedExitCode $result.DirectExitCode)
}
catch {
  [Console]::Error.WriteLine("P2_WINDOWS_GATE_PROCESS_OWNER_FAILED: $($_.Exception.Message)")
  if (-not $receiptWritten) {
    try {
      WriteExclusiveJson $ReceiptPath ([ordered]@{
        schema = 'P2_GATE_PROCESS_FAILURE_RECEIPT_V1'
        ownerKind = 'WINDOWS_JOB_OBJECT'
        deadlineMilliseconds = $DeadlineMilliseconds
        cleanupDeadlineMilliseconds = $CleanupDeadlineMilliseconds
        workloadStatus = 'OWNER_FAILED'
        cleanupStatus = 'UNPROVEN'
        failure = $_.Exception.Message
      })
    }
    catch {
      [Console]::Error.WriteLine("P2_WINDOWS_GATE_PROCESS_FAILURE_RECEIPT_FAILED: $($_.Exception.Message)")
    }
  }
  exit 125
}
