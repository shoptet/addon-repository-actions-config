/**
 * Linter self-test — snapshot check of the rule set against the fixtures.
 *
 * Verifies three things (see test-cases/expected.json):
 *   1. every bad/ fixture triggers EXACTLY the ruleIds the spec says — so a
 *      rule that silently stops firing (or starts over-firing) fails CI here
 *      instead of reaching partners;
 *   2. every good/ fixture is completely clean (zero findings, warnings incl.);
 *   3. completeness — every file in bad/ has a spec entry and every spec entry
 *      has a file, so fixtures can't drift out of the spec unnoticed.
 *
 * Exit code: 0 = all pass, 1 = any mismatch.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CASES = path.join(ROOT, 'test-cases');
const spec = JSON.parse(fs.readFileSync(path.join(CASES, 'expected.json'), 'utf8'));
delete spec.$comment;

function runReview(target) {
  // review.js exits 0 in rdjson mode on success; a non-zero exit here means a
  // hard failure (which is itself a test failure for good/, expected for none).
  const stdout = execFileSync(process.execPath, ['review.js', target, '--rdjson'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const payload = JSON.parse(stdout);
  // A fixture misdetected as minified/vendored would pass "clean" vacuously —
  // assert nothing in test-cases/ is ever skipped (round 8).
  if ((payload.skipped || []).length) {
    throw new Error(`${target}: fixtures unexpectedly skipped: ${payload.skipped.join(', ')}`);
  }
  return payload.diagnostics;
}

function groupRulesByFile(diagnostics) {
  const byFile = new Map();
  for (const d of diagnostics) {
    // paths come back relative to cwd (linter_review_tool) → strip test-cases/
    const key = d.location.path.replace(/^test-cases\//, '');
    if (!byFile.has(key)) byFile.set(key, new Map());
    // Severity is part of the snapshot: only blockers gate the PR, so a silent
    // error→warn downgrade must fail this suite, not just a ruleId change.
    const severity = d.severity === 'ERROR' ? 'blocker' : 'recommend';
    const tag = `${d.code.value}@${severity}`;
    const counts = byFile.get(key);
    counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return byFile;
}

// Multiset snapshot: "rule@severity" for a single occurrence, "rule@severity:N"
// for N — a fixture promising "every form gates" must fail when a rule stops
// catching 7 of its 8 forms, not only when it stops entirely (round 13).
function formatCounts(counts) {
  if (!counts) return [];
  return [...counts.entries()].map(([tag, n]) => (n > 1 ? `${tag}:${n}` : tag)).sort();
}

let failures = 0;
const fail = (msg) => {
  failures++;
  console.error(`  ✗ ${msg}`);
};
const pass = (msg) => console.log(`  ✓ ${msg}`);

// ── 1+3: bad fixtures — exact rule sets + completeness ──────────────────────
console.log('bad/ fixtures:');
const badDiagnostics = runReview('test-cases/bad');
const badFindings = groupRulesByFile(badDiagnostics);
// Filter dotfiles — Finder drops .DS_Store uninvited and it is not a fixture.
const badFilesOnDisk = fs
  .readdirSync(path.join(CASES, 'bad'))
  .filter((f) => !f.startsWith('.'))
  .map((f) => `bad/${f}`);

for (const file of badFilesOnDisk) {
  if (!(file in spec)) {
    fail(`${file}: missing from expected.json (undocumented fixture)`);
    continue;
  }
  const expected = [...spec[file]].sort();
  const actual = formatCounts(badFindings.get(file));
  if (JSON.stringify(expected) === JSON.stringify(actual)) {
    pass(`${file}: [${actual.join(', ')}]`);
  } else {
    fail(
      `${file}: expected [${expected.join(', ')}] but got [${actual.join(', ') || '(nothing)'}]`,
    );
  }
}
for (const file of Object.keys(spec)) {
  if (!badFilesOnDisk.includes(file))
    fail(`${file}: listed in expected.json but the file does not exist`);
}

// ── 2: good fixtures — must be completely clean ─────────────────────────────
console.log('good/ fixtures:');
const goodFindings = groupRulesByFile(runReview('test-cases/good'));
const goodFilesOnDisk = fs
  .readdirSync(path.join(CASES, 'good'))
  .filter((f) => !f.startsWith('.'))
  .map((f) => `good/${f}`);
for (const file of goodFilesOnDisk) {
  const rules = goodFindings.get(file);
  if (rules && rules.size)
    fail(`${file}: expected clean but got [${formatCounts(rules).join(', ')}]`);
  else pass(`${file}: clean`);
}

// A directive ESLint cannot apply ("Definition for rule … was not found") is a
// comment problem, never a code defect — it must never reach the gate, under
// whatever id it names (linters/eslint-linter.js drops it).
{
  const unknownRule = badDiagnostics.filter((d) => /^Definition for rule /.test(d.message));
  if (unknownRule.length === 0)
    pass('no "Definition for rule … was not found" diagnostic reaches the gate');
  else fail(`unknown-rule directive reports reached the gate: ${JSON.stringify(unknownRule)}`);
}

// ── 4: reconcile-utils — the diff parser and fingerprint the CI workflow
//       require()s from this tool (silent-failure territory, so unit-pinned) ──
console.log('reconcile-utils:');
const {
  parseAddedLines,
  findingFingerprint,
  formatFileList,
  isSummaryOnly,
} = require('../lib/reconcile-utils');
// Summary file lists (CZ3TDR1-937): first 20 as code, then "… and N more".
{
  const many = Array.from({ length: 23 }, (_, i) => `f${i}.js`);
  const listed = formatFileList(many);
  const custom = formatFileList(
    [{ file: 'a.js', library: 'x@1' }],
    (t) => `${t.file} (${t.library})`,
  );
  if (
    formatFileList(['a.js', 'b.css']) === '`a.js`, `b.css`' &&
    listed.startsWith('`f0.js`, ') &&
    listed.endsWith('`f19.js` … and 3 more') &&
    custom === 'a.js (x@1)' &&
    formatFileList([]) === ''
  ) {
    pass('formatFileList: first 20 entries, "… and N more", custom labels');
  } else {
    fail(`formatFileList broken: ${JSON.stringify([listed, custom])}`);
  }
  const outsideSet = new Set(['libs/own.js']);
  if (
    isSummaryOnly({ location: { path: 'libs/own.js' } }, outsideSet) &&
    !isSummaryOnly({ location: { path: 'src/app.js' } }, outsideSet)
  ) {
    pass('isSummaryOnly: findings outside src/ are Summary-only, src/ ones are not');
  } else {
    fail('isSummaryOnly broken');
  }
}
const parserCases = [
  {
    // The round-9 regression pin: raw single-path `git diff` output carries
    // exactly ONE `diff --git` header and MUST parse (the large-file fallback
    // feeds it verbatim) — round 8 threw on it.
    name: 'real git diff shape (one header + index + file headers) parses',
    diff: 'diff --git a/src/app.js b/src/app.js\nindex 1234abc..5678def 100644\n--- a/src/app.js\n+++ b/src/app.js\n@@ -1,2 +1,3 @@\n ctx\n+added\n ctx2',
    expect: [2],
  },
  {
    name: 'git diff --unified=0 shape (no context) parses',
    diff: 'diff --git a/f.js b/f.js\nindex 1111111..2222222 100644\n--- a/f.js\n+++ b/f.js\n@@ -0,0 +1,2 @@\n+one\n+two\n@@ -9 +11 @@\n-old\n+new',
    expect: [1, 2, 11],
  },
  {
    name: 'new-file diff (mode lines, /dev/null header) parses',
    diff: 'diff --git a/n.js b/n.js\nnew file mode 100644\nindex 0000000..3333333\n--- /dev/null\n+++ b/n.js\n@@ -0,0 +1,2 @@\n+a\n+b',
    expect: [1, 2],
  },
  {
    name: 'ADDED content that looks like a diff header is not a header',
    diff: '@@ -1,1 +1,3 @@\n keep();\n+diff --git a/x b/x\n+realBlocker();',
    expect: [2, 3],
  },
  {
    name: 'rename-only diff (header, no hunks) parses to an empty set',
    diff: 'diff --git a/old.js b/new.js\nsimilarity index 100%\nrename from old.js\nrename to new.js',
    expect: [],
  },
  {
    name: 'no-newline marker must not shift the counter',
    diff: '@@ -3 +3 @@\n-const x = oldLast;\n\\ No newline at end of file\n+const x = newLast;',
    expect: [3],
  },
  {
    name: 'added lines starting with ++/-- are content, not headers',
    diff: '@@ -1,0 +2,3 @@\n+++i;\n+--i;\n+console.log(i);',
    expect: [2, 3, 4],
  },
  {
    name: 'added line starting with "++ " (space) inside a hunk is content too',
    diff: '@@ -1,1 +1,3 @@\n keep();\n+++ x;\n+realBlocker();',
    expect: [2, 3],
  },
  {
    name: 'real file headers (with space) are skipped',
    diff: '--- a/f.js\n+++ b/f.js\n@@ -1 +1,2 @@\n+line1\n+line2',
    expect: [1, 2],
  },
  {
    name: 'context and removed lines advance/hold the counter correctly',
    diff: '@@ -10,3 +10,3 @@\n ctx\n-removed\n+added\n ctx2',
    expect: [11],
  },
  {
    name: 'multi-hunk diffs reset the counter per hunk',
    diff: '@@ -1,2 +1,3 @@\n ctx\n+addA\n ctx2\n@@ -10,2 +11,3 @@\n ctx\n+addB\n ctx3',
    expect: [2, 12],
  },
];
for (const c of parserCases) {
  const got = [...parseAddedLines(c.diff)].sort((a, b) => a - b);
  if (JSON.stringify(got) === JSON.stringify(c.expect)) pass(c.name);
  else fail(`${c.name}: expected ${JSON.stringify(c.expect)}, got ${JSON.stringify(got)}`);
}
// parseAddedLines is single-file by contract — a concatenated multi-file diff
// must throw, not silently mis-anchor (round 8).
try {
  parseAddedLines(
    'diff --git a/a.js b/a.js\n@@ -0,0 +1 @@\n+x\ndiff --git a/b.js b/b.js\n@@ -0,0 +1 @@\n+y',
  );
  fail('parseAddedLines: multi-file diff should throw');
} catch (e) {
  if (/single-file/.test(e.message))
    pass('parseAddedLines: multi-file diff throws (contract enforced)');
  else fail(`parseAddedLines: threw the wrong error: ${e.message}`);
}

const mkFp = (path2, line, rule, message) =>
  findingFingerprint({
    location: { path: path2, range: { start: { line } } },
    code: { value: rule },
    message,
  });
const mkDiag = (line) => ({
  location: { path: 'a.js', range: { start: { line } } },
  code: { value: 'no-console' },
  message: 'x',
});
if (findingFingerprint(mkDiag(5)) === findingFingerprint(mkDiag(5)))
  pass('fingerprint is deterministic');
else fail('fingerprint is not deterministic');
if (findingFingerprint(mkDiag(5)) !== findingFingerprint(mkDiag(6)))
  pass('fingerprint distinguishes lines');
else fail('fingerprint does not include the line');
if (mkFp('a.js', 1, 'a', 'b\nc') !== mkFp('a.js', 1, 'a\nb', 'c'))
  pass('fingerprint fields cannot bleed across a newline');
else fail('fingerprint is ambiguous for fields containing newlines');

// ── fixture hygiene: every test-case file must be classifiable (a .ts with
// eval would pass "clean" without ever being linted), and subdirectories are
// forbidden (the good/ readdir is not recursive) — round 13.
for (const side of ['bad', 'good']) {
  for (const entry of fs.readdirSync(path.join(CASES, side), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      fail(`test-cases/${side}/${entry.name}: subdirectories are not scanned — flatten it`);
      continue;
    }
    if (
      !/\.(js|mjs|cjs|jsx|ts|tsx|mts|cts|css|scss|less|html|htm)$/i.test(entry.name) ||
      /\.d\.(ts|mts|cts)$/i.test(entry.name)
    ) {
      fail(
        `test-cases/${side}/${entry.name}: extension outside the lint patterns — it would pass vacuously`,
      );
    }
  }
}
pass('fixture hygiene: all classifiable, no subdirs');

// ── 5: RELIABLE_RULES completeness — every gate rule must be pinned by a fixture ──
console.log('reliable-rules coverage:');
const { RELIABLE_RULES } = require('../profiles');
// Deliberately exempt: a defensive postcss channel that ordinary syntax errors
// never populate (they surface as CssSyntaxError, which IS pinned).
const COVERAGE_EXEMPT = new Set(['stylelint/parse-error']);
const pinned = new Set();
// lastIndexOf: scoped rule ids start with '@' themselves (@typescript-eslint/…).
for (const rules of Object.values(spec))
  for (const r of rules) pinned.add(r.slice(0, r.lastIndexOf('@')));
for (const rule of RELIABLE_RULES) {
  if (COVERAGE_EXEMPT.has(rule)) continue;
  if (pinned.has(rule)) pass(`${rule}: pinned`);
  else
    fail(`${rule}: in RELIABLE_RULES but no fixture pins it — a silent regression would pass CI`);
}

// ── 6: review.js fail-closed contract (what the workflow gate leans on) ──
console.log('review.js contract:');
function runRaw(args, env = process.env) {
  try {
    const stdout = execFileSync(process.execPath, ['review.js', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    });
    return { status: 0, stdout };
  } catch (e) {
    return { status: e.status, stdout: e.stdout ? e.stdout.toString() : '' };
  }
}
const plainBad = runRaw(['test-cases/bad']);
if (plainBad.status === 1) pass('plain mode exits 1 on blockers (non-PR gate)');
else fail(`plain mode on bad/ exited ${plainBad.status}, expected 1`);
const plainGood = runRaw(['test-cases/good']);
if (plainGood.status === 0) pass('plain mode exits 0 on clean input');
else fail(`plain mode on good/ exited ${plainGood.status}, expected 0`);
const hardFail = runRaw(['test-cases/does-not-exist', '--rdjson']);
let hardJson = null;
try {
  hardJson = JSON.parse(hardFail.stdout);
} catch (e) {
  /* handled below */
}
if (
  hardFail.status === 1 &&
  hardJson &&
  Array.isArray(hardJson.diagnostics) &&
  hardJson.diagnostics.length === 0
) {
  pass('fail(): exit 1 + valid empty-diagnostics JSON on stdout');
} else {
  fail(`fail() contract broken: status ${hardFail.status}, stdout ${hardFail.stdout.slice(0, 60)}`);
}
const os = require('os');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-skip-'));
fs.writeFileSync(path.join(tmp, 'app.js'), 'export const ok = 1;\n');
fs.writeFileSync(path.join(tmp, 'lib.min.js'), 'x');
const skipRun = runRaw([tmp, '--rdjson']);
const skipJson = JSON.parse(skipRun.stdout);
if (skipRun.status === 0 && (skipJson.skipped || []).some((f) => f.endsWith('lib.min.js'))) {
  pass('skipped array reports minified files');
} else {
  fail(
    `skipped contract broken: status ${skipRun.status}, skipped=${JSON.stringify(skipJson.skipped)}`,
  );
}
fs.rmSync(tmp, { recursive: true, force: true });

// Symlinked directories are a coverage gap glob will not descend into — they
// must surface in `skipped` (round 10), not silently vanish. A symlinked FILE
// is linted like any other (pinned via the blocker in linked.js).
const symTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-sym-'));
const outside = path.join(symTmp, 'outside');
const srcDir = path.join(symTmp, 'src');
fs.mkdirSync(outside);
fs.mkdirSync(srcDir);
fs.writeFileSync(path.join(outside, 'evil.js'), 'export const x = eval("1");\n');
fs.writeFileSync(path.join(symTmp, 'shared.js'), 'export function used() { return eval("1"); }\n');
fs.symlinkSync(outside, path.join(srcDir, 'linked-dir'));
fs.symlinkSync(path.join(symTmp, 'shared.js'), path.join(srcDir, 'linked.js'));
fs.writeFileSync(path.join(srcDir, 'app.js'), 'export const ok = 1;\n');
const symRun = runRaw([srcDir, '--rdjson']);
let symJson = null;
try {
  symJson = JSON.parse(symRun.stdout);
} catch (e) {
  /* handled below */
}
const symSkipped = (symJson && symJson.skipped) || [];
if (symSkipped.some((f) => f.includes('linked-dir'))) {
  pass('symlinked directory surfaces in skipped');
} else {
  fail(`symlinked dir missing from skipped: ${JSON.stringify(symSkipped)}`);
}
// rdjson mode exits 0 on a successful run regardless of findings (the gate
// lives in the workflow) — the pin is the diagnostic itself.
if (
  symRun.status === 0 &&
  symJson &&
  symJson.diagnostics.some((d) => d.location.path.includes('linked.js'))
) {
  pass('symlinked file is linted like any other');
} else {
  fail(
    `symlinked file not linted: status ${symRun.status}, diags=${symJson ? symJson.diagnostics.length : 'n/a'}`,
  );
}
fs.rmSync(symTmp, { recursive: true, force: true });

// A target directory outside the tool tree (ROOT) must still be linted with
// the tool's own ESLint config picking up its blockers — this is exactly the
// CI topology (target passed as an absolute path, cwd left at ROOT). Without
// deriving ESLint's `cwd` from the target files, ESLint's flat-config base
// path resolution silently drops the target as "outside of base path" and
// the run comes back clean, i.e. green while missing every blocker.
const outsideTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-outside-'));
const outsideSrc = path.join(outsideTmp, 'src');
fs.mkdirSync(outsideSrc);
fs.writeFileSync(path.join(outsideSrc, 'evil.js'), 'export const x = eval("1");\n');
// Both casings: the flat config carries an explicit `files` list, so an
// extension the patterns miss comes back as "no matching configuration" at
// WARNING — the same silent-green failure by a second route. review.js's glob
// collects `.JS` (`nocase: true`), so the config must match it too: that is the
// `**/*.[jJ][sS]`-style `files` in packages/addon-eslint-config/eslint.flat.config.js.
// Config matching is string-based minimatch, so a plain `**/*.js` fails on every OS.
fs.writeFileSync(path.join(outsideSrc, 'evil-upper.JS'), 'export const y = eval("1");\n');
const outsideRun = runRaw([outsideSrc, '--rdjson']);
let outsideJson = null;
try {
  outsideJson = JSON.parse(outsideRun.stdout);
} catch (e) {
  /* handled below */
}
const outsideDiags = (outsideJson && outsideJson.diagnostics) || [];
const evalBlockers = outsideDiags.filter(
  (d) => d.code.value === 'no-eval' && d.severity === 'ERROR',
);
const noEvalBlocker = ['evil.js', 'evil-upper.JS'].every((name) =>
  evalBlockers.some((d) => d.location.path.endsWith(name)),
);
const noSilentDrop = !outsideDiags.some((d) =>
  /outside of base path|no matching configuration/i.test(d.message),
);
if (outsideRun.status === 0 && noEvalBlocker && noSilentDrop) {
  pass('target dir outside the tool tree still reports blockers (basePath)');
} else {
  fail(
    `target dir outside the tool tree: status ${outsideRun.status}, diags=${JSON.stringify(outsideDiags)}`,
  );
}
fs.rmSync(outsideTmp, { recursive: true, force: true });

// rdjson stdout must survive a pipe even past 64 KiB — process.exit() would
// truncate the async flush mid-JSON with exit 0 (round 11). execFileSync
// captures through a pipe, which is exactly the failing medium.
const bigTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-big-'));
const bigBody = ['export const a = 1;']
  .concat(Array.from({ length: 4000 }, (_, i) => `console.log(${i});`))
  .join('\n');
fs.writeFileSync(path.join(bigTmp, 'big.js'), bigBody + '\n');
const bigRun = runRaw([bigTmp, '--rdjson']);
let bigJson = null;
try {
  bigJson = JSON.parse(bigRun.stdout);
} catch (e) {
  /* handled below */
}
if (
  bigRun.status === 0 &&
  bigJson &&
  bigJson.diagnostics.length >= 4000 &&
  bigRun.stdout.length > 65536
) {
  pass(
    `rdjson stdout survives a pipe past 64 KiB (${bigRun.stdout.length} bytes, ${bigJson.diagnostics.length} findings)`,
  );
} else {
  fail(
    `rdjson pipe contract broken: status ${bigRun.status}, bytes ${bigRun.stdout.length}, parsed ${bigJson ? bigJson.diagnostics.length : 'INVALID JSON'}`,
  );
}
fs.rmSync(bigTmp, { recursive: true, force: true });

// Dotted paths are never linted but must surface in skipped (round 11).
const dotTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-dot-'));
fs.mkdirSync(path.join(dotTmp, '.hidden'));
fs.writeFileSync(path.join(dotTmp, '.hidden', 'inner.js'), 'export const x = eval("1");\n');
fs.writeFileSync(path.join(dotTmp, 'app.js'), 'export const ok = 1;\n');
const dotRun = runRaw([dotTmp, '--rdjson']);
let dotJson = null;
try {
  dotJson = JSON.parse(dotRun.stdout);
} catch (e) {
  /* handled below */
}
const dotSkipped = (dotJson && dotJson.skipped) || [];
if (
  dotRun.status === 0 &&
  dotJson &&
  dotJson.diagnostics.length === 0 &&
  dotSkipped.some((f) => f.includes('.hidden'))
) {
  pass('dotted paths surface in skipped (not linted, not silent)');
} else {
  fail(`dot contract broken: status ${dotRun.status}, skipped=${JSON.stringify(dotSkipped)}`);
}
fs.rmSync(dotTmp, { recursive: true, force: true });

// Czech-comment findings must anchor on the line WITH the diacritics, not the
// block comment's first line (round 11) — the set snapshot cannot see lines.
{
  const czechSource = fs
    .readFileSync(path.join(CASES, 'bad', 'bad-czech-comments.js'), 'utf8')
    .split('\n');
  const wantLine = czechSource.findIndex((l) => l.includes('Třetí řádek')) + 1;
  const czechLines = badDiagnostics
    .filter(
      (d) =>
        d.code.value === 'shoptet/no-czech-comments' &&
        d.location.path.endsWith('bad-czech-comments.js'),
    )
    .map((d) => d.location.range.start.line);
  if (wantLine > 0 && czechLines.includes(wantLine)) {
    pass(`czech comment anchors on the diacritics line (${wantLine})`);
  } else {
    fail(`czech anchor broken: expected line ${wantLine} among [${czechLines.join(', ')}]`);
  }
}

// Single-file mode must ignore case-insensitively like the dir globs (round 11).
const distTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-dist-'));
fs.mkdirSync(path.join(distTmp, 'DIST'));
fs.writeFileSync(path.join(distTmp, 'DIST', 'app.js'), 'console.log(1);\n');
const distRun = runRaw([path.join(distTmp, 'DIST', 'app.js'), '--rdjson']);
let distJson = null;
try {
  distJson = JSON.parse(distRun.stdout);
} catch (e) {
  /* handled below */
}
if (
  distRun.status === 1 &&
  distJson &&
  distJson.diagnostics.length === 0 &&
  (distJson.skipped || []).length === 1
) {
  pass('single-file mode ignores DIST/ case-insensitively');
} else {
  fail(
    `single-file case contract broken: status ${distRun.status}, diags ${distJson ? distJson.diagnostics.length : 'n/a'}`,
  );
}
fs.rmSync(distTmp, { recursive: true, force: true });

// Warnings-only input must exit 0 in plain mode — partners' non-PR gate must
// not turn red on recommendations (round 13).
const warnTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-warn-'));
fs.writeFileSync(path.join(warnTmp, 'warn-only.js'), 'export const a = 1; // Poznámka s ěščř\n');
const warnRun = runRaw([warnTmp]);
if (warnRun.status === 0) pass('plain mode exits 0 on warnings-only input');
else fail(`warnings-only plain run exited ${warnRun.status}`);
fs.rmSync(warnTmp, { recursive: true, force: true });

// Single-file happy path: a clean file passed directly exits 0.
const oneOk = runRaw(['test-cases/good/good-rest-omission.js']);
if (oneOk.status === 0) pass('single-file mode exits 0 on a clean file');
else fail(`single-file clean run exited ${oneOk.status}`);

// Unsupported single-file type: exit 1 + valid JSON (fail() variant).
const xyzTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-xyz-'));
fs.writeFileSync(path.join(xyzTmp, 'data.xyz'), 'whatever');
const xyzRun = runRaw([path.join(xyzTmp, 'data.xyz'), '--rdjson']);
let xyzJson = null;
try {
  xyzJson = JSON.parse(xyzRun.stdout);
} catch (e) {
  /* handled below */
}
if (xyzRun.status === 1 && xyzJson && xyzJson.diagnostics.length === 0)
  pass('unsupported file type: exit 1 + valid JSON');
else fail(`unsupported-type contract broken: status ${xyzRun.status}`);
fs.rmSync(xyzTmp, { recursive: true, force: true });

// Foreign source extensions surface in skipped — not silently invisible (round
// 13). TypeScript/JSX are linted (CZ3TDR1-938) — in every extension casing,
// since the config's `files` matching is as case-sensitive as the JS one —
// while `.d.ts` (types only, no runtime code) is skipped visibly.
const tsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-ts-'));
const TS_LINTED = ['typed.ts', 'typed-upper.TS', 'view.tsx', 'mod.mts', 'common.cts', 'view.jsx'];
for (const name of TS_LINTED) {
  fs.writeFileSync(path.join(tsTmp, name), 'export const x = eval("1");\n');
}
fs.writeFileSync(path.join(tsTmp, 'types.d.ts'), 'export declare const y: number;\n');
fs.writeFileSync(path.join(tsTmp, 'widget.vue'), '<template><div /></template>\n');
fs.writeFileSync(path.join(tsTmp, 'app.js'), 'export const ok = 1;\n');
const tsRun = runRaw([tsTmp, '--rdjson']);
let tsJson = null;
try {
  tsJson = JSON.parse(tsRun.stdout);
} catch (e) {
  /* handled below */
}
const tsSkipped = (tsJson && tsJson.skipped) || [];
const tsDiags = (tsJson && tsJson.diagnostics) || [];
const tsAllLinted = TS_LINTED.every((name) =>
  tsDiags.some(
    (d) => d.location.path.endsWith(name) && d.code.value === 'no-eval' && d.severity === 'ERROR',
  ),
);
const tsNoSilentDrop = !tsDiags.some((d) =>
  /outside of base path|no matching configuration/i.test(d.message),
);
if (
  tsRun.status === 0 &&
  tsAllLinted &&
  tsNoSilentDrop &&
  tsSkipped.some((f) => f.endsWith('types.d.ts')) &&
  tsSkipped.some((f) => f.endsWith('widget.vue')) &&
  !tsSkipped.some((f) => TS_LINTED.some((name) => f.endsWith(name)))
) {
  pass('TS/JSX extensions are linted (all casings); .d.ts and .vue surface in skipped');
} else {
  fail(
    `TS/JSX discovery contract broken: status ${tsRun.status}, skipped=${JSON.stringify(tsSkipped)}, diags=${JSON.stringify(tsDiags.map((d) => [d.location.path, d.code.value]))}`,
  );
}
fs.rmSync(tsTmp, { recursive: true, force: true });

// Test files never ship — the unambiguous jest/vitest conventions are skipped
// visibly (CZ3TDR1-978). Names that only CONTAIN "test"/"spec", and a plain
// `tests/` directory (a partner may name a feature folder that way), are
// still linted. Matching is case-insensitive like the other conventions.
const testFilesTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-tests-'));
const TEST_SKIPPED = [
  '__tests__/app.test.ts',
  '__tests__/helper.ts',
  '__mocks__/shoptet.ts',
  'widget.spec.js',
  'View.TEST.TSX',
  'nested/__TESTS__/deep.js',
  'login.cy.ts',
  '__fixtures__/data.js',
];
// Storybook stories stay linted (they often import production components).
const TEST_LINTED = [
  'contest.ts',
  'latest.js',
  'spectacle.jsx',
  'tests/feature.js',
  'card.stories.tsx',
];
for (const name of [...TEST_SKIPPED, ...TEST_LINTED]) {
  fs.mkdirSync(path.dirname(path.join(testFilesTmp, name)), { recursive: true });
  fs.writeFileSync(path.join(testFilesTmp, name), 'export const x = eval("1");\n');
}
const testRun = runRaw([testFilesTmp, '--rdjson']);
let testJson = null;
try {
  testJson = JSON.parse(testRun.stdout);
} catch (e) {
  /* handled below */
}
const testSkipped = ((testJson && testJson.skipped) || []).map((f) => f.split(path.sep).join('/'));
const testDiags = (testJson && testJson.diagnostics) || [];
const reportedFor = (name) =>
  testDiags.some(
    (d) => d.location.path.split(path.sep).join('/').endsWith(name) && d.code.value === 'no-eval',
  );
const allTestSkipped = TEST_SKIPPED.every(
  (name) => testSkipped.some((f) => f.endsWith(name)) && !reportedFor(name),
);
const allOthersLinted = TEST_LINTED.every(
  (name) => reportedFor(name) && !testSkipped.some((f) => f.endsWith(name)),
);
if (testRun.status === 0 && allTestSkipped && allOthersLinted) {
  pass(
    'test files (__tests__/, __mocks__/, __fixtures__/, *.test.*, *.spec.*, *.cy.*) are skipped visibly; look-alikes are linted',
  );
} else {
  fail(
    `test-file contract broken: status ${testRun.status}, skipped=${JSON.stringify(testSkipped)}, reported=${JSON.stringify(testDiags.map((d) => d.location.path))}`,
  );
}
// Single-file mode honours the same convention (CWD-relative, like dist/).
const singleTest = runRaw([path.join(testFilesTmp, 'widget.spec.js'), '--rdjson']);
let singleJson = null;
try {
  singleJson = JSON.parse(singleTest.stdout);
} catch (e) {
  /* handled below */
}
if (
  singleTest.status !== 0 &&
  singleJson &&
  (singleJson.skipped || []).some((f) => f.endsWith('widget.spec.js'))
) {
  pass('single-file mode skips a test file and fails closed');
} else {
  fail(`single-file test-file contract broken: status ${singleTest.status}`);
}
fs.rmSync(testFilesTmp, { recursive: true, force: true });

// A test file that production code imports ships with it, so it is linted
// after all and leaves `skipped` (CZ3TDR1-980) — through a static import with
// no extension, a TypeScript-style `.js` specifier for a `.ts` file, a
// top-level require() (also in `export default` and a top-level IIFE),
// `import x = require()`, a `.js` file with JSX and a chain through another
// imported test file. What may not ship stays skipped: a type-only import
// (also `import type x = require()`), a dynamic import(), a require() inside
// a condition or a function or after an early return / throw in an IIFE, a
// `?raw` query, require() in a file that binds its own `require`, and an
// import from a linted file that does not ship either (a story, a test setup
// file). So does a file nothing imports. The rdjson payload lists the
// promoted files (`importedTests`).
const importTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-imports-'));
const IMPORT_FILES = {
  'main.ts':
    "import { patch } from './__mocks__/patch';\nimport type { T } from './__mocks__/types';\nimport type Kind = require('./__mocks__/kind');\nimport cfg = require('./__fixtures__/cfg');\nimport './lib/side.js';\nexport const run = (): T | Kind | void => patch() || cfg;\n",
  '__mocks__/patch.ts':
    "import { h } from '../__tests__/helper.test.js';\nexport function patch(): void { eval('1'); return h; }\n",
  '__tests__/helper.test.ts': "export const h = eval('2');\n",
  '__mocks__/types.ts': "export type T = number;\nexport const unused = eval('3');\n",
  '__mocks__/kind.ts': "export const k = eval('3a');\n",
  '__fixtures__/cfg.ts': "export const c = eval('3b');\n",
  'lib/side.js':
    "const data = require('./data.spec.js');\nconst min = require('./helper.min.test.js').value;\nexport const lazy = () => import('../__fixtures__/lazy.js');\nif (import.meta.env.DEV) { require('../__mocks__/dev.js'); }\nexport function later() { return require('../__mocks__/later.js'); }\nimport text from '../__fixtures__/snippet.js?raw';\nexport default [data, min, text];\n",
  'lib/data.spec.js': "export const d = eval('4');\n",
  'lib/helper.min.test.js': "export const value = eval('4a');\n",
  '__fixtures__/lazy.js': "export const l = eval('5');\n",
  '__mocks__/dev.js': "export const dv = eval('5a');\n",
  '__mocks__/later.js': "export const lt = eval('5b');\n",
  '__fixtures__/snippet.js': "export const sn = eval('5c');\n",
  'lib/shadow.js':
    "const require = (value) => value;\nexport const label = require('../__mocks__/shadowed.js');\n",
  '__mocks__/shadowed.js': "export const sh = eval('5d');\n",
  'lib/View.js':
    "import { stub } from '../__mocks__/jsx-stub.js';\nexport const View = () => <p>{stub}</p>;\n",
  '__mocks__/jsx-stub.js': "export const stub = eval('5e');\n",
  'lib/wrap.js':
    "(function () {\n  require('../__mocks__/iife.js');\n})();\nexport default require('../__mocks__/def.js');\n",
  '__mocks__/iife.js': "export const ii = eval('5f');\n",
  'lib/early.js':
    "(function () {\n  if (process.env.NODE_ENV !== 'test') return;\n  require('../__mocks__/early.js');\n})();\n(function () {\n  throw new Error('x');\n  require('../__mocks__/after-throw.js');\n})();\n",
  '__mocks__/early.js': "export const ea = eval('5h');\n",
  '__mocks__/after-throw.js': "export const at = eval('5i');\n",
  'lib/fnfirst.js':
    "(function () {\n  'use strict';\n  function helper() {}\n  require('../__mocks__/after-fn.js');\n  helper();\n})();\n",
  '__mocks__/after-fn.js': "export const af = eval('5j');\n",
  'components/Button.stories.jsx':
    "import { story } from '../__mocks__/story-mock.js';\nexport const Primary = () => <button>{story}</button>;\n",
  '__mocks__/story-mock.js': "export const story = eval('5k');\n",
  'setupTests.js': "import './__mocks__/setup-mock.js';\n",
  '__mocks__/setup-mock.js': "export const sm = eval('5l');\n",
  'vitest.setup.ts': "import './__mocks__/vsetup.ts';\n",
  '__mocks__/vsetup.ts': "export const vs = eval('5m');\n",
  '__mocks__/def.js': "export const df = eval('5g');\n",
  '__tests__/untouched.test.ts': "export const u = eval('6');\n",
};
for (const [name, content] of Object.entries(IMPORT_FILES)) {
  fs.mkdirSync(path.dirname(path.join(importTmp, name)), { recursive: true });
  fs.writeFileSync(path.join(importTmp, name), content);
}
const importRun = runRaw([importTmp, '--rdjson']);
let importJson = null;
try {
  importJson = JSON.parse(importRun.stdout);
} catch (e) {
  /* handled below */
}
const importSkipped = ((importJson && importJson.skipped) || []).map((f) =>
  f.split(path.sep).join('/'),
);
const importDiags = (importJson && importJson.diagnostics) || [];
const evalIn = (name) =>
  importDiags.some(
    (d) => d.location.path.split(path.sep).join('/').endsWith(name) && d.code.value === 'no-eval',
  );
const PROMOTED = [
  '__mocks__/patch.ts',
  '__tests__/helper.test.ts',
  '__fixtures__/cfg.ts',
  'lib/data.spec.js',
  'lib/helper.min.test.js',
  '__mocks__/jsx-stub.js',
  '__mocks__/iife.js',
  '__mocks__/def.js',
  '__mocks__/after-fn.js',
];
const STILL_SKIPPED = [
  '__mocks__/types.ts',
  '__mocks__/kind.ts',
  '__fixtures__/lazy.js',
  '__mocks__/dev.js',
  '__mocks__/later.js',
  '__fixtures__/snippet.js',
  '__mocks__/shadowed.js',
  '__mocks__/early.js',
  '__mocks__/after-throw.js',
  '__mocks__/story-mock.js',
  '__mocks__/setup-mock.js',
  '__mocks__/vsetup.ts',
  '__tests__/untouched.test.ts',
];
const promotedOk = PROMOTED.every(
  (name) => evalIn(name) && !importSkipped.some((f) => f.endsWith(name)),
);
const skippedOk = STILL_SKIPPED.every(
  (name) => !evalIn(name) && importSkipped.some((f) => f.endsWith(name)),
);
// The rdjson payload names the promoted files, so the PR gate's Summary can
// say why a test file was linted.
const importedTests = ((importJson && importJson.importedTests) || []).map((f) =>
  f.split(path.sep).join('/'),
);
const payloadOk =
  importedTests.length === PROMOTED.length &&
  PROMOTED.every((name) => importedTests.some((f) => f.endsWith(name)));
if (importRun.status === 0 && promotedOk && skippedOk && payloadOk) {
  pass(
    'test files imported by production code are linted and listed; type-only, conditional, dynamic, ?raw, shadowed-require, dev-only-imported and unimported ones stay skipped',
  );
} else {
  fail(
    `imported-test-file contract broken: status ${importRun.status}, importedTests=${JSON.stringify(importedTests)}, skipped=${JSON.stringify(importSkipped)}, eval in=${JSON.stringify(importDiags.filter((d) => d.code.value === 'no-eval').map((d) => d.location.path))}`,
  );
}
fs.rmSync(importTmp, { recursive: true, force: true });

// A `.js` file with JSX that is broken elsewhere reports the JSX parse's
// error, on the real line — not the plain parse's `Unexpected token <` on the
// JSX (CZ3TDR1-968, Roman on #30). A plain syntax error keeps its own, and so
// does TypeScript syntax, where the JSX parse gets further only on the same
// line.
const jsxErrTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-jsx-error-'));
fs.writeFileSync(
  path.join(jsxErrTmp, 'dup.js'),
  'export const V = () => <i />;\nfunction dup2() {}\nfunction dup2() {}\n',
);
fs.writeFileSync(path.join(jsxErrTmp, 'plain.js'), 'const x = ;\n');
fs.writeFileSync(path.join(jsxErrTmp, 'cast.js'), 'export const x = <any>foo;\n');
fs.writeFileSync(path.join(jsxErrTmp, 'generic.js'), 'export const id = <T,>(x) => x;\n');
const jsxErrRun = runRaw([jsxErrTmp, '--rdjson']);
let jsxErrDiags = [];
try {
  jsxErrDiags = JSON.parse(jsxErrRun.stdout).diagnostics || [];
} catch (e) {
  /* handled below */
}
const parseErrorOf = (name) =>
  jsxErrDiags.find((d) => d.location.path.endsWith(name) && d.code.value === 'CodeQuality');
const dupError = parseErrorOf('dup.js');
const plainError = parseErrorOf('plain.js');
if (
  dupError &&
  dupError.location.range.start.line === 3 &&
  /already been declared/.test(dupError.message) &&
  plainError &&
  plainError.location.range.start.line === 1 &&
  /Unexpected token ;/.test(plainError.message) &&
  ['cast.js', 'generic.js'].every((name) => {
    const error = parseErrorOf(name);
    return error && /Unexpected token </.test(error.message);
  })
) {
  pass(
    'a .js file with JSX broken on a later line reports the real parse error; a plain one and TS syntax keep their own',
  );
} else {
  fail(
    `JSX parse-error contract broken: ${JSON.stringify(jsxErrDiags.map((d) => [d.location.path, d.location.range.start.line, d.message]))}`,
  );
}
fs.rmSync(jsxErrTmp, { recursive: true, force: true });

// The committed hash list (CZ3TDR1-988): it loads, covers the libraries the
// partner repos vendor, leaves out prereleases and the JavaScript of versions
// with known CVEs, and the gate's verification makes no network request.
{
  const { loadHashList } = require('../lib/third-party');
  const { satisfies } = require('../scripts/update-third-party-hashes');
  const listFile = path.join(ROOT, 'third-party', 'hashes.json');
  const list = JSON.parse(fs.readFileSync(listFile, 'utf8'));
  const config = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'third-party', 'libraries.json'), 'utf8'),
  );
  const lookup = loadHashList(listFile);
  const versions = Object.values(list);
  const libraryOf = (entry) => entry.slice(0, entry.lastIndexOf('@'));
  const versionOf = (entry) => entry.slice(entry.lastIndexOf('@') + 1);
  const everyLibraryListed = config.libraries.every((library) =>
    versions.some((entry) => libraryOf(entry) === library.npm),
  );
  const wellFormed = Object.entries(list).every(
    ([hash, entry]) => /^[0-9a-f]{64}$/.test(hash) && /^.+@\d+\.\d+\.\d+$/.test(entry),
  );
  const noPrerelease = versions.every((entry) => !versionOf(entry).includes('-'));
  // jquery publishes JavaScript only, so none of its versions in the list may
  // be in its vulnerable range
  const jquery = config.libraries.find((library) => library.npm === 'jquery');
  const noVulnerableJquery = versions
    .filter((entry) => libraryOf(entry) === 'jquery')
    .every((entry) => !satisfies(versionOf(entry), jquery.vulnerable.range));
  const { advisoryRange } = require('../scripts/update-third-party-hashes');
  const advisoryRangesWork =
    advisoryRange('>= 6.5.1, < 12.1.2') === '>=6.5.1 <12.1.2' &&
    advisoryRange('< 4.0.0-beta.2') === '<4.0.0' &&
    advisoryRange('>= 4.0.0-beta, < 4.0.0-beta.2') === '>=4.0.0 <4.0.0' &&
    advisoryRange('= 3.0.0-rc.1') === '<0.0.0' &&
    satisfies('11.1.4', advisoryRange('>= 6.5.1, < 12.1.2'));
  const rangesWork =
    advisoryRangesWork &&
    satisfies('3.4.1', '<3.5.0') &&
    !satisfies('3.5.0', '<3.5.0') &&
    satisfies('4.2.0', '<3.4.1 || >=4.0.0 <4.3.1') &&
    !satisfies('4.3.1', '<3.4.1 || >=4.0.0 <4.3.1') &&
    satisfies('3.3.7', '<3.4.1 || >=4.0.0 <4.3.1');
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'third-party.js'), 'utf8');
  const offline = !/\bfetch\s*\(|require\(['"](https?|net|dns)['"]\)/.test(source);
  // a listed hash resolves to its library version, an unknown one to nothing
  const [someHash, someEntry] = Object.entries(list)[0];
  const knownHit =
    lookup &&
    lookup(someHash) === someEntry &&
    lookup('0'.repeat(64)) === null &&
    lookup('__proto__') === null &&
    versions.includes('embla-carousel@8.6.0');
  if (
    lookup &&
    Object.keys(list).length > 1000 &&
    everyLibraryListed &&
    wellFormed &&
    noPrerelease &&
    noVulnerableJquery &&
    rangesWork &&
    offline &&
    knownHit
  ) {
    pass(
      'third-party hash list: committed, covers every curated library, no prerelease or vulnerable jQuery, no network in the gate',
    );
  } else {
    fail(
      `third-party hash list broken: ${JSON.stringify({ size: Object.keys(list).length, everyLibraryListed, wellFormed, noPrerelease, noVulnerableJquery, rangesWork, offline, knownHit })}`,
    );
  }
}
// The generator's shrink guard (PR #33 review, round 2): losing a hash is
// shrinking even when the version stays (a partial listing), a hash that only
// moves to a newer version of the same library is not, and a corrupt
// committed list is an error, never an empty one to overwrite silently.
{
  const { summarize, readCommitted } = require('../scripts/update-third-party-hashes');
  const quiet = console.log;
  console.log = () => {};
  let partial;
  let moved;
  try {
    partial = summarize({ a: 'lib@1.0.0', b: 'lib@1.0.0' }, { a: 'lib@1.0.0' });
    moved = summarize({ a: 'lib@1.0.0' }, { a: 'lib@1.1.0', c: 'lib@1.0.0' });
  } finally {
    console.log = quiet;
  }
  const guardTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-hashes-'));
  const corrupt = path.join(guardTmp, 'hashes.json');
  fs.writeFileSync(corrupt, '{\n<<<<<<< HEAD\n');
  let corruptThrows = false;
  try {
    readCommitted(corrupt);
  } catch {
    corruptThrows = true;
  }
  const missingIsEmpty =
    Object.keys(readCommitted(path.join(guardTmp, 'missing.json'))).length === 0;
  fs.rmSync(guardTmp, { recursive: true, force: true });
  if (
    JSON.stringify(partial) === '["lib"]' &&
    JSON.stringify(moved) === '[]' &&
    corruptThrows &&
    missingIsEmpty
  ) {
    pass(
      'hash generator: a lost hash is shrinking, a moved one is not; a corrupt committed list throws',
    );
  } else {
    fail(
      `hash generator guard broken: ${JSON.stringify({ partial, moved, corruptThrows, missingIsEmpty })}`,
    );
  }
}
// An advisory API that cannot be read (GitHub's 403 rate limit without a
// token, a 401 with a rejected one) is a problem that stops the generator, not
// a warning it writes past, and its hint points the right way (Roman on #33).
// Run in a child process: the check is asynchronous.
{
  const probe = `
    global.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
    const { checkAdvisories } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'update-third-party-hashes.js'))});
    console.warn = () => {};
    const lib = { npm: 'swiper', vulnerable: { range: '<12.1.2' } };
    (async () => {
      delete process.env.GITHUB_TOKEN;
      delete process.env.GH_TOKEN;
      const withoutToken = await checkAdvisories(lib, ['11.1.4']);
      process.env.GITHUB_TOKEN = 'invalid';
      global.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
      const withToken = await checkAdvisories(lib, ['11.1.4']);
      process.stdout.write(JSON.stringify([...withoutToken, ...withToken]));
    })();
  `;
  let problems = null;
  try {
    problems = JSON.parse(execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8' }));
  } catch (e) {
    /* handled below */
  }
  if (
    Array.isArray(problems) &&
    problems.length === 2 &&
    /could not be read.*403.*set GITHUB_TOKEN/.test(problems[0]) &&
    /could not be read.*401.*check GITHUB_TOKEN/.test(problems[1])
  ) {
    pass(
      'hash generator: an unreadable advisory API stops the run, with a hint for a missing or a rejected token',
    );
  } else {
    fail(`hash generator advisory failure not reported: ${JSON.stringify(problems)}`);
  }
}
{
  const { summaryOnlyDigest, summaryOnlyIdentity } = require('../lib/reconcile-utils');
  const at = (line, message = 'eval can be harmful.') => ({
    location: { path: 'libs/a.js', range: { start: { line } } },
    code: { value: 'no-eval' },
    message,
  });
  if (
    summaryOnlyDigest(new Set(['b', 'a'])) === summaryOnlyDigest(['a', 'b']) &&
    summaryOnlyDigest(['a']) !== summaryOnlyDigest(['a', 'b']) &&
    // a line shift is not a new announcement, a different finding is
    summaryOnlyDigest([summaryOnlyIdentity(at(3))]) ===
      summaryOnlyDigest([summaryOnlyIdentity(at(9))]) &&
    summaryOnlyDigest([summaryOnlyIdentity(at(3))]) !==
      summaryOnlyDigest([summaryOnlyIdentity(at(3, 'other'))]) &&
    // another occurrence of the same finding is news (a multiset)
    summaryOnlyDigest([summaryOnlyIdentity(at(3))]) !==
      summaryOnlyDigest([summaryOnlyIdentity(at(3)), summaryOnlyIdentity(at(7))])
  ) {
    pass('summaryOnlyDigest: order-free, line-insensitive multiset of Summary-only findings');
  } else {
    fail('summaryOnlyDigest broken');
  }
}

// Partner code outside src/ (CZ3TDR1-937): with --repo-root, the repository
// around the target is linted too, NON-BLOCKING (recommendations), minus what
// never ships: build output, tooling (root-level JS, *.config.*, grunt/,
// scripts/), tests, stories, setup files and --exclude'd directories. A file
// whose content is a library in the hash list (a test list
// here, the committed third-party/hashes.json in CI) is not linted, in either
// scope, and is listed in `thirdParty`; a modified copy and a file that is in
// no list are linted.
const scopeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-outside-'));
const LIB = `export const big = '${'x'.repeat(1100)}';\neval('lib');\n`;
const MODIFIED = LIB.replace("'lib'", "'lib2'");
const UNPOPULAR = `export const other = '${'y'.repeat(1100)}';\neval('other');\n`;
const SCOPE_FILES = {
  'src/a.js': 'export const a = 1;\n',
  'src/vendor-lib.js': LIB,
  'libs/own.js': "export function own() { eval('1'); }\n",
  'libs/lib.js': LIB,
  'libs/lib-modified.js': MODIFIED,
  'libs/unpopular.js': UNPOPULAR,
  'custom/page.html': '<img src="a.png">\n',
  'proxySync.js': "eval('root tooling');\n",
  'webpack.factory.config.js': "eval('config');\n",
  'grunt/copy.js': "eval('grunt');\n",
  'scripts/build.js': "eval('scripts');\n",
  'tests/helper.js': "eval('tests');\n",
  'dist/out.js': "eval('dist');\n",
  'custom/x.stories.js': "eval('story');\n",
  'custom/vitest.setup.js': "eval('setup');\n",
  'excluded/e.js': "eval('excluded');\n",
  'docs/medailonek/store.html': '<img src="a.png">\n',
};
for (const [name, content] of Object.entries(SCOPE_FILES)) {
  fs.mkdirSync(path.dirname(path.join(scopeTmp, name)), { recursive: true });
  fs.writeFileSync(path.join(scopeTmp, name), content);
}
const { sha256: sha256Of } = require('../lib/third-party');
const mapFile = path.join(scopeTmp, 'excluded', 'third-party-map.json');
fs.writeFileSync(
  mapFile,
  JSON.stringify({
    [sha256Of(path.join(scopeTmp, 'libs/lib.js'))]: 'some-lib@1.0.0',
    [sha256Of(path.join(scopeTmp, 'src/vendor-lib.js'))]: 'some-lib@1.0.0',
  }),
);
const mapEnv = {
  ...process.env,
  SHOPTET_LINT_THIRD_PARTY: '',
  SHOPTET_LINT_THIRD_PARTY_MAP: mapFile,
};
const scopeArgs = [
  path.join(scopeTmp, 'src'),
  `--repo-root=${scopeTmp}`,
  `--exclude=${path.join(scopeTmp, 'excluded')}`,
];
const scopeRun = runRaw([...scopeArgs, '--rdjson'], mapEnv);
const scopePlain = runRaw(scopeArgs, mapEnv);
let scopeJson = null;
try {
  scopeJson = JSON.parse(scopeRun.stdout);
} catch (e) {
  /* handled below */
}
const scopeDiags = (scopeJson && scopeJson.diagnostics) || [];
const posixPath = (f) => f.split(path.sep).join('/');
const scopeDiagsIn = (name) => scopeDiags.filter((d) => posixPath(d.location.path).endsWith(name));
const NOT_LINTED = [
  'libs/lib.js',
  'src/vendor-lib.js',
  'proxySync.js',
  'webpack.factory.config.js',
  'grunt/copy.js',
  'scripts/build.js',
  'tests/helper.js',
  'dist/out.js',
  'custom/x.stories.js',
  'custom/vitest.setup.js',
  'excluded/e.js',
  'docs/medailonek/store.html',
];
const LINTED_NON_BLOCKING = [
  'libs/own.js',
  'libs/lib-modified.js',
  'libs/unpopular.js',
  'custom/page.html',
];
const thirdPartyList = ((scopeJson && scopeJson.thirdParty) || []).map(
  (t) => `${posixPath(t.file).split('/').slice(-2).join('/')}=${t.library}`,
);
const scopeOk =
  scopeRun.status === 0 &&
  scopePlain.status === 0 &&
  NOT_LINTED.every((name) => scopeDiagsIn(name).length === 0) &&
  LINTED_NON_BLOCKING.every(
    (name) =>
      scopeDiagsIn(name).length > 0 && scopeDiagsIn(name).every((d) => d.severity === 'WARNING'),
  ) &&
  JSON.stringify(thirdPartyList.sort()) ===
    JSON.stringify(['libs/lib.js=some-lib@1.0.0', 'src/vendor-lib.js=some-lib@1.0.0']);
if (scopeOk) {
  pass(
    'code outside src/ is linted non-blocking; tooling, tests and excluded dirs are not; listed libraries are skipped in both scopes, a modified copy or an unlisted one is linted',
  );
} else {
  fail(
    `outside-src contract broken: status ${scopeRun.status}/${scopePlain.status}, thirdParty=${JSON.stringify(thirdPartyList)}, diags=${JSON.stringify(scopeDiags.map((d) => [posixPath(d.location.path).split('/').slice(-2).join('/'), d.code.value, d.severity]))}`,
  );
}
// A crash while linting outside the target (here: an unreadable file) is
// non-blocking: the run still succeeds, src/ is still gated, and the payload
// says what failed (Copilot on #32). Skipped where chmod does not bite (root).
{
  fs.writeFileSync(path.join(scopeTmp, 'src', 'crash-bad.js'), "export const x = eval('1');\n");
  const locked = path.join(scopeTmp, 'libs', 'locked.js');
  fs.writeFileSync(locked, 'export const locked = 1;\n');
  fs.chmodSync(locked, 0o000);
  let readable = true;
  try {
    fs.readFileSync(locked);
  } catch {
    readable = false;
  }
  if (!readable) {
    const crashRun = runRaw([...scopeArgs, '--rdjson'], mapEnv);
    let crashJson = null;
    try {
      crashJson = JSON.parse(crashRun.stdout);
    } catch (e) {
      /* handled below */
    }
    const srcStillGated =
      crashJson &&
      crashJson.diagnostics.some(
        (d) => posixPath(d.location.path).endsWith('src/crash-bad.js') && d.severity === 'ERROR',
      );
    if (crashRun.status === 0 && srcStillGated && crashJson && crashJson.outsideError) {
      pass('a crash outside src/ is non-blocking: src/ is still gated, outsideError says why');
    } else {
      fail(
        `outside-src crash isolation broken: status ${crashRun.status}, ${crashRun.stdout.slice(0, 300)}`,
      );
    }
  }
  fs.chmodSync(locked, 0o644);
}
// A target holding only listed libraries fails closed, and says which (PR #33
// review): the verified files are named in the message and in `skipped`.
// A corrupt hash list fails safe (everything linted) but warns.
{
  const { spawnSync } = require('child_process');
  const onlyLib = path.join(scopeTmp, 'onlylib');
  fs.mkdirSync(onlyLib, { recursive: true });
  fs.writeFileSync(path.join(onlyLib, 'lib.js'), LIB);
  const onlyRun = spawnSync(process.execPath, ['review.js', onlyLib, '--rdjson'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: mapEnv,
  });
  let onlyJson = null;
  try {
    onlyJson = JSON.parse(onlyRun.stdout);
  } catch (e) {
    /* handled below */
  }
  const named =
    onlyRun.status === 1 &&
    onlyJson &&
    onlyJson.skipped.some((f) => posixPath(f).endsWith('onlylib/lib.js')) &&
    /verified third-party file\(s\): .*lib\.js \(some-lib@1\.0\.0\)/.test(onlyRun.stderr);
  const corrupt = path.join(scopeTmp, 'excluded', 'corrupt.json');
  fs.writeFileSync(corrupt, '{bad');
  const corruptRun = spawnSync(process.execPath, ['review.js', onlyLib, '--rdjson'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...mapEnv, SHOPTET_LINT_THIRD_PARTY_MAP: corrupt },
  });
  let corruptJson = null;
  try {
    corruptJson = JSON.parse(corruptRun.stdout);
  } catch (e) {
    /* handled below */
  }
  const warned =
    /::warning::third-party hash list unreadable/.test(corruptRun.stderr) &&
    corruptJson &&
    corruptJson.diagnostics.some((d) => d.code.value === 'no-eval');
  if (named && warned) {
    pass(
      'only listed libraries in the target: fail closed and named; a corrupt hash list warns and lints everything',
    );
  } else {
    fail(
      `verified-only / corrupt-list contract broken: named=${named} warned=${warned} status=${onlyRun.status}/${corruptRun.status}`,
    );
  }
}
fs.rmSync(scopeTmp, { recursive: true, force: true });

// Messages are bounded — a 70k-char identifier must not produce a comment-
// killing 70k message (round 13).
const longTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-long-'));
fs.writeFileSync(
  path.join(longTmp, 'long.js'),
  'export {};\nconst x' + 'y'.repeat(70000) + ' = 1;\n',
);
const longRun = runRaw([longTmp, '--rdjson']);
let longJson = null;
try {
  longJson = JSON.parse(longRun.stdout);
} catch (e) {
  /* handled below */
}
const maxLen = longJson ? Math.max(...longJson.diagnostics.map((d) => d.message.length), 0) : -1;
if (maxLen > 0 && maxLen <= 1020) pass(`finding messages are bounded (max ${maxLen} chars)`);
else fail(`message bound broken: max ${maxLen}`);
fs.rmSync(longTmp, { recursive: true, force: true });

// Testid findings in multi-line templates must anchor on the line WITH the
// match (round 13) — same class of pin as the czech-comments anchor above.
{
  const testidSource = fs
    .readFileSync(path.join(CASES, 'bad', 'bad-testid.js'), 'utf8')
    .split('\n');
  const wantLine = testidSource.findIndex((l) => l.includes('[data-testid="price"]')) + 1;
  const testidLines = badDiagnostics
    .filter(
      (d) =>
        d.code.value === 'shoptet/no-testid-selector' && d.location.path.endsWith('bad-testid.js'),
    )
    .map((d) => d.location.range.start.line);
  if (wantLine > 0 && testidLines.includes(wantLine)) {
    pass(`testid anchors on the matching template line (${wantLine})`);
  } else {
    fail(`testid anchor broken: expected line ${wantLine} among [${testidLines.join(', ')}]`);
  }
}

// ── eslint-disable parity: a directive naming the CORE id must cover the
// TypeScript replacement exactly as ESLint covers the core rule on .js
// (packages/addon-eslint-config/rules/core-id-directives.js). Measured
// against ESLint itself, so an ESLint upgrade that changes directive
// semantics fails here instead of silently diverging.
console.log('eslint-disable parity (core id, .js vs .ts):');
{
  const { Linter } = require('eslint');
  const { configs } = require('@shoptet/addon-eslint-config');
  const linter = new Linter({ configType: 'flat' });
  const { CORE_RULES_REPLACED_ON } = require('../linters/eslint-linter');
  // On .ts, a core rule the config replaced only runs when an inline config
  // switched it back on — the runner drops its reports, so this does too.
  const unusedLines = (source, filename) =>
    linter
      .verify(source, configs.recommended, { filename })
      .filter(
        (m) => m.ruleId === 'no-unused-vars' || m.ruleId === '@typescript-eslint/no-unused-vars',
      )
      .filter((m) => !(filename.endsWith('.ts') && CORE_RULES_REPLACED_ON.ts.has(m.ruleId)))
      .map((m) => m.line)
      .join(',');
  const DIRECTIVE_CASES = {
    'next-line': '// eslint-disable-next-line no-unused-vars\nconst a = 1;\nexport {};\n',
    'same line': 'const a = 1; // eslint-disable-line no-unused-vars\nexport {};\n',
    justification: '// eslint-disable-next-line no-unused-vars -- kept\nconst a = 1;\nexport {};\n',
    'block range':
      '/* eslint-disable no-unused-vars */\nconst a = 1;\n/* eslint-enable no-unused-vars */\nconst b = 2;\nexport {};\n',
    'bare enable':
      '/* eslint-disable no-unused-vars */\nconst a = 1;\n/* eslint-enable */\nconst b = 2;\nexport {};\n',
    'enable of another id':
      '/* eslint-disable no-unused-vars */\nconst a = 1;\n/* eslint-enable no-console */\nconst b = 2;\nexport {};\n',
    'two ids': '/* eslint-disable no-console, no-unused-vars */\nconst a = 1;\nexport {};\n',
    'nested disable':
      '/* eslint-disable no-unused-vars */\n/* eslint-disable no-unused-vars */\nconst a = 1;\n/* eslint-enable no-unused-vars */\nconst b = 2;\nexport {};\n',
    'line-comment disable': '// eslint-disable no-unused-vars\nconst a = 1;\nexport {};\n',
    'line-comment enable':
      '/* eslint-disable no-unused-vars */\nconst a = 1;\n// eslint-enable no-unused-vars\nconst b = 2;\nexport {};\n',
    'multi-line disable-line':
      'const a = 1; /* eslint-disable-line\n no-unused-vars */\nexport {};\n',
    'multi-line disable-next-line':
      '/* eslint-disable-next-line\n no-unused-vars */\nconst a = 1;\nexport {};\n',
    // Justification and list parsing, as ESLint's ConfigCommentParser does it.
    'triple-dash justification':
      '// eslint-disable-next-line no-unused-vars --- kept\nconst a = 1;\nexport {};\n',
    'trailing dashes (no justification)':
      '// eslint-disable-next-line no-unused-vars --\nconst a = 1;\nexport {};\n',
    'bare enable with justification':
      '/* eslint-disable no-unused-vars */\nconst a = 1;\n/* eslint-enable -- done */\nconst b = 2;\nexport {};\n',
    'quoted id': '// eslint-disable-next-line "no-unused-vars"\nconst a = 1;\nexport {};\n',
    'ids separated by a space':
      '// eslint-disable-next-line no-console no-unused-vars\nconst a = 1;\nexport {};\n',
    'no space after comma':
      '// eslint-disable-next-line no-console,no-unused-vars\nconst a = 1;\nexport {};\n',
    'dashes without spaces':
      '// eslint-disable-next-line no-unused-vars--x\nconst a = 1;\nexport {};\n',
    // Inline config comments: the FIRST configuration of the core id in a
    // block comment applies to the whole file.
    'inline off': '/* eslint no-unused-vars: "off" */\nconst a = 1;\nexport {};\n',
    'inline 0': '/* eslint no-unused-vars: 0 */\nconst a = 1;\nexport {};\n',
    'inline ["off"]': '/* eslint no-unused-vars: ["off"] */\nconst a = 1;\nexport {};\n',
    'inline unquoted off': '/* eslint no-unused-vars: off */\nconst a = 1;\nexport {};\n',
    'inline quoted key': '/* eslint "no-unused-vars": "off" */\nconst a = 1;\nexport {};\n',
    'inline off after the code': 'const a = 1;\n/* eslint no-unused-vars: "off" */\nexport {};\n',
    'inline off among other rules':
      '/* eslint no-console: "off", no-unused-vars: "off" */\nconst a = 1;\nexport {};\n',
    'inline off with justification':
      '/* eslint no-unused-vars: "off" -- legacy */\nconst a = 1;\nexport {};\n',
    'inline off in a line comment (ignored)':
      '// eslint no-unused-vars: "off"\nconst a = 1;\nexport {};\n',
    'inline off of another rule': '/* eslint no-console: "off" */\nconst a = 1;\nexport {};\n',
    'inline off of a longer id': '/* eslint no-unused-vars-x: "off" */\nconst a = 1;\nexport {};\n',
    'inline error, then off (first wins)':
      '/* eslint no-unused-vars: "error" */\n/* eslint no-unused-vars: "off" */\nconst a = 1;\nexport {};\n',
  };
  for (const [name, source] of Object.entries(DIRECTIVE_CASES)) {
    const js = unusedLines(source, 'probe.js');
    const ts = unusedLines(source, 'probe.ts');
    if (js === ts) pass(`${name}: same lines on .js and .ts ([${js}])`);
    else fail(`${name}: .js reports lines [${js}], .ts reports [${ts}]`);
  }

  // The one documented divergence (README): after a BARE `eslint-disable`,
  // `eslint-enable <core id>` re-enables the core rule on .js, but cannot
  // re-enable the replacement on .ts — the bare disable switched it off
  // natively and a wrapper can only drop reports, never add them. A false
  // negative; pinned so it stays deliberate (and so a fix is noticed).
  const bareThenCore =
    '/* eslint-disable */\nconst a = 1;\n/* eslint-enable no-unused-vars */\nconst b = 2;\nexport {};\n';
  const js = unusedLines(bareThenCore, 'probe.js');
  const ts = unusedLines(bareThenCore, 'probe.ts');
  // Second documented divergence: an inline config that overrides the core
  // id's OPTIONS cannot be applied to the replacement (it keeps the profile's
  // options), so it may still report what the override would have allowed.
  const optionsOverride =
    '/* eslint no-unused-vars: ["error", { varsIgnorePattern: "^_" }] */\nconst _a = 1;\nexport {};\n';
  const optJs = unusedLines(optionsOverride, 'probe.js');
  const optTs = unusedLines(optionsOverride, 'probe.ts');
  if (optJs === '' && optTs === '2') {
    pass('documented divergence: an inline options override of the core id applies to .js only');
  } else {
    fail(
      `inline options override changed: .js [${optJs}], .ts [${optTs}] — update README and this pin`,
    );
  }
  if (js === '4' && ts === '') {
    pass('documented divergence: bare disable + core-id enable re-enables .js only');
  } else {
    fail(
      `bare disable + core-id enable changed: .js [${js}], .ts [${ts}] — update README and this pin`,
    );
  }
}

console.log(failures ? `\n${failures} failure(s).` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
