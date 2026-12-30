// Runs the build job of default.workflow.yml against a fixture addon: real
// package managers, real installs, real builds. Used two ways:
//
//   tests/test-build-regression.js — runs every case on one machine, isolated
//     from it (own HOME, global npm prefix, caches and corepack shims).
//   .github/workflows/regression.yml — one CI step per workflow step, so the
//     `uses:` steps (setup-node, upload-artifact) can be the real actions:
//
//       node build-harness.js materialize <fixture> <npm|yarn|pnpm> <dir>
//            [--overlay <fixture>] [--package-manager <pm@version>]
//       node build-harness.js step "<step name>" <dir> --state <dir>
//       node build-harness.js outputs --artifact-suffix <suffix>
//       node build-harness.js check-pin <pm@version> <dir> --state <dir>
//       node build-harness.js verify <fixture> <addon dir> <artifact dir>
//
// Every script, environment variable and action input is read from the YAML.
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT, loadWorkflow, getJob, stepLabel, interpolate } = require('./lib/workflow');
const { BUILD_STEPS: STEPS, BUILD_SHAPE, assertShape } = require('./lib/job-shapes');

const SELF = 'tests/build-harness.js';
const FIXTURES = path.join(ROOT, 'tests/fixtures/build');
const LOCKFILES = { npm: 'package-lock.json', yarn: 'yarn.lock', pnpm: 'pnpm-lock.yaml' };

const RUN_STEPS = [STEPS.detect, STEPS.setup, STEPS.npmSetup, STEPS.build];

function buildDefinition() {
  const workflow = loadWorkflow('default.workflow.yml');
  assertShape(workflow, 'build', BUILD_SHAPE);
  const job = workflow.jobs.build;
  const inputs = Object.fromEntries(
    Object.entries(workflow.on.workflow_call.inputs).map(([name, spec]) => [name, spec.default]),
  );
  const step = (name) => job.steps.find((candidate) => stepLabel(candidate) === name);
  return { inputs, step };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', ...args], { cwd });
}

// Puts a fixture addon into `dir` the way a checked-out partner repository would
// look: committed, with exactly one lockfile so detection is unambiguous.
function materialize(fixture, pm, dir, { overlay, packageManager } = {}) {
  if (!LOCKFILES[pm]) throw new Error(`Unknown package manager "${pm}"`);
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(FIXTURES, fixture, 'addon'), dir, { recursive: true });
  if (overlay) fs.cpSync(path.join(FIXTURES, overlay, 'addon'), dir, { recursive: true });
  fs.copyFileSync(
    path.join(FIXTURES, fixture, 'lockfiles', LOCKFILES[pm]),
    path.join(dir, LOCKFILES[pm]),
  );
  if (packageManager) {
    const file = path.join(dir, 'package.json');
    fs.writeFileSync(file, `${JSON.stringify({ ...readJson(file), packageManager }, null, 2)}\n`);
  }
  const addonFiles = fs.readdirSync(path.join(FIXTURES, fixture, 'addon')).concat(LOCKFILES[pm]);
  git(dir, 'init', '-q');
  git(dir, 'add', '--', ...addonFiles);
  git(dir, 'commit', '-qm', 'fixture');
}

// A laptop is not a throwaway runner: keep global installs, corepack shims and
// caches inside `sandbox` so a test run changes nothing on the host.
function sandboxEnv(sandbox) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(npm_|COREPACK_|YARN_|PNPM_|XDG_|INIT_CWD$|GITHUB_)/i.test(key),
    ),
  );
  const directory = (name) => {
    const full = path.join(sandbox, name);
    fs.mkdirSync(full, { recursive: true });
    return full;
  };
  const bin = directory('bin');
  const realCorepack = execFileSync('bash', ['-c', 'command -v corepack || true'], {
    encoding: 'utf8',
  }).trim();
  if (realCorepack) {
    // `corepack enable` would otherwise rewrite the yarn/pnpm shims of the host.
    fs.writeFileSync(
      path.join(bin, 'corepack'),
      `#!/bin/bash\nif [ "\${1:-}" = "enable" ]; then shift; exec "${realCorepack}" enable --install-directory "${bin}" "$@"; fi\nexec "${realCorepack}" "$@"\n`,
      { mode: 0o755 },
    );
  }
  // Lay npm out as a Node toolchain does, so `npm install -g npm@<pin>` replaces
  // the very binary the running shell has already resolved, as on a runner.
  const npmGlobal = directory('npm-global');
  const npmCli = fs.realpathSync(
    execFileSync('bash', ['-c', 'command -v npm'], { encoding: 'utf8' }).trim(),
  );
  const npmPackage = path.join(npmGlobal, 'lib/node_modules/npm');
  if (!fs.existsSync(npmPackage)) {
    fs.cpSync(path.resolve(npmCli, '../..'), npmPackage, { recursive: true });
    fs.mkdirSync(path.join(npmGlobal, 'bin'), { recursive: true });
    for (const name of ['npm', 'npx']) {
      fs.symlinkSync(
        `../lib/node_modules/npm/bin/${name}-cli.js`,
        path.join(npmGlobal, 'bin', name),
      );
    }
  }
  return {
    ...env,
    HOME: directory('home'),
    npm_config_prefix: npmGlobal,
    npm_config_cache: directory('npm-cache'),
    YARN_CACHE_FOLDER: directory('yarn-cache'),
    COREPACK_HOME: directory('corepack'),
    PATH: [bin, path.join(npmGlobal, 'bin'), env.PATH].join(path.delimiter),
  };
}

// Parses the `name=value` lines the workflow writes to GITHUB_OUTPUT/GITHUB_ENV.
function parseAssignments(text) {
  const values = {};
  for (const line of text.split('\n').filter(Boolean)) {
    const match = /^([\w-]+)=(.*)$/.exec(line);
    if (!match)
      throw new Error(`Unsupported GITHUB_OUTPUT/GITHUB_ENV line "${line}" — update ${SELF}.`);
    values[match[1]] = match[2];
  }
  return values;
}

// Runs one `run:` step of the build job in `dir`. `state` carries step outputs
// and GITHUB_ENV from step to step, as the runner would.
function runStep(name, dir, state, { inputs = {}, env = process.env } = {}) {
  const definition = buildDefinition();
  if (!RUN_STEPS.includes(name)) throw new Error(`"${name}" is not a run step of the build job`);
  const step = definition.step(name);
  const context = { inputs: { ...definition.inputs, ...inputs }, steps: state.steps };
  if (step.if !== undefined && interpolate(`\${{ ${step.if} }}`, context, SELF) !== 'true') {
    return { status: 0, skipped: true, log: '' };
  }
  if (step.run.includes('${{')) {
    throw new Error(
      `Step "${name}" now interpolates an expression in its script — update ${SELF}.`,
    );
  }
  const stepEnv = Object.fromEntries(
    Object.entries(step.env ?? {}).map(([key, value]) => [key, interpolate(value, context, SELF)]),
  );

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'build-step-'));
  const script = path.join(scratch, 'step.sh');
  const outputFile = path.join(scratch, 'output');
  const envFile = path.join(scratch, 'env');
  fs.writeFileSync(script, step.run);
  fs.writeFileSync(outputFile, '');
  fs.writeFileSync(envFile, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', script], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...env,
      ...state.env,
      ...stepEnv,
      GITHUB_OUTPUT: outputFile,
      GITHUB_ENV: envFile,
      GITHUB_STEP_SUMMARY: env.GITHUB_STEP_SUMMARY ?? path.join(scratch, 'summary'),
    },
  });
  if (result.error) throw result.error;
  const outputs = fs.readFileSync(outputFile, 'utf8');
  const exported = fs.readFileSync(envFile, 'utf8');
  fs.rmSync(scratch, { recursive: true, force: true });
  if (step.id) state.steps[step.id] = { outputs: parseAssignments(outputs) };
  Object.assign(state.env, parseAssignments(exported));
  // hand them on to the real runner too, when there is one
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, outputs);
  if (env.GITHUB_ENV) fs.appendFileSync(env.GITHUB_ENV, exported);
  return { status: result.status, skipped: false, log: result.stdout + result.stderr };
}

const newState = () => ({ steps: {}, env: {} });

// The inputs of the upload and setup-node steps, for the CI job's real actions.
function actionInputs(artifactSuffix, github = {}) {
  const definition = buildDefinition();
  const context = {
    inputs: definition.inputs,
    github: {
      sha: github.sha ?? process.env.GITHUB_SHA ?? '0'.repeat(40),
      run_number: github.run_number ?? process.env.GITHUB_RUN_NUMBER ?? '0',
    },
    steps: {},
  };
  const upload = definition.step(STEPS.upload).with;
  const node = definition.step(STEPS.node).with;
  const review = getJob(loadWorkflow('checks.workflow.yml'), 'review', SELF).steps.find(
    (step) => step.name === 'Setup Node.js',
  );
  if (!review) throw new Error(`checks.workflow.yml has no "Setup Node.js" step — update ${SELF}.`);
  const resolve = (value) => interpolate(value, context, SELF);
  return {
    node_version: resolve(node['node-version']),
    // matrix legs share sha and run number, and artifact names must be unique
    artifact_name: `${resolve(upload.name)}${artifactSuffix ? `-${artifactSuffix}` : ''}`,
    artifact_path: resolve(upload.path).trim(),
    if_no_files_found: resolve(upload['if-no-files-found']),
    compression_level: resolve(upload['compression-level']),
    retention_days: resolve(upload['retention-days']),
    review_node_version: resolve(review.with['node-version']),
  };
}

function listFiles(root, prefix = '') {
  return fs
    .readdirSync(path.join(root, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = path.posix.join(prefix, entry.name);
      return entry.isDirectory() ? listFiles(root, relative) : [relative];
    })
    .sort();
}

const MARKER = /shoptet-fixture:[\w-]+/g;

// Compares an artifact with what the repository it was built from says it must
// contain. Returns a list of problems, empty when the artifact is right.
function verifyArtifact(fixture, addonDir, artifactDir) {
  const expected = readJson(path.join(FIXTURES, fixture, 'expected.json'));
  if (!fs.existsSync(artifactDir)) return [`no artifact directory at ${artifactDir}`];
  const problems = [];
  const actual = listFiles(artifactDir);
  const wanted = Object.keys(expected.files).sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    problems.push(`file set differs: expected ${wanted.join(', ')}; got ${actual.join(', ')}`);
  }
  const source = (file) => fs.readFileSync(path.join(addonDir, file), 'utf8');
  const allMarkers = new Set(
    listFiles(path.join(addonDir, 'src')).flatMap(
      (file) => source(`src/${file}`).match(MARKER) ?? [],
    ),
  );
  for (const [output, sources] of Object.entries(expected.files)) {
    if (!actual.includes(output)) continue;
    const content = fs.readFileSync(path.join(artifactDir, output), 'utf8');
    if (expected.compare === 'bytes') {
      if (content !== sources.map(source).join('')) {
        problems.push(`${output} is not byte-identical to ${sources.join(' + ')}`);
      }
      continue;
    }
    if (expected.compare !== 'markers') throw new Error(`Unknown compare mode in ${fixture}`);
    const own = new Set(sources.flatMap((file) => source(file).match(MARKER) ?? []));
    if (own.size === 0) problems.push(`${sources.join(', ')} carry no shoptet-fixture marker`);
    for (const marker of allMarkers) {
      if (own.has(marker) !== content.includes(marker)) {
        problems.push(`${output} ${own.has(marker) ? 'is missing' : 'must not contain'} ${marker}`);
      }
    }
  }
  return problems;
}

// A pin is honoured when the activated binary reports exactly that version and
// it is the one that ran the build (the fixtures print their user agent).
function checkPin(packageManager, dir, log, env) {
  const [pm, version] = packageManager.split('@');
  const problems = [];
  let activated;
  try {
    activated = execFileSync(pm, ['--version'], { cwd: dir, env, encoding: 'utf8' }).trim();
  } catch (error) {
    activated = error.message;
  }
  if (activated !== version)
    problems.push(`"${pm} --version" reports ${activated}, pin is ${version}`);
  if (!log.includes(`fixture-build-agent: ${pm}/${version} `)) {
    problems.push(`the build did not run under ${packageManager}`);
  }
  return problems;
}

function parseArguments(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    if (argv[index].startsWith('--')) options[argv[index].slice(2)] = argv[++index];
    else positional.push(argv[index]);
  }
  return { positional, options };
}

function main([command, ...rest]) {
  const { positional, options } = parseArguments(rest);
  if (command === 'materialize') {
    const [fixture, pm, dir] = positional;
    materialize(fixture, pm, path.resolve(dir), {
      overlay: options.overlay || undefined,
      packageManager: options['package-manager'] || undefined,
    });
  } else if (command === 'step') {
    const [name, dir] = positional;
    const stateFile = path.join(options.state, 'state.json');
    fs.mkdirSync(options.state, { recursive: true });
    const state = fs.existsSync(stateFile) ? readJson(stateFile) : newState();
    const result = runStep(name, path.resolve(dir), state);
    process.stdout.write(result.log);
    fs.appendFileSync(path.join(options.state, 'steps.log'), result.log);
    if (result.skipped) console.log(`Step "${name}" skipped by its if: condition.`);
    fs.writeFileSync(stateFile, JSON.stringify(state));
    process.exitCode = result.status ?? 1;
  } else if (command === 'check-pin') {
    const [pin, dir] = positional;
    const log = fs.readFileSync(path.join(options.state, 'steps.log'), 'utf8');
    const problems = checkPin(pin, path.resolve(dir), log, process.env);
    if (problems.length) {
      console.error(problems.join('\n'));
      process.exitCode = 1;
    } else {
      console.log(`The build ran under ${pin}.`);
    }
  } else if (command === 'outputs') {
    for (const [key, value] of Object.entries(actionInputs(options['artifact-suffix']))) {
      const line = `${key}<<__END__\n${value}\n__END__\n`;
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, line);
      process.stdout.write(line);
    }
  } else if (command === 'verify') {
    const [fixture, addonDir, artifactDir] = positional;
    const problems = verifyArtifact(fixture, path.resolve(addonDir), path.resolve(artifactDir));
    if (problems.length) {
      console.error(problems.join('\n'));
      process.exitCode = 1;
    } else {
      console.log(`Artifact matches the ${fixture} fixture.`);
    }
  } else {
    throw new Error(`Unknown command "${command}"`);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {
  STEPS,
  buildDefinition,
  materialize,
  sandboxEnv,
  newState,
  runStep,
  actionInputs,
  verifyArtifact,
  checkPin,
};
