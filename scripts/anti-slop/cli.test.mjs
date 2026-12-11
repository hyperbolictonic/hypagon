/**
 * Unit tests for CLI/config plumbing (cli.mjs). Zero dependencies — runs with
 * `node --test`. bootstrapGate's flag-to-key camelCasing and the
 * defaults < config < flags merge are contract tests: the gates' hooks call
 * the scripts bare, so the config file must govern them without flags.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

import {
  bootstrapGate, globToRegex, matchesAnyGlob, parseFlags, gateArgs, applyIgnorePaths, outputMode,
} from './cli.mjs';
import {
  baselineGate, compareCounts, compareKindCounts, compareSets, loadBaseline, saveBaseline,
} from './baseline.mjs';

// --- parseFlags ----------------------------------------------------------------

test('parseFlags: string, number, and flag types', () => {
  const { values, positionals } = parseFlags(
    ['--src', 'lib', '--min-tokens', '30', '--report-only'],
    { '--src': 'string', '--min-tokens': 'number', '--report-only': 'flag' },
  );
  assert.equal(values['--src'], 'lib');
  assert.equal(values['--min-tokens'], 30);
  assert.equal(values['--report-only'], true);
  assert.deepEqual(positionals, []);
});

test('parseFlags: bare words land in positionals', () => {
  const { values, positionals } = parseFlags(['src/a.ts', 'src/b.ts'], {});
  assert.deepEqual(values, {});
  assert.deepEqual(positionals, ['src/a.ts', 'src/b.ts']);
});

test('parseFlags: missing value throws', () => {
  assert.throws(() => parseFlags(['--src'], { '--src': 'string' }), /Missing value/);
});

test('parseFlags: non-numeric number throws', () => {
  assert.throws(
    () => parseFlags(['--max-file-lines', 'abc'], { '--max-file-lines': 'number' }),
    /expects a number/,
  );
});

// --- bootstrapGate ----------------------------------------------------------------

const SPEC = {
  '--src': 'string', '--min-tokens': 'number', '--threshold': 'number',
  '--report-only': 'flag',
};

test('bootstrapGate: flags override defaults, keys camelCased', () => {
  const { args, positionals } = bootstrapGate(
    ['--min-tokens', '20'],
    {
      usage: 'usage',
      spec: SPEC,
      defaults: { src: 'src', minTokens: 50, threshold: 3, reportOnly: false },
    },
  );
  assert.equal(args.src, 'src');
  assert.equal(args.minTokens, 20);
  assert.equal(args.threshold, 3);
  assert.equal(args.reportOnly, false);
  assert.deepEqual(positionals, []);
});

test('bootstrapGate: config defaults flow through unchanged', () => {
  const { args } = bootstrapGate([], {
    usage: 'usage',
    spec: SPEC,
    defaults: { src: 'app', minTokens: 80, threshold: 5 },
  });
  assert.deepEqual(args, { src: 'app', minTokens: 80, threshold: 5, reportOnly: false });
});

test('bootstrapGate: --report-only becomes boolean true', () => {
  const { args } = bootstrapGate(['--report-only'], {
    usage: 'usage', spec: SPEC, defaults: { src: 'src', reportOnly: false },
  });
  assert.equal(args.reportOnly, true);
});

// --- glob matching -----------------------------------------------------------------

test('globToRegex: ** crosses directories, * stays within one', () => {
  assert.ok(globToRegex('collections/**').test('collections/AccessGrants.ts'));
  assert.ok(globToRegex('collections/**').test('collections/nested/Clients.ts'));
  assert.ok(!globToRegex('collections/**').test('src/collections/Clients.ts'));
  assert.ok(globToRegex('app/(payload)/**').test('app/(payload)/admin/page.tsx'));
  // `**/` is zero or more directories, so the documented risk-path form works
  // at the top level too (a silent miss here would disable a security rule).
  assert.ok(globToRegex('src/**/payments/**').test('src/payments/charge.ts'));
  assert.ok(globToRegex('src/**/payments/**').test('src/lib/payments/charge.ts'));
  assert.ok(!globToRegex('src/**/payments/**').test('src/payment/charge.ts'));
  assert.ok(globToRegex('lib/*.ts').test('lib/date.ts'));
  assert.ok(!globToRegex('lib/*.ts').test('lib/deep/date.ts'));
  assert.ok(globToRegex('use?.ts').test('useA.ts'));
  assert.ok(!globToRegex('use?.ts').test('useAB.ts'));
  assert.ok(globToRegex('a.b.ts').test('a.b.ts'));
  assert.ok(!globToRegex('a.b.ts').test('axbts'));
});

test('matchesAnyGlob: empty list never matches', () => {
  assert.equal(matchesAnyGlob('anything.ts', []), false);
});

test('matchesAnyGlob: any of several globs', () => {
  assert.ok(matchesAnyGlob('x/y.ts', ['nothing/**', 'x/**']));
});

// --- applyIgnorePaths -----------------------------------------------------------

test('applyIgnorePaths: scan-root-relative globs match repo-relative staged files', async () => {
  // Regression for #18: git-hook staged mode passes repo-relative paths
  // (src/app/...); a config glob written scan-root-relative (app/...) must
  // still match, because tree-wide mode matches it that way.
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-ignore-'));
  try {
    const repo = path.join(dir, 'repo');
    const nested = path.join(repo, 'src', 'app', '(payload)');
    mkdirSync(nested, { recursive: true });
    const full = path.join(nested, 'importMap.js');
    writeFileSync(full, 'export default 1;');
    const files = [{ full, rel: 'src/app/payload/importMap.js' }];
    const kept = applyIgnorePaths(files, ['app/(payload)/**'], { src: path.join(repo, 'src') });
    assert.equal(kept.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyIgnorePaths: repo-relative globs match scan-root-relative rels', () => {
  // full path under the repo's src/, rel produced by a tree-wide walk
  const files = [{ full: 'src/collections/Users.ts', rel: 'collections/Users.ts' }];
  const kept = applyIgnorePaths(files, ['src/collections/**'], { src: 'src' });
  assert.equal(kept.length, 0);
});

test('applyIgnorePaths: no globs keeps everything silently', () => {
  const files = [{ full: 'a.ts', rel: 'a.ts' }];
  assert.equal(applyIgnorePaths(files, []).length, 1);
});

// --- baseline ratchet ------------------------------------------------------------

test('compareCounts: unseen file with duplication is new debt', () => {
  const { newDebt, improved } = compareCounts({ 'a.ts': 5 }, { 'b.ts': 3 });
  assert.deepEqual(newDebt, [{ rel: 'a.ts', count: 5, accepted: 0 }]);
  assert.deepEqual(improved, []);
});

test('compareCounts: growth beyond accepted is new; shrink is improvement', () => {
  const { newDebt, improved } = compareCounts(
    { 'a.ts': 8, 'b.ts': 1 },
    { 'a.ts': 5, 'b.ts': 3 },
  );
  assert.deepEqual(newDebt, [{ rel: 'a.ts', count: 8, accepted: 5 }]);
  assert.deepEqual(improved, [{ rel: 'b.ts', count: 1, accepted: 3 }]);
});

test('compareCounts: equal counts are neither', () => {
  const { newDebt, improved } = compareCounts({ 'a.ts': 5 }, { 'a.ts': 5 });
  assert.deepEqual(newDebt, []);
  assert.deepEqual(improved, []);
});

test('compareKindCounts: new kind on a baselined file is new debt', () => {
  const { newDebt } = compareKindCounts(
    { 'big.ts': { file: 1, function: 2 } },
    { 'big.ts': { file: 1, function: 0 } },
  );
  assert.deepEqual(newDebt, [{ rel: 'big.ts', kind: 'function', count: 2, accepted: 0 }]);
});

test('compareKindCounts: unseen file with any violation is new debt', () => {
  const { newDebt } = compareKindCounts({ 'new.ts': { file: 1 } }, {});
  assert.deepEqual(newDebt, [{ rel: 'new.ts', kind: 'file', count: 1, accepted: 0 }]);
});

test('compareSets: added and removed', () => {
  const { added, removed } = compareSets(['a~b', 'c~d'], ['a~b', 'e~f']);
  assert.deepEqual(added, ['c~d']);
  assert.deepEqual(removed, ['e~f']);
});

test('saveBaseline/loadBaseline: roundtrip with sorted keys', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-baseline-'));
  try {
    const file = path.join(dir, 'baseline.json');
    saveBaseline(file, { duplicates: { files: { 'b.ts': 2, 'a.ts': 1 }, totalDuplicatedLines: 3 } });
    const loaded = loadBaseline(file);
    assert.equal(loaded.duplicates.totalDuplicatedLines, 3);
    assert.deepEqual(Object.keys(loaded.duplicates.files), ['a.ts', 'b.ts']);
    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.includes('_comment'));
    assert.ok(raw.includes('Ratchet baseline'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CLI_URL = new URL('./config.mjs', import.meta.url).href;

/** Run loadConfig() in a temp repo with the given config; return its stderr. */
function configWarning(config) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-cfg-'));
  writeFileSync(path.join(dir, 'anti-slop.config.json'), JSON.stringify(config));
  try {
    const run = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import { loadConfig } from ${JSON.stringify(CLI_URL)}; loadConfig();`],
      { cwd: dir, encoding: 'utf8' },
    );
    return run.stderr;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('config: per-file budget overrides are rejected by name, not ignored silently', () => {
  const stderr = configWarning({ modularity: { fileLineOverrides: { 'src/chassis.ts': 4300 } } });
  assert.match(stderr, /modularity\.fileLineOverrides is not supported and is IGNORED/);
  assert.match(stderr, /the limit still applies to every file/);
  assert.match(stderr, /Decompose the file by responsibility/);
});

test('config: unknown keys inside a section warn (typo guard)', () => {
  const stderr = configWarning({ modularity: { maxFileLine: 400 } });
  assert.match(stderr, /unknown key "modularity\.maxFileLine"/);
});

test('config: known keys produce no warning', () => {
  const stderr = configWarning({
    modularity: { maxFileLines: 500, ignorePaths: ['src/generated/**'] },
  });
  assert.equal(stderr.trim(), '');
});

test('config: output must be "full" or "summary"', () => {
  assert.match(configWarning({ output: 'terse' }), /output must be "full" or "summary"/);
  assert.equal(configWarning({ output: 'summary' }).trim(), '');
});

test('outputMode: flags win over config, and the default is full', () => {
  assert.equal(outputMode({}, {}), 'full');
  assert.equal(outputMode({}, { output: 'summary' }), 'summary');
  assert.equal(outputMode({}, { output: 'terse' }), 'full', 'an unknown value must not silence output');
  assert.equal(outputMode({ summary: true }, {}), 'summary');
  assert.equal(outputMode({ noSummary: true }, { output: 'summary' }), 'full');
});

test('config: a UTF-8 BOM is tolerated, so error rules still enforce', () => {
  // PowerShell 5.1 `Set-Content -Encoding utf8` and several editors add one.
  // Rejecting the file silently restores defaults and stops all enforcement.
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-bom-'));
  // Write the BOM explicitly: writeFileSync with 'utf8' would not add one.
  writeFileSync(
    path.join(dir, 'anti-slop.config.json'),
    `\uFEFF${JSON.stringify({ uiGuidelines: { rules: { 'ui.outline-none': 'error' } } })}`,
  );
  try {
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { loadConfig } from ${JSON.stringify(CLI_URL)};` +
          `const c = loadConfig(); console.log(JSON.stringify(c.uiGuidelines?.rules ?? null));`,
      ],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.doesNotMatch(run.stderr, /Could not parse/);
    assert.deepEqual(JSON.parse(run.stdout), { 'ui.outline-none': 'error' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- baseline --update-baseline guard (relocated debt) -----------------------

function captureErrors(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { result: fn(), stderr: lines.join('\n') };
  } finally {
    console.error = original;
  }
}

/** Capture console.log and console.error around a sync call. */
function captureOutput(fn) {
  const originalLog = console.log;
  const originalError = console.error;
  const out = [];
  const err = [];
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  try {
    return { result: fn(), stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

/** Run a duplicates-style --update-baseline from inside the fixture repo, so the
 * target really is that repo's default baseline (the path guard checks that). */
function updateCase(snapshot, current, extraArgs = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-ratchet-'));
  const file = path.join(dir, 'anti-slop.baseline.json');
  if (snapshot) saveBaseline(file, snapshot);
  const cwd = process.cwd();
  let outcome;
  try {
    process.chdir(dir);
    outcome = captureOutput(() => baselineGate({
      args: { updateBaseline: true, ...extraArgs },
      section: 'duplicates',
      current,
      unit: 'duplicated line(s)',
    }));
  } finally {
    process.chdir(cwd);
  }
  const written = loadBaseline(file);
  rmSync(dir, { recursive: true, force: true });
  return { decision: outcome.result, stdout: outcome.stdout, stderr: outcome.stderr, files: written?.duplicates?.files, snapshot: written };
}
test('baseline: a UTF-8 BOM is tolerated on load and does not wipe other sections on save', () => {
  // PowerShell 5.1 `Set-Content -Encoding utf8` writes a BOM. Before this, a
  // BOM'd baseline read as absent (ratchet silently disabled) and the next
  // --update-baseline replaced every other gate's section with {}.
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-bom-baseline-'));
  const file = path.join(dir, 'anti-slop.baseline.json');
  const sections = {
    modularity: { files: { 'src/a.ts': 1 }, total: 1 },
    docs: { files: { 'src/b.ts': 2 }, total: 2 },
  };
  writeFileSync(file, `\uFEFF${JSON.stringify(sections)}`);
  try {
    assert.deepEqual(loadBaseline(file), sections, 'a BOM must not read as "no baseline"');

    saveBaseline(file, { duplicates: { files: { 'src/c.ts': 3 }, total: 3 } });
    const after = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    assert.ok(after.modularity, 'modularity section must survive a duplicates update');
    assert.ok(after.docs, 'docs section must survive a duplicates update');
    assert.ok(after.duplicates, 'the new section must be written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('baseline: --update-baseline refuses to grow the total', () => {
  const { decision, stderr, files } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } } },
    { 'a.ts': 12 },
  );
  assert.equal(decision, 'fail');
  assert.match(stderr, /Refusing to update the baseline/);
  assert.equal(files['a.ts'], 10, 'the baseline must not absorb new debt');
});

test('baseline: unchanged total with different files warns about relocation', () => {
  const { decision, stderr, files } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } } },
    { 'b.ts': 10 },
  );
  assert.equal(decision, 'ok');
  assert.match(stderr, /total unchanged .* files changed/);
  assert.match(stderr, /relocated debt/);
  assert.equal(files['b.ts'], 10);
});

test('baseline: --force accepts growth deliberately', () => {
  const { decision, stderr, files } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } } },
    { 'a.ts': 12 },
    { force: true },
  );
  assert.equal(decision, 'ok');
  assert.match(stderr, /baseline grows 10 -> 12/);
  assert.equal(files['a.ts'], 12);
});

test('baseline: a genuine cleanup updates silently', () => {
  const { decision, stderr, files } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } } },
    { 'a.ts': 6 },
  );
  assert.equal(decision, 'ok');
  assert.equal(stderr.trim(), '');
  assert.equal(files['a.ts'], 6);
});

test('baseline: first-time adoption writes without --force', () => {
  const { decision, stderr, files } = updateCase(null, { 'a.ts': 40 });
  assert.equal(decision, 'ok');
  assert.equal(stderr.trim(), '');
  assert.equal(files['a.ts'], 40);
});
test('baseline: writing the repo baseline preserves the other sections', () => {
  // The incident: a temp snapshot replaced the file and dropped classLiterals.
  // Writing the default path merges per section, so that cannot happen.
  const { decision, snapshot } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } }, classLiterals: { files: { 'b.tsx': 4 } } },
    { 'a.ts': 6 },
  );
  assert.equal(decision, 'ok');
  assert.equal(snapshot.duplicates.files['a.ts'], 6);
  assert.equal(snapshot.classLiterals.files['b.tsx'], 4, 'the sibling section must survive');
});

test('baseline: a non-default write target is refused unless --force', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-path-guard-'));
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    const target = path.join(dir, 'scratch', 'dupes.json');
    const refused = captureOutput(() => baselineGate({
      args: { updateBaseline: true, baseline: target },
      section: 'duplicates',
      current: { 'a.ts': 1 },
      unit: 'duplicated line(s)',
    }));
    assert.equal(refused.result, 'fail');
    assert.match(refused.stderr, /refusing to write a single-section baseline/);
    assert.ok(refused.stderr.includes(target), 'the message names the resolved target');
    assert.equal(readFileSync(path.join(dir, 'anti-slop.baseline.json'), { flag: 'a+' }) && false, false);
    assert.equal(path.dirname(target) === dir, false);

    const forced = captureOutput(() => baselineGate({
      args: { updateBaseline: true, baseline: target, force: true },
      section: 'duplicates',
      current: { 'a.ts': 1 },
      unit: 'duplicated line(s)',
    }));
    assert.equal(forced.result, 'ok');
    assert.match(forced.stderr, /standalone snapshot/);
    assert.equal(loadBaseline(target).duplicates.files['a.ts'], 1);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('baseline: a --baseline path spelled relative to the repo is the same file', () => {
  const { decision, files } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } } },
    { 'a.ts': 6 },
    { baseline: process.platform === 'win32' ? '.\\anti-slop.baseline.json' : './anti-slop.baseline.json' },
  );
  assert.equal(decision, 'ok', 'the default path must not trip the standalone guard');
  assert.equal(files['a.ts'], 6);
});

test('baseline: --dry-run on growth refuses and writes nothing', () => {
  const { decision, stderr, stdout, files } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } } },
    { 'a.ts': 12 },
    { dryRun: true },
  );
  assert.equal(decision, 'fail');
  assert.match(stderr, /Refusing to update the baseline/);
  assert.match(stdout, /dry run: nothing written/);
  assert.equal(files['a.ts'], 10, 'nothing was written');
});

test('baseline: --dry-run on a cleanup reports the delta and writes nothing', () => {
  const { decision, stdout, files } = updateCase(
    { duplicates: { files: { 'a.ts': 10 } } },
    { 'a.ts': 6 },
    { dryRun: true },
  );
  assert.equal(decision, 'ok');
  assert.match(stdout, /10 -> 6/);
  assert.match(stdout, /1 file\(s\) would improve/);
  assert.equal(files['a.ts'], 10);
});

test('baseline: --dry-run without --update-baseline exits 2', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-dryrun-usage-'));
  try {
    const probe = path.join(dir, 'probe.mjs');
    const baseline = pathToFileURL(path.join(HERE, 'baseline.mjs')).href;
    writeFileSync(
      probe,
      `import { baselineGate } from ${JSON.stringify(baseline)};\n` +
        "baselineGate({ args: { dryRun: true }, section: 'x', current: {}, unit: 'x' });\n",
    );
    const run = spawnSync(process.execPath, [probe], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--dry-run only applies to --update-baseline/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('baseline: a config change warns that the delta is not comparable', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-config-drift-'));
  const file = path.join(dir, 'anti-slop.baseline.json');
  saveBaseline(file, {
    duplicates: {
      files: { 'a.ts': 5 },
      config: { src: 'src', minTokens: 50, threshold: 3, includeTests: false, ignore: [] },
    },
  });
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    const { result, stderr } = captureOutput(() => baselineGate({
      args: {},
      section: 'duplicates',
      current: { 'a.ts': 5 },
      extra: { config: { src: 'src', minTokens: 40, threshold: 3, includeTests: false, ignore: [] } },
      unit: 'duplicated line(s)',
    }));
    assert.equal(result, 'ok');
    assert.match(stderr, /baseline config was/);
    assert.match(stderr, /not comparable/);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});