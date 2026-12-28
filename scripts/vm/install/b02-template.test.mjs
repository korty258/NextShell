import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkFull, template} from '../../prepare-nsis.mjs';

test('unknown CLI bytes are rejected', () => {
  assert.throws(() => template(Buffer.from('Target {{installer_target}}\0')), /template changed/);
});

test('the approved Windows CLI template has no maintenance page or direct resource cleanup',
  {skip: process.platform !== 'win32' || process.arch !== 'x64'}, () => {
    const cli = createRequire(import.meta.url).resolve('@tauri-apps/cli-win32-x64-msvc');
    const text = template(readFileSync(cli));
    assert.doesNotMatch(text, /^Page custom PageReinstall|resources_ancestors|Delete .*@key|Delete .*OldMainBinaryName/m);
    assert.match(text, /Section Install\s+!insertmacro NextShellCheckLocation/);
    assert.match(text, /SetOutPath "\$PLUGINSDIR"\s+\{\{#each resources/);
    assert.match(text, /WriteUninstaller .+\s+IfErrors 0 \+2\s+Abort [^]+NextShellDatabases install/);
    assert.equal(text.match(/!insertmacro NextShellDatabases /g).length, 2);
  });

test('Full packaging refuses a substituted payload before bundling', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ns-b02-pin-'));
  const sample = join(directory, 'ip2region.xdb');
  try {
    writeFileSync(sample, 'untrusted');
    assert.throws(() => checkFull(directory), /Unreviewed Full database/);
  } finally {
    unlinkSync(sample);
    rmdirSync(directory);
  }
});
