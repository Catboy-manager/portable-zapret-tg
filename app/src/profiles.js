const fs = require('fs');
const path = require('path');

const ENGINE_RE = /winws2?\.exe/i;

// Mirrors the YouTube WS modes in runtime/service.bat. The default is
// ws-disorder both there and here when the settings file is absent.
const YOUTUBE_WS_MODES = {
  'ws-fake': {
    actions: '--lua-desync=fake:blob=gz:tcp_seq=-10000:tcp_ack=-66000:ip_id=zero:repeats=5 --lua-desync=multidisorder:pos=1,midsld:ip_id=zero',
    extra: '--blob=gz:0x00000000',
  },
  'ws-disorder': {
    actions: '--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero',
    extra: '',
  },
  'ws-disorder2': {
    actions: '--lua-desync=multidisorder:pos=1,sld+2,midsld+2,endhost-3:ip_id=zero',
    extra: '',
  },
};

function readYoutubeWS(runtimeDir) {
  const file = path.join(runtimeDir, 'utils', 'youtube_ws.enabled');
  let requested = 'ws-disorder';
  if (fs.existsSync(file)) {
    requested = '';
    try {
      for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = raw.trim().match(/^mode=([a-z][a-z0-9-]*)$/i);
        if (m) requested = m[1].toLowerCase();
      }
    } catch {}
  }
  const mode = YOUTUBE_WS_MODES[requested];
  if (!mode) return { mode: 'disabled', options: '', profile: '' };
  const lua = (name) => `@"${path.join(runtimeDir, 'lua', name)}"`;
  const options = [
    '--wf-tcp-empty=1',
    '--ipcache-hostname=1',
    `--lua-init=${lua('wssize-compensate.lua')}`,
    `--lua-init=${lua('wssize-retry.lua')}`,
    mode.extra,
  ].filter(Boolean).join(' ');
  const profile = [
    '--name=GooglevideoWS',
    '--filter-tcp=443',
    '--hostlist-domains=googlevideo.com',
    '--payload=all',
    '--in-range=-s1',
    '--lua-desync=wssize_first_retry',
    '--lua-desync=wssize_compensate',
    '--in-range=x',
    '--lua-desync=wssize:wsize=1:scale=1',
    '--payload=tls_client_hello',
    mode.actions,
    '--new',
  ].join(' ');
  return { mode: requested, options, profile };
}

function readGameFilter(runtimeDir) {
  const file = path.join(runtimeDir, 'utils', 'game_filter.enabled');
  const res = { mode: 'disabled', tcp: '1024-65535', udp: '1024-65535' };
  if (!fs.existsSync(file)) return { ...res, tcpVal: '12', udpVal: '12', allVal: '12', status: 'disabled' };
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const idx = line.indexOf('=');
      const key = (idx >= 0 ? line.slice(0, idx) : line).trim().toLowerCase();
      const val = (idx >= 0 ? line.slice(idx + 1) : '').trim();
      if (key === 'mode') res.mode = val.toLowerCase() || res.mode;
      else if (key === 'all') res.mode = 'all';
      else if (key === 'tcp') {
        if (!val) res.mode = 'tcp'; else if (/^[0-9][0-9,\-]*$/.test(val)) res.tcp = val;
      } else if (key === 'udp') {
        if (!val) res.mode = 'udp'; else if (/^[0-9][0-9,\-]*$/.test(val)) res.udp = val;
      }
    }
  } catch {}
  let tcpVal = '12', udpVal = '12', allVal = '12', status = 'disabled';
  if (res.mode === 'all') { status = 'enabled (TCP and UDP)'; tcpVal = res.tcp; udpVal = res.udp; allVal = res.tcp; }
  else if (res.mode === 'tcp') { status = 'enabled (TCP)'; tcpVal = res.tcp; udpVal = '12'; allVal = res.tcp; }
  else if (res.mode === 'udp') { status = 'enabled (UDP)'; tcpVal = '12'; udpVal = res.udp; allVal = res.udp; }
  else { res.mode = 'disabled'; }
  return { mode: res.mode, tcpRange: res.tcp, udpRange: res.udp, tcpVal, udpVal, allVal, status };
}

function listProfiles(runtimeDir) {
  const files = fs.readdirSync(runtimeDir).filter(f => /^general.*\.bat$/i.test(f));
  // natural-ish sort
  files.sort((a,b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return files;
}

function readTargets(runtimeDir) {
  const file = path.join(runtimeDir, 'utils', 'targets.txt');
  const targets = [];
  if (!fs.existsSync(file)) return targets;
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z0-9_]+)\s*=\s*"([^"]+)"/);
    if (!m) continue;
    const name = m[1];
    const value = m[2];
    if (/^PING:/i.test(value)) {
      targets.push({ name, type: 'ping', host: value.replace(/^PING:\s*/i, '').trim() });
    } else {
      try {
        const u = new URL(value);
        targets.push({ name, type: 'http', url: value, host: u.hostname, port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80), tls: u.protocol === 'https:' });
      } catch {
        targets.push({ name, type: 'http', url: value, host: value });
      }
    }
  }
  return targets;
}

function extractWinwsCommand(text) {
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const match = ENGINE_RE.exec(line);
    if (!match) continue;

    // The launcher spans several physical lines. Blank lines between flag
    // groups are skipped: cmd's `start` treats them as empty arguments, and
    // they carry no flags. A line without a trailing caret ends the block.
    const parts = [];
    let current = line.slice(match.index + match[0].length).replace(/^\s*"?\s*/, '');
    let j = i;
    for (;;) {
      const trimmed = current.trimEnd();
      const continues = trimmed.endsWith('^');
      const content = continues ? trimmed.slice(0, -1) : current;
      if (content.trim()) parts.push(content.trim());
      if (!continues) break;
      j += 1;
      while (j < rawLines.length && !rawLines[j].trim()) j += 1;
      if (j >= rawLines.length) break;
      current = rawLines[j];
    }
    return { exeName: match[0].toLowerCase(), command: parts.join(' ') };
  }
  return null;
}

function splitArgs(str) {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '"') { inQ = !inQ; continue; }
    if (!inQ && /\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function parseProfile(profilePath, runtimeDir) {
  const text = fs.readFileSync(profilePath, 'utf8');
  const gf = readGameFilter(runtimeDir);
  const ws = readYoutubeWS(runtimeDir);
  const root = runtimeDir.endsWith(path.sep) ? runtimeDir : runtimeDir + path.sep;
  const bin = path.join(runtimeDir, 'bin') + path.sep;
  const lists = path.join(runtimeDir, 'lists') + path.sep;
  const lua = path.join(runtimeDir, 'lua') + path.sep;
  const extracted = extractWinwsCommand(text);
  if (!extracted) throw new Error('winws/winws2 command not found in ' + profilePath);
  let cmd = extracted.command;

  const replacements = new Map([
    ['%~dp0', root],
    ['%dp0', root],
    ['%BIN%', bin],
    ['%BIN_PATH%', bin],
    ['%LISTS%', lists],
    ['%LISTS_PATH%', lists],
    ['%LUA%', lua],
    ['%LUA_PATH%', lua],
    ['%YoutubeWSOptions%', ws.options],
    ['%YoutubeWSProfile%', ws.profile],
    ['%GameFilter%', gf.allVal],
    ['%GameFilterTCP%', gf.tcpVal],
    ['%GameFilterUDP%', gf.udpVal],
  ]);
  for (const [k,v] of replacements) {
    cmd = cmd.split(k).join(v);
  }
  // cleanup any remaining simple %~dp0-like forms
  cmd = cmd.replace(/%~dp0/gi, root);

  const args = splitArgs(cmd).filter(Boolean);

  const exe = path.join(runtimeDir, 'bin', extracted.exeName);
  // build a windows-safe commandline string for sc/service usage
  const quote = (s) => {
    if (s === '') return '""';
    if (!/[\s"&()^|<>]/.test(s)) return s;
    return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/,'$1$1') + '"';
  };
  const argsString = args.map(quote).join(' ');
  return {
    exe,
    args,
    argsString,
    gameFilter: gf,
    profileName: path.basename(profilePath),
    engine: extracted.exeName,
    youtubeWS: ws.mode,
  };
}

function ensureUserLists(runtimeDir) {
  const lists = path.join(runtimeDir, 'lists');
  const ensure = (name, content) => {
    const p = path.join(lists, name);
    if (!fs.existsSync(p)) fs.writeFileSync(p, content, 'utf8');
  };
  ensure('ipset-exclude-user.txt', '203.0.113.113/32\n');
  ensure('list-general-user.txt', '# user hostlist\n');
  ensure('list-exclude-user.txt', '# user exclude hostlist\n');
}

module.exports = { listProfiles, readTargets, parseProfile, readGameFilter, readYoutubeWS, ensureUserLists };
