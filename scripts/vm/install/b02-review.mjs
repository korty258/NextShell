import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';

const LIBRARIES = ['ip2region.xdb', 'dbip-city-lite.mmdb'];
const INSTALLER = /^NextShell_0\.1\.[123]_x64-(lite|full-ipdb)-setup\.exe$/;
const CANDIDATE_LITE = 'NextShell_0.1.3_x64-lite-setup.exe';
const MODES = ['interactive', '/S', '/P', '/UPDATE'];
const BLOCKED_CHECKS = [
  'path-mismatch', 'reparse-point', 'unsafe-link', 'in-use', 'access-denied', 'identity-unverified',
];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, names) => object(value) && equal(Object.keys(value).sort(), [...names].sort());
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fileId = value => typeof value === 'string' && value.trim().length > 0;
const fingerprint = value => keys(value, ['bytes', 'sha256']) &&
  Number.isSafeInteger(value.bytes) && value.bytes >= 0 && digest(value.sha256);
const snapshot = value => value === null || fingerprint(value);

function baselineErrors(baseline) {
  if (baseline?.schema !== 1 || !object(baseline.inputs)) return ['invalid trusted baseline'];
  const errors = [];
  for (const [name, input] of Object.entries(baseline.inputs)) {
    const edition = INSTALLER.exec(name)?.[1];
    if (!edition || !digest(input?.sha256) || !digest(input?.programSha256) ||
        !keys(input.resources, edition === 'lite' ? [] : LIBRARIES) ||
        !Object.values(input.resources).every(file => fingerprint(file) && file.bytes > 0)) {
      errors.push(`invalid trusted installer or payload: ${name}`);
    }
  }

  const op = baseline.operation;
  if (!object(op) || op.target !== CANDIDATE_LITE || !Object.hasOwn(baseline.inputs, op.target) ||
      !(op.source === null || (typeof op.source === 'string' && Object.hasOwn(baseline.inputs, op.source))) ||
      !MODES.includes(op.mode) || !['installed', 'cancelled', 'failed'].includes(op.status) ||
      !Number.isSafeInteger(op.exitCode) || (op.exitCode === 0) !== (op.status === 'installed')) {
    errors.push('invalid trusted operation');
  }
  if (!keys(baseline.libraries, LIBRARIES)) return [...errors, 'incomplete trusted library expectations'];
  for (const name of LIBRARIES) {
    const row = baseline.libraries[name];
    if (typeof row?.selected !== 'boolean' || !snapshot(row.before) || !snapshot(row.after) ||
        !['retained', 'removed', 'skipped', 'absent'].includes(row.outcome) ||
        typeof row.reason !== 'string' || !row.reason) {
      errors.push(`invalid trusted library expectation: ${name}`);
    }
  }
  return errors;
}

function assessLibrary({ before, after, operation, decision, knownPayload, require }) {
  const { selected, initialFileId, check, deleteResult, deletedFileId } = decision;
  const unchanged = (outcome, reason, expected = before) => {
    require(equal(after, expected), 'protected library changed or disappeared');
    return { outcome, reason };
  };

  const unattended = operation.mode !== 'interactive';
  require(!unattended || !selected, 'unattended mode cannot record consent');
  require(deleteResult === 'removed' || deletedFileId === undefined,
    'removed file identity recorded without successful deletion');
  if (before === null && after !== null) return { outcome: 'unexpected-residue', reason: 'appeared' };

  if (unattended || !selected || operation.status !== 'installed' || !before || !knownPayload) {
    require(check === null && deleteResult === 'none', 'cleanup without verified consent and installation');
    if (before === null) return unchanged('absent', 'missing');
    if (operation.status !== 'installed') return unchanged('skipped', `install-${operation.status}`);
    if (unattended) return unchanged('retained', 'unattended');
    if (!selected) return unchanged('retained', 'not-selected');
    return unchanged('skipped', 'unknown-content');
  }

  if (!fileId(initialFileId) || !keys(check, ['state', 'file', 'fileId']) || !snapshot(check.file)) {
    require(false, 'missing or invalid cleanup recheck');
    return null;
  }
  if (check.state !== 'verified') {
    require(deleteResult === 'none', 'deletion attempted after failed recheck');
    if (check.state === 'modified' || check.state === 'identity-changed') {
      require(fingerprint(check.file) && fileId(check.fileId) && (check.state === 'modified'
        ? check.fileId === initialFileId && !equal(check.file, before)
        : check.fileId !== initialFileId),
        'replacement or modification evidence is missing');
      return unchanged('skipped', check.state, check.file);
    }
    require(BLOCKED_CHECKS.includes(check.state) && check.file === null && check.fileId === null,
      'invalid blocked recheck');
    return unchanged('skipped', check.state);
  }

  require(check.fileId === initialFileId && equal(check.file, before),
    'verified recheck differs from original identity or fingerprint');
  if (deleteResult === 'in-use' || deleteResult === 'access-denied') {
    return unchanged('skipped', deleteResult);
  }
  if (after !== null) return { outcome: 'unexpected-residue', reason: 'selected-file-remains' };
  require(deleteResult === 'removed', 'file absence has no recorded successful removal');
  require(fileId(deletedFileId) && deletedFileId === check.fileId,
    'removal receipt lacks the rechecked file identity');
  return { outcome: 'removed', reason: 'selected-and-verified' };
}

/**
 * The caller supplies the independently trusted plan and measured installer digests.
 * Both documents use schema: 1 and operation: { source, target, mode, status, exitCode }.
 * Installer filenames identify source and target. A null source expects no initial program.
 * The trusted inputs map installer filenames to { sha256, programSha256, resources }.
 * The report inputs map the same filenames to their observed installer SHA-256 strings.
 * The report before/after each contain { programSha256, libraries }. The trusted libraries
 * map each filename to { before, after, selected, outcome, reason }. Library fingerprints
 * contain { bytes, sha256 }. A null fingerprint records absence.
 * The report libraries map each filename to { selected, outcome, reason, check, deleteResult }.
 * Use check: null and deleteResult: 'none' when cleanup was not reached. A cleanup recheck
 * records { state, file, fileId } and the library decision records initialFileId. A verified
 * recheck attests to the safe path. The success receipt records deletedFileId, matching the
 * same opaque file ID. See the synthetic cases in b02-review.test.mjs for complete examples.
 */
export function evaluate(report, baseline, inputDigests) {
  const errors = baselineErrors(baseline);
  const rows = [];
  if (errors.length) return { rows, errors };

  const trustedDigests = Object.fromEntries(Object.entries(baseline.inputs)
    .map(([name, input]) => [name, input.sha256]));
  if (!equal(inputDigests, trustedDigests)) errors.push('local installer digest mismatch');
  if (!equal(report?.inputs, trustedDigests)) errors.push('recorded installer digest mismatch');
  if (report?.schema !== 1 || !equal(report.operation, baseline.operation)) {
    errors.push('recorded operation differs from trusted plan');
  }
  const operation = baseline.operation;
  const beforeProgram = operation.source === null ? null : baseline.inputs[operation.source].programSha256;
  const afterProgram = operation.status === 'installed' ? baseline.inputs[operation.target].programSha256 : beforeProgram;
  if (report?.before?.programSha256 !== beforeProgram) errors.push('initial program digest mismatch');
  if (report?.after?.programSha256 !== afterProgram) errors.push('final program digest mismatch');
  if (![report?.before?.libraries, report?.after?.libraries, report?.libraries].every(value => keys(value, LIBRARIES))) {
    return { rows, errors: [...errors, 'incomplete or unexpected library inventory'] };
  }

  for (const name of LIBRARIES) {
    const before = report.before.libraries[name];
    const after = report.after.libraries[name];
    const decision = report.libraries[name];
    const expected = baseline.libraries[name];
    const require = (ok, issue) => { if (!ok) errors.push(`${name}: ${issue}`); };
    if (!snapshot(before) || !snapshot(after) || typeof decision?.selected !== 'boolean') {
      require(false, 'incomplete or invalid library evidence');
      continue;
    }
    require(equal(before, expected.before), 'initial library fingerprint mismatch');
    require(equal(after, expected.after), 'final library fingerprint mismatch');
    require(decision.selected === expected.selected, 'selection differs from trusted plan');
    const knownPayload = before !== null && Object.values(baseline.inputs)
      .some(input => equal(input.resources[name], before));
    const disposition = assessLibrary({ before, after, operation, decision, knownPayload, require });
    if (!disposition) continue;
    const { outcome, reason } = disposition;
    require(outcome !== 'unexpected-residue', `unexpected residue (${reason})`);
    require(outcome === expected.outcome && reason === expected.reason, 'disposition differs from trusted plan');
    require(outcome === decision.outcome && reason === decision.reason, 'reported disposition contradicts evidence');
    rows.push({ name, selected: decision.selected, before, after, outcome, reason });
  }
  return { rows, errors };
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function review(reportFile, baselineFile, inputDirectory) {
  const read = async file => JSON.parse(await readFile(file, 'utf8'));
  const [report, baseline] = await Promise.all([read(reportFile), read(baselineFile)]);
  const errors = baselineErrors(baseline);
  if (errors.length) return { rows: [], errors };
  const inputDigests = {};
  for (const name of Object.keys(baseline.inputs)) {
    try {
      inputDigests[name] = await hashFile(path.join(inputDirectory, name));
    } catch (error) {
      errors.push(`cannot read local installer ${name}: ${error.code ?? error.message}`);
    }
  }
  const result = evaluate(report, baseline, inputDigests);
  result.errors.unshift(...errors);
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let result;
  try {
    if (process.argv.length !== 5) {
      throw new Error('Usage: node b02-review.mjs <report.json> <trusted-baseline.json> <installer-directory>');
    }
    result = await review(...process.argv.slice(2));
  } catch (error) {
    result = { rows: [], errors: [error.message] };
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.errors.length) process.exitCode = 1;
}
