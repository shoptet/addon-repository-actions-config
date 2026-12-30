// Reads a workflow YAML so the regression suites run exactly what the workflow
// declares — no step script, action ref or input is copied into the tests. The
// YAML is parsed by Ruby, as in the tests/test-*.sh scripts, so nothing needs to
// be installed.
const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

function loadWorkflow(name) {
  const file = path.join(ROOT, '.github/workflows', name);
  const json = execFileSync(
    'ruby',
    ['-Eutf-8', '-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.load_file(ARGV[0]))', file],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const doc = JSON.parse(json);
  // Ruby reads the YAML 1.1 key `on:` as the boolean true.
  return { ...doc, on: doc.on ?? doc.true, file };
}

function getJob(workflow, job, testFile) {
  const found = workflow.jobs[job];
  if (!found) {
    throw new Error(`Job "${job}" not found in ${workflow.file} — renamed? Update ${testFile}.`);
  }
  return found;
}

const stepLabel = (step) => step.name ?? step.uses;

// Resolves the few expression forms the suites understand. Anything else aborts
// rather than being guessed at.
//   context: { inputs: {}, steps: { id: { outputs: {} } }, github: {} }
function resolveExpression(expression, context, testFile) {
  const unknown = () => {
    throw new Error(`Unsupported workflow expression "${expression}" — update ${testFile}.`);
  };
  const lookup = (reference) => {
    let match = /^inputs\.([\w-]+)$/.exec(reference);
    if (match) return context.inputs?.[match[1]] ?? unknown();
    match = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(reference);
    // a step that did not set an output yields an empty string, as on GitHub
    if (match) return context.steps?.[match[1]]?.outputs?.[match[2]] ?? '';
    match = /^github\.([\w-]+)$/.exec(reference);
    if (match) return context.github?.[match[1]] ?? unknown();
    return unknown();
  };
  const comparison = /^(\S+) == '([^']*)'$/.exec(expression);
  if (comparison) return String(lookup(comparison[1]) === comparison[2]);
  return String(lookup(expression));
}

function interpolate(value, context, testFile) {
  return String(value).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (unused, expression) =>
    resolveExpression(expression, context, testFile),
  );
}

module.exports = {
  ROOT,
  loadWorkflow,
  getJob,
  stepLabel,
  resolveExpression,
  interpolate,
};
