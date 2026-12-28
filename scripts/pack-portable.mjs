import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const stageDir = path.join(distDir, 'token-usage-portable');
const zipPath = path.join(distDir, 'token-usage-portable.zip');

const INSTALL_PS1 = `$ErrorActionPreference = "Stop"

Write-Host "=== Antigravity Token Usage Plugin Installer (Windows) ===" -ForegroundColor Cyan

# Check Node.js availability
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host "[ERROR] Node.js not found on PATH. Please install Node.js 20+ (https://nodejs.org/) first." -ForegroundColor Red
    exit 1
}
$nodeVersion = & node -v
Write-Host "[OK] Found Node.js $nodeVersion at $($nodeCmd.Source)" -ForegroundColor Green

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$targetDir = Join-Path $env:USERPROFILE ".gemini\\config\\plugins\\token-usage"

Write-Host "[INFO] Installing plugin to: $targetDir"
if (-not (Test-Path $targetDir)) {
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
}

$items = @("plugin.json", "mcp_config.json", "README.md", "assets", "skills", "dist")
foreach ($item in $items) {
    $src = Join-Path $scriptDir $item
    $dst = Join-Path $targetDir $item
    if (Test-Path $src) {
        if (Test-Path $dst) {
            Remove-Item -Path $dst -Recurse -Force
        }
        Copy-Item -Path $src -Destination $dst -Recurse -Force
    }
}

Write-Host ""
Write-Host "[DONE] Installed Token Usage plugin v1.2.0!" -ForegroundColor Green
Write-Host "Next steps:" -ForegroundColor Yellow
Write-Host "  1. Restart or refresh Antigravity on Windows."
Write-Host "  2. Open Token Usage from the left sidebar (or side pane '+')."
Write-Host "  3. Click '多设备同步', enter a device name (e.g. Windows), and pick the SAME shared cloud sync folder as your Mac (e.g. OneDrive\\AntigravityTokenUsage)."
Write-Host ""
`;

function copyItem(relPath) {
  const src = path.join(rootDir, relPath);
  const dst = path.join(stageDir, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
}

function pack() {
  if (!fs.existsSync(path.join(distDir, 'server.mjs')) || !fs.existsSync(path.join(distDir, 'app.html'))) {
    throw new Error('Missing dist/server.mjs or dist/app.html. Run `npm run build` first.');
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(zipPath, { force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  for (const rel of [
    'plugin.json',
    'mcp_config.json',
    'README.md',
    'LICENSE',
    'assets/logo.svg',
    'skills/token-usage/SKILL.md',
    'dist/server.mjs',
    'dist/app.html',
  ]) {
    copyItem(rel);
  }

  fs.writeFileSync(path.join(stageDir, 'install-windows.ps1'), INSTALL_PS1, 'utf8');

  // Zip staged directory contents
  execFileSync('/usr/bin/zip', ['-rq', zipPath, '.'], { cwd: stageDir });

  const zipBytes = fs.statSync(zipPath).size;
  console.log(`[pack] dist/token-usage-portable/ ready`);
  console.log(`[pack] dist/token-usage-portable.zip: ${(zipBytes / 1024).toFixed(1)} KB`);
}

pack();
