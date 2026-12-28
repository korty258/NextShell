// Guest-only regression for the disposable NextShell Windows tester installation.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual: equal } = require('node:util');

const XDB = 'ip2region.xdb';
const MMDB = 'dbip-city-lite.mmdb';
const LIBRARIES = [XDB, MMDB];
const SCENARIOS = Object.freeze({
  'old-11-default': 3,
  'old-11-custom-library': 4,
  'old-11-remove': 3,
  'old-11-cancel': 3,
  'old-12-default': 3,
  'old-12-custom-library': 4,
  'old-12-remove-one': 3,
  'old-12-cancel': 3,
  'old-lite-retained': 4,
  'old-lite-default': 4,
  'old-lite-cancel': 4,
  'old-11-lite': 3,
  'same-version': 6,
  'silent': 3,
  'passive': 3,
  'silent-update': 3,
  'passive-update': 3,
  'silent-passive': 3,
  'silent-passive-update': 3,
  'update': 3,
  'wrong-folder': 3,
  'unknown-library': 5,
  'confirmation-lock': 3,
  'same-bytes-and-extra': 5,
  'in-use': 3,
  'main-write-failure': 7,
  'shortcut-residue-1': 7,
  'shortcut-residue-2': 7,
  'shortcut-residue-3': 7,
  'junction': 4,
});
module.exports = { SCENARIOS };

const root = __dirname;
const home = 'C:\\Users\\tester';
const local = path.join(home, 'AppData', 'Local');
const roaming = path.join(home, 'AppData', 'Roaming');
const installDir = path.join(local, 'NextShell');
const ipdb = path.join(installDir, 'ipdb');
const program = path.join(installDir, 'nextshell-desktop.exe');
const uninstaller = path.join(installDir, 'uninstall.exe');
const profile = path.join(installDir, 'NextShell', 'data');
const startMenu = path.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const shortcuts = [path.join(home, 'Desktop', 'NextShell.lnk'), path.join(startMenu, 'NextShell.lnk'),
  path.join(startMenu, 'NextShell', 'NextShell.lnk')];
const installKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NextShell';
const customKey = 'Software\\nextshell\\NextShell';
const autostart = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const webviewGuid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
const sentinel = path.join(root, 'outside-ipdb.sentinel');
const extraName = 'b02-extra.sentinel';
const extraPath = path.join(ipdb, extraName);
const programSentinel = path.join(program, 'b02-program-blocker.sentinel');
const cache = new Map();
const issuedIds = new Set();
let extraFixture = null;
let junctionFixture = null;
let programBlocker = null;
const check = (condition, issue) => { if (!condition) throw Error(issue); };
const samePath = (left, right) => typeof left === 'string' && left.toLowerCase() === right.toLowerCase();
const fp = file => file && { bytes: file.bytes, sha256: file.sha256 };
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const errorText = error => String(error.message ?? error).split(/\r?\n/)[0].slice(0, 250);

function lstat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function regular(file, directory = false) {
  const state = lstat(file);
  if (!state) return null;
  check(!state.isSymbolicLink() && (directory ? state.isDirectory() : state.isFile()) &&
    (directory || state.nlink === 1n) && samePath(fs.realpathSync.native(file), file),
  `unexpected file type or redirected path: ${path.basename(file)}`);
  return state;
}

function fileVersion(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function inspect(file, useCache = true) {
  const info = regular(file);
  if (!info) return null;
  check(info.ino > 0n && info.size <= BigInt(Number.MAX_SAFE_INTEGER), 'file identity or size unavailable');
  const fileId = `${info.dev}:${info.ino}`;
  const version = fileVersion(info);
  if (useCache && cache.has(version)) return cache.get(version);
  const fd = fs.openSync(file, 'r');
  try {
    check(fileVersion(fs.fstatSync(fd, { bigint: true })) === version, 'file changed before fingerprint');
    const hashed = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer)) !== 0) hashed.update(buffer.subarray(0, read));
    check(fileVersion(fs.fstatSync(fd, { bigint: true })) === version &&
      fileVersion(regular(file)) === version, 'file changed during fingerprint');
    const measured = { bytes: Number(info.size), sha256: hashed.digest('hex'), fileId };
    cache.set(version, measured);
    return measured;
  } finally { fs.closeSync(fd); }
}

function native(name, args) {
  const p = spawnSync(`C:\\Windows\\System32\\${name}.exe`, args, {
    cwd: root, windowsHide: true, timeout: 10_000, encoding: 'utf8',
  });
  check(!p.error && p.status !== null, `${name} failed`);
  return p;
}

function query(hive, view, key, extra = []) {
  const field = extra[0] === '/ve' ? 'default' : extra[1] ?? '*';
  const p = spawnSync(path.join(root, 'b02-ui.exe'), ['registration', hive, view, key, field],
    { cwd: root, windowsHide: true, timeout: 10_000, encoding: 'utf8' });
  if (p.status === 0) return p.stdout;
  check(!p.error && p.status === 3, 'cannot read registry safely: ' + key + ' ' + field);
  return null;
}

function value(raw, name) {
  return raw?.match(new RegExp(`^\\s*${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'im'))?.[1].trim().replace(/^"|"$/g, '') ?? null;
}

function idleApp() {
  const p = native('tasklist', ['/FO', 'CSV', '/NH']);
  check(p.status === 0 && !/^"nextshell[^"\r\n]*\.exe"/im.test(p.stdout), 'NextShell process already running');
}

function databaseDirectory() {
  regular(installDir, true);
  if (junctionFixture) {
    check(lstat(ipdb)?.isSymbolicLink() && samePath(fs.realpathSync.native(ipdb), junctionFixture) &&
      regular(junctionFixture, true), 'test junction identity changed');
    return junctionFixture;
  }
  regular(ipdb, true);
  return ipdb;
}

const dbState = name => inspect(path.join(databaseDirectory(), name));

function inventory() {
  const databaseDir = databaseDirectory();
  if (lstat(databaseDir)) {
    check(fs.readdirSync(databaseDir).every(name => LIBRARIES.includes(name) || (extraFixture && name === extraName)),
      'unowned contents in ipdb directory');
  }
  const extra = extraFixture ? inspect(extraPath) : null;
  check(equal(extra, extraFixture), 'extra fixture changed or disappeared');
  if (programBlocker) {
    check(regular(program, true) && equal(inspect(programSentinel), programBlocker) &&
      equal(fs.readdirSync(program), [path.basename(programSentinel)]), 'program blocker fixture changed or disappeared');
  }
  const views = ['64', '32'].map(view => query('HKCU', view, installKey));
  const raw = views.find(Boolean);
  const version = value(raw, 'DisplayVersion');
  const location = value(raw, 'InstallLocation');
  const uninstall = value(raw, 'UninstallString');
  const product = value(raw, 'DisplayName');
  check(views.filter(Boolean).every(entry => value(entry, 'DisplayVersion') === version &&
    samePath(value(entry, 'InstallLocation'), installDir) && samePath(value(entry, 'UninstallString'), uninstaller) &&
    value(entry, 'DisplayName') === 'NextShell'), 'uninstall registry is outside the default test path');
  regular(path.join(installDir, 'NextShell'), true);
  regular(profile, true);
  return {
    registered: Boolean(raw), version, location, uninstall, product,
    program: programBlocker ? null : inspect(program), uninstaller: inspect(uninstaller),
    shortcuts: shortcuts.map(file => Boolean(regular(file))),
    libraries: Object.fromEntries(LIBRARIES.map(name => [name, dbState(name)])),
    extra,
    junction: junctionFixture,
    programBlocker,
    vaultPresent: Boolean(lstat(path.join(profile, 'vault.json'))),
    deviceKeyPresent: Boolean(lstat(path.join(profile, '.device.key'))),
  };
}

function emptyInstallation(state) {
  return !state.registered && !state.program && !state.uninstaller && !state.shortcuts.some(Boolean);
}

function observeDesktopShortcut(state) {
  const absent = { observedAt: new Date(), fingerprint: null, target: null };
  if (!state.shortcuts[0]) return absent;
  let fingerprint;
  try { fingerprint = inspect(shortcuts[0]); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!fingerprint) return { ...absent, disappearedBeforeProbe: true };
  const probe = native('WindowsPowerShell\\v1.0\\powershell', ['-NoProfile', '-NonInteractive', '-Command',
    '(New-Object -ComObject WScript.Shell).CreateShortcut("C:\\Users\\tester\\Desktop\\NextShell.lnk").TargetPath']);
  const target = probe.stdout?.trim() || null;
  return { observedAt: new Date(), fingerprint, target, probeExit: probe.status,
    disappearedBeforeProbe: !target && !lstat(shortcuts[0]) };
}

function preflight() {
  for (const directory of ['C:\\Users', home, path.join(home, 'AppData'), local, roaming, path.join(home, 'Desktop'),
    path.join(roaming, 'Microsoft'), path.join(roaming, 'Microsoft', 'Windows'), path.dirname(startMenu), startMenu,
    path.join(startMenu, 'NextShell'), 'C:\\vm-test', root]) regular(directory, true);
  idleApp();
  for (const view of ['64', '32']) {
    check(!query('HKLM', view, installKey) && !query('HKCU', view, installKey), 'pre-existing installation');
    check(!query('HKCU', view, autostart, ['/v', 'NextShell']), 'pre-existing NextShell autostart');
    const registeredPath = value(query('HKCU', view, customKey, ['/ve']), '\\(Default\\)');
    check(registeredPath === null || registeredPath === '(value not set)' || samePath(registeredPath, installDir),
      'registered custom installation directory');
  }
  check(!lstat(ipdb), 'pre-existing ipdb directory');
  if (regular(installDir, true)) {
    check(fs.readdirSync(installDir).every(name => name === 'NextShell'), 'pre-existing files in installation root');
  }
  const state = inventory();
  check(emptyInstallation(state), 'installation preflight is not empty');
  // The old R05 installers try to download a bootstrapper if this registry value is absent.
  const runtime = `Microsoft\\EdgeUpdate\\Clients\\${webviewGuid}`;
  state.webview2 = value(query('HKLM', '64', `Software\\WOW6432Node\\${runtime}`, ['/v', 'pv']), 'pv') ??
    value(query('HKCU', '64', `Software\\${runtime}`, ['/v', 'pv']), 'pv');
  check(/^\d+\.\d+\.\d+\.\d+$/.test(state.webview2 ?? '') && state.webview2 !== '0.0.0.0',
    'WebView2 must already be registered to run the legacy installers offline');
  return state;
}

function launchedUI(row, asset, choices, before) {
  const child = spawn(path.join(root, 'b02-ui.exe'), [row.label, row.mode, asset,
    ...LIBRARIES.map(name => choices[name] ?? 'none')], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const events = row.events = [];
  const lines = createInterface({ input: child.stdout });
  const expected = LIBRARIES.filter(name => Object.hasOwn(choices, name));
  const prompted = [];
  let problem;
  const failed = error => {
    problem ??= error;
    child.kill();
  };
  child.stdin.on('error', failed);
  child.on('error', failed);
  const deadline = setTimeout(() => failed(Error('UI bridge deadline')), 110_000);
  lines.on('line', line => {
    if (problem) return;
    try {
      const [type, ...fields] = line.split('\t');
      check(['root-pid', 'process', 'dialog', 'wizard', 'shot', 'prompt', 'choice-posted', 'exit', 'error'].includes(type), 'invalid UI event');
      events.push({ type, fields });
      if (type === 'error') throw Error(fields[0]);
      if (type === 'prompt') {
        const [name, action, pid] = fields;
        check(expected[prompted.length] === name && choices[name] === action && /^\d+$/.test(pid),
          'missing, out-of-order or unexpected IP prompt');
        const observed = dbState(name);
        check(observed && equal(observed, before.libraries[name]), 'library changed before user confirmation');
        if (name === XDB && row.label === 'confirmation-lock-2') {
          const source = path.join(ipdb, name);
          const attempted = path.join(root, 'during-confirmation.xdb');
          check(!lstat(attempted), 'unexpected confirmation fixture');
          let denied;
          try { fs.renameSync(source, attempted); }
          catch (error) { denied = error.code; }
          if (!denied) {
            fs.renameSync(attempted, source);
            throw Error('the confirmed library could be moved while the prompt was open');
          }
          check(['EPERM', 'EACCES', 'EBUSY'].includes(denied) && !lstat(attempted) && equal(dbState(name), observed),
            'did not establish that the confirmation lock prevented replacement');
          row.replacementAttempt = { name, denied, before: observed, after: dbState(name) };
        }
        prompted.push({ name, action, default: 'no', pid: Number(pid), observed });
        child.stdin.write('go\n');
      }
    } catch (error) { failed(error); }
  });
  return new Promise((resolve, reject) => {
    child.on('close', code => {
      clearTimeout(deadline);
      row.prompts = prompted;
      lines.close();
      if (problem) return reject(problem);
      try {
        const exit = events.filter(event => event.type === 'exit');
        const posted = events.filter(event => event.type === 'choice-posted');
        check(code === 0 && exit.length === 1 && /^\d+$/.test(exit[0].fields[0]), 'UI bridge did not return a process exit code');
        check(prompted.length === expected.length && posted.length === prompted.length &&
          posted.every(({ fields }, index) => fields[0] === prompted[index].name && fields[1] === prompted[index].action &&
            Number(fields[2]) === prompted[index].pid),
        'did not observe all expected per-library choices');
        resolve(Number(exit[0].fields[0]));
      } catch (error) { reject(error); }
    });
  });
}

async function withLockedFile(name, work) {
  const child = spawn(path.join(root, 'b02-ui.exe'), ['hold', name, '-', '-', '-'],
    { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const closed = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => reject(Error('file lock ended before ready')));
    lines.once('line', line => {
      if (line === `locked\t${name}`) resolve();
      else reject(Error('could not acquire test file lock'));
    });
  });
  const deadline = setTimeout(() => child.kill(), 100_000);
  let completed = false;
  try {
    await ready;
    await work();
    completed = true;
  } finally {
    child.stdin.end('release\n');
    const exit = await closed;
    clearTimeout(deadline);
    lines.close();
    if (completed) check(exit === 0, 'file lock was not released cleanly');
  }
}

function makeRunner(manifest, report, initial) {
  let owned;
  let caseRecord;
  const registeredInput = (state, id) => {
    const build = manifest.inputs[id];
    check(state.registered && state.product === 'NextShell' && state.version === `0.1.${id[1]}` &&
      samePath(state.location, installDir) && samePath(state.uninstall, uninstaller) &&
      state.program?.sha256 === build.programSha256 && state.uninstaller, 'installed program or registration mismatch');
  };
  const remember = state => {
    for (const db of Object.values(state.libraries)) if (db) issuedIds.add(db.fileId);
  };
  const ownership = state => {
    if (owned) {
      registeredInput(state, owned.id);
      check(equal(state.program, owned.program) && equal(state.uninstaller, owned.uninstaller), 'installed copy identity changed');
    } else check(emptyInstallation(state), 'unexpected installation before test step');
  };
  const withoutChanges = state => check(state.vaultPresent === initial.vaultPresent &&
    state.deviceKeyPresent === initial.deviceKeyPresent && equal(inspect(sentinel), report.sentinel), 'fixture sentinel or profile presence changed');

  async function operation(kind, id, mode, choices = {}) {
    idleApp();
    const before = inventory();
    ownership(before);
    withoutChanges(before);
    if (kind === 'uninstall') check(owned && owned.id === id, 'uninstall target is not owned');
    const input = manifest.inputs[id];
    const toolFile = path.join(root, input.name);
    check(kind === 'uninstall' || inspect(toolFile)?.sha256 === input.sha256, 'staged installer changed');
    const row = { label: `${caseRecord.id}-${caseRecord.steps.length + 1}`, kind, input: id, mode, choices,
      at: new Date(), before };
    caseRecord.steps.push(row);
    const traceShortcut = caseRecord.id.startsWith('shortcut-residue-');
    if (traceShortcut) row.desktopShortcut = { before: observeDesktopShortcut(before) };
    try {
      row.exit = await launchedUI(row, kind === 'install' ? input.name : 'uninstall', choices, before);
    } finally {
      row.after = inventory();
      row.ended = new Date();
    }
    if (traceShortcut) {
      row.desktopShortcut.first = observeDesktopShortcut(row.after);
      if (kind === 'uninstall') {
        row.initialAfter = row.after;
        await delay(2000);
        row.after = inventory();
      }
    }
    idleApp();
    if (kind === 'uninstall' && row.exit === 0 && !emptyInstallation(row.after)) {
      row.initialAfter ??= row.after;
      const deadline = Date.now() + 10_000;
      // The temporary uninstaller has exited. Give the shell a bounded window
      // to finish its shortcut update, then require the same empty inventory.
      while (!emptyInstallation(row.after) && Date.now() < deadline) {
        await delay(250);
        row.after = inventory();
      }
      row.ended = new Date();
    }
    if (traceShortcut && kind === 'uninstall') {
      row.desktopShortcut.delayed = observeDesktopShortcut(row.after);
      row.ended = new Date();
    }
    const after = row.after;
    withoutChanges(after);
    if (mode === 'wrong-folder' || mode === 'write-failure') {
      check(row.exit !== 0 && equal(after, before) && !lstat(path.join(root, 'wrong-folder')) &&
        !row.events.some(event => event.type === 'process' && event.fields[0] === 'ipdb-helper'),
      'failed installation changed files or reached database processing');
      row.passed = true;
      return;
    }
    check(mode === 'cancel' ? row.exit === 1 : row.exit === 0, 'unexpected installer exit code');
    if (mode === 'cancel') {
      check(row.events.some(event => event.type === 'wizard' && event.fields[0] === 'cancel-welcome') &&
        equal(after, before), 'cancel did not preserve the complete initial inventory');
      row.passed = true;
      return;
    }
    if (kind === 'install') {
      registeredInput(after, id);
      if (id.startsWith('13')) check(!row.events.some(event => event.type === 'process' &&
        ['temp-uninstaller', 'installed-uninstaller'].includes(event.fields[0])), 'a previous uninstaller was observed');
      if (row.label === 'in-use-2' || row.label === 'junction-3') check(row.events.some(event => event.type === 'wizard' &&
        event.fields[0] === 'protection-warning'), 'missing database protection warning');
    } else {
      if (after.shortcuts[0]) {
        row.desktopShortcutResidue = row.desktopShortcut?.delayed ?? observeDesktopShortcut(after);
      }
      check(emptyInstallation(after), 'app, registration or shortcut remained after uninstall');
    }

    row.observed = {};
    for (const name of LIBRARIES) {
      const old = before.libraries[name];
      const final = after.libraries[name];
      const expected = input.resources[name];
      const removed = choices[name] === 'yes' || (kind === 'uninstall' && !id.startsWith('13') && id.endsWith('full'));
      const observed = row.observed[name] = { before: old, after: final };
      if (removed) {
        observed.outcome = final !== null ? 'unexpected-residue' : 'removed';
        check(old && final === null, `${name}: expected owned library removal`);
      } else if (old) {
        observed.outcome = Object.values(manifest.inputs).some(known => equal(known.resources[name], fp(old)))
          ? 'retained' : 'protected-unknown';
        check(equal(final, old), `${name}: protected library changed or disappeared`);
      } else if (kind === 'install' && expected) {
        observed.outcome = 'installed';
        check(equal(fp(final), expected), `${name}: missing or mismatched Full payload`);
      } else {
        observed.outcome = final === null ? 'absent' : 'unexpected-residue';
        check(final === null, `${name}: unexpected new library`);
      }
    }
    remember(after);
    owned = kind === 'install' ? { id, program: after.program, uninstaller: after.uninstaller } : undefined;
    row.passed = true;
  }

  const install = (id, mode = 'silent', choices) => operation('install', id, mode, choices);
  const uninstall = (mode = 'silent', choices) => operation('uninstall', owned.id, mode, choices);
  const bothNo = { [XDB]: 'no', [MMDB]: 'no' };
  const bothYes = { [XDB]: 'yes', [MMDB]: 'yes' };
  const replaceXdb = () => {
    idleApp();
    const before = inventory();
    ownership(before);
    const file = path.join(ipdb, XDB);
    const original = inspect(file, false);
    check(equal(original, before.libraries[XDB]) && issuedIds.has(original?.fileId) &&
      equal(fp(original), manifest.inputs[owned.id].resources[XDB]), 'synthetic replacement target is not an owned release file');
    fs.unlinkSync(file);
    fs.writeFileSync(file, `B02 synthetic replacement ${report.token}\n`, { flag: 'wx' });
    const replacement = dbState(XDB);
    issuedIds.add(replacement.fileId);
    caseRecord.steps.push({ kind: 'synthetic-replacement', name: XDB, before: original, after: replacement, passed: true });
  };
  const upgradeWithCustomLibrary = async oldFull => {
    await install(oldFull);
    replaceXdb();
    await install('13-lite', 'interactive', { [MMDB]: 'no' });
    await uninstall('interactive', { [MMDB]: 'no' });
  };
  const testMainWriteFailure = async () => {
    await install('13-full');
    await uninstall();
    check(!lstat(program), 'program destination already occupied');
    fs.mkdirSync(program);
    fs.writeFileSync(programSentinel, `B02 main program blocker ${report.token}\n`, { flag: 'wx' });
    programBlocker = inspect(programSentinel);
    caseRecord.steps.push({ kind: 'synthetic-program-blocker', before: null, after: programBlocker, passed: true });
    await install('13-lite', 'write-failure');
    check(equal(inspect(programSentinel, false), programBlocker), 'program blocker changed during installation');
    caseRecord.steps.push({ kind: 'synthetic-program-blocker', before: programBlocker, after: null, passed: true });
    fs.unlinkSync(programSentinel);
    fs.rmdirSync(program);
    programBlocker = null;
    await install('13-lite');
    await uninstall();
  };

  const cases = {
    async 'old-11-default'() { await install('11-full'); await install('13-lite', 'interactive', bothNo); await uninstall(); },
    async 'old-11-custom-library'() { await upgradeWithCustomLibrary('11-full'); },
    async 'old-11-remove'() { await install('11-full'); await install('13-lite', 'interactive', bothYes); await uninstall(); },
    async 'old-11-cancel'() { await install('11-full'); await install('13-lite', 'cancel'); await uninstall(); },
    async 'old-12-default'() { await install('12-full'); await install('13-lite', 'interactive', bothNo); await uninstall(); },
    async 'old-12-custom-library'() { await upgradeWithCustomLibrary('12-full'); },
    async 'old-12-remove-one'() {
      await install('12-full');
      await install('13-lite', 'interactive', { [XDB]: 'yes', [MMDB]: 'no' });
      await uninstall('interactive', { [MMDB]: 'yes' });
    },
    async 'old-12-cancel'() { await install('12-full'); await install('13-lite', 'cancel'); await uninstall(); },
    async 'old-lite-retained'() {
      await install('12-full'); await install('12-lite'); await install('13-lite', 'interactive', bothYes); await uninstall();
    },
    async 'old-lite-default'() {
      await install('12-full'); await install('12-lite'); await install('13-lite', 'interactive', bothNo); await uninstall();
    },
    async 'old-lite-cancel'() {
      await install('12-full'); await install('12-lite'); await install('13-lite', 'cancel'); await uninstall();
    },
    async 'old-11-lite'() { await install('11-lite'); await install('13-lite'); await uninstall(); },
    async 'same-version'() {
      await install('13-full'); await install('13-full'); await install('13-lite', 'interactive', bothYes);
      await install('13-lite'); await install('13-full'); await uninstall('interactive', bothYes);
    },
    async silent() { await install('12-full'); await install('13-lite', 'silent'); await uninstall(); },
    async passive() { await install('12-full'); await install('13-lite', 'passive'); await uninstall(); },
    async 'silent-update'() { await install('12-full'); await install('13-lite', 'silent-update'); await uninstall(); },
    async 'passive-update'() { await install('12-full'); await install('13-lite', 'passive-update'); await uninstall(); },
    async 'silent-passive'() { await install('12-full'); await install('13-lite', 'silent-passive'); await uninstall(); },
    async 'silent-passive-update'() {
      await install('12-full'); await install('13-lite', 'silent-passive-update'); await uninstall();
    },
    async update() { await install('12-full'); await install('13-lite', 'update'); await uninstall(); },
    async 'wrong-folder'() { await install('13-full'); await install('13-lite', 'wrong-folder'); await uninstall(); },
    async 'unknown-library'() {
      await install('13-full'); replaceXdb(); await install('13-lite', 'interactive', { [MMDB]: 'no' });
      await install('13-full'); await uninstall('interactive', { [MMDB]: 'yes' });
    },
    async 'confirmation-lock'() {
      await install('12-full');
      await install('13-lite', 'interactive', { [XDB]: 'yes', [MMDB]: 'no' });
      await uninstall();
    },
    async 'same-bytes-and-extra'() {
      await install('12-full');
      const original = dbState(XDB);
      const outside = path.join(root, 'self-supplied.xdb');
      fs.copyFileSync(path.join(ipdb, XDB), outside, fs.constants.COPYFILE_EXCL);
      const source = inspect(outside);
      check(equal(fp(source), fp(original)) && source.fileId !== original.fileId, 'self-supplied source did not copy release bytes');
      await uninstall();
      if (!regular(installDir, true)) fs.mkdirSync(installDir);
      fs.mkdirSync(ipdb);
      fs.copyFileSync(outside, path.join(ipdb, XDB), fs.constants.COPYFILE_EXCL);
      const selfSupplied = dbState(XDB);
      check(equal(fp(selfSupplied), fp(original)) && selfSupplied.fileId !== original.fileId, 'invalid same-content fixture');
      issuedIds.add(selfSupplied.fileId);
      fs.writeFileSync(extraPath, `B02 extra file ${report.token}\n`, { flag: 'wx' });
      extraFixture = inspect(extraPath);
      caseRecord.steps.push({ kind: 'synthetic-same-content', name: XDB, source, original, selfSupplied,
        extra: extraFixture, passed: true });
      await install('13-lite', 'interactive', { [XDB]: 'no' });
      await uninstall();
      check(equal(inspect(outside, false), source) && equal(inspect(extraPath, false), extraFixture),
        'fixture changed after switching to Lite and uninstalling');
      fs.unlinkSync(extraPath);
      extraFixture = null;
    },
    async 'in-use'() {
      await install('12-full');
      await withLockedFile(XDB, () => install('13-lite', 'interactive', { [MMDB]: 'no' }));
      caseRecord.steps.at(-1).locked = XDB;
      await uninstall();
    },
    'main-write-failure': testMainWriteFailure,
    'shortcut-residue-1': testMainWriteFailure,
    'shortcut-residue-2': testMainWriteFailure,
    'shortcut-residue-3': testMainWriteFailure,
    async junction() {
      await install('12-full');
      const original = inventory().libraries;
      const outside = path.join(root, 'junction-target');
      check(!lstat(outside), 'junction fixture directory already exists');
      fs.renameSync(ipdb, outside);
      fs.symlinkSync(outside, ipdb, 'junction');
      junctionFixture = outside;
      check(equal(inventory().libraries, original), 'junction target did not preserve the original fixtures');
      caseRecord.steps.push({ kind: 'synthetic-junction', target: outside, libraries: original, passed: true });
      await install('13-lite', 'interactive');
      await uninstall();
      check(equal(inventory().libraries, original), 'junction target changed after install or uninstall');
      fs.rmdirSync(ipdb);
      fs.renameSync(outside, ipdb);
      junctionFixture = null;
    },
  };

  return async id => {
    caseRecord = { id, steps: [] };
    report.scenarios.push(caseRecord);
    issuedIds.clear();
    await cases[id]();
    const remaining = inventory();
    check(!owned && emptyInstallation(remaining), 'case did not uninstall its owned copy');
    for (const [name, observed] of Object.entries(remaining.libraries)) {
      if (!observed) continue;
      const file = path.join(ipdb, name);
      check(issuedIds.has(observed.fileId) && equal(inspect(file, false), observed), 'refusing to clear unowned fixture');
      fs.unlinkSync(file);
    }
    if (regular(ipdb, true)) fs.rmdirSync(ipdb);
    caseRecord.cleanup = inventory();
    check(emptyInstallation(caseRecord.cleanup) && !lstat(ipdb), 'case cleanup did not restore empty installation');
    caseRecord.passed = true;
  };
}

function readManifest(expected) {
  const raw = fs.readFileSync(path.join(root, 'manifest.json'));
  check(digest(expected) && hash(raw) === expected, 'guest manifest digest mismatch');
  const manifest = JSON.parse(raw);
  check(manifest.schema === 1 && Array.isArray(manifest.scenarios) && manifest.scenarios.length > 0 &&
    new Set(manifest.scenarios).size === manifest.scenarios.length &&
    manifest.scenarios.every(id => Object.hasOwn(SCENARIOS, id)), 'invalid scenario manifest');
  for (const name of ['node.exe', 'b02-ui.exe', 'b02-guest.cjs']) {
    check(digest(manifest.runtime?.[name]) && inspect(path.join(root, name))?.sha256 === manifest.runtime[name], 'runtime digest mismatch');
  }
  return manifest;
}

async function main() {
  const identity = /^C:\\vm-test\\NS012-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(root);
  check(process.platform === 'win32' && identity && os.userInfo().username.toLowerCase() === 'tester' &&
    samePath(os.homedir(), home) && samePath(process.env.LOCALAPPDATA, local) && samePath(process.env.APPDATA, roaming),
  'refusing non-dedicated tester guest or profile');
  const expected = process.argv[2];
  const report = { schema: 1, token: identity[1], manifestSha256: expected, started: new Date(),
    evidence: 'external observations of the window, process and file state', inputs: {}, scenarios: [], shots: [] };
  try {
    const manifest = readManifest(expected);
    report.preflight = preflight();
    for (const id of ['11-lite', '11-full', '12-lite', '12-full', '13-lite', '13-full']) {
      const input = manifest.inputs[id];
      const suffix = id.endsWith('lite') ? 'lite' : 'full-ipdb';
      check(input?.name === `NextShell_0.1.${id[1]}_x64-${suffix}-setup.exe` && digest(input.sha256) &&
        digest(input.programSha256), 'invalid installer input');
      const measured = inspect(path.join(root, input.name));
      check(measured?.sha256 === input.sha256, 'staged installer digest mismatch');
      report.inputs[id] = measured.sha256;
    }
    fs.writeFileSync(sentinel, `B02 outside install root ${report.token}\n`, { flag: 'wx' });
    report.sentinel = inspect(sentinel);
    const run = makeRunner(manifest, report, report.preflight);
    for (const id of manifest.scenarios) await run(id);
    report.complete = true;
  } catch (error) {
    report.failure = errorText(error);
  } finally {
    if (report.preflight) {
      try {
        const final = inventory();
        report.cleanup = { empty: emptyInstallation(final) && !lstat(ipdb), final };
      } catch (error) { report.cleanup = { empty: false, failure: errorText(error) }; }
    }
    for (const { steps } of report.scenarios) {
      for (const { events = [] } of steps) {
        for (const { type, fields: [name] } of events) {
          if (type !== 'shot' || !/^[a-z0-9-]{1,80}\.png$/.test(name)) continue;
          const info = regular(path.join(root, name));
          if (info && info.size <= 1_000_000n) report.shots.push({ name, png: fs.readFileSync(path.join(root, name), 'base64') });
        }
      }
    }
    report.ended = new Date();
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report), { flag: 'wx' });
  }
}

if (require.main === module) main().catch(() => { process.exitCode = 1; });
