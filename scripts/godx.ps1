$ErrorActionPreference = "Stop"
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
  # Ignore if output handle is redirected
}
$cliScript = Join-Path $PSScriptRoot "..\bin\godx.mjs"
& node $cliScript @args
exit $LASTEXITCODE
