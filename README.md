# addon-repository-actions-config

Reusable GitHub Actions workflows for Shoptet addon (partner) repositories.

See [`doc/overview.md`](doc/overview.md) for a quick-orientation map of the repository's
structure and how its packages/workflows reference each other (including a dependency graph).

## Workflows

### `checks.workflow.yml` — automated pull request review

Runs the linter review tool (`linter_review_tool/`) over the addon source in `src/`
and reports findings directly on the pull request. Partner code elsewhere in the
repository is linted too, as non-blocking recommendations for now (see *Code
outside `src/`* below).

**Linters:** ESLint (core rules + custom `shoptet/*` rules), stylelint
(CSS/SCSS/LESS) and factual HTML checks. The exact set the linter **reports** is
`RELIABLE_RULES` in `linter_review_tool/profiles.js`; of those, only the
error-severity (❌) subset gates the PR — ⚠️ rules are recommendations (see
Behavior below).

The linter runs the **reliable rule set only** (`linter_review_tool/profiles.js`):
rules with ~zero false positives. It is a deterministic gate — heuristic /
contextual checks are handled separately by the AI review skill, not here.

**Behavior:**
- ❌ blockers and ⚠️ reliable recommendations are posted as inline PR review
  comments; only blockers gate the PR (`REQUEST_CHANGES` + failing check)
- comments are reconciled across pushes: fixed findings have their comments
  removed, unfixed ones are never duplicated; once all blockers are resolved
  the `REQUEST_CHANGES` review is dismissed automatically
- at most 100 inline comments per run (blockers first, posted in chunks to
  respect API limits); the complete finding list is always available as a table
  in the job Summary
- works for large files too (changed lines are reconstructed via `git diff`
  when the GitHub API omits the file patch)

**Caller template** (`.github/workflows/shoptetAddon.workflow.yml` in the
partner repository):

```yaml
name: Shoptet Addon PR
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

jobs:
  checks:
    uses: shoptet/addon-repository-actions-config/.github/workflows/checks.workflow.yml@main
    permissions:
      contents: read
      pull-requests: write
```

Besides the review job, the workflow also verifies that protected paths
(`.github/workflows/`) are not modified, that the required Shoptet reviewer is
assigned (submitted reviews count), and — post-merge — audits WHO merged
(`merge-audit`; see below).

**Known limitations:**
- *Line shifts re-create comment threads.* Comments are matched across pushes by
  a fingerprint of `file | line | rule | message`. When a push inserts or removes
  lines **above** a finding, the finding's line number — and therefore its
  fingerprint — changes: the old comment is deleted and a fresh one is posted at
  the new line. The finding itself is preserved, but **any human replies under
  the old comment are lost with it**. Discussions worth keeping belong in the PR
  conversation, not under bot comments. (The line number has to be part of the
  fingerprint — without it, two identical findings in one file could not be told
  apart.)
- *The `REQUEST_CHANGES` verdict body is written once.* Follow-up pushes update
  the inline comments and the Summary, but the standing verdict text (finding
  counts) reflects the run that created it; it is dismissed and re-created only
  after all blockers are resolved and new ones appear.
- *Files whose changed lines cannot be resolved gate on all findings.* When both
  the GitHub API patch and the local `git diff` fallback fail for a file, its
  **every** finding counts toward the gate (fail-closed) — including pre-existing
  ones on lines the PR did not touch — but no inline comments are attempted for
  it (off-diff anchors would be rejected); such findings appear only in the run
  Summary.
- *Code outside `src/` is linted, but does not block yet.* The PR gate also
  lints the rest of the repository (`--repo-root=.`, on pull_request events
  only), minus what never ships: everything the `src/` rules skip
  (`node_modules/`, `dist/`, `vendor/`, minified, declarations, tests), plus
  `build/`, `coverage/`, `test/`, `tests/`, `cypress/`, `e2e/`, `docs/`,
  `grunt/`, `scripts/`, `*.config.*`, `Gruntfile.*` / `gulpfile.*`, Storybook
  stories, test setup files, every JS/TS file at the repository root (where
  build scripts live — `webpack.config.js`, a partner's own `proxySync.js`)
  and the review tool's own checkout. During the rollout, findings there are
  recommendations (⚠️) that appear **only in the run Summary** — no inline
  comments, so a PR that touches a large vendored file is not flooded — and
  the Summary lists the files linted outside `src/`. The PR gets one short
  review saying how many there are, repeated only when they change. A PR that
  passes today is not blocked, and a crash while linting outside `src/` is
  reported in the Summary without affecting the `src/` verdict. Accepted gaps:
  tooling in a subdirectory with a name the list does not know is linted
  (non-blocking), and a backup copy of old code (`backup/`) is linted like
  source.
- *Verified third-party libraries are not linted.* A JS or CSS file, in `src/`
  or outside it, whose **content** (SHA-256) is a bundle file published by one
  of the libraries in `linter_review_tool/third-party/libraries.json` (jQuery,
  jQuery UI, slick, fancybox, embla-carousel, Splide, Swiper, Bootstrap —
  every published non-prerelease version) is skipped and listed in the Summary
  as "third-party, verified: <library>@<version>". By content, not by name: a
  renamed file still verifies (`fancybox-3.5.7.css` is
  `@fancyapps/fancybox@3.5.7`), and a modified copy — a changed line, an added
  banner, a wrapper — does not, so it is linted. **Versions with a known XSS
  or prototype-pollution advisory are not verified:** the JavaScript files of
  jQuery < 3.5.0, jQuery UI < 1.13.2, Bootstrap < 5 and Swiper < 12.1.2 are
  left out of the list (their CSS still verifies), so an unminified partner
  copy is linted — and blocks in `src/` — exactly as without verification,
  instead of being labelled "verified". A minified copy (`*.min.js`) is
  skipped by name before verification, as it always was. The known hashes are
  committed in `third-party/hashes.json` (one `hash → library@version` entry
  per line), so the check is deterministic, needs no network and sends nothing
  out of CI; only libraries in the reviewed list count, so a partner cannot
  make their own code "verify" by publishing it. The list is regenerated with
  `yarn update-third-party-hashes` in `linter_review_tool/` (the only step
  that talks to the network): it checks the `vulnerable` ranges against the
  GitHub Advisory Database and stops when an advisory affects a listed version
  outside them, or when the advisories cannot be read (set `GITHUB_TOKEN` to
  lift GitHub's unauthenticated rate limit; `--ignore-advisories` overrides
  both), prints the versions and hashes added and removed per library, refuses
  to write when a library would lose a version or a hash unless
  `--allow-shrink` is passed, and the diff is reviewed like code. Add a
  library only when partner repos vendor it. `SHOPTET_LINT_THIRD_PARTY=off`
  turns verification off for local and tool-level runs only: a partner or a
  caller of the reusable workflow cannot set it (the caller's `env` does not
  reach the lint step), so in the PR gate it can be turned off only by
  changing `checks.workflow.yml` in this repository. An unreadable list warns
  and lints everything.
- *Non-PR callers gate on the whole `src/`, not changed lines.* When the
  workflow is triggered by something other than a pull_request event (push,
  schedule, dispatch), the fail-safe gate runs the linter over all of `src/` —
  stricter than the PR gate, which only counts findings on changed lines.
- *Some LESS syntax errors pass.* Broken CSS/SCSS gates via `CssSyntaxError`,
  but `postcss-less` tolerates certain malformed LESS input without reporting
  a parse failure.
- *Exotic core-mutation forms are not gated.* `shoptet/no-core-overwrite`
  covers assignments, `delete`, updates, for-of/in targets, destructuring
  targets and `Object.assign`/`defineProperty` — but not `Reflect.set(...)`,
  `Object.setPrototypeOf(...)`, `Object.defineProperty(window, 'shoptet', …)`
  or multi-hop global chains (`window.window.shoptet…`). Accepted false
  negatives for a reliable-rules gate; the AI review covers the intent.
- *A top-level declaration in a JSX file is module-local.* A file without
  `import` / `export` ships as a classic script, so a top-level declaration
  of a core name there (`function initColorBox() {}`, `var shoptet = {}`,
  `class initColorBox {}`) overwrites the core and blocks — except in a JSX
  file (`.jsx`, `.tsx`). JSX does not run without a build, and the bundler
  wraps every file in its own module scope, so the declaration stays local
  and is not reported. Writes (`shoptet.x = …`, `window.initColorBox = …`,
  `Object.assign(shoptet, …)`) are still reported in every file. Accepted
  false negative: JSX compiled in the browser (`<script type="text/babel">`)
  or by `tsc` into a classic script does make it global. Plain `.ts` stays
  checked as before: a bare `tsc --outFile` build into a classic script is a
  realistic addon setup. `no-unused-vars` keeps treating such a file as a
  script, so it still stays silent there (fewer findings, never more).
- *Files with more than ~20,000 changed lines cannot receive inline comments
  at all.* GitHub's review API rejects comment anchors in such files ("diff
  entry is too large"), and a single such anchor voids the whole comment chunk.
  The workflow treats these files as unanchored up front: their findings still
  gate and appear in the Summary, but no inline comments are attempted.
- *A non-retryable posting failure on the first chunk suppresses that run's
  remaining inline comments.* The verdict, the failing check and the complete
  Summary table are unaffected; the next push posts the missing comments.
- *Two blockers encode a documented assumption rather than a pure fact.*
  `shoptet/no-testid-selector` treats any string literal containing the
  attribute-selector form `[data-testid` as selector binding — a prose string
  that merely quotes it (e.g. an error message) also gates. `a11y/img-alt`
  requires an `alt` attribute on every `<img>`, including decorative ones
  marked `role="presentation"`/`aria-hidden="true"` (use `alt=""` there — a
  cheap, always-valid fix). Both detections are deterministic; the false-positive
  surface is tiny and accepted deliberately.
- *`javascript:` URLs gate only where they can run.* `shoptet/no-script-url`
  (it replaces core `no-script-url`, whose `eslint-disable` comments still
  apply) reports a static `javascript:` string only when it is assigned to a
  DOM URL property spelled exactly `href` / `src` / `action` / `formAction`
  or to the browser's `location` (`window.location`, `document.location`,
  `top` / `parent` / `opener`, an indexed `frames[0]`,
  `iframe.contentWindow.location`, and `window` / `document` passed into the
  classic jQuery-plugin IIFE `(function ($, window, document) {…})(jQuery,
  window, document)`) — with `=`, `||=`, `&&=` or `??=`,
  passed as the value to `setAttribute` or jQuery `.attr()` / `.prop()` for
  one of those (also `.attr({ href: … })`), passed as the only argument to
  the browser's `location.assign` / `location.replace` or to `open()` on a
  browser window (`window` / `top` / `parent` / `opener` / a frame), or used
  as a `href` / `src` / `action` attribute of an intrinsic JSX element
  (`<a>`, `<iframe>`). Code that compares with, filters or documents
  `javascript:` (a sanitizer, a blocklist, a type, `record.location.replace(…,
  '')`) is not reported, and neither are writes to a plain data object
  (`const fixture = {}`), a shadowed `window`, or a mis-cased expando
  (`link.HREF`). Deliberate false negatives — the AI review covers them: a
  `javascript:` URL that reaches the sink through a variable, a
  concatenation or a conditional (`el.href = ok ? url : 'javascript:void(0)'`),
  inside an HTML string (`'<a href="javascript:…">'`), in an object literal or
  `Object.assign(el, { href: … })`, as a component's prop (`<Link to>`,
  `<Preview href>`), in `<object data>`, or with leading whitespace
  (`' javascript:…'`, which the core rule did not catch either).
- *A `/* global */` comment for a known global is accepted.* Core
  `no-redeclare` reports every name in `/* global $, shoptet */` that the
  config already declares (or that the browser defines) as "already defined
  as a built-in global variable". The comment is only redundant, so those
  reports — and only those, positioned inside a `/* global */` /
  `/* globals */` comment, for a name the comment keeps read-only (no value,
  `readonly`, `readable` or `false`) — are dropped. `/* global shoptet:
  writable */` (also `writeable`, `true`, `off`) is not redundant: it makes
  the global assignable and switches off `no-global-assign` /
  `no-implicit-globals` for it, so that comment's report still blocks. A
  redeclaration in code (`var a; var a;`, a top-level `var shoptet = {}` in a
  classic script) is still a blocker, under the same `no-redeclare` id.
- *An unused name in a `/* global */` comment is accepted.* `no-unused-vars`
  (`@typescript-eslint/no-unused-vars` on TypeScript/JSX) reports a name the
  comment declares but the file never reads, positioned inside the comment.
  The comment is only redundant, so those reports are dropped, whatever the
  entry's value. A write to a global is reported in code only when the entry
  is read-only (`no-global-assign` / `no-implicit-globals`): `/* global
  myFlag: writable */` + `myFlag = true;` for a name the config does not
  declare passes clean, as a file declaring its own writable global should.
  An unused variable or import in code is still a blocker, under the same
  rule id (parameters are never reported: `args: 'none'`).
- *Minified/vendored naming conventions are a deliberate blind spot.* Files
  matching `*.min.*` / `*.bundle.*` or under `node_modules/`, `dist/`, `vendor/`
  are never linted — a partner can place code there and the gate will not see
  it. Skipped files are listed in the run Summary so a human reviewer can see
  when coverage of a change was partial. When **every** candidate file is
  skipped, the run fails closed with a message saying so (not a green pass).
- *Test files are a deliberate blind spot too.* Files named `*.test.*`,
  `*.spec.*` or `*.cy.*` (Cypress; any JS/TS extension) and everything under
  `__tests__/`, `__mocks__/` or `__fixtures__/` are never linted: tests do not
  ship, and test code does on purpose what addon code must not (mocking
  `window.shoptet`, asserting on `javascript:` URLs, selecting fixtures by
  `data-testid`). Only these unambiguous jest/vitest/Cypress conventions count
  — a plain `test/` or `tests/` directory is linted like any other source,
  since a partner may name a feature folder that way. Storybook `*.stories.*`
  files are linted too (they often import production components). Skipped test
  files are listed in the Summary like the minified/vendored ones. A test file
  that a linted file **imports** ships with it and is linted after all (it
  leaves `skipped`, and the Summary and plain output list it as linted because
  production code imports it): a relative static `import` / `export … from`,
  `import x = require('…')`, or a `require('…')` that always runs (a top-level
  statement, declaration, assignment or `export default`, also in a top-level
  IIFE up to its first `if` / `return` / `try` / loop), with a string literal,
  resolved like a bundler (exact path, the JS/TS extensions, a TypeScript
  `.js` → `.ts` twin, `index.*`), also through a chain of imported test files.
  Only what certainly ships counts, so these are not followed (false negatives
  by design): a dynamic `import('…')` and a `require()` inside a condition or
  a function (a dev-only mock behind `if (import.meta.env.DEV)` never ships);
  a type-only import (`import type …`, every specifier `type` — also under
  `verbatimModuleSyntax`, which the gate cannot see — and `import type x =
  require(…)`); a specifier with a query (`./snippet.js?raw`, `?url`), which
  loads the file as text or a URL; `require()` in a file that binds its own
  `require`; bare or aliased specifiers (`lodash`, `@/mocks/x`); a specifier
  built at runtime; an HTML `<script src>`; an import from a linted file that
  does not ship either — a Storybook story or a test setup file
  (`setupTests.*`, `setup-tests.*`, `*.setup.*`); and single-file mode, which
  lints only the given file. Remaining risk: a helper in a plain `tests/`
  directory is linted like a feature folder, so a mock it imports is promoted
  and may block. In a shop, `product.spec.js` may mean a product specification
  rather than a test — name such a file `product-spec.js` to keep it linted.
- *Only JavaScript/TypeScript (`.js/.mjs/.cjs/.jsx/.ts/.tsx/.mts/.cts`),
  stylesheet and HTML extensions are linted.* Other source-looking files
  (`.vue`, `.svelte`, `.coffee`) are never linted — they surface in the
  `skipped` list so the coverage gap is visible. TypeScript declaration files
  (`*.d.ts`) carry no runtime code and are skipped the same visible way.
- *TypeScript is checked by syntax only.* `.ts/.tsx/.mts/.cts` (and `.jsx`) run
  the same rules as JavaScript on the typescript-eslint parser, without a
  `tsconfig` and without type information — no type-aware rule exists in the
  gate, so a check that needs types to be certain is left to the compiler and
  the AI review. Where a JavaScript rule would misread TypeScript syntax it is
  swapped for its `@typescript-eslint/*` counterpart (`no-unused-vars`,
  `no-use-before-define`, `no-unused-expressions`) or for a `shoptet/*`
  variant: `shoptet/camelcase` (ambient `declare` names are dictated by the
  runtime and exempt, and so is a parameter property, which is a class
  property) and, on `.ts/.tsx/.mts/.cts`, `shoptet/no-var` (`declare var x: T`
  compiles to nothing and is exempt). An
  `eslint-disable` comment may name either id: `no-unused-vars` and
  `@typescript-eslint/no-unused-vars` both silence the finding on a `.ts` or
  `.jsx` file, with ESLint's own coverage rules. One exception: after a bare
  `/* eslint-disable */`, an `eslint-enable` naming the core id does not
  re-enable the replacement on TypeScript — name the
  `@typescript-eslint/…` id there. A directive naming a rule the file does not
  run (another plugin's, or a typescript-eslint id in a `.js` file) is
  ignored, never a finding. An inline config comment that turns the core id
  off (`/* eslint no-unused-vars: "off" */`) turns the replacement off for the
  file too; one that changes the core id's severity to `"warn"` or overrides
  its options does not reach the replacement, which keeps the profile's
  severity and options. A core rule switched back on by an inline config on a
  TypeScript/JSX file is not reported (it would misread the syntax; the
  replacement covers that code). Deliberate gaps, all false negatives rather
  than false positives:
  - `no-redeclare` does not run on `.ts/.tsx/.mts/.cts` at all: both the core
    rule and its typescript-eslint extension report legitimate code
    (overloads, declaration merging, the `const Mode = {…} as const; type
    Mode = …` pair). A genuine redeclaration is a TypeScript compile error,
    so the partner's build already blocks it. `getter-return` does not run
    on `.ts/.tsx/.mts/.cts` either: it cannot see that a `switch` over a
    union is exhaustive or that `assertNever()` returns `never`, so it
    reports correct getters (tsc checks a declared return type itself,
    TS2366). `.jsx` is plain JavaScript (no tsc runs, no union types) and
    keeps the core `no-redeclare`, `no-var` and `getter-return`.
  - Unused-vars does not report what TypeScript itself does not call unused
    (TS6133 under `noUnusedLocals`): a value used only in type positions
    (`declare const brand: unique symbol` used as `typeof brand`,
    `const HOSTS = {…}` used as `keyof typeof HOSTS`), an unused ambient
    declaration (`declare const shoptetConfig: X` emits no code), a
    `using` / `await using` binding (it exists for its disposal) and an
    unused type parameter (`type Tagged<T, Tag>` — tsc reports it only under
    `--noUnusedParameters`, like the unused arguments this profile already
    exempts), and a `_`-prefixed binding where tsc exempts it (the head of a
    for-of / for-in, a renamed destructured property `{ id: _id }`) are not
    reported; nor is an unused decorated class (the decorator registers it
    at runtime, although tsc does report it). Everything else tsc reports
    stays reported, including a plain `const _x` and a shorthand `{ _id }`.
    `no-use-before-define` does not report a use of an ambient declaration
    above it, nor a reference in the computed key of an interface or
    type-literal member (`[Ev.Open]: …` above `enum Ev`): no code, no TDZ. A
    class member's computed key is evaluated and is still reported.
  - In `.tsx/.jsx`, an unused **import** that may be the JSX factory is not
    reported: one named by a `/** @jsx … */` or `@jsxFrag` pragma in the
    file, or one named `h`, `Fragment`, `jsx` or `createElement` (a factory
    set in `tsconfig`/babel is invisible to the gate). Any other unused
    binding of those names (`const h = 5`) is still reported, and the default
    `React` import is recognised as used.
  - Strings in type positions (literal types, template literal types,
    interface keys, type arguments) and in ambient declarations are not
    checked by `shoptet/no-testid-selector`: they are erased at compile
    time. `shoptet/no-script-url` does not check them either (see below).
  - `shoptet/es-module-required` does not apply: TypeScript is compiled before
    it ships, so a TypeScript file that fails to parse is reported as the parse
    error itself (`CodeQuality`).
  - TypeScript sources kept outside `src/` (e.g. a `source/` directory
    compiled into `src/`) are linted only as non-blocking recommendations
    (see *Code outside `src/`*), while the gate blocks on the compiled bundle
    in `src/`, which reports build output rather than the partner's code.

  JSX in a `.js` / `.mjs` file (Vite and CRA templates) is linted exactly
  like the same code in a `.jsx` file. JSX is not turned on up front: only a
  file that fails both plain parses (module, then script) and that espree
  accepts as an ES module with JSX gets the `.jsx` treatment, so every other
  `.js` file is linted as before. Findings in such a file carry the `.jsx`
  rule ids (`@typescript-eslint/no-unused-vars`); directives naming the core
  id still apply. An `.mjs` file keeps its module semantics (a top-level
  declaration is module-local). TypeScript or Flow syntax in a `.js` file
  stays a parse error (`CodeQuality`), and so does JSX in a `.cjs` file or in
  code that is valid only as a classic script (sloppy-mode syntax such as
  `with`). A `.js` file with JSX that is broken elsewhere reports the error
  where it really is, not `Unexpected token <` on the JSX.
- *Templating placeholders in attribute position weaken the HTML checks.* A
  Mustache/Handlebars-style placeholder standing where an attribute would be
  (`<img src="x.png" {{alt_attr}}>`) breaks attribute tokenization; `img-alt`
  deliberately stays silent on such elements rather than claim `alt` is
  missing (false negatives over false positives). Placeholders inside
  attribute VALUES (`alt="{{alt}}"`) parse fine and are fully checked.
- *Inline `<script>` content is never linted — it gates instead.* The HTML
  pass checks markup, not script text: inline JS would silently bypass the
  ENTIRE JS rule set (every `shoptet/*` blocker included), so a non-empty
  inline script is itself a blocker (`html/no-inline-script`) — move the code
  to a `.js` file in `src/`, where the full rule set applies. External
  scripts (`src=`) and data blocks (`application/ld+json`, `text/template`)
  are not executable inline JS and never flag. (Linting extracted inline JS
  in place is a possible follow-up — only worth it if the policy ever changes
  to allow inline scripts.)
- *`<noscript>` content is invisible to the HTML checks.* parse5 parses with
  scripting enabled, so `<noscript>` children are raw text — an `<img>` without
  `alt` inside it escapes `a11y/img-alt`. Accepted miss for an advisory-scale
  gate; the AI/human pass covers no-JS fallbacks.
- *Hidden (dot-prefixed) files and directories are never linted.* They are
  tooling trees, not addon source — but since round 11 they surface in the
  `skipped` list instead of vanishing silently, like every other coverage gap.
- *Inline disable comments are honored.* `/* eslint-disable */` and
  `/* stylelint-disable */` comments (file-wide, block or per-line) remove the
  affected code from coverage with no trace in the findings or the Summary —
  including unintentionally, e.g. inside snippets copied from vendor code.
  Deliberate for now (fighting disables is a policy question, not a linting
  one), but reviewers should treat a `-disable` comment appearing in a diff as
  a signal worth reading. `reportUnusedDisableDirectives` is deliberately not
  enabled: its reports carry no rule id and would map to a gating blocker.

### `default.workflow.yml` / `deploy.workflow.yml` — build & artifact

The deploy pipeline called from partner repositories:
- checkout the latest code
- install dependencies and build (CSS/JavaScript minification)
- upload the production artifact

Addon Repository will upload this artifact to FTP, remove the artifact from
GitHub and update custom codes.

### `publish-packages.yml` — shared rule package releases

Publishes the four shared packages under `packages/` (see "Shared rule
packages" below) to npm. Triggers only on `workflow_dispatch` (with a
`package` input selecting one package or `all`) or a version tag — never on
an ordinary push or PR, so a package cannot ship as a side effect of merging
code. Uses npm **trusted publishing (OIDC)**: the workflow
requests `id-token: write` and exchanges a short-lived OIDC token for a
registry token at publish time, so there is no `NPM_TOKEN` (or any other
long-lived publish secret) stored in this repository.

**Currently blocked, not broken:** publish rights in the `@shoptet` scope are
held by the SOFA/g4 maintainers, and no trusted-publisher registration exists
yet for these four package names. The workflow is correct and ready, but
every run's `npm publish` step will fail (or simply never run, since nothing
tags a release yet) until that registry-side access lands.

### `shoptet-addon-review/` — AI code-review skill

The heuristic/contextual counterpart of the deterministic linter gate above:
an AI code-review skill (`st-addon-review`, a Claude Code plugin) that reviews
addon PRs against the FE rules catalog. Install/run instructions →
`shoptet-addon-review/INSTALL.md`; status and decisions →
`shoptet-addon-review/CONTEXT.md`. (The legacy `review_tool/` prototype it
superseded was removed together with the introduction of
`linter_review_tool/`.)

## Regression suite

Partners run the build and the PR gate from `@main`, so `regression.yml` runs
both for real on pull requests and pushes to `main` that touch the reusable
workflows, `tests/`, `linter_review_tool/`, `packages/` or the root
`package.json`/`yarn.lock`. It needs no secrets.

- **Build** (`default.workflow.yml`): the addons in `tests/fixtures/build/` are
  installed and built with npm, Yarn and pnpm, pinned and unpinned, plus one with
  real webpack dependencies. The artifact is uploaded, downloaded again and
  compared with the sources; a broken addon must produce none.
- **PR gate** (`checks.workflow.yml`, `review` job): the review tool is installed
  from your working copy and run against the two-commit addons in
  `tests/fixtures/review/`. `expected.json` there lists the exact rules each case
  must fail on — update it deliberately when rule behaviour changes.

It fails when the build fails or the artifact differs, when the gate blocks a
clean addon or reports a different rule set or different comments, and when the
workflow under test no longer has the shape the suite emulates.
`tests/lib/job-shapes.js` lists every key of the two tested jobs and their steps:
a new, removed or renamed one (`continue-on-error`, `if`, `env`, an action
input, …) fails, as does a change of a pinned value — among them the conditions,
the checkout inputs (the review tool's `ref: main` above all), the setup-node
cache settings and `if-no-files-found`. Scripts, the artifact's name, path,
compression and retention, the review job's Node version and concurrency are not
pinned there: the suite runs what the YAML says, or they do not affect it. An
action version bump must be repeated in `regression.yml` (for `github-script`,
in `job-shapes.js`). Update these in the same change as the workflow.

Run it locally (node, ruby, git, npm, Yarn, corepack and registry access):

```bash
node tests/test-build-regression.js   # optionally: builds | pins | rejected-pins | failures
node tests/test-review-gate.js
node tests/test-gate-wiring.js       # regression.yml itself; seconds, installs nothing
```

The build suite keeps global installs, corepack shims and caches in a temporary
directory, and uses your local Node in place of `setup-node`.

**Branch protection: require both `Regression gate` and `Detect relevant
changes`.** Both report on every pull request; when nothing above changed, the
other jobs are skipped and the gate passes.

`tests/test-gate-wiring.js` tests what decides that — the `changes` and `gate`
jobs, the build matrix and the assertions of the broken build. It runs in
`changes` before anything is decided, and again in `ci.yml` (job `Workflow script
tests`), which a change to `regression.yml` cannot switch off. That leaves two
gaps, so **a change to `regression.yml` or `ci.yml` needs human review**, green
checks or not:

- A rewrite of the `changes` job that disables its own tests keeps both required
  checks green. Only `Workflow script tests` goes red, and it blocks a merge only
  if it is required as well.
- A pull request that rewrites both `regression.yml` and `ci.yml` can pass
  everything.

**On demand:** the *Sandbox end-to-end* workflow (`sandbox-e2e.yml`,
`workflow_dispatch` only) builds the sandbox addon repository and re-runs the
gate on the review fixture's pull request (it closes and reopens it). It tests
the ref those repositories pin, not your branch. It needs the repository secret
`SANDBOX_E2E_TOKEN`: a token for both sandbox repositories with read/write
access to Actions and pull requests and read access to contents.

## Shared rule packages

The rules `checks.workflow.yml`'s linter runs (and the ones the separate
`shoptet` CLI validates against) are published as three plain-CommonJS,
no-build-step npm packages, versioned independently of this repository and
of the workflow that calls it:

| package | contents |
| --- | --- |
| `@shoptet/addon-eslint-config` | the flat config, the `shoptet/*` ESLint rules, and `RELIABLE_RULES` as a named export |
| `@shoptet/addon-stylelint-config` | the stylelint config, the `shoptet/*` stylelint rules, and its slice of `RELIABLE_RULES` |
| `@shoptet/addon-html-lint` | the factual HTML checks (`a11y/img-alt`, `html/no-inline-script`, `html/deprecated-tag`) |

A fourth package, `@shoptet/addon-lint-conformance`, holds no rules — it is the shared **discovery
conformance corpus** (directory shapes + expected file-discovery outcomes: skipped/minified/vendored
files, symlinked directories, a target outside the runner's own tree, fail-closed on "everything
skipped") that both this repo's `linter_review_tool/test/conformance.js` and the `shoptet` CLI's own
conformance run test their file-walking against, from one shared source. See
`packages/addon-lint-conformance/README.md` for the manifest schema and
`doc/plans/rule-unification/a3.md` for why file discovery needed its own mechanism separate from the
rule-set equality test.

They live under `packages/<name>/` as a Yarn classic workspace;
`linter_review_tool/` stays outside that workspace and consumes them the same
way any external partner tooling would.

**Not yet consumed from the registry.** The target state is a registry
dependency exact-pinned in `linter_review_tool/yarn.lock`. Until publish
rights land (see the blocker above), `linter_review_tool` depends on the
packages via Yarn `link:../packages/<name>` instead. That is why CI installs
at the repository root before installing the tool: `link:` symlinks the
package but does not install *its* dependencies, which resolve out of the
workspace root instead. Both the root install steps and this paragraph go away
when the pins become real versions.

**SemVer policy — read this before adding a rule:**
- **A new blocking (error-severity) rule is a MAJOR version bump.** It fails
  partner builds that previously passed a gate they were already relying on
  — that is a breaking change to the contract the package makes, not a
  feature addition.
- A new warning-level (non-blocking) rule, or any change that doesn't alter
  what gates, is a MINOR bump.
- Releases go out from CI via npm trusted publishing (OIDC) — see
  `publish-packages.yml` above. There is no publish token in this
  repository.

**Neither the rules nor the workflow ref are pinned yet.** With
`linter_review_tool` depending on the packages via `link:../packages/<name>`
(see "Not yet consumed from the registry" above) there is no version pin at
all — a rule edit merged to `main` reaches every caller's next PR run
immediately, because `checks.workflow.yml` also checks the review tool out at
a hardcoded `ref: main`. Once the packages are consumed as real registry
versions, a partner's rules will be locked to whatever version
`linter_review_tool` depends on at the time it was released — but partner
repositories will still call `checks.workflow.yml` at `@main` (see the caller
template above), so a change to *this repository's workflow code* will keep
reaching every partner immediately, with no version gate at all. Those are
two separate axes — package version and workflow ref — and tagging the
workflow itself is a distinct decision for later, out of scope here.

### Rehearsing a release locally (Verdaccio)

Because the real publish path is blocked registry-side, the whole
publish-then-consume chain can be rehearsed against a local Verdaccio
registry instead. This is a developer-machine harness only — it never touches
`publish-packages.yml`, and nothing it produces leaves your machine.

```bash
yarn verdaccio:local        # terminal 1: starts Verdaccio on http://localhost:4873/
yarn release:local          # terminal 2: publishes all four packages, patch bump
yarn release:local --package=addon-eslint-config --bump=minor
```

Verdaccio itself runs through `npx verdaccio@6.9.2` (the same version
`shoptet-partner-cli` pins) rather than being added as a dependency — it would
otherwise pull a large tree into a root that carries only prettier. Its
storage lives in the gitignored `local-releases/`; delete that directory to
reset the registry to empty.

Three properties of `scripts/release-local.js` worth knowing:

- **The committed `packages/*/package.json` files are never written to.** Each
  package is published from a temporary copy with the version patched in, so
  repeated local releases leave the working tree clean and the manifest
  version keeps meaning "what the real OIDC release would ship".
- **The base version is whatever is already in the local registry**, or the
  manifest version when that package has never been published there; the
  requested bump is always applied on top. A first run against a manifest at
  `1.0.0` with `--bump=patch` therefore publishes `1.0.1`.
- **The rehearsal does not exercise npm's own packing.** The temp tree is
  assembled by copying each `manifest.files` entry verbatim, whereas a real
  `npm publish` expands globs in `files`, always includes `package.json`/
  `README`/`LICENSE`, and honours `.npmignore`. A `files`/`.npmignore` mistake
  that would make `publish-packages.yml` ship a broken tarball would not
  surface in this rehearsal. That gap is covered separately by
  `scripts/verify-pack.js` (below), which `publish-packages.yml` runs before
  every `npm publish`.

**Pre-publish tarball verification (`scripts/verify-pack.js`).** Each publish
job runs `node ../../scripts/verify-pack.js .` immediately before
`npm publish`. The script `npm pack`s the package, installs the resulting
tarball (plus its peer dependencies) into a throwaway directory, and
`require()`s every subpath declared in `exports` from that installed copy,
then asserts the root entry point still exposes its documented export names.
Loading from the installed tarball rather than the working tree is the whole
point: everything else in this repo consumes the packages through Yarn
`link:`, which symlinks the working tree and therefore resolves files whether
or not `files` would actually ship them. The export-name assertion is "at
least these names", so adding an export is not a breaking change; removing or
renaming one fails the publish. Run it by hand the same way:
`node scripts/verify-pack.js packages/addon-html-lint`.

The script refuses any registry host that is not loopback or `.test`,
because `npm publish` would otherwise happily reuse a real credential from
your `.npmrc`.

**Consuming the local packages from `../shoptet-partner-cli`.** That repository
runs `pnpm registry:mode --mode=local` (from its own root, after the two
commands above) to point **both** repos at the registry you just published to
in one step — its own `pnpm-workspace.yaml` catalog entries, its `.npmrc`
`@shoptet:registry=` scope line, this repo's `.npmrc` scope line (unused today
— `linter_review_tool/` still depends on these four packages via `link:`, see
below), and the `minimumReleaseAge: 1440` cooldown's
`minimumReleaseAgeExclude` list, all four rewritten and reverted together.
`pnpm registry:mode --mode=git` restores the committed SHA-pinned state
afterwards. Full usage: that repository's `scripts/release-local/README.md`
("Registry mode") and
[its ADR 0077](https://github.com/shoptet/shoptet-partner-cli/blob/main/doc/decisions/0077-registry-mode-switch.md).

**Not covered by that command**, because it edits development-time
configuration, not test fixtures: `packages/test-fixtures/fixtures/scaffolds/
{addon,theme}/package.json` in that repository — the scaffold-matrix goldens,
regenerated from `packages/create/src/package-json.ts`'s own constants
(`pnpm --filter @shoptet/create run emit-scaffold-fixtures`), which
`registry:mode --status` only ever *reports* on, never rewrites (those
constants ship to partners and must never point at a developer's local
registry). Those two fixtures pin only `@shoptet/addon-eslint-config` and
`@shoptet/addon-stylelint-config` — **not** `@shoptet/addon-html-lint` — so a
scaffold-then-install test path proves nothing about that third package. Only
the workspace catalog (which `registry:mode` does cover) pins all three.

**Not yet consumed from a registry at all — `link:` only.** `linter_review_tool/`
depends on all four packages via Yarn `link:../packages/<name>` (see "Shared
rule packages" above), so nothing in this repo actually reads the
`@shoptet:registry=` line `registry:mode --mode=local` writes here. It is
written anyway, for symmetry with the CLI repo and so nothing needs to change
here the day `linter_review_tool` starts depending on these packages as
ordinary registry dependencies instead.

## Package managers

The build workflow supports **npm, Yarn and pnpm**. The package manager is resolved in this order:

1. `package_manager` workflow input (if provided)
2. `packageManager` field in `package.json` (e.g. `"packageManager": "pnpm@10.4.1"`)
3. Committed lockfile: `pnpm-lock.yaml` → pnpm, `yarn.lock` → Yarn, `package-lock.json` → npm

Whichever way the package manager is resolved, **its lockfile must be committed** — the build fails with a clear error when the lockfile is missing. npm installs with `npm ci` and pnpm with `pnpm install --frozen-lockfile`, so a lockfile out of sync with `package.json` fails the build. Classic Yarn (1.x) is the deliberate exception: it does not enforce a frozen install — when `yarn.lock` drifts from `package.json`, Yarn regenerates it and the build continues with a warning, so existing partner repositories keep building. Keep your `yarn.lock` in sync anyway; a future version of this workflow may enforce it. A pinned Yarn Berry (2+) is different: it runs immutable installs in CI by default, so a drifted Berry lockfile fails the build. A Berry-format `yarn.lock` also requires a Berry-capable Yarn (a `packageManager` pin ≥2 or a vendored `yarnPath` release) — the build fails otherwise, because classic Yarn 1 would silently rebuild the dependency tree.

If more than one lockfile is committed, the first match in the order above wins and a warning is emitted (the build still passes) — remove the extra lockfile or set the `package_manager` input explicitly.

A version pinned in the `packageManager` field is honored: pinned Yarn (classic or Berry) and pinned pnpm are activated through corepack, which also verifies a `+sha…` integrity suffix in the pin; a pinned npm is installed from the npm registry without hash verification (the one remaining exception). Without a pin, pnpm's major version is chosen to match the `lockfileVersion` of the committed `pnpm-lock.yaml`, Yarn defaults to the classic (1.x) preinstalled on the runner, and npm defaults to the version bundled with Node. A Yarn release vendored via `yarnPath` in `.yarnrc.yml` always wins over a pin — the file must be committed.

To override auto-detection, pass the optional `package_manager` input when calling the workflow. The input overrides *which* package manager is used; it does not bypass validation of the `packageManager` field for that manager — if the field pins an invalid version (a range or a tag), fix the field itself:

```yaml
jobs:
  deploy:
    uses: shoptet/addon-repository-actions-config/.github/workflows/default.workflow.yml@main
    with:
      package_manager: pnpm # npm | yarn | pnpm
      node_version: '20'    # optional — Node.js for the build (default '24')
```

The build workflow also accepts a `node_version` input (passed to
`actions/setup-node`), defaulting to `'24'` — set it when an addon needs a
different Node major.

## Node version

Builds run on **Node 24** by default. A repository that
needs a different version can override it per-call via the optional
`node_version` input:

```yaml
jobs:
  deploy:
    uses: shoptet/addon-repository-actions-config/.github/workflows/default.workflow.yml@main
    with:
      node_version: '22'
```

The value is passed straight to `actions/setup-node`; when the input is
omitted the default above applies.

## Pull request checks
The resolved package manager is used for the `setup-node` dependency cache, the install step (`npm ci` / `yarn` / `pnpm install --frozen-lockfile`) and the `build --env production` step. Existing Yarn-based addon repositories keep working without any change.

## Local usage

```bash
yarn --frozen-lockfile   # repo root — installs the packages/* deps the link: deps resolve to
cd linter_review_tool
yarn
node review.js path/to/addon/src   # same reliable rule set as CI
```

Single-file mode (`node review.js path/to/file.js`) applies the
minified/vendored ignore conventions to the **CWD-relative** path — run it
from the addon repo root for the same view CI has. A `dist/` or `vendor/`
segment in the path *as you typed it* counts as vendored; directories above
your current directory don't.

### Merge audit and caller trigger requirements

Besides the PR-time jobs, the workflow runs a post-merge **`merge-audit`** job
that flags a merge **into `main` or `master`** performed by anyone other than
`REQUIRED_REVIEWER` (with a retroactive-review exception for `hotfix/*`
branches touching only `src/`). It is scoped to `main`/`master` rather than
the repo's (partner-editable) default-branch setting, to track the branch
that actually deploys.

`closed` must be in the caller's trigger types — GitHub's default (`[opened,
synchronize, reopened]`) never fires it — or `merge-audit` never runs and
merges go unaudited (a merge into a branch other than `main`/`master` is never
audited regardless of trigger types — see above). `reopened` is not required for safety: the
review/files/collaborators jobs re-run on a closed-but-unmerged event too, so
a partner cannot close a PR blocked by a red check and reopen it past a stale
green one; keep `reopened` only if you also want checks to re-run after a
partner reopens a closed PR without a new push.

The `permissions` block matters: a restrictive org/repo default token
(`contents: read` only) grants less than the workflow requests, and the
merge-audit comment step degrades silently to a warning instead of failing
the run — on a qualifying hotfix that means a green check with no
retroactive-review ping at all. Declare only one of `pull_request` /
`pull_request_target` with `closed` — declaring both fires `merge-audit`
twice per merge; the job's own concurrency group queues (not cancels) a
duplicate run so it detects the first run's comment instead of
double-posting, but there is no reason to wire it that way.

Enforcement of "only Shoptet reviewers may merge" is not this workflow's job —
a workflow in a partner-owned repo can only detect and flag, since the partner
is admin of their own repo. The actual enforcement (deploy gate, branch
protection management) lives in `addon-repository-github-app`, which should
mirror this trigger requirement in whatever caller template it distributes.
