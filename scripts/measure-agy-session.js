import { isMainModule } from '../bridge/core/main-module.js';
import { spawnSync } from 'node:child_process';
import { basename, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { AgySession, retryPendingCleanup } from '../bridge/backends/agy-session.js';
import { findAgyPath, readAgyVersion } from '../bridge/backends/agy-client.js';

const MIB = 1024 * 1024;

const USAGE = 'Usage: node scripts/measure-agy-session.js [--label NAME] [--settle-ms MS] [--timeout-ms MS] [--help|-h]';

function parseOptions(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const options = { label: 'run', settleMs: 4000, timeoutMs: 60000 };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${key}\n${USAGE}`);
    if (key === '--label') options.label = value;
    else if (key === '--settle-ms' || key === '--timeout-ms') {
      const ms = Number(value);
      if (value.trim() === '' || !Number.isFinite(ms) || ms < 0 || ms > 2 ** 31 - 1) {
        throw new Error(`invalid option: ${key} ${value}`);
      }
      options[key === '--settle-ms' ? 'settleMs' : 'timeoutMs'] = ms;
    }
    else throw new Error(`unknown option: ${key}\n${USAGE}`);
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

function posixProcessTree(rootPid, run) {
  const result = run('ps', ['-axo', 'pid=,ppid=,rss=,comm='], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (result?.error || result?.status !== 0 || typeof result?.stdout !== 'string') return null;
  const rows = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKiB: Number(match[3]),
      name: basename(match[4].trim()),
    });
  }
  const set = new Set([rootPid]);
  let added = true;
  while (added) {
    added = false;
    for (const row of rows) {
      if (set.has(row.ppid) && !set.has(row.pid)) {
        set.add(row.pid);
        added = true;
      }
    }
  }
  const tree = rows.filter((row) => set.has(row.pid));
  if (tree.length === 0) return null;
  const byName = {};
  let totalRssKiB = 0;
  for (const row of tree) {
    totalRssKiB += row.rssKiB;
    byName[row.name] = (byName[row.name] ?? 0) + 1;
  }
  return {
    count: tree.length,
    privateMB: Math.round(totalRssKiB / 1024),
    byName,
  };
}

function powershellPath() {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function processTree(rootPid, { run = spawnSync, platform = process.platform } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  try {
    if (platform !== 'win32') return posixProcessTree(rootPid, run);
    const result = run(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', processTreeScript(rootPid)], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (result?.error || result?.status !== 0 || typeof result?.stdout !== 'string') return null;
    const tree = JSON.parse(result.stdout);
    if (!tree || tree.count === 0) return null;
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
      await delay(50);
    }
    await delay(options.settleMs);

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
    await delay(1000);
    retryPendingCleanup();
  }
}

if (isMainModule(import.meta.url)) {
  Promise.resolve().then(() => {
    const options = parseOptions(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
      return;
    }
    return measure(options);
  }).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
