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
 * Output: { "libraries": ["jquery@3.7.1", …], "hashes": { "<sha256 hex>": <index> } },
 * sorted for a stable diff. A file published unchanged in several versions
 * maps to the newest one.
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
async function getJson(url, attempt = 0) {
  let response;
  try {
    response = await fetch(url, { headers: { 'user-agent': 'shoptet-addon-lint-hashes' } });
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

async function main() {
  const { libraries } = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const byHash = new Map(); // hex → "name@version"
  for (const library of libraries) {
    const patterns = library.files.map((source) => new RegExp(source));
    const meta = await getJson(`https://data.jsdelivr.com/v1/packages/npm/${library.npm}`);
    if (!Array.isArray(meta.versions) || meta.versions.length === 0) {
      throw new Error(`${library.npm}: jsDelivr lists no versions`);
    }
    const versions = meta.versions.map((entry) => entry.version);
    let count = 0;
    const listings = await mapLimit(versions, CONCURRENCY, (version) =>
      getJson(`https://data.jsdelivr.com/v1/packages/npm/${library.npm}@${version}?structure=flat`),
    );
    // jsDelivr lists versions newest first; the first version seen wins.
    versions.forEach((version, index) => {
      const files = listings[index].files;
      if (!Array.isArray(files)) {
        throw new Error(`${library.npm}@${version}: the jsDelivr listing has no file list`);
      }
      for (const file of files) {
        if (!file.hash || !patterns.some((pattern) => pattern.test(file.name))) continue;
        const hex = Buffer.from(file.hash, 'base64').toString('hex');
        if (!byHash.has(hex)) {
          byHash.set(hex, `${library.npm}@${version}`);
          count += 1;
        }
      }
    });
    console.log(`${library.npm}: ${versions.length} version(s), ${count} file hash(es)`);
  }
  const names = [...new Set(byHash.values())].sort();
  const index = new Map(names.map((name, i) => [name, i]));
  const hashes = {};
  for (const hex of [...byHash.keys()].sort()) hashes[hex] = index.get(byHash.get(hex));
  fs.writeFileSync(OUTPUT, `${JSON.stringify({ libraries: names, hashes }, null, 0)}\n`);
  console.log(
    `${byHash.size} hash(es), ${names.length} library version(s) → ${path.relative(process.cwd(), OUTPUT)}`,
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
