const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

test('main imports powerMonitor and subscribes to resume and unlock', () => {
  assert.match(main, /const \{[^}]*\bpowerMonitor\b[^}]*\} = require\('electron'\)/);
  assert.match(main, /powerMonitor\.on\('resume'/);
  assert.match(main, /powerMonitor\.on\('unlock-screen'/);
});

test('resume and unlock feed the same recovery trigger', () => {
  assert.match(main, /powerMonitor\.on\('resume',[\s\S]{0,160}recovery\.request\('resume'\)/);
  assert.match(main, /powerMonitor\.on\('unlock-screen',[\s\S]{0,160}recovery\.request\('resume'\)/);
});

test('monitor delegates degradation and voice flush to recovery', () => {
  assert.match(main, /new Monitor\(\{[\s\S]*onDegraded:\s*\(reason\)\s*=>\s*recovery\.request\(reason\)/);
  assert.match(main, /new Monitor\(\{[\s\S]*onVoiceChecked:\s*\(\)\s*=>\s*recovery\.flushPending\(\)/);
});

test('runFullRun is the single implementation used by IPC and recovery', () => {
  assert.match(main, /async function runFullRun\(reason = 'manual'\)/);
  assert.match(main, /registerHandler\('runAllProfiles'[\s\S]{0,240}runFullRun\('manual'\)/);
  assert.match(main, /runFullRun:\s*\(reason\)\s*=>\s*runFullRun\(reason\)/);
  assert.match(main, /Full run requested \(\$\{reason\}\)/);
  assert.match(main, /recovery\.noteRun\(\)/);
});
