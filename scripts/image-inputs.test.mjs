// Tests for image-inputs.mjs (#143). Run with `node --test scripts/image-inputs.test.mjs`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  IMAGES,
  imageInputs,
  listInputs,
  normalizePackageJson,
} from './image-inputs.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** A throwaway git repository with the given files staged. */
function fixtureRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'image-inputs-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const stage = (entries) => {
    for (const [path, content] of Object.entries(entries)) write(path, content);
    git('add', '-A');
  };
  stage(files);
  return {
    dir,
    write,
    stage,
    git,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const config = {
  dockerfile: 'app/Dockerfile',
  build: 'npx nx build app',
  platforms: 'linux/amd64',
  epoch: 1,
  paths: ['app', 'docs/schema.json'],
  exclude: ['app/Dockerfile.other'],
};

const baseFiles = {
  'scripts/image-inputs.mjs': '// stand-in for the real script\n',
  'app/Dockerfile': 'FROM scratch\n',
  'app/Dockerfile.other': 'FROM other\n',
  'app/src/main.py': 'print("hi")\n',
  'app/package.json': JSON.stringify({
    name: 'app',
    version: '1.0.0',
    dependencies: { '@echoforge/lib': '1.0.0', zod: '^3.0.0' },
  }),
  'docs/schema.json': '{}\n',
  'docs/guide.md': '# Guide\n',
  'README.md': 'readme\n',
};

describe('imageInputs', () => {
  let repo;
  before(() => {
    repo = fixtureRepo(baseFiles);
  });
  after(() => repo.remove());

  const tagNow = () => imageInputs('app', config, repo.dir).tag;

  it('is stable across runs and well formed', () => {
    const first = imageInputs('app', config, repo.dir);
    assert.match(first.tag, /^inputs-[0-9a-f]{20}$/);
    assert.equal(imageInputs('app', config, repo.dir).hash, first.hash);
  });

  it('hashes the listed paths and the script, minus exclusions', () => {
    const paths = imageInputs('app', config, repo.dir).files.map((f) => f.path);
    assert.deepEqual(paths, [
      'app/Dockerfile',
      'app/package.json',
      'app/src/main.py',
      'docs/schema.json',
      'scripts/image-inputs.mjs',
    ]);
  });

  it('ignores unlisted, excluded and untracked files', () => {
    const before = tagNow();
    repo.stage({
      'docs/guide.md': '# Changed\n',
      'README.md': 'new\n',
      'app/Dockerfile.other': 'FROM changed\n',
    });
    repo.write('app/src/untracked.py', 'print("not added")\n');
    assert.equal(tagNow(), before);
    rmSync(join(repo.dir, 'app/src/untracked.py'));
  });

  it('changes when an included file changes, is added or is removed', () => {
    const before = tagNow();
    repo.stage({ 'app/src/main.py': 'print("changed")\n' });
    const changed = tagNow();
    assert.notEqual(changed, before);
    repo.stage({ 'app/src/extra.py': 'x = 1\n' });
    const added = tagNow();
    assert.notEqual(added, changed);
    repo.git('rm', '-qf', 'app/src/extra.py');
    assert.equal(tagNow(), changed);
  });

  it('changes when the script itself changes', () => {
    const before = tagNow();
    repo.stage({ 'scripts/image-inputs.mjs': '// a new scheme\n' });
    assert.notEqual(tagNow(), before);
  });

  it('ignores release version bumps in package.json but not other changes', () => {
    const before = tagNow();
    repo.stage({
      'app/package.json': JSON.stringify({
        name: 'app',
        version: '1.0.1',
        dependencies: { '@echoforge/lib': '1.0.1', zod: '^3.0.0' },
      }),
    });
    assert.equal(tagNow(), before);
    repo.stage({
      'app/package.json': JSON.stringify({
        name: 'app',
        version: '1.0.1',
        dependencies: { '@echoforge/lib': '1.0.1', zod: '^3.1.0' },
      }),
    });
    assert.notEqual(tagNow(), before);
  });

  it('changes with the recipe: build command, platforms, Dockerfile or epoch', () => {
    const base = imageInputs('app', config, repo.dir).hash;
    for (const change of [
      { build: 'npx nx build app --prod' },
      { platforms: 'linux/amd64,linux/arm64' },
      { dockerfile: 'app/Dockerfile.other' },
      { epoch: 2 },
    ]) {
      assert.notEqual(
        imageInputs('app', { ...config, ...change }, repo.dir).hash,
        base,
        JSON.stringify(change)
      );
    }
    assert.notEqual(imageInputs('other', config, repo.dir).hash, base);
  });

  it('fails when a listed path matches no tracked file', () => {
    assert.throws(
      () => listInputs({ paths: ['app/missing'] }, repo.dir),
      /app\/missing matches no tracked files/
    );
  });
});

describe('normalizePackageJson', () => {
  it('drops the version and blanks workspace dependency versions only', () => {
    const out = JSON.parse(
      normalizePackageJson(
        JSON.stringify({
          name: 'x',
          version: '0.1.0-alpha.30',
          dependencies: {
            '@echoforge/storage-utils': '0.1.0-alpha.30',
            express: '^5.0.0',
          },
        })
      )
    );
    assert.deepEqual(out, {
      name: 'x',
      dependencies: {
        '@echoforge/storage-utils': 'workspace',
        express: '^5.0.0',
      },
    });
  });
});

/**
 * Paths a Dockerfile reads from the build context: COPY sources and
 * bind-mount sources. A COPY or mount with `from=` reads another build stage
 * or an image, not the repository, so it is left out.
 */
function contextSources(dockerfile) {
  const sources = [];
  for (const line of dockerfile.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const copy = line.match(/^\s*COPY\s+(.*)$/i);
    if (copy) {
      const words = copy[1].split(/\s+/).filter(Boolean);
      const flags = words.filter((w) => w.startsWith('--'));
      if (!flags.some((flag) => /^--from=/i.test(flag))) {
        sources.push(...words.filter((w) => !w.startsWith('--')).slice(0, -1));
      }
    }
    for (const mount of line.matchAll(/--mount=(\S+)/g)) {
      const options = Object.fromEntries(
        mount[1].split(',').map((option) => {
          const [key, ...value] = option.split('=');
          return [key, value.join('=')];
        })
      );
      if (options.type === 'bind' && !options.from && options.source) {
        sources.push(options.source);
      }
    }
  }
  return sources;
}

describe('contextSources', () => {
  it('lists COPY and bind-mount sources from the build context', () => {
    assert.deepEqual(
      contextSources(
        [
          'FROM python AS app',
          'COPY apps/x/requirements.txt ./',
          'COPY --chown=app a b ./dest/',
          'RUN --mount=type=bind,source=dist/wheel,target=/tmp/w \\',
          '  pip install /tmp/w/*.whl',
        ].join('\n')
      ),
      ['apps/x/requirements.txt', 'a', 'b', 'dist/wheel']
    );
  });

  it('leaves out copies and mounts from another stage or an image', () => {
    assert.deepEqual(
      contextSources(
        [
          'FROM rust AS rust',
          'FROM python AS build',
          'COPY --from=rust /usr/local/cargo /usr/local/cargo',
          'COPY --chown=app --from=docker.io/library/busybox:1 /bin/sh /bin/sh',
          'RUN --mount=type=bind,from=build,source=/wheels,target=/tmp/w pip install /tmp/w/*.whl',
          'RUN --mount=type=cache,target=/root/.cache true',
          'COPY src ./src',
        ].join('\n')
      ),
      ['src']
    );
  });
});

// The real configuration, against this repository's index.
describe('IMAGES', () => {
  for (const [image, imageConfig] of Object.entries(IMAGES)) {
    describe(image, () => {
      const inputs = imageInputs(image, imageConfig, root);
      const paths = inputs.files.map((f) => f.path);
      const covered = (source) =>
        paths.some(
          (p) => p === source || p.startsWith(`${source.replace(/\/$/, '')}/`)
        );

      it('includes its Dockerfile, the shared schemas and the script', () => {
        for (const path of [
          imageConfig.dockerfile,
          'docs/job-schema.json',
          'docs/job-event-schema.json',
          'scripts/image-inputs.mjs',
        ]) {
          assert.ok(paths.includes(path), path);
        }
      });

      it('leaves out the rest of docs/', () => {
        assert.deepEqual(
          paths.filter((p) => p.startsWith('docs/')),
          ['docs/job-event-schema.json', 'docs/job-schema.json']
        );
      });

      it('covers every COPY and bind-mount source in the Dockerfile', () => {
        const sources = contextSources(
          readFileSync(join(root, imageConfig.dockerfile), 'utf8')
        );
        assert.ok(sources.length > 0);
        for (const source of sources) {
          if (source.startsWith('dist/')) continue; // built by the nx command, from hashed sources
          assert.ok(
            covered(source),
            `${source} is copied into ${image} but not hashed`
          );
        }
      });
    });
  }

  it('gives the CPU and GPU workers different tags', () => {
    const tags = Object.entries(IMAGES).map(
      ([image, c]) => imageInputs(image, c, root).tag
    );
    assert.equal(new Set(tags).size, tags.length);
  });

  it('keeps each worker image independent of the other worker Dockerfile', () => {
    const cpu = imageInputs(
      'voice-inference',
      IMAGES['voice-inference'],
      root
    ).files.map((f) => f.path);
    const gpu = imageInputs(
      'voice-inference-gpu',
      IMAGES['voice-inference-gpu'],
      root
    ).files.map((f) => f.path);
    assert.ok(!cpu.includes('apps/voice-inference/Dockerfile.gpu'));
    assert.ok(!gpu.includes('apps/voice-inference/Dockerfile'));
  });

  it('builds the Chatterbox wheel the worker Dockerfiles mount, from hashed pins', () => {
    for (const image of ['voice-inference', 'voice-inference-gpu']) {
      const config = IMAGES[image];
      assert.match(config.build, /nx run voice-inference:build-chatterbox /);
      const dockerfile = readFileSync(join(root, config.dockerfile), 'utf8');
      assert.match(dockerfile, /source=dist\/third_party\/chatterbox\/wheel,/);
      const paths = imageInputs(image, config, root).files.map((f) => f.path);
      for (const path of [
        'apps/voice-inference/chatterbox.json',
        'apps/voice-inference/scripts/chatterbox.mjs',
        'apps/voice-inference/project.json',
        'apps/voice-inference/requirements.txt',
      ]) {
        assert.ok(paths.includes(path), `${image} inputs should include ${path}`);
      }
    }
  });

  it('includes the backend-api workspace package and lockfile', () => {
    const api = imageInputs(
      'backend-api',
      IMAGES['backend-api'],
      root
    ).files.map((f) => f.path);
    for (const path of [
      'packages/storage-utils/src/index.ts',
      'package-lock.json',
      'apps/backend-api/src/lambda.ts',
    ]) {
      assert.ok(api.includes(path), path);
    }
  });
});
