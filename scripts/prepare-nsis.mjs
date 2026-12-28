// Use the exact template shipped with our locked Windows Tauri CLI. No edited
// copy of a previously rendered installer or machine-specific paths in Git.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pinned = '444178db4fafc82124a198a1cb087d98b8695ee34d15f4215b3620f684ab7068';

export function template(cli) {
  const start = cli.indexOf('Target {{installer_target}}');
  const end = cli.indexOf(0, start);
  const bytes = cli.subarray(start, end);
  if (start < 0 || end < 0 || sha(bytes) !== pinned)
    throw Error('The locked NSIS template changed. Review maintenance, resources and uninstall before updating the pin.');
  let text = bytes.toString('utf8').replaceAll('\r\n', '\n');
  function replaceOnce(pattern, replacement) {
    const matches = [...text.matchAll(pattern)];
    if (matches.length !== 1) throw Error('Unexpected NSIS template: '+pattern);
    text = text.replace(pattern, () => replacement);
  }
  // Older NSIS uninstallers delete IP databases by name. Never call one as
  // part of an upgrade. Keep the stock page helper functions for WiX detection.
  replaceOnce(/^Page custom PageReinstall PageLeaveReinstall$/gm,
    '!include "{{tauri_dir}}\\nsis\\ipdb.nsh"');
  replaceOnce(/^Section Install$/gm, 'Section Install\n  !insertmacro NextShellCheckLocation');
  // A user can choose Ignore after a failed File instruction. Stop before
  // replacing the uninstaller, and never offer database removal in this case.
  replaceOnce(/^  ; Copy main executable\n  File "\$\{MAINBINARYSRCPATH\}"$/gm,
    '  ClearErrors\n  File "${MAINBINARYSRCPATH}"\n  IfErrors 0 +2\n  Abort "NextShell executable was not installed."');
  replaceOnce(/^  WriteUninstaller "\$INSTDIR\\uninstall\.exe"$/gm,
    '  ClearErrors\n  WriteUninstaller "$INSTDIR\\uninstall.exe"\n  IfErrors 0 +2\n  Abort "NextShell uninstaller was not installed."');
  // Do not pass a registry-sourced old file name to Delete on in-place upgrades.
  replaceOnce(/^  ReadRegStr \$OldMainBinaryName [^\n]+\n[\s\S]*?^  \$\{EndIf\}$/gm,
    '  ; NextShell has a single, fixed executable name.');
  replaceOnce(/^  ; Copy resources\n[\s\S]*?(?=^  ; Copy external binaries)/gm,
    '  ; Stage databases in the installer-private directory only.\n' +
    '  InitPluginsDir\n  SetOutPath "$PLUGINSDIR"\n' +
    '  {{#each resources}}\n    !define /ifndef NEXTSHELL_FULL\n    File /a "{{no-escape @key}}"\n  {{/each}}\n' +
    '  SetOutPath "$INSTDIR"\n\n');
  replaceOnce(/^  ; Delete resources\n[\s\S]*?(?=^  ; Delete external binaries)/gm,
    '  ; IP databases are handled individually after uninstall.\n\n');
  replaceOnce(/^  \{\{#each resources_ancestors\}\}\n[\s\S]*?^  \{\{\/each\}\}$/gm, '');
  replaceOnce(/^  !ifmacrodef NSIS_HOOK_POSTINSTALL$/gm,
    '  !insertmacro NextShellDatabases install\n  !ifmacrodef NSIS_HOOK_POSTINSTALL');
  replaceOnce(/^  !ifmacrodef NSIS_HOOK_POSTUNINSTALL$/gm,
    '  !insertmacro NextShellDatabases uninstall\n  !ifmacrodef NSIS_HOOK_POSTUNINSTALL');
  return text;
}

export function checkFull(directory) {
  // Use the helper's exact release pins. Never derive trusted hashes from a download.
  const source = readFileSync(join(root,'tools/ipdb-installer/src/windows.rs'),'utf8');
  const records = [...source.matchAll(/Database\s*\{\s*name:\s*"([^"]+)",\s*bytes:\s*(\d+),\s*sha256:\s*"([a-f0-9]{64})",\s*\}/g)];
  if (records.length !== 2 || records[0][1] !== 'ip2region.xdb' || records[1][1] !== 'dbip-city-lite.mmdb')
    throw Error('Review Full database release pins in the installer helper.');
  for (const [,name,size,digest] of records) {
    const bytes = readFileSync(join(directory,name));
    if (bytes.length !== Number(size) || sha(bytes) !== digest)
      throw Error('Unreviewed Full database: '+name+'. Verify the payload before changing installer pins.');
  }
}

export function prepare() {
  if (process.platform !== 'win32') return;
  const require = createRequire(import.meta.url);
  const cli = require.resolve('@tauri-apps/cli-win32-x64-msvc');
  if (JSON.parse(readFileSync(join(dirname(cli),'package.json'))).version !== '2.13.1')
    throw Error('Expected @tauri-apps/cli-win32-x64-msvc 2.13.1');
  const source = template(readFileSync(cli));
  if (process.argv.includes('--full')) checkFull(join(root,'resources/ipdb'));
  const out = join(root,'src-tauri/gen/nsis');
  mkdirSync(out,{recursive:true});
  execFileSync('cargo.exe',['build','--locked','--release','--target-dir',out,'-p','nextshell-ipdb-installer'],
    {cwd:root, windowsHide:true, stdio:'inherit'});
  writeFileSync(join(out,'installer.nsi'),source);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === '--check-full' && process.argv.length === 4) checkFull(resolve(process.argv[3]));
  else prepare();
}
