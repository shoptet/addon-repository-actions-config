// Regression suite for the PR gate: the `review` job of checks.workflow.yml,
// end to end — the review tool installed from its lockfiles, the real review.js
// started by the command in the YAML, and the reconcile github-script block run
// against a real two-commit addon repository with a mocked GitHub API.
// Requires: node, ruby, git, yarn and network access to the npm registry.
//
// Usage: node tests/test-review-gate.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { ROOT, loadWorkflow, stepLabel } = require('./lib/workflow');
const { REVIEW_STEPS: STEPS, REVIEW_SHAPE, assertShape } = require('./lib/job-shapes');

const SELF = 'tests/test-review-gate.js';
const FIXTURES = path.join(ROOT, 'tests/fixtures/review');
const RUNNER = path.join(ROOT, 'tests/run-github-script.js');

// aborts on any key or value of the job the suite does not emulate
const workflow = loadWorkflow('checks.workflow.yml');
assertShape(workflow, 'review', REVIEW_SHAPE);
const job = workflow.jobs.review;
const step = (name) => job.steps.find((candidate) => stepLabel(candidate) === name);

const toolDir = step(STEPS.checkoutTool).with.path;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'review-gate-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 }));
const WORKSPACE = path.join(TMP, 'workspace');

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.log(`FAIL: ${name}`);
    if (detail) console.log(detail.replace(/^/gm, '    '));
  }
}
const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);

// The shell GitHub uses for a `run:` step without an explicit one.
function runShell(script, cwd) {
  const file = path.join(TMP, 'step.sh');
  fs.writeFileSync(file, script);
  return spawnSync('bash', ['-e', file], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GITHUB_WORKSPACE: WORKSPACE },
  });
}

// The "Run linters" command as the workflow declares it, for either event kind.
function lintCommand(pullRequest) {
  return step(STEPS.lint).run.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (unused, expression) => {
    const match = /^github\.event\.pull_request && '([^']*)' \|\| ''$/.exec(expression);
    if (!match) {
      throw new Error(`Unsupported expression "${expression}" in the lint step — update ${SELF}.`);
    }
    return pullRequest ? match[1] : '';
  });
}

// "Checkout review tool" + the two install steps: this repository's working
// copy (not main, which the real job checks out — the point is to test the
// change before it gets there), installed from the committed lockfiles.
function installReviewTool() {
  const target = path.join(WORKSPACE, toolDir);
  const files = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      'linter_review_tool',
      'packages',
      'package.json',
      'yarn.lock',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  for (const file of files.split('\0').filter(Boolean)) {
    if (!fs.existsSync(path.join(ROOT, file))) continue; // deleted, not yet committed
    fs.mkdirSync(path.join(target, path.dirname(file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(target, file));
  }
  for (const name of [STEPS.installRoot, STEPS.installTool]) {
    const { run, 'working-directory': directory } = step(name);
    const result = runShell(run, path.join(WORKSPACE, directory));
    if (result.status !== 0) {
      throw new Error(`Step "${name}" failed:\n${result.stdout}${result.stderr}`);
    }
    check(`review tool installs: ${name}`, true);
  }
}

function git(...args) {
  return execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', ...args], {
    cwd: WORKSPACE,
    encoding: 'utf8',
  }).trim();
}

// A partner repository for one case: a base commit (the clean reference addon)
// and a head commit with the case's changes on top.
function createRepository(name) {
  for (const entry of fs.readdirSync(WORKSPACE)) {
    if (entry !== toolDir) fs.rmSync(path.join(WORKSPACE, entry), { recursive: true, force: true });
  }
  const overlay = (side) => {
    const directory = path.join(FIXTURES, 'cases', name, side);
    if (fs.existsSync(directory)) fs.cpSync(directory, WORKSPACE, { recursive: true });
  };
  git('init', '-q');
  fs.appendFileSync(
    path.join(WORKSPACE, '.git/info/exclude'),
    `${toolDir}/\nreview-findings.json\n`,
  );
  fs.cpSync(path.join(FIXTURES, 'base'), WORKSPACE, { recursive: true });
  overlay('base');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  overlay('head');
  git('add', '-A');
  git('commit', '-qm', 'head');
  return { base, head: git('rev-parse', 'HEAD') };
}

// What pulls.listFiles returns for the head commit.
function changedFiles({ base, head }, { omitPatch = false } = {}) {
  return git('diff', '--name-only', base, head)
    .split('\n')
    .filter(Boolean)
    .map((filename) => {
      const diff = git('diff', base, head, '--', filename);
      const [added, deleted] = git('diff', '--numstat', base, head, '--', filename).split('\t');
      const file = { filename, changes: Number(added) + Number(deleted) };
      if (!omitPatch) file.patch = diff.slice(diff.indexOf('\n@@') + 1);
      return file;
    });
}

let runNumber = 0;
function reconcile(commits, { omitPatch, reviewComments = [], reviews = [] } = {}) {
  const id = ++runNumber;
  const file = (suffix) => path.join(TMP, `reconcile-${id}.${suffix}`);
  fs.writeFileSync(file('js'), step(STEPS.reconcile).with.script);
  fs.writeFileSync(
    file('fixture.json'),
    JSON.stringify({
      workspace: WORKSPACE,
      stepSummary: file('summary'),
      report: file('report.json'),
      pr: { number: 1, head: { sha: commits.head }, base: { sha: commits.base } },
      files: changedFiles(commits, { omitPatch }),
      reviewComments,
      reviews,
    }),
  );
  const result = spawnSync('node', [RUNNER, file('js'), file('fixture.json')], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const report = fs.existsSync(file('report.json'))
    ? JSON.parse(fs.readFileSync(file('report.json'), 'utf8'))
    : null;
  return { status: result.status, log: result.stdout + result.stderr, report };
}

function lint(pullRequest = true) {
  const result = runShell(
    lintCommand(pullRequest),
    path.join(WORKSPACE, step(STEPS.lint)['working-directory']),
  );
  const findings = path.join(WORKSPACE, 'review-findings.json');
  return {
    status: result.status,
    log: result.stderr,
    diagnostics:
      result.status === 0 ? JSON.parse(fs.readFileSync(findings, 'utf8')).diagnostics : [],
  };
}

// The findings the gate reported, from the Summary table — the one complete list
// (inline comments are capped). Columns: icon, file, line, rule, message.
function reportedRows(report) {
  return report.summary
    .filter((entry) => entry.kind === 'table')
    .flatMap((entry) => entry.value.slice(1));
}

function reportedRules(report, icon) {
  const rows = reportedRows(report).filter((row) => row[0] === icon);
  return [...new Set(rows.map((row) => row[3]))].sort();
}

const postedComments = (report) => report.createdReviews.flatMap((review) => review.comments ?? []);

// What the GitHub API would return on the next push, after the reviews of a run.
function postedState(report) {
  const user = { login: 'github-actions[bot]' };
  return {
    reviewComments: postedComments(report).map(({ body }, index) => ({
      id: index + 1,
      user,
      body,
    })),
    reviews: report.createdReviews.map((review, index) => ({
      id: index + 1,
      user,
      state: review.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED',
      body: review.body,
    })),
  };
}

function runCase(name, expected) {
  const commits = createRepository(name);
  const linted = lint();
  check(`${name}: the lint step succeeds`, linted.status === 0, linted.log);
  if (linted.status !== 0) return;
  check(
    `${name}: files were actually linted`,
    /Reviewing [1-9]\d* file/.test(linted.log),
    linted.log,
  );

  const variants = [[name, {}]];
  // large files come without a patch: the step must rebuild it with git diff
  if (expected.blockers.length) variants.push([`${name} (no API patch)`, { omitPatch: true }]);

  for (const [label, options] of variants) {
    const run = reconcile(commits, options);
    const { report } = run;
    const blocks = expected.blockers.length > 0;
    check(
      `${label}: the gate ${blocks ? 'fails' : 'passes'}`,
      run.status === (blocks ? 1 : 0) && (report.failure !== null) === blocks,
      run.log,
    );
    const events = report.createdReviews.map((review) => review.event);
    check(
      `${label}: verdict is ${blocks ? '' : 'not '}REQUEST_CHANGES`,
      events.includes('REQUEST_CHANGES') === blocks,
      JSON.stringify(events),
    );
    for (const [kind, icon] of [
      ['blockers', '❌'],
      ['recommendations', '⚠️'],
    ]) {
      const actual = reportedRules(report, icon);
      check(
        `${label}: exact ${kind}`,
        same(actual, [...expected[kind]].sort()),
        `expected ${JSON.stringify([...expected[kind]].sort())}\nactual   ${JSON.stringify(actual)}`,
      );
    }
    const reported = new Set([...reportedRules(report, '❌'), ...reportedRules(report, '⚠️')]);
    const offDiff = [...new Set(linted.diagnostics.map((d) => d.code.value))]
      .filter((rule) => !reported.has(rule))
      .sort();
    // where the comments land: GitHub rejects a whole review over one bad anchor
    const anchors = postedComments(report)
      .map((c) => `${c.path}:${c.line} ${/`([^`]+)`/.exec(c.body)?.[1]}`)
      .sort();
    check(
      `${label}: exact inline comments`,
      same(anchors, expected.comments),
      `expected ${JSON.stringify(expected.comments)}\nactual   ${JSON.stringify(anchors)}`,
    );
    check(
      `${label}: comments are on the new side of the head commit`,
      postedComments(report).every((comment) => comment.side === 'RIGHT') &&
        report.createdReviews.every((review) => review.commit_id === commits.head),
      JSON.stringify(report.createdReviews),
    );
    const outside = reportedRows(report)
      .filter((row) => !row[1].startsWith('src/'))
      .map((row) => `${row[1]}:${row[2]} ${row[3]}`)
      .sort();
    check(
      `${label}: exact Summary-only findings outside src/`,
      same(outside, expected.summaryOnly),
      `expected ${JSON.stringify(expected.summaryOnly)}\nactual   ${JSON.stringify(outside)}`,
    );
    if (expected.summaryOnly.length) {
      check(
        `${label}: the findings outside src/ are announced`,
        report.createdReviews.length === 1 &&
          report.createdReviews[0].body.includes('outside `src/`'),
        JSON.stringify(report.createdReviews),
      );
    }

    // a run that finds the same as the one before must not post anything again
    const again = reconcile(commits, { ...options, ...postedState(report) });
    check(
      `${label}: an unchanged second run posts, deletes and dismisses nothing`,
      again.status === run.status &&
        !again.report.createdReviews.length &&
        !again.report.deletedComments.length &&
        !again.report.dismissedReviews.length,
      `${again.log}\n${JSON.stringify(again.report)}`,
    );
    check(
      `${label}: only findings on unchanged lines are left out`,
      same(offDiff, [...expected.offDiff].sort()),
      `expected ${JSON.stringify(expected.offDiff)}\nactual   ${JSON.stringify(offDiff)}`,
    );
    check(
      `${label}: no warnings from the reconcile step`,
      !report.warnings.length,
      report.warnings.join('\n'),
    );
  }
}

// Second push on a blocked PR: once the blockers are gone, the step removes its
// comments and dismisses its REQUEST_CHANGES.
function runFixedPush() {
  const commits = createRepository('violations');
  lint();
  const first = reconcile(commits);
  const comments = first.report.createdReviews.flatMap((review) => review.comments);
  git('checkout', '-q', commits.base, '--', 'src');
  git('rm', '-qrf', '--ignore-unmatch', 'src/footer/banner.html');
  fs.appendFileSync(path.join(WORKSPACE, 'src/footer/script.js'), '\nexport const FIXED = true;\n');
  git('add', '-A');
  git('commit', '-qm', 'fix');
  const linted = lint();
  const bot = { login: 'github-actions[bot]' };
  const second = reconcile(
    { base: commits.base, head: git('rev-parse', 'HEAD') },
    {
      reviewComments: comments.map((comment, index) => ({
        id: index + 1,
        user: bot,
        body: comment.body,
      })),
      reviews: [{ id: 99, user: bot, state: 'CHANGES_REQUESTED', body: '' }],
    },
  );
  check('fixed push: the gate passes', linted.status === 0 && second.status === 0, second.log);
  check(
    'fixed push: stale comments are deleted and REQUEST_CHANGES is dismissed',
    comments.length > 0 &&
      second.report.deletedComments.length === comments.length &&
      same(second.report.dismissedReviews, [99]) &&
      !second.report.createdReviews.length,
    JSON.stringify(second.report),
  );
}

// A push that adds a finding while the verdict already stands: the new finding
// is commented, without a second REQUEST_CHANGES.
function runNewFindingPush() {
  const commits = createRepository('violations');
  lint();
  const first = reconcile(commits);
  fs.appendFileSync(path.join(WORKSPACE, 'src/footer/script.js'), "console.log('later');\n");
  git('add', '-A');
  git('commit', '-qm', 'another finding');
  const linted = lint();
  const head = git('rev-parse', 'HEAD');
  const second = reconcile({ base: commits.base, head }, postedState(first.report));
  check(
    'new finding on a blocked PR: the gate still fails',
    linted.status === 0 && second.status === 1,
    second.log,
  );
  const events = second.report.createdReviews.map((review) => review.event);
  const bodies = postedComments(second.report).map((comment) => `${comment.path} ${comment.body}`);
  check(
    'new finding on a blocked PR: only it is posted, without a second REQUEST_CHANGES',
    same(events, ['COMMENT']) &&
      bodies.length === 1 &&
      bodies[0].startsWith('src/footer/script.js') &&
      bodies[0].includes('`no-console`'),
    JSON.stringify(second.report.createdReviews),
  );
}

// Callers that do not run on pull_request get the exit code of a plain run.
function runFallbackGate(name, expected) {
  createRepository(name);
  const linted = runShell(lintCommand(false), WORKSPACE);
  const result = runShell(
    step(STEPS.fallback).run,
    path.join(WORKSPACE, step(STEPS.fallback)['working-directory']),
  );
  const blocks = expected.blockers.length > 0;
  check(
    `${name} (non-PR event): the fail-safe gate ${blocks ? 'fails' : 'passes'}`,
    linted.status === 0 && result.status === (blocks ? 1 : 0),
    result.stdout + result.stderr,
  );
}

const spec = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'expected.json'), 'utf8'));
delete spec.$comment;
const cases = fs
  .readdirSync(path.join(FIXTURES, 'cases'))
  .filter((n) => !n.startsWith('.'))
  .sort();
check(
  'every case has a spec entry and every entry has a case',
  same(cases, Object.keys(spec).sort()),
  `cases: ${cases.join(', ')}\nspec:  ${Object.keys(spec).sort().join(', ')}`,
);

fs.mkdirSync(WORKSPACE, { recursive: true });
installReviewTool();
for (const name of cases.filter((n) => spec[n])) runCase(name, spec[name]);
runFixedPush();
runNewFindingPush();
runFallbackGate('clean', spec.clean);
runFallbackGate('violations', spec.violations);

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
process.exitCode = failed > 0 ? 1 : 0;
