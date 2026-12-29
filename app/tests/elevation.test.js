const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldElevate, buildElevateCommand, buildDetachedPowerShellSpawn } = require('../main-helpers');

test('does not relaunch when --elevated present', () => {
  assert.equal(shouldElevate(false, ['node', 'app', '--elevated']), false);
});

test('does not relaunch when already admin', () => {
  assert.equal(shouldElevate(true, ['node', 'app']), false);
});

test('relaunches when non-admin without guard', () => {
  assert.equal(shouldElevate(false, ['node', 'app']), true);
});

test('buildElevateCommand quotes executable and guard argument', () => {
  const cmd = buildElevateCommand('C:\\Program Files\\ZapretTG.exe', ['--elevated']);
  assert.match(cmd, /Start-Process/);
  assert.match(cmd, /C:\\Program Files\\ZapretTG\.exe/);
  assert.match(cmd, /-Verb RunAs/);
  assert.match(cmd, /--elevated/);
});

test('buildElevateCommand escapes single quotes', () => {
  const cmd = buildElevateCommand("C:\\Bob's\\ZapretTG.exe", ["--flag='x'"]);
  assert.match(cmd, /Bob''s/);
  assert.match(cmd, /--flag=''x''/);
});

function decodeEncodedArg(args) {
  const idx = args.indexOf('-EncodedCommand');
  assert.ok(idx >= 0, 'uses -EncodedCommand');
  return Buffer.from(args[idx + 1], 'base64').toString('utf16le');
}

test('buildDetachedPowerShellSpawn uses cmd.exe wrapper with detached:true and EncodedCommand', () => {
  const tricky = "C:\\Apps & Utils\\Проверка 'один'\\updates\\apply.ps1";
  const spec = buildDetachedPowerShellSpawn({ scriptPath: tricky });
  assert.equal(spec.file, 'cmd.exe');
  assert.deepEqual(spec.options, { windowsHide: true, detached: true, stdio: 'ignore' });
  assert.equal(spec.args[0], '/d');
  assert.equal(spec.args[1], '/c');
  assert.equal(spec.args[2], 'powershell.exe');
  const decoded = decodeEncodedArg(spec.args);
  assert.equal(decoded, `& 'C:\\Apps & Utils\\Проверка ''один''\\updates\\apply.ps1'`);
  // cmd.exe receives only quote-free, metacharacter-free tokens after /c (base64 is safe).
  const cIdx = spec.args.indexOf('/c');
  for (const token of spec.args.slice(cIdx + 1)) {
    assert.doesNotMatch(token, /[\s"'&|<>^()%!]/, `unsafe cmd.exe token: ${token}`);
  }
});

test('buildDetachedPowerShellSpawn encodes command strings verbatim and rejects empty input', () => {
  const cmd = "Start-Process -FilePath 'C:\\Program Files\\ZapretTG.exe' -ArgumentList '--elevated' -Verb RunAs";
  const spec = buildDetachedPowerShellSpawn({ command: cmd });
  assert.equal(decodeEncodedArg(spec.args), cmd);
  assert.throws(() => buildDetachedPowerShellSpawn({}), /scriptPath or command/i);
});

test('detached PowerShell helper really executes .ps1 with Cyrillic/quotes and survives parent exit', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawn } = require('child_process');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ztg-ps-detach-'));
  const trickyDir = path.join(base, "Папка & (тест) 'кавычка'");
  fs.mkdirSync(trickyDir, { recursive: true });
  const scriptPath = path.join(trickyDir, 'apply script.ps1');
  const outFile = path.join(trickyDir, 'done.txt');
  const childScript = path.join(trickyDir, 'child-runner.js');

  // BOM + Cyrillic literal inside the script proves BOM handling and file execution together.
  const body = `Set-Content -LiteralPath '${outFile.replace(/'/g, "''")}' -Value ('OK ' + $PID) -Encoding UTF8\r\n`;
  fs.writeFileSync(scriptPath, '\uFEFF' + body, 'utf8');

  // Child node process spawns the detached PowerShell helper, then exits immediately (like app.quit()).
  const runnerJs = `
    const { spawn } = require('child_process');
    const spec = ${JSON.stringify(buildDetachedPowerShellSpawn({ scriptPath }))};
    const c = spawn(spec.file, spec.args, spec.options);
    c.unref();
    setTimeout(() => process.exit(0), 300);
  `;
  fs.writeFileSync(childScript, runnerJs, 'utf8');

  try {
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [childScript], { stdio: 'ignore', windowsHide: true });
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('child exited ' + code))));
    });

    const deadline = Date.now() + 20000;
    let content = null;
    while (Date.now() < deadline) {
      if (fs.existsSync(outFile)) {
        content = fs.readFileSync(outFile, 'utf8').trim();
        if (content.startsWith('OK ')) break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(content && content.startsWith('OK '), `detached script did not run after parent exit (got: ${content})`);
  } finally {
    // Clean up via native PowerShell (path has & and apostrophes)
    const cleanup = buildDetachedPowerShellSpawn({
      command: `Remove-Item -LiteralPath '${base.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue`,
    });
    await new Promise((resolve) => {
      const p = spawn(cleanup.file, cleanup.args, { windowsHide: true, stdio: 'ignore' });
      p.on('exit', () => resolve());
      p.on('error', () => resolve());
    });
  }
});
