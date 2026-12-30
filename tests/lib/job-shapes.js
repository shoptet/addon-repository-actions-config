// The exact shape of the two jobs under test, and of the two jobs of
// regression.yml that decide what runs: every key each job and step may have,
// and the values the suite depends on. A key that is not listed
// (`continue-on-error`, `if`, `env`, `shell`, a new action input, …), a listed
// one that disappears or a pinned value that changes aborts the suite — the
// emulation would not carry it over, and would stay green while partners break.
//
// `ANY` marks what the suites read from the YAML at run time (scripts, upload
// inputs, …) or what has no bearing on them. When a workflow change is meant,
// update this file, and regression.yml or the harness if it affects them.
const SELF = 'tests/lib/job-shapes.js';
const ANY = Symbol('any');

// any version of the action: tests/lib/gate-drift.js holds regression.yml to it
const action = (name) => (ref) => typeof ref === 'string' && ref.startsWith(`${name}@`);

const BUILD_STEPS = {
  checkout: '🚚 Get latest code',
  detect: 'Detect package manager',
  setup: 'Setup package manager version',
  node: 'Setup project and build',
  npmSetup: 'Setup npm version',
  build: 'Install dependencies and build',
  upload: 'Save production artifacts',
};

const REVIEW_STEPS = {
  checkoutAddon: 'Checkout addon code',
  checkoutTool: 'Checkout review tool',
  node: 'Setup Node.js',
  installRoot: 'Install rule package dependencies (workspace root)',
  installTool: 'Install review tool dependencies',
  lint: 'Run linters',
  reconcile: 'Review — reconcile comments & verdict',
  fallback: 'Gate on blockers (non-PR event)',
};

const BUILD_SHAPE = {
  workflow: { name: ANY, jobs: (jobs) => Object.keys(jobs).join() === 'build' },
  job: {
    name: ANY,
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': ANY,
    permissions: { contents: 'read' },
    defaults: { run: { shell: 'bash' } },
  },
  steps: [
    {
      name: BUILD_STEPS.checkout,
      uses: action('actions/checkout'),
      with: { 'persist-credentials': false },
    },
    {
      name: BUILD_STEPS.detect,
      id: 'package-manager',
      env: { PM_OVERRIDE: ANY },
      run: ANY,
    },
    { name: BUILD_STEPS.setup, env: { PM: ANY, PIN: ANY, YARN_PATH: ANY }, run: ANY },
    {
      name: BUILD_STEPS.node,
      uses: action('actions/setup-node'),
      with: {
        'node-version': '${{ inputs.node_version }}',
        cache: '${{ steps.package-manager.outputs.pm }}',
      },
    },
    {
      name: BUILD_STEPS.npmSetup,
      if: "steps.package-manager.outputs.pm == 'npm'",
      env: { PIN: ANY },
      run: ANY,
    },
    { name: BUILD_STEPS.build, env: { PM: ANY }, run: ANY },
    {
      name: BUILD_STEPS.upload,
      uses: action('actions/upload-artifact'),
      with: {
        name: ANY,
        path: ANY,
        // a build that produced nothing must not publish an empty artifact
        'if-no-files-found': 'error',
        'compression-level': ANY,
        'retention-days': ANY,
      },
    },
  ],
};

const REVIEW_SHAPE = {
  workflow: {
    name: ANY,
    permissions: { contents: 'read', 'pull-requests': 'write' },
    env: {
      REQUIRED_REVIEWER: ANY,
      PROTECTED_PATHS: ANY,
      HOTFIX_BRANCH_PREFIX: ANY,
      HOTFIX_ALLOWED_PATH: ANY,
    },
    jobs: ANY,
  },
  job: {
    name: ANY,
    if: "github.event.action != 'closed' || github.event.pull_request.merged != true",
    'runs-on': 'ubuntu-latest',
    concurrency: ANY,
  },
  steps: [
    {
      name: REVIEW_STEPS.checkoutAddon,
      uses: action('actions/checkout'),
      with: { ref: '${{ github.event.pull_request.head.sha }}', 'fetch-depth': 0 },
    },
    {
      name: REVIEW_STEPS.checkoutTool,
      uses: action('actions/checkout'),
      with: {
        repository: 'shoptet/addon-repository-actions-config',
        // flipped by hand while testing a feature branch — must not reach main
        ref: 'main',
        path: 'review-tool',
        token: '${{ secrets.GITHUB_TOKEN }}',
      },
    },
    {
      name: REVIEW_STEPS.node,
      uses: action('actions/setup-node'),
      with: {
        'node-version': ANY,
        cache: 'yarn',
        'cache-dependency-path':
          'review-tool/yarn.lock\nreview-tool/linter_review_tool/yarn.lock\n',
      },
    },
    { name: REVIEW_STEPS.installRoot, 'working-directory': 'review-tool', run: ANY },
    {
      name: REVIEW_STEPS.installTool,
      'working-directory': 'review-tool/linter_review_tool',
      run: ANY,
    },
    { name: REVIEW_STEPS.lint, id: 'lint', 'working-directory': './', run: ANY },
    {
      name: REVIEW_STEPS.reconcile,
      if: "${{ steps.lint.outcome == 'success' && github.event.pull_request }}",
      // exact: tests/run-github-script.js emulates this version of the action,
      // and no step of regression.yml uses it that could be compared instead
      uses: 'actions/github-script@v7',
      with: { script: ANY },
    },
    {
      name: REVIEW_STEPS.fallback,
      if: "${{ steps.lint.outcome == 'success' && !github.event.pull_request }}",
      'working-directory': './',
      run: ANY,
    },
  ],
};

// The two jobs of regression.yml that decide what runs and what the required
// check reports. Nothing else would notice them being switched off.
const GATE_WORKFLOW = {
  name: ANY,
  permissions: { contents: 'read' },
  concurrency: ANY,
  defaults: { run: { shell: 'bash' } },
  jobs: ANY,
};

const CHANGES_SHAPE = {
  workflow: GATE_WORKFLOW,
  job: {
    name: ANY,
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': ANY,
    outputs: { relevant: '${{ steps.detect.outputs.relevant }}' },
  },
  steps: [
    {
      name: 'Get the merge commit',
      uses: action('actions/checkout'),
      // no `ref`: the merge commit, so HEAD^1 is the base of the pull request
      with: { 'fetch-depth': 2, 'persist-credentials': false },
    },
    { name: 'Test the gate wiring', run: 'node tests/test-gate-wiring.js' },
    {
      name: 'Decide whether the suite has to run',
      id: 'detect',
      env: { EVENT: '${{ github.event_name }}' },
      run: 'node tests/changes.js "$EVENT"',
    },
  ],
};

const GATE_SCRIPT = `echo "changes: $CHANGES (relevant: $RELEVANT), results: $RESULTS"
[ "$CHANGES" = "success" ]
[ "$RELEVANT" = "true" ] || [ "$RELEVANT" = "false" ]
[ -n "$RESULTS" ]
for result in $RESULTS; do
  # skipped is acceptable only when there was nothing to test
  if [ "$result" != "success" ] && ! { [ "$result" = "skipped" ] && [ "$RELEVANT" = "false" ]; }; then
    exit 1
  fi
done
`;

const GATE_SHAPE = {
  workflow: GATE_WORKFLOW,
  job: {
    name: 'Regression gate',
    needs: ANY, // every other job, checked by gate-drift.js
    if: 'always()',
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': ANY,
  },
  steps: [
    {
      name: 'Every job succeeded, or had nothing to test',
      env: {
        CHANGES: '${{ needs.changes.result }}',
        RELEVANT: '${{ needs.changes.outputs.relevant }}',
        RESULTS: "${{ join(needs.*.result, ' ') }}",
      },
      run: GATE_SCRIPT,
    },
  ],
};

// ci.yml's second run of the wiring tests. Its other steps are free to change;
// what could switch the run off, or point it at other files, is exact.
const CI_SHAPE = {
  workflow: {
    name: ANY,
    permissions: { contents: 'read' },
    concurrency: ANY,
    defaults: { run: { shell: 'bash' } },
  },
  // no `branches`, `types` or paths filter: every pull request
  pullRequest: null,
  job: { name: ANY, 'runs-on': 'ubuntu-latest', 'timeout-minutes': ANY },
  // no `ref`: the change under review, not main
  checkout: { uses: action('actions/checkout'), with: { 'persist-credentials': false } },
  wiring: { name: 'Test the regression gate wiring', run: 'node tests/test-gate-wiring.js' },
};

function differences(actual, expected, where) {
  if (expected === ANY) return [];
  if (typeof expected === 'function') {
    return expected(actual) ? [] : [`${where} changed to ${JSON.stringify(actual)}`];
  }
  if (expected === null || typeof expected !== 'object') {
    return actual === expected
      ? []
      : [`${where} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`];
  }
  if (actual === null || typeof actual !== 'object') {
    return [`${where} is ${JSON.stringify(actual)}, expected a mapping`];
  }
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  return [...keys].flatMap((key) => {
    if (!Object.hasOwn(expected, key)) return [`${where} has a new key "${key}"`];
    if (!Object.hasOwn(actual, key)) return [`${where} lost its key "${key}"`];
    return differences(actual[key], expected[key], `${where}.${key}`);
  });
}

// Problems with a parsed workflow (as loadWorkflow returns it) and one of its
// jobs, empty when it has exactly the expected shape.
function shapeProblems(workflow, jobId, shape) {
  const label = workflow.file.split('/').pop();
  const job = workflow.jobs[jobId];
  if (!job) return [`${label}: job "${jobId}" not found — renamed? Update ${SELF}.`];
  // `on` (read by Ruby as `true`) holds the triggers and inputs; `file` is ours
  const topLevel = Object.fromEntries(
    Object.entries(workflow).filter(([key]) => !['on', 'true', 'file'].includes(key)),
  );
  const { steps, ...jobKeys } = job;
  const names = steps.map((step) => step.name ?? step.uses);
  const expectedNames = shape.steps.map((step) => step.name);
  const problems = [
    ...differences(topLevel, shape.workflow, label),
    ...differences(jobKeys, shape.job, `${label}: job ${jobId}`),
  ];
  if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
    problems.push(
      `${label}: the steps of job ${jobId} changed\n  expected: ${JSON.stringify(expectedNames)}\n  actual:   ${JSON.stringify(names)}`,
    );
  } else {
    steps.forEach((step, index) => {
      const where = `${label}: step "${step.name}"`;
      problems.push(...differences(step, shape.steps[index], where));
    });
  }
  return problems.map((problem) => `${problem} (see ${SELF})`);
}

function assertShape(workflow, jobId, shape) {
  const problems = shapeProblems(workflow, jobId, shape);
  if (problems.length) {
    throw new Error(
      `A workflow under test no longer has the shape the suite emulates — update ${SELF}:\n${problems.join('\n')}`,
    );
  }
}

module.exports = {
  BUILD_STEPS,
  BUILD_SHAPE,
  REVIEW_STEPS,
  REVIEW_SHAPE,
  CHANGES_SHAPE,
  GATE_SHAPE,
  CI_SHAPE,
  differences,
  shapeProblems,
  assertShape,
};
