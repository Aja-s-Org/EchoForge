#!/usr/bin/env node
/**
 * Content-hash tags for the AWS release images (#143).
 *
 * Each image is tagged `inputs-<hash>`, where the hash covers everything that
 * goes into it. The release workflow (.github/workflows/deploy-aws.yml) skips
 * building an image whose tag is already in ECR, so a release that doesn't
 * touch the worker reuses the worker image, and Terraform sees the same image
 * URI: no new ECS task definition, no Lambda update.
 *
 *   node scripts/image-inputs.mjs matrix         {"include":[{image, dockerfile, build, platforms, tag}]}
 *   node scripts/image-inputs.mjs tags           {"backend-api":"inputs-…", …}
 *   node scripts/image-inputs.mjs files <image>  the hashed files, one per line
 *
 * What is hashed, per image (see IMAGES below):
 *   - the recipe: the Dockerfile path, the nx build command, the platforms and
 *     an `epoch` number;
 *   - every git-tracked file under the listed paths, by path, mode and content.
 *     Untracked and ignored files (dist/, node_modules/, caches) never count:
 *     the build runs on a clean checkout, so tracked files are its only inputs.
 *     Content comes from the git index, so line endings and the working tree
 *     don't matter;
 *   - this script itself, so changing the scheme changes every tag.
 *
 * The release commit bumps "version" in every workspace package.json (and the
 * @echoforge/* dependency versions that follow it). No image reads those at
 * runtime, so package.json files are hashed with them blanked; otherwise every
 * release would change every hash. Any other package.json change still counts.
 *
 * Not covered, because git can't see them: the base images (python:3.12-slim,
 * lambda/nodejs:24), apt packages, unpinned pip build tools and the steps of
 * the images job itself (build args, provenance). An image is not rebuilt just
 * because its base image got security fixes. To force a rebuild, bump that
 * image's `epoch`.
 *
 * When adding an input to a Dockerfile or an nx build target, add it here; when
 * in doubt, include it. A missing input ships a stale image; an extra one only
 * costs a rebuild. image-inputs.test.mjs checks every COPY source of each
 * Dockerfile is covered.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = 'scripts/image-inputs.mjs';

/** Docs files the services read at runtime (the Dockerfiles copy only these). */
const SCHEMAS = ['docs/job-schema.json', 'docs/job-event-schema.json'];

/** The worker images share their inputs except for the Dockerfile. */
const workerInputs = (otherDockerfile) => ({
  paths: [
    '.dockerignore',
    // Source, requirements.txt, chatterbox.json (pins the Chatterbox
    // source), scripts/chatterbox.mjs and project.json (build its wheel), the
    // Dockerfile. Tests, README and models.json don't end up in the image but
    // are included to be safe.
    'apps/voice-inference',
    ...SCHEMAS,
  ],
  // The other worker's Dockerfile can't affect this image. package-lock.json
  // isn't listed: the build only uses npm to run nx, and chatterbox.mjs has
  // no npm dependencies.
  exclude: [otherDockerfile],
});

export const IMAGES = {
  'backend-api': {
    dockerfile: 'apps/backend-api/Dockerfile.lambda',
    build:
      'npx nx run-many -t build -p backend-api storage-utils --skip-nx-cache',
    // The API Lambda runs on Graviton (lambda.tf). Lambda needs a
    // single-architecture image, so this builds arm64 only.
    platforms: 'linux/arm64',
    epoch: 1,
    paths: [
      '.dockerignore',
      // Source, package.json, tsconfigs, README.md (copied as an asset).
      'apps/backend-api',
      // The only workspace package the API imports.
      'packages/storage-utils',
      // Dependency versions: the image runs `npm ci` from the lockfile nx
      // generates out of this one, and the build compiles with its TypeScript.
      'package.json',
      'package-lock.json',
      'nx.json',
      'tsconfig.base.json',
      '.github/workflows/.node-version',
      ...SCHEMAS,
    ],
    exclude: [],
  },
  'voice-inference': {
    dockerfile: 'apps/voice-inference/Dockerfile',
    build: 'npx nx run voice-inference:build-chatterbox --skip-nx-cache',
    // Fargate runs the CPU task on x86 or Graviton (voice_cpu_architecture).
    platforms: 'linux/amd64,linux/arm64',
    epoch: 1,
    ...workerInputs('apps/voice-inference/Dockerfile.gpu'),
  },
  'voice-inference-gpu': {
    dockerfile: 'apps/voice-inference/Dockerfile.gpu',
    build: 'npx nx run voice-inference:build-chatterbox --skip-nx-cache',
    platforms: 'linux/amd64',
    epoch: 1,
    ...workerInputs('apps/voice-inference/Dockerfile'),
  },
};

function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
}

/** package.json with the per-release version fields blanked. */
export function normalizePackageJson(text) {
  const manifest = JSON.parse(text);
  delete manifest.version;
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      if (name.startsWith('@echoforge/')) manifest[field][name] = 'workspace';
    }
  }
  return JSON.stringify(manifest);
}

const isPackageJson = (path) =>
  path === 'package.json' || path.endsWith('/package.json');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * Tracked files under `paths`, minus `exclude`, as [{ path, mode, digest }]
 * sorted by path. Throws if a listed path matches nothing, so a renamed input
 * fails loudly instead of silently dropping out of the hash.
 */
export function listInputs({ paths, exclude = [] }, cwd) {
  const files = new Map();
  for (const path of paths) {
    const out = git(cwd, ['ls-files', '-s', '-z', '--', path], {
      encoding: 'utf8',
    });
    const entries = out.split('\0').filter(Boolean);
    if (entries.length === 0)
      throw new Error(`image input ${path} matches no tracked files`);
    for (const entry of entries) {
      // <mode> SP <object> SP <stage> TAB <path>
      const tab = entry.indexOf('\t');
      const [mode, object] = entry.slice(0, tab).split(' ');
      files.set(entry.slice(tab + 1), { mode, object });
    }
  }
  for (const path of exclude) {
    for (const file of [...files.keys()]) {
      if (file === path || file.startsWith(`${path}/`)) files.delete(file);
    }
  }
  return [...files.keys()].sort().map((path) => {
    const { mode, object } = files.get(path);
    const digest = isPackageJson(path)
      ? sha256(
          normalizePackageJson(
            git(cwd, ['cat-file', 'blob', object], { encoding: 'utf8' })
          )
        )
      : object;
    return { path, mode, digest };
  });
}

/** The image's hash, its tag and the files that went into it. */
export function imageInputs(image, config, cwd) {
  const files = listInputs(
    { ...config, paths: [...config.paths, SCRIPT_PATH] },
    cwd
  );
  const recipe = JSON.stringify({
    image,
    dockerfile: config.dockerfile,
    build: config.build,
    platforms: config.platforms,
    epoch: config.epoch,
  });
  const hash = sha256(
    [
      'image-inputs v1',
      recipe,
      ...files.map((f) => `${f.mode} ${f.digest} ${f.path}`),
    ].join('\n')
  );
  return { image, hash, tag: `inputs-${hash.slice(0, 20)}`, files };
}

function main(argv) {
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const all = () =>
    Object.entries(IMAGES).map(([image, config]) => [
      imageInputs(image, config, cwd),
      config,
    ]);
  const [command, image] = argv;
  if (command === 'matrix') {
    const include = all().map(([inputs, config]) => ({
      image: inputs.image,
      dockerfile: config.dockerfile,
      build: config.build,
      platforms: config.platforms,
      tag: inputs.tag,
    }));
    process.stdout.write(`${JSON.stringify({ include })}\n`);
  } else if (command === 'tags') {
    process.stdout.write(
      `${JSON.stringify(Object.fromEntries(all().map(([i]) => [i.image, i.tag])))}\n`
    );
  } else if (command === 'files' && IMAGES[image]) {
    const inputs = imageInputs(image, IMAGES[image], cwd);
    process.stdout.write(
      `${inputs.files.map((f) => f.path).join('\n')}\n# ${inputs.tag}\n`
    );
  } else {
    console.error(
      `usage: node ${relative(process.cwd(), fileURLToPath(import.meta.url))} matrix | tags | files <${Object.keys(IMAGES).join('|')}>`
    );
    process.exit(2);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2));
}
