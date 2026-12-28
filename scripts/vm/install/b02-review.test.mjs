import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, review } from './b02-review.mjs';

const XDB = 'ip2region.xdb';
const MMDB = 'dbip-city-lite.mmdb';
const FULL = 'NextShell_0.1.2_x64-full-ipdb-setup.exe';
const LITE = 'NextShell_0.1.3_x64-lite-setup.exe';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const file = bytes => ({ bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) });

// Every byte in these fixtures is synthetic, including all package and payload inputs.
function sample() {
  const installers = { [FULL]: 'mock full installer', [LITE]: 'mock lite installer' };
  const digests = Object.fromEntries(Object.entries(installers).map(([name, bytes]) => [name, sha256(bytes)]));
  const before = { programSha256: sha256('mock full program'), libraries: {
    [XDB]: file('mock xdb payload'), [MMDB]: file('mock mmdb payload'),
  } };
  const after = { programSha256: sha256('mock lite program'), libraries: { [XDB]: null, [MMDB]: before.libraries[MMDB] } };
  const operation = { source: FULL, target: LITE, mode: 'interactive', status: 'installed', exitCode: 0 };
  const libraries = {
    [XDB]: { selected: true, initialFileId: 'fixture-file-1', deleteResult: 'removed', deletedFileId: 'fixture-file-1',
      check: { state: 'verified', file: before.libraries[XDB], fileId: 'fixture-file-1' },
      outcome: 'removed', reason: 'selected-and-verified' },
    [MMDB]: { selected: false, check: null, deleteResult: 'none', outcome: 'retained', reason: 'not-selected' },
  };
  const inputs = {
    [FULL]: { sha256: digests[FULL], programSha256: before.programSha256, resources: before.libraries },
    [LITE]: { sha256: digests[LITE], programSha256: after.programSha256, resources: {} },
  };
  const baseline = { schema: 1, inputs, operation, libraries: Object.fromEntries(
    Object.entries(libraries).map(([name, { selected, outcome, reason }]) => [name, {
      selected, outcome, reason, before: before.libraries[name], after: after.libraries[name],
    }]),
  ) };
  const report = { schema: 1, inputs: digests, operation, before, after, libraries };
  return { report: structuredClone(report), baseline: structuredClone(baseline), digests, installers };
}

function check({ report, baseline, digests }) {
  return evaluate(report, baseline, digests);
}

function reject(result, message) {
  assert.match(result.errors.join('\n'), message);
}

function expectPreserved({ report, baseline }, name, disposition, fields, content = report.before.libraries[name]) {
  Object.assign(report.libraries[name], disposition, fields);
  delete report.libraries[name].deletedFileId;
  Object.assign(baseline.libraries[name], disposition, { after: content });
  report.after.libraries[name] = content;
}

test('reports selected removal and independent default preservation', () => {
  const result = check(sample());
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rows.map(row => [row.name, row.outcome, row.reason]), [
    [XDB, 'removed', 'selected-and-verified'], [MMDB, 'retained', 'not-selected'],
  ]);
});

test('reports protected exceptions, including a same-content replacement', () => {
  for (const reason of ['path-mismatch', 'reparse-point', 'unsafe-link', 'in-use', 'access-denied', 'identity-unverified']) {
    const fixture = sample();
    expectPreserved(fixture, XDB, { outcome: 'skipped', reason }, {
      check: { state: reason, file: null, fileId: null }, deleteResult: 'none',
    });
    const result = check(fixture);
    assert.deepEqual(result.errors, [], reason);
    assert.equal(result.rows[0].reason, reason);
  }
  for (const reason of ['modified', 'identity-changed']) {
    const fixture = sample();
    const content = reason === 'modified' ? file('mock modified content') : fixture.report.before.libraries[XDB];
    expectPreserved(fixture, XDB, { outcome: 'skipped', reason }, {
      check: { state: reason, file: content, fileId: reason === 'modified' ? 'fixture-file-1' : 'fixture-file-2' },
      deleteResult: 'none',
    }, content);
    assert.deepEqual(check(fixture).errors, [], reason);
  }
  for (const reason of ['in-use', 'access-denied']) {
    const fixture = sample();
    expectPreserved(fixture, XDB, { outcome: 'skipped', reason }, { deleteResult: reason });
    assert.deepEqual(check(fixture).errors, []);
  }
});

test('unexpected residue stays a distinct failure when the report claims successful removal', () => {
  const fixture = sample();
  fixture.report.after.libraries[XDB] = fixture.report.before.libraries[XDB];
  const result = check(fixture);
  assert.equal(result.rows[0].outcome, 'unexpected-residue');
  reject(result, /unexpected residue/);
  reject(result, /reported disposition contradicts evidence/);
});

test('blocks unselected removal and every unattended mode', () => {
  const unselected = sample();
  unselected.report.after.libraries[MMDB] = null;
  reject(check(unselected), /protected library changed or disappeared/);
  for (const mode of ['/S', '/P', '/UPDATE']) {
    const fixture = sample();
    fixture.baseline.operation.mode = mode;
    fixture.report.operation.mode = mode;
    reject(check(fixture), /unattended mode cannot record consent/);
    reject(check(fixture), /protected library changed or disappeared/);
    for (const name of [XDB, MMDB]) {
      expectPreserved(fixture, name, { selected: false, outcome: 'retained', reason: 'unattended' }, {
        check: null, deleteResult: 'none',
      });
    }
    assert.deepEqual(check(fixture).errors, [], mode);
  }
});

test('cancelled and failed installations preserve each library and the original program', () => {
  for (const status of ['cancelled', 'failed']) {
    const fixture = sample();
    const result = { status, exitCode: status === 'cancelled' ? 1 : 2 };
    Object.assign(fixture.report.operation, result);
    Object.assign(fixture.baseline.operation, result);
    reject(check(fixture), /cleanup without verified consent and installation/);
    fixture.report.after.programSha256 = fixture.report.before.programSha256;
    for (const name of [XDB, MMDB]) {
      expectPreserved(fixture, name, { outcome: 'skipped', reason: `install-${status}` }, {
        check: null, deleteResult: 'none',
      });
    }
    assert.deepEqual(check(fixture).errors, [], status);
  }
});

test('does not count a missing library as removed or treat an unknown size or digest as a released payload', () => {
  for (const before of [null, file('mock xdb payloae'), { ...file('mock xdb payload'), bytes: 99 }]) {
    const fixture = sample();
    fixture.report.before.libraries[XDB] = before;
    fixture.baseline.libraries[XDB].before = before;
    reject(check(fixture), /cleanup without verified consent and installation/);
    const disposition = before === null ? { outcome: 'absent', reason: 'missing' }
      : { outcome: 'skipped', reason: 'unknown-content' };
    expectPreserved(fixture, XDB, disposition, { check: null, deleteResult: 'none' }, before);
    assert.deepEqual(check(fixture).errors, []);
    if (before === null) {
      fixture.report.after.libraries[XDB] = file('mock unexpected payload');
      assert.equal(check(fixture).rows[0].outcome, 'unexpected-residue');
    }
  }
});

test('rejects contradictory or incomplete evidence despite exit code zero', () => {
  const cases = [
    [f => { delete f.report.before.libraries[XDB]; }, /incomplete or unexpected library inventory/],
    [f => { f.report.after.libraries['extra.xdb'] = null; }, /incomplete or unexpected library inventory/],
    [f => { delete f.report.libraries[XDB].selected; }, /incomplete or invalid library evidence/],
    [f => { delete f.report.libraries[XDB].check; }, /invalid cleanup recheck/],
    [f => { delete f.report.libraries[XDB].initialFileId; }, /invalid cleanup recheck/],
    [f => { f.report.libraries[XDB].check.fileId = 'other'; }, /original identity or fingerprint/],
    [f => { f.report.libraries[XDB].check.file = file('other'); }, /original identity or fingerprint/],
    [f => { f.report.libraries[XDB].deleteResult = 'none'; }, /no recorded successful removal/],
    [f => { delete f.report.libraries[XDB].deletedFileId; }, /receipt lacks the rechecked file identity/],
    [f => { f.report.libraries[XDB].deletedFileId = 'other'; }, /receipt lacks the rechecked file identity/],
    [f => { f.report.libraries[XDB].check = { state: 'in-use', file: null, fileId: null }; }, /deletion attempted/],
    [f => { f.report.libraries[MMDB].reason = 'unattended'; }, /reported disposition contradicts evidence/],
    [f => { f.baseline.libraries[XDB].selected = false; }, /selection differs/],
    [f => { f.report.after.libraries[MMDB] = file('other'); }, /final library fingerprint mismatch/],
    [f => { f.report.before.libraries[MMDB] = file('other'); }, /initial library fingerprint mismatch/],
    [f => { f.report.before.programSha256 = sha256('other'); }, /initial program digest mismatch/],
    [f => { f.report.after.programSha256 = sha256('other'); }, /final program digest mismatch/],
    [f => { delete f.report.inputs[LITE]; }, /recorded installer digest mismatch/],
    [f => { f.report.operation.source = null; }, /recorded operation differs/],
    [f => { f.baseline.inputs[LITE].resources = { [XDB]: file('other') }; }, /invalid trusted installer/],
    [f => { delete f.baseline.inputs[FULL].resources[MMDB]; }, /invalid trusted installer/],
    [f => { f.baseline.inputs['../unsafe.exe'] = f.baseline.inputs[LITE]; }, /invalid trusted installer/],
    [f => { f.baseline.libraries[XDB].reason = 'unknown-content'; }, /disposition differs from trusted plan/],
  ];
  for (const [mutate, expected] of cases) {
    const fixture = sample();
    mutate(fixture);
    reject(check(fixture), expected);
  }
  reject(evaluate(null, null, null), /invalid trusted baseline/);
});

test('offline CLI requires independent local inputs and rejects tampered or missing packages', async t => {
  const fixture = sample();
  const dir = await mkdtemp(path.join(tmpdir(), 'ns-b02-review-'));
  const reportFile = path.join(dir, 'evidence.json');
  const baselineFile = path.join(dir, 'trusted.json');
  const fullFile = path.join(dir, FULL);
  const liteFile = path.join(dir, LITE);
  t.after(async () => {
    for (const name of [reportFile, baselineFile, fullFile, liteFile]) {
      await unlink(name).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(dir);
  });
  await Promise.all([
    writeFile(reportFile, JSON.stringify(fixture.report)),
    writeFile(baselineFile, JSON.stringify(fixture.baseline)),
    writeFile(fullFile, fixture.installers[FULL]),
    writeFile(liteFile, fixture.installers[LITE]),
  ]);
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL('./b02-review.mjs', import.meta.url)),
    reportFile, baselineFile, dir], { encoding: 'utf8' });
  const passed = cli();
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(JSON.parse(passed.stdout).errors, []);
  await writeFile(liteFile, 'modified fixture');
  const failed = cli();
  assert.equal(failed.status, 1, failed.stderr);
  reject(JSON.parse(failed.stdout), /local installer digest mismatch/);
  await unlink(fullFile);
  reject(await review(reportFile, baselineFile, dir), /cannot read local installer .*ENOENT/);
});
