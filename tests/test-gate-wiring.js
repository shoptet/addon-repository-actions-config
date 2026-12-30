// Tests what decides whether the regression suite runs and what it reports: the
// shape of regression.yml (and of the workflows it stands in for), the change
// detection and the "gate" job's script. regression.yml runs this in the
// "changes" job, before anything can be skipped, and ci.yml runs it too, so that
// a change to regression.yml alone cannot switch it off.
// Requires only node, ruby, git and bash — nothing is installed.
//
// Usage: node tests/test-gate-wiring.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');
const { loadWorkflows, checkDrift } = require('./lib/gate-drift');
const { BUILD_STEPS, REVIEW_STEPS } = require('./lib/job-shapes');
const { isRelevant } = require('./changes');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-wiring-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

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

const buildStep = (w, name) => w.build.jobs.build.steps.find((step) => step.name === name);
const reviewStep = (w, name) => w.checks.jobs.review.steps.find((step) => step.name === name);
const changesStep = (w, index) => w.gate.jobs.changes.steps[index];
const gateStep = (w) => w.gate.jobs.gate.steps[0];
const lastStep = (w, job) => w.gate.jobs[job].steps.at(-1);

// Each change the shape and drift checks exist for.
const MUTATIONS = [
  ['a bumped upload-artifact', (w) => (buildStep(w, BUILD_STEPS.upload).uses += '9')],
  ['a bumped setup-node', (w) => (buildStep(w, BUILD_STEPS.node).uses += '9')],
  ['a bumped setup-node in the review job', (w) => (reviewStep(w, REVIEW_STEPS.node).uses += '9')],
  ['a bumped github-script', (w) => (reviewStep(w, REVIEW_STEPS.reconcile).uses += '9')],
  ['a bumped addon checkout', (w) => (reviewStep(w, REVIEW_STEPS.checkoutAddon).uses += '9')],
  [
    'a new upload input',
    (w) => (buildStep(w, BUILD_STEPS.upload).with['include-hidden-files'] = true),
  ],
  [
    'if-no-files-found: warn',
    (w) => (buildStep(w, BUILD_STEPS.upload).with['if-no-files-found'] = 'warn'),
  ],
  ['a reordered step', (w) => w.build.jobs.build.steps.reverse()],
  [
    'continue-on-error on the build step',
    (w) => (buildStep(w, BUILD_STEPS.build)['continue-on-error'] = true),
  ],
  [
    'continue-on-error on the reconcile step',
    (w) => (reviewStep(w, REVIEW_STEPS.reconcile)['continue-on-error'] = true),
  ],
  ['if: always() on the upload step', (w) => (buildStep(w, BUILD_STEPS.upload).if = 'always()')],
  ['if: false on the review job', (w) => (w.checks.jobs.review.if = 'false')],
  ['a changed step condition', (w) => (reviewStep(w, REVIEW_STEPS.reconcile).if = 'false')],
  ['env on the lint step', (w) => (reviewStep(w, REVIEW_STEPS.lint).env = { NODE_OPTIONS: '-x' })],
  ['env on the build job', (w) => (w.build.jobs.build.env = { CI: 'false' })],
  ['env on the build workflow', (w) => (w.build.env = { CI: 'false' })],
  [
    'another review tool ref',
    (w) => (reviewStep(w, REVIEW_STEPS.checkoutTool).with.ref = 'some-branch'),
  ],
  [
    'a shallow addon checkout',
    (w) => (reviewStep(w, REVIEW_STEPS.checkoutAddon).with['fetch-depth'] = 1),
  ],
  [
    'persisted build credentials',
    (w) => (buildStep(w, BUILD_STEPS.checkout).with['persist-credentials'] = true),
  ],
  // regression.yml itself
  ['an unaggregated job', (w) => w.gate.jobs.gate.needs.pop()],
  ['a fixed relevant output', (w) => (w.gate.jobs.changes.outputs.relevant = 'false')],
  [
    'change detection on the head commit only',
    (w) => (changesStep(w, 0).with.ref = '${{ github.event.pull_request.head.sha }}'),
  ],
  ['a fixed event name', (w) => (changesStep(w, 2).run = 'node tests/changes.js push')],
  ['the wiring tests dropped', (w) => w.gate.jobs.changes.steps.splice(1, 1)],
  [
    'the wiring tests moved after the decision',
    (w) => w.gate.jobs.changes.steps.push(...w.gate.jobs.changes.steps.splice(1, 1)),
  ],
  [
    'a gate blind to the other jobs',
    (w) => (gateStep(w).env.RESULTS = '${{ needs.changes.result }}'),
  ],
  ['a gate assuming changes succeeded', (w) => (gateStep(w).env.CHANGES = 'success')],
  ['a gate script that cannot fail', (w) => (gateStep(w).run = 'true')],
  ['a conditional gate step', (w) => (gateStep(w).if = 'matrix.pin')],
  ['a conditional gate job', (w) => (w.gate.jobs.gate.if = 'false')],
  ['a conditional suite step', (w) => (lastStep(w, 'review-gate').if = 'matrix.pin')],
  ['a replaced suite command', (w) => (lastStep(w, 'review-gate').run = 'true')],
  ['an advisory suite step', (w) => (lastStep(w, 'review-gate')['continue-on-error'] = true)],
  ['another shell for every step', (w) => (w.gate.defaults.run.shell = 'bash -c true {0}')],
  [
    'a path-filtered pull_request trigger',
    (w) => (w.gate.on.pull_request = { paths: ['tests/**'] }),
  ],
  ['a narrowed push filter', (w) => w.gate.on.push.paths.pop()],
  [
    'the changes job rewritten to skip everything',
    (w) => {
      changesStep(w, 1).run = 'true';
      w.gate.jobs.changes.outputs.relevant = 'false';
    },
  ],
  ['a deleted broken-build assertion', (w) => w.gate.jobs['broken-build'].steps.pop()],
  ['an assertion fed a fixed outcome', (w) => (lastStep(w, 'broken-build').env.BUILD = 'failure')],
  ['a matrix reduced to one leg', (w) => w.gate.jobs.build.strategy.matrix.include.splice(1)],
  [
    'every leg building the clean fixture',
    (w) => (w.gate.jobs.build.steps[1].env.FIXTURE = 'clean'),
  ],
  ['the wiring tests dropped from ci.yml', (w) => w.ci.jobs['workflow-script-tests'].steps.pop()],
  ['a conditional ci.yml job', (w) => (w.ci.jobs['workflow-script-tests'].if = 'false')],
  [
    'advisory wiring tests in ci.yml',
    (w) => (w.ci.jobs['workflow-script-tests'].steps.at(-1)['continue-on-error'] = true),
  ],
  ['ci.yml ignoring main', (w) => (w.ci.on.pull_request = { 'branches-ignore': ['main'] })],
  ['ci.yml running on closed only', (w) => (w.ci.on.pull_request = { types: ['closed'] })],
  [
    'a ci.yml job waiting on another',
    (w) => (w.ci.jobs['workflow-script-tests'].needs = 'actionlint'),
  ],
  [
    'another shell for the ci.yml wiring tests',
    (w) => (w.ci.jobs['workflow-script-tests'].steps.at(-1).shell = 'bash -c true {0}'),
  ],
  [
    'ci.yml testing main instead of the change',
    (w) => (w.ci.jobs['workflow-script-tests'].steps[0].with.ref = 'main'),
  ],
  ['a path-filtered ci.yml', (w) => (w.ci.on.pull_request = { paths: ['src/**'] })],
];

function testDrift(workflows) {
  const problems = checkDrift(workflows);
  check(
    'regression.yml and ci.yml match the workflows under test',
    !problems.length,
    problems.join('\n'),
  );
  for (const [change, mutate] of MUTATIONS) {
    const mutated = structuredClone(workflows);
    try {
      mutate(mutated);
    } catch (error) {
      // the workflow lost what the case edits; the first check says what
      check(`drift guard reports ${change}`, false, `cannot apply the change: ${error.message}`);
      continue;
    }
    check(
      `drift guard reports ${change}`,
      !isDeepStrictEqual(mutated, workflows) && checkDrift(mutated).length > 0,
    );
  }
}

// The "gate" job's own script, run against the job results it can be handed.
function testGateVerdict(gate) {
  const script = path.join(TMP, 'gate.sh');
  fs.writeFileSync(script, gate.jobs.gate.steps[0].run);
  for (const [changes, relevant, results, passes] of [
    ['success', 'true', 'success success success', true],
    ['success', 'false', 'success skipped skipped', true],
    ['success', 'true', 'success skipped success', false],
    ['success', 'true', 'success failure success', false],
    ['success', 'false', 'success failure skipped', false],
    ['success', 'false', 'success cancelled skipped', false],
    ['success', '', 'success skipped skipped', false],
    ['success', 'true', '', false],
    ['failure', '', 'failure skipped skipped', false],
    ['failure', 'false', 'failure skipped skipped', false],
    ['cancelled', 'false', 'cancelled skipped skipped', false],
    ['skipped', 'false', 'skipped skipped skipped', false],
  ]) {
    const env = { ...process.env, CHANGES: changes, RELEVANT: relevant, RESULTS: results };
    const { status } = spawnSync('bash', ['-e', '-o', 'pipefail', script], { env });
    check(
      `gate ${passes ? 'passes' : 'fails'} on changes=${changes} relevant=${relevant || '-'} [${results}]`,
      (status === 0) === passes,
    );
  }
}

function testPathMatching(patterns) {
  for (const [files, relevant] of [
    [['README.md', 'doc/overview.md'], false],
    [['testsuite.md', 'package.json.bak'], false],
    [['README.md', 'tests/fixtures/review/expected.json'], true],
    [['.github/workflows/checks.workflow.yml'], true],
    [['packages/addon-eslint-config/index.js'], true],
    [['yarn.lock'], true],
  ]) {
    check(
      `path filter: ${files.join(', ')} -> ${relevant}`,
      isRelevant(files, patterns) === relevant,
    );
  }
}

// A repository whose HEAD is the merge commit of a pull request, as GitHub
// checks it out: HEAD^1 is the base branch, HEAD^2 the pull request.
let repositories = 0;
function mergeCommit({ base, pull }) {
  const dir = path.join(TMP, `repo-${++repositories}`);
  fs.mkdirSync(dir);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', ...args], {
      cwd: dir,
      stdio: 'pipe',
    });
  const commit = (change) => {
    change({
      write: (file) => {
        fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
        fs.appendFileSync(path.join(dir, file), `${file}\n`);
      },
      move: (from, to) => git('mv', from, to),
    });
    git('add', '-A');
    git('commit', '-qm', 'change');
  };
  git('init', '-q', '-b', 'main');
  commit(({ write }) => ['README.md', 'tests/old.sh'].forEach(write));
  git('checkout', '-q', '-b', 'pull');
  pull.forEach(commit);
  git('checkout', '-q', 'main');
  base.forEach(commit);
  git('merge', '-q', '--no-ff', '-m', 'merge', 'pull');
  return dir;
}

function detect(dir, event) {
  const output = path.join(TMP, 'output');
  fs.writeFileSync(output, '');
  const { status } = spawnSync('node', [path.join(__dirname, 'changes.js'), event], {
    cwd: dir,
    env: { ...process.env, GITHUB_OUTPUT: output },
  });
  return { status, output: fs.readFileSync(output, 'utf8') };
}

// changes.js end to end, the way the "detect" step runs it.
function testChangeDetection() {
  const docs = ({ write }) => write('doc/notes.md');
  const watched = ({ write }) => write('tests/new.sh');
  for (const [label, event, history, relevant] of [
    // the watched file is not in the last commit of the pull request
    ['an earlier commit touches tests/', 'pull_request', { pull: [watched, docs], base: [] }, true],
    // what the base branch gained meanwhile is not the pull request's change
    [
      'only docs, while main changed tests/',
      'pull_request',
      { pull: [docs], base: [watched] },
      false,
    ],
    [
      'a file moved out of tests/',
      'pull_request',
      { pull: [({ move }) => move('tests/old.sh', 'old.sh')], base: [] },
      true,
    ],
    ['a push', 'push', { pull: [docs], base: [] }, true],
  ]) {
    const result = detect(mergeCommit(history), event);
    check(
      `change detection, ${label}: relevant=${relevant}`,
      result.status === 0 && result.output === `relevant=${relevant}\n`,
      JSON.stringify(result),
    );
  }
  const unknown = detect(mergeCommit({ pull: [docs], base: [] }), 'schedule');
  check(
    'change detection fails on an unexpected event',
    unknown.status !== 0 && unknown.output === '',
    JSON.stringify(unknown),
  );
}

const workflows = loadWorkflows();
testDrift(workflows);
testGateVerdict(workflows.gate);
testPathMatching(workflows.gate.on.push.paths);
testChangeDetection();

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
process.exitCode = failed > 0 ? 1 : 0;
