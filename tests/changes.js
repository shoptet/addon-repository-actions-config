// Decides for regression.yml whether the suite has anything to test, and writes
// `relevant=true|false` to GITHUB_OUTPUT. The paths are the workflow's own push
// filter, so there is one list. Expects the pull request's merge commit checked
// out with its first parent.
//
// Usage: node tests/changes.js <event name>
const fs = require('fs');
const { execFileSync } = require('child_process');
const { loadWorkflow } = require('./lib/workflow');

const WORKFLOW = 'regression.yml';

// The two pattern forms the filter uses; anything else aborts rather than being
// matched differently from how GitHub matches it.
function matches(pattern, file) {
  if (/^[^*?[\]!+]+\/\*\*$/.test(pattern)) return file.startsWith(pattern.slice(0, -2));
  if (/[*?[\]!+]/.test(pattern)) {
    throw new Error(`Unsupported path pattern "${pattern}" — update tests/changes.js.`);
  }
  return file === pattern;
}

function isRelevant(files, patterns) {
  // a change to the filter itself always counts, whatever it now lists
  return files.some(
    (file) => file === `.github/workflows/${WORKFLOW}` || patterns.some((p) => matches(p, file)),
  );
}

function main(event) {
  let relevant = true; // a push is already filtered by the trigger
  if (event === 'pull_request') {
    // --no-renames: a file moved out of a watched path must still count
    const files = execFileSync(
      'git',
      ['diff', '-z', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
      .split('\0')
      .filter(Boolean);
    relevant = isRelevant(files, loadWorkflow(WORKFLOW).on.push.paths);
    console.log(`${files.length} changed file(s), relevant: ${relevant}`);
  } else if (event !== 'push') {
    throw new Error(`Unexpected event "${event}"`);
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `relevant=${relevant}\n`);
  }
}

if (require.main === module) main(process.argv[2]);

module.exports = { isRelevant };
