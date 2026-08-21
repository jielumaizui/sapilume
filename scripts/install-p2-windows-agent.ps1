param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode')]
  [string]$Suite
)

$ErrorActionPreference = 'Stop'
$prefix = Join-Path $env:RUNNER_TEMP 'sapilume-agent-cli'
New-Item -ItemType Directory -Path $prefix -ErrorAction Stop | Out-Null

$packages = @{
  'claude-code' = '@anthropic-ai/claude-code@2.1.231'
  'cline' = 'cline@3.0.55'
  'codex' = '@openai/codex@0.147.0'
  'openclaw' = 'openclaw@2026.7.1-2'
  'opencode' = 'opencode-ai@1.18.18'
}

if ($packages.ContainsKey($Suite)) {
  & npm.cmd install --global --prefix $prefix --cache (Join-Path $env:RUNNER_TEMP 'sapilume-npm-cache') $packages[$Suite]
  if ($LASTEXITCODE -ne 0) { throw "Pinned $Suite CLI installation failed" }
  $prefix | Out-File -FilePath $env:GITHUB_PATH -Encoding utf8 -Append
  return
}

if ($Suite -eq 'hermes') {
  $commit = 'f8f43c95237ca26f935be7b2d7ec41080837457d'
  $installerUri = "https://raw.githubusercontent.com/NousResearch/hermes-agent/$commit/scripts/install.ps1"
  $installer = Invoke-RestMethod -Uri $installerUri
  & ([scriptblock]::Create($installer)) -Commit $commit -SkipSetup -NonInteractive -HermesHome $env:HERMES_HOME
  $scripts = Join-Path $env:HERMES_HOME 'hermes-agent\venv\Scripts'
  $executable = Join-Path $scripts 'hermes.exe'
  if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) { throw 'Pinned Hermes CLI installation failed' }
  & $executable --version
  $scripts | Out-File -FilePath $env:GITHUB_PATH -Encoding utf8 -Append
}
