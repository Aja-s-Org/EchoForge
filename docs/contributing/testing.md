<script setup lang="ts">
import { withBase } from 'vitepress';
import { data as coverage } from './coverage.data';

const repo = 'https://github.com/Aja-s-Org/EchoForge';
const level = (pct?: number) => (pct === undefined ? '' : pct >= 80 ? 'good' : pct >= 60 ? 'fair' : 'poor');
const when = coverage
  ? new Date(coverage.generatedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC'
  : '';
</script>

# Testing

## Coverage

<div v-if="coverage" class="coverage">

<p class="coverage-meta">
  From the latest build of <code>main</code><template v-if="coverage.commit">, commit
  <a :href="`${repo}/commit/${coverage.commit}`" target="_blank"><code>{{ coverage.commit.slice(0, 7) }}</code></a></template>,
  on {{ when }}. Each project's figure links to its full report.
</p>

<div class="coverage-total" v-if="coverage.total">
  <div><span class="pct" :class="level(coverage.total.lines.pct)">{{ coverage.total.lines.pct }}%</span> of lines</div>
  <div><span class="pct" :class="level(coverage.total.branches.pct)">{{ coverage.total.branches.pct }}%</span> of branches</div>
</div>

<table>
  <thead>
    <tr><th>Project</th><th>Lines</th><th>Branches</th><th>Functions</th></tr>
  </thead>
  <tbody>
    <tr v-for="project in coverage.projects" :key="project.name">
      <td>
        <a v-if="project.available" :href="withBase(`/coverage/${project.name}/index.html`)" target="_blank">{{ project.label }}</a>
        <span v-else>{{ project.label }}</span>
      </td>
      <template v-if="project.available">
        <td v-for="key in ['lines', 'branches', 'functions']" :key="key">
          <template v-if="project[key]">
            <span class="pct" :class="level(project[key].pct)">{{ project[key].pct }}%</span>
            <span class="count">{{ project[key].covered }} / {{ project[key].total }}</span>
          </template>
          <span v-else class="count">not measured</span>
        </td>
      </template>
      <td v-else colspan="3" class="count">No report: its tests failed or didn't run in this build</td>
    </tr>
  </tbody>
</table>

</div>

<div v-else class="tip custom-block">
  <p>No coverage in this build. Run <code>npx nx run docs:coverage-report</code> before building or previewing the site to see it here.</p>
</div>

Coverage is measured on every push to `main`, when the site is published. There's no minimum enforced; these figures are for information. Pull requests also get a coverage comment from CI, when CI is on.

The README badge shows the overall line coverage:

```md
[![Coverage](https://img.shields.io/endpoint?url=https://aja-s-org.github.io/EchoForge/coverage/badge.json)](https://aja-s-org.github.io/EchoForge/contributing/testing)
```

## Running the tests

```bash
npm test                                 # coverage for projects changed against origin/main
npx nx run-many -t test                  # every TypeScript project
npx nx run voice-inference:test-python   # the Python service
```

One project at a time:

| Project | Tests | With coverage |
|---|---|---|
| Backend API | `npx nx test backend-api` | `npx nx coverage backend-api` |
| Web app | `npx nx test web` | `npx nx coverage web` |
| Voice inference | `npx nx run voice-inference:test-python` | `npx nx run voice-inference:coverage-python` |
| Storage utils | `npx nx test @echoforge/storage-utils` | `npx nx coverage @echoforge/storage-utils` |
| Voice cloning addon | `npx nx test @echoforge/voice-cloning-addon` | `npx nx coverage @echoforge/voice-cloning-addon` |

Add `-- --watch` to a TypeScript `test` target to rerun on changes, or `-- -k <name>` to the Python one to pick tests.

- **TypeScript** projects use Vitest. Reports go to `coverage/<apps|packages>/<project>/`, with `index.html` to open in a browser.
- **Python** tests run in their own virtualenv in `dist/tests/voice-inference-venv`, created on first run (needs `python3-venv`). Chatterbox, PyTorch and the cloud clients are stubbed, so no model weights are needed. The report goes to `coverage/apps/voice-inference/`.
- **Firestore** store tests need the emulator, and are skipped without it; see [Job store › Tests](/components/job-store#tests).

To see the whole picture locally, as the site shows it:

```bash
npx nx run docs:coverage-report   # every project's coverage, then the summary
npx nx run docs:dev
```

<style scoped>
.coverage-meta { color: var(--vp-c-text-2); font-size: 14px; }
.coverage-total { display: flex; gap: 32px; margin: 16px 0; color: var(--vp-c-text-2); }
.coverage-total .pct { font-size: 28px; font-weight: 600; margin-right: 4px; }
.pct.good { color: var(--vp-c-brand-1); }
.pct.fair { color: #e9b44c; }
.pct.poor { color: #f2898a; }
.count { display: block; font-size: 12px; color: var(--vp-c-text-3); }
</style>
