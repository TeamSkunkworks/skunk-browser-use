import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { parseArgs } from 'util';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';
import { closeAllSessions, getOrCreateSharedToken, startBridge, wss } from '../bridge/server.js';
import { buildTaskResult, parseTasks, selectTasks, summarizeResults } from './lib.js';

const BENCHMARK_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(BENCHMARK_DIR, '..', 'extension');
const FIXTURE_DIR = path.join(BENCHMARK_DIR, 'fixtures');
const DEFAULT_TASKS_FILE = path.join(BENCHMARK_DIR, 'tasks.json');
const DEFAULT_OUT_FILE = path.join(BENCHMARK_DIR, 'results', 'benchmark-results.json');
const DEFAULT_MAX_STEPS = 15;
const DEFAULT_MAX_MINUTES = 3;

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    } catch (_) {
      res.writeHead(400).end();
      return;
    }
    const file = path.join(FIXTURE_DIR, pathname);
    if (!file.startsWith(FIXTURE_DIR + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, body) => {
      if (err) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function launchContext(userDataDir) {
  const extensionArg = EXTENSION_DIR.replaceAll('\\', '/');
  return chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      '--headless=new',
      `--disable-extensions-except=${extensionArg}`,
      `--load-extension=${extensionArg}`,
    ],
  });
}

async function resolveExtensionId(context) {
  const worker = context.serviceWorkers()[0]
    || await context.waitForEvent('serviceworker', { timeout: 15000 });
  return new URL(worker.url()).host;
}

async function installRunner(panel, { extensionId, port, token }) {
  await panel.evaluate(async ({ extensionId, port, token }) => {
    const base = `chrome-extension://${extensionId}`;
    const [{ BridgeClient }, { AgentLoop }, { CdpController }] = await Promise.all([
      import(`${base}/bridge-client.js`),
      import(`${base}/agent/agent-loop.js`),
      import(`${base}/agent/cdp-controller.js`),
    ]);
    const bridgeClient = new BridgeClient({ port, token });
    await bridgeClient.connect();
    const cdpController = new CdpController();
    window.__agyBenchmark = {
      async run({ tabId, goal, limits, model, effort }) {
        const actions = [];
        const loop = new AgentLoop({
          cdpController,
          isScheduled: false,
          maxSteps: limits.maxSteps,
          maxDurationMs: limits.maxDurationMs,
          onStepLog: (entry) => {
            if (entry?.action) actions.push(entry.action);
          },
        });
        try {
          const result = await loop.start({
            goal,
            targetTabId: tabId,
            bridgeClient,
            model,
            effort,
            scope: 'browser',
            vision: true,
            threadContext: [],
            isScheduled: false,
            maxSteps: limits.maxSteps,
            maxDurationMs: limits.maxDurationMs,
          });
          return {
            success: result.success === true,
            reason: result.reason || '',
            message: result.message || '',
            actions,
            metrics: result.metrics,
            error: '',
          };
        } catch (err) {
          return {
            success: false,
            reason: '',
            message: '',
            actions,
            metrics: loop.runMetrics(),
            error: String(err?.message || err),
          };
        }
      },
    };
  }, { extensionId, port, token });
}

async function findTabId(panel, url) {
  return panel.evaluate(async (targetUrl) => {
    const tabs = await chrome.tabs.query({});
    const matches = tabs.filter((tab) => tab.url === targetUrl);
    return matches.length > 0 ? matches[matches.length - 1].id : null;
  }, url);
}

async function evaluateCheck(page, expression) {
  try {
    const value = await page.evaluate(expression);
    return { passed: value === true, error: '' };
  } catch (err) {
    return { passed: false, error: String(err?.message || err) };
  }
}

async function runTask(context, panel, task, { baseUrl, limits, model, effort }) {
  const startedAt = Date.now();
  const page = await context.newPage();
  let run = { success: false, reason: '', message: '', actions: [], metrics: null, error: '' };
  let check = { passed: false, error: '' };
  try {
    await page.goto(new URL(task.start, baseUrl).href);
    const tabId = await findTabId(panel, page.url());
    if (tabId === null) {
      throw new Error(`tab for ${page.url()} was not found in the extension`);
    }
    run = await panel.evaluate(
      ({ tabId, goal, limits, model, effort }) => window.__agyBenchmark.run({ tabId, goal, limits, model, effort }),
      { tabId, goal: task.goal, limits, model, effort },
    );
    check = await evaluateCheck(page, task.check);
  } catch (err) {
    run = { ...run, error: String(err?.message || err) };
  } finally {
    await page.close().catch(() => {});
  }
  return buildTaskResult({ task, run, check, durationMs: Date.now() - startedAt });
}

function formatTaskLine(result) {
  const steps = result.metrics?.steps ?? 0;
  const tokens = result.metrics?.totalTokens ?? 0;
  const seconds = (result.durationMs / 1000).toFixed(1);
  const suffix = result.error ? `  error=${result.error}` : '';
  return `[${result.status}] ${result.id}  steps=${steps}  ${seconds}s  tokens=${tokens}${suffix}`;
}

export async function runBenchmark({ tasks, limits, model, effort, bridgePort = null }) {
  const fixtures = await startFixtureServer();
  const bridge = bridgePort
    ? { port: bridgePort, token: getOrCreateSharedToken(), server: null }
    : await startBridge(0);
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-benchmark-'));
  let context = null;
  const results = [];
  try {
    context = await launchContext(userDataDir);
    const worker = context.serviceWorkers()[0]
      || await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionId = new URL(worker.url()).host;
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await installRunner(panel, { extensionId, port: bridge.port, token: bridge.token });
    for (const task of tasks) {
      const result = await runTask(context, panel, task, { baseUrl: fixtures.baseUrl, limits, model, effort });
      results.push(result);
      console.log(formatTaskLine(result));
    }
  } finally {
    for (const client of wss.clients) client.terminate();
    await context?.close().catch(() => {});
    if (!bridgePort) await closeAllSessions();
    if (bridge.server) await closeServer(bridge.server);
    await closeServer(fixtures.server);
    await fs.promises.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
  return results;
}

function positiveNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`--${name} must be a positive number, got "${value}"`);
  }
  return n;
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tasks: { type: 'string', default: DEFAULT_TASKS_FILE },
      out: { type: 'string', default: DEFAULT_OUT_FILE },
      only: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'max-steps': { type: 'string', default: String(DEFAULT_MAX_STEPS) },
      'max-minutes': { type: 'string', default: String(DEFAULT_MAX_MINUTES) },
      'bridge-port': { type: 'string' },
    },
  });

  const tasksFile = path.resolve(values.tasks);
  const outFile = path.resolve(values.out);
  const tasks = selectTasks(
    parseTasks(JSON.parse(fs.readFileSync(tasksFile, 'utf8'))),
    values.only ? values.only.split(',').map((id) => id.trim()).filter(Boolean) : null,
  );
  const maxSteps = positiveNumber(values['max-steps'], 'max-steps');
  const maxMinutes = positiveNumber(values['max-minutes'], 'max-minutes');
  const bridgePort = values['bridge-port'] ? positiveNumber(values['bridge-port'], 'bridge-port') : null;
  const limits = { maxSteps, maxDurationMs: maxMinutes * 60000 };

  const startedAt = new Date().toISOString();
  const results = await runBenchmark({
    tasks,
    limits,
    model: values.model,
    effort: values.effort,
    bridgePort,
  });
  const finishedAt = new Date().toISOString();

  const payload = {
    schemaVersion: 1,
    startedAt,
    finishedAt,
    config: {
      tasksFile,
      taskCount: tasks.length,
      maxSteps,
      maxMinutes,
      model: values.model ?? null,
      effort: values.effort ?? null,
      bridge: bridgePort ? `external:${bridgePort}` : 'in-process',
    },
    summary: summarizeResults(results),
    results,
  };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);

  const { summary } = payload;
  console.log(`\n${summary.passed}/${summary.total} passed, ${summary.failed} failed, ${summary.errored} errored`);
  console.log(`agent claimed success but check failed: ${summary.agentClaimedButFailed}`);
  console.log(`results: ${outFile}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((err) => {
    console.error('Benchmark failed:', err);
    process.exitCode = 1;
  });
}
