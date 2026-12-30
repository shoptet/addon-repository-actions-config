// Executes a github-script block extracted from a workflow YAML with mocked
// `github` / `context` / `core`, so the embedded logic is testable offline.
//
// Usage: node run-github-script.js <script.js> <fixture.json>
//
// Fixture shape:
//   env      — extra process.env entries (PROTECTED_PATHS, REQUIRED_REVIEWER, …)
//   pr       — the pull request object (returned by pulls.get, also used as
//              context.payload.pull_request)
//   files    — array returned when the script paginates pulls.listFiles
//   reviews  — array returned when the script paginates pulls.listReviews
//   comments — array returned when the script paginates issues.listComments
//   commentError — when true, issues.createComment throws, simulating a
//              token without pull-requests: write
//   reviewComments — array returned when the script paginates
//              pulls.listReviewComments
//   workspace — directory the script runs in, also set as GITHUB_WORKSPACE
//   stepSummary — file set as GITHUB_STEP_SUMMARY, receives core.summary
//   report   — file the runner writes the script's review calls, summary and
//              failure message to, as JSON
//
// The exit code is the test result: 0 = the script finished normally,
// 1 = the script signalled a policy failure (process.exit(1) / core.setFailed),
// 2 = the script crashed (thrown error) — a crash must never satisfy a test
// that expects a policy failure. Everything that can throw — reading the
// fixture, compiling the extracted script, running it — happens inside the
// same .then(), so a syntax error or a malformed fixture is a crash (exit 2)
// too, not a false pass on an expected_exit=1 case.
const fs = require('fs');

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

Promise.resolve()
  .then(() => {
    const [, , scriptPath, fixturePath] = process.argv;
    const script = fs.readFileSync(scriptPath, 'utf8');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

    Object.assign(process.env, fixture.env || {});
    if (fixture.workspace) {
      process.env.GITHUB_WORKSPACE = fixture.workspace;
      process.chdir(fixture.workspace);
    }
    if (fixture.stepSummary) process.env.GITHUB_STEP_SUMMARY = fixture.stepSummary;

    const report = {
      createdReviews: [],
      deletedComments: [],
      dismissedReviews: [],
      summary: [],
      warnings: [],
      failure: null,
    };
    if (fixture.report) {
      // on exit, so a script that calls process.exit() is reported too
      process.on('exit', () => fs.writeFileSync(fixture.report, JSON.stringify(report)));
    }

    const paged = (data) => async () => ({ data });
    const github = {
      rest: {
        pulls: {
          get: async () => ({ data: fixture.pr }),
          listFiles: paged(fixture.files || []),
          listReviews: paged(fixture.reviews || []),
          listReviewComments: paged(fixture.reviewComments || []),
          createReview: async (review) => {
            report.createdReviews.push(review);
            return {};
          },
          deleteReviewComment: async ({ comment_id }) => {
            report.deletedComments.push(comment_id);
            return {};
          },
          dismissReview: async ({ review_id }) => {
            report.dismissedReviews.push(review_id);
            return {};
          },
        },
        issues: {
          listComments: paged(fixture.comments || []),
          // The body is echoed so tests can assert on what would be posted.
          createComment: async ({ body }) => {
            if (fixture.commentError) throw new Error('simulated API failure');
            console.log(`[createComment] ${body}`);
            return {};
          },
        },
      },
      paginate: async (endpoint) => (await endpoint()).data,
    };

    const context = {
      repo: { owner: 'test-owner', repo: 'test-repo' },
      payload: { pull_request: fixture.pr },
      serverUrl: 'https://github.com',
      runId: 1,
    };

    // Chainable like @actions/core's summary; write() appends the collected
    // entries to GITHUB_STEP_SUMMARY.
    let pending = [];
    const addToSummary =
      (kind) =>
      (...args) => {
        pending.push({ kind, value: args[0] });
        return summary;
      };
    const summary = {
      addHeading: addToSummary('heading'),
      addRaw: addToSummary('raw'),
      addTable: addToSummary('table'),
      write: async () => {
        report.summary.push(...pending);
        const target = process.env.GITHUB_STEP_SUMMARY;
        if (target)
          fs.appendFileSync(target, `${pending.map((e) => JSON.stringify(e)).join('\n')}\n`);
        pending = [];
        return summary;
      },
    };

    const core = {
      summary,
      info: (message) => console.log(message),
      setFailed: (message) => {
        report.failure = message;
        console.error(message);
        process.exitCode = 1;
      },
      setOutput: () => {},
      warning: (message) => {
        report.warnings.push(message);
        console.warn(message);
      },
    };

    // github-script hands the script a `require`; a plain AsyncFunction has none
    return new AsyncFunction('github', 'context', 'core', 'require', script)(
      github,
      context,
      core,
      require,
    );
  })
  .catch((error) => {
    console.error(error.stack ?? error.message);
    process.exit(2);
  });
