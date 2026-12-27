'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = 'Flowseal/zapret-discord-youtube';
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const ZIP_NAME_RE = /^zapret-discord-youtube-.*\.zip$/i;
const ALLOWED_ASSET_HOSTS = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];

const SYNC_ALWAYS = [
  /^general(?:\s.*)?\.bat$/i,
  /^service\.bat$/i,
];
const SYNC_ALWAYS_DIRS = ['bin', 'lua'];
// Lists: sync by diff (replace when different), but never touch user lists/backups.
const LIST_RE = /^(list-.*|ipset-.*)\.txt$/i;
const PRESERVE_LIST_RE = /(-user\.txt$|\.backup$)/i;
const NEVER_TOUCH = new Set(['tgwsproxy_windows.exe']); // keep our proxy

function normalizeVersion(value) {
  const text = String(value || '').trim().replace(/^v/i, '');
  const m = text.match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? m.slice(1).map(Number) : null;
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
function versionText(value) {
  const n = normalizeVersion(value);
  return n ? n.join('.') : String(value || '').trim().replace(/^v/i, '');
}

function parseLatestRelease(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('empty release payload');
  const ver = versionText(payload.tag_name || payload.name);
  if (!normalizeVersion(ver)) throw new Error('release tag has no valid version');
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const asset = assets.find((a) => a && ZIP_NAME_RE.test(String(a.name || '')));
  if (!asset || !asset.browser_download_url) throw new Error('Flowseal zip asset not found');
  let assetUrl;
  try { assetUrl = new URL(String(asset.browser_download_url)); } catch { throw new Error('asset URL is invalid'); }
  if (assetUrl.protocol !== 'https:' || !ALLOWED_ASSET_HOSTS.includes(assetUrl.hostname)) {
    throw new Error('asset URL host is not allowed');
  }
  return {
    version: ver,
    tag: String(payload.tag_name || ver),
    name: String(payload.name || ver),
    assetName: String(asset.name),
    assetUrl: String(asset.browser_download_url),
    body: String(payload.body || '').trim(),
    publishedAt: payload.published_at || null,
  };
}

function readInstalledVersion(runtimeDir) {
  try {
    const bat = fs.readFileSync(path.join(runtimeDir, 'service.bat'), 'utf8');
    const m = bat.match(/^\s*(?:set\s+)?["']?LOCAL_VERSION=([0-9.]+)/mi);
    if (m) return m[1];
  } catch {}
  return null;
}

function shouldSyncFile(relPath) {
  const rel = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0) return { sync: false };
  // unwrap top-level folder from archive
  const inner = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
  const innerParts = inner.split('/').filter(Boolean);
  if (innerParts.length === 0) return { sync: false };
  const name = innerParts[innerParts.length - 1];
  const lower = name.toLowerCase();
  if (NEVER_TOUCH.has(lower)) return { sync: false, reason: 'preserve-local' };

  if (innerParts.length === 1) {
    if (SYNC_ALWAYS.some((re) => re.test(name))) return { sync: true, kind: 'profile', dest: inner };
    return { sync: false };
  }
  const topDir = innerParts[0].toLowerCase();
  if (SYNC_ALWAYS_DIRS.includes(topDir)) return { sync: true, kind: 'runtime', dest: inner };
  if (topDir === 'lists') {
    if (PRESERVE_LIST_RE.test(name)) return { sync: false, reason: 'user-list' };
    if (LIST_RE.test(name)) return { sync: true, kind: 'list-diff', dest: inner };
    return { sync: false };
  }
  // utils/targets.txt and others: do not touch by default
  return { sync: false };
}

function listZipEntries(zipPath) {
  const out = execFileSync('tar.exe', ['-tf', zipPath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^\.\//, ''));
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync('tar.exe', ['-xf', zipPath, '-C', destDir], { windowsHide: true, timeout: 120000 });
}

function safeJoin(root, rel) {
  const target = path.resolve(root, rel);
  const base = path.resolve(root) + path.sep;
  if (target !== path.resolve(root) && !target.startsWith(base)) throw new Error(`unsafe path: ${rel}`);
  return target;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function diffLines(oldText, newText) {
  const a = String(oldText || '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText || '').replace(/\r\n/g, '\n').split('\n');
  // Simple LCS-based line diff (small files).
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ t: ' ', s: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: '-', s: a[i++] }); }
    else { out.push({ t: '+', s: b[j++] }); }
  }
  while (i < n) out.push({ t: '-', s: a[i++] });
  while (j < m) out.push({ t: '+', s: b[j++] });
  // collapse long equal runs
  const compact = [];
  for (let k = 0; k < out.length; k++) {
    const row = out[k];
    if (row.t === ' ') {
      const nextChange = out.slice(k + 1, k + 4).some((r) => r.t !== ' ');
      const prevChange = out.slice(Math.max(0, k - 3), k).some((r) => r.t !== ' ');
      if (prevChange || nextChange) compact.push(row);
      else if (compact.length && compact[compact.length - 1].t !== '…') compact.push({ t: '…', s: '...' });
    } else {
      compact.push(row);
    }
  }
  const changed = out.some((r) => r.t !== ' ');
  const added = out.filter((r) => r.t === '+').length;
  const removed = out.filter((r) => r.t === '-').length;
  return { changed, added, removed, lines: compact.slice(0, 400) };
}

function planSync({ stagingDir, runtimeDir, entries }) {
  const actions = [];
  for (const entry of entries) {
    const decision = shouldSyncFile(entry);
    if (!decision.sync) continue;
    const rel = String(entry).replace(/\\/g, '/').replace(/^\/+/, '');
    const innerParts = rel.split('/').filter(Boolean);
    const inner = innerParts.length > 1 ? innerParts.slice(1).join('/') : innerParts[0];
    const src = safeJoin(stagingDir, rel);
    const dest = safeJoin(runtimeDir, decision.dest);
    let status = 'add';
    let diff = null;
    let size = 0;
    try { size = fs.statSync(src).size; } catch {}
    if (fs.existsSync(dest)) {
      const srcBuf = fs.readFileSync(src);
      const dstBuf = fs.readFileSync(dest);
      if (sha256(srcBuf) === sha256(dstBuf)) {
        status = 'same';
      } else {
        status = 'change';
        if (decision.kind === 'list-diff' || /\.bat$/i.test(dest) || /\.txt$/i.test(dest) || /\.lua$/i.test(dest)) {
          try { diff = diffLines(dstBuf.toString('utf8'), srcBuf.toString('utf8')); } catch { diff = { changed: true, added: 0, removed: 0, lines: [{ t: '!', s: 'binary/encoding diff unavailable' }] }; }
        } else {
          diff = { changed: true, added: 0, removed: 0, lines: [{ t: '!', s: 'binary file differs' }] };
        }
      }
    } else {
      if (decision.kind === 'list-diff' || /\.bat$/i.test(dest) || /\.txt$/i.test(dest) || /\.lua$/i.test(dest)) {
        try { const srcBuf = fs.readFileSync(src); diff = diffLines('', srcBuf.toString('utf8')); } catch {}
      }
    }
    actions.push({ kind: decision.kind, src: inner, dest: decision.dest, status, diff, size });
  }
  // stable order
  actions.sort((a, b) => a.kind.localeCompare(b.kind) || a.dest.localeCompare(b.dest));
  return actions;
}

function applySyncPlan({ stagingDir, runtimeDir, entries, selectedDests }) {
  const plan = planSync({ stagingDir, runtimeDir, entries });
  const selected = selectedDests instanceof Set ? selectedDests : null;
  const applied = [];
  for (const action of plan) {
    if (action.status === 'same') continue;
    if (selected && !selected.has(action.dest)) continue;
    // locate source by matching action.src (inner path)
    const src = safeJoin(stagingDir, findEntryForInner(entries, action.src));
    const dest = safeJoin(runtimeDir, action.dest);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    applied.push({ dest: action.dest, kind: action.kind, status: action.status });
  }
  return { applied, plan };
}

function findEntryForInner(entries, inner) {
  const needle = String(inner).replace(/\\/g, '/');
  for (const entry of entries) {
    const rel = String(entry).replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = rel.split('/').filter(Boolean);
    const got = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
    if (got === needle) return rel;
  }
  // fallback: last segment match
  for (const entry of entries) {
    const rel = String(entry).replace(/\\/g, '/').replace(/^\/+/, '');
    if (rel.endsWith('/' + needle) || rel === needle) return rel;
  }
  throw new Error(`entry not found for ${inner}`);
}

// Safe scope for unattended sync: profiles, service.bat, bin/ and lua/.
// Lists stay preview-only so local tweaks are never overwritten silently.
const AUTO_KINDS = new Set(['profile', 'runtime']);

function autoSelectDests(plan) {
  if (!Array.isArray(plan)) return [];
  return plan
    .filter((a) => a && a.status !== 'same' && AUTO_KINDS.has(a.kind))
    .map((a) => a.dest);
}

function summarizePlan(plan) {
  const counts = { add: 0, change: 0, same: 0 };
  for (const a of plan) counts[a.status] = (counts[a.status] || 0) + 1;
  return {
    total: plan.length,
    add: counts.add || 0,
    change: counts.change || 0,
    same: counts.same || 0,
    changed: plan.filter((a) => a.status !== 'same'),
  };
}

module.exports = {
  REPO,
  RELEASES_URL,
  compareVersions,
  versionText,
  parseLatestRelease,
  readInstalledVersion,
  shouldSyncFile,
  listZipEntries,
  extractZip,
  planSync,
  applySyncPlan,
  autoSelectDests,
  diffLines,
  summarizePlan,
};
