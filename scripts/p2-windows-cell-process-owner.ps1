[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Suite,

  [Parameter(Mandatory = $true)]
  [ValidateSet('install', 'preflight', 'browser', 'agent', 'suite')]
  [string]$Stage,

  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[a-f0-9]{40}$')]
  [string]$Commit,

  [Parameter(Mandatory = $true)]
  [int]$DeadlineMilliseconds,

  [int]$CleanupDeadlineMilliseconds = 30000,

  [Parameter(Mandatory = $true)]
  [string]$EvidenceDirectory,

  [Parameter(Mandatory = $true)]
  [string]$Executable,

  [Parameter(Mandatory = $true)]
  [AllowEmptyCollection()]
  [string[]]$CommandArguments
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Fail([string]$Message) {
  throw "P2_WINDOWS_CELL_PROCESS_OWNER_FAILED: $Message"
}

function Sha256File([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Sha256Text([string]$Value) {
  $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Value)
  return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}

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

try {
  if (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne [Runtime.InteropServices.Architecture]::X64) {
    Fail 'requires Windows x64'
  }
  if ($env:SAPILUME_ALLOW_WINDOWS_CI -ne '1' -or $env:SAPILUME_WINDOWS_CI_SUITE -ne $Suite) {
    Fail 'suite is not the active isolated Windows cell'
  }

  $cells = @('shared-preflight', 'claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode')
  if ($Suite -notin $cells) { Fail 'unknown suite' }
  $requiredStages = if ($Suite -eq 'shared-preflight') {
    @('install', 'preflight')
  }
  elseif ($Suite -eq 'core-lifecycle') {
    @('install', 'browser', 'agent', 'suite')
  }
  else {
    @('install', 'agent', 'suite')
  }
  if ($Stage -notin $requiredStages) { Fail 'stage is outside the canonical cell manifest' }

  $deadlines = @{
    install = 600000
    preflight = 2700000
    browser = 600000
    agent = 900000
    suite = if ($Suite -eq 'core-lifecycle') { 3600000 } else { 2700000 }
  }
  if ($DeadlineMilliseconds -ne $deadlines[$Stage]) { Fail 'stage deadline differs from the canonical manifest' }
  if ($DeadlineMilliseconds -lt 1 -or $CleanupDeadlineMilliseconds -lt 1 -or $CleanupDeadlineMilliseconds -gt 30000) {
    Fail 'invalid process or cleanup deadline'
  }

  $runnerRoot = if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) { $null } else { [IO.Path]::GetFullPath($env:RUNNER_TEMP) }
  $evidenceRoot = [IO.Path]::GetFullPath($EvidenceDirectory)
  if ($null -eq $runnerRoot) { Fail 'RUNNER_TEMP is absent' }
  $relativeEvidence = [IO.Path]::GetRelativePath($runnerRoot, $evidenceRoot)
  if ([IO.Path]::IsPathRooted($relativeEvidence) -or $relativeEvidence -eq '..' -or $relativeEvidence.StartsWith("..$([IO.Path]::DirectorySeparatorChar)")) {
    Fail 'evidence directory escapes RUNNER_TEMP'
  }
  [IO.Directory]::CreateDirectory($evidenceRoot) | Out-Null
  $ownerDirectory = Join-Path $evidenceRoot 'process-owner'
  [IO.Directory]::CreateDirectory($ownerDirectory) | Out-Null

  $exactExecutable = [IO.Path]::GetFullPath($Executable)
  $executableInfo = Get-Item -LiteralPath $exactExecutable -Force
  if ($executableInfo.PSIsContainer -or ($executableInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    Fail 'executable is not a regular file'
  }
  $workingDirectory = (Get-Location).ProviderPath
  if ([string]::IsNullOrWhiteSpace($workingDirectory) -or -not [IO.Path]::IsPathRooted($workingDirectory)) {
    Fail 'working directory is not absolute'
  }

  $ownerScript = $MyInvocation.MyCommand.Path
  $jobBridge = Join-Path $PSScriptRoot 'p2-windows-job-process-owner.cs'
  $ownerScriptSha256 = Sha256File $ownerScript
  $jobBridgeSha256 = Sha256File $jobBridge
  $commandIdentity = [ordered]@{
    executable = $exactExecutable
    arguments = @($CommandArguments)
    workingDirectory = $workingDirectory
  } | ConvertTo-Json -Compress -Depth 3
  $commandIdentitySha256 = Sha256Text $commandIdentity
  $intentPath = Join-Path $ownerDirectory "$Stage.intent.json"
  $receiptPath = Join-Path $ownerDirectory "$Stage.json"
  $identity = [ordered]@{
    schema = 'P2_WINDOWS_CELL_PROCESS_INTENT_V1'
    suite = $Suite
    stage = $Stage
    commit = $Commit
    ownerKind = 'WINDOWS_JOB_OBJECT'
    deadlineMilliseconds = $DeadlineMilliseconds
    cleanupDeadlineMilliseconds = $CleanupDeadlineMilliseconds
    commandIdentitySha256 = $commandIdentitySha256
    ownerScriptSha256 = $ownerScriptSha256
    jobBridgeSha256 = $jobBridgeSha256
  }
  WriteExclusiveJson $intentPath $identity

  Add-Type -Path $jobBridge
  $result = [Sapilume.P2.WindowsCi.JobProcessOwner]::Run(
    $exactExecutable,
    [string[]]$CommandArguments,
    $workingDirectory,
    $DeadlineMilliseconds,
    $CleanupDeadlineMilliseconds
  )
  if ($result.ActiveAfterCleanup -ne 0) { Fail 'Job Object remained nonempty after cleanup' }
  $workloadStatus = if ($result.TimedOut) { 'TIMED_OUT' } elseif ($result.DirectExitCode -eq 0) { 'PASS' } else { 'FAIL' }
  $receipt = [ordered]@{
    schema = 'P2_WINDOWS_CELL_PROCESS_RECEIPT_V1'
    suite = $Suite
    stage = $Stage
    commit = $Commit
    ownerKind = 'WINDOWS_JOB_OBJECT'
    deadlineMilliseconds = $DeadlineMilliseconds
    cleanupDeadlineMilliseconds = $CleanupDeadlineMilliseconds
    commandIdentitySha256 = $commandIdentitySha256
    ownerScriptSha256 = $ownerScriptSha256
    jobBridgeSha256 = $jobBridgeSha256
    directProcessId = [long]$result.DirectProcessId
    directExitCode = [long]$result.DirectExitCode
    timedOut = [bool]$result.TimedOut
    totalOwnedProcessCount = [long]$result.TotalOwnedProcessCount
    activeBeforeCleanup = [long]$result.ActiveBeforeCleanup
    activeAfterCleanup = [long]$result.ActiveAfterCleanup
    workloadStatus = $workloadStatus
    cleanupStatus = 'PASS'
  }
  WriteExclusiveJson $receiptPath $receipt
  $receipt | ConvertTo-Json -Compress -Depth 5
  if ($result.TimedOut) { Fail 'workload exceeded its canonical deadline after cleanup PASS' }
  if ($result.DirectExitCode -ne 0) { Fail "workload exited $($result.DirectExitCode) after cleanup PASS" }
}
catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  throw
}
