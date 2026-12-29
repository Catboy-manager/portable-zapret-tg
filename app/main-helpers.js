function shouldElevate(isAdmin, argv) {
  if (isAdmin) return false;
  return !argv.some((arg) => arg === '--elevated');
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function buildElevateCommand(execPath, args) {
  const file = psQuote(execPath);
  const argList = args.map(psQuote).join(',');
  return `Start-Process -FilePath ${file} -ArgumentList ${argList} -Verb RunAs`;
}

function encodePowerShellCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

// On Windows, spawning powershell.exe directly with `detached: true` creates it with
// DETACHED_PROCESS (no console); Windows PowerShell 5.1 then exits 0 immediately without
// running -File or -Command at all. Spawning powershell.exe with `detached: false` instead
// places it in Electron's kill-on-quit child job, so it dies when app.quit() runs.
// Wrapping in `cmd.exe /c` with `detached: true` solves both: cmd.exe tolerates
// DETACHED_PROCESS, creates powershell.exe outside Electron's job with a hidden console,
// and -EncodedCommand (UTF-16LE base64) keeps cmd.exe arguments free of quotes/metacharacters.
function buildDetachedPowerShellSpawn(input) {
  const opts = input || {};
  let inner;
  if (opts.scriptPath) {
    inner = `& ${psQuote(opts.scriptPath)}`;
  } else if (typeof opts.command === 'string' && opts.command.trim()) {
    inner = opts.command;
  } else {
    throw new Error('scriptPath or command is required');
  }
  return {
    file: 'cmd.exe',
    args: [
      '/d', '/c', 'powershell.exe',
      '-NoLogo', '-NoProfile', '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encodePowerShellCommand(inner),
    ],
    options: { windowsHide: true, detached: true, stdio: 'ignore' },
  };
}

module.exports = {
  shouldElevate,
  buildElevateCommand,
  buildDetachedPowerShellSpawn,
  encodePowerShellCommand,
  psQuote,
};
