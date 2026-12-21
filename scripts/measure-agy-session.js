import { pathToFileURL } from 'url';
import { spawnSync } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { AgySession, retryPendingCleanup } from '../bridge/backends/agy-session.js';
import { findAgyPath, readAgyVersion } from '../bridge/backends/agy-client.js';

const MIB = 1024 * 1024;

function parseOptions(argv) {
  const options = { label: 'run', settleMs: 4000, timeoutMs: 60000 };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    if (key === '--label') options.label = value;
    else if (key === '--settle-ms' || key === '--timeout-ms') {
      const ms = Number(value);
      if (value.trim() === '' || !Number.isFinite(ms) || ms < 0 || ms > 2 ** 31 - 1) {
        throw new Error(`invalid option: ${key} ${value}`);
      }
      options[key === '--settle-ms' ? 'settleMs' : 'timeoutMs'] = ms;
    }
    else throw new Error(`unknown option: ${key}`);
  }
  return options;
}

function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processTreeScript(rootPid) {
  return `
$procs = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,PrivatePageCount
$set = New-Object System.Collections.Generic.HashSet[int]
[void]$set.Add(${rootPid})
do { $added = 0; foreach ($p in $procs) { if ($set.Contains([int]$p.ParentProcessId) -and -not $set.Contains([int]$p.ProcessId)) { [void]$set.Add([int]$p.ProcessId); $added++ } } } while ($added -gt 0)
$tree = @($procs | Where-Object { $set.Contains([int]$_.ProcessId) })
$groups = @($tree | Group-Object Name | ForEach-Object { [pscustomobject]@{ name = $_.Name; count = $_.Count } })
[pscustomobject]@{ count = $tree.Count; privateBytes = [long](($tree | Measure-Object PrivatePageCount -Sum).Sum); byName = $groups } | ConvertTo-Json -Compress -Depth 3
`;
}

export function processTree(rootPid, { run = spawnSync, platform = process.platform } = {}) {
  if (platform !== 'win32') return null;
  try {
    const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', processTreeScript(rootPid)], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (result?.error || result?.status !== 0 || typeof result?.stdout !== 'string') return null;
    const tree = JSON.parse(result.stdout);
    const groups = Array.isArray(tree?.byName) ? tree.byName : tree?.byName ? [tree.byName] : null;
    if (!groups) return null;
    return {
      count: tree.count,
      privateMB: Math.round(tree.privateBytes / MIB),
      byName: Object.fromEntries(groups.map(({ name, count }) => [name, count])),
    };
  } catch {
    return null;
  }
}

async function measure(options) {
  const agyPath = findAgyPath();
  const session = new AgySession({ agyPath });
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let initPayload = null;
  try {
    await session.start();
    session.proc.stdout.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      let index = buffer.search(/\r?\n/);
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + (buffer[index] === '\r' ? 2 : 1));
        const event = parseJson(line);
        if (!initPayload && event?.event === 'init') initPayload = event.init ?? {};
        index = buffer.search(/\r?\n/);
      }
    });

    const deadline = Date.now() + options.timeoutMs;
    while (!initPayload) {
      if (session.dead) throw new Error('agy session ended before its init event');
      if (Date.now() > deadline) throw new Error(`no init event within ${options.timeoutMs}ms`);
      await sleep(50);
    }
    await sleep(options.settleMs);

    const exitedDuringSettle = session.dead || !session.proc;
    const report = {
      label: options.label,
      isolateHome: session.isolateHome,
      agyVersion: readAgyVersion(agyPath),
      initMs: session.initWaitMs,
      tools: Array.isArray(initPayload.tools) ? initPayload.tools.length : null,
      processes: exitedDuringSettle ? null : processTree(session.proc.pid),
      settleMs: options.settleMs,
    };
    if (exitedDuringSettle) report.note = 'agy가 대기 중 종료됨';
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await session.close();
    await sleep(1000);
    retryPendingCleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve().then(() => measure(parseOptions(process.argv.slice(2)))).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
