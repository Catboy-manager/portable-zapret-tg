'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PRESERVED = ['config', 'history', 'logs', 'RUN_AS_ADMIN.txt'];
const ASSET_PATTERN = /ZapretTG-(\d+\.\d+\.\d+)-win-x64\.zip/i;
const SHA_PATTERN = /SHA256:\s*`?([0-9a-f]{64})`?/i;
const ALLOWED_ASSET_HOSTS = ['github.com', 'objects.githubusercontent.com'];

function normalizeVersion(value) {
  const text = String(value || '').trim().replace(/^v/i, '');
  const match = text.match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  const left = normalizeVersion(a);
  const right = normalizeVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

function parseLatestRelease(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('empty release payload');
  const version = normalizeVersion(payload.tag_name);
  if (!version) throw new Error('release tag has no valid version');
  const versionText = version.join('.');
  const body = String(payload.body || '');
  const shaMatch = body.match(SHA_PATTERN);
  if (!shaMatch) throw new Error('SHA256 is missing from the release body');
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const asset = assets.find((a) => a && ASSET_PATTERN.test(String(a.name || '')));
  if (!asset || !asset.browser_download_url) throw new Error('portable ZIP asset is missing');
  let assetUrl;
  try {
    assetUrl = new URL(String(asset.browser_download_url));
  } catch {
    throw new Error('asset URL is invalid');
  }
  if (assetUrl.protocol !== 'https:' || !ALLOWED_ASSET_HOSTS.includes(assetUrl.hostname)) {
    throw new Error('asset URL host is not allowed');
  }
  return {
    version: versionText,
    assetName: String(asset.name),
    assetUrl: String(asset.browser_download_url),
    sha256: shaMatch[1].toLowerCase(),
    notes: body.trim(),
  };
}

async function fetchJsonWithRetry(fetchImpl, url, options, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetchImpl(url, options);
      if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      last = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw last;
}

function shouldAutoUpdate(settings, state) {
  if (!settings || settings.autoUpdate === false) return false;
  const interval = Number(settings.autoUpdateCheckSec);
  if (!Number.isFinite(interval) || interval < 60) return false;
  if (!state) return false;
  return !state.busy;
}

function verifySha256(buffer, expected) {
  if (!/^[0-9a-f]{64}$/i.test(String(expected || ''))) return false;
  if (!Buffer.isBuffer(buffer)) return false;
  return crypto.createHash('sha256').update(buffer).digest('hex') === String(expected).toLowerCase();
}

function isSafeEntry(entry) {
  if (typeof entry !== 'string' || !entry) return false;
  if (entry.startsWith('/') || entry.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(entry)) return false;
  if (entry.split(/[\\/]/).includes('..')) return false;
  if (/[\0\r\n]/.test(entry)) return false;
  return true;
}

function isPreserved(entry) {
  const normalized = String(entry).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  return PRESERVED.some((name) => {
    const target = name.toLowerCase();
    return normalized === target || normalized.startsWith(`${target}/`);
  });
}

function planUpdate(entries) {
  if (!Array.isArray(entries)) throw new Error('entries must be an array');
  const replace = [];
  const preserve = [];
  for (const entry of entries) {
    if (!isSafeEntry(entry)) throw new Error(`unsafe archive path: ${entry}`);
    (isPreserved(entry) ? preserve : replace).push(entry);
  }
  return { replace, preserve };
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Electron's patched fs treats paths ending in `.asar` as virtual directories and
// keeps archive handles open until exit, so fs.rmSync on a staging tree fails with
// ENOTEMPTY and locks app.asar. Deletion must run in a native PowerShell process.
function removeDirNative(dirPath, deps) {
  const d = deps || {};
  if (!dirPath || typeof dirPath !== 'string') throw new Error('unsafe directory path: path required');
  const resolved = path.resolve(dirPath);
  if (resolved.toLowerCase() === path.parse(resolved).root.toLowerCase()) {
    throw new Error(`refusing to remove filesystem root: ${dirPath}`);
  }
  const execImpl = d.execFileSync || execFileSync;
  const q = psQuote(resolved);
  const script = `if (Test-Path -LiteralPath ${q}) { Remove-Item -LiteralPath ${q} -Recurse -Force -ErrorAction Stop }`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  execImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
}

let stagingCounter = 0;

// Extract each download into a brand-new staging folder. A stale staging folder
// still locked by an older running instance is cleaned best-effort and never blocks.
function createStagingDir(updatesDir, version, deps) {
  const d = deps || {};
  const fsImpl = d.fs || fs;
  const removeImpl = d.removeDirNative || removeDirNative;
  fsImpl.mkdirSync(updatesDir, { recursive: true });
  stagingCounter += 1;
  const verTag = String(version || 'latest').replace(/[^0-9A-Za-z._-]/g, '_');
  const name = `staging-${verTag}-${Date.now()}-${stagingCounter}`;
  const target = path.join(updatesDir, name);
  try {
    for (const entry of fsImpl.readdirSync(updatesDir)) {
      if (!/^staging($|-)/i.test(entry) || entry === name) continue;
      try { removeImpl(path.join(updatesDir, entry)); } catch {}
    }
  } catch {}
  fsImpl.mkdirSync(target, { recursive: true });
  return target;
}

function buildApplyScript({ appRoot, stagingDir, exeName = 'ZapretTG.exe', parentPid }) {
  if (!appRoot || !stagingDir) throw new Error('appRoot and stagingDir are required');
  const pid = Number(parentPid) || 0;
  // Leading U+FEFF is written as a UTF-8 BOM so Windows PowerShell 5.1 decodes the
  // script as UTF-8 instead of ANSI (prevents mangled Cyrillic appRoot/stagingDir).
  return `\uFEFF@'
ZapretTG update handoff
'@ | Out-Null
$ErrorActionPreference = 'Stop'
$logDir = Split-Path -Parent ${psQuote(stagingDir)}
$errLog = Join-Path $logDir 'apply-last-error.log'
try {
$appRoot = ${psQuote(appRoot)}
$staging = ${psQuote(stagingDir)}
$exeName = ${psQuote(exeName)}
$parentId = ${pid}
$preserve = @('config', 'history', 'logs', 'RUN_AS_ADMIN.txt')
$backup = Join-Path (Split-Path -Parent $staging) ('local-state-backup-' + $PID)
$deadline = (Get-Date).AddMinutes(2)

while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) {
  if ((Get-Date) -gt $deadline) { exit 1 }
  Start-Sleep -Milliseconds 300
}
Start-Sleep -Milliseconds 500

New-Item -ItemType Directory -Path $backup -Force | Out-Null
foreach ($name in $preserve) {
  $source = Join-Path $appRoot $name
  if (Test-Path -LiteralPath $source) {
    Copy-Item -LiteralPath $source -Destination $backup -Recurse -Force
  }
}

$stagedFiles = Get-ChildItem -LiteralPath $staging -Recurse -File -Force
foreach ($f in $stagedFiles) {
  $rel = $f.FullName.Substring($staging.Length).TrimStart([char]92, [char]47)
  $dest = Join-Path $appRoot $rel
  # Skip identical files so running binaries (e.g. winws2.exe) are never locked unnecessarily.
  if (Test-Path -LiteralPath $dest -PathType Leaf) {
    if ((Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash) { continue }
  }
  $destDir = Split-Path -Parent $dest
  if (-not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
  $copied = $false
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
      Copy-Item -LiteralPath $f.FullName -Destination $dest -Force -ErrorAction Stop
      $copied = $true
      break
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $copied) { exit 2 }
}

foreach ($name in $preserve) {
  $saved = Join-Path $backup $name
  if (Test-Path -LiteralPath $saved) {
    Copy-Item -LiteralPath $saved -Destination (Join-Path $appRoot $name) -Recurse -Force
  }
}

Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $errLog -Force -ErrorAction SilentlyContinue
Start-Process -FilePath (Join-Path $appRoot $exeName) -WorkingDirectory $appRoot
} catch {
  $msg = (Get-Date -Format o) + ' update failed: ' + $_.Exception.Message
  try { Set-Content -LiteralPath $errLog -Value $msg -Encoding UTF8 -ErrorAction SilentlyContinue } catch {}
  exit 3
}
`;
}

module.exports = {
  compareVersions,
  parseLatestRelease,
  fetchJsonWithRetry,
  shouldAutoUpdate,
  verifySha256,
  planUpdate,
  removeDirNative,
  createStagingDir,
  buildApplyScript,
  PRESERVED,
};
