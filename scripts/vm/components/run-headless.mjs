// Starts a private headless process using only an inherited DevTools pipe.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
process.chdir(root);
const installations = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
const browser = [
  ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
].flatMap(parts => installations.map(folder => join(folder, ...parts))).find(existsSync);
if (!browser) throw new Error('Chrome or Edge is required for the headless check.');

await import('./build.mjs');
const work = realpathSync(resolve('target/vm01/components'));
const profile = mkdtempSync(join(work, 'headless-profile-'));
const suites = [
  { file: 'Check.html', title: 'NextShell 组件检查', count: 20 },
  { file: 'Integration.html', title: 'NextShell B01 前端集成检查', count: 37 },
];

let child;
let exit;
try {
  child = spawn(browser, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-background-networking', '--disable-component-update', '--disable-extensions',
    '--disable-sync', '--disable-default-apps', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--user-data-dir=' + profile, '--window-size=1280,900', '--remote-debugging-pipe', 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  exit = new Promise(resolve => child.once('close', resolve));
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const protocol = openProtocol(child);
  const send = protocol.send;
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, args) => send(method, args, sessionId);
    await page('Runtime.enable');
    await page('Runtime.addBinding', { name: 'componentBrowserInput' });
    await page('Network.enable');
    await page('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] });

    protocol.onEvent = message => {
      if (message.method === 'Runtime.bindingCalled' && message.params.name === 'componentBrowserInput') {
        void deliverInput(page, message.params).catch(error => {
          console.error('Browser input failed: ' + error.message);
          process.exitCode = 1;
        });
      }
    };
    for (const suite of suites) {
      await page('Page.navigate', { url: pathToFileURL(join(work, suite.file)).href });
      await checkSuite(page, suite);
    }
  } catch (error) {
    if (stderr) console.error(stderr.trim());
    throw error;
  }
} finally {
  if (child) {
    if (child.exitCode === null && child.signalCode === null) child.stdio[3].end();
    const timeout = setTimeout(() => child.kill(), 3000);
    try {
      await exit;
    } finally {
      clearTimeout(timeout);
    }
  }
  // Clean only this invocation's unique profile inside the build output.
  if (existsSync(profile) && dirname(realpathSync(profile)) === work &&
      realpathSync(profile) === profile) {
    rmSync(profile, { recursive: true, maxRetries: 4, retryDelay: 250 });
  }
}

function openProtocol(browserProcess) {
  const input = browserProcess.stdio[3];
  const pending = new Map();
  let nextId = 0;
  let buffer = '';
  const protocol = {
    onEvent: () => {},
    send(method, params, sessionId) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Headless protocol timed out: ' + method));
        }, 8000);
        pending.set(id, { resolve, reject, timeout });
        input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      });
    },
  };
  const stop = error => {
    for (const { reject, timeout } of pending.values()) {
      clearTimeout(timeout);
      reject(error);
    }
    pending.clear();
  };
  browserProcess.on('error', stop);
  browserProcess.on('exit', code => stop(new Error('Headless browser exited with ' + code)));
  input.on('error', stop);
  browserProcess.stdio[4].setEncoding('utf8').on('data', chunk => {
    const messages = (buffer + chunk).split('\0');
    buffer = messages.pop();
    for (const packet of messages) {
      const message = JSON.parse(packet);
      const request = pending.get(message.id);
      if (!request) {
        protocol.onEvent(message);
        continue;
      }
      pending.delete(message.id);
      clearTimeout(request.timeout);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  return protocol;
}

async function deliverInput(page, { payload, executionContextId }) {
  const { id, method, args } = JSON.parse(payload);
  const inputMethods = new Set([
    'Input.dispatchKeyEvent', 'Input.imeSetComposition', 'Input.insertText',
  ]);
  let error;
  try {
    if (!inputMethods.has(method)) throw new Error('Unexpected fixture input: ' + method);
    await page(method, args);
  } catch (failure) {
    error = failure.message;
  }
  await page('Runtime.evaluate', {
    contextId: executionContextId,
    expression: 'componentBrowserInputCompleted(' + JSON.stringify(id) + ',' + JSON.stringify(error ?? null) + ')',
  });
}

async function checkSuite(page, suite) {
  const deadline = Date.now() + 20_000;
  let snapshot;
  while (Date.now() < deadline) {
    const evaluation = await page('Runtime.evaluate', {
      returnByValue: true,
      expression: `({
        url: location.href, title: document.title,
        checks: [...document.querySelectorAll('#results li')].map(item =>
          ({ ok: item.className === 'pass', text: item.textContent }))
      })`,
    });
    snapshot = evaluation.result.value;
    if (snapshot?.url.endsWith('/' + suite.file) && snapshot.title.startsWith(suite.title + ' · ')) break;
    await delay(100);
  }
  const checks = snapshot?.checks ?? [];
  const passed = checks.filter(check => check.ok).length;
  for (const check of checks) console.log(check.text);
  console.log(suite.title + ' ' + passed + '/' + checks.length);
  if (checks.length !== suite.count || passed !== suite.count ||
      snapshot?.title !== suite.title + ' · ' + suite.count + '/' + suite.count + ' 通过') {
    process.exitCode = 1;
  }
}
