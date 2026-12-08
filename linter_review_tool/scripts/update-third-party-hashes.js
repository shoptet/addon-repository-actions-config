#!/usr/bin/env node
/**
 * Regenerates third-party/hashes.json from third-party/libraries.json
 * (CZ3TDR1-988): for every published version of every listed npm package,
 * the SHA-256 of each file matching the library's `files` patterns, as
 * jsDelivr lists them (`data.jsdelivr.com/v1/packages/npm/<name>@<version>
 * ?structure=flat`, which carries each file's SHA-256).
 *
 * This is the ONLY place that talks to the network. The gate itself reads the
 * committed hashes.json and never makes a request (deterministic verdict, no
 * data leaves CI). Run it locally, then review the diff like code:
 *
 *   cd linter_review_tool && yarn update-third-party-hashes
 *
 * Output: { "<sha256 hex>": "name@version", … }, one entry per line, sorted by
 * library version and then hash, so adding a version is a block of added
 * lines and the diff reads like code. A file published unchanged in several
 * versions maps to the newest one. Before writing, the script prints a
 * per-library summary against the committed file (versions and hashes added
 * and removed), and it refuses to write when a library loses a version or a
 * hash, unless `--allow-shrink` is passed.
 *
 * Left out on purpose (libraries.json):
 * - prereleases (`-alpha`, `-beta`, `-rc`): not what a partner should ship;
 * - `vulnerable` ranges: JavaScript files of a version with a known XSS or
 *   prototype-pollution CVE are not listed, so a partner copy in src/ is linted
 *   (and blocks) as before, instead of being labelled "verified"; CSS of such a
 *   version is not affected and still verifies;
 * - `deny`: exact versions never to trust (e.g. a compromised release).
 *
 * The `vulnerable` ranges are checked against the GitHub Advisory Database on
 * every run: an advisory that affects a listed version outside the configured
 * range, or an advisory API that cannot be read, stops the run
 * (`--ignore-advisories` overrides it). Set GITHUB_TOKEN to lift GitHub's
 * unauthenticated rate limit.
 */

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'third-party');
const CONFIG = path.join(DIR, 'libraries.json');
const OUTPUT = path.join(DIR, 'hashes.json');
const CONCURRENCY = 6;

// Every failure throws, and hashes.json is written only after every listing has
// been read: a run that misses a version must not replace the committed list,
// because a library in `src/` verified by that version's hashes would then
// produce a blocker. A 4xx other than 429 is not retried, since asking again
// gives the same answer.
// GITHUB_TOKEN (or GH_TOKEN), when set, authenticates the advisory requests:
// GitHub's unauthenticated limit is 60 requests an hour and answers 403 once
// it is used up. jsDelivr gets no token.
function headersFor(url) {
  const headers = { 'user-agent': 'shoptet-addon-lint-hashes' };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && url.startsWith('https://api.github.com/')) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function getJson(url, attempt = 0) {
  let response;
  try {
    response = await fetch(url, { headers: headersFor(url) });
    if (response.ok) return await response.json();
  } catch (error) {
    return retry(url, attempt, error.message);
  }
  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  return retry(url, attempt, `HTTP ${response.status}`);
}

async function retry(url, attempt, reason) {
  if (attempt >= 3) throw new Error(`${url}: ${reason}`);
  await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  return getJson(url, attempt + 1);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    }),
  );
  return results;
}

// Minimal semver for the `vulnerable` ranges: `<1.2.3`, `<=`, `>`, `>=`,
// space-separated (AND) and `||` (OR). Prereleases are skipped before this.
function compare(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

function satisfies(version, range) {
  return range.split('||').some((part) =>
    part
      .trim()
      .split(/\s+/)
      .every((condition) => {
        const match = /^(<=|>=|<|>|=)?(\d+(?:\.\d+){0,2})$/.exec(condition);
        if (!match) throw new Error(`unsupported range condition "${condition}"`);
        const result = compare(version, match[2]);
        return {
          '<': result < 0,
          '<=': result <= 0,
          '>': result > 0,
          '>=': result >= 0,
          '=': result === 0,
          undefined: result === 0,
        }[match[1]];
      }),
  );
}

const JS_FILE = /\.m?js$/i;

function libraryOf(nameAtVersion) {
  return nameAtVersion.slice(0, nameAtVersion.lastIndexOf('@'));
}

// The committed list to compare against. Missing (the first generation) is an
// empty list; unreadable or corrupt (a merge conflict left in it) throws: the
// shrink guard must never compare against nothing and overwrite silently
// (PR #33 review, round 2).
function readCommitted(file = OUTPUT) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${file} is not valid JSON (${error.message}); fix or restore it from git first`,
    );
  }
  return parsed;
}

/** Per-library versions and hashes, added and removed, against the committed list. */
function summarize(before, after) {
  const libraries = new Set([...Object.values(before), ...Object.values(after)].map(libraryOf));
  const shrunk = [];
  for (const library of [...libraries].sort()) {
    const versionsOf = (list) =>
      new Set(Object.values(list).filter((v) => libraryOf(v) === library));
    const hashesOf = (list) =>
      new Set(Object.keys(list).filter((hash) => libraryOf(list[hash]) === library));
    const [vb, va, hb, ha] = [
      versionsOf(before),
      versionsOf(after),
      hashesOf(before),
      hashesOf(after),
    ];
    const addedVersions = [...va].filter((v) => !vb.has(v));
    const removedVersions = [...vb].filter((v) => !va.has(v));
    const addedHashes = [...ha].filter((h) => !hb.has(h)).length;
    const removedHashes = [...hb].filter((h) => !ha.has(h)).length;
    console.log(
      `${library}: ${va.size} version(s) (+${addedVersions.length} −${removedVersions.length}), ` +
        `${ha.size} hash(es) (+${addedHashes} −${removedHashes})` +
        (removedVersions.length ? `; removed: ${removedVersions.sort().join(', ')}` : ''),
    );
    // Losing a hash is shrinking too, not only losing a version: a partial
    // listing that keeps one file of a version would otherwise pass. A hash
    // that only moves to a newer version is not removed (round 2, tip A).
    if (removedVersions.length || removedHashes > 0) shrunk.push(library);
  }
  return shrunk;
}

// GitHub's advisory ranges (`>= 6.5.1, < 12.1.2`) in the matcher's syntax.
// Prereleases are never listed, so a prerelease bound is moved to its stable
// release: `< 4.0.0-beta.2` and `<= 4.0.0-rc.1` become `< 4.0.0`,
// `>= 4.0.0-beta` and `> 4.0.0-beta` become `>= 4.0.0`, and `= 3.0.0-rc.1`
// affects no stable version at all.
function advisoryRange(range) {
  return range
    .split(',')
    .map((part) => {
      const match = /^(<=|>=|<|>|=)?\s*(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?$/.exec(part.trim());
      if (!match) return part.trim();
      const [, op = '=', base, pre] = match;
      if (!pre) return `${op}${base}`;
      if (op === '<' || op === '<=') return `<${base}`;
      if (op === '>' || op === '>=') return `>=${base}`;
      return '<0.0.0'; // `= x-pre`: no stable version
    })
    .join(' ');
}

/**
 * The curated `vulnerable` ranges are checked against the GitHub Advisory
 * Database (PR #33 review): every published version an advisory affects must
 * be in the library's range, or the run refuses to write (unless
 * --ignore-advisories). A version that is affected but listed would be
 * labelled "verified" instead of being linted. An advisory API that cannot
 * be read (no network, a 403 rate limit) is a problem too, like every other
 * failure of this script: the run stops unless --ignore-advisories is passed,
 * so a list is never written with its ranges unchecked by accident (Roman on
 * #33).
 */
async function checkAdvisories(library, versions) {
  let advisories;
  try {
    advisories = await getJson(
      `https://api.github.com/advisories?ecosystem=npm&affects=${encodeURIComponent(library.npm)}&per_page=100`,
    );
  } catch (error) {
    // A hint that points the right way: with no token, a 403 is the
    // unauthenticated rate limit; with a token, a 401 or 403 means the token
    // itself is wrong (Roman on #33).
    const hasToken = Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN);
    const hint = hasToken
      ? 'check GITHUB_TOKEN (rejected or without access)'
      : 'set GITHUB_TOKEN if it is the unauthenticated rate limit';
    const message = /HTTP 40[13]\b/.test(error.message)
      ? `advisories could not be read (${error.message}); ${hint}`
      : `advisories could not be read (${error.message})`;
    console.warn(`  ${message}`);
    return [message];
  }
  const configured = library.vulnerable ? library.vulnerable.range : null;
  const problems = [];
  for (const advisory of advisories || []) {
    if (advisory.withdrawn_at) continue;
    for (const vulnerability of advisory.vulnerabilities || []) {
      if (!vulnerability.package || vulnerability.package.name !== library.npm) continue;
      if (!vulnerability.vulnerable_version_range) continue;
      const range = advisoryRange(vulnerability.vulnerable_version_range);
      let affected;
      try {
        affected = versions.filter((version) => satisfies(version, range));
      } catch (error) {
        problems.push(
          `${advisory.ghsa_id}: range "${vulnerability.vulnerable_version_range}" not understood`,
        );
        continue;
      }
      const uncovered = affected.filter(
        (version) => configured === null || !satisfies(version, configured),
      );
      const id = [advisory.ghsa_id, advisory.cve_id].filter(Boolean).join(' / ');
      console.log(
        `  ${id} (${advisory.severity}) ${vulnerability.vulnerable_version_range}: ` +
          (uncovered.length
            ? `NOT covered by "${configured || 'no vulnerable range'}" for ${uncovered.length} version(s), e.g. ${uncovered.slice(0, 3).join(', ')}`
            : 'covered'),
      );
      if (uncovered.length) problems.push(`${id} affects ${uncovered.length} listed version(s)`);
    }
  }
  return problems;
}

async function main() {
  const allowShrink = process.argv.includes('--allow-shrink');
  const ignoreAdvisories = process.argv.includes('--ignore-advisories');
  const advisoryProblems = [];
  const { libraries } = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const byHash = new Map(); // hex → "name@version"
  for (const library of libraries) {
    const patterns = library.files.map((source) => new RegExp(source));
    const deny = new Set(library.deny || []);
    const vulnerable = library.vulnerable ? library.vulnerable.range : null;
    const meta = await getJson(`https://data.jsdelivr.com/v1/packages/npm/${library.npm}`);
    if (!Array.isArray(meta.versions) || meta.versions.length === 0) {
      throw new Error(`${library.npm}: jsDelivr lists no versions`);
    }
    const versions = meta.versions
      .map((entry) => entry.version)
      .filter((version) => !version.includes('-') && !deny.has(version));
    console.log(`${library.npm}: advisories`);
    for (const problem of await checkAdvisories(library, versions)) {
      advisoryProblems.push(`${library.npm}: ${problem}`);
    }
    const listings = await mapLimit(versions, CONCURRENCY, (version) =>
      getJson(`https://data.jsdelivr.com/v1/packages/npm/${library.npm}@${version}?structure=flat`),
    );
    // jsDelivr lists versions newest first; the first version seen wins.
    versions.forEach((version, index) => {
      const files = listings[index].files;
      if (!Array.isArray(files)) {
        throw new Error(`${library.npm}@${version}: the jsDelivr listing has no file list`);
      }
      const skipJs = vulnerable !== null && satisfies(version, vulnerable);
      for (const file of files) {
        if (!file.hash || !patterns.some((pattern) => pattern.test(file.name))) continue;
        if (skipJs && JS_FILE.test(file.name)) continue;
        const hex = Buffer.from(file.hash, 'base64').toString('hex');
        if (!byHash.has(hex)) byHash.set(hex, `${library.npm}@${version}`);
      }
    });
  }
  const after = {};
  const entries = [...byHash.entries()].sort(
    ([ha, la], [hb, lb]) => la.localeCompare(lb, 'en', { numeric: true }) || ha.localeCompare(hb),
  );
  for (const [hex, library] of entries) after[hex] = library;
  if (advisoryProblems.length && !ignoreAdvisories) {
    throw new Error(
      `the vulnerable ranges in libraries.json could not be checked against the advisories, or miss some; nothing written:\n  ${advisoryProblems.join('\n  ')}\nWiden the ranges, set GITHUB_TOKEN for a rate limit, or pass --ignore-advisories if it is intended.`,
    );
  }
  const shrunk = summarize(readCommitted(), after);
  if (shrunk.length && !allowShrink) {
    throw new Error(
      `${shrunk.join(', ')} would lose versions or hashes; nothing written. Check jsDelivr, or pass --allow-shrink if it is intended.`,
    );
  }
  fs.writeFileSync(OUTPUT, `${JSON.stringify(after, null, 2)}\n`);
  console.log(`${byHash.size} hash(es) → ${path.relative(process.cwd(), OUTPUT)}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { satisfies, summarize, readCommitted, advisoryRange, checkAdvisories };
