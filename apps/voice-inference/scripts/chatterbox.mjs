#!/usr/bin/env node
/**
 * Fetch and build the pinned Chatterbox release (#121).
 *
 *   node scripts/chatterbox.mjs fetch    Download the pinned source archive from GitHub
 *   node scripts/chatterbox.mjs wheel    Build a wheel from it (runs fetch first)
 *   node scripts/chatterbox.mjs install  Build the wheel and pip-install it locally, without
 *                                        dependencies (requirements.txt lists them)
 *
 * The source is pinned in ../chatterbox.json by commit SHA and the archive's
 * sha256. Chatterbox's Multilingual V3 model arrived after its last PyPI
 * release (chatterbox-tts 0.1.7), so the wheel is built from the commit; it
 * keeps the 0.1.7 version number. The project is retired and unmaintained,
 * so the pin never moves on its own. If "sha256" is unset in chatterbox.json
 * the computed hash is printed so it can be pinned.
 *
 * The Dockerfiles install the wheel with --no-deps: its own dependency list
 * pulls in gradio (the demo UI) and pykakasi (GPL-3.0), which the service
 * doesn't use, and pins resemble-perth to a git branch. requirements.txt
 * lists the dependencies the service needs instead.
 *
 * Output (under dist/, so it is git-ignored and outside every Nx project root):
 *   dist/third_party/chatterbox/src    extracted source
 *   dist/third_party/chatterbox/wheel  built wheel
 *
 * Set PYTHON to choose the interpreter (defaults to python3, then python).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = resolve(packageRoot, '..', '..');
const outRoot = join(workspaceRoot, 'dist', 'third_party', 'chatterbox');
const srcDir = join(outRoot, 'src');
const wheelDir = join(outRoot, 'wheel');
const markerFile = join(srcDir, '.chatterbox-commit');

const pin = JSON.parse(readFileSync(join(packageRoot, 'chatterbox.json'), 'utf8'));
if (!/^[\w.-]+\/[\w.-]+$/.test(pin.repository) || !/^[0-9a-f]{40}$/.test(pin.commit)) {
  fail('chatterbox.json needs "repository" as owner/name and "commit" as a full 40-character SHA');
}

function fail(message) {
  console.error(`chatterbox: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) fail(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.join(' ')} exited with ${result.status}`);
}

function findPython() {
  const candidates = process.env.PYTHON ? [process.env.PYTHON] : ['python3', 'python'];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'import sys; print(sys.version_info >= (3, 10))'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim() === 'True') return candidate;
  }
  fail(`Python 3.10+ not found (tried ${candidates.join(', ')}); set PYTHON to its path`);
}

async function fetchSource() {
  if (existsSync(markerFile) && readFileSync(markerFile, 'utf8').trim() === pin.commit) {
    console.log(`chatterbox: ${pin.version} (${pin.commit.slice(0, 7)}) already fetched`);
    return;
  }

  const url = `https://github.com/${pin.repository}/archive/${pin.commit}.tar.gz`;
  console.log(`chatterbox: downloading ${pin.commit.slice(0, 7)} from ${url}`);
  const response = await fetch(url);
  if (!response.ok) fail(`download failed: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());

  const sha256 = createHash('sha256').update(archive).digest('hex');
  if (pin.sha256) {
    if (sha256 !== pin.sha256) fail(`sha256 mismatch: expected ${pin.sha256}, got ${sha256}`);
  } else {
    console.warn(`chatterbox: no sha256 pinned in chatterbox.json; this archive is ${sha256}`);
  }

  // Extract next to the destination so the final rename stays on one filesystem.
  mkdirSync(outRoot, { recursive: true });
  const work = mkdtempSync(join(outRoot, '.download-'));
  try {
    const archivePath = join(work, 'source.tar.gz');
    writeFileSync(archivePath, archive);
    run('tar', ['-xzf', 'source.tar.gz'], { cwd: work });

    // GitHub names the top-level folder <repo>-<commit>.
    const expected = `${pin.repository.split('/')[1]}-${pin.commit}`;
    if (!readdirSync(work).includes(expected)) fail(`archive does not contain ${expected}/`);

    rmSync(srcDir, { recursive: true, force: true });
    renameSync(join(work, expected), srcDir);
    writeFileSync(markerFile, `${pin.commit}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`chatterbox: source ready in ${srcDir}`);
}

/**
 * Files the service needs from the wheel; checked after every build. Several
 * of Chatterbox's subpackages have no __init__.py, so a packaging change that
 * drops namespace packages would leave them out without an error.
 */
const REQUIRED_WHEEL_FILES = [
  'chatterbox/mtl_tts.py',
  'chatterbox/models/t3/modules/t3_config.py',
  'chatterbox/models/t3/inference/t3_hf_backend.py',
  'chatterbox/models/s3gen/utils/mel.py',
  'chatterbox/models/s3gen/matcha/flow_matching.py',
  'chatterbox/models/tokenizers/tokenizer.py',
];

function buildWheel(python) {
  rmSync(wheelDir, { recursive: true, force: true });
  mkdirSync(wheelDir, { recursive: true });
  if (readPyprojectVersion() !== pin.version) {
    fail(`the source's pyproject.toml is not version ${pin.version}; update chatterbox.json`);
  }
  run(python, ['-m', 'pip', 'wheel', '--no-deps', '--wheel-dir', wheelDir, srcDir]);
  const wheel = readdirSync(wheelDir).find((name) => name.endsWith('.whl'));
  if (!wheel) fail(`no wheel produced in ${wheelDir}`);
  const wheelPath = join(wheelDir, wheel);
  checkWheel(python, wheelPath);
  console.log(`chatterbox: built ${wheelPath}`);
  return wheelPath;
}

function readPyprojectVersion() {
  const pyproject = readFileSync(join(srcDir, 'pyproject.toml'), 'utf8');
  return /^version\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1];
}

function checkWheel(python, wheelPath) {
  // The MIT notice has to travel with the code (#121): the wheel's dist-info
  // carries LICENSE, wherever the setuptools version puts it.
  const script = [
    'import sys, zipfile',
    'names = set(zipfile.ZipFile(sys.argv[1]).namelist())',
    'missing = [name for name in sys.argv[2:] if name not in names]',
    'if not any(n.split("/")[0].endswith(".dist-info") and n.endswith("LICENSE") for n in names):',
    '    missing.append("<dist-info>/LICENSE")',
    'print("\\n".join(missing))',
    'sys.exit(1 if missing else 0)',
  ].join('\n');
  const result = spawnSync(python, ['-c', script, wheelPath, ...REQUIRED_WHEEL_FILES], { encoding: 'utf8' });
  if (result.status !== 0) {
    fail(`wheel is missing required files:\n${result.stdout}${result.stderr}`);
  }
}

const command = process.argv[2];
if (command === 'fetch') {
  await fetchSource();
} else if (command === 'wheel') {
  const python = findPython();
  await fetchSource();
  buildWheel(python);
} else if (command === 'install') {
  const python = findPython();
  await fetchSource();
  run(python, ['-m', 'pip', 'install', '--no-deps', buildWheel(python)]);
} else {
  fail('usage: node scripts/chatterbox.mjs <fetch|wheel|install>');
}
