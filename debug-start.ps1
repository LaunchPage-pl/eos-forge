# Build the WASM core (via WSL) and serve the browser example on Windows.
# Usage: powershell -ExecutionPolicy Bypass -File .\debug-start.ps1
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$Port = if ($env:PORT) { $env:PORT } else { "8080" }
$BindHost = if ($env:HOST) { $env:HOST } else { "127.0.0.1" }
$SkipBuild = $env:SKIP_BUILD -eq "1"

function Get-WslRepoPath {
	# Use -e to bypass the default WSL shell (user may have fish, which breaks arg parsing).
	$wslPath = (& wsl -e wslpath -a "$Root" 2>$null | Out-String).Trim()
	if (-not $wslPath) { throw "WSL path conversion failed. Is WSL installed?" }
	return $wslPath
}

if (-not $SkipBuild) {
	Write-Host "== building WASM core via WSL =="
	$wslRoot = Get-WslRepoPath
	& wsl bash -lc "cd '$wslRoot' && bash scripts/build.sh"
	if ($LASTEXITCODE -ne 0) { throw "WASM build failed" }

	Write-Host "== assembling NASM fixtures via WSL =="
	& wsl bash -lc "cd '$wslRoot' && bash scripts/fixtures.sh"
	if ($LASTEXITCODE -ne 0) { throw "Fixture build failed" }
} else {
	Write-Host "== SKIP_BUILD=1, skipping build =="
}

$Url = "http://${BindHost}:${Port}/examples/basic/index.html"
Write-Host ""
Write-Host "EOS Forge debug server:"
Write-Host "  basic: $Url"
Write-Host "Config: examples/basic/config.json"
Write-Host "Engine:  build/eos-forge.wasm"
Write-Host "Press Ctrl+C to stop."

if (Get-Command python -ErrorAction SilentlyContinue) {
	& python scripts/serve.py --port $Port --bind $BindHost --directory "$Root"
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
	& py -3 scripts/serve.py --port $Port --bind $BindHost --directory "$Root"
} else {
	throw "Python not found. Install Python or serve $Root manually."
}
