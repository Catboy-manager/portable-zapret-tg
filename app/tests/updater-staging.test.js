const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  removeDirNative,
  createStagingDir,
  buildApplyScript,
} = require('../src/updater');

function decodePsCommand(args) {
  const idx = args.indexOf('-EncodedCommand');
  assert.ok(idx >= 0, 'uses -EncodedCommand to avoid cmd/powershell quoting issues');
  return Buffer.from(args[idx + 1], 'base64').toString('utf16le');
}

test('removeDirNative delegates deletion to native PowerShell, never Electron fs.rmSync', () => {
  const calls = [];
  const fakeExec = (file, args, opts) => {
    calls.push({ file, args, opts });
    return '';
  };
  const target = path.join(os.tmpdir(), "updates 'квот' test", 'staging-1.3.7');
  removeDirNative(target, { execFileSync: fakeExec });

  assert.equal(calls.length, 1);
  assert.match(calls[0].file, /powershell\.exe$/i);
  assert.ok(calls[0].opts && calls[0].opts.windowsHide === true);
  const script = decodePsCommand(calls[0].args);
  const escaped = path.resolve(target).replace(/'/g, "''");
  assert.ok(script.includes(`Remove-Item -LiteralPath '${escaped}'`), script);
  assert.match(script, /Test-Path -LiteralPath/);
});

test('removeDirNative refuses drive roots and empty paths', () => {
  const fakeExec = () => { throw new Error('must not run'); };
  const root = path.parse(process.cwd()).root;
  assert.throws(() => removeDirNative(root, { execFileSync: fakeExec }), /root|unsafe/i);
  assert.throws(() => removeDirNative('', { execFileSync: fakeExec }), /root|unsafe|required/i);
  assert.throws(() => removeDirNative(null, { execFileSync: fakeExec }), /root|unsafe|required/i);
});

test('createStagingDir returns a fresh unique staging dir and tolerates locked legacy staging', () => {
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztg-staging-test-'));
  try {
    // Simulate a locked legacy staging left behind by a crashed/buggy update
    const legacy = path.join(updatesDir, 'staging');
    fs.mkdirSync(path.join(legacy, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'resources', 'app.asar'), 'locked');

    let currentRemoved = [];
    const deps = {
      removeDirNative: (dir) => {
        currentRemoved.push(dir);
        if (dir === legacy) throw new Error('EBUSY locked');
      },
    };
    currentRemoved = [];
    const s1 = createStagingDir(updatesDir, '1.3.7', deps);
    const firstRemoved = currentRemoved;
    currentRemoved = [];
    const s2 = createStagingDir(updatesDir, '1.3.7', deps);
    const secondRemoved = currentRemoved;

    assert.notEqual(s1, s2, 'each download gets its own staging directory');
    assert.ok(s1.startsWith(updatesDir + path.sep));
    assert.ok(s2.startsWith(updatesDir + path.sep));
    assert.ok(fs.existsSync(s1) && fs.existsSync(s2), 'both staging dirs are created');
    assert.ok(firstRemoved.includes(legacy) && secondRemoved.includes(legacy), 'attempts to clean legacy staging');
    assert.ok(!firstRemoved.includes(s1) && !secondRemoved.includes(s2), 'never removes the staging dir it creates');
  } finally {
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('buildApplyScript keeps local-state backup outside staging and removes both afterwards', () => {
  const staging = 'C:\\Apps\\Zapret\\.updates\\staging-1.3.7-123';
  const script = buildApplyScript({ appRoot: 'C:\\Apps\\Zapret', stagingDir: staging, parentPid: 42 });
  assert.doesNotMatch(script, /Join-Path \$staging '\.local-state'/);
  assert.match(script, /\$backup = Join-Path \(Split-Path -Parent \$staging\)/);
  assert.match(script, /Remove-Item -LiteralPath \$staging -Recurse -Force/);
  assert.match(script, /Remove-Item -LiteralPath \$backup -Recurse -Force/);
});

test('buildApplyScript starts with UTF-8 BOM and logs failures to apply-last-error.log', () => {
  const script = buildApplyScript({
    appRoot: 'F:\\Папка\\ZapretTG',
    stagingDir: 'F:\\Папка\\ZapretTG\\.updates\\staging-1.3.8',
    parentPid: 7,
  });
  assert.equal(script.charCodeAt(0), 0xfeff, 'UTF-8 BOM prevents PowerShell 5.1 from reading Cyrillic paths as ANSI');
  assert.match(script, /apply-last-error\.log/);
  assert.match(script, /try \{/);
  assert.match(script, /\} catch \{/);
});

test('main.js downloadUpdate uses unique staging and applyUpdate uses the staged dir', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  function bodyOf(name) {
    const start = main.indexOf(`async function ${name}(`);
    assert.ok(start >= 0, `missing ${name}`);
    const open = main.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < main.length; i++) {
      if (main[i] === '{') depth++;
      else if (main[i] === '}') {
        depth--;
        if (depth === 0) return main.slice(open, i + 1);
      }
    }
    throw new Error('unbalanced braces');
  }
  const dl = bodyOf('downloadUpdate');
  assert.match(dl, /createStagingDir\(UPDATES_DIR/);
  assert.doesNotMatch(dl, /fs\.rmSync\(stagingDir/);
  assert.match(dl, /stagedDir = stagingDir/);

  const ap = bodyOf('applyUpdate');
  assert.match(ap, /stagedDir/);
  assert.match(ap, /buildApplyScript/);
});
