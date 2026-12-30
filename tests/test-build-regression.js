// Regression suite for the build job of default.workflow.yml: real installs and
// builds of the fixture addons with npm, yarn and pnpm. Requires: node, ruby,
// git, npm, yarn, corepack and network access to the npm registry.
//
// Usage: node tests/test-build-regression.js [group…]
//   groups: builds, pins, rejected-pins, failures (default: all of them)
//
// The checks on regression.yml itself are in tests/test-gate-wiring.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const harness = require('./build-harness');

const { STEPS } = harness;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'build-regression-'));
process.on('exit', () => {
  // yarn and corepack leave read-only trees behind on some systems
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
});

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

// Runs the build job's steps in workflow order in a fresh sandbox, stopping at
// the first failing one, as the runner does. setup-node is the one step a laptop
// cannot run — the local Node stands in for it.
let caseNumber = 0;
function build(fixture, pm, options = {}) {
  const root = path.join(TMP, `case-${++caseNumber}`);
  const dir = path.join(root, 'addon');
  harness.materialize(fixture, pm, dir, options);
  const env = harness.sandboxEnv(path.join(root, 'sandbox'));
  const state = harness.newState();
  let log = '';
  let failedStep = null;
  for (const name of [STEPS.detect, STEPS.setup, STEPS.npmSetup, STEPS.build]) {
    const result = harness.runStep(name, dir, state, { env, inputs: options.inputs });
    log += result.log;
    if (result.status !== 0) {
      failedStep = name;
      break;
    }
  }
  return { dir, env: { ...env, ...state.env }, state, log, failedStep };
}

const artifactPath = harness.actionInputs().artifact_path;
const tail = (log) => log.split('\n').slice(-40).join('\n');

function expectArtifact(label, fixture, result) {
  check(`${label}: every step succeeds`, result.failedStep === null, tail(result.log));
  const problems = harness.verifyArtifact(fixture, result.dir, path.join(result.dir, artifactPath));
  check(
    `${label}: artifact matches the repository contents`,
    !problems.length,
    problems.join('\n'),
  );
}

const groups = {
  builds() {
    for (const [fixture, pm] of [
      ['clean', 'npm'],
      ['clean', 'yarn'],
      ['clean', 'pnpm'],
      ['webpack', 'yarn'],
    ]) {
      const result = build(fixture, pm);
      const label = `${fixture} addon with ${pm}`;
      check(
        `${label}: resolved from the lockfile`,
        result.state.steps['package-manager']?.outputs.pm === pm &&
          result.log.includes('from the committed lockfile'),
        tail(result.log),
      );
      expectArtifact(label, fixture, result);
      check(
        `${label}: no lockfile drift`,
        !result.log.includes('::warning::yarn install updated yarn.lock'),
        tail(result.log),
      );
    }
  },

  pins() {
    // Versions that differ from what an unpinned build would use, so a pin that
    // is silently ignored cannot pass.
    for (const [pm, version] of [
      ['pnpm', '9.15.9'],
      ['npm', '10.9.2'],
      ['yarn', '1.22.19'],
    ]) {
      const result = build('clean', pm, { packageManager: `${pm}@${version}` });
      const label = `clean addon pinned to ${pm}@${version}`;
      expectArtifact(label, 'clean', result);
      const problems = harness.checkPin(`${pm}@${version}`, result.dir, result.log, result.env);
      check(
        `${label}: the build ran under the pinned version`,
        !problems.length,
        problems.join('\n'),
      );
    }
  },

  'rejected-pins'() {
    for (const [pm, pin] of [
      ['pnpm', 'pnpm@^10'],
      ['yarn', 'yarn@latest'],
    ]) {
      const result = build('clean', pm, { packageManager: pin });
      check(
        `pin ${pin} is rejected by the detection step`,
        result.failedStep === STEPS.detect &&
          result.log.includes(
            '::error::The packageManager field in package.json does not pin an exact version.',
          ),
        tail(result.log),
      );
    }
  },

  failures() {
    const result = build('webpack', 'yarn', { overlay: 'webpack-broken' });
    check(
      'broken addon: the build step fails',
      result.failedStep === STEPS.build && /does-not-exist/.test(result.log),
      tail(result.log),
    );
    check(
      `broken addon: no ${artifactPath} is produced`,
      !fs.existsSync(path.join(result.dir, artifactPath)),
    );

    // The `--env production` assertion of the fixtures has to be able to fail.
    const dir = path.join(TMP, 'no-env');
    harness.materialize('clean', 'npm', dir);
    let rejected = false;
    try {
      execFileSync('node', ['build.js'], { cwd: dir, stdio: 'pipe' });
    } catch (error) {
      rejected = String(error.stderr).includes('expected "--env production"');
    }
    check('clean fixture refuses to build without --env production', rejected);

    // …and so has the artifact comparison.
    const artifact = path.join(dir, 'dist');
    fs.mkdirSync(artifact);
    fs.writeFileSync(path.join(artifact, 'scripts.header.min.js'), 'tampered');
    check(
      'artifact comparison rejects a wrong artifact',
      harness.verifyArtifact('clean', dir, artifact).length === 2,
      harness.verifyArtifact('clean', dir, artifact).join('\n'),
    );
  },
};

const requested = process.argv.slice(2);
for (const name of requested.length ? requested : Object.keys(groups)) {
  if (!groups[name]) throw new Error(`Unknown group "${name}"`);
  groups[name]();
}

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
process.exitCode = failed > 0 ? 1 : 0;
