#!/usr/bin/env node
// Collects every project's coverage into the docs site.
//
// Run after the coverage targets (see the Testing page). Reads coverage/ and writes
// docs/public/coverage/:
//   summary.json      per-project and overall figures, shown on the Testing page
//   badge.json        a shields.io endpoint badge, used by the README
//   <project>/        each project's HTML report
// A project whose report is missing (its tests failed, or weren't run) is listed as such.
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const coverageDir = join(root, 'coverage');
const outDir = join(root, 'docs/public/coverage');

const projects = [
  { name: 'backend-api', label: 'Backend API', dir: 'apps/backend-api', format: 'istanbul' },
  { name: 'web', label: 'Web app', dir: 'apps/web', format: 'istanbul' },
  { name: 'voice-inference', label: 'Voice inference (Python)', dir: 'apps/voice-inference', format: 'coverage.py' },
  { name: 'storage-utils', label: 'Storage utils', dir: 'packages/storage-utils', format: 'istanbul' },
  { name: 'voice-cloning-addon', label: 'Voice cloning addon', dir: 'packages/voice-cloning-addon', format: 'istanbul' },
];

const metric = (covered, total) => ({
  covered,
  total,
  pct: total === 0 ? 100 : Math.round((covered / total) * 1000) / 10,
});

function readIstanbul(dir) {
  const file = join(dir, 'coverage-summary.json');
  if (!existsSync(file)) return undefined;
  const { total } = JSON.parse(readFileSync(file, 'utf8'));
  return {
    lines: metric(total.lines.covered, total.lines.total),
    branches: metric(total.branches.covered, total.branches.total),
    functions: metric(total.functions.covered, total.functions.total),
  };
}

function readCoveragePy(dir) {
  const file = join(dir, 'coverage.json');
  if (!existsSync(file)) return undefined;
  const { totals } = JSON.parse(readFileSync(file, 'utf8'));
  return {
    lines: metric(totals.covered_lines, totals.num_statements),
    branches: metric(totals.covered_branches ?? 0, totals.num_branches ?? 0),
    functions: null, // coverage.py doesn't report functions
  };
}

function commit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const results = projects.map((project) => {
  const dir = join(coverageDir, project.dir);
  const figures = project.format === 'istanbul' ? readIstanbul(dir) : readCoveragePy(dir);
  if (!figures) return { name: project.name, label: project.label, available: false };

  // The HTML report only; the raw JSON data holds absolute build paths and is large.
  cpSync(dir, join(outDir, project.name), {
    recursive: true,
    filter: (source) => !/\.json$|[\\/]\.gitignore$/.test(source),
  });
  return { name: project.name, label: project.label, available: true, ...figures };
});

const available = results.filter((result) => result.available);
const sum = (key) =>
  metric(
    available.reduce((total, result) => total + (result[key]?.covered ?? 0), 0),
    available.reduce((total, result) => total + (result[key]?.total ?? 0), 0),
  );
const total = available.length ? { lines: sum('lines'), branches: sum('branches') } : null;

writeFileSync(
  join(outDir, 'summary.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), commit: commit(), total, projects: results }, null, 2),
);

const pct = total?.lines.pct;
writeFileSync(
  join(outDir, 'badge.json'),
  JSON.stringify({
    schemaVersion: 1,
    label: 'coverage',
    message: pct === undefined ? 'unknown' : `${pct}%`,
    color: pct === undefined ? 'lightgrey' : pct >= 80 ? 'brightgreen' : pct >= 60 ? 'yellow' : 'red',
  }),
);

for (const result of results) {
  console.log(
    result.available
      ? `${result.label.padEnd(26)} lines ${result.lines.pct}%  branches ${result.branches.pct}%`
      : `${result.label.padEnd(26)} no report`,
  );
}
console.log(total ? `${'Overall'.padEnd(26)} lines ${total.lines.pct}%  branches ${total.branches.pct}%` : 'No coverage found');
