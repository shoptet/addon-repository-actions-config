// The gate workflow (.github/workflows/regression.yml) has to spell out the
// `uses:` steps of default.workflow.yml — GitHub cannot choose an action at run
// time. This guard fails when the two disagree, so the suite cannot go on
// testing an action version or a step sequence the build no longer has.
const { isDeepStrictEqual } = require('util');
const { loadWorkflow, getJob, stepLabel } = require('./workflow');
const {
  BUILD_SHAPE,
  REVIEW_SHAPE,
  CHANGES_SHAPE,
  GATE_SHAPE,
  CI_SHAPE,
  differences,
  shapeProblems,
} = require('./job-shapes');

const SELF = 'tests/lib/gate-drift.js';
const HARNESS_STEP = /build-harness\.js step "([^"]+)"/;
const OUTPUT = (name) => `\${{ steps.wf.outputs.${name} }}`;
const UPLOAD_OUTPUTS = {
  name: 'artifact_name',
  path: 'artifact_path',
  'if-no-files-found': 'if_no_files_found',
  'compression-level': 'compression_level',
  'retention-days': 'retention_days',
};

function loadWorkflows() {
  return {
    build: loadWorkflow('default.workflow.yml'),
    checks: loadWorkflow('checks.workflow.yml'),
    gate: loadWorkflow('regression.yml'),
    ci: loadWorkflow('ci.yml'),
  };
}

const action = (ref) => ref.split('@')[0];

// Jobs that may be skipped run only when the `changes` job says something
// relevant changed; "gate" covers them all as one required status check.
const RELEVANT = "needs.changes.outputs.relevant == 'true'";
// the only steps of the suite that are expected to fail, and asserted to
const EXPECTED_FAILURES = ['broken-build/build', 'broken-build/upload'];
// the only conditional step: the pin check of the legs that have a pin
const CONDITIONAL_STEP = { job: 'build', name: 'Check the pin was honoured', if: 'matrix.pin' };
// every leg of the build matrix: in CI, yarn, pnpm, the pins and webpack are
// covered by nothing else
const BUILD_MATRIX = {
  include: [
    { id: 'clean-npm', fixture: 'clean', pm: 'npm' },
    { id: 'clean-yarn', fixture: 'clean', pm: 'yarn' },
    { id: 'clean-pnpm', fixture: 'clean', pm: 'pnpm' },
    { id: 'pinned-npm', fixture: 'clean', pm: 'npm', pin: 'npm@10.9.2' },
    { id: 'pinned-yarn', fixture: 'clean', pm: 'yarn', pin: 'yarn@1.22.19' },
    { id: 'pinned-pnpm', fixture: 'clean', pm: 'pnpm', pin: 'pnpm@9.15.9' },
    { id: 'webpack-yarn', fixture: 'webpack', pm: 'yarn' },
  ],
};
// steps whose environment decides what they assert: both are compared exactly
const PINNED_STEPS = {
  build: [
    {
      name: 'Lay out the fixture addon',
      env: { FIXTURE: '${{ matrix.fixture }}', PM: '${{ matrix.pm }}', PIN: '${{ matrix.pin }}' },
      run: 'node suite/tests/build-harness.js materialize "$FIXTURE" "$PM" . --package-manager "$PIN"',
    },
  ],
  // without it the job passes whatever the build did (continue-on-error)
  'broken-build': [
    {
      name: 'Assert the build failed and nothing was produced',
      env: {
        BUILD: '${{ steps.build.outcome }}',
        UPLOAD: '${{ steps.upload.outcome }}',
        ARTIFACT_PATH: '${{ steps.wf.outputs.artifact_path }}',
      },
      run: `echo "build: $BUILD, upload: $UPLOAD"
[ "$BUILD" = "failure" ]
[ "$UPLOAD" = "failure" ]
[ ! -e "$ARTIFACT_PATH" ]
# the failure has to be the missing import, not a broken suite
grep -q "does-not-exist" "$RUNNER_TEMP/state/steps.log"
`,
    },
  ],
};
const WIRING_COMMAND = 'node tests/test-gate-wiring.js';
// what each job has to run to be worth aggregating
const REQUIRED_COMMANDS = {
  build: [
    'node suite/tests/build-harness.js verify "$FIXTURE" . "$RUNNER_TEMP/artifact"',
    'node suite/tests/build-harness.js check-pin "$PIN" . --state "$RUNNER_TEMP/state"',
  ],
  'build-rules': ['node tests/test-build-regression.js rejected-pins failures', WIRING_COMMAND],
  'review-gate': ['node tests/test-review-gate.js'],
};
// what a push to main must always run the suite for
const REQUIRED_PATHS = [
  '.github/workflows/default.workflow.yml',
  '.github/workflows/deploy.workflow.yml',
  '.github/workflows/checks.workflow.yml',
  '.github/workflows/regression.yml',
  'tests/**',
  'linter_review_tool/**',
  'packages/**',
  'package.json',
  'yarn.lock',
];

function gateProblems(gate) {
  const problems = [];
  const names = Object.keys(gate.jobs);
  const others = names.filter((name) => name !== 'gate');
  const needs = gate.jobs.gate?.needs ?? [];
  if (!isDeepStrictEqual([...needs].sort(), others.sort()) || gate.jobs.gate?.if !== 'always()') {
    problems.push('the "gate" job must run always() and need every other job');
  }
  for (const [name, job] of Object.entries(gate.jobs)) {
    if (name !== 'gate' && name !== 'changes' && (job.needs !== 'changes' || job.if !== RELEVANT)) {
      problems.push(`job ${name} must need "changes" and run only if ${RELEVANT}`);
    }
    if ((name === 'changes' && job.if !== undefined) || job['continue-on-error'] !== undefined) {
      problems.push(`job ${name} must not be conditional or advisory`);
    }
    const commands = job.steps.map((step) => step.run);
    for (const command of REQUIRED_COMMANDS[name] ?? []) {
      if (!commands.includes(command)) problems.push(`job ${name} no longer runs: ${command}`);
    }
    for (const step of job.steps) {
      if (
        step['continue-on-error'] !== undefined &&
        !EXPECTED_FAILURES.includes(`${name}/${step.id}`)
      ) {
        problems.push(`job ${name}: step "${stepLabel(step)}" must not continue on error`);
      }
      const allowed =
        name === CONDITIONAL_STEP.job &&
        step.name === CONDITIONAL_STEP.name &&
        step.if === CONDITIONAL_STEP.if;
      if (step.if !== undefined && !allowed) {
        problems.push(`job ${name}: step "${stepLabel(step)}" must not be conditional`);
      }
    }
  }
  for (const [name, steps] of Object.entries(PINNED_STEPS)) {
    for (const expected of steps) {
      const actual = gate.jobs[name]?.steps.find((step) => step.name === expected.name);
      if (!isDeepStrictEqual(actual, expected)) {
        problems.push(`job ${name}: step "${expected.name}" is gone or changed`);
      }
    }
  }
  if (!isDeepStrictEqual(gate.jobs.build?.strategy?.matrix, BUILD_MATRIX)) {
    problems.push(`the build matrix differs from BUILD_MATRIX in ${SELF}`);
  }
  if (gate.on.pull_request?.paths || gate.on.pull_request?.['paths-ignore']) {
    problems.push('pull_request must not be path-filtered: a required check has to always report');
  }
  const missing = REQUIRED_PATHS.filter((path) => !gate.on.push?.paths?.includes(path));
  if (missing.length) problems.push(`the push paths filter lost ${missing.join(', ')}`);
  return problems;
}

// ci.yml runs the wiring tests as well, out of reach of a change to
// regression.yml alone.
function ciProblems(ci) {
  const job = ci.jobs['workflow-script-tests'];
  if (!job) return ['ci.yml lost its "workflow-script-tests" job'];
  const { steps, ...jobKeys } = job;
  const topLevel = Object.fromEntries(
    Object.entries(ci).filter(([key]) => !['on', 'true', 'file', 'jobs'].includes(key)),
  );
  const wiring = steps.find((step) => step.run === WIRING_COMMAND);
  return [
    ...differences(topLevel, CI_SHAPE.workflow, 'ci.yml'),
    ...differences(ci.on.pull_request, CI_SHAPE.pullRequest, 'ci.yml: on.pull_request'),
    ...differences(jobKeys, CI_SHAPE.job, 'ci.yml: job workflow-script-tests'),
    ...differences(steps[0], CI_SHAPE.checkout, 'ci.yml: the checkout step'),
    ...differences(wiring, CI_SHAPE.wiring, `ci.yml: the step running "${WIRING_COMMAND}"`),
  ];
}

function checkDrift({ build, checks, gate, ci }) {
  const problems = [
    ...shapeProblems(build, 'build', BUILD_SHAPE),
    ...shapeProblems(checks, 'review', REVIEW_SHAPE),
    ...shapeProblems(gate, 'changes', CHANGES_SHAPE),
    ...shapeProblems(gate, 'gate', GATE_SHAPE),
  ];
  const buildSteps = getJob(build, 'build', SELF).steps;
  const reviewSteps = getJob(checks, 'review', SELF).steps;

  // every action the gate shares with a workflow under test: the same ref as
  // every use of it in the job it stands in for — review-gate for checks, the
  // rest for the build
  for (const [name, job] of Object.entries(gate.jobs)) {
    const tested = name === 'review-gate' ? reviewSteps : buildSteps;
    for (const { uses } of job.steps) {
      if (!uses) continue;
      const other = tested.find(
        (s) => s.uses && action(s.uses) === action(uses) && s.uses !== uses,
      );
      if (other)
        problems.push(`job ${name} uses ${uses}, the workflow under test uses ${other.uses}`);
    }
  }

  const uploadStep = buildSteps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  const nodeStep = buildSteps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  if (!uploadStep || !nodeStep)
    return [...problems, 'the build job lost upload-artifact or setup-node'];
  const expectedUpload = Object.fromEntries(
    Object.keys(uploadStep.with).map((key) => [
      key,
      OUTPUT(UPLOAD_OUTPUTS[key] ?? `unknown_${key}`),
    ]),
  );
  const expectedNode = { ...nodeStep.with, 'node-version': OUTPUT('node_version') };

  // jobs that run the build step by step must have its steps, in its order
  const sequence = buildSteps.map((step) => (step.uses ? action(step.uses) : stepLabel(step)));
  const mirrors = Object.entries(gate.jobs).filter(([, job]) =>
    job.steps.some((step) => HARNESS_STEP.test(step.run ?? '')),
  );
  if (!mirrors.length) problems.push('no gate job runs the build steps');
  const mirrored = new Set(sequence);
  for (const [name, job] of mirrors) {
    const actual = job.steps
      .map((step) => (step.uses ? action(step.uses) : HARNESS_STEP.exec(step.run ?? '')?.[1]))
      .filter((key) => mirrored.has(key));
    if (!isDeepStrictEqual(actual, sequence)) {
      problems.push(
        `job ${name} does not mirror the build job:\n  build: ${sequence.join(' | ')}\n  gate:  ${actual.join(' | ')}`,
      );
    }
    for (const step of job.steps) {
      if (
        step.uses?.startsWith('actions/upload-artifact@') &&
        !isDeepStrictEqual(step.with, expectedUpload)
      ) {
        problems.push(`job ${name}: upload inputs differ from default.workflow.yml`);
      }
      if (
        step.uses?.startsWith('actions/setup-node@') &&
        !isDeepStrictEqual(step.with, expectedNode)
      ) {
        problems.push(`job ${name}: setup-node inputs differ from default.workflow.yml`);
      }
    }
  }

  // the gate suite runs the review tool on the review job's Node version
  const reviewGateNode = gate.jobs['review-gate']?.steps.find((step) =>
    step.uses?.startsWith('actions/setup-node@'),
  );
  if (reviewGateNode?.with?.['node-version'] !== OUTPUT('review_node_version')) {
    problems.push('job review-gate does not take its Node version from checks.workflow.yml');
  }

  problems.push(...gateProblems(gate), ...ciProblems(ci));
  return problems;
}

module.exports = { loadWorkflows, checkDrift };
